/**
 * "Expand the same element": when an event card is tapped, its title morphs
 * into the event page's heading (View Transitions API) instead of the page
 * just swapping. Browsers without the API, and devices asking for reduced
 * motion, navigate normally.
 *
 * Use: <Link href=… transition onClick={markMorphSource}> inside a
 * [data-morph-card] whose title has [data-morph-title], and
 * MORPH_TARGET_PROPS on the heading of the page it opens.
 */
import { flushSync } from "react-dom";
import type { AroundNavHandler } from "wouter";

const NAME = "event-morph";
let source: HTMLElement | null = null;

/** onClick for a Link: the clicked card's title (or the card) becomes the morph source. */
export function markMorphSource(e: { currentTarget: EventTarget | null }) {
  const el = e.currentTarget as HTMLElement | null;
  const card = el?.closest<HTMLElement>("[data-morph-card]") ?? el;
  source = card?.querySelector<HTMLElement>("[data-morph-title]") ?? el ?? null;
}

/** Spread onto the destination heading. */
export const MORPH_TARGET_PROPS = { "data-morph-target": "", style: { viewTransitionName: NAME } } as const;

function waitForTarget(ms: number) {
  return new Promise<void>(resolve => {
    const t0 = performance.now();
    const tick = () => {
      if (document.querySelector("[data-morph-target]") || performance.now() - t0 > ms) resolve();
      // Not requestAnimationFrame: rendering is paused while a transition updates.
      else setTimeout(tick, 16);
    };
    tick();
  });
}

export const aroundNav: AroundNavHandler = (navigate, to, options) => {
  const el = source;
  source = null;
  const doc = document as Document & { startViewTransition?: (cb: () => Promise<void> | void) => unknown };
  if (!options?.transition || !doc.startViewTransition || document.visibilityState !== "visible" || matchMedia("(prefers-reduced-motion: reduce)").matches) {
    navigate(to, options);
    return;
  }
  if (el) el.style.viewTransitionName = NAME;
  let done = false;
  const go = () => {
    if (done) return;
    done = true;
    if (el) el.style.viewTransitionName = "";
    flushSync(() => navigate(to, options));
  };
  const vt = doc.startViewTransition(async () => {
    go();
    // Give the event page a moment to show its heading (data may be cached);
    // past that the pages just crossfade, so taps never feel slow.
    await waitForTarget(250);
  }) as { finished?: Promise<unknown>; ready?: Promise<unknown> } | undefined;
  vt?.ready?.catch(() => {});
  vt?.finished?.catch(() => {});
  // A throttled or backgrounded page may never run the update step: never lose the tap.
  setTimeout(go, 400);
};
