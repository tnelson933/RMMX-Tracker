import { useEffect, useState, type ReactNode } from "react";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription,
  AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { buttonVariants } from "@/components/ui/button";

/**
 * A styled replacement for window.confirm: `if (!(await confirmAction({...}))) return;`
 * One <ConfirmHost /> is mounted in App. Cancel has focus first, so Enter never
 * deletes by accident.
 */
export type ConfirmOptions = {
  title: string;
  description?: ReactNode;
  confirmLabel?: string;
  cancelLabel?: string;
  /** Red confirm button, for deleting or removing something. */
  destructive?: boolean;
};

type Pending = ConfirmOptions & { resolve: (ok: boolean) => void };
let show: ((p: Pending) => void) | null = null;

export function confirmAction(opts: ConfirmOptions): Promise<boolean> {
  // No host mounted (shouldn't happen): fall back to the browser's own box.
  if (!show) return Promise.resolve(window.confirm([opts.title, typeof opts.description === "string" ? opts.description : ""].filter(Boolean).join("\n\n")));
  return new Promise(resolve => show!({ ...opts, resolve }));
}

export function ConfirmHost() {
  const [pending, setPending] = useState<Pending | null>(null);
  const [open, setOpen] = useState(false);

  useEffect(() => {
    show = p => {
      setPending(prev => { prev?.resolve(false); return p; });
      setOpen(true);
    };
    return () => { show = null; };
  }, []);

  const settle = (ok: boolean) => {
    pending?.resolve(ok);
    setPending(p => (p ? { ...p, resolve: () => {} } : p));
    setOpen(false);
  };

  return (
    <AlertDialog open={open} onOpenChange={o => { if (!o) settle(false); }}>
      {pending && (
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{pending.title}</AlertDialogTitle>
            {pending.description && (
              <AlertDialogDescription className="whitespace-pre-line">{pending.description}</AlertDialogDescription>
            )}
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel onClick={() => settle(false)}>{pending.cancelLabel ?? "Cancel"}</AlertDialogCancel>
            <AlertDialogAction
              className={pending.destructive ? buttonVariants({ variant: "destructive" }) : undefined}
              onClick={() => settle(true)}
            >
              {pending.confirmLabel ?? "Continue"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      )}
    </AlertDialog>
  );
}
