// On an ephemeral iOS simulator. XCTest applies the requested gestures. The
// screenshots are taken independently by simctl and read on the Mac with Vision.
import XCTest

final class PhoneInput: XCTestCase {
    @MainActor
    func testInput() async throws {
        let app = XCUIApplication(bundleIdentifier: "dev.cavvy.prototype")
        let springboard = XCUIApplication(bundleIdentifier: "com.apple.springboard")
        let url = URL(string: "http://127.0.0.1:57727/input")!
        var result: [String: Any] = ["ready": true]
        for _ in 0..<18000 {
            var request = URLRequest(url: url)
            request.httpMethod = "POST"
            request.timeoutInterval = 180
            request.httpBody = try JSONSerialization.data(withJSONObject: result)
            let (data, _) = try await URLSession.shared.data(for: request)
            let task = try JSONSerialization.jsonObject(with: data) as! [String: Any]
            result = ["ok": true]
            switch task["op"] as! String {
            case "done": return
            case "wait": try await Task.sleep(nanoseconds: 130_000_000)
            case "touch":
                let x = (task["x"] as! NSNumber).doubleValue
                let y = (task["y"] as! NSNumber).doubleValue
                let target = task["system"] as? Bool == true ? springboard : app
                target.coordinate(withNormalizedOffset: CGVector(dx: x, dy: y)).tap()
            case "swipe": app.swipeDown()
            case "type": app.typeText(" for later")
            case "newSession":
                // A control in Cavvy. Don't send this one to SpringBoard, even
                // if its accessibility tree happens to include the app's buttons.
                let button = app.buttons["New session"].firstMatch
                guard button.waitForExistence(timeout: 8) else {
                    result = ["found": false]
                    continue
                }
                for _ in 0..<50 {
                    if app.state == .runningForeground && button.isHittable { break }
                    try await Task.sleep(nanoseconds: 100_000_000)
                }
                let ready = app.state == .runningForeground && button.isHittable
                let f = button.frame
                let whereOnButton = (task["position"] as! NSNumber).doubleValue
                result = ["found": true, "ready": ready, "x": f.minX, "y": f.minY, "width": f.width, "height": f.height]
                if ready {
                    button.coordinate(withNormalizedOffset: CGVector(dx: whereOnButton, dy: 0.5)).tap()
                }
            case "button":
                let label = task["label"] as! String
                if springboard.buttons[label].firstMatch.exists {
                    springboard.buttons[label].firstMatch.tap()
                } else if app.buttons[label].firstMatch.exists {
                    app.buttons[label].firstMatch.tap()
                } else {
                    result = ["found": false]
                }
            case "pick":
                let label = task["label"] as! String
                let row = app.descendants(matching: .any).matching(NSPredicate(format: "label == %@", label)).firstMatch
                if row.waitForExistence(timeout: 5) {
                    row.tap()
                    result = ["found":true]
                } else {
                    result = ["found":false]
                }
            case "describe":
                do {
                    let root = try app.snapshot()
                    var stack = [root]
                    var nodes = [[String: Any]]()
                    while let n = stack.popLast() {
                        stack.append(contentsOf: n.children)
                        let role: String
                        switch n.elementType {
                        case .button: role = "AXButton"
                        case .textView: role = "AXTextArea"
                        case .textField: role = "AXTextField"
                        default:
                            if !n.label.contains("Boarding checklist") { continue }
                            role = "label"
                        }
                        let r = n.frame
                        if !r.intersects(root.frame) || r.width < 1 || r.height < 1 { continue }
                        let label = ["Send", "Show earlier", "Allow", "Try again"].first(where: { $0 == n.label }) ?? (n.label.contains("Boarding checklist") ? "Boarding checklist" : "")
                        let draft = (n.value as? String)?.contains("Keep my draft") == true
                        nodes.append(["frame": [r.minX,r.minY,r.width,r.height], "role":role, "label":label, "value":draft ? "Keep my draft" : ""])
                    }
                    result = ["nodes":nodes, "width":root.frame.width, "height":root.frame.height]
                } catch { result = ["nodes":[]] }
            default: XCTFail("Unrecognized test action"); return
            }
        }
        XCTFail("The input driver did not finish")
    }
}
