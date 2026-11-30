import XCTest

/// The cards-files part (scripts/phone-test-plan.ts): its test and the steps only it takes.
extension PhoneJourney {
    /// INF-7850 part 2, as the captain approved it: a card's files show as rows on the phone, each with Open, which reads
    /// the file from the computer with a progress bar and Cancel and shows it in the system viewer, whose Share hands it
    /// on; five or more fold to three rows and a counting row with Show all, and no Save all.
    /// Data: the harbour answer note's five files, real copies the test home's core keeps and serves through its own
    /// `inf:cards:file` read, with their names and sizes as the computer words them; the tide table takes two pieces.
    /// Completion, on the iPhone and the iPad: the rows fold and open; a held read shows progress and Cancel, and folding
    /// keeps that row and its Cancel; Cancel stops it; a refused read keeps the row's name and size and shows the
    /// computer's words; the PDF opens showing its page, Share brings up the system's share sheet, and Done closes it back
    /// to its row; the two-piece tide table opens whole.
    func testCardFiles() async throws {
        try await launchJoined()
        let fixture = try await home("answer-note-fixture")
        showCard(try XCTUnwrap(fixture["title"] as? String))
        let files = try XCTUnwrap(fixture["files"] as? [[String: String]])
        XCTAssertEqual(files.count, 5)
        let lines = files.map { "\($0["name"] ?? "") · \($0["size"] ?? "")" }
        let rows = app.otherElements.matching(identifier: "card-file-row")
        let rowLines = { rows.staticTexts.matching(identifier: "card-file-line").allElementsBoundByIndex.map(\.label) }
        let toggle = app.buttons["card-files-toggle"]
        XCTAssertTrue(toggle.waitForPresence(timeout: 10), app.debugDescription)
        reveal(toggle)

        // Folded: the first three in the crewmate's order, then the count of the other two.
        XCTAssertEqual(rows.count, 3, app.debugDescription)
        XCTAssertEqual(rowLines(), Array(lines.prefix(3)))
        XCTAssertTrue(app.staticTexts["card-files-count"].label.hasPrefix("2 more files · "), app.debugDescription)
        XCTAssertEqual(toggle.label, "Show all")
        XCTAssertFalse(app.buttons["Save all"].exists, "The phone offers no Save all")
        // Both appearances: the release note's hero pair is cut from them.
        try await appearances("card-files-folded", showing: app.otherElements["card-files"])
        tapOnPhone(toggle)
        XCTAssertTrue(rows.element(boundBy: 4).waitForPresence(timeout: 10), app.debugDescription)
        XCTAssertEqual(rows.count, 5)
        XCTAssertEqual(rowLines(), lines)
        XCTAssertEqual(toggle.label, "Show fewer")

        // The computer holds the fourth file's read: its row shows progress and Cancel, and folding keeps that row.
        let survey = rows.element(boundBy: 3)
        XCTAssertEqual(survey.staticTexts["card-file-line"].label, lines[3])
        _ = try await home("hold-card-action", body: #"{"channel":"inf:cards:file"}"#)
        tapOnPhone(survey.buttons["card-file-open"])
        _ = try await home("card-action-held")
        let cancel = survey.buttons["card-file-cancel"]
        XCTAssertTrue(cancel.waitForPresence(timeout: 10), app.debugDescription)
        XCTAssertTrue(survey.progressIndicators["card-file-progress"].exists, app.debugDescription)
        tapOnPhone(toggle)
        XCTAssertTrue(rows.element(boundBy: 4).waitForAbsence(timeout: 10), app.debugDescription)
        XCTAssertEqual(rows.count, 4, "The row still opening stays when the list folds\n\(app.debugDescription)")
        XCTAssertTrue(cancel.exists, app.debugDescription)
        picture("card-file-reading")
        tapOnPhone(cancel)
        XCTAssertTrue(rows.element(boundBy: 3).waitForAbsence(timeout: 10), "Cancelled, the row folds away\n\(app.debugDescription)")
        XCTAssertEqual(rows.count, 3)
        _ = try await home("release-card-action")
        let viewerDone = app.navigationBars.buttons["Done"]

        // The computer refuses the next read: the row keeps its name and size and says why, in the computer's words.
        let tides = rows.element(boundBy: 1)
        let refusal = "The app no longer keeps tide-table.csv: its card copies were removed. Ask for the file again."
        _ = try await home("refuse-next-change", body: #"{"channel":"inf:cards:file","words":"\#(refusal)"}"#)
        tapOnPhone(tides.buttons["card-file-open"])
        XCTAssertTrue(tides.staticTexts["card-file-failure"].waitForPresence(timeout: 10), app.debugDescription)
        XCTAssertEqual(tides.staticTexts["card-file-failure"].label, refusal)
        XCTAssertEqual(tides.staticTexts["card-file-line"].label, lines[1])
        XCTAssertTrue(tides.buttons["card-file-open"].exists, app.debugDescription)
        // The held read was answered before this refused one, and its file never opened.
        XCTAssertFalse(viewerDone.exists, "A cancelled read opened its file")
        picture("card-file-refused")

        // The PDF arrives whole and opens in the system viewer showing its page; Share brings up the share sheet.
        let pdf = rows.element(boundBy: 0)
        tapOnPhone(pdf.buttons["card-file-open"])
        XCTAssertTrue(viewerDone.waitForPresence(timeout: 30), app.debugDescription)
        let page = app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", "3 to 5 December")).firstMatch
        XCTAssertTrue(page.waitForPresence(timeout: 20), "The viewer does not show the PDF's page\n\(app.debugDescription)")
        picture("card-file-viewer")
        let share = app.buttons["Share"].firstMatch
        XCTAssertTrue(share.waitForPresence(timeout: 10), app.debugDescription)
        tapOnPhone(share)
        let sheet = app.otherElements["ActivityListView"]
        XCTAssertTrue(sheet.waitForPresence(timeout: 20), "Share brought up no share sheet\n\(app.debugDescription)")
        picture("card-file-share")
        // The iPhone's sheet has Close; the iPad's popover goes at a tap outside it, which Done is.
        let close = app.buttons["Close"].firstMatch
        tapOnPhone(close.exists ? close : viewerDone)
        XCTAssertTrue(sheet.waitForAbsence(timeout: 10), app.debugDescription)
        tapOnPhone(viewerDone)
        XCTAssertTrue(viewerDone.waitForAbsence(timeout: 10), app.debugDescription)
        XCTAssertTrue(pdf.buttons["card-file-open"].waitForPresence(timeout: 10), app.debugDescription)

        // The tide table, two pieces, arrives whole and opens; Done closes it back to its row.
        tapOnPhone(tides.buttons["card-file-open"])
        XCTAssertTrue(viewerDone.waitForPresence(timeout: 30), app.debugDescription)
        picture("card-file-tide-table")
        tapOnPhone(viewerDone)
        XCTAssertTrue(viewerDone.waitForAbsence(timeout: 10), app.debugDescription)
        XCTAssertTrue(tides.buttons["card-file-open"].waitForPresence(timeout: 10), app.debugDescription)
    }
}
