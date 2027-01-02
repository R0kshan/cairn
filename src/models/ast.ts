/**
 * Core AST and model types shared across the whole pipeline: source spans,
 * elements, flows, business objects, the assembled `Model`, and the
 * `DiagramStyle` with its `defaultDiagramStyle()` factory. Also holds the
 * `explanations` registry backing `cairn explain <code>`. Pure types and data —
 * no logic — so every stage can depend on it without cycles.
 */

export interface Span {
  line: number;
  col: number;
  len: number;
}

export interface StyleProps {
  fill?: string;
  stroke?: {
    color?: string;
    style?: "solid" | "dashed" | "dotted";
    width?: number;
  };
  text?: string;
  label?: "on-line" | "above" | "below";
  font?: { family?: string; size?: number };
}

export type Disposition = "wide" | "tall" | "slide" | "page";

export interface DiagramStyle {
  crossingHops: boolean;
  compact: boolean;
  disposition: Disposition;
  legend: "auto" | "off";
  flowText: "full" | "numbered";
  arrows: "normal" | "large";
  flowColor: "none" | "by-source";
  flowLabel: "on-line" | "above" | "below";
  /** How a name too long for its queue is fitted: on more lines, or in smaller letters. */
  queueLabel: "wrap" | "shrink";
  flowStroke: {
    color: string;
    style: "solid" | "dashed" | "dotted";
    width: number;
  };
  flowStrokeColorSet: boolean;
  theme: string;
  accent?: string;
  background?: string;
  lang: "en" | "fr";
  kind: Record<string, StyleProps>;
  font: { family: string; size: number };
  /**
   * Characters per line for element and container labels. Unset — the default —
   * means a label is never broken for the author: it keeps the lines it was
   * written with, and a long one widens its box instead of stacking.
   */
  labelWrap?: number;
  /**
   * Characters per line for flow labels. Its own knob rather than `labelWrap`'s
   * business: a flow label is a sentence riding a connector and wants a much
   * narrower line than an element name in a box, so one number cannot serve
   * both. Unset means a flow label keeps the lines it was written with —
   * `compact: on` and the slide/page fit used to impose their own widths here.
   */
  flowLabelWrap?: number;
  /**
   * Pixels of room inside a container on its left, right and bottom. Unset
   * keeps the built-in spacing. The top is not covered: it holds the
   * container's own title, so its height follows the label rather than a knob.
   */
  containerPadding?: number;
  /**
   * Pixels either side of a node's label. Setting it also drops the uniform
   * minimum node width, since a box that cannot shrink below the minimum would
   * not narrow at all — see DSL_SPEC.md.
   */
  labelPadding?: number;
}

export interface Element {
  kind: string;
  kindSpan: Span;
  id: string;
  idSpan: Span;
  label?: string;
  parent?: Element;
  children: Element[];
  style?: StyleProps;
  /**
   * Author-declared placement preference inside the element's layout partition
   * (`order: 2`). Opt-in: an element without one stays wherever the layout
   * engine puts it, so a diagram that declares no order renders unchanged.
   */
  order?: { value: number; span: Span };
  /**
   * Author-declared side of the drawing this element sits on (`side: top`), as
   * the diagram is read. Only on the kinds a view lists in `sideKinds` — the
   * groups that face the system from outside it. Opt-in: an element without one
   * sits on the side cairn chooses for it.
   */
  side?: { value: AttachSide; span: Span };
  /**
   * Author-declared nudge from where the layout engine placed this element,
   * in canvas pixels (`offset: 40, -20`). A delta, never an absolute seat: elk
   * still lays the diagram out, so an offset element keeps moving with its
   * neighbours instead of stranding itself when the drawing around it changes.
   * A container's offset carries its whole subtree, and a child's own offset
   * adds to it. Opt-in: an element without one renders unchanged.
   */
  offset?: { dx: number; dy: number; span: Span };
  /**
   * Author-declared extra room in this container, in canvas pixels
   * (`size: 120, 40`). Same delta contract as `offset:` and for the same
   * reason: elk sizes a container from the content it holds, so a hint that
   * named an absolute box would go stale the moment a child is added. Containers
   * only (**E0226**) — a leaf is sized by its own label. Growing moves the far
   * border out; shrinking closes the empty bands between the children, which is
   * the only slack a container that hugs its content has, and stops when they
   * are gone (**W0575**). Bigger than its own parent is not clamped: the parent
   * grows to keep holding it. Opt-in: an element without one renders unchanged.
   */
  size?: { dw: number; dh: number; span: Span };
  /**
   * Tech-stack logo drawn in the element's corner (`logo: react`, or
   * `logo: "./logos/acme.svg"` for a file). `source` records which of the two
   * the author wrote, because a bare name resolves against the built-in set
   * while a quoted one is a path the CLI reads and inlines — the core never
   * touches the filesystem. Opt-in: an element without one renders unchanged.
   */
  logo?: { value: string; source: "builtin" | "file"; span: Span };
}

/**
 * Which side of an element a flow attaches to, named as the diagram is *read*
 * (`APP.right -> DB.left`). Absolute, not relative to the flow's direction.
 */
export type AttachSide = "left" | "right" | "top" | "bottom";

/** All possible attachment sides for flow endpoints. */
export const ATTACH_SIDES: AttachSide[] = ["left", "right", "top", "bottom"];

/**
 * What an element does with the *hub* — a `queue` — at the other end of a flow
 * (`CAPTURE.producer -> EVENTS`). A role says which cap of that queue the flow
 * touches without the author naming a geometric side, which is what lets a
 * consumer be drawn as an arrow *into* the queue (the dependency reading) and
 * still attach where a consumer belongs.
 */
export type AttachRole = "producer" | "consumer";

/** All possible endpoint roles. Nouns, like every other keyword in the DSL. */
export const ATTACH_ROLES: AttachRole[] = ["producer", "consumer"];

export interface Flow {
  id: string;
  from: string;
  fromSpan: Span;
  /** Author-declared attachment side on the source element, if any. */
  fromSide?: { value: AttachSide; span: Span };
  /**
   * Author-declared role of the source element towards the hub at the *other*
   * end of this flow, if any (`CAPTURE.producer -> EVENTS`). Names a
   * relationship, not a side: `scene-layout` resolves it into the queue's
   * producer or consumer cap.
   */
  fromRole?: { value: AttachRole; span: Span };
  to: string;
  toSpan: Span;
  /** Author-declared attachment side on the target element, if any. */
  toSide?: { value: AttachSide; span: Span };
  /** Author-declared role of the target element towards the hub at the source end. */
  toRole?: { value: AttachRole; span: Span };
  /**
   * Line style carried by the arrow glyph: `->` leaves it unset (solid, the
   * default), `-->` is dashed, `..>` dotted. An inline `{ stroke: … }` is more
   * specific and wins; the glyph in turn beats the diagram's `flow-stroke`.
   */
  lineStyle?: "dashed" | "dotted";
  label?: string;
  tech?: { protocol?: string; format?: string; span: Span };
  objects?: { id: string; span: Span }[];
  span: Span;
  style?: StyleProps;
  /**
   * Author-declared nudge for this flow's label, from the seat `label-anchor`
   * gave it (`{ label-offset: 12, -6 }`). Same delta contract as an element's
   * `offset:` — the label is anchored to its own run first, then moved. A label
   * carrying one is exempt from the renderer's overlap settling (§17: an author
   * hint is honored, not negotiated), which is what W0572 reports on.
   */
  labelOffset?: { dx: number; dy: number; span: Span };
  /**
   * Author-declared slides of individual runs of this flow's route
   * (`{ segment-offset: 2, -18 }`), one entry per nudged segment and repeatable
   * in the same block.
   *
   * `segment` is 1-based along the route. `delta` moves that run along its
   * *normal* only — a vertical run left or right, a horizontal run up or down —
   * which is the one direction that keeps the route orthogonal without moving
   * anything else: the two perpendicular runs on either side of it simply change
   * length. Applied after the last routing pass, so the router still owns the
   * shape of the route and the author owns where its runs sit.
   *
   * Positional, and knowingly so: a route that gains a turn renumbers what comes
   * after it, and `W0574` reports an entry the route no longer has.
   */
  segmentOffsets?: { segment: number; delta: number; span: Span }[];
  /**
   * This flow's own `{ flow-label-wrap: <n> }`, overriding the diagram's. Same
   * precedence as every other property spelt at both levels — the inline one
   * wins — and the same promise: unset at both, the label is never broken.
   * One label that is longer than the rest is the usual reason to reach for
   * it, and wrapping the whole diagram to suit it costs every other label.
   */
  labelWrap?: number;
}

export interface BusinessObject {
  id: string;
  idSpan: Span;
  name: string;
  description?: string;
}

export interface Model {
  type?: string;
  typeSpan?: Span;
  title?: string;
  elements: Element[];
  flows: Flow[];
  businessObjects: BusinessObject[];
  legendNotes: string[];
  style: DiagramStyle;
  index: Map<string, Element>;
}

/** Creates a default diagram style with standard settings. */
export const defaultDiagramStyle = (): DiagramStyle => ({
  crossingHops: true,
  compact: false,
  disposition: "wide",
  legend: "auto",
  flowText: "full",
  arrows: "normal",
  flowColor: "none",
  flowLabel: "on-line",
  queueLabel: "wrap",
  flowStroke: { color: "#444444", style: "solid", width: 1.3 },
  flowStrokeColorSet: false,
  theme: "light",
  lang: "en",
  kind: {},
  font: { family: "Helvetica", size: 12.5 },
});

/** Registry of diagnostic code explanations for the `cairn explain` command. */
export const explanations: Record<string, string> = {
  E0101: "Syntax error: the file does not follow the DSL grammar.",
  E0105:
    '`logo:` takes either a built-in name (`logo: react`) or a quoted path to a file in the workspace (`logo: "./logos/acme.svg"`). A URL is refused on purpose: a diagram that fetches its logos stops being self-contained, leaks the reader\'s IP to whoever hosts them, and rots silently when the address dies — so cairn inlines a file instead of linking one.',
  E0106:
    "`order:` takes a whole number ≥ 0. On a top-level element it sets the reading order the disposition defines — left to right for `wide`/`slide`, top to bottom for `tall`/`page` — by banding the element inside its own layout partition, so it never crosses into another partition. Inside a container the axis flips: a child's layer belongs to the flows and elk honors no constraint that would change it, so there `order:` sorts the siblings that share a layer. Values need not be contiguous.",
  E0111:
    "`side:` takes one side of the drawing as it is read: `left`, `top`, `right` or `bottom`. It says where an actor group or an external sits relative to the system — left of it, above it, and so on — and cairn lays the rest of the drawing out around that. Without it, cairn chooses: actor groups on the left or top, externals on the right or bottom, each facing the blocks it talks to.",
  E0228:
    "`side:` on an element that does not take one. Only the groups that face the system from outside — the kinds a view lists for it, actor groups and externals in the logical and application views — can be seated on a side of the drawing. Everything else is placed by the flows; move it with `order:` or `offset:` instead.",
  E0107:
    'Unknown built-in logo. The built-in set is deliberately small — it covers common stack technologies, not every brand. Anything outside it is still reachable as a workspace file: `logo: "./logos/name.svg"`.',
  E0108:
    "This element kind does not carry a logo. A logo marks what a piece of software is built with, so the kinds that accept one are the kinds that run code; actors are people and containers are groupings, so neither takes one.",
  W0580:
    "A `logo:` file could not be inlined — it is missing, too large, or not one of the supported types. Only a warning: the diagram is still valid and renders without the mark, because a decoration that failed to load is no reason to fail a build.",
  E0201:
    "Unknown element kind for the active view. Each view defines its own kinds (e.g. logical: actor-group, actor, system, layer, block, external).",
  E0202:
    "Duplicate identifier. IDs are flat and unique per file (decision D1): every element needs a distinct ID so flows can reference it unambiguously.",
  E0203:
    "The logical view forbids unlabelled arrows: every flow must name the data, command or event it carries. A logical diagram tells what circulates, not just who talks to whom.",
  E0210:
    'No functional block may sit "bare" at the diagram root: it always lives inside a layer, a system or an external system (principle: no floating blocks).',
  E0211:
    "Actors are grouped by role inside actor-groups (reading convention: actor groups sit at the diagram edges).",
  E0212: "A layer materializes an internal level of a system: it must be nested inside a system.",
  E0220: "Unknown reference: the flow points to an ID that does not exist in this file.",
  W0502:
    'Every element should carry a human-readable label — without one, its technical ID is displayed on the diagram. Write `actor ACT1 "Readable name"`.',
  W0501:
    "Completeness check: a logical diagram without actors does not show who triggers or consumes the functions. Add the actors, or ignore this warning if the diagram is intentionally partial.",
  W0510:
    "Completeness check: an element with no flow at all is either useless in this view, or waiting for its flows to be documented.",
  W0520:
    "Slide/page capacity check: after scale-to-fit on the physical target (1280\u00d7720 slide or A4 page), label text would render below ~7px, which is unreadable when projected or printed. No layout can fix a diagram that carries more content than the medium can show — split the view into sub-diagrams (e.g. one per system), or use `wide`/`tall` for full-screen and print use.",
  E0213:
    "Application modules always live inside an application container (application-view convention: applications decompose into modules).",
  E0214:
    "Servers always live inside a network zone or a site — a machine without a network location cannot be secured or reached.",
  E0215:
    "A deployed application (app-instance) must sit on a server or in a zone. It shows WHERE an application runs, without its internal detail (C4 deployment convention).",
  E0216:
    "Network zones belong to a site (or nest inside a larger zone): DMZ and LAN only mean something relative to a perimeter.",
  E0217:
    "A cluster groups the nodes that stand in for one another, so it needs a network location like any of them: put it in a `network-zone` or a `site`. Its members may be servers, deployed applications or databases \u2014 a Kubernetes cluster of worker nodes, or a database cluster of primary and standby.",
  W0540:
    'C4 container-diagram practice: inter-process relationships should be labelled with their technology/protocol ("the how, not just the what"). Human/actor interactions are exempt. Add `(API_REST, JSON)` after the label, or ignore if the diagram is intentionally functional-only.',
  E0223:
    "Unknown endpoint suffix. A flow endpoint may name the side it attaches to — `APP.right -> DB.left` — using the diagram as it is read: `left`, `right`, `top`, `bottom`. It may instead name its role towards a queue at the other end: `producer` or `consumer`. It may name one of each, in either order (`CAPTURE.producer.top`). A declared side is a hint, not a guarantee: one the layout cannot reach is dropped with a W0570 warning rather than forced.",
  E0227:
    "One endpoint names two attachment sides, or two roles, and only one of each can hold: `A.top.bottom` asks for two sides of the same element, `A.producer.consumer` for two caps of the same queue. The first one written stands. A side and a *role* are a different matter \u2014 they answer different questions, so `CAPTURE.producer.top -> EVENTS` is read as both: the flow leaves CAPTURE's top and meets the queue's producer cap.",
  E0224:
    "An endpoint role says what this element does with the *queue* at the other end of the flow (`CAPTURE.producer -> EVENTS`), so the other end has to be one. Point the flow at a queue, or drop the role — between two ordinary elements the arrow already says everything a role would.",
  E0225:
    "A flow's queue endpoint carries both a declared side and a role at the other end, and they are two answers to one question: `producer` already means the queue's left cap and `consumer` its right. Keep the role and drop the side, or keep the side and drop the role.",
  E0240:
    "The infrastructure view requires every flow to carry its protocol (and port if relevant): the flow matrix is the primary output of this view. Add `(HTTPS/443)` after the label.",
  E0221:
    'Unknown business-object reference: a flow carries `[AN_ID]` that no `business-object` declaration defines. Declare it once (`business-object ID "Name" "description"`) so the registry and the chips stay consistent.',
  E0222:
    "Business objects are a logical-view concept (what data circulates between functional blocks). They are not part of the application or infrastructure views — model the exchange with the flow label and technical tail instead. Remove the `business-object` declaration and its `[refs]`, or switch the diagram to `logical`.",
  W0530:
    "Completeness check: a declared business object is never carried by any flow — either connect it to the flows that transport it, or remove it from this view.",
  W0570:
    "A declared attachment side (`APP.right -> DB.left`) did not survive layout: the flow ended up on another side of the element. Pins are honored where the layout can reach them and dropped where it cannot, rather than forced into an unreadable route. Move the element instead (`order:`), pin the other endpoint, or drop the pin.",
  E0109:
    "`offset:` takes two whole numbers — `offset: <dx>, <dy>` — the pixels to move this element by, right and down, from where the layout engine placed it. Either may be negative. It is a nudge, not a seat: elk still decides where the element belongs, so the diagram keeps re-flowing around it. Pair it with `order:` when the element is in the wrong place entirely — an offset large enough to change reading order is a sign the band is wrong, not the pixels.",
  W0572:
    "An `offset:` (or `label-offset:`) moved something onto something else. The hint is still honored — an author's positioning request is not negotiated — but the drawing now has an overlap the layout would never have produced on its own, so it is reported rather than left to be discovered in a review. Reduce the offset, or move the element with `order:` instead.",
  W0573:
    "An `offset:` was cut short so the element stays inside the container that holds it. Nesting is what a diagram *means* — a block drawn outside its system reads as a broken drawing, not a nudged one — so containment wins over the nudge here, and this is the one place a positioning hint is negotiated rather than honored outright. Nudge the container instead if the whole group belongs elsewhere, or use a smaller offset.",
  E0110:
    "`size:` takes two whole numbers — `size: <dw>, <dh>` — the pixels of room to add to this container, rightward and downward, on top of what the layout gave it. Either may be negative. A delta rather than a box, for the same reason `offset:` is one: elk still sizes a container from what it holds, so a hint naming an absolute width would go stale the moment a child is added.",
  E0226:
    "`size:` is a container's knob, and a container is something *drawn* as one. A leaf box is sized by the label in it — the uniform node width, or the tighter fit `label-padding:` asks for — so a delta there would argue with the one thing that decides it. A container kind holding nothing is the same case: with no children there is no frame, the layout gives it a plain box sized by its own label, and there is no room around anything to give. Put the elements it contains inside it, use `label-padding:` in `style` to change how tightly every box hugs its text, or `offset:` to move this one.",
  W0575:
    "A `size:` ran out of room. A container is sized to hug what it holds, so its border has no slack of its own — shrinking closes the empty bands *between* its children instead, and stops once those are down to the minimum gap. Growing has no limit at all: a container enlarged past the one that holds it makes that one grow too. Everything else is honored as written, so a container grown onto a neighbour is drawn as asked and reported as W0572. To make this box smaller still, move or resize what is inside it.",
  W0571:
    "An endpoint reads `ID.side`, but `ID.side` is itself a declared element, and a declared id always wins — so the flow attaches to that element and no side is pinned. Rename the element if you meant the side.",
};
