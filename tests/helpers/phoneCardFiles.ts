import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type AppPaths, crewmateCardPicturesDir } from "@core/paths";
import { type CardFile, cardFileId, cardFileStoredName } from "@shared/cardFiles";

/** A one-page PDF whose page reads `line`, its cross-reference offsets counted from its own bytes. */
function onePagePdf(line: string): Buffer {
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    `<< /Length ${`BT /F1 24 Tf 72 700 Td (${line}) Tj ET`.length} >>\nstream\nBT /F1 24 Tf 72 700 Td (${line}) Tj ET\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  let text = "%PDF-1.4\n";
  const offsets = objects.map((body, index) => {
    const at = Buffer.byteLength(text);
    text += `${index + 1} 0 obj\n${body}\nendobj\n`;
    return at;
  });
  const xref = Buffer.byteLength(text);
  text += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const at of offsets) text += `${String(at).padStart(10, "0")} 00000 n \n`;
  text += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(text);
}

/**
 * A year of the harbour's predicted tide heights every six minutes, as a tide table is published: the two daily
 * lunar tides (M2, 12.42 h) beside the solar one (S2, 12 h) over the mean level. About 2 MB, so the phone reads it in
 * pieces.
 */
function tideTable(): Buffer {
  const rows = ["time,height_m"];
  const start = Date.UTC(2026, 0, 1);
  for (let minute = 0; minute < 365 * 24 * 60; minute += 6) {
    const hours = minute / 60;
    const height =
      2.4 +
      1.9 * Math.cos((2 * Math.PI * hours) / 12.42) +
      0.3 * Math.cos((2 * Math.PI * hours) / 12);
    rows.push(
      `${new Date(start + minute * 60_000).toISOString().slice(0, 16)},${height.toFixed(2)}`,
    );
  }
  return Buffer.from(`${rows.join("\n")}\n`);
}

/**
 * INF-7850 part 2: the files a crewmate kept for the captain on the harbour answer note, in its order, each written
 * where the computer keeps a card file's copy (`keepCardFiles`, src/core/pi/cardFiles.ts) so the phone's Open reads
 * it through the computer's own `inf:cards:file` read. Five files, so the phone folds them; the tide table takes
 * more than one piece.
 */
export function keepHarbourCardFiles(paths: AppPaths, taskId: string): CardFile[] {
  const contents: [string, Buffer][] = [
    ["harbour-launch-window.pdf", onePagePdf("Harbour launch window: 3 to 5 December")],
    ["tide-table.csv", tideTable()],
    [
      "pilot-boat-roster.csv",
      Buffer.from("boat,skipper,shift\nPilot 1,A. Moreau,early\nPilot 2,K. Osei,late\n"),
    ],
    [
      "north-entrance-survey.txt",
      Buffer.from("North entrance depth survey\nShoal at buoy 4 holds 6.2 m at low water.\n"),
    ],
    [
      "launch-checklist.md",
      Buffer.from(
        "# Launch checklist\n\n- Tug on station\n- Pilot aboard\n- Harbour master told\n",
      ),
    ],
  ];
  const directory = crewmateCardPicturesDir(paths, taskId);
  mkdirSync(directory, { recursive: true });
  return contents.map(([name, bytes]) => {
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const id = cardFileId(taskId, sha256);
    const path = join(directory, cardFileStoredName(id));
    writeFileSync(path, bytes, { mode: 0o600 });
    return { id, name, bytes: bytes.length, sha256, path };
  });
}
