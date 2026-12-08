/**
 * Loading placeholders shaped like the page that is coming, so the layout
 * appears at once instead of a "Loading…" line (feels faster than a spinner).
 * Shimmer stops when the device asks for reduced motion.
 */
import { cn } from "@/lib/utils";

function Bar({ className }: { className?: string }) {
  return <div className={cn("animate-pulse motion-reduce:animate-none rounded-md bg-muted", className)} />;
}

/** Heading, a row of stat tiles and a list: the shape of most organizer pages. */
export function PageSkeleton({ tiles = 3, rows = 5, className }: { tiles?: number; rows?: number; className?: string }) {
  return (
    <div className={cn("space-y-6 p-4 md:p-8", className)} role="status" aria-label="Loading">
      <div className="space-y-2">
        <Bar className="h-8 w-56" />
        <Bar className="h-4 w-80 max-w-full" />
      </div>
      {tiles > 0 && (
        <div className={cn("grid gap-4", tiles >= 4 ? "grid-cols-2 md:grid-cols-4" : "grid-cols-1 sm:grid-cols-3")}>
          {Array.from({ length: tiles }, (_, i) => <Bar key={i} className="h-24 rounded-xl" />)}
        </div>
      )}
      <ListSkeleton rows={rows} />
    </div>
  );
}

/** Stacked rows, e.g. a list of riders or events. */
export function ListSkeleton({ rows = 5, rowClassName }: { rows?: number; rowClassName?: string }) {
  return (
    <div className="space-y-3">
      {Array.from({ length: rows }, (_, i) => <Bar key={i} className={cn("h-14 rounded-lg", rowClassName)} />)}
    </div>
  );
}

/** Rows for inside an existing <tbody>. */
export function TableRowsSkeleton({ rows = 6, cols }: { rows?: number; cols: number }) {
  return (
    <>
      {Array.from({ length: rows }, (_, r) => (
        <tr key={r} className="border-b">
          {Array.from({ length: cols }, (_, c) => (
            <td key={c} className="p-3"><Bar className={cn("h-4", c === 0 ? "w-3/4" : "w-1/2")} /></td>
          ))}
        </tr>
      ))}
    </>
  );
}
