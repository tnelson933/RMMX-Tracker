/**
 * Hick's law for long settings forms: rarely changed options sit in a
 * collapsed section. The header lists what's switched on inside, so nothing
 * that affects the event is ever hidden from view.
 */
import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { ChevronDown } from "lucide-react";

export function AdvancedSection({ title, active, children, defaultOpen = false }: {
  title: string;
  /** Short labels for settings that are on, shown while collapsed (omit for no summary). */
  active?: string[];
  children: ReactNode;
  defaultOpen?: boolean;
}) {
  const [open, setOpen] = useState(defaultOpen);
  const body = useRef<HTMLDivElement>(null);
  // A field inside that fails validation opens the section, so the error is seen.
  useLayoutEffect(() => {
    if (!open && body.current?.querySelector('[aria-invalid="true"]')) setOpen(true);
  });
  if (children === false || children == null) return null;
  return (
    <div className="rounded-md border">
      <button
        type="button"
        onClick={() => setOpen(o => !o)}
        aria-expanded={open}
        className="flex w-full items-center gap-2 px-3 py-2.5 text-left hover:bg-muted/40 transition-colors"
      >
        <span className="text-xs font-bold uppercase tracking-widest text-muted-foreground">{title}</span>
        {!open && active && (
          <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground/80">
            {active.length ? `On: ${active.join(", ")}` : "Off"}
          </span>
        )}
        <ChevronDown size={14} className={`ml-auto shrink-0 text-muted-foreground transition-transform duration-200 motion-reduce:transition-none ${open ? "rotate-180" : ""}`} />
      </button>
      {/* Kept mounted while closed so the form keeps every field registered. */}
      <div ref={body} hidden={!open} className="space-y-4 border-t px-3 py-3">
        {children}
      </div>
    </div>
  );
}
