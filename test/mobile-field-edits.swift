// Run with the phone's Core/FieldEdits.swift on the Mac.
@main
struct CheckFieldEdits {
    static func main() {
        var edits = FieldEdits()
        var field = ""
        func type(_ text: String, through: Int = 0) -> Int {
            field = text
            return edits.next(after: through)
        }
        func show(_ text: String, through: Int) {
            if edits.accepts(through) { field = text }
        }
        let first = type("fix")
        _ = type("fi")
        let last = type("fix")
        show("fi", through: first + 1)
        precondition(field == "fix")
        // Main thread receives only the last echo. Generate, then Undo.
        show("fix", through: last)
        show("Generated", through: last)
        precondition(field == "Generated")
        show("fix", through: last)
        precondition(field == "fix")
        _ = type("newer", through: last)
        show("Late", through: last)
        precondition(field == "newer")
        var reopened = FieldEdits()
        precondition(reopened.next(after: last) > last)
    }
}
