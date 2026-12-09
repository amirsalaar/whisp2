#if canImport(UIKit)
import AppIntents
import AudioToolbox
import Foundation
import UIKit

// MARK: - Record and Transcribe Intent

@available(iOS 16.0, *)
struct WhispRecordIntent: AppIntent {
    static var title: LocalizedStringResource = "Record & Transcribe"
    static var description = IntentDescription("Hold Action Button to record speech, result is copied to clipboard.")
    // Brings Whisp to foreground so AVAudioSession activation succeeds and
    // the AppIntent runs in the host process with direct Rust FFI access.
    static var openAppWhenRun: Bool = true

    func perform() async throws -> some IntentResult & ReturnsValue<String> {
        WhispLogger.log("WhispIntent", "perform() started")

        // Action Button re-press while a session is live: signal stop and exit.
        if let activeId = WhispRecorder.currentSessionId() {
            WhispLogger.log("WhispIntent", "active session \(activeId), signalling stop and exiting")
            whispPostStopNotification(sessionId: activeId)
            return .result(value: "")
        }

        let recorder = WhispRecorder()
        let text: String
        do {
            text = try await recorder.recordAndTranscribe()
        } catch {
            WhispRecorder.setActiveSession(nil)
            WhispLogger.error("WhispIntent", "recordAndTranscribe failed", error)
            throw error
        }

        WhispLogger.log("WhispIntent", "transcription complete: \(text.count) chars")
        let playSound = WhispRustBridge.shouldPlayCompletionSound()

        await MainActor.run {
            if !text.isEmpty {
                UIPasteboard.general.string = text
            }
            UINotificationFeedbackGenerator().notificationOccurred(.success)
            if playSound {
                AudioServicesPlaySystemSound(1054)
            }
        }

        return .result(value: text)
    }
}

// MARK: - App Shortcuts (Action Button mapping)

@available(iOS 16.4, *)
struct WhispShortcuts: AppShortcutsProvider {
    static var appShortcuts: [AppShortcut] {
        AppShortcut(
            intent: WhispRecordIntent(),
            phrases: [
                "Record with \(.applicationName)",
                "Transcribe with \(.applicationName)",
                "Start \(.applicationName)",
            ],
            shortTitle: "Record & Transcribe",
            systemImageName: "mic.fill"
        )
    }
}
#endif
