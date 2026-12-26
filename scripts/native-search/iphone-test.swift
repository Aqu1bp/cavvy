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
        for i in 0..<6 {
            field.typeText("auth")
            sleep(1)
            XCTAssert(title.waitForExistence(timeout: 10), "No titles found")
            if !previous { XCTAssert(title.label.contains("Auth"), "The exact title isn't first") }
            clear(4)
            field.typeText("saffron")
            // Looking for an element keeps the app's main thread busy: not while the search is timed.
            sleep(2)
            XCTAssert(message.waitForExistence(timeout: 10), "No messages found")
            if !previous { XCTAssert(message.label.contains("Found saffron on page"), "The message shows its Markdown") }
            if i < 5 { clear(7) }
        }
        if !previous {
            // The session list behind the sheet is also scrollable. Swipe only
            // the results, until SwiftUI has laid out the lazy footer on screen.
            let results = app.scrollViews["find.results.30"].firstMatch
            XCTAssert(results.waitForExistence(timeout: 5), "Expected a first page of 30 messages")
            let more = results.buttons.matching(has("Search for more messages")).firstMatch
            for _ in 0..<10 {
                if more.exists && more.isHittable { break }
                results.swipeUp(velocity: .fast)
            }
            XCTAssert(more.waitForExistence(timeout: 5), "No way to request the remaining matches")
            XCTAssert(more.isHittable, "Cannot tap the button for more messages")
            XCTAssertEqual(more.label, "Search for more messages")
            more.tap()
            let expanded = app.scrollViews["find.results.40"].firstMatch
            XCTAssert(expanded.waitForExistence(timeout: 10), "The larger search did not show 40 messages")
            XCTAssertFalse(expanded.buttons.matching(has("Search for more messages")).firstMatch.exists, "Unexpected third page")
        }
        message.tap()
        if !previous {
            XCTAssert(app.staticTexts["1 of 1"].firstMatch.waitForExistence(timeout: 20), "The message didn't open at its match")
            XCTAssert(app.descendants(matching: .any).matching(has("Found saffron on page")).firstMatch.exists, "The message isn't on screen")
        }
        // The timings are written a moment after the last search.
        sleep(1)
    }
}
