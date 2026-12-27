/// The main thread can receive one echo for several edits, including
/// multiple visits to the same text. Only a newer local edit takes priority.
struct FieldEdits {
    private var latest = 0

    mutating func next(after acknowledged: Int) -> Int {
        latest = max(latest, acknowledged) + 1
        return latest
    }

    func accepts(_ acknowledged: Int) -> Bool { acknowledged >= latest }
}
