import { type SentFile, sentFileSchema, wordsWithFiles } from "@shared/attachments";
import { steerPictures } from "./sentPictureRead";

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
    const file = sentFileSchema.safeParse(entry);
    return file.success ? [file.data] : [];
  });
}

/** A message's text files (`captain_asks.images_json`, beside its pictures). */
export function askFiles(json: string | null): SentFile[] {
  return filesIn(parsed(json));
}

/**
 * A captain's thread line's text files (`card_messages.files_json`), kept by
 * name and size alone; a line a build before that kept whole entries reads
 * the same.
 */
export function lineFiles(json: string | null | undefined): SentFile[] {
  return listed(parsed(json));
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

type SteerShape = { actor?: string | null; text: string; data: Record<string, unknown> | null };

/** The words `SteerEventData.words` spans, empty when they typed none; undefined without a span that fits. */
export function spanWords(steer: SteerShape): string | undefined {
  const span = steer.data?.words as { from?: unknown; to?: unknown } | undefined;
  if (!span || typeof span.from !== "number" || typeof span.to !== "number") return undefined;
  if (span.from > span.to || span.to > steer.text.length) return undefined;
  return steer.text.slice(span.from, span.to).trim();
}

/**
 * The words a captain's steer that sent files typed: those it saved apart
 * (`SteerEventData.typed`), else the span its text carries; undefined for a
 * steer that sent no file, or one whose words cannot be found.
 */
export function steerTyped(steer: SteerShape): string | undefined {
  if (steer.actor !== "captain" || !steerFiles(steer).length) return undefined;
  const typed = steer.data?.typed;
  return typeof typed === "string" ? typed : spanWords(steer);
}

/**
 * A captain's steer as a text-only reader shows it (task history, task
 * detail, the event stream): their words and the files' names, never the
 * previews and pointers the crewmate was sent. The saved steer keeps them.
 */
export function steerReceipt(steer: SteerShape): string {
  const typed = steerTyped(steer);
  return typed === undefined
    ? steer.text
    : wordsWithFiles(typed, steerFiles(steer), steerPictures(steer));
}
