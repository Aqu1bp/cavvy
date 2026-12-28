import Foundation

@main
struct CheckAge {
    static func main() {
        let now = Date(timeIntervalSince1970: 1_782_000_000)
        var checked = 0
        while let line = readLine() {
            let parts = line.split(separator: " ")
            let d = now.addingTimeInterval(-Double(parts[0])! / 1000)
            let got = ago(d, now)
            if parts[1] == "date" {
                let day = Date.FormatStyle.dateTime.day().month(.abbreviated)
                let sameYear = Calendar.current.isDate(d, equalTo: now, toGranularity: .year)
                precondition(got == d.formatted(sameYear ? day : day.year()), line)
            } else {
                precondition(got == parts[1], line)
            }
            checked += 1
        }
        precondition(checked > 0)
    }
}
