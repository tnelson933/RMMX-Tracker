import { useEffect, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useAuth } from "@/contexts/AuthContext";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { useToast } from "@/hooks/use-toast";
import { Inbox, Loader2, Mail, MapPin, Phone, Save } from "lucide-react";

// RM Roost admin: people who sent the public "Run your races on RM Roost" form
// (/organizers). Follow up about the software and buying hardware, then mark
// them Contacted or Closed. Super admin only. Server: api-server routes/organizer-inquiries.ts.

type Status = "new" | "contacted" | "closed";
export interface Inquiry {
  id: number; name: string; email: string; phone: string | null; clubName: string; state: string;
  ridersPerEvent: string | null; eventsPerYear: string | null; message: string;
  status: Status; notes: string | null; createdAt: string; updatedAt: string | null;
}

export const INQUIRIES_KEY = ["organizer-inquiries"];

async function getJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, { credentials: "include", cache: "no-store", ...init, headers: { "Content-Type": "application/json", ...(init?.headers ?? {}) } });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error ?? "Something went wrong. Try again.");
  return body as T;
}

const STATUS: Record<Status, { label: string; cls: string }> = {
  new: { label: "New", cls: "bg-primary text-white" },
  contacted: { label: "Contacted", cls: "bg-[#FFF3CD] text-[#6B4E00]" },
  closed: { label: "Closed", cls: "bg-[#E6E6E6] text-[#444]" },
};
const when = (iso: string) => new Date(iso).toLocaleString("en-US", { month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" });

function InquiryCard({ q, onSaved }: { q: Inquiry; onSaved: (updated: Inquiry) => Promise<void> }) {
  const { toast } = useToast();
  const [notes, setNotes] = useState(q.notes ?? "");
  const [busy, setBusy] = useState<string | null>(null);
  useEffect(() => { setNotes(q.notes ?? ""); }, [q.notes]);
  const dirty = notes.trim() !== (q.notes ?? "");

  const save = async (patch: { status?: Status; notes?: string }, what: string) => {
    setBusy(what);
    try {
      const out = await getJson<{ inquiry: Inquiry }>(`/api/admin/organizer-inquiries/${q.id}`, { method: "PATCH", body: JSON.stringify(patch) });
      await onSaved(out.inquiry);
      toast({ title: what === "notes" ? "Notes saved" : `Marked ${STATUS[patch.status!].label}` });
    } catch (e) {
      toast({ title: "Couldn't save", description: (e as Error).message, variant: "destructive" });
    } finally {
      setBusy(null);
    }
  };

  const size = [q.ridersPerEvent && `${q.ridersPerEvent} riders per event`, q.eventsPerYear && `${q.eventsPerYear} events a year`].filter(Boolean).join(" · ");

  return (
    <article className={`rounded-lg border bg-card p-4 sm:p-5 ${q.status === "new" ? "border-primary/60" : "border-border"}`}>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h3 className="font-heading font-bold uppercase text-lg leading-tight">{q.clubName}</h3>
          <div className="text-sm text-muted-foreground flex items-center gap-1 mt-0.5"><MapPin size={13} aria-hidden /> {q.state} · Sent {when(q.createdAt)}</div>
        </div>
        <span className={`rounded-full px-2.5 py-0.5 text-xs font-semibold uppercase tracking-wide ${STATUS[q.status].cls}`}>{STATUS[q.status].label}</span>
      </div>

      <div className="mt-3 flex flex-wrap gap-x-5 gap-y-1 text-sm">
        <span className="font-medium">{q.name}</span>
        <a href={`mailto:${q.email}`} className="text-primary hover:underline inline-flex items-center gap-1"><Mail size={13} aria-hidden /> {q.email}</a>
        {q.phone && <a href={`tel:${q.phone}`} className="text-primary hover:underline inline-flex items-center gap-1"><Phone size={13} aria-hidden /> {q.phone}</a>}
      </div>
      {size && <div className="text-sm text-muted-foreground mt-1">{size}</div>}
      <p className="mt-3 text-sm whitespace-pre-wrap break-words rounded-md bg-muted/50 p-3">{q.message}</p>

      <div className="mt-3 space-y-2">
        <label htmlFor={`notes-${q.id}`} className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">Follow-up notes</label>
        <Textarea id={`notes-${q.id}`} rows={2} value={notes} onChange={e => setNotes(e.target.value)} maxLength={4000}
          placeholder="Who called, what they need (software, transponders, loops, reader), quote sent…" />
      </div>
      <div className="mt-3 flex flex-wrap items-center gap-2">
        <Button size="sm" disabled={!dirty || busy !== null} onClick={() => { void save({ notes }, "notes"); }}>
          {busy === "notes" ? <Loader2 className="animate-spin" size={14} /> : <Save size={14} />} Save notes
        </Button>
        <span className="text-xs text-muted-foreground ml-1">Status:</span>
        {(["new", "contacted", "closed"] as Status[]).map(s => (
          <Button key={s} size="sm" variant={q.status === s ? "default" : "outline"} aria-pressed={q.status === s}
            disabled={busy !== null} onClick={() => { if (q.status !== s) void save({ status: s }, s); }}>
            {busy === s ? <Loader2 className="animate-spin" size={14} /> : null} {STATUS[s].label}
          </Button>
        ))}
        {q.updatedAt && <span className="text-xs text-muted-foreground ml-auto">Updated {when(q.updatedAt)}</span>}
      </div>
    </article>
  );
}

export default function OrganizerInquiriesAdmin() {
  const { user } = useAuth();
  const qc = useQueryClient();
  const isAdmin = user?.role === "super_admin";
  const [filter, setFilter] = useState<Status | "all">("all");
  const { data, isLoading, error } = useQuery<{ inquiries: Inquiry[]; newCount: number }>({
    queryKey: INQUIRIES_KEY, queryFn: () => getJson("/api/admin/organizer-inquiries"), enabled: isAdmin, refetchInterval: 120_000,
  });

  if (!isAdmin) return <div className="p-8 text-muted-foreground">Only RM Roost admins can see organizer inquiries.</div>;

  const all = data?.inquiries ?? [];
  const shown = filter === "all" ? all : all.filter(q => q.status === filter);
  const counts = { all: all.length, new: 0, contacted: 0, closed: 0 } as Record<Status | "all", number>;
  for (const q of all) counts[q.status]++;
  const refresh = async (updated: Inquiry) => {
    // Show the saved row at once, then refetch the list and the sidebar count.
    qc.setQueryData<{ inquiries: Inquiry[]; newCount: number }>(INQUIRIES_KEY, old => {
      if (!old) return old;
      const inquiries = old.inquiries.map(x => (x.id === updated.id ? updated : x));
      return { inquiries, newCount: inquiries.filter(x => x.status === "new").length };
    });
    await qc.invalidateQueries({ queryKey: INQUIRIES_KEY });
    await qc.invalidateQueries({ queryKey: ["organizer-inquiries-new-count"] });
  };

  return (
    <div className="space-y-6 max-w-5xl">
      <div>
        <h1 className="text-3xl font-heading font-bold uppercase tracking-tight flex items-center gap-2"><Inbox className="text-primary" /> Organizer Inquiries</h1>
        <p className="text-muted-foreground mt-1">
          Clubs and tracks that sent the "Run your races on RM Roost" form on the website. Reach out about the software and timing hardware, keep notes here, and mark each one Contacted or Closed.
        </p>
      </div>

      <div className="flex flex-wrap gap-2" role="group" aria-label="Filter by status">
        {(["all", "new", "contacted", "closed"] as const).map(f => (
          <Button key={f} size="sm" variant={filter === f ? "default" : "outline"} aria-pressed={filter === f} onClick={() => setFilter(f)}>
            {f === "all" ? "All" : STATUS[f].label} ({counts[f]})
          </Button>
        ))}
      </div>

      {isLoading ? <Loader2 className="animate-spin text-muted-foreground" /> : null}
      {error ? <p className="text-destructive">{(error as Error).message}</p> : null}
      {!isLoading && !error && shown.length === 0 && (
        <p className="text-muted-foreground">{filter === "all" ? "No inquiries yet. They'll show up here when someone sends the form at /organizers." : `No ${STATUS[filter as Status].label.toLowerCase()} inquiries.`}</p>
      )}

      <div className="space-y-4">
        {shown.map(q => <InquiryCard key={q.id} q={q} onSaved={refresh} />)}
      </div>
    </div>
  );
}
