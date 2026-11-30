import { expect, test } from "vitest";
import { page, userEvent } from "vitest/browser";
import { fakeBridge } from "./bridge";
import { seededHome } from "./freshHome";
import { inShown, stageAtRest } from "./stack";
import { openSize, openWindow } from "./window";

/**
 * INF-7521's approved plan, part 2: each picture the captain sent shows small
 * under their words in a card's thread, a button that opens it in the picture
 * viewer, and one whose kept copy is gone draws a tile that says so. A long
 * pasted text shows as a row with its name and size: the captain's words on
 * the cut-file hint, "we should not actually render the full thing in the
 * chat thread UI... there's no need to show the user what we told first mate
 * behind the scenes".
 */

const LOG = Array.from(
  { length: 120 },
  (_, i) =>
    `12:0${i % 10}:3${i % 6} worker ${i}: retry ${i % 4} of the nightly backup failed with EACCES on /var/backups/part-${i}`,
).join("\n");

const HOME = {
  card: { id: "fm-sent-rows", title: "Which layout should the settings page use" },
  pictureWords: "This one, it is what I see on my phone",
  pasteWords: "Here is the backup log",
  pictures: ["IMG_2041.png", "IMG_2042.png"] as const,
  log: LOG,
};

async function shownThread() {
  const bridge = fakeBridge(await seededHome(HOME));
  bridge.answer("inf:cards:seen-update", { ok: true });
  await openSize();
  await openWindow(bridge);
  await expect
    .element(page.getByRole("region", { name: HOME.card.title, exact: true }))
    .toBeVisible();
  await stageAtRest();
  await expect.poll(() => inShown("[data-sent-files]").textContent).toBeTruthy();
}

test("shows what the captain sent under their words, never a preview or the first mate's hint", async () => {
  await shownThread();

  // A pasted text: a row with its name and size.
  const row = inShown('[data-sent-file="1"]');
  // 120 lines of about 90 characters: 11 KB, as the size reads anywhere else in the app.
  expect(row.textContent).toBe("Pasted text11 KB");
  const lines = [...document.querySelectorAll<HTMLElement>("[data-thread-message]")].map(
    (line) => line.textContent ?? "",
  );
  const pasteLine = lines.find((line) => line.includes(HOME.pasteWords));
  expect(pasteLine, "the line that sent the paste shows their words").toBeDefined();
  expect(pasteLine).not.toContain("nightly backup failed");
  expect(pasteLine).not.toContain("full text:");
  expect(pasteLine).not.toContain("crewmate");
  const pictureLine = lines.find((line) => line.includes(HOME.pictureWords));
  expect(pictureLine, "the line that sent the pictures shows their words").toBeDefined();
  expect(pictureLine).not.toContain("[attached 2 pictures]");

  // A picture opens in the viewer from the keyboard, and Escape returns to it.
  const first = page.getByRole("button", { name: HOME.pictures[0], exact: true });
  await expect.element(first).toBeEnabled();
  await expect
    .poll(() => inShown('[data-sent-picture="1"] img').getAttribute("src"))
    .toMatch(/^data:image\/png;base64,/);
  (inShown('[data-sent-picture="1"]') as HTMLButtonElement).focus();
  await userEvent.keyboard("{Enter}");
  const viewer = page.getByRole("dialog", { name: "Pictures you sent" });
  await expect.element(viewer).toBeVisible();
  await expect.element(viewer.getByText(HOME.pictures[0], { exact: true })).toBeVisible();
  expect(document.querySelector("[data-picture-image]")?.getAttribute("src")).toBe(
    inShown('[data-sent-picture="1"] img').getAttribute("src"),
  );
  await userEvent.keyboard("{Escape}");
  await expect.element(viewer).not.toBeInTheDocument();
  expect(document.activeElement?.getAttribute("data-sent-picture")).toBe("1");

  // A picture whose kept copy is gone: a tile that says so, never a button.
  await expect
    .element(page.getByRole("img", { name: `${HOME.pictures[1]}. Its saved copy is gone` }))
    .toBeVisible();
  expect(document.querySelectorAll('[data-sent-picture="2"]')).toHaveLength(0);
});
