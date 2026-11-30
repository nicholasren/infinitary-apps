import XCTest

/// The cards-run part (scripts/phone-test-plan.ts): its test and the steps only it takes.
extension PhoneJourney {
    /// The approved plan's "one card per automation run" (docs/automation.md, "A run's card"): a rule's runs show one
    /// card whose rows are the questions its tasks ask, and the phone draws it and sends its picks as the Mac does.
    /// Data: the phone home's `run-card`, one rule's run card on the test home's real core with three rows, each asking
    /// whether to close an issue as a duplicate, keep it open or ask its reporter, the crew's pick Close it; then
    /// `run-card-leave` closes the first row's task and `run-card-revise` revises the last row's own card. The phone
    /// picks a different answer on each of the last two rows, so a pick moved to another row shows. Completion: the
    /// phone draws every row's question; after each step every row shows, and the computer's draft holds, exactly that
    /// row's own pick; the second row's pick stays on it once the first row has left; the last row's pick clears once
    /// that row's own card changed; and Send my picks answers each remaining row's own card with its pick, which its
    /// task hears as the captain's words. It fails when the phone loses a row, shows or sends a pick on another row,
    /// keeps a pick made on words that changed, or its send is refused or never reaches a task.
    func testRunCard() async throws {
        try await launchJoined()
        let fixture = try await home("run-card")
        let title = try XCTUnwrap(fixture["title"] as? String)
        let questions = try XCTUnwrap(fixture["questions"] as? [String])
        let keep = try XCTUnwrap(fixture["keep"] as? String)
        let ask = try XCTUnwrap(fixture["ask"] as? String)
        let revised = try XCTUnwrap(fixture["revised"] as? String)
        XCTAssertEqual(questions.count, 3)
        XCTAssertTrue(cardHeading(title).waitForPresence(timeout: 10), app.debugDescription)
        waitForShownBodyRevealed()
        for question in questions {
            XCTAssertTrue(app.webViews.staticTexts[question].firstMatch.waitForPresence(timeout: 10),
                          "The run card on the phone does not draw the row asking \"\(question)\"\n\(app.debugDescription)")
        }
        try await picks(["close", "close", "close"], drafted: "501.crew_502.crew_503.crew")
        picture("run-card-rows")

        // Keep the second issue open and ask the third's reporter; the first row keeps the crew's pick.
        for (label, row) in [(keep, 1), (ask, 2)] {
            let choice = app.webViews.staticTexts.matching(NSPredicate(format: "label == %@", label)).element(boundBy: row)
            reveal(choice); tapOnPhone(choice)
        }
        try await picks(["close", "keep", "ask"], drafted: "501.crew_502.keep_503.ask")
        picture("run-card-picked")

        _ = try await home("run-card-leave")
        XCTAssertTrue(app.webViews.staticTexts[questions[0]].firstMatch.waitForAbsence(timeout: 15),
                      "The first row is still drawn after its task closed\n\(app.debugDescription)")
        try await picks(["keep", "ask"], drafted: "502.keep_503.ask")
        picture("run-card-after-a-row-left")

        _ = try await home("run-card-revise")
        XCTAssertTrue(app.webViews.staticTexts[revised].firstMatch.waitForPresence(timeout: 15),
                      "The last row never drew its card's new words\n\(app.debugDescription)")
        try await picks(["keep", "close"], drafted: "502.keep_503.crew")
        picture("run-card-after-a-row-changed")

        let send = app.buttons["card-action-send"]
        waitUntilEnabled(send)
        reveal(send); tapOnPhone(send)
        XCTAssertTrue(cardHeading(title).waitForAbsence(timeout: 15), "Send my picks left the run card up\n\(app.debugDescription)")
        let sent = try await home("run-card-sent")
        let rows = Dictionary(uniqueKeysWithValues: (sent["rows"] as? [[String: Any]] ?? []).compactMap { row in
            (row["issue"] as? Int).map { ($0, row) }
        })
        print("Run card rows answered from the phone: \(rows)")
        let chosen = { (issue: Int) in rows[issue]?["chosen"] as? String }
        let heard = { (issue: Int) in rows[issue]?["heard"] as? [String] ?? [] }
        XCTAssertNil(chosen(501), "The row whose task closed was answered")
        XCTAssertEqual(heard(501), [], "The task that closed heard a choice")
        XCTAssertEqual(chosen(502), "keep", "The second row's pick did not stay on its row after the first row left")
        XCTAssertTrue(heard(502).count == 1 && heard(502)[0].contains("\"\(keep)\""),
                      "The second row's task did not hear Keep it open: \(heard(502))")
        XCTAssertEqual(chosen(503), "close", "The last row sent a pick made before its own card changed, not the crew's pick")
        XCTAssertTrue(heard(503).count == 1 && heard(503)[0].contains("\"Close it\""),
                      "The last row's task did not hear the crew's pick: \(heard(503))")
    }

    /// The run card's choices as the phone shows them, one radio per row's choice in row order, each row's three in its
    /// card's order: exactly the one named for each drawn row is selected. Then the computer's draft of the card holds
    /// `drafted` (`run-card-picks-<drafted>` in tests/helpers/phoneRunCard.ts), which the phone saved from that form.
    private func picks(_ shown: [String], drafted: String) async throws {
        let actions = ["close", "keep", "ask"]
        let radios = app.webViews.radioButtons
        let expected = shown.flatMap { pick in actions.map { $0 == pick } }
        let reading = { () -> [Bool] in
            (0..<radios.count).map { index in
                let value = radios.element(boundBy: index).value
                return (value as? String) == "1" || (value as? NSNumber)?.boolValue == true
            }
        }
        let matches = NSPredicate { _, _ in reading() == expected }
        XCTAssertEqual(waitForPhonePredicate(matches, object: nil, timeout: 10), .completed,
                       "The run card shows \(reading()) selected, not one pick per row of \(shown)\n\(radios.debugDescription)")
        _ = try await home("run-card-picks-\(drafted)")
    }
}
