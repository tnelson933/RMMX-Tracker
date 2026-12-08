/**
 * Crossfades between two icons with a short blur + scale, instead of a hard
 * swap (copy → check, mute → unmute). `swapKey` decides which child is shown;
 * change it and the old icon blurs out while the new one blurs in.
 * Plain swap when the device asks for reduced motion.
 */
import { AnimatePresence, motion, useReducedMotion } from "framer-motion";
import type { ReactNode } from "react";

export function IconSwap({ swapKey, children, className }: { swapKey: string | number | boolean; children: ReactNode; className?: string }) {
  const reduce = useReducedMotion();
  if (reduce) return <span className={`inline-flex ${className ?? ""}`}>{children}</span>;
  return (
    <span className={`relative inline-grid place-items-center ${className ?? ""}`}>
      <AnimatePresence mode="popLayout" initial={false}>
        <motion.span
          key={String(swapKey)}
          className="inline-flex [grid-area:1/1]"
          initial={{ opacity: 0, scale: 0.6, filter: "blur(4px)" }}
          animate={{ opacity: 1, scale: 1, filter: "blur(0px)" }}
          exit={{ opacity: 0, scale: 0.6, filter: "blur(4px)" }}
          transition={{ duration: 0.18, ease: [0.2, 0.8, 0.2, 1] }}
        >
          {children}
        </motion.span>
      </AnimatePresence>
    </span>
  );
}
