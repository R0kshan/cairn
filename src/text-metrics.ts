/**
 * Platform-independent text measurement. Estimates label widths/heights purely
 * arithmetically (`length × fontSize × CHAR_WIDTH`) instead of querying system
 * fonts — this is what keeps rendered output byte-identical across OSes. Also
 * provides `wrapText`, node sizing, and flow-label box math. Do not introduce
 * real font metrics here; determinism depends on it (see AGENTS.md#non-negotiable-invariants).
 */

const DEFAULT_FONT_SIZE_NODE = 12.5;
const FONT_SIZE_BASE = 12.5;

/** Character width ratio for font size calculation (deterministic across platforms). */
export const CHAR_WIDTH = 0.56;

/**
 * Horizontal room a corner glyph needs inside a node: the glyph box, its inset
 * from the node edge, and the gap before the label. Kinds the renderer draws
 * with a glyph (`View.glyphKinds`) reserve it in their measured width, so a
 * long label is centred in what is left instead of running under the glyph.
 */
export const GLYPH_GUTTER = 26;

/**
 * The same room, reserved on the *right* for a `logo:` mark. Wider than
 * `GLYPH_GUTTER` because a logo is a recognisable brand shape rather than a
 * line drawing — it has to be big enough to read at a glance. Logos sit
 * opposite the kind glyph so the two can never fight for the same corner, and
 * so a container — whose name is anchored top-left — keeps its title clear.
 */
export const LOGO_GUTTER = 30;

/** Computes scaled font sizes for different element types (nodes, edges, containers, etc.). */
export const fontSizes = (base: number) => {
  const scale = base / FONT_SIZE_BASE;
  return {
    edge: base - 1,
    node: base,
    cont: base + 0.5,
    scale,
    tech: 9 * scale,
    chip: 9.5 * scale,
    tag: 9.5 * scale,
    band: 10 * scale,
    bandTitle: 11 * scale,
    chipH: 19 * scale,
  };
};

/** Measures text dimensions (width and height) for the given font size. */
export const measure = (text: string, fontSize: number) => {
  const lines = text.split("\n");
  return {
    lines,
    width: Math.ceil(Math.max(...lines.map((line) => line.length)) * fontSize * CHAR_WIDTH) + 6,
    height: lines.length * (fontSize + 3) + 4,
  };
};

/**
 * About how wide one line is as drawn. `measure` counts every letter alike and
 * rounds up, so a box always fits its words; a line meant to pass *through* the
 * words needs where they really end. Widths by kind of letter, in a sans-serif.
 */
export const drawnWidth = (line: string, fontSize: number) => {
  let ems = 0;
  for (const letter of line)
    if (/[iljtfrI.,:;'!|()[\]/ -]/.test(letter)) ems += 0.29;
    else if (/[mwMW]/.test(letter)) ems += 0.8;
    else if (/\p{Lu}/u.test(letter)) ems += 0.7;
    else ems += 0.55;
  return ems * fontSize;
};

/** Wraps text to fit within the specified maximum character width per line. */
export function wrapText(text: string, maxChars: number): string {
  const words = text.replace(/\n/g, " ").split(/\s+/).filter(Boolean);
  const lines: string[] = [];
  let currentLine = "";
  for (const word of words) {
    if (currentLine && (currentLine + " " + word).length > maxChars) {
      lines.push(currentLine);
      currentLine = word;
    } else currentLine = currentLine ? currentLine + " " + word : word;
  }
  if (currentLine) lines.push(currentLine);
  return lines.join("\n");
}

/**
 * The lines and letter size that keep a queue's name inside `room`, on a
 * cylinder whose width is already settled. `wrap` breaks a line that is too wide
 * after a space, `_`, `.`, `/` or `-`; `shrink` keeps the lines and draws them
 * smaller. A name with nowhere to break, or broken into more lines than the
 * cylinder is tall, is drawn smaller whichever was asked.
 */
export function fitQueueName(
  lines: string[],
  room: { width: number; height: number },
  fontSize: number,
  mode: "wrap" | "shrink",
): { lines: string[]; fontSize: number } {
  const fits = (line: string) => drawnWidth(line, fontSize) <= room.width;
  const broken = lines.flatMap((line) => {
    if (fits(line)) return [line];
    const rows: string[] = [];
    let row = "";
    let width = 0;
    for (const part of line.split(/(?<=[\s_./-])/)) {
      if (row && width + drawnWidth(part.trimEnd(), fontSize) > room.width) {
        rows.push(row.trim());
        row = "";
        width = 0;
      }
      row += part;
      width += drawnWidth(part, fontSize);
    }
    return [...rows, row.trim()];
  });
  const tooTall = broken.length > lines.length && broken.length * (fontSize + 2) > room.height;
  const drawn = mode === "wrap" && !tooTall ? broken : lines;
  if (drawn.every(fits)) return { lines: drawn, fontSize };
  const widest = Math.max(...drawn.map((line) => drawnWidth(line, fontSize)));
  return { lines: drawn, fontSize: Math.floor((fontSize * room.width * 10) / widest) / 10 };
}

const CHIP_HEIGHT = 19;

/** Calculates the width of a chip badge based on name length and scale. */
export const chipW = (name: string, scale = 1) =>
  Math.ceil(name.length * 9.5 * scale * CHAR_WIDTH) + Math.round(16 * scale);

/** Formats technology details (protocol and format) as display text. */
export const techText = (tech?: { protocol?: string; format?: string }) =>
  tech?.protocol ? `(${tech.protocol}${tech.format ? ", " + tech.format : ""})` : "";

/**
 * How wide a flow label is under its text rows: its protocol line and its chip
 * row, both centred. 0 when it has neither.
 */
export const underTextWidth = (chipNames: string[], tech: string | undefined, scale = 1) => {
  const chips = chipNames.reduce((sum, name) => sum + chipW(name, scale) + 4, -4);
  const techW = tech ? Math.ceil(tech.length * 9 * scale * CHAR_WIDTH) + 6 : 0;
  return Math.max(chips > 0 ? chips + 4 : 0, techW);
};

/** Calculates the bounding box dimensions for a flow label including text, chips, and tech details. */
export const flowLabelBox = (opts: {
  text: string;
  chipNames: string[];
  fontSize: number;
  tech?: string;
  scale?: number;
}) => {
  const { text, chipNames, fontSize, tech, scale = 1 } = opts;
  const measured = text ? measure(text, fontSize) : { width: 0, height: 0 };
  return {
    width: Math.max(measured.width, underTextWidth(chipNames, tech, scale)),
    height:
      measured.height + (tech ? 12 * scale : 0) + (chipNames.length ? CHIP_HEIGHT * scale : 0),
  };
};

/**
 * Calculates node dimensions based on kind, label text, and font size.
 *
 * `gutter` is horizontal room the label must not use — `GLYPH_GUTTER` for a
 * kind the renderer draws with a corner glyph. It is added inside the minimum,
 * not after it, so a short label keeps the normal minimum width and only a
 * label long enough to reach the glyph widens the box. `actor` ignores it: an
 * actor is drawn as a figure, never with a glyph.
 *
 * `sidePad` is `style { label-padding: <n> }` — room either side of the label,
 * in place of the built-in 8 (4 on an actor, whose label sits under a figure
 * and never carries a glyph). Setting it drops the uniform 140 minimum to the
 * actor's 64 as well, because the minimum, not the padding, is what most boxes
 * are actually sitting on; `scene-layout.ts` makes the same trade on its own
 * sizing path and the two must agree.
 */
export const nodeSize = (
  kind: string,
  label: string,
  fontSize: number = DEFAULT_FONT_SIZE_NODE,
  room: { gutter?: number; sidePad?: number } = {},
) => {
  const { gutter = 0, sidePad } = room;
  const isActor = kind === "actor";
  const measured = measure(label, isActor ? fontSize - 1.5 : fontSize);
  return {
    width: isActor
      ? Math.max(64, measured.width + (sidePad ?? 4) * 2)
      : Math.max(sidePad === undefined ? 140 : 64, measured.width + (sidePad ?? 8) * 2 + gutter),
    height: isActor ? 56 + (label.split("\n").length - 1) * 11 : Math.max(46, measured.height + 18),
  };
};
