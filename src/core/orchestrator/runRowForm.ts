import { createHash } from "node:crypto";
import { parseDocument } from "htmlparser2";
import { escapeCardText } from "./cardText";

/**
 * A run card row's own form (docs/automation.md, "A run's card"): the
 * fields its card's body asks, read with the parser the host reads card
 * bodies with, as the card's frame reads them (`FRAME_FORM_SCRIPT`), and
 * the body under the row's aliases.
 */

/** One field a row's body asks, as its frame would send it. */
export type RowField = {
  /** The name the run card gives it. */
  alias: string;
  /** One pick, a set of picks, typed words, or a value the body holds. */
  kind: "single" | "multiple" | "text" | "hidden";
  /** The values its options may send; for a hidden field, the value it holds. */
  values: string[];
  /** It has a Something else row, whose words ride the answer as `written`. */
  writeIn: boolean;
  /** A typed field's own `maxlength`. */
  maxLength?: number;
};

export type RowForm = {
  body: string;
  /** Each alias mapped to the name or id the card's own body gave it. */
  aliases: Map<string, string>;
  fields: RowField[];
};

/** The prefix of every name the run card gives a row's fields. */
export const RUN_ROW_FIELD = "inf-run-";

type Identity = { id: string; offerId?: string; lifecycleId?: string };

/**
 * The name the run card gives one of a row's own names or ids, or its
 * choice when `name` is undefined. It is drawn from the row's card, the
 * offer of it drawn and the original name, never the row's place, so a
 * draft the views restore by name reaches only that offer of that card:
 * a pick never moves to another row once an earlier one leaves or changes.
 * Short and plain, so it stays within the wire's bound on a name.
 */
export function rowAlias(card: Identity, name?: string): string {
  const hash = createHash("sha256")
    .update(
      [card.id, card.offerId ?? "", card.lifecycleId ?? "", name === undefined ? "" : `=${name}`]
        .map((part) => `${part.length}:${part}`)
        .join(""),
    )
    .digest("hex")
    .slice(0, 24);
  return `${RUN_ROW_FIELD}${hash}`;
}

type Node = {
  type: string;
  name?: string;
  data?: string;
  attribs?: Record<string, string>;
  children?: Node[];
  startIndex?: number | null;
};

/** The attributes that name a field or point at one; the aria ones hold a list of ids. */
const NAMING = [
  "name",
  "id",
  "for",
  "list",
  "aria-labelledby",
  "aria-describedby",
  "aria-controls",
];

const IGNORED_INPUTS = new Set(["submit", "button", "reset", "image", "file"]);

const textOf = (node: Node): string =>
  node.type === "text" ? (node.data ?? "") : (node.children ?? []).map(textOf).join("");

/**
 * Read a row's form and give its body the row's aliases: every name and id
 * a naming attribute holds becomes `rowAlias`, the start tags that hold one
 * written again from their parsed attributes and the rest of the body kept
 * as written. A disabled control, or one the frame never sends, asks
 * nothing.
 */
export function rowForm(card: Identity & { body: string }): RowForm {
  const document = parseDocument(card.body, {
    decodeEntities: true,
    withStartIndices: true,
  }) as unknown as Node;
  const aliases = new Map<string, string>();
  const aliasOf = (original: string) => {
    const alias = rowAlias(card, original);
    aliases.set(alias, original);
    return alias;
  };
  const splices: { start: number; end: number; tag: string }[] = [];
  const fields = new Map<string, RowField>();
  const field = (name: string, kind: RowField["kind"]) => {
    const alias = aliasOf(name);
    const known = fields.get(alias);
    if (known) {
      if (kind === "multiple" || known.kind === "multiple") known.kind = "multiple";
      return known;
    }
    const made: RowField = { alias, kind, values: [], writeIn: false };
    fields.set(alias, made);
    return made;
  };
  const visit = (node: Node, disabled: boolean) => {
    const attribs = node.attribs;
    if (!attribs || !node.name) {
      for (const child of node.children ?? []) visit(child, disabled);
      return;
    }
    const off = disabled || "disabled" in attribs;
    if (NAMING.some((attr) => attr in attribs) && typeof node.startIndex === "number")
      splices.push(retagged(card.body, node.startIndex, node.name, attribs, aliasOf));
    const name = attribs.name;
    if (name && !off) read(node, name, field);
    // A disabled fieldset disables what it holds, as the browser does.
    const holds = off && node.name === "fieldset";
    for (const child of node.children ?? []) visit(child, disabled || holds);
  };
  visit(document, false);
  let body = card.body;
  for (const splice of splices.sort((a, b) => b.start - a.start))
    body = body.slice(0, splice.start) + splice.tag + body.slice(splice.end);
  return { body, aliases, fields: [...fields.values()] };
}

/** What one named control asks, read as the frame's `answerOf` reads it. */
function read(
  node: Node,
  name: string,
  field: (name: string, kind: RowField["kind"]) => RowField,
): void {
  const attribs = node.attribs ?? {};
  const max = Number(attribs.maxlength);
  const maxLength = Number.isInteger(max) && max >= 0 ? max : undefined;
  if (node.name === "textarea") {
    const typed = field(name, "text");
    if (maxLength !== undefined) typed.maxLength = Math.max(typed.maxLength ?? 0, maxLength);
    return;
  }
  if (node.name === "select") {
    const asked = field(name, "multiple" in attribs ? "multiple" : "single");
    const options = (function all(at: Node): Node[] {
      return (at.children ?? []).flatMap((child) =>
        child.name === "option" ? [child] : all(child),
      );
    })(node);
    for (const option of options) {
      if ("disabled" in (option.attribs ?? {})) continue;
      if ("data-inf-write-in" in (option.attribs ?? {})) asked.writeIn = true;
      else asked.values.push(option.attribs?.value ?? textOf(option).replace(/\s+/g, " ").trim());
    }
    return;
  }
  if (node.name !== "input") return;
  const type = (attribs.type ?? "text").toLowerCase();
  if (IGNORED_INPUTS.has(type)) return;
  if (type === "radio" || type === "checkbox") {
    const asked = field(name, type === "radio" ? "single" : "multiple");
    if ("data-inf-write-in" in attribs) asked.writeIn = true;
    else asked.values.push(attribs.value ?? "on");
    return;
  }
  if (type === "hidden") {
    field(name, "hidden").values.push(attribs.value ?? "");
    return;
  }
  const typed = field(name, "text");
  if (maxLength !== undefined) typed.maxLength = Math.max(typed.maxLength ?? 0, maxLength);
}

/** A start tag written again from its parsed attributes, its names and ids under their aliases. */
function retagged(
  body: string,
  start: number,
  tag: string,
  attribs: Record<string, string>,
  aliasOf: (original: string) => string,
): { start: number; end: number; tag: string } {
  const written = Object.entries(attribs).map(([attr, value]) => {
    let next = value;
    if (attr.startsWith("aria-") && NAMING.includes(attr))
      next = value.split(/\s+/).filter(Boolean).map(aliasOf).join(" ");
    else if (NAMING.includes(attr)) next = aliasOf(value);
    return next === "" && !NAMING.includes(attr) ? attr : `${attr}="${escapeCardText(next)}"`;
  });
  return { start, end: startTagEnd(body, start), tag: `<${[tag, ...written].join(" ")}>` };
}

/** Where a start tag ends: past its first `>` outside a quoted value; a quote inside an unquoted value opens nothing. */
function startTagEnd(body: string, start: number): number {
  let quote = "";
  let before = "";
  for (let at = start + 1; at < body.length; at++) {
    const char = body[at] ?? "";
    if (quote) {
      if (char === quote) quote = "";
    } else if ((char === '"' || char === "'") && before === "=") quote = char;
    else if (char === ">") return at + 1;
    if (!/\s/.test(char)) before = char;
  }
  return body.length;
}
