import XCTest

/// The cards-run part (scripts/phone-test-plan.ts): its test and the steps only it takes.
extension PhoneJourney {
    /// The approved plan's "one card per automation run" (docs/automation.md, "A run's card"): a rule's runs show one
    /// card whose rows are the questions its tasks ask, and the phone draws it and sends its picks as the Mac does.
    /// Data: the phone home's `run-card`, one rule's run card on the test home's real core with three rows, each asking
    /// whether to close an issue as a duplicate, the crew's pick Close it; then `run-card-leave` closes the first row's
    /// task and `run-card-revise` revises the last row's own card. Completion: the phone draws every row's question;
    /// the picks made on the phone reach the computer's draft of the card; the second row's pick stays on that row once
    /// the first row has left; the last row's pick clears once that row's own card changed; and Send my picks answers
    /// each remaining row's own card with its pick. It fails when the phone loses a row, sends a pick to another row,
    /// keeps a pick made on words that changed, or its send is refused.
    func testRunCard() async throws {
        try await launchJoined()
        let fixture = try await home("run-card")
        let title = try XCTUnwrap(fixture["title"] as? String)
        let questions = try XCTUnwrap(fixture["questions"] as? [String])
        let keep = try XCTUnwrap(fixture["keep"] as? String)
        let revised = try XCTUnwrap(fixture["revised"] as? String)
        XCTAssertEqual(questions.count, 3)
        XCTAssertTrue(cardHeading(title).waitForPresence(timeout: 10), app.debugDescription)
        waitForShownBodyRevealed()
        for question in questions {
            XCTAssertTrue(app.webViews.staticTexts[question].firstMatch.waitForPresence(timeout: 10),
                          "The run card on the phone does not draw the row asking \"\(question)\"\n\(app.debugDescription)")
        }
        picture("run-card-rows")

        // Keep the second and third issues open; the first row keeps the crew's pick.
        for row in [1, 2] {
            let choice = app.webViews.staticTexts.matching(NSPredicate(format: "label == %@", keep)).element(boundBy: row)
            reveal(choice); tapOnPhone(choice)
        }
        _ = try await kept(2)
        picture("run-card-picked")

        _ = try await home("run-card-leave")
        XCTAssertTrue(app.webViews.staticTexts[questions[0]].firstMatch.waitForAbsence(timeout: 15),
                      "The first row is still drawn after its task closed\n\(app.debugDescription)")
        // The rows that stayed keep their picks, so the computer's draft still holds both.
        _ = try await kept(2)
        picture("run-card-after-a-row-left")

        _ = try await home("run-card-revise")
        XCTAssertTrue(app.webViews.staticTexts[revised].firstMatch.waitForPresence(timeout: 15),
                      "The last row never drew its card's new words\n\(app.debugDescription)")
        picture("run-card-after-a-row-changed")

        let send = app.buttons["card-action-send"]
        waitUntilEnabled(send)
        reveal(send); tapOnPhone(send)
        XCTAssertTrue(cardHeading(title).waitForAbsence(timeout: 15), "Send my picks left the run card up\n\(app.debugDescription)")
        let sent = try await home("run-card-sent")
        let chosen = Dictionary(uniqueKeysWithValues: (sent["rows"] as? [[String: Any]] ?? []).compactMap { row in
            (row["issue"] as? Int).map { ($0, row["chosen"] as? String) }
        })
        print("Run card rows answered from the phone: \(chosen)")
        XCTAssertEqual(chosen[502] ?? nil, "keep", "The second row's pick did not stay on its row after the first row left")
        XCTAssertEqual(chosen[503] ?? nil, "close",
                       "The last row sent a pick made before its own card changed, not the crew's pick")
    }

    /// Waits until the computer's draft of the run card holds this many rows picked to keep their issue open.
    private func kept(_ count: Int) async throws -> [String: Any] {
        try await home("run-card-kept-\(count)")
    }
}
