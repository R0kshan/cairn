/**
 * Stage 2: recursive-descent parser turning the token stream into a `Model`
 * (elements with nesting, flows, business objects, legend notes, style). Grammar
 * is `diagram <type> "Title"` then declarations; `applyStyleEntry` handles the
 * style DSL. Recovers from errors via `syncToNextLine` and reports them as
 * `E01xx` diagnostics, so a broken file still yields a partial model. Rejects the
 * reserved keys `__proto__`/`constructor`/`prototype` at parse time.
 */

import { lex } from "./lexer.ts";
import type { Token } from "./models/token.ts";
import type {
  Model,
  Element,
  Flow,
  StyleProps,
  DiagramStyle,
  Span,
  AttachRole,
  AttachSide,
} from "./models/ast.ts";
import type { Diagnostic } from "./models/diagnostic.ts";
import { defaultDiagramStyle, ATTACH_ROLES, ATTACH_SIDES } from "./models/ast.ts";
import { themeNames } from "./themes.ts";
import { indexElementsById } from "./element-tree.ts";
import { wrapText } from "./text-metrics.ts";

/**
 * The parser's cursor and the productions that recurse back into it. Bundled so
 * the leaf productions can live at top level instead of nesting inside `parse`
 * — they mutate the shared cursor, so they cannot simply take copies.
 */
interface Parser {
  model: Model;
  lookAhead: (offset?: number) => Token;
  matchToken: (kind: string, text?: string) => boolean;
  advance: () => Token;
  skipNewlines: () => void;
  reportError: (message: string, span: Span, help?: string) => void;
  /** `reportError` for a production that owns a code other than `E0101`. */
  reportCoded: (code: string, message: string, span: Span, help?: string) => void;
  syncToNextLine: () => void;
  /** Cursor marks, for the keyword blocks that commit only once `{` follows. */
  save: () => number;
  restore: (mark: number) => void;
  /** Boxed so `parseFlow` can advance it — flow ids are assigned in source order. */
  flowSequence: { next: number };
  /** `ID.side` endpoints awaiting `resolveAttachSides` once the id index exists. */
  endpointSplits: EndpointSplit[];
  parseStyleEntries: (target: DiagramStyle | null, inline: StyleProps | null, flow?: Flow) => void;
  parseElementBody: (parent: Element) => void;
}

/** `ID -> ID "label" (proto, format) [BO…] { … }`, everything after the target
 *  optional. `sourceToken` (the source id) is already consumed by the caller. */
function parseFlow(p: Parser, sourceToken: Token): void {
  const { matchToken, advance, reportError, lookAhead, syncToNextLine, model } = p;
  const arrowToken = advance();
  if (!matchToken("id")) {
    reportError(`target identifier expected after \`${arrowToken.text}\``, lookAhead().span);
    syncToNextLine();
    return;
  }
  const targetToken = advance();
  const flow: Flow = {
    id: "F" + String(++p.flowSequence.next).padStart(2, "0"),
    from: sourceToken.text,
    fromSpan: sourceToken.span,
    to: targetToken.text,
    toSpan: targetToken.span,
    span: {
      line: sourceToken.span.line,
      col: sourceToken.span.col,
      len: targetToken.span.col + targetToken.span.len - sourceToken.span.col,
    },
  };
  if (arrowToken.text === "-->") flow.lineStyle = "dashed";
  else if (arrowToken.text === "..>") flow.lineStyle = "dotted";
  // The label follows the target directly; a `:` between them is legacy syntax,
  // still accepted so files written before it became optional keep parsing.
  const hadColon = matchToken("colon");
  if (hadColon) advance();
  if (matchToken("str")) flow.label = advance().text;
  else if (
    hadColon &&
    !matchToken("lparen") &&
    !matchToken("lbrack") &&
    !matchToken("lbrace") &&
    !matchToken("nl") &&
    !matchToken("rbrace") &&
    !matchToken("eof")
  ) {
    reportError(
      "flow label expected after `:`",
      lookAhead().span,
      'give a `"label"`, or drop the `:`: `A -> B (HTTPS/443)`',
    );
  }
  if (matchToken("lparen")) {
    const openParen = advance();
    const values: string[] = [];
    while ((matchToken("id") || matchToken("num") || matchToken("str")) && values.length < 2) {
      values.push(advance().text);
      if (matchToken("comma")) advance();
    }
    if (matchToken("rparen")) advance();
    else
      reportError(
        "`)` expected to close the technical attributes",
        lookAhead().span,
        'e.g. `A -> B "Envoi" (SFTP, XML)`',
      );
    flow.tech = {
      protocol: values[0],
      format: values[1],
      span: openParen.span,
    };
  }
  if (matchToken("lbrack")) {
    advance();
    flow.objects = [];
    while (matchToken("id")) {
      const token = advance();
      flow.objects.push({ id: token.text, span: token.span });
      if (matchToken("comma")) advance();
    }
    if (matchToken("rbrack")) advance();
    else
      reportError(
        "`]` expected to close the business-object list",
        lookAhead().span,
        'e.g. `A -> B "Validation" [BO_CMD]`',
      );
  }
  if (matchToken("lbrace")) {
    advance();
    flow.style = {};
    p.parseStyleEntries(null, flow.style, flow);
  }
  for (const split of [
    splitEndpoint(sourceToken, flow, "from"),
    splitEndpoint(targetToken, flow, "to"),
  ])
    if (split) p.endpointSplits.push(split);
  model.flows.push(flow);
}

/** `<kind> ID "label" { … }`, everything after the id optional.
 *  `sourceToken` (the kind) is already consumed by the caller. */
function parseElement(p: Parser, sourceToken: Token, parent: Element | null): void {
  const { matchToken, advance, reportError, syncToNextLine, model } = p;
  if (!matchToken("id")) {
    reportError(
      `invalid declaration: \`${sourceToken.text}\` alone on this line`,
      sourceToken.span,
      'an element reads `<kind> <ID> "Label"`, a flow `<ID> -> <ID> "label"`',
    );
    syncToNextLine();
    return;
  }
  const identifierToken = advance();
  const element: Element = {
    kind: sourceToken.text,
    kindSpan: sourceToken.span,
    id: identifierToken.text,
    idSpan: identifierToken.span,
    children: [],
    parent: parent ?? undefined,
  };
  if (matchToken("str")) element.label = advance().text;
  if (matchToken("lbrace")) {
    advance();
    p.parseElementBody(element);
  }
  (parent ? parent.children : model.elements).push(element);
}

/**
 * An endpoint written `ID.suffix…` — `.` is a legal id character, so the split
 * is only a *candidate* here: `resolveEndpointSuffixes` decides against
 * `model.index` whether the whole text is an id, or an id plus attachment
 * suffixes — a side (`APP.right`), a role (`CAPTURE.producer`), or one of each
 * (`CAPTURE.producer.top`), which answer different questions and so accumulate.
 */
interface EndpointSplit {
  flow: Flow;
  end: "from" | "to";
  raw: string;
  rawSpan: Span;
  /** Every dot-separated part of the text, each with the span it occupies. */
  parts: { text: string; span: Span }[];
}

/**
 * Cuts `ID.a.b` into its dot-separated parts; null when there is nothing to
 * cut — no dot, or a dot at either end, where the text is an id and only an id.
 * How many of the parts are the id is not decided here: that needs the index.
 */
function splitEndpoint(token: Token, flow: Flow, end: "from" | "to"): EndpointSplit | null {
  const texts = token.text.split(".");
  if (texts.length < 2 || texts.some((text) => !text)) return null;
  let col = token.span.col;
  const parts = texts.map((text) => {
    const span = { line: token.span.line, col, len: text.length };
    col += text.length + 1; // the part and the `.` that followed it
    return { text, span };
  });
  return { flow, end, raw: token.text, rawSpan: token.span, parts };
}

/**
 * Decides, per endpoint written with a dot, whether it names an element, or an
 * element followed by attachment suffixes: a side (`APP.right`), a role towards
 * the queue at the other end (`CAPTURE.producer`), or both, in either order
 * (`CAPTURE.producer.top`). The two answer different questions — a side is
 * where the flow leaves *this* element, a role which cap it meets on the queue
 * — so they accumulate instead of competing. Two of the same kind do compete,
 * and that is E0227.
 *
 * A declared id always wins — an element may legitimately be called `API.right`
 * — so the suffix reading only applies when the whole text is unknown. The
 * longest declared prefix is the element, for the same reason: `A.producer`
 * declared is that element, not `A` plus a role.
 */
function resolveEndpointSuffixes(
  splits: EndpointSplit[],
  model: Model,
  diagnostics: Diagnostic[],
): void {
  const sideOf = (text: string) => (ATTACH_SIDES as string[]).includes(text);
  const roleOf = (text: string) => (ATTACH_ROLES as string[]).includes(text);
  for (const split of splits) {
    if (model.index.has(split.raw)) {
      // Everything a suffix reading *would* have taken, which is the trailing
      // run of side and role words — all of it dropped together, so the warning
      // names the whole run rather than its last word over a base that may
      // never have been declared (`A.producer` in `A.producer.top`).
      let head = split.parts.length;
      while (head > 1 && (sideOf(split.parts[head - 1].text) || roleOf(split.parts[head - 1].text)))
        head--;
      const shadowed = split.parts.slice(head).map((part) => part.text);
      if (shadowed.length) {
        const base = split.parts
          .slice(0, head)
          .map((part) => part.text)
          .join(".");
        const reading = [
          shadowed.some((text) => roleOf(text)) ? "a role" : "",
          shadowed.some((text) => sideOf(text)) ? "an attachment side" : "",
        ].filter(Boolean);
        diagnostics.push({
          code: "W0571",
          severity: "warning",
          message: `\`${split.raw}\` is a declared element, so \`.${shadowed.join(".")}\` is not read as ${reading.join(" and ")}`,
          span: split.rawSpan,
          note: "a declared id always wins over the `ID.side` reading",
          help: `rename the element if you meant \`.${shadowed.join(".")}\` on \`${base}\``,
        });
      }
      continue;
    }
    // Longest prefix first, so an id that happens to end in `.producer` is
    // preferred over reading that word as a role.
    let cut = 0;
    for (let take = split.parts.length - 1; take >= 1; take--) {
      const base = split.parts
        .slice(0, take)
        .map((part) => part.text)
        .join(".");
      if (model.index.has(base)) {
        cut = take;
        break;
      }
    }
    if (!cut) continue; // unknown either way — E0220 reports it
    let side: { value: AttachSide; span: Span } | undefined;
    let role: { value: AttachRole; span: Span } | undefined;
    for (const part of split.parts.slice(cut)) {
      const partIsSide = sideOf(part.text);
      const partIsRole = roleOf(part.text);
      if (!partIsSide && !partIsRole) {
        diagnostics.push({
          code: "E0223",
          severity: "error",
          message: `unknown endpoint suffix \`${part.text}\``,
          span: part.span,
          note: "an endpoint names either the side it attaches to, as the diagram is read, or its role towards a queue",
          help: "use `left`, `right`, `top` or `bottom` — `APP.right -> DB.left` — or `producer` / `consumer`, e.g. `CAPTURE.producer -> EVENTS`, or one of each: `CAPTURE.producer.top -> EVENTS`",
        });
        continue;
      }
      // The first of each kind stands, so the reported one is the extra rather
      // than a silent last-wins the author would have to know about.
      const held = partIsSide ? side : role;
      if (held) {
        diagnostics.push({
          code: "E0227",
          severity: "error",
          message: `this endpoint already names ${partIsSide ? `the \`${held.value}\` side` : `the \`${held.value}\` role`}`,
          span: part.span,
          note: `\`${split.raw}\` names two ${partIsSide ? "attachment sides" : "roles"}, and only one can hold`,
          help: partIsSide
            ? "keep one side — a side and a *role* do accumulate, e.g. `CAPTURE.producer.top`"
            : "keep one role — a role and a *side* do accumulate, e.g. `CAPTURE.producer.top`",
        });
        continue;
      }
      if (partIsSide) side = { value: part.text as AttachSide, span: part.span };
      else role = { value: part.text as AttachRole, span: part.span };
    }
    // The endpoint is rebound to the base whatever the suffixes said: with an
    // unknown one the element is still identified, so E0223 reports the real
    // problem alone instead of trailing an `unknown reference` for the same text.
    const baseParts = split.parts.slice(0, cut);
    const baseText = baseParts.map((part) => part.text).join(".");
    const baseSpan = { line: split.rawSpan.line, col: split.rawSpan.col, len: baseText.length };
    if (split.end === "from") {
      split.flow.from = baseText;
      split.flow.fromSpan = baseSpan;
      split.flow.fromSide = side;
      split.flow.fromRole = role;
    } else {
      split.flow.to = baseText;
      split.flow.toSpan = baseSpan;
      split.flow.toSide = side;
      split.flow.toRole = role;
    }
  }
}

/** `order: <n>` inside an element body. Backtracks when `order` is not followed
 *  by a colon, so `order` stays usable as an id. Layout, not cosmetics — hence a
 *  statement of its own rather than a `style` property. */
function tryOrderEntry(p: Parser, parent: Element | null): boolean {
  const { matchToken, advance, reportCoded, save, restore, syncToNextLine } = p;
  if (!parent || !matchToken("id", "order")) return false;
  const mark = save();
  const keyToken = advance();
  if (!matchToken("colon")) {
    restore(mark);
    return false;
  }
  advance();
  const valueToken = matchToken("num") ? advance() : null;
  const value = valueToken ? Number(valueToken.text) : Number.NaN;
  if (!Number.isInteger(value) || value < 0) {
    reportCoded(
      "E0106",
      "`order` expects a whole number ≥ 0",
      (valueToken ?? keyToken).span,
      "e.g. `order: 1` — lower comes first in reading order",
    );
    syncToNextLine();
    return true;
  }
  parent.order = { value, span: valueToken!.span };
  return true;
}

/** `side: <left|top|right|bottom>` inside an element body. Backtracks when
 *  `side` is not followed by a colon, so `side` stays usable as an id. Layout
 *  like `order:`, not cosmetics — hence a statement of its own. */
function trySideEntry(p: Parser, parent: Element | null): boolean {
  const { matchToken, advance, reportCoded, save, restore, syncToNextLine } = p;
  if (!parent || !matchToken("id", "side")) return false;
  const mark = save();
  const keyToken = advance();
  if (!matchToken("colon")) {
    restore(mark);
    return false;
  }
  advance();
  const valueToken = matchToken("id") ? advance() : null;
  if (!valueToken || !(ATTACH_SIDES as string[]).includes(valueToken.text)) {
    reportCoded(
      "E0111",
      "`side` expects `left`, `top`, `right` or `bottom`",
      (valueToken ?? keyToken).span,
      "e.g. `side: top` — the side of the drawing this element sits on",
    );
    syncToNextLine();
    return true;
  }
  parent.side = { value: valueToken.text as AttachSide, span: valueToken.span };
  return true;
}

/**
 * A `dx, dy` pair of whole numbers. The lexer has no sign: `-` is an id
 * character, so `-20` arrives as an `id` token whose text happens to be a
 * number — which is why this reads both kinds rather than only `num`.
 * Returns `null` when either half is missing or not a whole number.
 */
function readOffsetPair(p: Parser): { dx: number; dy: number; span: Span } | null {
  const { matchToken, advance } = p;
  const readWhole = (): { value: number; span: Span } | null => {
    if (!matchToken("num") && !matchToken("id")) return null;
    const token = advance();
    const value = /^-?\d+$/.test(token.text) ? Number(token.text) : Number.NaN;
    return Number.isInteger(value) ? { value, span: token.span } : null;
  };
  const dx = readWhole();
  if (!dx || !matchToken("comma")) return null;
  advance();
  const dy = readWhole();
  if (!dy) return null;
  return {
    dx: dx.value,
    dy: dy.value,
    span: { line: dx.span.line, col: dx.span.col, len: dy.span.col + dy.span.len - dx.span.col },
  };
}

/**
 * A `key: <a>, <b>` pair inside an element body — one grammar, two meanings:
 * `offset:` for where the layout put the element, `size:` for how big it made
 * it. Backtracks when the key is not followed by a colon, so both stay usable
 * as ids. Layout like `order:`, not cosmetics — hence statements of their own
 * rather than `style` properties.
 */
function tryPairEntry(
  p: Parser,
  parent: Element | null,
  entry: { key: "offset" | "size"; code: string; message: string; help: string },
  put: (element: Element, pair: { dx: number; dy: number; span: Span }) => void,
): boolean {
  const { matchToken, advance, reportCoded, save, restore, syncToNextLine } = p;
  if (!parent || !matchToken("id", entry.key)) return false;
  const mark = save();
  const keyToken = advance();
  if (!matchToken("colon")) {
    restore(mark);
    return false;
  }
  advance();
  const pair = readOffsetPair(p);
  if (!pair) {
    reportCoded(entry.code, entry.message, keyToken.span, entry.help);
    syncToNextLine();
    return true;
  }
  put(parent, pair);
  return true;
}

const tryOffsetEntry = (p: Parser, parent: Element | null): boolean =>
  tryPairEntry(
    p,
    parent,
    {
      key: "offset",
      code: "E0109",
      message: "`offset` expects two whole numbers — `offset: <dx>, <dy>`",
      help: "e.g. `offset: 40, -20` — 40px right and 20px up from where the layout put it",
    },
    (element, pair) => {
      element.offset = pair;
    },
  );

const trySizeEntry = (p: Parser, parent: Element | null): boolean =>
  tryPairEntry(
    p,
    parent,
    {
      key: "size",
      code: "E0110",
      message: "`size` expects two whole numbers — `size: <dw>, <dh>`",
      help: "e.g. `size: 120, 40` — 120px wider and 40px taller than the layout made it",
    },
    (element, pair) => {
      element.size = { dw: pair.dx, dh: pair.dy, span: pair.span };
    },
  );

/** `logo: <name>` or `logo: "<path>"` inside an element body. Backtracks when
 *  `logo` is not followed by a colon, so `logo` stays usable as an id. Content
 *  rather than cosmetics — hence a statement of its own, not a `style` property.
 *
 *  Only the shape is settled here: whether the name exists, whether the kind
 *  takes a logo and whether a path is really a path are semantic questions the
 *  validator answers, so every logo rule lives in one place. */
function tryLogoEntry(p: Parser, parent: Element | null): boolean {
  const { matchToken, advance, reportCoded, save, restore, syncToNextLine } = p;
  if (!parent || !matchToken("id", "logo")) return false;
  const mark = save();
  const keyToken = advance();
  if (!matchToken("colon")) {
    restore(mark);
    return false;
  }
  advance();
  const valueToken = matchToken("id") || matchToken("str") ? advance() : null;
  if (!valueToken || valueToken.text.length === 0) {
    reportCoded(
      "E0105",
      "`logo` expects a built-in name or a quoted file path",
      (valueToken ?? keyToken).span,
      'e.g. `logo: react`, or `logo: "./logos/acme.svg"` for your own',
    );
    syncToNextLine();
    return true;
  }
  parent.logo = {
    value: valueToken.text,
    source: valueToken.kind === "str" ? "file" : "builtin",
    span: valueToken.span,
  };
  return true;
}

/** Top-level `legend { note "…" }`. Backtracks when `legend` is not followed by
 *  a brace, so an element may still be called `legend`. */
function tryLegendBlock(p: Parser): boolean {
  const { matchToken, advance, reportError, lookAhead, skipNewlines, syncToNextLine, model } = p;
  if (!matchToken("id", "legend")) return false;
  const mark = p.save();
  advance();
  if (!matchToken("lbrace")) {
    p.restore(mark);
    return false;
  }
  advance();
  skipNewlines();
  while (!matchToken("rbrace") && !matchToken("eof")) {
    if (matchToken("id", "note")) {
      advance();
      if (matchToken("str")) model.legendNotes.push(advance().text);
      else
        reportError(
          "text expected after `note`",
          lookAhead().span,
          'e.g. `note "Named-data flows are subject to GDPR"`',
        );
    } else {
      reportError('legend entries are `note "…"` lines', lookAhead().span);
      syncToNextLine();
    }
    skipNewlines();
  }
  if (matchToken("rbrace")) advance();
  else reportError("`}` expected to close the legend block", lookAhead().span);
  return true;
}

/** Top-level `business-object ID "name" "description"`. No backtrack: once the
 *  keyword matches, the line commits to this shape. */
function tryBusinessObject(p: Parser): boolean {
  const { matchToken, advance, reportError, lookAhead, syncToNextLine, model } = p;
  if (!matchToken("id", "business-object")) return false;
  advance();
  if (!matchToken("id")) {
    reportError(
      "identifier expected after `business-object`",
      lookAhead().span,
      'e.g. `business-object BO_CMD "Commande" "description"`',
    );
    syncToNextLine();
    return true;
  }
  const idToken = advance();
  let name = idToken.text;
  let description: string | undefined;
  if (matchToken("str")) name = advance().text;
  if (matchToken("str")) description = advance().text;
  model.businessObjects.push({
    id: idToken.text,
    idSpan: idToken.span,
    name,
    description,
  });
  return true;
}

/** Everything else: `ID -> ID …` flows and `<kind> ID "label" { … }` elements.
 *  The two share their leading identifier, so they are one grammar production,
 *  not two. */
function parseFlowOrElement(p: Parser, parent: Element | null): void {
  if (!p.matchToken("id")) {
    p.reportError("declaration expected (element, flow or `style`)", p.lookAhead().span);
    p.syncToNextLine();
    return;
  }
  const sourceToken = p.advance();
  if (p.matchToken("arrow")) parseFlow(p, sourceToken);
  else parseElement(p, sourceToken, parent);
}

/** Parses Cairn DSL source into a Model and returns any diagnostic messages. */
export function parse(src: string): { model: Model; diags: Diagnostic[] } {
  const diagnostics: Diagnostic[] = [];
  const tokens = lex(src, diagnostics);
  let position = 0;

  const lookAhead = (offset = 0): Token => tokens[Math.min(position + offset, tokens.length - 1)];
  const matchToken = (kind: string, text?: string) =>
    lookAhead().kind === kind && (text === undefined || lookAhead().text === text);
  const advance = (): Token => tokens[position < tokens.length - 1 ? position++ : position];
  const skipNewlines = () => {
    while (matchToken("nl")) advance();
  };
  const reportCoded = (code: string, message: string, span: Span, help?: string) =>
    diagnostics.push({
      code,
      severity: "error",
      message,
      span,
      help,
    });
  const reportError = (message: string, span: Span, help?: string) =>
    reportCoded("E0101", message, span, help);
  const syncToNextLine = () => {
    while (!matchToken("nl") && !matchToken("eof")) advance();
  };

  const model: Model = {
    elements: [],
    flows: [],
    businessObjects: [],
    legendNotes: [],
    style: defaultDiagramStyle(),
    index: new Map(),
  };
  const flowSequence = { next: 0 };
  const endpointSplits: EndpointSplit[] = [];

  skipNewlines();
  if (matchToken("id", "diagram")) {
    advance();
    if (matchToken("id")) {
      const token = advance();
      model.type = token.text;
      model.typeSpan = token.span;
    } else
      reportError(
        "diagram type expected after `diagram`",
        lookAhead().span,
        'e.g. `diagram logical "Title"`',
      );
    if (matchToken("str")) model.title = advance().text;
  } else {
    reportError(
      "missing `diagram <type>` header on the first line",
      lookAhead().span,
      'add `diagram logical "Title"` or scaffold a file with `cairn new --logical-architecture`',
    );
  }

  function parseStyleEntries(target: DiagramStyle | null, inline: StyleProps | null, flow?: Flow) {
    skipNewlines();
    while (!matchToken("rbrace") && !matchToken("eof")) {
      if (!matchToken("id")) {
        reportError("style property expected", lookAhead().span);
        syncToNextLine();
        skipNewlines();
        continue;
      }
      const keyToken = advance();
      let styleTargetKind: string | undefined;
      if (matchToken("id")) {
        const token = advance();
        if (
          token.text === "__proto__" ||
          token.text === "constructor" ||
          token.text === "prototype"
        ) {
          reportError(`\`${token.text}\` is a reserved name and can't be styled`, token.span);
          syncToNextLine();
          skipNewlines();
          continue;
        }
        styleTargetKind = token.text;
      }
      if (!matchToken("colon")) {
        reportError("`:` expected after the style property", lookAhead().span);
        syncToNextLine();
        skipNewlines();
        continue;
      }
      advance();
      const values: Token[] = [];
      while (!matchToken("nl") && !matchToken("rbrace") && !matchToken("eof")) {
        if (values.length && matchToken("id") && lookAhead(1).kind === "colon") break;
        values.push(advance());
      }
      applyStyleEntry({
        key: keyToken,
        styleTargetKind,
        values,
        target,
        inline,
        flow,
        diagnostics,
      });
      skipNewlines();
    }
    if (matchToken("rbrace")) advance();
    else reportError("`}` expected to close the style block", lookAhead().span);
  }

  function parseElementBody(parent: Element) {
    skipNewlines();
    while (!matchToken("rbrace") && !matchToken("eof")) {
      parseStatement(parent);
      skipNewlines();
    }
    if (matchToken("rbrace")) advance();
    else reportError("`}` expected to close `" + parent.id + "`", lookAhead().span);
  }

  /** `style { … }` at any nesting level. Backtracks if `style` isn't
   *  actually followed by a block, so `style` stays usable as an id elsewhere. */
  function tryStyleBlock(parent: Element | null): boolean {
    if (!matchToken("id", "style")) return false;
    const savedPosition = position;
    advance();
    if (!matchToken("lbrace")) {
      position = savedPosition;
      return false;
    }
    advance();
    if (parent) {
      parent.style = parent.style ?? {};
      parseStyleEntries(null, parent.style);
    } else parseStyleEntries(model.style, null);
    return true;
  }

  /** The cursor and the recursive productions handed to the top-level parsing
   *  functions extracted above. */
  const parser: Parser = {
    model,
    lookAhead,
    matchToken,
    advance,
    skipNewlines,
    reportError,
    reportCoded,
    syncToNextLine,
    save: () => position,
    restore: (mark: number) => {
      position = mark;
    },
    flowSequence,
    endpointSplits,
    parseStyleEntries,
    parseElementBody,
  };

  function parseStatement(parent: Element | null) {
    if (matchToken("nl")) {
      advance();
      return;
    }
    if (tryStyleBlock(parent)) return;
    if (tryOrderEntry(parser, parent) || trySideEntry(parser, parent)) return;
    if (tryOffsetEntry(parser, parent) || trySizeEntry(parser, parent)) return;
    if (tryLogoEntry(parser, parent)) return;
    if (!parent && tryLegendBlock(parser)) return;
    if (!parent && tryBusinessObject(parser)) return;
    parseFlowOrElement(parser, parent);
  }

  skipNewlines();
  while (!matchToken("eof")) {
    parseStatement(null);
    skipNewlines();
  }

  for (const [id, element] of indexElementsById(model.elements)) {
    if (!model.index.has(id)) model.index.set(id, element);
  }
  // Needs the finished index: an endpoint may be written before the element it
  // names, and `ID.side` is only a side when `ID.side` is not itself an element.
  resolveEndpointSuffixes(endpointSplits, model, diagnostics);

  // `label-wrap` is applied once, here, on the finished model: `style` may be
  // declared after the elements it governs, so nothing earlier knows the width.
  // Every drawing path — `scene-layout`, `slide-fold`, `svg-render` — sizes and
  // draws from `element.label`, so wrapping it here reaches all of them without
  // a width having to be threaded through any of them. The flow matrix reads
  // the same field and flattens newlines back to spaces for its table.
  //
  // An element without a label is left alone. Its id stands in downstream, and
  // writing one here would silence W0502, which is exactly the warning that
  // says this element has no label.
  if (model.style.labelWrap) {
    for (const [, element] of indexElementsById(model.elements)) {
      if (element.label) element.label = wrapText(element.label, model.style.labelWrap);
    }
  }

  return { model, diags: diagnostics };
}

const LINE_STYLES = new Set(["solid", "dashed", "dotted"]);
const LABEL_POSITIONS = new Set(["on-line", "above", "below"]);
const DISPOSITIONS = new Set(["wide", "tall", "slide", "page"]);

/** The shape every uniform-looking `key: value` style property shares:
 *  read one token of the given kind, check it against an allowed set (if
 *  any), assign it or report the expected form. Properties that don't fit —
 *  multi-token values, side effects, or a nested `kind` target — stay as
 *  explicit `switch` cases below. */
interface UniformStyleEntry {
  kind: "id" | "color";
  allowed?: ReadonlySet<string>;
  assign: (target: DiagramStyle, value: Token) => void;
  expected: string;
}

/** A whole-number style property: where the value lands, and how low it may go. */
interface NumericStyleEntry {
  /** Lowest value that still means something. */
  min: number;
  assign: (target: DiagramStyle, amount: number) => void;
  /** Stands in the `expected:` help, so the writer sees a usable value. */
  example: number;
}

/**
 * The four density controls. A table rather than `switch` cases in
 * `applyStyleEntry`: they differ only in where the value lands and how low it
 * may go, and four near-identical numeric branches inline cost that function
 * more cognitive complexity than the lint budget allows. Same shape as
 * `UNIFORM_STYLE_ENTRIES` above, which exists for the same reason.
 *
 * A wrap of 0 would put every word on its own line forever, so that one starts
 * at 1; a padding of 0 is a legitimate ask for none at all.
 */
const NUMERIC_STYLE_ENTRIES: Record<string, NumericStyleEntry> = {
  "label-wrap": {
    min: 1,
    example: 14,
    assign: (target, amount) => {
      target.labelWrap = amount;
    },
  },
  "flow-label-wrap": {
    min: 1,
    example: 10,
    assign: (target, amount) => {
      target.flowLabelWrap = amount;
    },
  },
  "container-padding": {
    min: 0,
    example: 4,
    assign: (target, amount) => {
      target.containerPadding = amount;
    },
  },
  "label-padding": {
    min: 0,
    example: 4,
    assign: (target, amount) => {
      target.labelPadding = amount;
    },
  },
};

const UNIFORM_STYLE_ENTRIES: Record<string, UniformStyleEntry> = {
  "crossing-hops": {
    kind: "id",
    allowed: new Set(["on", "off"]),
    assign: (target, value) => {
      target.crossingHops = value.text === "on";
    },
    expected: "`on` or `off`",
  },
  compact: {
    kind: "id",
    allowed: new Set(["on", "off"]),
    assign: (target, value) => {
      target.compact = value.text === "on";
    },
    expected: "`on` or `off`",
  },
  arrows: {
    kind: "id",
    allowed: new Set(["normal", "large"]),
    assign: (target, value) => {
      target.arrows = value.text as DiagramStyle["arrows"];
    },
    expected: "`normal` or `large`",
  },
  "flow-color": {
    kind: "id",
    allowed: new Set(["none", "by-source"]),
    assign: (target, value) => {
      target.flowColor = value.text as DiagramStyle["flowColor"];
    },
    expected: "`none` or `by-source`",
  },
  disposition: {
    kind: "id",
    allowed: DISPOSITIONS,
    assign: (target, value) => {
      target.disposition = value.text as DiagramStyle["disposition"];
    },
    expected:
      "`wide` (elongated horizontal), `tall` (elongated vertical), `slide` (balanced 16:9), `page` (balanced A4 portrait)",
  },
  legend: {
    kind: "id",
    allowed: new Set(["auto", "off"]),
    assign: (target, value) => {
      target.legend = value.text as DiagramStyle["legend"];
    },
    expected: "`auto` or `off`",
  },
  "flow-text": {
    kind: "id",
    allowed: new Set(["full", "numbered"]),
    assign: (target, value) => {
      target.flowText = value.text as DiagramStyle["flowText"];
    },
    expected:
      "`full` (labels on arrows) or `numbered` (number badges + FLUX table below the diagram)",
  },
  "flow-label": {
    kind: "id",
    allowed: LABEL_POSITIONS,
    assign: (target, value) => {
      target.flowLabel = value.text as DiagramStyle["flowLabel"];
    },
    expected: "`on-line`, `above` or `below`",
  },
  "queue-label": {
    kind: "id",
    allowed: new Set(["wrap", "shrink"]),
    assign: (target, value) => {
      target.queueLabel = value.text as DiagramStyle["queueLabel"];
    },
    expected: "`wrap` (a long name takes more lines) or `shrink` (smaller letters)",
  },
  theme: {
    kind: "id",
    allowed: new Set(themeNames),
    assign: (target, value) => {
      target.theme = value.text;
    },
    expected: "`" + themeNames.join("` | `") + "`",
  },
  accent: {
    kind: "color",
    assign: (target, value) => {
      target.accent = value.text;
    },
    expected: "`#hex` color (retints flows on top of the theme)",
  },
  lang: {
    kind: "id",
    allowed: new Set(["en", "fr"]),
    assign: (target, value) => {
      target.lang = value.text as DiagramStyle["lang"];
    },
    expected: "`en` or `fr` (localizes rendered labels; keywords stay English)",
  },
  background: {
    kind: "color",
    assign: (target, value) => {
      target.background = value.text;
    },
    expected: "`#hex` color (canvas background)",
  },
};

/**
 * Applies one of the density controls, and says whether `keyText` was one at
 * all. A function of its own rather than a branch inside `applyStyleEntry`:
 * that function is already at the lint's cognitive-complexity ceiling, and a
 * numeric property's validation does not fit the `UNIFORM_STYLE_ENTRIES` shape
 * (a `Set` of allowed strings cannot say "a whole number ≥ 1").
 */
function applyNumericStyleEntry(entry: {
  keyText: string;
  target: DiagramStyle;
  /** First value token after the colon, if the author wrote one. */
  value: Token | undefined;
  /** The property name's own token, so a missing value still has a span to blame. */
  key: Token;
  reportBadValue: (value: Token, expected: string) => void;
}): boolean {
  const { keyText, target, value, key, reportBadValue } = entry;
  // Guarded like the `UNIFORM_STYLE_ENTRIES` lookup, and for the same reason:
  // `keyText` is user source, so a bare index would resolve `constructor` and
  // friends off `Object.prototype`.
  const numeric = Object.hasOwn(NUMERIC_STYLE_ENTRIES, keyText)
    ? NUMERIC_STYLE_ENTRIES[keyText]
    : undefined;
  if (!numeric) return false;
  const amount = value?.kind === "num" ? parseFloat(value.text) : Number.NaN;
  if (Number.isInteger(amount) && amount >= numeric.min) numeric.assign(target, amount);
  else
    reportBadValue(
      value ?? key,
      `a whole number ≥ ${numeric.min}, e.g. \`${keyText}: ${numeric.example}\``,
    );
  return true;
}

/**
 * The two nudges a flow carries in its inline block: `label-offset:` moves the
 * label it names, `segment-offset:` slides one run of its route.
 *
 * Positioning, not cosmetics — the same argument that keeps `order:` and
 * `offset:` out of an element's `style` block. A flow has no body of its own to
 * put them in, so they ride the inline block and are routed to the flow itself
 * rather than to its `StyleProps`.
 */
function applyFlowNudge(
  key: Token,
  values: Token[],
  flow: Flow | null,
  diagnostics: Diagnostic[],
): void {
  const keyText = key.text;
  const segment = keyText === "segment-offset";
  // The whole sequence, not just the non-commas: `1 2` and `,1,2,` would both
  // filter down to two numbers and pass. The kind cannot be pinned to `num` —
  // a negative lexes as an `id` (`-6`) — so only a quoted number is ruled out
  // here, and the text itself is checked below.
  const numbers =
    values.length === 3 &&
    values[1].kind === "comma" &&
    values[0].kind !== "str" &&
    values[2].kind !== "str"
      ? [values[0], values[2]]
      : [];
  const parsed = numbers.map((token) => (/^-?\d+$/.test(token.text) ? Number(token.text) : NaN));
  // A run is counted from 1 along the route, so 0 and below name nothing.
  const wellFormed =
    numbers.length === 2 &&
    parsed.every((value) => Number.isInteger(value)) &&
    (!segment || parsed[0] >= 1);
  if (!flow || !wellFormed) {
    diagnostics.push({
      code: "E0109",
      severity: "error",
      message: segment
        ? "`segment-offset` expects a run number of 1 or more and a whole delta — `segment-offset: <segment>, <delta>`"
        : "`label-offset` expects two whole numbers — `label-offset: <dx>, <dy>`",
      span: key.span,
      help: flow
        ? `e.g. \`A -> B "Sends" { ${keyText}: ${segment ? "2, -18" : "12, -6"} }\``
        : `\`${keyText}\` belongs to a flow's inline block`,
    });
    return;
  }
  // The span covers the numbers, not the key: it is what an editor splices a
  // new pair over when the same label or run is nudged twice.
  const [first, last] = [numbers[0].span, numbers[1].span];
  const span = { line: first.line, col: first.col, len: last.col + last.len - first.col };
  // Repeatable, unlike every other inline property: one flow can need two of its
  // runs moved, and a second key is less grammar than a list syntax.
  if (segment) (flow.segmentOffsets ??= []).push({ segment: parsed[0], delta: parsed[1], span });
  else flow.labelOffset = { dx: parsed[0], dy: parsed[1], span };
}

/**
 * A flow's own `{ flow-label-wrap: <n> }`. Spelt the same as the diagram-level
 * property, and routed to the flow rather than to its `StyleProps` for
 * `label-offset`'s reason: it reshapes the label, it does not colour it. Only
 * reachable on a flow — in a diagram `style` block there is no flow and the key
 * falls through to `NUMERIC_STYLE_ENTRIES` instead. Its own function so
 * `applyStyleEntry` stays inside the lint budget, as `applyNumericStyleEntry`
 * above already is.
 */
function applyFlowWrapEntry(
  flow: Flow,
  value: Token | undefined,
  key: Token,
  reportBadValue: (value: Token, expected: string) => void,
) {
  const amount = value?.kind === "num" ? parseFloat(value.text) : Number.NaN;
  if (Number.isInteger(amount) && amount >= 1) flow.labelWrap = amount;
  else reportBadValue(value ?? key, "a whole number ≥ 1, e.g. `flow-label-wrap: 12`");
}

function applyStyleEntry(entry: {
  key: Token;
  styleTargetKind: string | undefined;
  values: Token[];
  target: DiagramStyle | null;
  inline: StyleProps | null;
  flow?: Flow | null;
  diagnostics: Diagnostic[];
}) {
  const { key, styleTargetKind, values, target, inline, flow, diagnostics } = entry;
  const extractStroke = (tokens: Token[], _span: Span): NonNullable<StyleProps["stroke"]> => {
    const strokeProps: NonNullable<StyleProps["stroke"]> = {};
    for (const token of tokens) {
      if (token.kind === "color") {
        if (strokeProps.color) reportDuplicate(token);
        strokeProps.color = token.text;
      } else if (token.kind === "num") {
        if (strokeProps.width) reportDuplicate(token);
        strokeProps.width = parseFloat(token.text);
      } else if (token.kind === "id" && LINE_STYLES.has(token.text)) {
        if (strokeProps.style) reportDuplicate(token);
        strokeProps.style = token.text as NonNullable<StyleProps["stroke"]>["style"];
      } else
        reportBadValue(token, "`#hex` color, `solid|dashed|dotted` line style, or numeric width");
    }
    return strokeProps;
  };
  const reportDuplicate = (value: Token) =>
    diagnostics.push({
      code: "E0102",
      severity: "error",
      message: `conflicting values in \`${key.text}\` : \`${value.text}\``,
      span: value.span,
      help: "only one value of each type per property",
    });
  const reportBadValue = (value: Token, expected: string) =>
    diagnostics.push({
      code: "E0103",
      severity: "error",
      message: `invalid value \`${value.text}\` for \`${key.text}\``,
      span: value.span,
      help: `expected: ${expected}`,
    });
  const firstValue = () => values[0];

  const keyText = key.text;
  if (keyText === "label-offset" || keyText === "segment-offset") {
    applyFlowNudge(key, values, flow ?? null, diagnostics);
    return;
  }
  if (keyText === "flow-label-wrap" && flow) {
    applyFlowWrapEntry(flow, firstValue(), key, reportBadValue);
    return;
  }
  if (inline) {
    if (keyText === "fill" && firstValue()?.kind === "color") inline.fill = firstValue().text;
    else if (keyText === "stroke") inline.stroke = extractStroke(values, key.span);
    else if (keyText === "text" && firstValue()?.kind === "color") inline.text = firstValue().text;
    else if (
      keyText === "label" &&
      firstValue()?.kind === "id" &&
      LABEL_POSITIONS.has(firstValue().text)
    )
      inline.label = firstValue().text as StyleProps["label"];
    else
      diagnostics.push({
        code: "E0104",
        severity: "error",
        message: `unknown style property here: \`${keyText}\``,
        span: key.span,
        help: "inline properties: fill, stroke, text, label, label-offset, segment-offset, flow-label-wrap",
      });
    return;
  }
  if (!target) return;
  // `keyText` is user source, so a bare index would resolve `constructor`,
  // `toString` and friends off `Object.prototype`: the entry reads as truthy,
  // every field is `undefined`, and the writer gets `expected: undefined`
  // instead of the `unknown style property` diagnostic below.
  const uniform = Object.hasOwn(UNIFORM_STYLE_ENTRIES, keyText)
    ? UNIFORM_STYLE_ENTRIES[keyText]
    : undefined;
  if (uniform) {
    const value = firstValue();
    if (value?.kind === uniform.kind && (!uniform.allowed || uniform.allowed.has(value.text)))
      uniform.assign(target, value);
    else reportBadValue(value ?? key, uniform.expected);
    return;
  }
  if (
    applyNumericStyleEntry({
      keyText,
      target,
      value: firstValue(),
      key,
      reportBadValue,
    })
  )
    return;
  switch (keyText) {
    case "flow-stroke": {
      const stroke = extractStroke(values, key.span);
      target.flowStroke = { ...target.flowStroke, ...stroke };
      if (stroke.color) target.flowStrokeColorSet = true;
      break;
    }
    case "fill": {
      if (styleTargetKind && firstValue()?.kind === "color") {
        target.kind[styleTargetKind] = {
          ...target.kind[styleTargetKind],
          fill: firstValue().text,
        };
      } else reportBadValue(firstValue() ?? key, "`fill <kind>: #hex`");
      break;
    }
    case "stroke": {
      if (styleTargetKind)
        target.kind[styleTargetKind] = {
          ...target.kind[styleTargetKind],
          stroke: extractStroke(values, key.span),
        };
      else reportBadValue(firstValue() ?? key, "`stroke <kind>: #hex solid|dashed|dotted <width>`");
      break;
    }
    case "text": {
      if (styleTargetKind && firstValue()?.kind === "color") {
        target.kind[styleTargetKind] = {
          ...target.kind[styleTargetKind],
          text: firstValue().text,
        };
      } else reportBadValue(firstValue() ?? key, "`text <kind>: #hex`");
      break;
    }
    case "font": {
      for (const token of values) {
        if (token.kind === "str") target.font.family = token.text;
        else if (token.kind === "num") target.font.size = parseFloat(token.text);
        else reportBadValue(token, '`font: "Family" <size>`');
      }
      break;
    }
    case "font-size": {
      const value = firstValue();
      if (value?.kind === "num") target.font.size = parseFloat(value.text);
      else reportBadValue(value ?? key, "a number, e.g. `font-size: 14`");
      break;
    }
    default:
      diagnostics.push({
        code: "E0104",
        severity: "error",
        message: `unknown style property: \`${keyText}\``,
        span: key.span,
        help: "properties: theme, accent, lang, background, disposition, legend, flow-text, crossing-hops, compact, arrows, flow-color, flow-label, queue-label, flow-stroke, fill <kind>, stroke <kind>, text <kind>, font, font-size, label-wrap, flow-label-wrap, container-padding, label-padding",
      });
  }
}
