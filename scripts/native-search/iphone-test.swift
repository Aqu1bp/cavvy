import XCTest

/// Search as a person uses it: the button, the keyboard, what's on screen, a tap on a result.
final class SearchTest: XCTestCase {
    @MainActor func testSearch() {
        continueAfterFailure = false
        // The previous build may show the wrong title first, or raw Markdown. Its searches still have to finish.
        let previous = "@BUILD@" == "before"
        let app = XCUIApplication()
        app.launch()
        func has(_ text: String) -> NSPredicate { NSPredicate(format: "label CONTAINS %@", text) }
        XCTAssert(app.descendants(matching: .any).matching(has("Audit the homepage")).firstMatch.waitForExistence(timeout: 60), "No sessions in the list")
        app.buttons["Search"].firstMatch.tap()
        let field = app.textFields.firstMatch, found = app.scrollViews.descendants(matching: .any)
        XCTAssert(field.waitForExistence(timeout: 10), "No search field")
        field.tap()
        // Both the active and the archived list are in by then.
        sleep(3)
        func clear(_ n: Int) { field.typeText(String(repeating: XCUIKeyboardKey.delete.rawValue, count: n)) }

        let title = found.matching(NSCompoundPredicate(orPredicateWithSubpredicates: [has("Auth"), has("Audit")])).firstMatch
        let message = found.matching(has("saffron")).firstMatch
        // Read both labels on both builds. Only the proposed build has to
        // fix the old ranking and Markdown, but the UI work should match.
        for i in 0..<6 {
            field.typeText("auth")
            sleep(1)
            XCTAssert(title.waitForExistence(timeout: 10), "No titles found")
            XCTAssert(title.label.contains("Auth") || previous, "The exact title isn't first")
            clear(4)
            field.typeText("saffron")
            // Looking for an element keeps the app's main thread busy: not while the search is timed.
            sleep(2)
            XCTAssert(message.waitForExistence(timeout: 10), "No messages found")
            XCTAssert(message.label.contains("Found saffron on page") || previous, "The message shows its Markdown")
            if i < 5 { clear(7) }
        }
        if !previous {
            let results = app.scrollViews["find.results.30"].firstMatch
            XCTAssert(results.waitForExistence(timeout: 5), "Expected a first page of 30 messages")
            // The action should be reachable with the keyboard up, before any scrolling.
            let more = app.buttons["find.more"].firstMatch
            XCTAssert(more.waitForExistence(timeout: 5), "No way to request the remaining matches")
            XCTAssert(more.isHittable, "Cannot tap the button for more messages")
            XCTAssertEqual(more.label, "Search for more messages")
            more.tap()
            let expanded = app.scrollViews["find.results.40"].firstMatch
            XCTAssert(expanded.waitForExistence(timeout: 10), "The larger search did not show 40 messages")
            XCTAssertFalse(more.exists, "Unexpected third page")
        }
        let tapped = message.label
        message.tap()
        if !previous {
            let count = app.staticTexts["1 of 1"].firstMatch
            guard count.waitForExistence(timeout: 20) else {
                if app.scrollViews["find.results.40"].exists { return XCTFail("The results sheet stayed open after the tap") }
                if app.staticTexts["No matches"].exists { return XCTFail("The conversation found no matches") }
                if app.buttons["Next match"].exists { return XCTFail("The conversation opened Find without the expected count") }
                return XCTFail("The conversation's Find bar is missing after the tap")
            }
            // All 40 messages match. Only one has the page number we tapped.
            guard let range = tapped.range(of: #"Found saffron on page [0-9]+\."#, options: .regularExpression) else {
                return XCTFail("The selected search result lacks its page number")
            }
            let opened = app.descendants(matching: .any).matching(has(String(tapped[range]))).firstMatch
            XCTAssert(opened.waitForExistence(timeout: 10), "The tapped message isn't on screen")
            XCTAssert(count.exists, "The conversation lost the match while displaying the message")
        }
        // Closing Find starts the same stream of replies in each private test build.
        let close = app.buttons["Close"].firstMatch
        XCTAssert(close.waitForExistence(timeout: 10), "Missing Find close button")
        close.tap()
        let detail = app.staticTexts.matching(has("Checking the test report")).firstMatch
        if previous {
            let either = NSCompoundPredicate(orPredicateWithSubpredicates: [has("Working"), has("Checking the test report")])
            XCTAssert(app.staticTexts.matching(either).firstMatch.waitForExistence(timeout: 30), "No status after steering")
        } else {
            XCTAssert(detail.waitForExistence(timeout: 30), "Steering hid the activity")
        }
    }
}
