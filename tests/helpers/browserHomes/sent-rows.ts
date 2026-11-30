import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { attachmentPath, initAttachmentsDir, keepImages } from "../../../src/core/attachments";
import { initOverflowDir, type MessageFile, withPastedFiles } from "../../../src/core/overflow";
import { CardStore } from "../../../src/core/storage/cardStore";
import { openDatabase } from "../../../src/core/storage/db";
import { SettingsStore } from "../../../src/core/storage/settingsStore";
import type { HomeRead } from "../browserFreshHome";

export type SentRowsHome = {
  card: { id: string; title: string };
  pictureWords: string;
  pasteWords: string;
  pictures: [string, string];
  log: string;
};

const root = join(__dirname, "../../..");
const png = (path: string) => readFileSync(join(root, path)).toString("base64");

/** The captain's first line is the card's first message; its pictures are read by that line. */
export const asked: HomeRead[] = [
  ["inf:cards:thread", ["fm-sent-rows"]],
  ["inf:pictures:sent", [{ kind: "card-message", id: 1 }, 1]],
  ["inf:pictures:sent", [{ kind: "card-message", id: 1 }, 2]],
];

/**
 * A first mate's card whose thread holds a line the captain sent with two
 * pictures, the second's kept copy since removed, and a line they sent with a
 * pasted log, written through the stores the card reply path writes.
 */
export default function seed(userDataDir: string, home: SentRowsHome): void {
  // The core points both folders at its home when it boots; this seed writes before then.
  initAttachmentsDir(join(userDataDir, "attachments"));
  initOverflowDir(join(userDataDir, "overflow"));
  const db = openDatabase(userDataDir);
  try {
    const start = Date.now() - 10 * 60_000;
    new SettingsStore(db).setFirstRun({
      welcomedAt: start,
      welcomeState: "consumed",
      firstTurnAt: start,
    });
    const cards = new CardStore(db);
    cards.upsert({
      id: home.card.id,
      author: "firstmate",
      meta: "firstmate",
      priority: 30,
      title: home.card.title,
      body: "<p>Keep the current layout, or move to two columns.</p>",
      status: "ready",
      createdAt: start,
      actions: [
        { id: "two", label: "Two columns", default: true },
        { id: "keep", label: "Keep it" },
      ],
    });
    const kept = keepImages("card-line-pictures", [
      {
        mimeType: "image/png",
        data: png("release-notes/pictures/home-scene-never-cut-light.png"),
        name: home.pictures[0],
      },
      {
        mimeType: "image/png",
        data: png("packaging/build/dmg-background.png"),
        name: home.pictures[1],
      },
    ]);
    const line = cards.appendMessage({
      cardId: home.card.id,
      who: "captain",
      text: `${home.pictureWords}\n[attached 2 pictures]`,
      captainText: home.pictureWords,
      attachments: kept,
      at: start + 60_000,
    });
    if (line.id !== 1) throw new Error(`The captain's line was kept as ${line.id}`);
    const gone = kept[1];
    if (gone) rmSync(attachmentPath(gone));
    const files: MessageFile[] = [];
    cards.appendMessage({
      cardId: home.card.id,
      who: "captain",
      text: withPastedFiles(home.pasteWords, [{ text: home.log }], files, "firstmate"),
      captainText: home.pasteWords,
      files,
      at: start + 120_000,
    });
  } finally {
    db.close();
  }
}
