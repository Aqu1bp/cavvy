from pathlib import Path
import sys, json
d=Path(sys.argv[1])
s=Path('mobile/app/App/Store.swift').read_text()
file=s[s.index('@MainActor @Observable final class Live'):s.index('/// Draws from a view:')]
file+=s[s.index('@MainActor @Observable final class Store'):s.index('    func row(_ id:')]
file=file.replace('URL.applicationSupportDirectory.appending(path: "list.json")','URL(fileURLWithPath: CommandLine.arguments[1])')
file=file.replace('URL.applicationSupportDirectory.appending(path: "core")','URL(fileURLWithPath: CommandLine.arguments[1])')
file=file.replace('    nonisolated static let link = Link(key: { try phoneKey() })','')
file='''import Foundation
import Observation
final class Engine: @unchecked Sendable {
   init(folder: URL, emitted: @escaping @Sendable (String, J, String) -> Void, log: @escaping @Sendable (String) -> Void) {}
   func tell(_ name:String, _ values: [Any]) {}
}
enum Background { static func heard() {} }
enum Alerts { static func badge(_ n:Int) {} }
enum Island { static func sync() {} }
enum Terminals { static func feed(_ tab:String, _ out:J) {} }
'''+file+'''
    var machine:String?
    var needs:[String] { [] }
    func follow(){}
    func asked(){}
    func start() {
        sessions = Live("sessions", id: Self.listID); toasts = Live("toasts"); at = Live("at"); asks = Live("sheets"); outside = Live("outside")
    }
    func reload() { stand() }
    func hide() { keepList() }
}
'''
(d/'IsolatedStore.swift').write_text(file)

rows = [dict(id="example-"+str(i), title="Review synthetic project "+str(i), project="acme-platform", status="idle", machine="server", day="Today", model="mock", provider="test", pinned=False, at=i, word="Finished") for i in range(300)]
payload=dict(loaded=True, machines=[{"key": "server"}], rows=rows)
(d/"sample.json").write_text(json.dumps(payload,separators=(",",":")))
(d/"CheckList.swift").write_text(r"""import Foundation

@main struct CheckList {
    @MainActor static func main() async throws {
        let st = Store.shared
        st.start()
        let url=URL(fileURLWithPath:CommandLine.arguments[1])
        try? FileManager.default.removeItem(at:url)
        let complete = #"{"loaded":true,"machines":[{"key":"server"}],"rows":[{"title":"✈️ café \\ hello / 😃"}]}"#
        let latest = #"{"loaded":true,"machines":[{"key":"server"}],"rows":[{"title":"On time"}]}"#
        let loading = #"{"early":true,"machines":[{"key":"server"}],"rows":[]}"#
        let front = #"{"loaded":true,"machines":[{"key":"server","partial":true}],"rows":[{"title":"One"}]}"#
        let other = #"{"early":true,"machines":[{"key":"another"}],"rows":[]}"#
        let removed = #"{"loaded":true,"machines":[],"rows":[]}"#
        func put(_ s:String){ Store.inbox.put(st.sessions.id,J.parse(s),s) }
        func settled() async throws { try await Task.sleep(for:.milliseconds(40)) }
        func expect(_ s:String) {
            let found=try? String(contentsOf:url,encoding:.utf8)
            precondition(found==s)
        }
        put(front)
        try await settled()
        expect(front)
        put(complete)
        try await settled()
        expect(complete)
        st.reload()
        put(loading)
        try await settled()
        precondition(st.standing && st.rows.count==1)
        st.hide()
        expect(complete)
        put(front)
        try await settled()
        st.hide()
        expect(complete)
        put(complete);put(latest)
        Store.inbox.put(st.toasts.id,J.parse("{}"),"{}")
        try await settled()
        precondition(!st.standing && st.rows.first?.title.str=="On time")
        st.hide()
        expect(latest)
        st.reload()
        put(other)
        try await settled()
        precondition(!st.standing && st.rows.isEmpty)
        expect(other)
        put(removed)
        try await settled()
        expect(removed)
        st.reload()
        put(loading);put(complete)
        try await settled()
        expect(complete)
        st.reload()
        put(loading)
        try await Task.sleep(for:.milliseconds(3200))
        precondition(!st.standing)
        st.hide()
        expect(complete)
        put(latest)
        try await settled()
        st.hide()
        expect(latest)
        let text=try String(contentsOfFile:CommandLine.arguments[2],encoding:.utf8)
        put(text)
        try await settled()
        st.hide()
        expect(text)
        var t=[Double](), old=[Double]()
        for _ in 0..<51 {
            let now=Date()
            st.hide()
            t.append(Date().timeIntervalSince(now)*1000)
            let base=Date()
            let names=st.machines.map { $0["key"].str }
            let before=Data(jsonText(st.sessions.v.v ?? [:]).utf8)
            try before.write(to:url,options:[.atomic,.completeFileProtectionUntilFirstUserAuthentication])
            old.append(Date().timeIntervalSince(base)*1000)
            precondition(!names.isEmpty && before.count > 20000)
        }
        print("Passed initial, partial, complete, offline, remove, replace, coalesced updates, saved list on relaunch, Unicode and exact list bytes")
        print("Median ms for keepList of", st.rows.count, "rows",t.sorted()[25], "previous",old.sorted()[25])
    }
}
""")
