import type { ReactNode } from "react";

/**
 * A page-level state that isn't content: not found, couldn't load, nothing
 * linked yet. One clear heading, a sentence on why and what to do, then actions.
 */
export function StatusPanel({ title, children, actions, role }: {
  title: string;
  children?: ReactNode;
  actions?: ReactNode;
  role?: "alert" | "status";
}) {
  return (
    <div className="px-6 py-16 sm:py-20 max-w-xl mx-auto text-center" role={role}>
      <h2 className="rise-in font-heading font-extrabold uppercase text-2xl sm:text-[28px] leading-tight">{title}</h2>
      {children && (
        <p className="rise-in text-muted-foreground mt-3" style={{ animationDelay: "80ms" }}>{children}</p>
      )}
      {actions && (
        <div className="rise-in mt-7 flex flex-col sm:flex-row justify-center gap-3" style={{ animationDelay: "140ms" }}>{actions}</div>
      )}
    </div>
  );
}
