/**
 * The `views` registry: one `View` per diagram type (logical, application,
 * infrastructure) defining its allowed element kinds, nesting rules,
 * flow requirements, legend labels (en/fr) and
 * layout partitions. This is the data that makes each view "typed" — the
 * validator and layout read from it, so adding a view starts here.
 */

import type { StyleProps } from "./models/ast.ts";
import type { MatrixSpec } from "./models/matrix.ts";

/**
 * A flow's line style — the arrow glyph that declared it (`->`, `-->`, `..>`) or
 * a `stroke:` override. Named here because the legend keys them
 * (`View.legendLineStyles`); the value union itself lives on `StyleProps` and
 * `Flow.lineStyle` in `models/ast.ts`.
 */
export type LineStyle = "solid" | "dashed" | "dotted";

/** The order the legend keys line styles in: plainest first. */
export const LINE_STYLES: LineStyle[] = ["solid", "dashed", "dotted"];

interface NestingRule {
  code: string;
  child: string;
  parents: string[];
  message: string;
  help: string;
}

export interface View {
  name: string;
  kinds: string[];
  containerKinds: string[];
  /**
   * Kinds the renderer draws with a corner glyph. They reserve `GLYPH_GUTTER`
   * of width for it, and the renderer centres their label in what is left.
   */
  glyphKinds?: string[];
  /**
   * Kinds that accept `logo:` — the ones that stand for running software. A view
   * without the field takes no logos at all, so the capability is opt-in per
   * view rather than something every kind silently inherits.
   */
  logoKinds?: string[];
  /**
   * Kinds whose top-level instances take `side:` — the groups that face the
   * system from outside, which a view seats on one side of the drawing. A view
   * without the field takes no `side:` at all.
   */
  sideKinds?: string[];
  /**
   * Kinds that enter the drawing from the ingress edge, ahead of every banded
   * element. Only consulted by a view that bands by declaration order
   * (`partitionByOrder`); a view that omits the field seats its actors there,
   * which is what every view did when the rule was hardcoded in `scene-layout`.
   */
  ingressKinds?: string[];
  /**
   * Kinds whose top-level instances are seated in one lane across the reading
   * axis — a column under `wide`/`slide`, a row under `tall`/`page`. Opt-in per
   * view: only kinds that are genuinely peers belong here. A kind whose
   * instances flow into one another is skipped automatically, since siblings on
   * a chain must occupy different layers.
   */
  laneKinds?: string[];
  /**
   * Kinds that stand for a hand-off between two sides of a drawing — a message
   * queue is the one that exists today. Flows *into* one attach on its upstream
   * side and flows *out of* one leave on its downstream side, so producers and
   * consumers read as two groups rather than one fan (`hubFlowSides` in
   * `scene-layout.ts`). Opt-in per view; a view that omits the field lets elk
   * choose every side, exactly as it did before the field existed.
   */
  hubKinds?: string[];
  /** Which columns the flow matrix emits for this view, and what annotates an endpoint. */
  matrix: MatrixSpec;
  legendNames: Record<string, string>;
  legendNamesFr: Record<string, string>;
  bandTitles: { flows: string; objects: string; legend: string };
  partitions: Record<string, number>;
  partitionByOrder?: boolean;
  actorLegend?: boolean;
  legendFlowLabel: string;
  legendFlowLabelFr: string;
  /**
   * What each arrow glyph means, in this view's vocabulary — `->` solid,
   * `-->` dashed, `..>` dotted (`DSL_SPEC.md`).
   *
   * cairn attaches no semantics to the glyphs itself: the parser records a line
   * style and the renderer draws it. What the readings below do is give the
   * three glyphs a stated meaning, so a diagram is not left with three line
   * styles and no key — cairn's own definitions, not a standard's, informed by
   * two notations that do separate relationships this way. ArchiMate draws its
   * *flow* relationship dashed and its *access* relationship dotted, against a
   * solid *triggering* line. C4 prescribes no line styles at all, but asks every
   * diagram for a key; drawing asynchronous relationships dashed is a convention
   * among its users rather than part of the model. The same three ideas are said
   * in each view's own words: solid is direct, dashed is asynchronous, dotted is
   * a dependency that carries nothing.
   *
   * A key is drawn only for the styles a drawing actually uses, and only when it
   * uses more than one — a legend is there to tell things apart
   * (`renderLegendBand`).
   */
  legendLineStyles: Record<LineStyle, string>;
  legendLineStylesFr: Record<LineStyle, string>;
  flowLabelRequired: {
    code: string;
    message: string;
    help: string;
  } | null;
  businessObjects?: boolean;
  flowTechRequired: {
    code: string;
    message: string;
    help: string;
  } | null;
  flowTechRecommended: {
    code: string;
    message: string;
    help: string;
  } | null;
  nesting: NestingRule[];
  minCounts: {
    code: string;
    kind: string;
    min: number;
    message: string;
  }[];
  isolatedWarn: {
    code: string;
    kinds: string[];
    message: string;
  } | null;
  defaults: Record<string, StyleProps>;
  defaultsDark: Record<string, StyleProps>;
}

const logicalView: View = {
  name: "logical",
  laneKinds: ["external"],
  kinds: ["actor-group", "actor", "system", "layer", "block", "external", "security"],
  containerKinds: ["actor-group", "system", "layer", "external"],
  // A security capability the business can feel — strong authentication,
  // anonymisation, encryption of a held record. Named for the capability and not
  // for the component that would implement it (`auth` in the other two views):
  // this view is technology-agnostic, and anonymisation is not authentication.
  glyphKinds: ["security"],
  // Logical flows carry no technical detail (flowTech* are null below), so the
  // table is who exchanges what with whom.
  matrix: { zoneKinds: ["layer", "system"], columns: ["num", "source", "dest", "nature"] },
  legendNames: {
    "actor-group": "Actor group",
    actor: "Actor",
    system: "System",
    layer: "Layer",
    block: "Functional block",
    external: "External system",
    security: "Security function",
  },
  legendNamesFr: {
    "actor-group": "Groupe d'acteurs",
    actor: "Acteur",
    system: "Syst\u00e8me",
    layer: "Couche",
    block: "Bloc fonctionnel",
    external: "Syst\u00e8me externe",
    security: "Fonction de s\u00e9curit\u00e9",
  },
  bandTitles: {
    flows: "FLOWS",
    objects: "BUSINESS OBJECTS",
    legend: "LEGEND",
  },
  legendFlowLabel: "Functional flow (label = exchanged data)",
  legendFlowLabelFr: "Flux fonctionnel (libell\u00e9 = donn\u00e9es \u00e9chang\u00e9es)",
  legendLineStyles: {
    solid: "Direct exchange",
    dashed: "Asynchronous or event-driven exchange",
    dotted: "Dependency — no data exchanged",
  },
  legendLineStylesFr: {
    solid: "\u00c9change direct",
    dashed: "\u00c9change asynchrone ou \u00e9v\u00e9nementiel",
    dotted: "D\u00e9pendance — aucune donn\u00e9e \u00e9chang\u00e9e",
  },
  flowTechRequired: null,
  flowTechRecommended: null,
  businessObjects: true,
  partitions: { "actor-group": 0, system: 1, security: 1, external: 2 },
  sideKinds: ["actor-group", "external"],
  flowLabelRequired: {
    code: "E0203",
    message: "flow without a label",
    help: 'add a label describing the exchanged data: `A -> B "\u2026"`',
  },
  nesting: [
    {
      code: "E0210",
      child: "block",
      parents: ["layer", "system", "external"],
      message: "functional block outside any system",
      help: "move this `block` inside a `layer`, `system` or `external`",
    },
    {
      code: "E0211",
      child: "actor",
      parents: ["actor-group"],
      message: "actor outside any group",
      help: "move this `actor` inside an `actor-group`",
    },
    {
      code: "E0212",
      child: "layer",
      parents: ["system"],
      message: "layer outside any system",
      help: "move this `layer` inside a `system`",
    },
  ],
  minCounts: [
    {
      code: "W0501",
      kind: "actor",
      min: 1,
      message: "no actor declared",
    },
  ],
  isolatedWarn: {
    code: "W0510",
    kinds: ["block", "security"],
    message: "isolated element: no incoming or outgoing flow",
  },
  defaults: {
    "actor-group": {
      fill: "#eef4fb",
      stroke: { color: "#7a9cc4", style: "dashed", width: 1.2 },
    },
    system: {
      fill: "#f6f2ea",
      stroke: { color: "#b09a6d", style: "solid", width: 1.2 },
    },
    layer: {
      fill: "#fdfbf6",
      stroke: { color: "#c4b258", style: "solid", width: 1 },
    },
    external: {
      fill: "#f0eef5",
      stroke: { color: "#9187b3", style: "dashed", width: 1.2 },
    },
    block: {
      fill: "#ffffff",
      stroke: { color: "#666677", style: "solid", width: 1.3 },
    },
    // The blue the other two views give `auth`: a security capability and the
    // middleware that implements it read as the same idea across views.
    security: {
      fill: "#e8f1fb",
      stroke: { color: "#2f6fb5", style: "solid", width: 1.5 },
    },
    actor: {},
  },
  defaultsDark: {
    "actor-group": {
      fill: "#232a33",
      stroke: { color: "#5c7fa8", style: "dashed", width: 1.2 },
    },
    system: {
      fill: "#2b2822",
      stroke: { color: "#9c8558", style: "solid", width: 1.2 },
    },
    layer: {
      fill: "#26241d",
      stroke: { color: "#a89446", style: "solid", width: 1 },
    },
    external: {
      fill: "#2a2833",
      stroke: { color: "#7d72a0", style: "dashed", width: 1.2 },
    },
    block: {
      fill: "#252a31",
      stroke: { color: "#7c8894", style: "solid", width: 1.3 },
    },
    security: {
      fill: "#1d2735",
      stroke: { color: "#6fa8e0", style: "solid", width: 1.5 },
    },
    actor: {},
  },
};

const applicationView: View = {
  name: "application",
  laneKinds: ["external"],
  hubKinds: ["queue"],
  kinds: [
    "actor-group",
    "actor",
    "system",
    "application",
    "module",
    "gateway",
    "auth",
    "idp",
    "queue",
    "datastore",
    "external",
  ],
  containerKinds: ["actor-group", "system", "application", "external"],
  // A logo says what a thing is built with, so it belongs to the kinds that run
  // code. `actor` and `actor-group` are people; `system` is a grouping whose
  // children carry their own stacks. `gateway`, `auth` and `idp` are left out
  // on purpose: they are drawn with a corner glyph, and the glyph renderer has
  // no logo slot — a logo on them would reserve width and draw nothing.
  logoKinds: ["application", "module", "queue", "datastore", "external"],
  // The same three kinds as the infrastructure view, drawn the same way: an API
  // gateway, an auth middleware and an identity provider are containers in
  // their own right at the application level, and the glyph is what tells them
  // apart from a plain `application` at a glance.
  glyphKinds: ["gateway", "auth", "idp"],
  // C4-style `(API_REST, JSON)`: the protocol half is worth tabulating, the port is not.
  // `zoneOf` walks ancestors nearest-first, so an endpoint inside an application
  // still reads `Name (App)`; the system only annotates what sits directly in it.
  matrix: {
    zoneKinds: ["application", "system"],
    columns: ["num", "source", "dest", "proto", "nature"],
  },
  sideKinds: ["actor-group", "external"],
  partitions: {
    "actor-group": 0,
    system: 1,
    application: 1,
    gateway: 1,
    auth: 1,
    idp: 1,
    queue: 1,
    datastore: 1,
    external: 2,
  },
  legendNames: {
    "actor-group": "Actor group",
    actor: "Actor",
    system: "System",
    application: "Application",
    module: "Application module",
    gateway: "Gateway / reverse proxy",
    auth: "Auth middleware",
    idp: "Identity provider (IdP)",
    queue: "Message queue / broker",
    datastore: "Datastore / registry",
    external: "External system",
  },
  legendNamesFr: {
    "actor-group": "Groupe d'acteurs",
    actor: "Acteur",
    system: "Syst\u00e8me",
    application: "Application",
    module: "Module applicatif",
    gateway: "Passerelle / proxy",
    auth: "Middleware d'authentification",
    idp: "Fournisseur d'identit\u00e9 (IdP)",
    queue: "File de messages / broker",
    datastore: "Entrep\u00f4t / r\u00e9f\u00e9rentiel",
    external: "Syst\u00e8me externe",
  },
  bandTitles: {
    flows: "FLOWS",
    objects: "BUSINESS OBJECTS",
    legend: "LEGEND",
  },
  legendFlowLabel: "Application flow — (protocol, format) under the label",
  legendFlowLabelFr: "Flux applicatif — (protocole, format) sous le libell\u00e9",
  legendLineStyles: {
    solid: "Synchronous call (request / response)",
    dashed: "Asynchronous exchange (message, event)",
    dotted: "Dependency — no direct call",
  },
  legendLineStylesFr: {
    solid: "Appel synchrone (requ\u00eate / r\u00e9ponse)",
    dashed: "\u00c9change asynchrone (message, \u00e9v\u00e9nement)",
    dotted: "D\u00e9pendance — sans appel direct",
  },
  flowLabelRequired: null,
  flowTechRequired: null,
  flowTechRecommended: {
    code: "W0540",
    message: "system-to-system flow without protocol",
    help: 'add the technology: `A -> B "\u2026" (API_REST, JSON)` (C4 practice: label the how, not just the what)',
  },
  nesting: [
    {
      code: "E0213",
      child: "module",
      parents: ["application"],
      message: "module outside any application",
      help: "move this `module` inside an `application`",
    },
    {
      code: "E0211",
      child: "actor",
      parents: ["actor-group"],
      message: "actor outside any group",
      help: "move this `actor` inside an `actor-group`",
    },
  ],
  minCounts: [],
  isolatedWarn: {
    code: "W0510",
    kinds: ["module", "gateway", "auth", "idp", "queue", "datastore"],
    message: "isolated element: no incoming or outgoing flow",
  },
  defaults: {
    "actor-group": {
      fill: "#eef4fb",
      stroke: { color: "#7a9cc4", style: "dashed", width: 1.2 },
    },
    // Same palette as the logical view's `system`, so a system boundary reads
    // the same in both views.
    system: {
      fill: "#f6f2ea",
      stroke: { color: "#b09a6d", style: "solid", width: 1.2 },
    },
    application: {
      fill: "#e8f1f8",
      stroke: { color: "#5b8db8", style: "solid", width: 1.2 },
    },
    module: {
      fill: "#ffffff",
      stroke: { color: "#5b7a99", style: "solid", width: 1.3 },
    },
    // Same colours as the infrastructure view's `gateway`, `auth` and `idp`: one
    // thing drawn one way, whichever view it appears in.
    gateway: {
      fill: "#f5e6dd",
      stroke: { color: "#bf5530", style: "solid", width: 1.6 },
    },
    auth: {
      fill: "#e8f1fb",
      stroke: { color: "#2f6fb5", style: "solid", width: 1.5 },
    },
    idp: {
      fill: "#e0f0f0",
      stroke: { color: "#3a8f8f", style: "solid", width: 1.3 },
    },
    queue: {
      fill: "#f3eef8",
      stroke: { color: "#8a6fae", style: "solid", width: 1.3 },
    },
    datastore: {
      fill: "#f3eef8",
      stroke: { color: "#8a6fae", style: "solid", width: 1.3 },
    },
    external: {
      fill: "#f0eef5",
      stroke: { color: "#9187b3", style: "dashed", width: 1.2 },
    },
    actor: {},
  },
  defaultsDark: {
    "actor-group": {
      fill: "#232a33",
      stroke: { color: "#5c7fa8", style: "dashed", width: 1.2 },
    },
    system: {
      fill: "#2b2822",
      stroke: { color: "#9c8558", style: "solid", width: 1.2 },
    },
    application: {
      fill: "#1f2a33",
      stroke: { color: "#4a7ba6", style: "solid", width: 1.2 },
    },
    module: {
      fill: "#252a31",
      stroke: { color: "#5f7f9e", style: "solid", width: 1.3 },
    },
    gateway: {
      fill: "#332218",
      stroke: { color: "#c96a4a", style: "solid", width: 1.6 },
    },
    auth: {
      fill: "#1d2735",
      stroke: { color: "#6fa8e0", style: "solid", width: 1.5 },
    },
    idp: {
      fill: "#1a2e2e",
      stroke: { color: "#4fafaf", style: "solid", width: 1.3 },
    },
    queue: {
      fill: "#2a2433",
      stroke: { color: "#7a5f9e", style: "solid", width: 1.3 },
    },
    datastore: {
      fill: "#2a2433",
      stroke: { color: "#7a5f9e", style: "solid", width: 1.3 },
    },
    external: {
      fill: "#2a2833",
      stroke: { color: "#7d72a0", style: "dashed", width: 1.2 },
    },
    actor: {},
  },
};

const infrastructureView: View = {
  name: "infrastructure",
  laneKinds: ["external"],
  hubKinds: ["queue"],
  kinds: [
    "actor",
    "device",
    "site",
    "network-zone",
    "cluster",
    "server",
    "app-instance",
    "queue",
    "datastore",
    "gateway",
    "load-balancer",
    "firewall",
    "auth",
    "idp",
    "external",
  ],
  // A cluster holds nodes, so it is a container: drawing an HA pair as one
  // `server` box is what every example had to do before, and it erases the
  // redundancy the dossier exists to document.
  containerKinds: ["site", "network-zone", "server", "cluster"],
  glyphKinds: ["gateway", "load-balancer", "firewall", "auth", "idp", "device"],
  // A `device` is a flow origin, so it belongs on the entry side with the
  // actors rather than in a declaration-order band with the zones.
  ingressKinds: ["actor", "actor-group", "device"],
  // The reference shape: the matrice des flux techniques as an EA dossier expects it.
  matrix: {
    zoneKinds: ["network-zone", "site"],
    columns: ["num", "source", "dest", "proto", "port", "nature"],
  },
  partitions: { external: 2 },
  partitionByOrder: true,
  actorLegend: true,
  legendNames: {
    actor: "User / consumer",
    device: "Device / workstation",
    site: "Site / data center",
    "network-zone": "Network zone",
    cluster: "Cluster / HA group",
    server: "Server / VM",
    "app-instance": "Deployed application",
    queue: "Message queue / broker",
    datastore: "Database",
    gateway: "Gateway / reverse proxy",
    "load-balancer": "Load balancer",
    firewall: "Firewall",
    auth: "Auth middleware",
    idp: "Identity provider (IdP)",
    external: "External system",
  },
  legendNamesFr: {
    actor: "Utilisateur / consommateur",
    device: "Poste de travail",
    site: "Site / centre de donn\u00e9es",
    "network-zone": "Zone r\u00e9seau",
    cluster: "Cluster / groupe de haute disponibilit\u00e9",
    server: "Serveur / VM",
    "app-instance": "Application d\u00e9ploy\u00e9e",
    queue: "File de messages / broker",
    datastore: "Base de donn\u00e9es",
    gateway: "Passerelle / proxy",
    "load-balancer": "R\u00e9partiteur de charge",
    firewall: "Pare-feu",
    auth: "Middleware d'authentification",
    idp: "Fournisseur d'identit\u00e9 (IdP)",
    external: "Syst\u00e8me externe",
  },
  bandTitles: {
    flows: "FLOWS",
    objects: "BUSINESS OBJECTS",
    legend: "LEGEND",
  },
  legendFlowLabel: "Technical flow (protocol, port)",
  legendFlowLabelFr: "Flux technique (protocole, port)",
  legendLineStyles: {
    solid: "Permanent link — nominal traffic",
    dashed: "Asynchronous or intermittent link",
    dotted: "Dependency — outside nominal traffic",
  },
  legendLineStylesFr: {
    solid: "Lien permanent — trafic nominal",
    dashed: "Lien asynchrone ou intermittent",
    dotted: "D\u00e9pendance — hors trafic nominal",
  },
  flowLabelRequired: null,
  flowTechRecommended: null,
  flowTechRequired: {
    code: "E0240",
    message: "technical flow without protocol",
    help: 'the infrastructure view requires a protocol: `A -> B "\u2026" (HTTPS/443)`',
  },
  nesting: [
    {
      code: "E0214",
      child: "server",
      parents: ["network-zone", "site", "cluster"],
      message: "server outside any network zone or site",
      help: "move this `server` inside a `network-zone`, `site` or `cluster`",
    },
    {
      code: "E0215",
      child: "app-instance",
      parents: ["server", "network-zone", "cluster"],
      message: "deployed application outside any server or zone",
      help: "move this `app-instance` inside a `server`, `network-zone` or `cluster`",
    },
    {
      code: "E0217",
      child: "cluster",
      parents: ["network-zone", "site"],
      message: "cluster outside any network zone or site",
      help: "move this `cluster` inside a `network-zone` or `site`",
    },
    {
      code: "E0216",
      child: "network-zone",
      parents: ["site", "network-zone"],
      message: "network zone outside any site",
      help: "move this `network-zone` inside a `site` (or nest zones)",
    },
  ],
  minCounts: [],
  isolatedWarn: {
    code: "W0510",
    kinds: [
      "app-instance",
      "queue",
      "datastore",
      "gateway",
      "load-balancer",
      "firewall",
      "auth",
      "idp",
      "device",
    ],
    message: "isolated element: no incoming or outgoing flow",
  },
  defaults: {
    actor: {},
    site: {
      fill: "#f5f5f4",
      stroke: { color: "#8a8a85", style: "solid", width: 1.4 },
    },
    "network-zone": {
      fill: "#ecf3ec",
      stroke: { color: "#6d9a6d", style: "dashed", width: 1.2 },
    },
    // Dashed, and only a shade off the server it holds: a cluster is not another
    // box in the rack, it is the line drawn around the boxes that stand in for
    // one another.
    cluster: {
      fill: "#f7f8f9",
      stroke: { color: "#55606b", style: "dashed", width: 1.4 },
    },
    server: {
      fill: "#ffffff",
      stroke: { color: "#55606b", style: "solid", width: 1.5 },
    },
    // The server's grey: a workstation is hardware like a server is, and the
    // monitor glyph is what tells the two apart.
    device: {
      fill: "#eef0f2",
      stroke: { color: "#55606b", style: "solid", width: 1.3 },
    },
    "app-instance": {
      fill: "#fff7e6",
      stroke: { color: "#b08d2a", style: "solid", width: 1.2 },
    },
    // The same purple the application view gives both cylinders: the shape is
    // what separates a broker lying on its side from a database standing up.
    datastore: {
      fill: "#f3eef8",
      stroke: { color: "#8a6fae", style: "solid", width: 1.3 },
    },
    queue: {
      fill: "#f3eef8",
      stroke: { color: "#8a6fae", style: "solid", width: 1.3 },
    },
    gateway: {
      fill: "#f5e6dd",
      stroke: { color: "#bf5530", style: "solid", width: 1.6 },
    },
    "load-balancer": {
      fill: "#f5e6dd",
      stroke: { color: "#bf5530", style: "solid", width: 1.6 },
    },
    firewall: {
      fill: "#fdecea",
      stroke: { color: "#c0392b", style: "solid", width: 1.6 },
    },
    auth: {
      fill: "#e8f1fb",
      stroke: { color: "#2f6fb5", style: "solid", width: 1.5 },
    },
    idp: {
      fill: "#e0f0f0",
      stroke: { color: "#3a8f8f", style: "solid", width: 1.3 },
    },
    external: {
      fill: "#f0eef5",
      stroke: { color: "#9187b3", style: "dashed", width: 1.2 },
    },
  },
  defaultsDark: {
    actor: {},
    site: {
      fill: "#26261f",
      stroke: { color: "#8a8a72", style: "solid", width: 1.4 },
    },
    "network-zone": {
      fill: "#20291f",
      stroke: { color: "#5f8a5f", style: "dashed", width: 1.2 },
    },
    cluster: {
      fill: "#20252b",
      stroke: { color: "#6b7885", style: "dashed", width: 1.4 },
    },
    server: {
      fill: "#252a31",
      stroke: { color: "#6b7885", style: "solid", width: 1.5 },
    },
    device: {
      fill: "#242a30",
      stroke: { color: "#6b7885", style: "solid", width: 1.3 },
    },
    "app-instance": {
      fill: "#2e2717",
      stroke: { color: "#b08d2a", style: "solid", width: 1.2 },
    },
    datastore: {
      fill: "#2a2433",
      stroke: { color: "#7a5f9e", style: "solid", width: 1.3 },
    },
    queue: {
      fill: "#2a2433",
      stroke: { color: "#7a5f9e", style: "solid", width: 1.3 },
    },
    gateway: {
      fill: "#332218",
      stroke: { color: "#c96a4a", style: "solid", width: 1.6 },
    },
    "load-balancer": {
      fill: "#332218",
      stroke: { color: "#c96a4a", style: "solid", width: 1.6 },
    },
    firewall: {
      fill: "#33211f",
      stroke: { color: "#e5675a", style: "solid", width: 1.6 },
    },
    auth: {
      fill: "#1d2735",
      stroke: { color: "#6fa8e0", style: "solid", width: 1.5 },
    },
    idp: {
      fill: "#1a2e2e",
      stroke: { color: "#4fafaf", style: "solid", width: 1.3 },
    },
    external: {
      fill: "#2a2833",
      stroke: { color: "#7d72a0", style: "dashed", width: 1.2 },
    },
  },
};

/** Registry of available diagram views (logical, application, infrastructure). */
export const views: Record<string, View> = {
  logical: logicalView,
  application: applicationView,
  infrastructure: infrastructureView,
};
