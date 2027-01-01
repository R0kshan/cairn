/**
 * Where a container's name sits along the top of its frame (INVARIANTS §4e).
 *
 * In `page` and `tall` the flows run down the drawing, so they enter a frame
 * through the band its name is written in. The name is what gives way: it slides
 * to the nearest free stretch, and nothing else moves.
 */

import { type Box, boxesOverlap } from "./geometry.ts";
import type { Element, Model } from "./models/ast.ts";
import { titleBoxesOf } from "./route-detour.ts";
import type { Scene, SceneEdge } from "./scene-layout.ts";

/** What a frame's own logo takes of the band, from the right (`LOGO_BOX`). */
const LOGO = 27;

const withLogo = (elements: Element[]): string[] =>
  elements.flatMap((el) => [...(el.logo ? [el.id] : []), ...withLogo(el.children)]);

const runsOf = (edge: SceneEdge): Box[] =>
  edge.pts.slice(1).map((b, i) => {
    const a = edge.pts[i];
    return {
      x: Math.min(a.x, b.x),
      y: Math.min(a.y, b.y),
      width: Math.abs(a.x - b.x),
      height: Math.abs(a.y - b.y),
    };
  });

/** How many flows are drawn across a name, each name where it sits. */
export const flowsAcrossNames = (scene: Scene, model: Model): number =>
  titleBoxesOf(scene, model)
    .map(
      (title) =>
        scene.edges.filter((edge) => runsOf(edge).some((run) => boxesOverlap(title, run))).length,
    )
    .reduce((sum, flows) => sum + flows, 0);

/**
 * Slides each name a run or a label is drawn across to the nearest free stretch, if its frame has one.
 * The band is wider than the words, so they stay 6px clear of what is beside them.
 */
export function seatTitles(scene: Scene, model: Model): void {
  // From the corner each time: a scene can be rendered twice.
  for (const node of scene.nodes) delete node.titleShift;
  const drawnOver: Box[] = scene.edges.flatMap((edge) => [
    ...runsOf(edge),
    ...edge.labels.filter((label) => label.width && label.height),
  ]);
  const logos = new Set(withLogo(model.elements));
  const containers = scene.nodes.filter((node) => node.container);
  titleBoxesOf(scene, model).forEach((title, index) => {
    if (!drawnOver.some((box) => boxesOverlap(title, box))) return;
    const frame = containers[index];
    const inside = scene.nodes.filter(
      (node) => node !== frame && node.x >= frame.x && node.x + node.width <= frame.x + frame.width,
    );
    const end = frame.x + frame.width - (logos.has(frame.id) ? LOGO : 0);
    const seat = { ...title };
    // Only ever right, past what is in the way: the first seat clear of all is the nearest.
    for (;;) {
      const inTheWay = [...drawnOver, ...inside].find((box) => boxesOverlap(seat, box));
      if (!inTheWay) break;
      seat.x = inTheWay.x + inTheWay.width;
      if (seat.x + seat.width > end) return;
    }
    frame.titleShift = seat.x - title.x;
  });
}
