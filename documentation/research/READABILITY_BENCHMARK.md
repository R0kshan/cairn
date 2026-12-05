# Closing the readability gap with the reference engine

Research note. It builds on the benchmark on branch `research/layout-benchmark`:
45 distinct views, each rendered by cairn and, after a mechanical translation,
by the reference engine. Every figure below comes from the SVG files, measured the same
way for both engines.

## Where cairn stands

| Measure (45 views)              | cairn | Ref. |
| ------------------------------- | ----: | ---: |
| Overlapping text                |     0 |    2 |
| Labels crossed by another flow  |    36 |   31 |
| Flow crossings                  |   443 |  231 |
| Flows through unrelated boxes   |     0 |    0 |
| Canvas area (median, Mpx²)      |  0.86 | 3.15 |
| Smallest text on A4 (median px) |   7.1 |  7.2 |

cairn already leads on clean text and compactness. It trails on two points:
flow crossings, and text size when the page is printed in portrait A4.

## Why

1. **One axis for every band.** Logical and application views place actor
   groups in a left band, the system in the middle and externals on the
   right. A flow from the system *back* to an actor group runs against that
   order. The layout engine then routes it around the outside of the
   diagram, and it crosses everything on the way. Most of the crossings
   in logical views are these wrap-around flows. The reference engine has no bands, so it
   puts each neighbour on the side where its flows go.
2. **Wide pages.** cairn's default drawings are 2 to 6 times wider than they
   are tall. A portrait A4 page is 1.41 times taller than wide, so the drawing
   is scaled down to fit.

## What was tried

Each variant was built on all 45 views with an environment switch in a
throwaway copy of `scene-layout.ts`.

| Variant                                    | Crossings | Labels crossed | A4 median | Verdict |
| ------------------------------------------ | --------: | -------------: | --------: | ------- |
| Current main                               |       443 |             36 |       7.1 | —       |
| Flows oriented with the bands (prop. 1)    |   **346** |             48 |       7.2 | Keep    |
| Best of main and prop. 1, per view         |   **329** |             45 |       7.1 | Keep    |
| Crossing minimisation: two-sided greedy    |       412 |             35 |       7.1 | Small gain |
| Thoroughness 100 (from 30)                 |       444 |             31 |       7.2 | No gain on crossings |
| Ingress externals moved left               |       469 |             33 |       7.1 | Drop    |
| Each neighbour put left or right by flow count |   465 |             43 |       7.1 | Drop    |
| `tall` / `page` disposition by default     |       473 |             62 |       6.9 | Drop    |

On the views where the gap was widest, orienting the flows changes a lot:

| View                       | main | prop. 1 | Ref. |
| -------------------------- | ---: | ------: | ---: |
| logical-archi              |   16 |       3 |    0 |
| logical-helios-fr          |   18 |       5 |    4 |
| d2-comparison logical-arch |   22 |      11 |    6 |
| application-large          |    9 |       3 |    5 |
| large-fr                   |   88 |      68 |   44 |

It also makes logical-archi 30% less tall, because the wrap-around flows are
gone. It does a little worse on a few small views (logical: 1 → 4), so it
should be one candidate among others rather than the new only layout.

## Propositions

Ranked by expected gain for the effort.

1. **Orient flows with the bands.** When a flow goes from a later band to an
   earlier one (system → actor group, external → system), hand it to the layout
   engine reversed and flip the drawn path back. The arrowhead stays where the
   author put it. cairn already does this for queue roles (`laidOutReversed`),
   so the change is small. Expected: about 20% fewer crossings, no new
   overlaps, flows drawn shorter.
2. **Keep the better of the two layouts, judged by cairn's own ladder.** Lay
   the view out both ways (current and prop. 1) and keep the one the
   readability ladder prefers, as the `slide` and `page` dispositions already
   do with their candidates. Both runs are deterministic, so the output stays
   byte-stable. Cost: up to twice the layout time.
3. **Two-sided greedy crossing minimisation.** One ELK option. It removes 7%
   of crossings on its own, at no time cost. Worth adding to the candidates of
   prop. 2 if it still helps once prop. 1 is in.
4. **A page-aware default.** For A4, choose the layout candidate by how large
   the text stays on the target page, not only by crossings. Forcing `tall`
   or `page` on every view was worse, so this must stay a choice among
   candidates. This needs a `--page a4` style target to know what to aim for.
5. **Measure what a reader actually notices.** The benchmark counts crossings
   and overlaps. It does not yet count labels placed away from their flow (so
   the reader can't tell which flow they name), labels hidden behind a box,
   or cut-off labels. Adding these, for both engines, would make the
   comparison fairer and tell us where cairn really stands.

## Not recommended

- Raising thoroughness: 15% slower and no fewer crossings.
- Random seeds with a best-of-N pick: about 20 times slower on the largest view
  for an uncertain gain, and the output would depend on N.
- Dropping the bands: the bands are what make a logical view read as one
  (who uses it, the system, what it relies on). The aim is fewer crossings
  inside that convention, not to give it up.

## Status: proposition 1 is in

Implemented on this branch, with the gate green (`npm test`: sweep and 266
tests).

- **Orientation as a candidate.** Logical and application views are laid out
  both as authored and with their backward flows oriented. Both are finished,
  rendered and measured by the sweep's own rules (now in
  `src/drawing-defects.ts`, shared with `scripts/sweep.ts`). The oriented one
  is kept only if the sweep's per-drawing rule accepts it and it wins on
  crossings or something more serious. Hints never change the choice.
- **Jogs before arrowheads.** Once a layout is chosen, a terminal reached
  through a jog of up to 20px is seated level with its run when the side has
  room (`levelJoggedSeats`). It moves nothing else.

Corpus (359 drawings × dispositions), against main:

| Measure            | main | now  |
| ------------------ | ---: | ---: |
| Crossings          | 3936 | 3784 |
| Struck titles      |  104 |   82 |
| Tangled fans       |   32 |   15 |
| Short jogs (≤20px) |  170 |  124 |
| Flows through containers | 16 | 12 |
| Routes with too many turns | 848 | 864 |

Benchmark against the reference engine (45 views): crossings 443 → 397 (reference 231), labels
crossed by another flow 36 → 35 (reference 31), views with fewer crossings than
the reference engine 12 → 14.

What it costs: up to twice the layout time on a view with backward flows
(`large` 13s → 27s, `logical-archi` 2.5s → 4.1s), and the sweep runs in about
10 minutes instead of 7.5.

What it does not reach yet: on `logical-archi` and `logical-helios-fr` the
oriented layout has far fewer crossings but loses a label or a title to it,
so the gate keeps the authored one. Side-aware bands (below) are the next
step for those.

## Status: side placement

Implemented on this branch, gate green.

- **`side:` in the DSL** on actor groups and externals (`side: top`). Along the
  reading axis it picks the band; across it, the group gets a row of its own,
  each member over what it talks to, its flows dropping straight in
  (`src/side-bands.ts`). elk lays out everything else, and cairn composes the
  two and routes the group's flows itself.
- **By default**, a group whose counterparts sit more than half the drawing
  away is tried across the drawing, and the gate keeps that layout only if it
  reads better.

What it gives: placed by hand, `logical-archi` with its central-zone actors on
top and its external resources below drops from 16 crossings to 8 (reference: 0).
By default the gate keeps the new placement on only a few drawings
(`logical`, `application-medium`, for better labels and fewer turns), so the
benchmark barely moves: crossings 397 → 404, labels crossed 35 → 32.

Why the default rarely wins: the rest of the drawing is laid out without the
group, so the blocks it talks to can end up stacked behind one another, and a
flow dropping in from above has to cross what sits in front. Next step: let
elk reserve those corridors — lay the drawing out knowing which blocks are
reached from above or below.

## Status: labels

Most of what kept the gate from taking a layout with fewer crossings was
labels: two flows run side by side, and one label has the other flow through
its words.

- **Room for labels** (`src/label-room.ts`). When another flow's run passes
  under a label, that run — or the label's own — steps aside, if the move
  costs nothing the gate counts. Runs once a layout is finished.
- **Two routing fixes** found on the way: a seat swap could put a run inside
  the next box, and the renderer's repair audit could put back a route
  recorded before the boxes moved. Both let a flow cross a box.
- **Bolder side placement.** A group whose counterparts are spread over a third
  of the drawing is also tried across it.

Corpus: labels with another flow under their words 212 → 137 (−35%),
near-parallel runs 56 → 45. Benchmark: labels crossed by another flow 32 → 17
(reference: 31); crossings unchanged (400; reference: 231).

One drawing traded within a tier: on `medium/wide` the gate now keeps a layout
with 1 crossing instead of 5 and 2 label defects instead of 3, but one of them
is a new kind (`labelOffLine` 0 → 1). The per-drawing gate counts that as a
regression; the baseline was updated to accept it.

Still blocking, mostly: one remaining label per drawing on the oriented
layouts of `large-fr`, `logical-helios-fr`, `architecture-logique`, which the
ladder ranks above any number of crossings.

## Study: what it would take to match the reference engine

The reference engine's source is public (MPL-2.0), so its approach can be read, and
the benchmark can mix the two engines.

- **The gap is placement, not routing.** Routing cairn's own placement with
  the reference engine's router gives *more* crossings (472) than cairn's routing (404).
- **It sits in dense views.** The 15 views with 20 flows or more hold 124 of
  the 173 extra crossings.
- **The reference engine places differently by design.** It places each container's children
  freely in 2D, pulling connected boxes together, then compacts; it tries three
  seeds and keeps the best by a score dominated by crossings. Its drawings take
  2.5–3.6× cairn's area and are square (median width/height 1.09 against
  cairn's 2.46). cairn bands by role and ranks labels above crossings.
- **Cheap elk settings help little once a layout is finished.** Other seeds and
  Coffman–Graham layering cut elk's own crossings by a fifth to a quarter on
  the worst views, but cairn's geometry passes undo most of it, at 2–6× the
  layout time. Not kept.
- **The channel pass was adding crossings.** `route-detour.ts` moves each flow
  elk routes around the drawing into a channel. On the oriented layouts, most
  of those channels crossed what elk had routed clear: +141 crossings across
  the benchmark. An oriented candidate now keeps elk's route when the channel
  would cross more flows (`crossingFreeDetours`); the gate picks.

Result: corpus crossings 3944 → 3793, gate green. On the benchmark,
`logical-archi` goes from 16 crossings to 4 (reference: 0).

What would close the rest — the dense views — is cairn's own placement: free
placement inside each container with the bands as strong preferences, and a
router of its own. A project of its own; see the options in the reply that
started it.

## Status: cairn's own order

The study pointed at placement. cairn now proposes one order of its own for
the top-level blocks of each band: the order that keeps the flows between them
shortest, from the order elk drew, without letting the longest chain of blocks
grow. Every flow is handed to elk running forward in that order, and a queue's
cap faces the producer that ends up past it. A queue two backends share then
sits between them instead of past both. It is one more candidate; the gate
chooses.

Three rules came with it, decided with the project owner:

- **Same-tier trades.** A tier may trade within itself when its total falls:
  ten fewer crossings pay for one more near-parallel pair. Never at tier 0.
  The layout's choice and the sweep share the rule (`judgeChanges`).
- **Today's size.** A layout in cairn's order may not make either side of the
  canvas more than 10% longer than the layout it would replace.
- **~30 s per drawing.** The optimiser's scans were made 2.4× faster, with
  byte-identical output. Drawings with 40 flows or more compare their
  candidates before finishing them and finish at most three.

Also new: a pass that spreads runs elk laid 9px apart (`run-spread.ts`), and
side-band flows that drop beside a block instead of through it.

| Benchmark (45 views)  | before | now | Ref. |
| --------------------- | -----: | --: | ---: |
| Flow crossings        |    388 | 331 |  231 |
| Labels crossed        |     12 |  12 |   31 |
| Overlapping text      |      0 |   0 |    2 |
| Canvas area (median)  |   0.87 | 0.87 | 3.15 |

| View                               | before | now | Ref. |
| ---------------------------------- | -----: | --: | ---: |
| large                              |     68 |  45 |   46 |
| large-numbered                     |     68 |  45 |   46 |
| application-tech-stack-large-dense |     15 |   4 |    3 |

Corpus crossings 3793 → 3618, gate green. `large` builds in 29 s, down from
61 s.

Where the reference engine still leads, and why:

- `large-fr` (87 / 44): the arranged layout has 48 crossings but one more
  label with a run under its words; labels rank above crossings.
- `application-tech-stack-large` (19 / 3): the arranged layout with 3
  crossings is 35% wider. Refused by the size rule.
- `logical-helios-fr` (18 / 4): an oriented layout with 5 crossings leaves a
  long label pierced by a flow.
- `architecture-applicative` and `architecture-logique` carry author hints, so
  cairn keeps their layout as authored.

The next step is label seating on these candidates, not more placement.

### Label seating

Labels the gate still charges are now re-seated by the gate itself
(`label-reseat.ts`): each tries the seats along its own flow, a try is a
render, and a seat is kept only if the rendered drawing passes the gate's rule
for a label gain. A kept seat is pinned, so the renderer's re-anchor and
settler leave it while its route stands. The settler, when it must move a
label, now first tries on-line seats with no other flow under the words. A
re-seated layout ships only if it is no regression against the layout chosen
without re-seating, and crosses no more flows.

Corpus: labels with a flow under their words 136 → 101, crossings unchanged
(3618). Benchmark: labels crossed 12 → 9 (reference 31), crossings unchanged (331).
It costs about 1.5 s on `large`.

It does not unblock the three views above. Their alternative layouts keep a
label the renderer cannot seat on its line: a 300px caption on runs shorter
than it (`logical-helios-fr`), a single-run flow whose every seat touches a
neighbour (`application-tech-stack-large`). What would: wrapping a caption to
the longest run its flow has, which changes label sizes before layout.

## Risks

- Prop. 1 and prop. 2 change most snapshots. They should land behind the
  readability workflow, which already compares before and after.
- Prop. 2 doubles layout time for logical and application views.
- The views where the reference engine still leads (`large*`, `application-tech-stack-large`)
  are dense. Closing that gap probably needs a different routing approach,
  not just a better order.

## Plan

1. ~~Props. 1 and 2: orientation as a candidate, judged by the gate.~~ Done.
2. Side-aware bands: an actor group may sit on the top and an external at the
   bottom, each facing the blocks it talks to, with cairn routing the vertical
   part of their flows itself. A prototype showed the placement; ELK alone
   cannot route it.
3. Prop. 5 in the benchmark, then re-run it against the reference engine.
4. Prop. 4 once there is a page target to aim at.
