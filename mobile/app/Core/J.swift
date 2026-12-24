import Foundation

/// A JSON value as the core sends it, read by name: `row.title.string`. Nothing is copied out until it's asked for.
@dynamicMemberLookup struct J: Equatable, @unchecked Sendable {
    let v: Any?
    init(_ v: Any? = nil) { self.v = v is NSNull ? nil : v }
    static func parse(_ text: String) -> J { J(try? JSONSerialization.jsonObject(with: Data(text.utf8), options: .fragmentsAllowed)) }
    subscript(dynamicMember k: String) -> J { J((v as? [String: Any])?[k]) }
    subscript(_ k: String) -> J { J((v as? [String: Any])?[k]) }
    subscript(_ i: Int) -> J { let a = v as? [Any]; return J(a.flatMap { $0.indices.contains(i) ? $0[i] : nil }) }
    var string: String? { v as? String }
    var str: String { v as? String ?? "" }
    var bool: Bool { (v as? NSNumber)?.boolValue ?? false }
    var double: Double? { (v as? NSNumber)?.doubleValue }
    var int: Int? { (v as? NSNumber)?.intValue }
    var list: [J] { (v as? [Any])?.map(J.init) ?? [] }
    var strings: [String] { (v as? [Any])?.compactMap { $0 as? String } ?? [] }
    var dict: [String: J] { (v as? [String: Any])?.mapValues(J.init) ?? [:] }
    var exists: Bool { v != nil }
    /// A time in ms since 1970.
    var date: Date? { double.map { Date(timeIntervalSince1970: $0 / 1000) } }
    static func == (a: J, b: J) -> Bool {
        switch (a.v, b.v) { case (nil, nil): true; case let (x?, y?): (x as AnyObject).isEqual(y); default: false }
    }
}

func jsonText(_ v: Any) -> String {
    guard let d = try? JSONSerialization.data(withJSONObject: v, options: [.fragmentsAllowed, .sortedKeys]) else { return "null" }
    return String(decoding: d, as: UTF8.self)
}
