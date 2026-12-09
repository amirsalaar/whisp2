#if canImport(UIKit)
import ActivityKit
import AVFoundation
import Foundation
import UIKit

// Thread-safe flag for the recorder polling loop. Set from observer callbacks
// that may run on arbitrary threads (Darwin notification queue, main queue).
private final class AtomicFlag {
    private let lock = NSLock()
    private var value = false
    var isSet: Bool {
        lock.lock(); defer { lock.unlock() }
        return value
    }
    func set() {
        lock.lock(); defer { lock.unlock() }
        value = true
    }
}

// Retained context for Darwin stop notifications so the callback can authenticate
// the signal against our App Group UserDefaults session key without a lifetime race.
private final class DarwinStopContext {
    let sessionId: String
    let flag: AtomicFlag
    init(sessionId: String, flag: AtomicFlag) {
        self.sessionId = sessionId
        self.flag = flag
    }
}

@available(iOS 16.0, *)
final class WhispRecorder: NSObject, AVAudioRecorderDelegate {
    private var recorder: AVAudioRecorder?
    private let lock = NSLock()
    private var continuation: CheckedContinuation<URL, Error>?

    // Tracks the in-flight recording session so a second Action Button press
    // can stop the first instead of starting a parallel AVAudioRecorder.
    private static let sessionLock = NSLock()
    private static var activeSessionId: String?

    static func currentSessionId() -> String? {
        sessionLock.lock(); defer { sessionLock.unlock() }
        return activeSessionId
    }

    static func setActiveSession(_ id: String?) {
        sessionLock.lock(); defer { sessionLock.unlock() }
        activeSessionId = id
    }

    // 16 kHz mono 16-bit PCM WAV expected by both local Whisper and cloud APIs.
    private let fileURL: URL = FileManager.default.temporaryDirectory
        .appendingPathComponent(UUID().uuidString)
        .appendingPathExtension("wav")

    private let stopRequested = AtomicFlag()

    // -40 dBFS averagePower threshold; 1.5s trailing silence after speech ends recording.
    private let speechThreshold: Float = -40
    private let silenceTrailSeconds: TimeInterval = 1.5

    func recordAndTranscribe() async throws -> String {
        let activity: Any?
        let sessionId: String
        if #available(iOS 17.0, *) {
            let started = (try? Self.startActivity()) ?? nil
            activity = started?.activity
            sessionId = started?.sessionId ?? UUID().uuidString
        } else {
            activity = nil
            sessionId = UUID().uuidString
        }

        Self.setActiveSession(sessionId)
        Self.appGroupDefaults?.set(false, forKey: Self.stopKey(sessionId))

        let darwinObserver = installDarwinStopObserver(sessionId: sessionId)
        let foregroundObserver = await Self.installForegroundStopObserver { [weak self] in
            self?.stopRequested.set()
        }
        defer {
            removeDarwinStopObserver(darwinObserver)
            if let foregroundObserver {
                NotificationCenter.default.removeObserver(foregroundObserver)
            }
            Self.appGroupDefaults?.removeObject(forKey: Self.stopKey(sessionId))
            Self.setActiveSession(nil)
        }

        let audioURL: URL
        do {
            audioURL = try await record(activity: activity, sessionId: sessionId)
        } catch {
            if #available(iOS 17.0, *) {
                await Self.endActivity(
                    activity,
                    phase: .error,
                    preview: "",
                    errorMessage: "Recording failed"
                )
            }
            throw error
        }
        defer {
            try? FileManager.default.removeItem(at: audioURL)
            try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
        }

        if #available(iOS 17.0, *) {
            await Self.updateActivity(activity, phase: .processing, level: 0)
        }

        do {
            let text = try await WhispRustBridge.transcribeAndRecord(wavURL: audioURL)
            if #available(iOS 17.0, *) {
                await Self.endActivity(
                    activity,
                    phase: .done,
                    preview: text,
                    errorMessage: ""
                )
            }
            return text
        } catch {
            if #available(iOS 17.0, *) {
                await Self.endActivity(
                    activity,
                    phase: .error,
                    preview: "",
                    errorMessage: "Transcription failed"
                )
            }
            throw error
        }
    }

    private func record(activity: Any? = nil, sessionId: String) async throws -> URL {
        let session = AVAudioSession.sharedInstance()
        do {
            try session.setCategory(.record, mode: .default, options: .allowBluetoothHFP)
            try session.setActive(true)
        } catch {
            WhispLogger.error("WhispRecorder", "AVAudioSession activation failed", error)
            throw error
        }

        let settings: [String: Any] = [
            AVFormatIDKey: Int(kAudioFormatLinearPCM),
            AVSampleRateKey: 16000,
            AVNumberOfChannelsKey: 1,
            AVLinearPCMBitDepthKey: 16,
            AVLinearPCMIsFloatKey: false,
            AVLinearPCMIsBigEndianKey: false,
        ]

        do {
            recorder = try AVAudioRecorder(url: fileURL, settings: settings)
        } catch {
            WhispLogger.error("WhispRecorder", "AVAudioRecorder init failed", error)
            throw error
        }
        recorder?.isMeteringEnabled = true
        recorder?.delegate = self

        return try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { continuation in
                lock.lock()
                self.continuation = continuation
                lock.unlock()

                let started = recorder?.record() ?? false
                if !started {
                    WhispLogger.error("WhispRecorder", "recorder.record() returned false")
                    self.resumeOnce(throwing: WhispError.recordingFailed)
                    return
                }
                Task { [activity] in
                    if !(await self.confirmRecordingStarted()) {
                        WhispLogger.error("WhispRecorder", "recorder failed to start within 500ms")
                        self.recorder?.stop()
                        self.resumeOnce(throwing: WhispError.recordingFailed)
                        return
                    }
                    await self.meterAndWaitForStop(activity: activity, sessionId: sessionId)
                    // Watchdog: if AVAudioRecorder.stop() was called but the delegate
                    // callback never fires, force-resume after 3s.
                    Task {
                        try? await Task.sleep(nanoseconds: 3 * 1_000_000_000)
                        if self.continuationStillPending() {
                            WhispLogger.error("WhispRecorder", "delegate never fired post-stop, force-resuming")
                            if let url = self.recorder?.url,
                               FileManager.default.fileExists(atPath: url.path) {
                                self.resumeOnce(returning: url)
                            } else {
                                self.resumeOnce(throwing: WhispError.recordingFailed)
                            }
                        }
                    }
                }
            }
        } onCancel: {
            self.recorder?.stop()
        }
    }

    private func confirmRecordingStarted() async -> Bool {
        for _ in 0..<10 {
            if recorder?.isRecording == true { return true }
            try? await Task.sleep(nanoseconds: 50_000_000)
        }
        return recorder?.isRecording == true
    }

    private func resumeOnce(returning url: URL) {
        lock.lock()
        let c = continuation
        continuation = nil
        lock.unlock()
        c?.resume(returning: url)
    }

    private func resumeOnce(throwing error: Error) {
        lock.lock()
        let c = continuation
        continuation = nil
        lock.unlock()
        c?.resume(throwing: error)
    }

    private func continuationStillPending() -> Bool {
        lock.lock(); defer { lock.unlock() }
        return continuation != nil
    }

    private func meterAndWaitForStop(activity: Any? = nil, sessionId: String) async {
        let pollInterval: TimeInterval = 0.1
        var pollCount = 0
        var speechDetected = false
        var lastSpeechTime = Date()

        while recorder?.isRecording == true {
            try? await Task.sleep(nanoseconds: UInt64(pollInterval * 1_000_000_000))
            guard recorder?.isRecording == true else { break }

            if stopRequested.isSet {
                NSLog("[WhispRecorder] stop requested, stopping recorder")
                recorder?.stop()
                break
            }

            recorder?.updateMeters()
            let power = recorder?.averagePower(forChannel: 0) ?? -160

            pollCount += 1
            if #available(iOS 17.0, *), pollCount % 2 == 0 {
                await WhispRecorder.updateActivity(activity, phase: .recording, level: power)
            }

            if power > speechThreshold {
                speechDetected = true
                lastSpeechTime = Date()
            } else if speechDetected && Date().timeIntervalSince(lastSpeechTime) >= silenceTrailSeconds {
                NSLog("[WhispRecorder] silence detected after speech, stopping recorder")
                recorder?.stop()
                break
            }
        }
    }

    func audioRecorderDidFinishRecording(_ recorder: AVAudioRecorder, successfully flag: Bool) {
        if flag {
            resumeOnce(returning: recorder.url)
        } else {
            WhispLogger.error("WhispRecorder", "audioRecorderDidFinishRecording successfully=false")
            resumeOnce(throwing: WhispError.recordingFailed)
        }
    }

    func audioRecorderEncodeErrorDidOccur(_ recorder: AVAudioRecorder, error: Error?) {
        WhispLogger.error("WhispRecorder", "audioRecorderEncodeErrorDidOccur", error)
        resumeOnce(throwing: error ?? WhispError.recordingFailed)
    }
}

// MARK: - Live Activity helpers

@available(iOS 17.0, *)
extension WhispRecorder {
    struct StartedActivity {
        let activity: Activity<WhispActivityAttributes>
        let sessionId: String
    }

    static func startActivity() throws -> StartedActivity? {
        guard ActivityAuthorizationInfo().areActivitiesEnabled else {
            NSLog("[WhispRecorder] Live Activities disabled by user, skipping")
            return nil
        }
        let sessionId = UUID().uuidString
        let attrs = WhispActivityAttributes(
            sessionId: sessionId,
            startedAt: Date()
        )
        let initial = WhispActivityAttributes.ContentState(
            phase: .recording,
            levelDbfs: -160,
            transcriptPreview: "",
            errorMessage: ""
        )
        let a = try Activity.request(
            attributes: attrs,
            content: .init(state: initial, staleDate: Date().addingTimeInterval(60)),
            pushType: nil
        )
        return StartedActivity(activity: a, sessionId: sessionId)
    }

    static func updateActivity(
        _ erased: Any?,
        phase: WhispActivityAttributes.ContentState.Phase,
        level: Float,
        errorMessage: String = ""
    ) async {
        guard let a = erased as? Activity<WhispActivityAttributes> else { return }
        let s = WhispActivityAttributes.ContentState(
            phase: phase,
            levelDbfs: level,
            transcriptPreview: "",
            errorMessage: errorMessage
        )
        await a.update(.init(state: s, staleDate: Date().addingTimeInterval(60)))
    }

    static func endActivity(
        _ erased: Any?,
        phase: WhispActivityAttributes.ContentState.Phase,
        preview: String,
        errorMessage: String = ""
    ) async {
        guard let a = erased as? Activity<WhispActivityAttributes> else { return }
        let s = WhispActivityAttributes.ContentState(
            phase: phase,
            levelDbfs: 0,
            transcriptPreview: String(preview.prefix(80)),
            errorMessage: errorMessage
        )
        await a.end(
            .init(state: s, staleDate: nil),
            dismissalPolicy: .after(Date().addingTimeInterval(4))
        )
    }
}

// MARK: - Stop signal plumbing (Darwin notification + foreground observer)

@available(iOS 16.0, *)
extension WhispRecorder {
    static var appGroupDefaults: UserDefaults? {
        UserDefaults(suiteName: whispAppGroupSuite)
    }

    static func stopKey(_ sessionId: String) -> String {
        whispStopKey(sessionId)
    }

    @MainActor
    static func installForegroundStopObserver(_ onStop: @escaping () -> Void) -> NSObjectProtocol? {
        let started = Date()
        let debounce: TimeInterval = 1.5
        return NotificationCenter.default.addObserver(
            forName: UIApplication.didBecomeActiveNotification,
            object: nil,
            queue: .main
        ) { _ in
            guard Date().timeIntervalSince(started) >= debounce else {
                NSLog("[WhispRecorder] foreground activation within debounce, ignoring")
                return
            }
            NSLog("[WhispRecorder] foreground re-entry, stop signal")
            onStop()
        }
    }

    func installDarwinStopObserver(sessionId: String) -> UnsafeMutableRawPointer {
        let box = DarwinStopContext(sessionId: sessionId, flag: stopRequested)
        let ctx = Unmanaged.passRetained(box).toOpaque()
        let center = CFNotificationCenterGetDarwinNotifyCenter()
        CFNotificationCenterAddObserver(
            center,
            ctx,
            { _, ctx, _, _, _ in
                guard let ctx else { return }
                let box = Unmanaged<DarwinStopContext>.fromOpaque(ctx).takeUnretainedValue()
                let authorized = WhispRecorder.appGroupDefaults?
                    .bool(forKey: WhispRecorder.stopKey(box.sessionId)) ?? false
                guard authorized else {
                    NSLog("[WhispRecorder] ignoring unauthenticated darwin stop notification")
                    return
                }
                NSLog("[WhispRecorder] authenticated darwin stop notification, setting flag")
                box.flag.set()
            },
            whispStopDarwinNotification as CFString,
            nil,
            .deliverImmediately
        )
        return ctx
    }

    func removeDarwinStopObserver(_ ctx: UnsafeMutableRawPointer) {
        let center = CFNotificationCenterGetDarwinNotifyCenter()
        CFNotificationCenterRemoveEveryObserver(center, ctx)
        Unmanaged<DarwinStopContext>.fromOpaque(ctx).release()
    }
}
#endif
