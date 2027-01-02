# Readability metrics

Every defect cairn can see, what it looks like on the page, how much it matters,
and how it is enforced.

[`internals/ROUTING.md`](internals/ROUTING.md) explains why the ranking exists.
[`INVARIANTS.md`](INVARIANTS.md) states the rules normatively. **This file is the
one to read when a sweep line puzzles you**, or before touching anything that
scores or gates a drawing.

---

## The ladder

The tier ranking plus its one acceptance rule is called **the ladder** throughout
the code — `ladderVerdict` and `ladderAccepts` in `src/readability.ts`,
`LadderModel` in `edge-tidy.ts`, and the "ladder trade" lines `npm run sweep`
prints. This document is what those names refer to.

### So what is the difference between the ladder and the invariants?

**The invariants judge an output. The ladder judges a change.**

> *Invariant:* "this SVG must have zero label overlaps."
> Absolute, about the finished drawing, never traded away.
>
> *Ladder:* "moving this flow removes a crossing but adds two corners — is that
> better?" A preference ordering among imperfect outcomes.

They meet at one point: **a tier-0 defect is the kind of thing invariants are made
of** — information destroyed — and every current `MUST_BE_ZERO` metric sits at
tier 0. But the converse does not hold. Four tier-0 metrics
(`throughContainer`, `titleStruck`, `titleOverflow`, `labelPierced`) are *ratchets*, not
invariants, because the corpus has not reached zero yet. They are debt of the
highest severity, not permission.

Put another way:

- **Invariant** — a promise cairn keeps. Break it once and the build fails.
- **Tier** — how loudly a defect argues when two defects disagree.
- **Ratchet** — a debt ceiling that may fall and must never rise.

Note also that `INVARIANTS.md` covers much more than readability — determinism,
escaping, nesting rules, CLI behaviour. Only §3 and §4 concern the ladder.

---

## The tiers

A tier answers exactly one question: **what does the reader lose?** Not how ugly
it is, not how hard it was to avoid.

### Tier 0 — information is destroyed

The diagram now says something false, or fails to say something it was asked to.
No amount of tidiness elsewhere compensates, and **nothing buys a tier-0 loss —
not even another tier-0 fix.**

> A flow drawn straight through a database it never touches. A reader
> reasonably concludes those two components talk. That is not untidiness; it is
> the diagram lying.

### Tier 1 — attribution is broken

Every line is visible and every word legible. You simply cannot tell which word
belongs to which line.

> Two flows run side by side and a label sits between them. Both are readable.
> Which one is `(TCP/5432)`? The diagram no longer says.

### Tier 2 — the line is hard to follow

You can attribute everything correctly, but tracing one flow end to end takes
deliberate effort.

> Two runs 6px apart for 200px. Nothing is wrong, exactly — you just have to
> concentrate to keep hold of which is which.

### Tier 3 — eye travel

Perfectly clear. Just further, or more wandering, than it needed to be.

> A flow taking four corners to reach a node that was two corners away. You lose
> a second, not a fact.

### Tier 4 — polish

Cosmetic. Modelled only so the optimiser cannot quietly degrade it while every
tier it *does* watch looks fine.

---

## How a change is judged

`ladderVerdict(before, after)` walks the tiers from 0 to 4 and stops at the first
one whose defect **set** differs:

- **Gained a defect at this tier?** → reject. No exceptions.
- **Only lost defects?** → accept, and everything below this tier is fair payment.
- **Nothing changed?** → look at the next tier down.

Two properties the code depends on, both learned the hard way:

**Payment only flows downward.** Removing a crossing (tier 2) may cost turns and
jogs (tier 3). Removing a run through a component (tier 0) may cost anything
below it. Nothing at tier 2 ever buys a tier-1 loss — a clearer line is never
worth a label you cannot attribute.

**Sets, not counts.** Defects are compared by identity
(`cross:F01~F03@812,240`), never tallied. A total cannot see a defect *move*:
trading two crossings on one pair of flows for one crossing somewhere previously
clean makes the total fall while the drawing gets worse in a place that used to
be fine. That bug shipped twice before the comparison was changed to identity.

---

## The metrics

Grouped by tier — what the reader loses. Each entry also carries how it is gated:
`must be 0` for an invariant, `ratchet` for tolerated debt under a falling
ceiling. The two axes are independent, so a tier-0 metric may still be a ratchet.

## Tier 0 — information destroyed

### `overlaps` · must be 0
**What you see:** a label sitting on top of another label, or on a node box; one
of the two is unreadable.
Counted by the renderer after label settling. A name the diagram was asked to
carry is simply gone. Two labels overlap where what of each is drawn meets —
each text row, as wide as its own words, and the chip row under them, centred
(`labelParts`) — not where their boxes do: one label may sit in another's
empty corner, beside a short last line or a narrow chip row.
*Note: `overlaps` is absent from `TIER`, so `TIER[kind] ?? 4` would score it
tier 4 in the per-drawing gate. Harmless today only because must-be-zero is
checked unconditionally.*

### `diagonal` · must be 0
**What you see:** a slanted segment in an orthogonal drawing.
Both deltas ≥ 0.5px. Always a bug — a pass wrote geometry without squaring it.

### `throughBox` · must be 0
**What you see:** a flow line crossing the interior of a component it has nothing
to do with.
Leaf nodes only. Container interiors are routable by design and covered by
`throughContainer`.

### `coincident` · must be 0
**What you see:** two flows drawn as one line.
Same axis, less than 3px apart, sharing more than 8px of length. One of the two
flows has silently vanished from the drawing.

### `attachShared` · must be 0
**What you see:** two arrowheads merged into one at a node's edge.
Two flows landing within 6px on the same side. The reader cannot tell how many
flows connect there.

### `labelAdrift` · must be 0
**What you see:** a label floating in open space, nowhere near the flow it names.
The label **box** more than 20px (`LABEL_ADRIFT`) from its own polyline. Past
that it is further from its flow than the neighbouring flow is, so nothing
identifies what it belongs to.

### `detached` · must be 0
**What you see:** an arrow stopping short of its box, or running on into it.
A flow's first or last point more than 1.5px off its own box's outline, or
inside it. Nothing in the corpus does it; it guards the layout retries that
move or resize boxes after their flows are routed.

### `alongSide` · must be 0
**What you see:** an arrowhead lying flat along the side of a box, or on its
corner, so you cannot tell which box it reaches or which way it points.
A flow's first or last run lies on the line of the side its end touches, or
its end sits within 1.5px of a corner: every arrow meets its box square-on.
The render's last pass (`squareEnds`) repairs it, so the layout's own judges do
not count it.

### `boxHug` · must be 0
**What you see:** a flow running along the side of a box it does not go to,
so close that the line and the border read as one.
A run within 3px of a box side, sharing any of that side's length, unless the
box is one of the flow's own two ends. A box's side is short, so even a few
pixels of it under a line make the box look like the flow's source or target.
On the chosen layout, `clearBoxHugs` moves such a run off the side, one flow at
a time, each move kept only if the drawing gains no defect and its page does
not grow. A run squeezed between two boxes, with no room to slide clear of
both, is drawn afresh: from any free side of its box to any of its far box's,
with at most two turns. Its seats and middle run are tried once per interval
that other flows' corners and box edges cut (a run's crossings only change at
those), ranked by fewest crossings, then turns, then length run within 24px
alongside another flow, then length. Candidate layouts are compared without it (`gateDefects`): clearing a
few pixels of border must not change which layout wins. Container frames are
`sideHug`'s.

### `boxGraze` · ratchet
**What you see:** a flow brushing past a box it does not go to: a corner on
the box's corner, or a run stopping just short of its side.
Any part of the route within 6px (`GRAZE_GAP`) of a box that is not one of the
flow's own two ends, short of running through it (`throughBox`) or along a
side (`boxHug`). Once per flow and box. Candidate layouts are compared without
it (`gateDefects`); the repairs on the chosen layout keep no move that adds
one, save a hug taken off a side that still passes near it. The sweep holds
each drawing to its count unless the ladder pays for a rise (`judgeChanges`):
a gain at a higher tier, or fewer defects in total at its own, such as two
`labelOnFrame` cleared for one graze. The corpus ceiling holds either way. After the hug repair, a middle run that
grazes a box from beside it is moved straight away from it, 8px off and then
6px (`clearBoxGrazes`); the first and last runs stay where the flow attaches,
and a move that would flip or swallow a run beside it is not tried. Each move
is kept on the same terms as a hug's: fewer grazes, nothing else worse, and a
page no wider or taller.

### `frameGraze` · ratchet
**What you see:** a flow travelling just beside a container's frame, like a
second border.
A run 3 to 6px (`GRAZE_GAP`) off a frame side it does not attach to, sharing more
than 24px of it, a straight run counted whole whatever points lie along it.
Nearer is `sideHug`. Candidate layouts are compared without it, and so are the
repairs that run before its own; only the two finished drawings `compact: on`
chooses between are compared with it. On the chosen layout,
`clearFrameGrazes` moves such a run, `sideHug`'s too, 24px off the frame, or 16,
8 or 6px where that will not do, on its own side of it first. The frame is taken
as drawn: the render can widen it to hold a label. A move that leaves the flow's
label where it was along the run is preferred. A first or last run moves as well: its end
slides along the side of the box it attaches to, at least 6px from the corners.
No move is tried that would bring the run near another frame, over however short
a stretch, nor, unless nothing else will do, one that leaves under 12px of a run
beside it; each is kept only if fewer runs ride a frame, nothing else is
worse, and the page grows neither wider nor taller.

### `deadBand` · must be 0
**What you see:** a wide empty stripe across the drawing.
A horizontal band ≥ 30px tall crossed by no node, no label and no horizontal run
— height `compact` should have reclaimed.

### `throughContainer` · ratchet
**What you see:** a flow cutting across a layer or zone it has no business in.
A run crossing a container that holds **neither** of its endpoints. Reads as
traffic transiting that component. Passing through a container you start or end
inside is how anything leaves a data centre and is *not* counted.

### `titleStruck` · ratchet
**What you see:** a container's name with a line drawn through it, or a label
parked on top of it.
Boxes are drawn first and titles carry no halo, so anything crossing one destroys
the words. Charged for runs **and** labels. The renderer slides the name along
the top of its frame to a free stretch (`seatTitles`), or the flow is taken off it (`clearTitles`); what is counted
found neither.

### `titleOverflow` · ratchet
**What you see:** a container's name running out past its frame, or off the
canvas.
Elk sizes a container to its children, not to its name, so a long name over
narrow members overflows. The layout asks elk for the room when that adds no
crossing (`fittingTitles`); the renderer then widens a frame into empty room
(`roomForNames`). Measured by the sweep only. Neither may grow the drawing's
area by more than 5%: the sweep also gates each drawing's canvas
(`tests/__snapshots__/canvas.baseline`), since compactness is what cairn is for.

### `labelPierced` · ratchet
**What you see:** a floating label with a stranger's flow line running through
its words.
A foreign run within 1px (`PIERCE_SLACK`) of the box of a label that is **off**
its own line. Labels sitting *on* their run are exempt: their own line is masked
by the text halo and their position already settles attribution. It is the
floating label with a second flow through it that leaves no cue at all.

---

## Tier 1 — attribution broken

### `labelOnFrame` · ratchet
**What you see:** a flow label laid across a layer's or zone's border.
The reader cannot tell which side of the frame the label belongs to. The
renderer moves the label, then a run under it (`roomOffFrames`), then the frame
out past it (`roomAroundLabels`), each only when nothing else gets worse.
Measured by the sweep only, like `titleOverflow`.

### `labelOrphan` · ratchet, ceiling 0
**What you see:** a label sitting closer to a neighbouring flow than to its own.
More than 6px (`LABEL_ATTACHED`) from its own run **and** some other run nearer.
Inside 6px it is visibly on its own line and a grazing neighbour changes nothing
a reader would notice.

### `labelOffLine` · ratchet
**What you see:** a label floating beside its flow like a caption, instead of
sitting on it.
The label's **text centre** more than 2px (`ON_LINE_SLACK`) from its own run.
Measured on the text rows, which sit at the top of the box — a protocol line and
business-object chips hang below, so the box centre is not the text centre.

One label off centre is not charged: one the layout moved aside because no
centred seat on any of its runs was clear (`SceneLabel.pinned.aside`), as long
as its own line still runs through the words, at least 8px inside them as drawn
(4px along a horizontal run), and no other flow touches the label.

On the chosen layout, a label drawn off its line is brought back by the same step
that clears labels of other flows (`slideLabels`, below): a centred seat first,
aside of centre only when there is none. It keeps 6px from any other label, and
moves only if that puts it back on its line and nothing else gets worse. One
another flow also touches is slid clear of that flow instead, without the 6px.

### `labelStraddled` · ratchet

**What you see:** a label with two parallel lines running under it, one of them
another flow's.
A foreign run **parallel to the run the label sits on**, passing strictly inside
its box. `labelPierced` cannot see this — it exempts labels that are on their
line, and being on the line is what makes this ambiguous rather than merely
untidy: both runs are masked behind the same halo, both emerge above and below
the words, and the label's position no longer picks one. A run crossing the
label *transversally* stays exempt, which is why the predicate tests the axis
and not just the distance.

Charged on-line only, so it and `labelPierced` partition the population rather
than overlapping it.

On the chosen layout, after the author's hints, a label another flow passes
through — its words or its chips, alongside or across — slides along its own
line to the nearest seat no other flow touches (`slideLabels`): every
clear stretch of its runs is found, past blocks and other labels, seats clear of
a frame's border first. Only when no centred seat will do is it moved aside, by
the least that clears it, its line still through its words. Pinned there, and
kept only if the drawing gains no defect and its page does not grow; a seat
aside must also leave fewer labels touched.

*The router models this tier only as "does this route leave each label somewhere
to sit". Real attribution is decided after every geometry pass, by `label-anchor`
and the renderer's settler. `labelStraddled` is the one tier-1 defect a pass
avoids up front — not by scoring it, but by deriving channel lanes far enough
from parallel runs that the label cannot land on both (§4j).*

### `labelCrossed` · ratchet

**What you see:** a label with another flow's line passing behind it.
Another flow runs through what of an on-line label is drawn (`labelParts`), other
than one `labelStraddled` counts. Once per label. The halo masks the line, and
the label's place on its own flow still says whose it is, so it sits a tier
below `labelStraddled`. Candidate layouts are compared without it, and so are the
repairs that run before labels are slid.

## Comparing two revisions

The sweep answers *"did anything regress against the recorded floor"*. That is
the gate, and it is deliberately unforgiving. It does not answer *"are these
drawings better than main"* — the floor is a committed file that lags whatever
the working tree does, and a change that improves ten drawings and regresses
none looks the same to it as a change that does nothing.

```
npm run readability                       # working tree vs main
npm run readability -- --base=v1.0.0-RC16 # vs any ref
npm run readability -- --json             # for CI
```

It measures the base revision in a throwaway `git worktree`, so the working tree
is never touched and uncommitted work is compared as it stands. This revision's
`sweep.ts` is copied into that worktree first: every predicate lives in that one
file and it imports only `src/`, so both sides are measured with one instrument
and only the drawings differ. Letting each revision run its own sweep would
compare two measurements taken with different rulers.

**The verdict is the tier vector, not a single number.** Tiers are compared from
most to least serious and the first difference decides — the same rule the ladder
enforces (§3). No quantity of tier-3 tidying pays for one more tier-2 defect, so
a weighted scalar would happily report the opposite of what the project accepts.
Rates are per 1000 flow-instances, counted only over the drawings both revisions
have. A drawing added or removed says nothing about readability, so drawings
only one side has are listed, not scored.

Exit status is 0 when the tier vector is better or unchanged, 1 when it is worse,
so it drops straight into CI beside `npm run sweep`.

---

### `sideHug` · ratchet
**What you see:** a flow line merging with a container's frame so they read as
one line.
A run travelling within 3px of a frame side it does not attach to, crossing
more than 24px of that side. The same along a box is `boxHug`, at any length.
The eye cannot tell the flow from the frame it rides. Rated
tier 1 because it destroys attribution — a hug fix may be paid for with a
crossing (verified on logical-archi's F02, where every re-side crosses F11's
riser), never the reverse.

"Does not attach to" is per *run*, not per flow: a route's first and last runs
are exempt from the seat they land on and from nothing else, so a flow that
leaves a box and then descends that same box's far side is charged. The fixer in
`edge-tidy.ts` reaches 3.25px rather than 3 — the metric here is the yardstick
and does not move, but a run parked at exactly 3.0 still reads as one line with
the frame, so the pass that answers the metric is allowed to be a hair tidier
than the floor it has to clear.

The fixer also answers one shape this metric does not measure: a run with one end
inside a container and the other outside, turning within 4.5px of the border it
crosses. The shared span is too short to be a hug — `infrastructure-large-slide`
covers 17px of it — but the corner and the frame converge at the crossing, so it
reads as clutter. That case clears *outward*, putting the corner past the border,
unlike an ordinary container hug which clears into whichever half the run sits in.

---

## Tier 2 — the line is hard to follow

### `crossings` · ratchet
**What you see:** two flows crossing.
Anywhere in the drawing. Most are inherent to the topology; the avoidable ones
come from risers placed in the wrong left-to-right order.

`swapCrossingSiblingSeats` owns that last case for two flows sharing a node side,
and it exchanges **both** halves of the order: the seat on the face, and the lane
the flow runs out in. Exchanging the seat alone is not enough once the two
descend in parallel lanes — the lanes stay inverted and the crossing stays where
it was, which is how `small/tall` kept one 200px below the patient it belonged
to. The moved lane carries one guard the plain seat swap does not: it may not
come to rest along another flow's words. A lane is a long run carried across the
drawing and `readability.ts` has no straddle predicate to weigh one with; without
it `logical-archi` gained four straddles. Charging the plain swap for it as well
refuses swaps that have been clearing crossings all along.

### `fanTangle` · ratchet
**What you see:** two flows leaving the same side of a node and immediately
crossing back over each other.
Counted when the crossing lies on the first two runs of both flows out of that
side, however far out the first turn is. Seated in the right order, flows
sharing a side never need to cross there: a flow that turns further out sits
further from the end of the side it turns toward. On the chosen layout
(`untangleChosen`), cairn puts the side in that order, makes room for one flow
between two others by pushing them apart, or moves one turn or draws one flow
afresh, keeping only what the drawing as the sweep counts it gains nothing for;
an order whose seats would put a moved flow along or through a box, or on
another flow's run, is kept with those seats shifted together clear of the box,
or with that flow turning at another depth;
the moved flows' labels are seated again first. When two flows sharing two
sides cross, each shared side is tried. Pairs whose ends at that side are both
pinned or held on a queue's cap, or whose runs are both the author's own
(`segment-offset:`), are the author's call and not counted. The ratchet holds
the cases left where every move is a trade: a label with no clear seat on the
moved run, or a run that would ride a box, crowd a seat or run beside another
flow. Other sides are `sideTangle`'s.

### `sideTangle` · ratchet
**What you see:** two flows of one box crossing each other right after they
leave it, one from one side, one from another: each leaves where the other
should.
Counted when the crossing lies on the first two runs of both flows out of that
box. Two flows sharing a box never need to cross there, so cairn moves one onto
the other's side (preferred: both leaving one face side by side), or the two
swap sides, keeping only what the gate charges nothing for; failing that, a
layout with the two re-sided is offered to the gate. Pairs whose ends at that
box are both pinned to their sides, or held on a queue's cap, are the author's
call and not counted. One side is `fanTangle`'s; further out, a crossing is the
routes', not the seats'.

### `nearParallel` · ratchet
**What you see:** two runs close enough to read as one thick line.
Same axis, less than 10px apart, sharing more than 40px. Not merged — that is
`coincident` — but hard to keep apart.

### Router-only, with no sweep metric

Two tier-2 defects exist in the router's model and **are not measured by the
sweep at all**:

- **`hug`** — a run travelling within 8px of a leaf's border for 12px or more, so
  the two read as one line.
- **`cramped`** — a terminal segment shorter than 14px, leaving no room between
  the arrowhead and the corner feeding it, so direction stops being legible
  (§4i).

This asymmetry matters: any scorer built on the router's profile but gated by the
sweep will find trades that look free to it and read as regressions to the gate.

---

## Tier 3 — eye travel

### `turnHeavy` · ratchet
**What you see:** a flow that weaves.
More than two turns. Two nodes are always joinable by a straight run, an L or a
Z, so a third corner is never forced by the *endpoints* alone — usually it means
the flow left through a side that did not face where it was going. On the chosen
layout `simplifyExits` offers each flow the other sides of its boxes, and takes
one that turns fewer times, is at most 2% longer, crosses nothing more and makes nothing
else worse; at equal turns the arrowhead stays and the start moves. It is charged
as debt rather than a bug because the rest of the drawing can still justify it:
the straighter route may cross another flow or cut through a box, and the
reroute refuses to buy turns with tangles. What remains under the ceiling is
mostly that case.

### `jog<=6` · ratchet
**What you see:** a tiny step in an otherwise straight run.
An **interior** segment of 6px or less. Reads as a rendering glitch rather than a
deliberate corner.

### `jog<=20` · ratchet
**What you see:** a visible staircase step.
An interior segment between 6px and 20px.

### `attachAway` · ratchet
**What you see:** a flow setting off in the wrong direction before doubling back.
A terminal departing away from its counterpart, or arriving from beyond it, when
the two nodes are genuinely offset (more than 24px) on that axis.

### `longDetour` · ratchet
**What you see:** a flow taking the scenic route.
More than **2.2×** the direct centre-to-centre distance **and** more than 400px
longer in absolute terms. Both conditions, so short flows are not charged for
rounding.

---

## Tier 4 — polish

### `attachTight` · ratchet
**What you see:** attachment points crowded together on a node side.
Closer than 80% of `min(12, (side − 6) / (flows − 1))`. Perfectly legible, just
cramped. Modelled so the optimiser cannot crowd node sides invisibly while every
tier it does watch stays clean.

---

## The three gates

`npm run sweep` renders every example under `examples/` (top level,
`dispositions/`, and `themes/`) in every disposition — 288 drawings, 4352
flow-instances at last count — and gates three independent ways.

**1. Invariants (`MUST_BE_ZERO`).** Seven metrics. One occurrence fails the
build, unconditionally. No trade buys these.

**2. Ratchets (`CEILING_RATE`).** A ceiling expressed as a rate *per swept
flow-instance*, not a raw count — so adding fixtures cannot spuriously fail the
gate. Rates may only fall.

**3. The per-drawing baseline.** `tests/__snapshots__/readability.baseline`
records the accepted count per drawing × metric. It is **sparse** — only
non-zero counts are written, and an absent entry means an accepted count of 0,
which the check reads as `floor.get(kind) ?? 0`. A drawing with no entry at all
is a new fixture: reported, not gated, until `--update-baseline` records it. The
rates alone have a blind spot: a change can improve sixty drawings, quietly make
one worse, and every total still falls. This catches that — and applies the same
tier rule:

```js
if (bestGain < tier) paid.push(...)                        // a better tier paid
else if (tier > 0 && netOf(tier) < 0) paid.push(...)       // its own tier fell in total
else unpaid.push(...)                                      // fails
```

(`judgeChanges` in `src/drawing-defects.ts`, which the layout's own candidate
choice applies too.) Strict `<`, and no same-tier trade at tier 0, so nothing
pays for a tier-0 loss. Above tier 0 a tier may trade within itself when its
total falls: ten fewer crossings pay for one more near-parallel pair.

`--only=` and `--shard=i/n` restrict the matrix. Partial runs report the rates
without gating them — a rate over part of the corpus cannot judge a corpus-wide
ceiling — but the per-drawing baseline still gates, since each drawing is judged
against its own line.

### How to read a ceiling number

Each ceiling is a rate: defects ÷ total flow-instances swept. `npm run sweep`
prints both the count and the rate against its ceiling. A rate is what lets the
example corpus grow over time without the gate spuriously failing on a drawing
nobody touched — the numbers currently in `scripts/sweep.ts`'s `CEILING_RATE` are
corpus-wide, not per-drawing: an individual example can carry more than its "fair
share" of a ceiling as long as the corpus-wide rate holds. `CEILING_RATE` is the
source of truth for the exact, currently-calibrated rate per kind.

### A known gap

```js
const allKinds = [...MUST_BE_ZERO, ...Object.keys(CEILING_RATE)].filter(
  (kind) => baseline.size === 0 || baselineKinds.has(kind),
);
```

The filter exists so that *adding* a metric does not fail every drawing at once.
But `--update-baseline` writes only **non-zero** entries — so a metric driven to
0 across the whole corpus disappears from the baseline file, and the filter then
stops checking it per-drawing.

**Driving a defect to zero is what stops it being watched.** Observed directly:
after `labelPierced` and `labelOrphan` reached 0 and the baseline was updated,
the gate reported "0 regressions" on a drawing that had just gained two pierced
labels. A kind should count if the baseline knows it *or* the current run
observed it.

---

## Guards that run before the ladder

Two passes carry hard-coded, unconditional guards that reject a move outright,
without consulting the tier ranking at all. They exist because the tradeoff they
forbid is one the ladder should never even be offered.

**In `edge-tidy.ts`** — every straightening or separation move is checked
*before* it is applied, in this order:

1. **A move may never drag a run through a node's interior.** Unconditional —
   checked regardless of what the move would otherwise fix.
2. **A move may never create a merge with another flow** — `wouldMerge` in
   `edge-tidy.ts`: `gap < 4px` & `shared > 6px`, or `gap < 11px` & `shared >
   36px`. **Wider than the metrics they protect** (`coincident` is `gap < 3px` &
   `shared > 8px`; `nearParallel` is `gap < 10px` & `shared > 40px`), so the
   guard refuses some moves the gate would have tolerated — safe in that
   direction, but the reason for the specific margins is not recorded anywhere,
   and INVARIANTS §3 asks that a guard differing from its metric say why next to
   both. This wins even over fixing a jog or a
   shared attachment point: **a jog or a shared attachment point is deliberately
   left in place rather than traded for a merged line** — two flows that are
   individually a little untidy beats two flows that read as one.

Only a move that clears both guards is applied.

**In `route-detour.ts`** — choosing between the preferred (bottom) and fallback
(top) channel: a flow is diverted to the fallback only when the gain is clear
*and* that channel is certain to plan successfully. The pass guarantees a
rerouted flow never ends up worse than elk's original route — it only ever
improves a flow's path or leaves it untouched, never trades one problem for a
different one.

---

## Where the ladder lives

The ranking is written down twice and the two must agree:

| | file | used by |
|---|---|---|
| `TIER` | `scripts/sweep.ts` | the gate, judging a change against the baseline |
| tier argument to `profile.set` | `src/readability.ts` | the router, judging a candidate route |

They are not generated from one source, so a new metric must be added to both.

**`optimiseRoutes`** (`edge-tidy.ts`) is the only ladder-driven pass, and it runs
**last** — after `label-anchor` and `compactVertical` — because those reshape
geometry, and a route validated before them is not the one that gets drawn.
Running it earlier cost 36 per-drawing regressions.

Its candidates per edge: four sides × four sides, seat offsets `[0, -18, 18]` at
each end, giving **one** L when the sides are perpendicular, three Zs when they
oppose, and the U shapes `channelU` derives when they face the same way — lanes
cleared of the runs already in the drawing (§4j), so this branch produces
candidates rather than none.

The perpendicular pair is the thin one: its single L turns at one seat's own
coordinate, and where that line is blocked the matrix has nothing else to offer.
A flow can therefore be **stranded** — every side pair, every seat offset, and
not one shape the ladder will take — and then it keeps whatever the layout engine
drew, however much clutter that carries. `approachLanes` is the way out: step
clear of the source, cross in a lane past the target's open side, come in. It is
generated only for a stranded flow (and for a pinned one, which cannot change
side pair at all), because the ladder is the wrong bar for judging it — a
four-turn corridor is tier 3 and a hug or crossing tier 2, so the ladder takes
that trade every time, and offered on those terms it put `attachAway` and
`turnHeavy` through their ceilings across 66 drawings. Two conditions come with
it, both measured: it must clear **three** tier-2-or-worse defects, and it may
not seat a terminal on the face looking away from its counterpart.

Ordering is fewest-turns-then-shortest, but that ranking only decides what to
*try* first. **The best accepted candidate wins, not the first**
(`bestSingleRoute`): every candidate is weighed, and `lessDamaged` keeps the one
with the least remaining damage, stopping early only on a candidate with nothing
left to repair. Taking the first meant the ranking silently decided outcomes the
ladder was supposed to own — a 1-turn L clearing a struck title beat a 2-turn U
clearing the title *and* a run through a container, purely because it was tried
earlier. `lessDamaged` is strict, so ordering still breaks genuine ties. The
ladder remains the authority on what is *allowed*; `lessDamaged` picks among
what it allowed, and `repairToFixpoint` reiterates because one accepted move can
unblock another.

One thing the ladder cannot see: moving a route can cost a *neighbouring* flow
its label seat, and which label the settler lifts is not a fact until settling has
run. So the pass records `repairedFrom` and `svg-render` audits afterwards,
reverting the whole repair set if labels came out worse. All-or-nothing on
purpose — making it per-edge produced `coincident` runs, a must-be-zero breach.

Tier 1 is modelled by a single key, `unlabelled:<edge>` — "does this route leave
each of its labels a seat?" — and that one key has to mean exactly what
`label-anchor` will do later, or the router refuses routes the settler would have
handled. It measures the span a label needs **along** the run: its width on a
horizontal one, its **height** on a riser, since words lie across the line they
name rather than down it (`hostSegment` has always measured it that way). Getting
that wrong called a riser unseatable whenever the label was wider than the riser
was long, and `small/tall`'s *Appointment confirmed* stayed on the scheduler's
east face cutting across *Open / block slots* for exactly that reason — the
untangled route scored `unlabelled` for a 113px label on a 77px riser.

A seat on a riser hangs half the label's width off each side, so two conditions
come with it. The riser must be the route's **longest** run: a 24px corner stub
"holds" a 116px label on the same arithmetic as a 400px riser, and `small`'s F04
took that seat and swung its words back across *External systems*' border. And
the overhang may not come down on another flow's words or lines (`SEAT_CLEAR`),
which the width test used to prevent by accident — without it eight labels landed
on a foreign run, `labelPierced`, a must-be-zero.

A second thing it cannot see: `readability.ts` carries **no straddle predicate at
all** (`labelStraddled` lives in `sweep.ts` and `label-anchor.ts` only), so a
corridor laid along another flow's words scores as free. Adding the predicate to
the shared profile is not the fix — every pass that weighs with it changes at
once, and measured it traded 57 straddles for 87 crossings across 71 drawings.
It is answered where the corridor is *made* instead: `laneBeyond`'s `clear` lane
treats a foreign label lying along the corridor as an obstacle, and `channelU`
drops a candidate that straddles one — but only while another candidate
survives, since labels are re-anchored *after* this pass and a straddle dodged
here can reappear at the seat chosen later. Vetoing outright put
`labelStraddled` *up* 2.8 per 1000 flows, the opposite of the point. Only labels
along the corridor's own axis count: one seated on a run across it is passed
under for a few pixels, which is not §4j, and blocking on those cost seven
drawings their ratchets.

---

## Changing a ceiling

Rates may only fall. Lower one when a change earns it; **never raise one to make
a run pass.** The single exception is a deliberate recalibration with the reason
recorded next to the number — `longDetour` carries two such notes. A raise
without a recorded reason is indistinguishable from hiding a regression, and six
months later nobody can tell which it was.

Promoting a ratchet to an invariant works the same way in reverse: drive the
count to 0, confirm it holds across unrelated changes, *then* add it to
`MUST_BE_ZERO`. Declaring it early only makes the build red.

## Adding a metric

1. Write the predicate in `src/drawing-defects.ts` (label rules in
   `src/label-defects.ts`) and emit it via `note()`. The sweep and the layout's
   orientation choice both read it from there.
2. Add it to `TIER` (also in `src/drawing-defects.ts`) — otherwise
   `TIER[kind] ?? 4` silently scores it tier 4.
3. Add it to `CEILING_RATE` (with a ceiling calibrated from a corpus-wide count,
   and a comment saying so) or to `MUST_BE_ZERO`.
4. If a pass should *avoid* it, give `readability.ts` the same expression at the
   same tier — **take the predicate from `drawing-defects.ts`; do not write a second one
   that means the same thing.** Four separate debugging sessions have been spent
   on guards that measured *almost* what the gate measured (INVARIANTS §3).
