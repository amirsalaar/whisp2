#if canImport(UIKit)
import Foundation
import UIKit

// MARK: - Rust FFI declarations
//
// Symbols statically linked into whisp_rs_lib.a inside the host app process.
// WhispRecordIntent sets openAppWhenRun = true, so it runs in the host process
// and shares AppState, WhisperCtxCache, SqlitePool, and the Tauri event bus.
// See src-tauri/src/ffi.rs.

@_silgen_name("whisp_transcribe_and_record_wav")
private func whisp_transcribe_and_record_wav(
    _ wavPath: UnsafePointer<CChar>,
    _ errOut: UnsafeMutablePointer<UnsafeMutablePointer<CChar>?>?
) -> UnsafeMutablePointer<CChar>?

@_silgen_name("whisp_should_play_completion_sound")
private func whisp_should_play_completion_sound() -> Bool

@_silgen_name("whisp_free_string")
private func whisp_free_string(_ s: UnsafeMutablePointer<CChar>?)

enum WhispError: LocalizedError {
    case recordingFailed
    case transcriptionFailed(String)

    var errorDescription: String? {
        switch self {
        case .recordingFailed:
            return "Recording failed."
        case .transcriptionFailed(let msg):
            return "Transcription failed: \(msg)"
        }
    }
}

@available(iOS 16.0, *)
enum WhispRustBridge {
    /// Delegates WAV transcription, provider routing (OpenAI, Groq, Gemini,
    /// Local Whisper), retry, dictionary correction, SQLite history persistence,
    /// and WebView event emission to the shared Rust pipeline.
    static func transcribeAndRecord(wavURL: URL) async throws -> String {
        let bgTaskId = await UIApplication.shared.beginBackgroundTask(withName: "WhispTranscribe")
        defer {
            if bgTaskId != .invalid {
                Task { @MainActor in
                    UIApplication.shared.endBackgroundTask(bgTaskId)
                }
            }
        }

        var errPtr: UnsafeMutablePointer<CChar>? = nil
        let resultPtr: UnsafeMutablePointer<CChar>? = wavURL.path.withCString { wav in
            whisp_transcribe_and_record_wav(wav, &errPtr)
        }

        if let resultPtr {
            let text = String(cString: resultPtr)
            whisp_free_string(resultPtr)
            return text
        }

        let msg: String
        if let errPtr {
            msg = String(cString: errPtr)
            whisp_free_string(errPtr)
        } else {
            msg = "Unknown transcription error"
        }
        WhispLogger.error("WhispRustBridge", "transcribeAndRecord failed: \(msg)")
        throw WhispError.transcriptionFailed(msg)
    }

    static func shouldPlayCompletionSound() -> Bool {
        whisp_should_play_completion_sound()
    }
}
#endif
