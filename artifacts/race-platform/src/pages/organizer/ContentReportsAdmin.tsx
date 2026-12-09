import { useState } from "react";
import { confirmAction } from "@/components/ConfirmHost";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useAuth } from "@/contexts/AuthContext";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { useToast } from "@/hooks/use-toast";
import { Flag, ImageOff, Loader2, Lock, VideoOff, X } from "lucide-react";

// RM Roost admin: reports riders send from the app about another rider's
// profile, photos or live video (Apple App Review guideline 1.2). Handle each
// within 24 hours. Super admin only. Server: api-server routes/content-safety.ts.

type Action = "remove_photos" | "make_private" | "end_live" | "dismiss";
interface Report {
  id: number; riderId: number; riderName: string; kind: "profile" | "photo" | "live"; reason: string; details: string | null;
  status: "open" | "resolved" | "dismissed"; action: Action | null; createdAt: string; resolvedAt: string | null;
  reporterEmail: string | null; bio: string | null; sponsors: string | null; avatarUrl: string | null; coverUrl: string | null;
  visibility: "public" | "private"; live: boolean;
}

async function getJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, { credentials: "include", cache: "no-store", ...init, headers: { "Content-Type": "application/json", ...(init?.headers ?? {}) } });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error ?? "Something went wrong. Try again.");
  return body as T;
}

const KIND_LABEL: Record<Report["kind"], string> = { profile: "Profile", photo: "Photos", live: "Live video" };
const ACTION_LABEL: Record<Action, string> = {
  remove_photos: "Photos removed", make_private: "Made private", end_live: "Live video ended", dismiss: "Dismissed",
};
const when = (iso: string) => new Date(iso).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
const hoursOld = (iso: string) => (Date.now() - new Date(iso).getTime()) / 3_600_000;

export default function ContentReportsAdmin() {
  const { user } = useAuth();
  const { toast } = useToast();
  const qc = useQueryClient();
  const isAdmin = user?.role === "super_admin";
  const { data, isLoading, error } = useQuery<{ open: Report[]; handled: Report[] }>({
    queryKey: ["content-reports"], queryFn: () => getJson("/api/admin/content-reports"), enabled: isAdmin, refetchInterval: 60_000,
  });
  const [busy, setBusy] = useState<string | null>(null);

  if (!isAdmin) return <div className="p-8 text-muted-foreground">Only RM Roost admins can review reports.</div>;

  const act = async (r: Report, action: Action) => {
    if (action !== "dismiss" && !(await confirmAction({ title: `${ACTION_LABEL[action]} for ${r.riderName}?`, description: "This can't be undone from here.", confirmLabel: ACTION_LABEL[action], destructive: true }))) return;
    setBusy(`${r.id}:${action}`);
    try {
      const out = await getJson<{ closed: number; note: string | null }>(`/api/admin/content-reports/${r.id}/resolve`, { method: "POST", body: JSON.stringify({ action }) });
      toast({ title: ACTION_LABEL[action], description: out.note ?? (out.closed > 1 ? `${out.closed} reports on ${r.riderName} closed.` : undefined) });
      await qc.invalidateQueries({ queryKey: ["content-reports"] });
    } catch (e) {
      toast({ title: "Couldn't save", description: (e as Error).message, variant: "destructive" });
    } finally {
      setBusy(null);
    }
  };

  const btn = (r: Report, action: Action, label: string, Icon: typeof X, variant: "outline" | "destructive" = "outline") => (
    <Button size="sm" variant={variant} disabled={busy !== null} onClick={() => { void act(r, action); }}>
      {busy === `${r.id}:${action}` ? <Loader2 className="animate-spin" size={14} /> : <Icon size={14} />} {label}
    </Button>
  );

  return (
    <div className="space-y-6 max-w-5xl">
      <div>
        <h1 className="text-3xl font-heading font-bold uppercase tracking-tight flex items-center gap-2"><Flag className="text-primary" /> Reports</h1>
        <p className="text-muted-foreground mt-1">
          Riders report a profile, photos or live video from the app. Apple requires reports to be acted on within 24 hours: remove what breaks the community rules, or dismiss the report. Every open report on the same rider and kind closes together.
        </p>
      </div>

      {isLoading ? <Loader2 className="animate-spin text-muted-foreground" /> : null}
      {error ? <p className="text-destructive">{(error as Error).message}</p> : null}

      <section className="space-y-3">
        <h2 className="font-heading text-xl uppercase">Open ({data?.open.length ?? 0})</h2>
        {data && data.open.length === 0 ? <p className="text-muted-foreground">No open reports.</p> : null}
        {data?.open.map(r => (
          <Card key={r.id} className={hoursOld(r.createdAt) > 18 ? "border-destructive" : undefined}>
            <CardContent className="p-4 space-y-3">
              <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
                <a className="font-semibold text-lg hover:underline" href={`/racer/${r.riderId}`} target="_blank" rel="noreferrer">{r.riderName}</a>
                <span className="text-xs rounded-full border px-2 py-0.5">{KIND_LABEL[r.kind]}</span>
                <span className="text-xs text-muted-foreground">{r.visibility === "private" ? "Private profile" : "Public profile"}{r.live ? " · live now" : ""}</span>
                <span className={`ml-auto text-xs ${hoursOld(r.createdAt) > 18 ? "text-destructive font-semibold" : "text-muted-foreground"}`}>
                  Reported {when(r.createdAt)}
                </span>
              </div>
              <div className="text-sm">
                <span className="font-medium">{r.reason}</span>
                {r.details ? <p className="mt-1 whitespace-pre-wrap text-muted-foreground">"{r.details}"</p> : null}
                {r.reporterEmail ? <p className="mt-1 text-xs text-muted-foreground">From {r.reporterEmail}</p> : null}
              </div>
              <div className="flex gap-3 items-start">
                {r.avatarUrl ? <img src={r.avatarUrl} loading="lazy" decoding="async" alt="Headshot" className="h-20 w-20 rounded-full object-cover border" /> : null}
                {r.coverUrl ? <img src={r.coverUrl} loading="lazy" decoding="async" alt="Background" className="h-20 w-36 rounded object-cover border" /> : null}
                <div className="text-sm text-muted-foreground min-w-0">
                  {r.bio ? <p className="whitespace-pre-wrap">{r.bio}</p> : <p className="italic">No bio</p>}
                  {r.sponsors ? <p className="mt-1">Sponsors: {r.sponsors}</p> : null}
                </div>
              </div>
              <div className="flex flex-wrap gap-2">
                {(r.avatarUrl || r.coverUrl) ? btn(r, "remove_photos", "Remove photos", ImageOff, "destructive") : null}
                {r.visibility === "public" ? btn(r, "make_private", "Make profile private", Lock, "destructive") : null}
                {r.live ? btn(r, "end_live", "End live video", VideoOff, "destructive") : null}
                {btn(r, "dismiss", "Dismiss", X)}
              </div>
            </CardContent>
          </Card>
        ))}
      </section>

      {data && data.handled.length > 0 ? (
        <section className="space-y-2">
          <h2 className="font-heading text-xl uppercase">Handled</h2>
          <div className="rounded-md border divide-y text-sm">
            {data.handled.map(r => (
              <div key={r.id} className="flex flex-wrap gap-x-3 px-3 py-2">
                <span className="font-medium">{r.riderName}</span>
                <span className="text-muted-foreground">{KIND_LABEL[r.kind]} · {r.reason}</span>
                <span className="ml-auto text-muted-foreground">{r.action ? ACTION_LABEL[r.action] : r.status} {r.resolvedAt ? `· ${when(r.resolvedAt)}` : ""}</span>
              </div>
            ))}
          </div>
        </section>
      ) : null}
    </div>
  );
}
