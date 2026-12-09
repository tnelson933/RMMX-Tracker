import { useEffect, useRef } from "react";
import { useLocation } from "wouter";

/**
 * A new page starts at the top, the way a normal website does. Back and
 * Forward are left to the browser, so they return to where you were.
 * Query-string changes (filters, tabs kept in ?…) and #anchors don't scroll.
 */
let cameFromHistory = false;
if (typeof window !== "undefined") {
  window.addEventListener("popstate", () => { cameFromHistory = true; });
}

export function ScrollToTop() {
  const [path] = useLocation();
  const first = useRef(true);
  useEffect(() => {
    if (first.current) { first.current = false; return; }
    if (cameFromHistory) { cameFromHistory = false; return; }
    if (window.location.hash) return;
    window.scrollTo({ top: 0, left: 0, behavior: "instant" as ScrollBehavior });
  }, [path]);
  return null;
}
