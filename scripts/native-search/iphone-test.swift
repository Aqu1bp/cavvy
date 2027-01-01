import XCTest

/// Search as a person uses it: the button, the keyboard, what's on screen, a tap on a result.
final class SearchTest: XCTestCase {
    @MainActor private func openPanels(_ app: XCUIApplication) {
        let chat = app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", "List update 9")).firstMatch
        XCTAssert(chat.waitForExistence(timeout: 60))
        chat.tap()
        let panels = app.buttons["Panels"].firstMatch
        XCTAssert(panels.waitForExistence(timeout: 20))
        panels.tap()
    }

    @MainActor private func openChanges(_ app: XCUIApplication) {
        openPanels(app)
        let changes = app.buttons["Changes"].firstMatch
        XCTAssert(changes.waitForExistence(timeout: 10))
        changes.tap()
    }

    @MainActor func testPluginSearch() {
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launch()
        defer { app.terminate() }
        let list = app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", "List update 9")).firstMatch
        XCTAssert(list.waitForExistence(timeout: 60))
        for text in ["Menu", "Settings", "Mac", "Plugins", "Discover"] {
            let button = app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", text)).firstMatch
            XCTAssert(button.waitForExistence(timeout: 15), "Missing \(text)")
            button.tap()
        }
        let field = app.textFields["Search plugins"].firstMatch
        XCTAssert(field.waitForExistence(timeout: 15))
        let first = app.buttons.matching(NSPredicate(format: "label CONTAINS %@", "Item 0")).firstMatch
        XCTAssert(first.waitForExistence(timeout: 15))
        field.tap()
        field.typeText("needle")
        XCTAssertTrue(first.wait(for: \.exists, toEqual: false, timeout: 10))
        let last = app.buttons.matching(NSPredicate(format: "label CONTAINS %@", "Item 199")).firstMatch
        XCTAssert(last.waitForExistence(timeout: 10))
        last.tap()
        XCTAssert(app.buttons["Install for me"].firstMatch.waitForExistence(timeout: 10))
        XCTAssertFalse(app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "This project")).firstMatch.exists)
        XCUIDevice.shared.press(.home)
    }

    @MainActor func testProviderKey() {
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launch()
        defer { app.terminate() }
        let list = app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", "List update 9")).firstMatch
        XCTAssert(list.waitForExistence(timeout: 60))
        for text in ["Menu", "Settings", "Mac", "Providers"] {
            let button = app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", text)).firstMatch
            XCTAssert(button.waitForExistence(timeout: 15), "Missing \(text)")
            button.tap()
        }
        let field = app.secureTextFields.firstMatch
        XCTAssert(field.waitForExistence(timeout: 15))
        field.tap()
        field.typeText("fixture")
        let add = app.buttons["Add"].firstMatch
        XCTAssert(add.waitForExistence(timeout: 10))
        add.tap()
        XCTAssert(add.waitForNonExistence(timeout: 10), "The saved key was left in the field")
        XCTAssert(field.exists)
        XCUIDevice.shared.press(.home)
    }

    @MainActor func testProviderAccount() {
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launch()
        defer { app.terminate() }
        let list = app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", "List update 9")).firstMatch
        XCTAssert(list.waitForExistence(timeout: 60))
        for text in ["Menu", "Settings", "Mac", "Providers", "Sample provider", "Add account"] {
            let button = app.buttons.matching(NSPredicate(format: "label CONTAINS %@", text)).firstMatch
            XCTAssert(button.waitForExistence(timeout: 15), "Missing \(text)")
            button.tap()
        }
        let field = app.textFields.firstMatch
        XCTAssert(field.waitForExistence(timeout: 15))
        field.tap()
        field.typeText("Bad!")
        let save = app.buttons["Create and sign in"].firstMatch
        XCTAssert(save.waitForExistence(timeout: 10))
        save.tap()
        let warning = app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "plain characters")).firstMatch
        XCTAssert(warning.waitForExistence(timeout: 10))
        XCTAssertEqual(field.value as? String, "Bad!")
        XCUIDevice.shared.press(.home)
    }

    @MainActor func testProviderVariables() {
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launch()
        defer { app.terminate() }
        let list = app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", "List update 9")).firstMatch
        XCTAssert(list.waitForExistence(timeout: 60))
        for text in ["Menu", "Settings", "Mac", "Providers", "Sample provider", "Environment variables"] {
            let button = app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", text)).firstMatch
            XCTAssert(button.waitForExistence(timeout: 15), "Missing \(text)")
            button.tap()
        }
        let field = app.textFields.matching(NSPredicate(format: "value == %@", "COLOR")).firstMatch
        XCTAssert(field.waitForExistence(timeout: 15))
        XCTAssert(app.secureTextFields.firstMatch.exists)
        field.tap()
        field.typeText("-")
        let warning = app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "Letters, digits and _ only")).firstMatch
        XCTAssert(warning.waitForExistence(timeout: 10))
        let save = app.buttons["Save"].firstMatch
        XCTAssert(save.exists)
        XCTAssertFalse(save.isEnabled)
        XCUIDevice.shared.press(.home)
    }

    @MainActor func testUsage() {
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launch()
        defer { app.terminate() }
        let list = app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", "List update 9")).firstMatch
        XCTAssert(list.waitForExistence(timeout: 60))
        for text in ["Menu", "Settings", "Usage"] {
            let item = app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", text)).firstMatch
            XCTAssert(item.waitForExistence(timeout: 15))
            item.tap()
        }
        XCTAssert(app.staticTexts["$12.50"].firstMatch.waitForExistence(timeout: 15))
        let cost = app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "Cost")).firstMatch
        XCTAssert(cost.waitForExistence(timeout: 10))
        cost.tap()
        let tokens = app.buttons["Tokens"].firstMatch
        XCTAssert(tokens.waitForExistence(timeout: 10))
        tokens.tap()
        XCTAssert(app.staticTexts["700 tokens"].firstMatch.waitForExistence(timeout: 15))
    }

    @MainActor func testReviewFiles() {
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launch()
        defer { app.terminate() }
        openPanels(app)
        let github = app.buttons["GitHub"].firstMatch
        XCTAssert(github.waitForExistence(timeout: 10))
        github.tap()
        let item = app.buttons.matching(NSPredicate(format: "label CONTAINS %@", "Review sample")).firstMatch
        XCTAssert(item.waitForExistence(timeout: 15))
        item.tap()
        let files = app.buttons["Files 100"].firstMatch
        XCTAssert(files.waitForExistence(timeout: 15))
        files.tap()
        let row = app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", "file-0.ts")).firstMatch
        XCTAssert(row.waitForExistence(timeout: 15))
        let finish = app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "Finish review")).firstMatch
        XCTAssert(finish.waitForExistence(timeout: 10))
        finish.tap()
        let send = app.buttons["Send review"].firstMatch
        XCTAssert(send.waitForExistence(timeout: 10))
        XCTAssertTrue(send.isEnabled)
        if "@BUILD@" == "after" {
            XCTAssert(app.staticTexts["gone.ts, line 1"].firstMatch.waitForExistence(timeout: 10))
            XCTAssert(app.staticTexts["Check the old file"].firstMatch.exists)
            let remove = app.buttons["Remove comment"].firstMatch
            XCTAssert(remove.waitForExistence(timeout: 10))
            remove.tap()
            XCTAssert(remove.waitForNonExistence(timeout: 10))
            XCTAssertFalse(send.isEnabled)
        }
    }

    @MainActor func testMcpServers() {
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launch()
        defer { app.terminate() }
        openPanels(app)
        for label in ["MCP servers", "Sample books"] {
            let button = app.buttons.matching(NSPredicate(format: "label CONTAINS %@", label)).firstMatch
            XCTAssertTrue(button.waitForExistence(timeout: 15), "Missing \(label)")
            button.tap()
        }
        XCTAssertTrue(app.staticTexts["read-sample-books"].firstMatch.waitForExistence(timeout: 15))
        XCTAssertTrue(app.staticTexts["--sample"].firstMatch.exists)
        let approve = app.buttons["Approve and connect"].firstMatch
        XCTAssertTrue(approve.waitForExistence(timeout: 10))
        XCTAssertTrue(approve.isEnabled)
        XCTAssertTrue(app.buttons["Reject"].firstMatch.exists)
    }

    @MainActor func testFileDraft() {
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launch()
        defer { app.terminate() }
        openPanels(app)
        let files = app.buttons["Files"].firstMatch
        XCTAssertTrue(files.waitForExistence(timeout: 10))
        files.tap()
        let file = app.buttons.matching(NSPredicate(format: "label CONTAINS %@", "team guide.md")).firstMatch
        XCTAssertTrue(file.waitForExistence(timeout: 15))
        file.tap()
        let edit = app.buttons["Edit"].firstMatch
        XCTAssertTrue(edit.waitForExistence(timeout: 10))
        edit.tap()
        let input = app.textViews.firstMatch
        XCTAssertTrue(input.waitForExistence(timeout: 10))
        XCTAssertTrue((input.value as? String)?.contains("Team guide") == true)
        input.tap()
        input.typeText("draft")
        XCTAssertTrue((input.value as? String)?.contains("draft") == true)
        app.buttons["Discard"].firstMatch.tap()
        XCTAssertTrue(edit.waitForExistence(timeout: 10))
        edit.tap()
        XCTAssertTrue(input.waitForExistence(timeout: 10))
        XCTAssertEqual((input.value as? String)?.trimmingCharacters(in: .whitespacesAndNewlines), "# Team guide")
    }

    @MainActor func testProjectSearch() {
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launch()
        defer { app.terminate() }
        openPanels(app)
        let search = app.buttons["Search in project"].firstMatch
        XCTAssert(search.waitForExistence(timeout: 10))
        search.tap()
        let field = app.textFields["Search in project"].firstMatch
        XCTAssert(field.waitForExistence(timeout: 15))
        field.tap()
        field.typeText("team guide")
        let file = app.staticTexts["team guide.md"].firstMatch
        XCTAssert(file.waitForExistence(timeout: 15))
        let matchCase = app.buttons["Match case"].firstMatch
        matchCase.tap()
        XCTAssert(app.staticTexts["No results"].firstMatch.waitForExistence(timeout: 15))
        matchCase.tap()
        XCTAssert(file.waitForExistence(timeout: 15))
    }

    @MainActor func testBranches() {
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launch()
        defer { app.terminate() }
        openPanels(app)
        let git = app.buttons["Git"].firstMatch
        XCTAssert(git.waitForExistence(timeout: 10))
        git.tap()
        let field = app.textFields["Find or create a branch"].firstMatch
        XCTAssert(field.waitForExistence(timeout: 15))
        let mine = app.buttons.matching(NSPredicate(format: "label CONTAINS %@", "Pull request #17")).firstMatch
        XCTAssertTrue(mine.waitForExistence(timeout: 10))
        let first = app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", "topic-0")).firstMatch
        XCTAssert(first.waitForExistence(timeout: 15))
        field.tap()
        field.typeText("work-99")
        let result = app.buttons.matching(NSPredicate(format: "label CONTAINS %@", "/example/work-99")).firstMatch
        XCTAssertTrue(first.wait(for: \.exists, toEqual: false, timeout: 10))
        XCTAssertTrue(mine.wait(for: \.exists, toEqual: false, timeout: 10))
        XCTAssert(result.waitForExistence(timeout: 10))
    }

    @MainActor private func sessionMenu(_ app: XCUIApplication) {
        let chat = app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", "List update 9")).firstMatch
        XCTAssert(chat.waitForExistence(timeout: 60))
        chat.tap()
        XCTAssert(app.buttons["Panels"].firstMatch.waitForExistence(timeout: 20))
        // The list test renames the summary. The open session has its original title.
        let menu = app.navigationBars.buttons.matching(NSPredicate(format: "label CONTAINS %@ OR label CONTAINS %@", "Audit the homepage 1", "List update 9")).firstMatch
        XCTAssert(menu.waitForExistence(timeout: 15))
        menu.tap()
    }

    @MainActor func testArchivePreview() {
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launch()
        defer { app.terminate() }
        sessionMenu(app)
        let archive = app.buttons["Archive"].firstMatch
        XCTAssert(archive.waitForExistence(timeout: 10))
        archive.tap()
        let preview = app.buttons["Archive and remove worktree"].firstMatch
        XCTAssert(preview.waitForExistence(timeout: 15))
        preview.tap()
        let warning = app.buttons["Delete them and remove"].firstMatch
        XCTAssert(warning.waitForExistence(timeout: 10))
        XCTAssert(app.staticTexts["Deletes its ignored files"].firstMatch.waitForExistence(timeout: 10))
        XCTAssert(app.buttons["keep.tmp"].firstMatch.waitForExistence(timeout: 10))
        let keep = app.buttons["Archive only"].firstMatch
        XCTAssert(keep.waitForExistence(timeout: 10))
        keep.tap()
        XCTAssertTrue(warning.wait(for: \.exists, toEqual: false, timeout: 10))
    }

    @MainActor func testReturnedDraft() {
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launch()
        defer { app.terminate() }
        let chat = app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", "List update 9")).firstMatch
        XCTAssertTrue(chat.waitForExistence(timeout: 60))
        chat.tap()
        XCTAssertTrue(app.buttons["Panels"].firstMatch.waitForExistence(timeout: 20))
        let field = app.descendants(matching: .any).matching(NSPredicate(format: "elementType == %d OR elementType == %d", XCUIElement.ElementType.textView.rawValue, XCUIElement.ElementType.textField.rawValue)).firstMatch
        XCTAssertTrue(field.waitForExistence(timeout: 10))
        field.tap()
        field.typeText("31415")
        let combined = "31415\n\nRecovered note"
        let restored = XCTNSPredicateExpectation(predicate: NSPredicate(format: "value == %@", combined), object: field)
        XCTAssertEqual(XCTWaiter.wait(for: [restored], timeout: 10), .completed)
        field.typeText(String(repeating: XCUIKeyboardKey.delete.rawValue, count: combined.count))
        let cleared = NSPredicate(format: "value == nil OR value == '' OR value == %@", "Reply")
        XCTAssertEqual(XCTWaiter.wait(for: [XCTNSPredicateExpectation(predicate: cleared, object: field)], timeout: 10), .completed)
        XCTAssertTrue(app.staticTexts["const tide = 7;"].firstMatch.waitForExistence(timeout: 10))
        if "@BUILD@" == "after" {
            XCTAssertTrue(app.staticTexts["TypeScript"].firstMatch.waitForExistence(timeout: 10))
        }
        field.tap()
        field.typeText("27182")
        let next = app.staticTexts["Keep the notes"].firstMatch
        XCTAssertTrue(next.waitForExistence(timeout: 10))
        if "@BUILD@" == "after" {
            // The fixture retires the row only if the app sends its numeric queue id.
            let remove = app.buttons["Remove"].firstMatch
            XCTAssertTrue(remove.waitForExistence(timeout: 10))
            remove.tap()
            XCTAssertTrue(next.wait(for: \.exists, toEqual: false, timeout: 10))
        }
        XCTAssertEqual(field.value as? String, "27182")
        field.tap()
        field.typeText(String(repeating: XCUIKeyboardKey.delete.rawValue, count: 5))
        XCTAssertEqual(XCTWaiter.wait(for: [XCTNSPredicateExpectation(predicate: cleared, object: field)], timeout: 10), .completed)
    }

    @MainActor func testRewindPreview() {
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launch()
        defer { app.terminate() }
        sessionMenu(app)
        let rewind = app.buttons["Rewind…"].firstMatch
        XCTAssert(rewind.waitForExistence(timeout: 10))
        rewind.tap()
        let prompt = app.buttons.matching(NSPredicate(format: "label CONTAINS %@", "Explain section 1")).firstMatch
        XCTAssert(prompt.waitForExistence(timeout: 15))
        prompt.tap()
        let only = app.buttons["Conversation only"].firstMatch
        XCTAssert(only.waitForExistence(timeout: 10))
        XCTAssert(only.wait(for: \.isEnabled, toEqual: true, timeout: 10))
        for label in ["Restore both", "Code only"] {
            let button = app.buttons[label].firstMatch
            XCTAssert(button.exists)
            XCTAssertFalse(button.isEnabled)
        }
        app.buttons["Close"].firstMatch.tap()
        let read = app.buttons["Read the plan"].firstMatch
        XCTAssert(read.waitForExistence(timeout: 10))
        read.tap()
        let menu = app.buttons["Plan actions"].firstMatch
        XCTAssert(menu.waitForExistence(timeout: 10))
        menu.tap()
        let saveAs = app.buttons.matching(NSPredicate(format: "label CONTAINS %@", "Save plan")).firstMatch
        XCTAssert(saveAs.waitForExistence(timeout: 10))
        saveAs.tap()
        let save = app.buttons["Save"].firstMatch
        XCTAssert(save.waitForExistence(timeout: 10))
        save.tap()
        let replace = app.buttons["Replace"].firstMatch
        XCTAssert(replace.waitForExistence(timeout: 10))
        let project = app.buttons.matching(NSPredicate(format: "label CONTAINS %@", "This project")).firstMatch
        XCTAssert(project.waitForExistence(timeout: 10))
        project.tap()
        XCTAssert(save.waitForExistence(timeout: 10))
        XCTAssertFalse(replace.exists)
        let path = app.descendants(matching: .any).matching(NSPredicate(format: "value == %@", "/example/project/plans/notes.md")).firstMatch
        XCTAssert(path.waitForExistence(timeout: 10))
    }

    @MainActor func testHiddenLines() {
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launch()
        defer { app.terminate() }
        openChanges(app)
        let gap = app.buttons["Show 4 hidden lines"].firstMatch
        XCTAssertTrue(gap.waitForExistence(timeout: 20))
        gap.tap()
        let row = app.descendants(matching: .any).matching(NSPredicate(format: "label == %@", "Line 1: Context row 1")).firstMatch
        XCTAssertTrue(row.waitForExistence(timeout: 15))
        XCTAssertFalse(gap.exists)
        row.tap()
        let field = app.descendants(matching: .any).matching(NSPredicate(format: "label == %@ OR placeholderValue == %@", "Comment on line 1", "Comment on line 1")).firstMatch
        XCTAssertTrue(field.waitForExistence(timeout: 10))
        field.tap()
        field.typeText("Check here")
        app.buttons["Add comment"].firstMatch.tap()
        let saved = app.staticTexts["Check here"].firstMatch
        XCTAssertTrue(saved.waitForExistence(timeout: 10))
        if "@BUILD@" == "after" {
            app.buttons["Remove comment"].firstMatch.tap()
            XCTAssertTrue(saved.waitForNonExistence(timeout: 10))
            XCTAssertTrue(app.buttons["Commit"].firstMatch.waitForExistence(timeout: 10))
        }
    }

    @MainActor func testCommitDraft() {
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launch()
        defer { app.terminate() }
        openChanges(app)
        let commit = app.buttons["Commit"].firstMatch
        XCTAssert(commit.waitForExistence(timeout: 20))
        XCTAssertTrue(commit.wait(for: \.isEnabled, toEqual: true, timeout: 10))
        commit.tap()
        // The conversation has its own input while the sheet opens. Wait for
        // the sheet to finish reading the files before choosing an editor.
        let generate = app.buttons["Generate"].firstMatch
        XCTAssert(generate.waitForExistence(timeout: 10))
        XCTAssertTrue(generate.wait(for: \.isEnabled, toEqual: true, timeout: 10))
        let submit = app.buttons.matching(NSPredicate(format: "label MATCHES %@", "Commit [0-9]+ files?")).firstMatch
        XCTAssert(submit.waitForExistence(timeout: 10))
        XCTAssertFalse(submit.isEnabled)
        let editors = app.descendants(matching: .any).matching(NSPredicate(format: "elementType == %d OR elementType == %d", XCUIElement.ElementType.textView.rawValue, XCUIElement.ElementType.textField.rawValue))
        let field = editors.firstMatch
        XCTAssert(field.waitForExistence(timeout: 10))
        XCTAssertTrue(field.wait(for: \.isHittable, toEqual: true, timeout: 10))
        field.tap()
        // Separate typing from the delete and retype. FieldEdits tests rapid
        // edits whose acknowledgements arrive together.
        func expectMessage(_ text: String, after step: String) {
            // Ask for a fresh match after each keystroke, then check the editor
            // we typed in. Keep diagnostics free of the contents of the field.
            let match = editors.matching(NSPredicate(format: "value == %@", text)).firstMatch
            let found = match.waitForExistence(timeout: 10)
            let actual = field.value as? String
            if !found || actual != text {
                let prefix = zip(actual ?? "", text).prefix { $0.0 == $0.1 }.count
                XCTFail("Commit after \(step) expected \(text.count) characters. Got \(actual?.count ?? -1), prefix \(prefix), found \(found), submit enabled \(submit.isEnabled), keyboards \(app.keyboards.count)")
            }
        }
        field.typeText("My")
        expectMessage("My", after: "first word")
        // The submit button is enabled by the core, not by the text field.
        XCTAssertTrue(submit.wait(for: \.isEnabled, toEqual: true, timeout: 10))
        field.typeText(" message")
        expectMessage("My message", after: "typing")
        field.typeText(XCUIKeyboardKey.delete.rawValue)
        expectMessage("My messag", after: "delete")
        field.typeText("e")
        expectMessage("My message", after: "retype")
        generate.tap()
        let changed = NSPredicate(format: "value != %@ AND value != nil AND value != ''", "My message")
        XCTAssert(editors.matching(changed).firstMatch.waitForExistence(timeout: 20))
        let generated = field.value as? String
        XCTAssert(generated?.isEmpty == false && generated != "My message")
        let undo = app.buttons["Undo"].firstMatch
        XCTAssert(undo.waitForExistence(timeout: 10), "No Undo for the old message")
        undo.tap()
        expectMessage("My message", after: "Undo")
    }

    @MainActor func testCompareModels() {
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launch()
        defer { app.terminate() }
        let start = app.buttons["New session"].firstMatch
        XCTAssert(start.waitForExistence(timeout: 60))
        start.tap()
        let model = app.buttons["Mock Opus"].firstMatch
        XCTAssert(model.waitForExistence(timeout: 30))
        // The vertical SwiftUI text field can appear as either kind of input.
        let field = app.descendants(matching: .any).matching(NSPredicate(format: "elementType == %d OR elementType == %d", XCUIElement.ElementType.textView.rawValue, XCUIElement.ElementType.textField.rawValue)).firstMatch
        XCTAssert(field.waitForExistence(timeout: 5), "No prompt field")
        field.tap()
        field.typeText("@guide")
        let file = app.buttons.matching(NSPredicate(format: "label CONTAINS %@", "team guide.md")).firstMatch
        XCTAssert(file.waitForExistence(timeout: 10), "Missing file suggestion")
        file.tap()
        field.typeText("Compare")
        let prompt = #"@"team guide.md" Compare"#
        XCTAssertEqual(field.value as? String, prompt)
        model.tap()
        let many = app.buttons["Pick several models"].firstMatch
        XCTAssert(many.waitForExistence(timeout: 10), "No comparison in a Git project")
        many.tap()
        let second = app.buttons.matching(NSPredicate(format: "label CONTAINS %@", "Mock Sonnet")).firstMatch
        XCTAssert(second.waitForExistence(timeout: 5), "No second model")
        // An odd number of taps leaves the second model selected.
        for _ in 0..<7 { second.tap() }
        let search = app.textFields["Search models"].firstMatch
        XCTAssert(search.waitForExistence(timeout: 5))
        search.tap()
        let opus = app.buttons.matching(NSPredicate(format: "label CONTAINS %@", "Mock Opus")).firstMatch
        search.typeText("opus")
        XCTAssert(second.waitForNonExistence(timeout: 5), "Search didn't narrow the list")
        XCTAssert(opus.waitForExistence(timeout: 5), "The matching model disappeared")
        search.typeText(String(repeating: XCUIKeyboardKey.delete.rawValue, count: 4))
        let term = "@BUILD@" == "after" ? "snnt" : "sonnet"
        search.typeText(term)
        XCTAssertEqual((search.value as? String)?.lowercased(), term)
        XCTAssert(opus.waitForNonExistence(timeout: 5), "The previous result stayed on screen")
        XCTAssert(second.waitForExistence(timeout: 5), "Search lost the selected model")
        let back = app.buttons["Back"].firstMatch
        XCTAssert(back.waitForExistence(timeout: 5))
        back.tap()
        let chip = app.buttons["2 models"].firstMatch
        if "@BUILD@" == "before" && !chip.waitForExistence(timeout: 2) {
            // Before comparison opened straight to the list, Back returned to the effort sheet.
            let summary = app.buttons.matching(NSPredicate(format: "label CONTAINS %@ AND label CONTAINS %@", "Mock Opus", "Mock Sonnet")).firstMatch
            XCTAssert(summary.waitForExistence(timeout: 5), "Expected both selected model names")
            return
        }
        XCTAssert(chip.waitForExistence(timeout: 5), "Missing comparison chip")
        let send = app.buttons["Send"].firstMatch
        XCTAssert(send.waitForExistence(timeout: 5))
        let remove = app.buttons["Remove brief.pdf"].firstMatch
        XCTAssert(remove.waitForExistence(timeout: 10), "No PDF attached")
        if "@BUILD@" == "after" {
            let problem = app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "Mock Opus can't read PDFs")).firstMatch
            XCTAssert(problem.waitForExistence(timeout: 5), "Missing incompatible model and file type")
            XCTAssertFalse(send.isEnabled, "An incompatible PDF lets a comparison start")
        }
        remove.tap()
        XCTAssertTrue(send.wait(for: \.isEnabled, toEqual: true, timeout: 5))
        if "@BUILD@" == "after" {
            chip.tap()
            XCTAssert(second.waitForExistence(timeout: 5))
            second.tap()
            back.tap()
            XCTAssert(app.buttons["Pick 2–4 models"].firstMatch.waitForExistence(timeout: 5))
            XCTAssertFalse(send.isEnabled, "One selection lets you start a comparison")
            XCTAssertEqual(field.value as? String, prompt)
        }
    }

    @MainActor func testScriptDraft() {
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launch()
        defer { app.terminate() }
        openPanels(app)
        let scripts = app.buttons["Scripts"].firstMatch
        XCTAssertTrue(scripts.waitForExistence(timeout: 10))
        scripts.tap()
        let add = app.buttons.matching(NSPredicate(format: "label CONTAINS %@", "Add your first script")).firstMatch
        XCTAssertTrue(add.waitForExistence(timeout: 15))
        add.tap()
        let save = app.buttons["Add script"].firstMatch
        XCTAssertTrue(save.waitForExistence(timeout: 10))
        XCTAssertFalse(save.isEnabled)
        let name = app.textFields.matching(NSPredicate(format: "placeholderValue == %@", "dev")).firstMatch
        let command = app.textFields.matching(NSPredicate(format: "placeholderValue == %@", "bun run dev")).firstMatch
        XCTAssertTrue(name.waitForExistence(timeout: 10))
        XCTAssertTrue(command.waitForExistence(timeout: 10))
        name.tap()
        name.typeText("Verify")
        command.tap()
        command.typeText("echo draft")
        XCTAssertTrue(save.wait(for: \.isEnabled, toEqual: true, timeout: 10))
        if "@BUILD@" == "after" {
            name.tap()
            name.typeText(String(repeating: "x", count: 41))
            XCTAssertTrue(save.wait(for: \.isEnabled, toEqual: false, timeout: 10))
            XCTAssertEqual(command.value as? String, "echo draft")
        }
        // Never save or run the draft.
        XCUIDevice.shared.press(.home)
    }

    @MainActor func testSideChat() {
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launch()
        defer { app.terminate() }
        openPanels(app)
        let side = app.buttons["Side chat"].firstMatch
        XCTAssertTrue(side.waitForExistence(timeout: 10))
        side.tap()
        let send = app.buttons["Send"].firstMatch
        XCTAssertTrue(send.waitForExistence(timeout: 10))
        let input = app.textFields["Ask anything"].exists ? app.textFields["Ask anything"] : app.textViews.firstMatch
        XCTAssertTrue(input.waitForExistence(timeout: 10))
        input.tap()
        input.typeText("/help with this line")
        XCTAssertTrue(send.wait(for: \.isEnabled, toEqual: true, timeout: 10))
        send.tap()
        let answer = app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", "quick overview")).firstMatch
        XCTAssertTrue(answer.waitForExistence(timeout: 20))
        let actions = app.buttons["Side chat actions"].firstMatch
        XCTAssertTrue(actions.waitForExistence(timeout: 20))
        actions.tap()
        let bring = app.buttons["Bring the answer to the session"].firstMatch
        XCTAssertTrue(bring.wait(for: \.isEnabled, toEqual: true, timeout: 10))
        bring.tap()
        let remove = app.buttons["Remove Side chat answer"].firstMatch
        XCTAssertTrue(remove.waitForExistence(timeout: 10))
        remove.tap()
        app.buttons["Panels"].firstMatch.tap()
        XCTAssertTrue(side.waitForExistence(timeout: 10))
        side.tap()
        XCTAssertTrue(actions.waitForExistence(timeout: 10))
        actions.tap()
        app.buttons["End side chat"].firstMatch.tap()
        XCTAssertTrue(app.buttons["Panels"].firstMatch.waitForExistence(timeout: 10))
    }

    @MainActor func testTerminal() {
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launch()
        defer { app.terminate() }
        let start = app.buttons["New session"].firstMatch
        XCTAssertTrue(start.waitForExistence(timeout: 60))
        start.tap()
        let menu = app.buttons["This folder"].firstMatch
        XCTAssertTrue(menu.waitForExistence(timeout: 30))
        XCTAssertTrue(menu.wait(for: \.isEnabled, toEqual: true, timeout: 10))
        menu.tap()
        let terminal = app.buttons["Terminal"].firstMatch
        XCTAssertTrue(terminal.waitForExistence(timeout: 10))
        terminal.tap()
        XCTAssertTrue(app.staticTexts["Shell exited (17)"].firstMatch.waitForExistence(timeout: 15))
        let restart = app.buttons["Restart shell"].firstMatch
        XCTAssertTrue(restart.waitForExistence(timeout: 10))
        restart.tap()
        XCTAssertTrue(app.staticTexts["Shell exited (0)"].firstMatch.waitForExistence(timeout: 15))
    }

    @MainActor func testFolderChanges() {
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launch()
        defer { app.terminate() }
        let start = app.buttons["New session"].firstMatch
        XCTAssertTrue(start.waitForExistence(timeout: 60))
        start.tap()
        let menu = app.buttons["This folder"].firstMatch
        XCTAssertTrue(menu.waitForExistence(timeout: 30))
        XCTAssertTrue(menu.wait(for: \.isEnabled, toEqual: true, timeout: 10))
        menu.tap()
        let changes = app.buttons["Changes"].firstMatch
        XCTAssertTrue(changes.waitForExistence(timeout: 10))
        changes.tap()
        let file = app.buttons.matching(NSPredicate(format: "label CONTAINS %@", "context.txt")).firstMatch
        XCTAssertTrue(file.waitForExistence(timeout: 15))
        file.press(forDuration: 1)
        let open = app.buttons["Open file"].firstMatch
        XCTAssertTrue(open.waitForExistence(timeout: 10))
        open.tap()
        let edit = app.buttons["Edit"].firstMatch
        XCTAssertTrue(edit.waitForExistence(timeout: 10))
        edit.tap()
        let input = app.textViews.firstMatch
        XCTAssertTrue(input.waitForExistence(timeout: 10))
        let text = input.value as? String ?? ""
        XCTAssertTrue(text.contains("First edit") && text.contains("Second edit"))
    }

    @MainActor func testNewWorktree() {
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launch()
        defer { app.terminate() }
        let start = app.buttons["New session"].firstMatch
        XCTAssert(start.waitForExistence(timeout: 60))
        start.tap()
        let work = app.buttons.matching(NSPredicate(format: "label CONTAINS %@ OR label CONTAINS %@", "the folder", "its own worktree")).firstMatch
        XCTAssert(work.waitForExistence(timeout: 30))
        XCTAssert(work.wait(for: \.isEnabled, toEqual: true, timeout: 10))
        work.tap()
        let new = app.buttons.matching(NSPredicate(format: "label CONTAINS %@", "New worktree")).firstMatch
        XCTAssert(new.waitForExistence(timeout: 10))
        new.tap()
        let branch = app.textFields["feature/my-change"].firstMatch
        XCTAssert(branch.waitForExistence(timeout: 10))
        let create = app.buttons["Create"].firstMatch
        XCTAssert(create.waitForExistence(timeout: 5))
        XCTAssertFalse(create.isEnabled)
        branch.tap()
        branch.typeText("review/notes")
        XCTAssert(create.wait(for: \.isEnabled, toEqual: true, timeout: 10))
        let folder = app.textFields.matching(NSPredicate(format: "value == %@", "review-notes")).firstMatch
        XCTAssert(folder.waitForExistence(timeout: 10))
        XCTAssert(app.buttons["Suggest a name"].firstMatch.exists)
        // Never submit the form or run a setup script.
        app.navigationBars.buttons.firstMatch.tap()
        XCTAssert(new.waitForExistence(timeout: 5))
    }

    @MainActor func testPublishPreview() {
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launch()
        defer { app.terminate() }
        openChanges(app)
        let push = app.buttons["Push"].firstMatch
        XCTAssert(push.waitForExistence(timeout: 20))
        XCTAssert(push.wait(for: \.isEnabled, toEqual: true, timeout: 10))
        push.tap()
        let submit = app.buttons["Open pull request"].firstMatch
        XCTAssert(submit.waitForExistence(timeout: 15))
        XCTAssertFalse(submit.isEnabled, "The protected branch needs confirmation")
        let title = app.textFields.matching(NSPredicate(format: "value == %@", "Review notes")).firstMatch
        XCTAssert(title.waitForExistence(timeout: 10))
        let generate = app.buttons["Generate"].firstMatch
        XCTAssert(generate.waitForExistence(timeout: 10))
        if !generate.isHittable { app.swipeUp() }
        generate.tap()
        let draft = app.textFields.matching(NSPredicate(format: "value == %@", "Generated title")).firstMatch
        XCTAssert(draft.waitForExistence(timeout: 10))
        if "@BUILD@" == "after" {
            let undo = app.buttons["Undo"].firstMatch
            XCTAssert(undo.waitForExistence(timeout: 10))
            if !undo.isHittable { app.swipeUp() }
            undo.tap()
            XCTAssert(title.waitForExistence(timeout: 10))
        }
        XCTAssertFalse(submit.isEnabled)
    }

    @MainActor func testSearch() {
        continueAfterFailure = false
        // The previous build may show the wrong title first, or raw Markdown. Its searches still have to finish.
        let previous = "@BUILD@" == "before"
        let app = XCUIApplication()
        app.launch()
        func has(_ text: String) -> NSPredicate { NSPredicate(format: "label CONTAINS %@", text) }
        XCTAssert(app.descendants(matching: .any).matching(has("Audit the homepage")).firstMatch.waitForExistence(timeout: 60), "No sessions in the list")
        XCTAssert(app.descendants(matching: .any).matching(has("List update 9")).firstMatch.waitForExistence(timeout: 15), "The session list did not update")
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
        let bar = app.textFields.matching(identifier: "Find in conversation")
        let inside = bar.firstMatch
        // Wait for the sheet to leave before reading the count in the new
        // screen. Follow its value from provisional to final within 20 s.
        let deadline = ProcessInfo.processInfo.systemUptime + 20
        func remaining() -> TimeInterval { max(0, deadline - ProcessInfo.processInfo.systemUptime) }
        let sheet = app.scrollViews[previous ? "find.results.30" : "find.results.40"]
        XCTAssert(sheet.waitForNonExistence(timeout: remaining()), "The results sheet stayed open after the tap")
        let query = bar.matching(NSPredicate(format: "value == %@", "saffron")).firstMatch
        // During the transition SwiftUI can replace the provisional label.
        // Look for the final count in the live hierarchy and check for a
        // second, stale count independently of which element appeared first.
        func counts() -> [String] {
            let pattern = NSPredicate(format: "label MATCHES %@", "[0-9]+ of [0-9]+[+]?")
            return app.staticTexts.matching(pattern).allElementsBoundByIndex.map(\.label)
        }
        let finalCount = app.staticTexts.matching(NSPredicate(format: "label == %@", "1 of 1")).firstMatch
        let provisional = app.staticTexts.matching(NSPredicate(format: "label == %@", "1 of 1+")).firstMatch
        guard query.waitForExistence(timeout: remaining()),
              query.wait(for: \.isHittable, toEqual: true, timeout: remaining()),
              finalCount.waitForExistence(timeout: remaining()),
              provisional.waitForNonExistence(timeout: remaining()),
              counts() == ["1 of 1"] else {
            if app.staticTexts["No matches"].exists { return XCTFail("The conversation found no matches") }
            if app.staticTexts["Search incomplete"].exists { return XCTFail("The conversation search failed") }
            let length = inside.exists ? (inside.value as? String)?.count : nil
            let ready = query.exists && query.isHittable
            let labels = counts()
            let final = labels.filter { $0 == "1 of 1" }.count
            let partial = labels.filter { $0 == "1 of 1+" }.count
            return XCTFail("Expected 1 of 1, final \(final), provisional \(partial), total \(labels.count), field ready \(ready), field length \(length ?? -1), fields \(bar.count), next button \(app.buttons["Next match"].exists)")
        }
        // All 40 messages match. Only one has the page number we tapped.
        guard let range = tapped.range(of: #"Found saffron on page [0-9]+\."#, options: .regularExpression) else {
            return XCTFail("The selected search result lacks its page number")
        }
        let opened = app.descendants(matching: .any).matching(has(String(tapped[range]))).firstMatch
        XCTAssert(opened.waitForExistence(timeout: 10), "The tapped message isn't on screen")
        XCTAssertEqual(counts(), ["1 of 1"], "The conversation lost the match while displaying the message")
        // Three visible matches and one in the previous turn. The test
        // server's answer is delayed for this query on both builds.
        XCTAssert(inside.exists, "The conversation lost the Find field")
        func checkQuery(_ text: String) {
            // UITextField can expose its placeholder as the empty value.
            let value = text.isEmpty
                ? NSPredicate(format: "value == nil OR value == '' OR value == %@", "Find in conversation")
                : NSPredicate(format: "value == %@", text)
            guard bar.matching(value).firstMatch.waitForExistence(timeout: 5) else {
                let length = inside.exists ? (inside.value as? String)?.count : nil
                return XCTFail("Expected Find query ‘\(text)’, field length \(length ?? -1), keyboards \(app.keyboards.count)")
            }
        }
        checkQuery("saffron")
        inside.coordinate(withNormalizedOffset: CGVector(dx: 0.9, dy: 0.5)).tap()
        inside.typeText(String(repeating: XCUIKeyboardKey.delete.rawValue, count: 7))
        checkQuery("")
        inside.typeText("on")
        checkQuery("on")
        guard app.staticTexts["3 of 3+"].firstMatch.waitForExistence(timeout: 5) else {
            return XCTFail("Local matches hidden, counts \(counts()), query still on = \(inside.value as? String == "on")")
        }
        // Signal that we saw the local count. Find trims its query, so this
        // releases the delayed lookup without starting a new search.
        inside.typeText(" ")
        let last = app.staticTexts["4 of 4"].firstMatch
        XCTAssert(last.waitForExistence(timeout: 15), "Missing earlier match")
        app.buttons["Previous match"].firstMatch.tap()
        XCTAssert(app.staticTexts["3 of 4"].firstMatch.waitForExistence(timeout: 5))
        app.buttons["Next match"].firstMatch.tap()
        XCTAssert(last.waitForExistence(timeout: 5))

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
        let steps = app.buttons.matching(has("Reviewing notes")).firstMatch
        XCTAssert(steps.waitForExistence(timeout: 10), "Missing current step")
        // Opening Steps ends the synthetic turn. Its live summary then folds into Work log.
        let summary = app.buttons.matching(has("Read 200 files")).firstMatch
        XCTAssert(summary.waitForExistence(timeout: 10), "Missing tool summary")
        steps.tap()
        XCTAssert(app.staticTexts.matching(has("Collect notes")).firstMatch.waitForExistence(timeout: 10), "Missing completed step")
        XCTAssert(app.staticTexts.matching(has("Share notes")).firstMatch.exists, "Missing pending step")
        if !previous {
            XCTAssert(app.staticTexts["Review notes"].firstMatch.waitForExistence(timeout: 10), "A stopped step still sounds active")
            XCTAssertFalse(app.staticTexts["Reviewing notes"].firstMatch.exists)
        }
        close.tap()
        let work = app.buttons["Work log"].firstMatch
        XCTAssert(work.waitForExistence(timeout: 10), "Missing completed work log")
        work.tap()
        let read = app.buttons.matching(NSPredicate(format: "label CONTAINS %@ AND label CONTAINS %@", "Read", "0.ts")).firstMatch
        XCTAssert(read.waitForExistence(timeout: 10), "Missing file read in the work log")
        XCTAssert(close.waitForExistence(timeout: 10), "Missing work log close button")
        close.tap()
        // A synthetic request. Inspect the card without approving anything.
        XCTAssert(app.staticTexts.matching(has("Review the destination")).firstMatch.waitForExistence(timeout: 10))
        let waiting = app.staticTexts["1 of 2 waiting"].firstMatch
        XCTAssert(waiting.waitForExistence(timeout: 10), "The next permission never arrived")
        XCTAssertFalse(app.staticTexts.matching(has("echo report-2")).firstMatch.exists)
        for text in ["echo report-1", "reports.example.com", "REPORT_KEY", "Review the destination"] {
            XCTAssert(app.staticTexts.matching(has(text)).firstMatch.exists, "Missing approval detail: \(text)")
        }
        XCTAssert(app.buttons["Allow once"].firstMatch.exists)
        XCTAssert(app.buttons["Deny"].firstMatch.exists)
    }
}
