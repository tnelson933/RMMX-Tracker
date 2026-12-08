import { useEffect, useRef } from "react";

/** Play the confirm pulse on an element (see .confirm-pulse in index.css).
 *  Restarts cleanly if it is already pulsing. */
export function pulse(el: Element | null | undefined, cls = "confirm-pulse") {
  if (!el) return;
  el.classList.remove(cls);
  // Force a reflow so the animation starts again from the top.
  void (el as HTMLElement).offsetWidth;
  el.classList.add(cls);
  const done = () => el.classList.remove(cls);
  el.addEventListener("animationend", done, { once: true });
  // Backup: hidden tabs and reduced motion never fire animationend.
  setTimeout(done, 1200);
}

/** Ref that pulses its element whenever `value` changes after first render.
 *  Pass `undefined`/`null` while loading so arriving data doesn't pulse. */
export function usePulse<T extends Element>(value: unknown, cls = "confirm-pulse") {
  const ref = useRef<T>(null);
  const prev = useRef<unknown>(undefined);
  const primed = useRef(false);
  useEffect(() => {
    if (value === undefined || value === null) return;
    if (primed.current && prev.current !== value) pulse(ref.current, cls);
    prev.current = value;
    primed.current = true;
  }, [value, cls]);
  return ref;
}
