import type { InvokeRequest } from "@shared/ipc";
import { type MessageFile, withPastedFiles } from "./overflow";

/** The view's actual new input, before attachment decoration; internal replays do not use this boundary. */
export function prepareComposerTurn(turn: InvokeRequest<"inf:converse">[0]) {
  const input: Exclude<typeof turn, string> = typeof turn === "string" ? { text: turn } : turn;
  const messageFiles: MessageFile[] = [];
  const text = withPastedFiles(input.text ?? "", input.files, messageFiles, "firstmate");
  const captainText = (input.text ?? "").trim();
  return {
    ...input,
    text,
    captainText,
    // A cut file's preview and hint are the first mate's alone: every view
    // reads the captain's own words (`askReceipt`).
    ...(messageFiles.length ? { receipt: captainText } : {}),
    messageFiles,
  };
}
