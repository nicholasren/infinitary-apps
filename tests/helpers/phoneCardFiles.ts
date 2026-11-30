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

/** A tide table for the harbour's launch week, four turns of the tide a day. */
function tideTable(): Buffer {
  const rows = ["date,time,height_m,kind"];
  for (let day = 1; day <= 7; day += 1) {
    const date = `2026-12-0${day}`;
    rows.push(
      `${date},04:12,4.31,high`,
      `${date},10:27,0.62,low`,
      `${date},16:40,4.18,high`,
      `${date},22:55,0.71,low`,
    );
  }
  return Buffer.from(`${rows.join("\n")}\n`);
}

/**
 * INF-7850 part 2: the files a crewmate kept for the captain on the harbour answer note, in its order, each written
 * where the computer keeps a card file's copy (`keepCardFiles`, src/core/pi/cardFiles.ts) so the phone's Open reads
 * it through the computer's own `inf:cards:file` read. Five files, so the phone folds them.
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
