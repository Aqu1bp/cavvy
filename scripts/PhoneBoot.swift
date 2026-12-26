import Foundation
import Security

struct LinkError: Error { let message: String; var code: String? = nil }

@main struct PhoneBoot {
    static func main() throws {
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: folder) }
        let script = try String(contentsOfFile: CommandLine.arguments[1], encoding: .utf8)
        let on = CommandLine.arguments[2] == "foreground"
        let done = DispatchSemaphore(value: 0)
        let start = DispatchTime.now()
        let engine = Engine(folder: folder, emitted: { id, value, _ in
            guard id == "sessions", value.loaded.bool, value.machines.exists, value.machines.list.isEmpty, value.rows.exists else { return }
            done.signal()
        }, log: { line in
            // Only the category. Never print a raw exception, path or phone script.
            for word in ["exception:", "view sessions:", "ReferenceError", "SyntaxError", "TypeError", "RangeError"] where line.contains(word) {
                print("Core log category", word)
            }
        })
        engine.start(script: script, name: "Phone", background: !on)
        for name in ["sessions", "toasts", "at", "sheets", "outside"] { engine.tell("open", [name, name, "{}"]) }
        engine.tell("shown", [true])
        while done.wait(timeout: .now()) != .success {
            guard DispatchTime.now() < start + .seconds(12) else { print("First list never arrived"); exit(1) }
            RunLoop.main.run(until: Date().addingTimeInterval(0.005))
        }
        print((DispatchTime.now().uptimeNanoseconds - start.uptimeNanoseconds)/1_000_000)
    }
}
