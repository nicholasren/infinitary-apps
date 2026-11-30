import type { AutomationSpec } from "@shared/automation";
import * as m from "@shared/i18n/messages.generated";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { PreviewBody } from "./AutomationSetup";

// The review's finding on Setup's Preview: a schedule the computer refuses,
// such as further times sent to an older home, says why there as the When
// caption does, never that its time passed.
const spec: AutomationSpec = {
  kind: "daily",
  hour: 9,
  minute: 0,
  alsoAt: [{ hour: 14, minute: 0 }],
  timeZone: "America/Los_Angeles",
};
const render = (shown: { key: string; dates: number[]; refused?: string }) =>
  renderToStaticMarkup(
    <PreviewBody
      spec={spec}
      prompt="Run an outside intake round."
      shown={shown}
      projectId={undefined}
      listened={undefined}
      projects={[]}
      where={null}
    />,
  );

it("says why Preview's schedule is refused, not that its time passed", () => {
  const refused = m.settingsAutomationUpdateHomeForTimes();
  const markup = render({ key: "k", dates: [], refused });
  expect(markup).toContain(refused);
  expect(markup).not.toContain(m.settingsAutomationPassed());
  expect(markup).not.toContain(m.settingsAutomationNextRuns());
});

it("shows Preview's next runs when the schedule is read", () => {
  const markup = render({
    key: "k",
    dates: [Date.UTC(2026, 11, 1, 17), Date.UTC(2026, 11, 1, 22)],
  });
  expect(markup).toContain(m.settingsAutomationNextRuns());
  expect(markup).not.toContain(m.settingsAutomationPassed());
});
