import { useMemo, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { parsePackingList } from "@workspace/race-day-engine/trackr-registry";
import { useAuth } from "@/contexts/AuthContext";
import { TransponderCamera } from "@/components/organizer/TransponderCamera";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useToast } from "@/hooks/use-toast";
import { Camera, Loader2, Radio, ShieldCheck, Upload, UserPlus, X } from "lucide-react";

// RM Roost admin: the RM TrackR registry. RM Roost only times the RM TrackR
// transponders and readers listed here (units RM sold). Super admin only.

interface Summary {
  transponders: { total: number; inStock: number; sold: number; retired: number; rental: number };
  readers: { total: number; retired: number };
  waitingForReview: number;
}
interface Sighting {
  id: number; machineId: string; status: "pending" | "rejected"; reads: number; seenAtLabel: string | null;
  firstSeenAt: string; lastSeenAt: string; clubName: string | null; clubEmail: string | null; clubPhone: string | null;
  organizers: Array<{ name: string; email: string }>;
}
interface AccessRow { id: number; name: string; email: string; superAdmin: boolean }
interface TransponderRow {
  id: number; transponderNumber: string; status: "in_stock" | "sold" | "retired";
  clubId: number | null; clubName: string | null; batch: string | null; notes: string | null; createdAt: string;
  rider: { riderId: number; name: string } | null;
}
interface ReaderRow {
  id: number; machineId: string; label: string | null; status: "active" | "retired"; notes: string | null;
  lastSeenAt: string | null; lastClubName: string | null; createdAt: string;
}
interface Club { id: number; name: string }

async function getJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, { credentials: "include", ...init, headers: { "Content-Type": "application/json", ...(init?.headers ?? {}) } });
  if (res.status === 204) return undefined as T;
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error ?? "Something went wrong. Try again.");
  return body as T;
}

const STATUS_LABEL: Record<TransponderRow["status"], string> = { in_stock: "In stock", sold: "Sold", retired: "Retired" };
const STATUS_TONE: Record<TransponderRow["status"], string> = {
  in_stock: "bg-blue-50 text-blue-700 border-blue-200",
  sold: "bg-emerald-50 text-emerald-700 border-emerald-200",
  retired: "bg-zinc-100 text-zinc-600 border-zinc-300",
};
const selectClass = "h-9 rounded-md border border-input bg-background px-2 text-sm";

/** A packing list file as text: CSV/TXT as is, Excel through the xlsx library. */
async function fileText(file: File): Promise<string> {
  if (/\.(xlsx|xls)$/i.test(file.name)) {
    const XLSX = await import("xlsx");
    const wb = XLSX.read(await file.arrayBuffer(), { type: "array" });
    return wb.SheetNames.map((n) => XLSX.utils.sheet_to_csv(wb.Sheets[n])).join("\n");
  }
  return file.text();
}

/** Photos and PDFs go to the AI number reader; spreadsheets and text are read here. */
const AI_FILE = /\.(jpe?g|png|webp|gif|heic|heif|pdf)$/i;
const isAiFile = (f: File) => AI_FILE.test(f.name) || f.type.startsWith("image/") || f.type === "application/pdf";

/**
 * Shrink a phone photo before sending it (the long side to 2400 px, JPEG):
 * plenty for reading printed IDs, and far smaller than the original.
 */
async function photoForReading(file: File): Promise<Blob> {
  if (file.type === "application/pdf" || /\.pdf$/i.test(file.name)) return file;
  let bitmap: ImageBitmap;
  try { bitmap = await createImageBitmap(file); }
  catch { throw new Error(`${file.name} couldn't be opened here. On an iPhone, share the photo as a JPEG (or set Camera → Formats → Most Compatible), then try again.`); }
  const scale = Math.min(1, 2400 / Math.max(bitmap.width, bitmap.height));
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(bitmap.width * scale);
  canvas.height = Math.round(bitmap.height * scale);
  canvas.getContext("2d")!.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close();
  return await new Promise<Blob>((resolve, reject) => canvas.toBlob((b) => (b ? resolve(b) : reject(new Error(`${file.name} couldn't be prepared.`))), "image/jpeg", 0.9));
}

interface ReadNumber { number: string; confidence: "clear" | "unsure"; alreadyRegistered: boolean; files: string[]; checked: boolean }
interface PhotoReview { items: ReadNumber[]; notes: Array<{ file: string; text: string }>; failed: Array<{ file: string; error: string }> }

/** Super admins, and people a super admin gave registry access. */
export function canManageRegistry(user: { role?: string; permissions?: string[] | null } | null | undefined): boolean {
  return user?.role === "super_admin" || !!user?.permissions?.includes("trackr_registry");
}

export default function TrackrRegistryAdmin() {
  const { user } = useAuth();
  if (!canManageRegistry(user as any)) return <div className="p-8 text-muted-foreground">Only RM Roost admins can open the RM TrackR registry.</div>;
  return <RegistryPage superAdmin={user?.role === "super_admin"} />;
}

function RegistryPage({ superAdmin }: { superAdmin: boolean }) {
  const qc = useQueryClient();
  const { data: summary } = useQuery<Summary>({ queryKey: ["trackr-summary"], queryFn: () => getJson("/api/admin/trackr-registry/summary") });
  const refresh = () => {
    qc.invalidateQueries({ queryKey: ["trackr-summary"] });
    qc.invalidateQueries({ queryKey: ["trackr-transponders"] });
    qc.invalidateQueries({ queryKey: ["trackr-readers"] });
    qc.invalidateQueries({ queryKey: ["trackr-sightings"] });
  };
  const startTab = new URLSearchParams(window.location.search).get("tab") === "readers" ? "readers" : "transponders";

  return (
    <div className="space-y-6 max-w-6xl">
      <div>
        <h1 className="text-3xl font-heading font-bold uppercase tracking-tight flex items-center gap-2"><ShieldCheck className="text-primary" /> RM TrackR Registry</h1>
        <p className="text-muted-foreground mt-1">
          RM Roost only times the RM TrackR transponders and readers listed here. A number that isn't here can't be added to a rider,
          and a crossing from it isn't timed: the organizer sees an alert instead. Only RM Roost admins can change this list.
        </p>
      </div>

      <div className="grid gap-3 sm:grid-cols-4">
        <Stat label="Transponders" value={summary?.transponders.total} />
        <Stat label="In stock / sold" value={summary ? `${summary.transponders.inStock} / ${summary.transponders.sold}` : undefined} />
        <Stat label="In rental pools" value={summary?.transponders.rental} />
        <Stat label="Readers" value={summary ? summary.readers.total - summary.readers.retired : undefined} />
      </div>

      {summary && summary.waitingForReview > 0 && (
        <p className="rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-900">
          {summary.waitingForReview} reader{summary.waitingForReview === 1 ? " is" : "s are"} waiting for review on the Readers tab.
        </p>
      )}

      <Tabs defaultValue={startTab}>
        <TabsList>
          <TabsTrigger value="transponders">Transponders</TabsTrigger>
          <TabsTrigger value="readers">Readers{summary?.waitingForReview ? ` (${summary.waitingForReview} to review)` : ""}</TabsTrigger>
          {superAdmin && <TabsTrigger value="access">Who can manage</TabsTrigger>}
        </TabsList>
        <TabsContent value="transponders" className="space-y-6 mt-4">
          <ImportCard onDone={refresh} />
          <TransponderList onChange={refresh} />
        </TabsContent>
        <TabsContent value="readers" className="space-y-6 mt-4">
          <ReviewList onChange={refresh} />
          <Readers onChange={refresh} />
        </TabsContent>
        {superAdmin && (
          <TabsContent value="access" className="space-y-6 mt-4">
            <AccessCard />
          </TabsContent>
        )}
      </Tabs>
    </div>
  );
}

function Stat({ label, value }: { label: string; value: number | string | undefined }) {
  return (
    <div className="rounded-lg border bg-card px-4 py-3">
      <div className="text-xs uppercase tracking-wide text-muted-foreground">{label}</div>
      <div className="text-2xl font-heading font-bold">{value ?? "–"}</div>
    </div>
  );
}

function ImportCard({ onDone }: { onDone: () => void }) {
  const { toast } = useToast();
  const [text, setText] = useState("");
  const [batch, setBatch] = useState("");
  const [status, setStatus] = useState<"in_stock" | "sold">("in_stock");
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ added: number; alreadyRegistered: number; invalid: string[] } | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const preview = useMemo(() => parsePackingList(text), [text]);
  const [reading, setReading] = useState<string | null>(null);
  const [review, setReview] = useState<PhotoReview | null>(null);

  // Photos of the units or PDF lists: the AI reads the numbers, one file at a
  // time; they're shown for checking and only go into the list when ticked.
  // Photos (uploaded or from the camera) and PDFs are read one at a time, in
  // order; each result is merged into the check box as soon as it's back.
  const queue = useRef<File[]>([]);
  const running = useRef(false);
  const [pending, setPending] = useState(0);
  const [cameraOpen, setCameraOpen] = useState(false);

  const merge = (file: File, j: { found: Array<{ number: string; confidence: "clear" | "unsure"; alreadyRegistered: boolean }>; notes?: string } | null, error?: string) =>
    setReview((prev) => {
      const next: PhotoReview = prev ? { items: prev.items.map((x) => ({ ...x, files: [...x.files] })), notes: [...prev.notes], failed: [...prev.failed] } : { items: [], notes: [], failed: [] };
      if (error) { next.failed.push({ file: file.name, error }); return next; }
      for (const f of j!.found) {
        const have = next.items.find((x) => x.number === f.number);
        if (have) { if (!have.files.includes(file.name)) have.files.push(file.name); if (f.confidence === "unsure") have.confidence = "unsure"; continue; }
        next.items.push({ ...f, files: [file.name], checked: !f.alreadyRegistered });
      }
      if (j!.notes) next.notes.push({ file: file.name, text: j!.notes });
      return next;
    });

  const drain = async () => {
    if (running.current) return;
    running.current = true;
    while (queue.current.length > 0) {
      const file = queue.current.shift()!;
      setReading(`Reading ${file.name}… (about 10 to 20 seconds)`);
      try {
        const body = await photoForReading(file);
        const type = body.type || (/\.pdf$/i.test(file.name) ? "application/pdf" : "image/jpeg");
        const res = await fetch("/api/admin/trackr-registry/transponders/read-file", { method: "POST", credentials: "include", headers: { "Content-Type": type }, body });
        const j = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(j.error ?? "The number reader couldn't read that file.");
        merge(file, j);
        setBatch((b) => b || (file.name.startsWith("camera-photo") ? `Photos ${new Date().toLocaleDateString()}` : file.name.replace(/\.[^.]+$/, "")));
      } catch (e: any) {
        merge(file, null, e.message);
      }
      setPending(queue.current.length);
    }
    running.current = false;
    setReading(null);
  };

  const readWithAi = (files: File[]) => {
    queue.current.push(...files);
    setPending(queue.current.length);
    void drain();
  };

  const pickFiles = async (list: FileList | null) => {
    const files = list ? [...list] : [];
    if (files.length === 0) return;
    const ai = files.filter(isAiFile);
    const sheets = files.filter((f) => !isAiFile(f));
    for (const file of sheets) {
      try {
        const t = await fileText(file);
        setText((prev) => (prev.trim() ? `${prev}\n${t}` : t));
        if (!batch) setBatch(file.name.replace(/\.[^.]+$/, ""));
      } catch {
        toast({ title: `Couldn't read ${file.name}`, description: "Use a CSV, text, Excel, PDF or photo file.", variant: "destructive" });
      }
    }
    if (ai.length) readWithAi(ai);
  };

  const useChecked = () => {
    if (!review) return;
    const picked = review.items.filter((x) => x.checked).map((x) => x.number);
    setText((prev) => [prev.trim(), ...picked].filter(Boolean).join("\n"));
    setReview(null);
    toast({ title: `${picked.length} number${picked.length === 1 ? "" : "s"} put in the list`, description: "Check the list, then add them to the registry." });
  };
  const toggle = (n: string) => setReview((r) => r && { ...r, items: r.items.map((x) => (x.number === n ? { ...x, checked: !x.checked } : x)) });

  const add = async () => {
    setBusy(true); setResult(null);
    try {
      const r = await getJson<{ added: number; alreadyRegistered: number; invalid: string[] }>("/api/admin/trackr-registry/transponders/import", {
        method: "POST", body: JSON.stringify({ text, batch, status }),
      });
      setResult(r);
      setText("");
      toast({ title: `${r.added} transponder${r.added === 1 ? "" : "s"} added to the registry` });
      onDone();
    } catch (e: any) { toast({ title: "Couldn't add them", description: e.message, variant: "destructive" }); }
    finally { setBusy(false); }
  };

  return (
    <Card>
      <CardHeader className="border-b pb-4"><CardTitle className="font-heading uppercase text-xl">Add a batch</CardTitle></CardHeader>
      <CardContent className="p-6 space-y-4">
        <p className="text-sm text-muted-foreground">Paste the factory packing list, or upload it (CSV, text, Excel or PDF). No packing list? Take photos of the transponders with this computer's camera, or upload them: the AI reads the ID printed on top of each one (it ignores short unit numbers like 120), and you check them before anything is added.</p>
        <div className="space-y-1.5">
          <Label htmlFor="pl-text">Packing list</Label>
          <Textarea id="pl-text" rows={6} placeholder={"1a2b3c\n1a2b3d\n1a2b3e"} value={text} onChange={(e) => setText(e.target.value)} className="font-mono" />
        </div>
        <div className="grid gap-4 sm:grid-cols-3">
          <div className="space-y-1.5">
            <Label htmlFor="pl-batch">Batch name</Label>
            <Input id="pl-batch" placeholder="e.g. December 2026 shipment" value={batch} onChange={(e) => setBatch(e.target.value)} />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="pl-status">Add them as</Label>
            <select id="pl-status" className={`${selectClass} w-full`} value={status} onChange={(e) => setStatus(e.target.value as "in_stock" | "sold")}>
              <option value="in_stock">In stock</option>
              <option value="sold">Sold</option>
            </select>
          </div>
          <div className="space-y-1.5">
            <Label>Or upload files</Label>
            <input ref={fileRef} type="file" multiple accept=".csv,.txt,.tsv,.xlsx,.xls,.pdf,image/*" className="hidden" onChange={(e) => { void pickFiles(e.target.files); e.target.value = ""; }} />
            <div className="flex gap-2">
              <Button type="button" variant="outline" className="flex-1 gap-1.5" onClick={() => fileRef.current?.click()}>
                <Upload size={14} /> Packing list or photos
              </Button>
              <Button type="button" variant="outline" className="gap-1.5" onClick={() => setCameraOpen(true)}>
                <Camera size={14} /> Take a photo
              </Button>
            </div>
            <TransponderCamera open={cameraOpen} onOpenChange={setCameraOpen} onPhoto={(f) => readWithAi([f])} />
          </div>
        </div>
        {reading && <p className="text-sm text-muted-foreground flex items-center gap-1.5"><Loader2 size={14} className="animate-spin" /> {reading}{pending > 0 ? ` ${pending} more waiting.` : ""}</p>}
        {review && (
          <div className="rounded-lg border border-blue-200 bg-blue-50/60 p-4 space-y-3 text-sm">
            <p className="font-semibold">Numbers read from your files: check each one against the transponder</p>
            {review.items.length === 0 ? <p>No RM TrackR numbers could be read.</p> : (
              <div className="grid gap-1.5 sm:grid-cols-2 lg:grid-cols-3">
                {review.items.map((x) => (
                  <label key={x.number} className={`flex items-center gap-2 rounded-md border bg-background px-2 py-1.5 ${x.confidence === "unsure" ? "border-amber-400" : ""} ${x.alreadyRegistered ? "opacity-60" : ""}`}>
                    <input type="checkbox" checked={x.checked} onChange={() => toggle(x.number)} aria-label={`Use ${x.number}`} />
                    <span className="font-mono font-semibold">{x.number}</span>
                    {x.confidence === "unsure" && <span className="text-xs text-amber-800">check this one</span>}
                    {x.alreadyRegistered && <span className="text-xs text-muted-foreground">already registered</span>}
                  </label>
                ))}
              </div>
            )}
            {review.notes.map((n, i) => <p key={i} className="text-muted-foreground"><span className="font-semibold">{n.file}:</span> {n.text}</p>)}
            {review.failed.map((f, i) => <p key={i} className="text-red-700"><span className="font-semibold">{f.file}:</span> {f.error}</p>)}
            <div className="flex flex-wrap gap-2">
              <Button size="sm" disabled={!review.items.some((x) => x.checked)} onClick={useChecked}>Put {review.items.filter((x) => x.checked).length} in the list</Button>
              <Button size="sm" variant="outline" onClick={() => setCameraOpen(true)}><Camera size={14} className="mr-1" /> Take more photos</Button>
              <Button size="sm" variant="outline" onClick={() => fileRef.current?.click()}><Upload size={14} className="mr-1" /> Upload more</Button>
              <Button size="sm" variant="ghost" onClick={() => setReview(null)}>Discard</Button>
            </div>
          </div>
        )}
        {text.trim() && (
          <p className="text-sm">
            <span className="font-semibold">{preview.numbers.length}</span> RM TrackR number{preview.numbers.length === 1 ? "" : "s"} found
            {preview.invalid.length > 0 && <span className="text-amber-800"> · {preview.invalid.length} skipped: {preview.invalid.slice(0, 8).join(", ")}{preview.invalid.length > 8 ? "…" : ""}</span>}
          </p>
        )}
        <Button onClick={add} disabled={busy || preview.numbers.length === 0} className="font-heading uppercase">
          {busy && <Loader2 size={14} className="mr-1.5 animate-spin" />}Add {preview.numbers.length || ""} to the registry
        </Button>
        {result && (
          <div className="rounded-md border border-emerald-200 bg-emerald-50 px-3 py-2 text-sm text-emerald-800">
            Added {result.added}. {result.alreadyRegistered > 0 && `${result.alreadyRegistered} were already registered. `}
            {result.invalid.length > 0 && `Skipped (not RM TrackR numbers): ${result.invalid.slice(0, 10).join(", ")}${result.invalid.length > 10 ? "…" : ""}`}
          </div>
        )}
      </CardContent>
    </Card>
  );
}

function TransponderList({ onChange }: { onChange: () => void }) {
  const { toast } = useToast();
  const [q, setQ] = useState("");
  const [status, setStatus] = useState("");
  const [poolClub, setPoolClub] = useState<string>("");
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const [busy, setBusy] = useState(false);
  const params = new URLSearchParams({ ...(q.trim() ? { q: q.trim() } : {}), ...(status ? { status } : {}) }).toString();
  const { data: rows, isLoading } = useQuery<TransponderRow[]>({
    queryKey: ["trackr-transponders", params],
    queryFn: () => getJson(`/api/admin/trackr-registry/transponders${params ? `?${params}` : ""}`),
  });
  const { data: clubs } = useQuery<Club[]>({ queryKey: ["trackr-clubs"], queryFn: () => getJson("/api/admin/trackr-registry/clubs") });

  const run = async (fn: () => Promise<unknown>, done: string) => {
    setBusy(true);
    try { await fn(); toast({ title: done }); setSelected(new Set()); onChange(); }
    catch (e: any) { toast({ title: "Couldn't save that", description: e.message, variant: "destructive" }); }
    finally { setBusy(false); }
  };
  const setUnitStatus = (row: TransponderRow, next: TransponderRow["status"]) =>
    run(() => getJson(`/api/admin/trackr-registry/transponders/${row.id}`, { method: "PATCH", body: JSON.stringify({ status: next }) }), `${row.transponderNumber} is now ${STATUS_LABEL[next].toLowerCase()}`);
  const assignPool = () => {
    const numbers = (rows ?? []).filter((r) => selected.has(r.id)).map((r) => r.transponderNumber);
    return run(async () => {
      const r = await getJson<{ added: number; retired: string[]; inOtherPool: string[] }>("/api/admin/trackr-registry/rental-pool", {
        method: "POST", body: JSON.stringify({ clubId: Number(poolClub), numbers }),
      });
      const problems = [...r.retired.map((n) => `${n} is retired`), ...r.inOtherPool.map((n) => `${n} is in another club's pool`)];
      if (problems.length) throw new Error(`${r.added} added. ${problems.join("; ")}.`);
    }, `Added to ${clubs?.find((c) => String(c.id) === poolClub)?.name ?? "the club"}'s rental pool`);
  };
  const toggle = (id: number) => setSelected((s) => { const n = new Set(s); if (n.has(id)) n.delete(id); else n.add(id); return n; });

  return (
    <Card>
      <CardHeader className="border-b pb-4"><CardTitle className="font-heading uppercase text-xl">Transponders</CardTitle></CardHeader>
      <CardContent className="p-6 space-y-4">
        <div className="flex flex-wrap gap-2">
          <Input placeholder="Search number or batch" value={q} onChange={(e) => setQ(e.target.value)} className="max-w-xs" aria-label="Search transponders" />
          <select className={selectClass} value={status} onChange={(e) => setStatus(e.target.value)} aria-label="Filter by status">
            <option value="">All</option>
            <option value="in_stock">In stock</option>
            <option value="sold">Sold</option>
            <option value="rental">In a rental pool</option>
            <option value="retired">Retired</option>
          </select>
        </div>
        {selected.size > 0 && (
          <div className="flex flex-wrap items-center gap-2 rounded-md border bg-muted/40 px-3 py-2 text-sm">
            <span className="font-semibold">{selected.size} selected</span>
            <span className="text-muted-foreground">Add to a club's rental pool:</span>
            <select className={selectClass} value={poolClub} onChange={(e) => setPoolClub(e.target.value)} aria-label="Club for the rental pool">
              <option value="">Choose club…</option>
              {(clubs ?? []).map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
            </select>
            <Button size="sm" disabled={!poolClub || busy} onClick={() => void assignPool()}>Add to pool</Button>
            <Button size="sm" variant="ghost" onClick={() => setSelected(new Set())}>Clear</Button>
          </div>
        )}
        {isLoading ? <Loader2 className="animate-spin" /> : !rows?.length ? (
          <p className="text-sm text-muted-foreground">No transponders yet. Add a batch above.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="text-left text-xs uppercase text-muted-foreground border-b">
                <tr>
                  <th className="py-2 pr-2 w-8"><span className="sr-only">Select</span></th>
                  <th className="py-2 pr-3">Number</th><th className="py-2 pr-3">Status</th><th className="py-2 pr-3">Rental pool</th>
                  <th className="py-2 pr-3">On rider</th><th className="py-2 pr-3">Batch</th><th className="py-2 text-right">Actions</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={r.id} className="border-b last:border-0">
                    <td className="py-2 pr-2"><input type="checkbox" checked={selected.has(r.id)} onChange={() => toggle(r.id)} aria-label={`Select ${r.transponderNumber}`} /></td>
                    <td className="py-2 pr-3 font-mono font-semibold">{r.transponderNumber}</td>
                    <td className="py-2 pr-3"><span className={`rounded-full border px-2 py-0.5 text-xs ${STATUS_TONE[r.status]}`}>{STATUS_LABEL[r.status]}</span></td>
                    <td className="py-2 pr-3">{r.clubName ?? <span className="text-muted-foreground">–</span>}</td>
                    <td className="py-2 pr-3">{r.rider?.name ?? <span className="text-muted-foreground">–</span>}</td>
                    <td className="py-2 pr-3 text-muted-foreground">{r.batch ?? "–"}</td>
                    <td className="py-2 text-right whitespace-nowrap space-x-1">
                      <select className={`${selectClass} h-8`} value={r.status} disabled={busy} onChange={(e) => void setUnitStatus(r, e.target.value as TransponderRow["status"])} aria-label={`Status of ${r.transponderNumber}`}>
                        <option value="in_stock">In stock</option><option value="sold">Sold</option><option value="retired">Retired</option>
                      </select>
                      {r.clubId != null ? (
                        <Button size="sm" variant="outline" disabled={busy} onClick={() => void run(() => getJson(`/api/admin/trackr-registry/rental-pool/${r.id}`, { method: "DELETE" }), `${r.transponderNumber} taken out of ${r.clubName}'s pool`)}>Remove from pool</Button>
                      ) : (
                        <Button size="sm" variant="ghost" disabled={busy} onClick={() => { if (window.confirm(`Delete ${r.transponderNumber} from the registry? Use this only for a number added by mistake. Retire real units instead.`)) void run(() => getJson(`/api/admin/trackr-registry/transponders/${r.id}`, { method: "DELETE" }), `${r.transponderNumber} deleted`); }}>Delete</Button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </CardContent>
    </Card>
  );
}

/** Step-by-step help for finding an RM TrackR reader's machine ID, three ways. */
function MachineIdHelp() {
  const section = "space-y-1.5";
  const heading = "font-semibold text-foreground";
  const steps = "list-decimal pl-5 space-y-1";
  return (
    <details className="rounded-lg border bg-muted/30 p-4 text-sm text-muted-foreground [&_summary]:cursor-pointer">
      <summary className="font-heading uppercase text-foreground">How to find a reader's machine ID</summary>
      <div className="mt-3 space-y-4">
        <div className={section}>
          <p className={heading}>On the RM TrackR reader's screen</p>
          <ol className={steps}>
            <li>Turn the reader on: press both white power buttons and wait for the home page to load.</li>
            <li>Look at the top right of the home page, under <span className="font-medium text-foreground">Machine ID</span>. The ID is shown in green, for example <span className="font-mono text-foreground">U575</span>.</li>
            <li>Type it into the Machine ID box below exactly as shown, then click <span className="font-medium text-foreground">Register reader</span>. Capital or small letters both work.</li>
          </ol>
        </div>
        <div className={section}>
          <p className={heading}>In RM Connect (on a laptop)</p>
          <ol className={steps}>
            <li>Put the laptop and the reader on the same network, and turn the reader on.</li>
            <li>Open RM Connect. If the reader isn't listed, click <span className="font-medium text-foreground">+ Find readers</span> and add it.</li>
            <li>When it connects, the reader's card shows <span className="font-mono text-foreground">ID</span> followed by the machine ID. Until then it says "Waiting for the RM TrackR to identify itself".</li>
          </ol>
        </div>
        <div className={section}>
          <p className={heading}>In the RM Roost desktop app</p>
          <ol className={steps}>
            <li>Turn the reader on and connect it to the same network as the computer.</li>
            <li>Open the desktop app and go to <span className="font-medium text-foreground">Reader Setup</span>. Add the RM TrackR by its IP address if it isn't listed.</li>
            <li>Once it connects, the reader's row shows its address followed by <span className="font-mono text-foreground">ID</span> and the machine ID.</li>
          </ol>
        </div>
        <p>
          Tip: a reader that isn't registered yet but has sent reads appears under <span className="font-medium text-foreground">Readers waiting for review</span> on this tab with its machine ID already filled in. Click Register there instead of typing it.
        </p>
      </div>
    </details>
  );
}

function Readers({ onChange }: { onChange: () => void }) {
  const { toast } = useToast();
  const [machineId, setMachineId] = useState("");
  const [label, setLabel] = useState("");
  const [busy, setBusy] = useState(false);
  const { data: rows, isLoading } = useQuery<ReaderRow[]>({ queryKey: ["trackr-readers"], queryFn: () => getJson("/api/admin/trackr-registry/readers") });

  const run = async (fn: () => Promise<unknown>, done: string) => {
    setBusy(true);
    try { await fn(); toast({ title: done }); onChange(); return true; }
    catch (e: any) { toast({ title: "Couldn't save that", description: e.message, variant: "destructive" }); return false; }
    finally { setBusy(false); }
  };
  const add = async () => {
    const ok = await run(() => getJson("/api/admin/trackr-registry/readers", { method: "POST", body: JSON.stringify({ machineId, label }) }), `Reader ${machineId.trim().toUpperCase()} registered`);
    if (ok) { setMachineId(""); setLabel(""); }
  };

  return (
    <Card>
      <CardHeader className="border-b pb-4"><CardTitle className="font-heading uppercase text-xl flex items-center gap-2"><Radio size={18} /> Readers</CardTitle></CardHeader>
      <CardContent className="p-6 space-y-4">
        <p className="text-sm text-muted-foreground">Register each RM TrackR reader by its machine ID, as RM Connect or the RM Roost desktop app shows it once the reader is connected. A registered reader can move between clubs freely.</p>
        <MachineIdHelp />
        <div className="flex flex-wrap items-end gap-2">
          <div className="space-y-1.5">
            <Label htmlFor="rd-id">Machine ID</Label>
            <Input id="rd-id" value={machineId} onChange={(e) => setMachineId(e.target.value)} className="font-mono w-48" placeholder="e.g. 0F2A11" />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="rd-label">Name (optional)</Label>
            <Input id="rd-label" value={label} onChange={(e) => setLabel(e.target.value)} className="w-56" placeholder="e.g. Demo reader" />
          </div>
          <Button onClick={() => void add()} disabled={busy || !machineId.trim()} className="font-heading uppercase">Register reader</Button>
        </div>
        {isLoading ? <Loader2 className="animate-spin" /> : !rows?.length ? (
          <p className="text-sm text-muted-foreground">No readers registered yet.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="text-left text-xs uppercase text-muted-foreground border-b">
                <tr><th className="py-2 pr-3">Machine ID</th><th className="py-2 pr-3">Name</th><th className="py-2 pr-3">Status</th><th className="py-2 pr-3">Last used</th><th className="py-2 text-right">Actions</th></tr>
              </thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={r.id} className="border-b last:border-0">
                    <td className="py-2 pr-3 font-mono font-semibold">{r.machineId}</td>
                    <td className="py-2 pr-3">{r.label ?? "–"}</td>
                    <td className="py-2 pr-3">{r.status === "active" ? "Active" : <span className="text-muted-foreground">Retired</span>}</td>
                    <td className="py-2 pr-3 text-muted-foreground">{r.lastSeenAt ? `${new Date(r.lastSeenAt).toLocaleString()}${r.lastClubName ? ` · ${r.lastClubName}` : ""}` : "Not yet"}</td>
                    <td className="py-2 text-right whitespace-nowrap space-x-1">
                      <Button size="sm" variant="outline" disabled={busy} onClick={() => void run(() => getJson(`/api/admin/trackr-registry/readers/${r.id}`, { method: "PATCH", body: JSON.stringify({ status: r.status === "active" ? "retired" : "active" }) }), r.status === "active" ? `${r.machineId} retired` : `${r.machineId} active again`)}>
                        {r.status === "active" ? "Retire" : "Make active"}
                      </Button>
                      <Button size="sm" variant="ghost" disabled={busy} onClick={() => { if (window.confirm(`Delete reader ${r.machineId}? Its reads won't be timed.`)) void run(() => getJson(`/api/admin/trackr-registry/readers/${r.id}`, { method: "DELETE" }), `${r.machineId} deleted`); }}>Delete</Button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </CardContent>
    </Card>
  );
}

function ReviewList({ onChange }: { onChange: () => void }) {
  const { toast } = useToast();
  const [busy, setBusy] = useState(false);
  const { data: rows } = useQuery<Sighting[]>({ queryKey: ["trackr-sightings"], queryFn: () => getJson("/api/admin/trackr-registry/sightings"), refetchInterval: 30_000 });
  if (!rows?.length) return null;
  const act = async (fn: () => Promise<unknown>, done: string) => {
    setBusy(true);
    try { await fn(); toast({ title: done }); onChange(); }
    catch (e: any) { toast({ title: "Couldn't save that", description: e.message, variant: "destructive" }); }
    finally { setBusy(false); }
  };
  return (
    <Card className="border-amber-300">
      <CardHeader className="border-b pb-4"><CardTitle className="font-heading uppercase text-xl">Readers waiting for review</CardTitle></CardHeader>
      <CardContent className="p-6 space-y-3">
        <p className="text-sm text-muted-foreground">These RM TrackR readers sent reads but aren't registered, so their reads aren't timed. Contact the club to check it's a reader RM sold, then register or reject it.</p>
        {rows.map((r) => (
          <div key={r.id} className={`rounded-lg border p-3 text-sm ${r.status === "rejected" ? "opacity-60" : ""}`}>
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div className="space-y-0.5">
                <p><span className="font-mono font-semibold">{r.machineId}</span>{r.seenAtLabel && <span className="text-muted-foreground"> · {r.seenAtLabel}</span>}{r.status === "rejected" && <span className="ml-2 rounded-full border px-2 py-0.5 text-xs">Rejected</span>}</p>
                <p className="text-muted-foreground">{r.clubName ?? "Club unknown"} · {r.reads} read{r.reads === 1 ? "" : "s"} · last {new Date(r.lastSeenAt).toLocaleString()}</p>
                <p className="text-muted-foreground">
                  {[r.clubEmail, r.clubPhone, ...r.organizers.map((o) => `${o.name} (${o.email})`)].filter(Boolean).join(" · ") || "No contact details on file"}
                </p>
              </div>
              <div className="flex gap-1.5">
                <Button size="sm" disabled={busy} onClick={() => void act(() => getJson(`/api/admin/trackr-registry/sightings/${r.id}/register`, { method: "POST", body: "{}" }), `Reader ${r.machineId} registered`)}>Register</Button>
                {r.status === "pending"
                  ? <Button size="sm" variant="outline" disabled={busy} onClick={() => void act(() => getJson(`/api/admin/trackr-registry/sightings/${r.id}/reject`, { method: "POST", body: "{}" }), `Reader ${r.machineId} rejected`)}>Reject</Button>
                  : <Button size="sm" variant="ghost" disabled={busy} onClick={() => void act(() => getJson(`/api/admin/trackr-registry/sightings/${r.id}`, { method: "DELETE" }), `${r.machineId} removed from the list`)}>Remove</Button>}
              </div>
            </div>
          </div>
        ))}
      </CardContent>
    </Card>
  );
}

function AccessCard() {
  const { toast } = useToast();
  const qc = useQueryClient();
  const [email, setEmail] = useState("");
  const [busy, setBusy] = useState(false);
  const { data: rows } = useQuery<AccessRow[]>({ queryKey: ["trackr-access"], queryFn: () => getJson("/api/admin/trackr-registry/access") });
  const act = async (fn: () => Promise<unknown>, done: string) => {
    setBusy(true);
    try { await fn(); toast({ title: done }); qc.invalidateQueries({ queryKey: ["trackr-access"] }); return true; }
    catch (e: any) { toast({ title: "Couldn't save that", description: e.message, variant: "destructive" }); return false; }
    finally { setBusy(false); }
  };
  return (
    <Card>
      <CardHeader className="border-b pb-4"><CardTitle className="font-heading uppercase text-xl">Who can manage the registry</CardTitle></CardHeader>
      <CardContent className="p-6 space-y-4">
        <p className="text-sm text-muted-foreground">These people can add and change transponders and readers, review unknown readers, and are emailed when a new one shows up. Super admins always can.</p>
        <div className="flex flex-wrap items-end gap-2">
          <div className="space-y-1.5">
            <Label htmlFor="acc-email">Their RM Roost sign-in email</Label>
            <Input id="acc-email" type="email" value={email} onChange={(e) => setEmail(e.target.value)} className="w-72" placeholder="name@example.com" />
          </div>
          <Button disabled={busy || !email.trim()} className="gap-1.5" onClick={async () => { if (await act(() => getJson("/api/admin/trackr-registry/access", { method: "POST", body: JSON.stringify({ email }) }), `${email.trim()} can now manage the registry`)) setEmail(""); }}>
            <UserPlus size={14} /> Give access
          </Button>
        </div>
        <ul className="divide-y rounded-lg border">
          {(rows ?? []).map((u) => (
            <li key={u.id} className="flex items-center justify-between gap-2 px-3 py-2 text-sm">
              <span><span className="font-semibold">{u.name}</span> <span className="text-muted-foreground">{u.email}</span></span>
              {u.superAdmin
                ? <span className="text-xs text-muted-foreground">Super admin</span>
                : <Button size="sm" variant="ghost" className="gap-1" disabled={busy} onClick={() => void act(() => getJson(`/api/admin/trackr-registry/access/${u.id}`, { method: "DELETE" }), `${u.email} no longer manages the registry`)}><X size={13} /> Remove</Button>}
            </li>
          ))}
        </ul>
      </CardContent>
    </Card>
  );
}
