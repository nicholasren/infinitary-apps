import { type SentFile, sentFileSchema, sentFilesOf } from "@shared/attachments";

/**
 * Files you sent (docs/composer.md, "Files you sent"): the text files a
 * captain's line carried, read back by name and size from the record that
 * kept them, for a view to draw as a row in place of the preview the first
 * mate read. Where each copy lives stays here.
 */

function parsed(json: string | null | undefined): unknown {
  if (!json) return undefined;
  try {
    return JSON.parse(json);
  } catch {
    return undefined;
  }
}

/** Each text file in a JSON list, skipping a picture or an entry of any other shape. */
export function filesIn(value: unknown): SentFile[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry: unknown) => {
    if (!entry || typeof entry !== "object" || (entry as { kind?: unknown }).kind !== "text")
      return [];
    const file = sentFileSchema.safeParse({
      name: (entry as { name?: unknown }).name,
      bytes: (entry as { bytes?: unknown }).bytes,
    });
    return file.success ? (sentFilesOf([file.data]) ?? []) : [];
  });
}

/** A message's text files (`captain_asks.images_json`, beside its pictures). */
export function askFiles(json: string | null): SentFile[] {
  return filesIn(parsed(json));
}

/** A captain's thread line's text files (`card_messages.files_json`). */
export function lineFiles(json: string | null | undefined): SentFile[] {
  return filesIn(parsed(json));
}

/** A footer choice's text files (`ChoiceCarriedRecord.sentFiles`), from its saved action. */
export function choiceFiles(payloadJson: string): SentFile[] {
  const payload = parsed(payloadJson) as { carried?: { sentFiles?: unknown } } | null | undefined;
  return listed(payload?.carried?.sentFiles);
}

/** A steer's text files (`SteerEventData.files`). */
export function steerFiles(event: { data: Record<string, unknown> | null }): SentFile[] {
  return listed(event.data?.files);
}

/** Each entry of a list of rows already kept by name and size. */
function listed(files: unknown): SentFile[] {
  if (!Array.isArray(files)) return [];
  return files.flatMap((entry: unknown) => {
    const file = sentFileSchema.safeParse(entry);
    return file.success ? [file.data] : [];
  });
}
