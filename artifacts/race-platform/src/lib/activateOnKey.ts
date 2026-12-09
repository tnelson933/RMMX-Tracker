import type { KeyboardEvent } from "react";

/**
 * For a clickable row or card that isn't a button: Enter or Space does the same
 * as a click. Pair with tabIndex={0} so keyboard users can reach it.
 * Keys pressed inside a button, link or field within the row are left alone.
 */
export function activateOnKey(e: KeyboardEvent<HTMLElement>) {
  if (e.target !== e.currentTarget) return;
  if (e.key === "Enter" || e.key === " ") {
    e.preventDefault();
    e.currentTarget.click();
  }
}
