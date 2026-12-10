import { useState, useEffect, useMemo, useRef, type FormEvent, type ReactNode } from "react";
import { removeImageBackground } from "@/lib/removeBackground";
import { activateOnKey } from "@/lib/activateOnKey";
import { formatMoney } from "@/lib/money";
import { StateSelect } from "@/components/ui/StateSelect";
import { useAuth } from "@/contexts/AuthContext";
import { RM_TRACKR_OPTION_ID, RM_TRACKR_NAME, RM_TRACKR_PRICE } from "@/lib/rmTrackr";
import { SellItemQuickAdd, useTrackrPurchaseOption } from "@/components/organizer/SellItems";
import { useListEvents, useCreateEvent, useListClubs, useListSeries, useUpdateSeries, getListSeriesQueryKey, useListPointsTables, getListEventsQueryKey, useGetClubSettings, usePutClubSettings } from "@workspace/api-client-react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Form, FormControl, FormField, FormItem, FormLabel, FormMessage } from "@/components/ui/form";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Checkbox } from "@/components/ui/checkbox";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { Calendar, MapPin, Plus, ChevronRight, ChevronLeft, Info, Flag, Trash2, Upload, ImageIcon, Loader2, Sparkles, X, RefreshCw, Check, ChevronsUpDown, Search, Pencil } from "lucide-react";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { format, parseISO } from "date-fns";
import { Link, useLocation, useSearch } from "wouter";
import { useForm, useFieldArray } from "react-hook-form";
import { zodResolver } from "@/lib/zodResolver";
import { z } from "zod";
import { useToast } from "@/hooks/use-toast";
import { TransponderRequirementTip } from "@/components/organizer/TransponderRequirementTip";
import { eventTimingTags, normalizeTimingTechnology, timingTagsLabel, TIMING_TECHNOLOGY_OPTIONS } from "@/components/organizer/timingTags";
import { RequireTimingNumberCheckbox, TimingTechnologyPicker } from "@/components/organizer/TimingTechnologyFields";
import { DEFAULT_QUICK_CHECKIN_REQUIREMENTS, QuickCheckinRequirementsDialog, quickCheckinRequirementsSummary, toQuickCheckinRequirements } from "@/components/organizer/QuickCheckinRequirements";
import { responseErrorMessage } from "@/lib/friendlyErrors";

const TIME_OPTIONS: string[] = [];
for (let h = 0; h < 24; h++) {
  for (let m = 0; m < 60; m += 15) {
    TIME_OPTIONS.push(`${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`);
  }
}

function formatHour(t: string) {
  const [h, m] = t.split(":").map(Number);
  const ampm = h < 12 ? "AM" : "PM";
  const hour = h % 12 === 0 ? 12 : h % 12;
  return `${hour}:${String(m).padStart(2, "0")} ${ampm}`;
}

function DateTimePicker({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  const datePart = value ? value.split("T")[0] : "";
  const timePart = value ? (value.split("T")[1] ?? "").substring(0, 5) : "";
  const nearestTime = (() => {
    if (!timePart) return "";
    const [h, m] = timePart.split(":").map(Number);
    const rounded = Math.round((h * 60 + m) / 15) * 15;
    const rh = Math.floor(rounded / 60) % 24;
    const rm = rounded % 60;
    return `${String(rh).padStart(2, "0")}:${String(rm).padStart(2, "0")}`;
  })();

  const handleDate = (d: string) => {
    const t = nearestTime || "08:00";
    onChange(d ? `${d}T${t}` : "");
  };
  const handleTime = (t: string) => {
    onChange(datePart ? `${datePart}T${t}` : "");
  };

  return (
    <div className="flex gap-2">
      <input
        type="date"
        value={datePart}
        onChange={e => handleDate(e.target.value)}
        className="flex h-9 flex-1 rounded-md border border-input bg-transparent px-3 py-1 text-sm shadow-sm transition-colors placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
      />
      <select
        value={nearestTime || ""}
        onChange={e => handleTime(e.target.value)}
        disabled={!datePart}
        className="flex h-9 w-32 rounded-md border border-input bg-transparent px-2 py-1 text-sm shadow-sm transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:opacity-50"
      >
        <option value="">Time</option>
        {TIME_OPTIONS.map(t => (
          <option key={t} value={t}>{formatHour(t)}</option>
        ))}
      </select>
    </div>
  );
}

const createEventSchema = z.object({
  raceStyle: z.enum(["motocross", "enduro", "cross_country"]).default("motocross"),
  name: z.string().min(1, "Name is required"),
  date: z.string().min(1, "Date is required"),
  multiDay: z.boolean().default(false),
  endDate: z.string().optional(),
  state: z.string().min(1, "State is required"),
  location: z.string().refine(s => s.trim().length > 0, "City is required"),
  trackName: z.string().refine(s => s.trim().length > 0, "Track name is required"),
  trackAddress: z.string().refine(s => s.trim().length > 0, "Street address is required"),
  trackZip: z.string().refine(s => /^\d{5}(-\d{4})?$/.test(s.trim()), "Enter a 5-digit ZIP code"),
  timingTechnology: z.enum(["active_transponder", "rfid", "both"]).default("active_transponder"),
  requireTransponder: z.boolean().default(false),
  groupRace: z.boolean().default(false),
  ridersPerGroup: z.coerce.number().int().min(2, "At least 2 riders per group").max(20, "At most 20 riders per group").optional().or(z.literal("")),
  raceClasses: z.array(z.object({
    name: z.string().min(1, "Class name is required"),
    maxRiders: z.coerce.number().int().min(1).optional().or(z.literal("")),
    seriesIds: z.array(z.number()).default([]),
    details: z.string().optional(),
  })),
  clubId: z.number({ invalid_type_error: "Club is required" }).min(1, "Club is required"),
  registrationOpen: z.string().optional(),
  registrationClose: z.string().optional(),
  paymentEnabled: z.boolean().default(false),
  requireAma: z.boolean().default(false),
  requireClubId: z.boolean().default(false),
  noDuplicateBibs: z.boolean().default(false),
  requireWaiver: z.boolean().default(false),
  requireLiabilityWaiver: z.boolean().default(false),
  quickCheckinEnabled: z.boolean().default(false),
  quickCheckinRequirements: z.object({
    paid: z.boolean(), timing: z.boolean(), waiver: z.boolean(), pickup: z.boolean(), atTrack: z.boolean(),
  }).default(DEFAULT_QUICK_CHECKIN_REQUIREMENTS),
  scoringTableId: z.number().optional(),
  entryFee: z.string().optional(),
  earlyBirdEnabled: z.boolean().default(false),
  earlyBirdFee: z.string().optional(),
  earlyBirdEndsAt: z.string().optional(),
  transponderRentalEnabled: z.boolean().default(false),
  transponderRentalFee: z.string().optional(),
  rfidStickerFee: z.string().optional(),
  purchaseOptions: z.array(z.object({
    optionId: z.string().optional(),
    name: z.string().min(1, "Name required"),
    amount: z.string().min(1, "Amount required"),
  })).default([]),
  amaEventId: z.string().optional(),
}).refine(
  (data) => !data.multiDay || !data.endDate || data.endDate >= data.date,
  { message: "End date must be on or after start date", path: ["endDate"] },
).superRefine((data, ctx) => {
  const problem = eventDateOrderProblem(data);
  if (problem) ctx.addIssue({ code: "custom", path: [problem.path], message: problem.message });
  if (data.groupRace && !data.ridersPerGroup) ctx.addIssue({ code: "custom", path: ["ridersPerGroup"], message: "Enter how many riders are on each team" });
});

type CreateEventValues = z.infer<typeof createEventSchema>;

/** The Create Event dialog walks through these steps; each one checks its own fields before Next. */
const CREATE_STEPS = [
  { id: "basics", label: "Event Basics", short: "Basics", hasRequired: true, hint: "Name the event, set the date and tell riders where it is." },
  { id: "registration", label: "Registration & Rules", short: "Registration", hasRequired: false, hint: "When riders can sign up and what they need to provide." },
  { id: "classes", label: "Classes & Series", short: "Classes", hasRequired: true, hint: "Pick the classes riders can enter and link any series." },
  { id: "fees", label: "Fees & Add-Ons", short: "Fees", hasRequired: true, hint: "Entry fees, early sign-up pricing and extras riders can buy." },
  { id: "timing", label: "Timing & Check-In", short: "Timing", hasRequired: false, hint: "Transponder rules and rider self check-in on race day." },
  { id: "review", label: "Review & Create", short: "Review", hasRequired: false, hint: "Check each section. Use Edit to change one, then create the event." },
] as const;
type CreateStepId = typeof CREATE_STEPS[number]["id"];

const CREATE_STEP_FIELDS: Record<CreateStepId, (keyof CreateEventValues)[]> = {
  basics: ["raceStyle", "clubId", "name", "date", "multiDay", "endDate", "state", "location", "trackName", "trackAddress", "trackZip", "groupRace", "ridersPerGroup"],
  registration: ["registrationOpen", "registrationClose", "requireAma", "requireClubId", "noDuplicateBibs", "requireWaiver", "requireLiabilityWaiver", "scoringTableId", "amaEventId"],
  classes: ["raceClasses"],
  fees: ["paymentEnabled", "entryFee", "earlyBirdEnabled", "earlyBirdFee", "earlyBirdEndsAt", "rfidStickerFee", "transponderRentalEnabled", "transponderRentalFee", "purchaseOptions"],
  timing: ["timingTechnology", "requireTransponder", "quickCheckinEnabled", "quickCheckinRequirements"],
  review: [],
};

/** One section of the Review & Create step: label/value rows and an Edit link back to its step. */
function ReviewSection({ title, onEdit, rows }: { title: string; onEdit: () => void; rows: [string, ReactNode][] }) {
  return (
    <section className="rounded-lg border bg-card">
      <div className="flex items-center justify-between gap-2 border-b px-4 py-2">
        <h4 className="font-heading font-bold uppercase tracking-wider text-sm">{title}</h4>
        <Button type="button" variant="ghost" size="sm" onClick={onEdit} aria-label={`Edit ${title}`} className="text-primary hover:text-primary">
          <Pencil size={13} /> Edit
        </Button>
      </div>
      <dl className="divide-y">
        {rows.map(([label, value]) => (
          <div key={label} className="grid grid-cols-[minmax(0,8rem)_1fr] sm:grid-cols-[minmax(0,11rem)_1fr] gap-3 px-4 py-2 text-sm">
            <dt className="text-muted-foreground">{label}</dt>
            <dd className="min-w-0 break-words">{value}</dd>
          </div>
        ))}
      </dl>
    </section>
  );
}

/**
 * Registration window, early sign-up period and fee checks (the server applies
 * the same rules in validateEventInput). Registration times are the picker's
 * local "YYYY-MM-DDTHH:mm"; race dates are "YYYY-MM-DD".
 */
function eventDateOrderProblem(data: {
  date?: string; multiDay?: boolean; endDate?: string; registrationOpen?: string; registrationClose?: string;
  paymentEnabled?: boolean; earlyBirdEnabled?: boolean; earlyBirdFee?: string; earlyBirdEndsAt?: string; entryFee?: string;
}): { path: "registrationClose" | "earlyBirdEndsAt" | "earlyBirdFee"; message: string } | null {
  const { registrationOpen: opens, registrationClose: closes } = data;
  if (opens && closes && new Date(closes).getTime() <= new Date(opens).getTime()) {
    return { path: "registrationClose", message: "Registration must close after it opens" };
  }
  const lastDay = (data.multiDay && data.endDate) || data.date;
  if (closes && lastDay && closes.substring(0, 10) > lastDay) {
    return { path: "registrationClose", message: "Registration can't close after the last race day" };
  }
  if (data.paymentEnabled && data.earlyBirdEnabled) {
    if (data.earlyBirdEndsAt && data.date && data.earlyBirdEndsAt > data.date) {
      return { path: "earlyBirdEndsAt", message: "The early sign-up period can't end after the race date" };
    }
    if (data.earlyBirdFee && data.entryFee && Number(data.earlyBirdFee) >= Number(data.entryFee)) {
      return { path: "earlyBirdFee", message: "The early sign-up fee must be less than the entry fee" };
    }
  }
  return null;
}

export default function EventsList() {
  const { user } = useAuth();
  const isSuperAdmin = user?.role === "super_admin";
  const sessionClubId = user?.clubId ?? null;
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const [isCreateOpen, setIsCreateOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [filter, setFilter] = useState("upcoming");
  const [createSeriesIds, setCreateSeriesIds] = useState<number[]>([]);
  const [createContingencyBrands, setCreateContingencyBrands] = useState<string[]>([]);
  const [createNewBrandInput, setCreateNewBrandInput] = useState("");
  const [expandedCreateDetailRows, setExpandedCreateDetailRows] = useState<Set<number>>(new Set());
  const [pendingImageFile, setPendingImageFile] = useState<File | null>(null);
  const [imgValidationError, setImgValidationError] = useState<string | null>(null);
  const ALLOWED_IMAGE_TYPES = ["image/jpeg", "image/png", "image/gif", "image/webp"];
  const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
  const [createImgState, setCreateImgState] = useState<"idle" | "processing" | "uploading" | "done">("idle");
  const [removeBgOnCreate, setRemoveBgOnCreate] = useState(false);
  const [isSavingDraft, setIsSavingDraft] = useState(false);
  // One flag for both Create and Save as Draft so the event is never created twice.
  const [isCreateBusy, setIsCreateBusy] = useState(false);
  // Create Event wizard: the step on screen, the furthest step reached (earlier
  // steps can be revisited from the progress bar), and whether the organizer came
  // from Review via Edit (Next then returns straight to Review).
  const [createStep, setCreateStep] = useState<CreateStepId>("basics");
  const [createMaxStep, setCreateMaxStep] = useState(0);
  const [editingFromReview, setEditingFromReview] = useState(false);
  const [createStepChecked, setCreateStepChecked] = useState(false);
  const createDialogRef = useRef<HTMLDivElement>(null);

  // Track library state
  const [trackLibrary, setTrackLibrary] = useState<{ id: number; name: string; address: string | null; city: string | null; state: string | null; zip: string | null }[]>([]);
  const [selectedLibraryTrackId, setSelectedLibraryTrackId] = useState<number | null>(null);

  // Super-admin sees all events; club_organizer and staff see only their own club's events
  const eventsQuery = isSuperAdmin
    ? useListEvents({}, { query: { refetchInterval: 30_000 } as any })
    : useListEvents({ clubId: sessionClubId ?? undefined }, { query: { enabled: !!sessionClubId, refetchInterval: 30_000 } as any });
  const { data: events, isLoading } = eventsQuery;

  // Clubs list for the super_admin club selector
  const { data: clubs } = useListClubs({ query: { enabled: isSuperAdmin } as any });

  const isDesktop = typeof (window as any).electronAPI !== "undefined";
  const [isSyncing, setIsSyncing] = useState(false);
  const [, setLocation] = useLocation();

  async function handleSyncFromCloud() {
    setIsSyncing(true);
    try {
      const api = (window as any).electronAPI;
      if (isDesktop && api?.sync?.flush) {
        // Desktop: trigger the real SyncEngine pull (cloud → local SQLite).
        // The broken /api/admin/sync/pull endpoint always returns 503 on desktop
        // because AUTO_SYNC_ENABLED=false (CLUB_ID is never passed to the local
        // server process — that would create two competing sync loops).
        const syncState = await api.sync.getState?.();
        if (syncState && !syncState.cloudUrl) {
          throw new Error("Cloud sync not configured. Open Cloud Sync Settings from the app menu.");
        }
        await api.sync.flush();
        // Invalidate everything — a full pull refreshes events, registrations, riders, motos, etc.
        queryClient.invalidateQueries();
        toast({ title: "Synced from cloud", description: "All data pulled from your cloud account." });
      } else {
        const res = await fetch("/api/admin/sync/pull", {
          method: "POST",
          credentials: "include",
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error ?? "Sync failed");
        queryClient.invalidateQueries({ queryKey: getListEventsQueryKey() });
        queryClient.invalidateQueries({ queryKey: ["stripe-connect-status"] });
        toast({ title: "Synced from cloud", description: "Events and data are up to date." });
      }
    } catch (err: any) {
      toast({ title: "Sync failed", description: err.message, variant: "destructive" });
    } finally {
      setIsSyncing(false);
    }
  }

  const search = useSearch();

  // Auto-open create dialog when navigated here with ?create=true.
  // Depends on `search` so it re-fires even when the component is already mounted
  // (e.g. clicking "New Event" from Dashboard while already on the Events page).
  useEffect(() => {
    if (new URLSearchParams(search).get("create") === "true") {
      setIsCreateOpen(true);
      window.history.replaceState({}, "", window.location.pathname);
    }
  }, [search]);

  // Check Stripe Connect status — works on both cloud and local server
  const { data: stripeStatus } = useQuery({
    queryKey: ["stripe-connect-status"],
    queryFn: async () => {
      const res = await fetch("/api/stripe/connect/status", { credentials: "include" });
      if (!res.ok) return { connected: false, onboardingComplete: false, accountId: null };
      return res.json() as Promise<{ connected: boolean; onboardingComplete: boolean; accountId: string | null }>;
    },
    enabled: !isSuperAdmin,
  });

  const stripeReady = !isSuperAdmin && (stripeStatus?.connected ?? false);

  const { data: seriesList } = useListSeries({ query: {} as any });
  const updateSeriesMutation = useUpdateSeries({
    mutation: {
      // The page builds each series' event list from this query: refetch it so a
      // second save never works from stale lists (duplicate or lost events).
      onSettled: () => queryClient.invalidateQueries({ queryKey: getListSeriesQueryKey() }),
      onError: (err: any) => toast({
        title: "Series link not saved",
        description: err?.response?.data?.error ?? err?.message,
        variant: "destructive",
      }),
    },
  } as any);
  const clubSeriesList = seriesList?.filter(s => s.clubId === (sessionClubId ?? 0)) ?? [];

  const createMutation = useCreateEvent();
  const { data: pointsTables } = useListPointsTables({ query: {} as any });

  const { data: clubSettingsData } = useGetClubSettings(sessionClubId ?? 0, { query: { enabled: !!sessionClubId && !isSuperAdmin } as any });
  const putClubSettings = usePutClubSettings();
  const defaultClasses = useMemo<{ id: string; name: string; details?: string | null }[]>(
    () => (clubSettingsData?.defaultClasses as { id: string; name: string; details?: string | null }[] | undefined) ?? [],
    [clubSettingsData]
  );
  const libraryContingencies = useMemo<string[]>(
    () => ((clubSettingsData as any)?.brandContingencies as string[] | undefined) ?? [],
    [clubSettingsData]
  );

  // Pre-fill trackName from club settings when dialog opens and settings load
  useEffect(() => {
    const savedTrackName = (clubSettingsData as any)?.trackName as string | null | undefined;
    if (savedTrackName && !form.getValues("trackName")) {
      form.setValue("trackName", savedTrackName);
    }
    // A pre-filled name that's in the track library brings its address too.
    if (isCreateOpen && !selectedLibraryTrackId) {
      const match = findLibraryTrack(form.getValues("trackName") ?? "");
      if (match) selectLibraryTrack(match);
    }
  }, [clubSettingsData, isCreateOpen, trackLibrary]);

  // Load track library on mount
  useEffect(() => {
    fetch("/api/tracks", { credentials: "include" })
      .then(r => r.ok ? r.json() : [])
      .then(setTrackLibrary)
      .catch(() => {});
  }, []);

  // Reset track state when dialog closes
  useEffect(() => {
    if (!isCreateOpen) {
      setSelectedLibraryTrackId(null);
      setManualTrackAddress("");
      setManualTrackZip("");
    }
  }, [isCreateOpen]);

  const selectLibraryTrack = (t: typeof trackLibrary[0]) => {
    form.setValue("trackName", t.name);
    if (t.city) form.setValue("location", t.city);
    if (t.state) form.setValue("state", t.state);
    setSelectedLibraryTrackId(t.id);
    setManualTrackAddress(t.address ?? "");
    setManualTrackZip(t.zip ?? "");
  };

  const findLibraryTrack = (name: string) => {
    const key = name.trim().toLowerCase();
    return key ? trackLibrary.find(t => t.name.trim().toLowerCase() === key) : undefined;
  };

  /**
   * Typing a name already in the track library fills in its address, city, state
   * and ZIP. Moving off a library track clears what it filled in (fields the
   * organizer has since changed are kept); anything typed for a new track is kept.
   */
  const onTrackNameTyped = (value: string, onChange: (v: string) => void) => {
    onChange(value);
    const match = findLibraryTrack(value);
    if (match) {
      if (match.id !== selectedLibraryTrackId) selectLibraryTrack(match);
      return;
    }
    const prev = selectedLibraryTrackId ? trackLibrary.find(t => t.id === selectedLibraryTrackId) : undefined;
    if (selectedLibraryTrackId) setSelectedLibraryTrackId(null);
    if (!prev) return;
    if (manualTrackAddress === (prev.address ?? "")) setManualTrackAddress("");
    if (manualTrackZip === (prev.zip ?? "")) setManualTrackZip("");
    if (prev.city && form.getValues("location") === prev.city) form.setValue("location", "");
    if (prev.state && form.getValues("state") === prev.state) form.setValue("state", "");
  };


  const form = useForm<CreateEventValues>({
    resolver: zodResolver(createEventSchema),
    defaultValues: {
      raceStyle: "motocross" as const,
      name: "",
      date: format(new Date(), "yyyy-MM-dd"),
      multiDay: false,
      endDate: "",
      state: "",
      location: "",
      trackName: "",
      trackAddress: "",
      trackZip: "",
      raceClasses: [],
      // RM TrackR first; replaced by the club's last choice once it loads.
      timingTechnology: "active_transponder",
      clubId: sessionClubId ?? undefined,
      registrationOpen: "",
      registrationClose: "",
      paymentEnabled: false,
      requireAma: false,
      requireClubId: false,
      noDuplicateBibs: false,
      requireWaiver: false,
      requireLiabilityWaiver: false,
      groupRace: false,
      ridersPerGroup: "",
      quickCheckinEnabled: false,
      quickCheckinRequirements: DEFAULT_QUICK_CHECKIN_REQUIREMENTS,
      scoringTableId: undefined,
      entryFee: "",
      earlyBirdEnabled: false,
      earlyBirdFee: "",
      earlyBirdEndsAt: "",
      transponderRentalEnabled: false,
      transponderRentalFee: "",
      rfidStickerFee: "",
      purchaseOptions: [],
      amaEventId: "",
    }
  });

  // The track's street address and ZIP are form fields (both required); these keep
  // the names the payload and track-library code use.
  const manualTrackAddress = form.watch("trackAddress") ?? "";
  const manualTrackZip = form.watch("trackZip") ?? "";
  const setManualTrackAddress = (v: string) => form.setValue("trackAddress", v);
  const setManualTrackZip = (v: string) => form.setValue("trackZip", v);

  const watchMultiDay = form.watch("multiDay");

  const { fields, append, remove } = useFieldArray({ control: form.control, name: "raceClasses" });
  const { fields: purchaseOptionFields, append: appendPurchaseOption, remove: removePurchaseOption } = useFieldArray({ control: form.control, name: "purchaseOptions" });
  const trackrOption = useTrackrPurchaseOption();

  const watchPaymentEnabled = form.watch("paymentEnabled");
  const [qcReqOpen, setQcReqOpen] = useState(false);
  const watchEarlyBirdEnabled = form.watch("earlyBirdEnabled");
  const watchTransponderRentalEnabled = form.watch("transponderRentalEnabled");
  const watchRequireTransponder = form.watch("requireTransponder");
  const watchTimingTechnology = form.watch("timingTechnology");
  // A new event starts with the technology of the club's most recent event (RM TrackR for its first).
  const watchCreateClubId = form.watch("clubId");
  const defaultTechClubId = isSuperAdmin ? watchCreateClubId : sessionClubId;
  const { data: techDefault } = useQuery<{ timingTechnology: string }>({
    queryKey: ["/api/clubs", defaultTechClubId, "timing-technology-default"],
    enabled: isCreateOpen && !!defaultTechClubId,
    queryFn: async () => {
      const res = await fetch(`/api/clubs/${defaultTechClubId}/timing-technology-default`, { credentials: "include" });
      if (!res.ok) throw new Error("Couldn't load the default timing technology");
      return res.json();
    },
    staleTime: 0,
  });
  useEffect(() => {
    if (!techDefault || form.getFieldState("timingTechnology").isDirty) return;
    form.setValue("timingTechnology", normalizeTimingTechnology(techDefault.timingTechnology));
  }, [techDefault, form, isCreateOpen]);
  const watchScoringTableId = form.watch("scoringTableId");
  const filteredSeriesList = clubSeriesList.filter(s =>
    !s.scoringTableId || !watchScoringTableId || s.scoringTableId === watchScoringTableId
  );

  /** Clears the create dialog: after a create or draft save, and when it's closed without saving. */
  const resetCreateForm = () => {
    setCreateSeriesIds([]);
    setCreateContingencyBrands([]);
    setCreateNewBrandInput("");
    setExpandedCreateDetailRows(new Set());
    setPendingImageFile(null);
    setImgValidationError(null);
    setCreateImgState("idle");
    setRemoveBgOnCreate(false);
    setCreateStep("basics");
    setCreateMaxStep(0);
    setEditingFromReview(false);
    form.reset();
  };

  const createStepIndex = CREATE_STEPS.findIndex(s => s.id === createStep);
  const currentCreateStep = CREATE_STEPS[createStepIndex];

  useEffect(() => {
    createDialogRef.current?.scrollTo({ top: 0 });
    setCreateStepChecked(false);
  }, [createStep]);

  // Once Next has flagged problems, re-check the step as fields change so fixed errors clear.
  useEffect(() => {
    if (!createStepChecked) return;
    const sub = form.watch((_, { name }) => { if (name) void form.trigger(CREATE_STEP_FIELDS[createStep]); });
    return () => sub.unsubscribe();
  }, [createStepChecked, createStep]);

  const goToCreateStep = (id: CreateStepId) => {
    const idx = CREATE_STEPS.findIndex(s => s.id === id);
    setCreateStep(id);
    setCreateMaxStep(prev => Math.max(prev, idx));
  };

  /** Checks the current step's fields, then moves on (or back to Review after an Edit). */
  const goToNextCreateStep = async () => {
    const names = CREATE_STEP_FIELDS[createStep];
    if (names.length > 0 && !(await form.trigger(names))) {
      setCreateStepChecked(true);
      // Class and purchase-option rows nest their errors, so look inside for the first message.
      const firstMessage = (err: unknown): string | undefined => {
        if (!err || typeof err !== "object") return undefined;
        const { message } = err as { message?: unknown };
        if (typeof message === "string" && message) return message;
        for (const [key, child] of Object.entries(err)) {
          if (key === "ref") continue; // the field's DOM element
          const found = firstMessage(child);
          if (found) return found;
        }
        return undefined;
      };
      const description = names.map(n => firstMessage(form.getFieldState(n).error)).find(Boolean);
      toast({
        title: "Check this step",
        description: description ?? "Some fields on this step need attention.",
        variant: "destructive",
      });
      return;
    }
    if (editingFromReview) {
      setEditingFromReview(false);
      goToCreateStep("review");
    } else {
      goToCreateStep(CREATE_STEPS[createStepIndex + 1].id);
    }
  };

  const goToPreviousCreateStep = () => {
    setEditingFromReview(false);
    setCreateStep(CREATE_STEPS[Math.max(0, createStepIndex - 1)].id);
  };

  const editFromReview = (id: CreateStepId) => {
    setEditingFromReview(true);
    setCreateStep(id);
  };

  /** Final create found a problem: open the step that holds the first bad field. */
  const onCreateInvalid = (errors: Partial<Record<keyof CreateEventValues, unknown>>) => {
    const badStep = CREATE_STEPS.find(s => CREATE_STEP_FIELDS[s.id].some(n => n in errors));
    if (badStep) {
      setEditingFromReview(true);
      setCreateStep(badStep.id);
    }
    toast({ title: "Check the event details", description: badStep ? `Fix the highlighted fields in ${badStep.label}.` : undefined, variant: "destructive" });
  };

  // Only the Review step has a submit button. If the form is submitted on any other
  // step, check that step and move on instead of creating the event.
  const onCreateFormSubmit = (e: FormEvent<HTMLFormElement>) => {
    if (createStep === "review") {
      void form.handleSubmit(onSubmit, onCreateInvalid)(e);
      return;
    }
    e.preventDefault();
    void goToNextCreateStep();
  };

  /**
   * The POST /events body. A draft is built from unvalidated form values, so
   * blank rows are dropped and empty fields are left out.
   */
  const buildCreatePayload = (data: CreateEventValues, clubId: number, draft: boolean) => {
    const classes = (data.raceClasses ?? []).filter(r => r.name?.trim());
    const classDetails: Record<string, string> = {};
    const classLimits: Record<string, number> = {};
    classes.forEach(r => {
      const key = r.name.trim();
      if (r.details && r.details.trim()) classDetails[key] = r.details.trim();
      const max = r.maxRiders === "" || r.maxRiders == null ? NaN : Number(r.maxRiders);
      if (Number.isInteger(max) && max >= 1) classLimits[key] = max;
    });
    const paid = !!data.paymentEnabled;
    const earlyBird = paid && !!data.earlyBirdEnabled;
    const hasTrack = !!data.trackName?.trim();
    return {
      ...(draft ? { draft: true } : {}),
      clubId,
      name: data.name.trim(),
      date: data.date || undefined,
      endDate: data.multiDay && data.endDate ? data.endDate : null,
      state: data.state || undefined,
      location: data.location,
      trackName: data.trackName || null,
      trackId: hasTrack ? selectedLibraryTrackId : null,
      streetAddress: hasTrack ? (manualTrackAddress.trim() || undefined) : undefined,
      zip: hasTrack ? (manualTrackZip.trim() || undefined) : undefined,
      raceStyle: data.raceStyle,
      raceClasses: classes.map(r => r.name.trim()),
      raceClassLimits: classLimits,
      raceClassSeriesMap: Object.fromEntries(
        classes
          .map(r => {
            const merged = Array.from(new Set([...(r.seriesIds ?? []), ...createSeriesIds]));
            return [r.name.trim(), merged] as [string, number[]];
          })
          .filter(([, ids]) => ids.length > 0)
      ),
      raceClassDetails: Object.keys(classDetails).length > 0 ? classDetails : undefined,
      registrationOpen: data.registrationOpen ? new Date(data.registrationOpen).toISOString() : undefined,
      registrationClose: data.registrationClose ? new Date(data.registrationClose).toISOString() : undefined,
      paymentEnabled: paid,
      requireAma: data.requireAma,
      requireClubId: data.requireClubId,
      noDuplicateBibs: data.noDuplicateBibs,
      requireWaiver: data.requireWaiver,
      requireLiabilityWaiver: data.requireLiabilityWaiver,
      timingTechnology: data.timingTechnology,
      requireTransponder: !!data.requireTransponder,
      groupRace: !!data.groupRace,
      ridersPerGroup: data.groupRace && data.ridersPerGroup ? Number(data.ridersPerGroup) : null,
      quickCheckinEnabled: data.quickCheckinEnabled,
      quickCheckinRequirements: data.quickCheckinEnabled ? data.quickCheckinRequirements : null,
      scoringTableId: data.scoringTableId ?? null,
      entryFee: paid && data.entryFee ? Number(data.entryFee) : undefined,
      earlyBirdFee: earlyBird && data.earlyBirdFee ? Number(data.earlyBirdFee) : undefined,
      earlyBirdEndsAt: earlyBird && data.earlyBirdEndsAt ? data.earlyBirdEndsAt : undefined,
      transponderRentalEnabled: data.transponderRentalEnabled,
      transponderRentalFee: data.transponderRentalEnabled && data.transponderRentalFee ? Number(data.transponderRentalFee) : undefined,
      rfidStickerFee: paid && data.rfidStickerFee ? Number(data.rfidStickerFee) : undefined,
      purchaseOptions: (data.purchaseOptions ?? [])
        .filter(o => o.optionId === RM_TRACKR_OPTION_ID || (o.name?.trim() && o.amount !== ""))
        .map(o => ({ id: o.optionId || crypto.randomUUID(), name: o.name.trim(), amount: Number(o.amount) })),
      amaEventId: data.amaEventId || undefined,
      contingencyBrands: createContingencyBrands.length > 0 ? createContingencyBrands : undefined,
    };
  };

  /** Creates the event (full or draft), then its class defaults, track, series links and image. */
  const createEvent = async (data: CreateEventValues, clubId: number, draft: boolean) => {
    let newEvent: Awaited<ReturnType<typeof createMutation.mutateAsync>>;
    try {
      newEvent = await createMutation.mutateAsync({ data: buildCreatePayload(data, clubId, draft) } as any);
    } catch (err: any) {
      toast({ title: draft ? "Couldn't save draft" : "Couldn't create event", description: err.message, variant: "destructive" });
      return;
    }

    // Silently sync class names and notes back to club defaults
    if (sessionClubId && !isSuperAdmin) {
      const classes = (data.raceClasses ?? []).filter(r => r.name?.trim());
      const existingDefaultNames = new Set(defaultClasses.map(c => c.name));
      const newClassNames = classes.map(r => r.name.trim()).filter(n => !existingDefaultNames.has(n));
      const hasNoteUpdates = classes.some(r => {
        const key = r.name.trim();
        const existing = defaultClasses.find(c => c.name === key);
        return existing && r.details && r.details.trim() && existing.details !== r.details.trim();
      });
      if (newClassNames.length > 0 || hasNoteUpdates) {
        const updated = defaultClasses.map(c => {
          const match = classes.find(r => r.name.trim() === c.name);
          return match && match.details && match.details.trim() ? { ...c, details: match.details.trim() } : c;
        });
        newClassNames.forEach(n => {
          const match = classes.find(r => r.name.trim() === n);
          updated.push({ id: crypto.randomUUID(), name: n, details: match?.details?.trim() || undefined });
        });
        putClubSettings.mutate({ clubId: sessionClubId, data: { defaultClasses: updated } });
      }
    }

    // Save a new track to the library, or update the address on the picked one.
    // The event is already created, so a failure here only warns.
    try {
      if (data.trackName?.trim() && !selectedLibraryTrackId) {
        const r = await fetch("/api/tracks", {
          method: "POST",
          credentials: "include",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            name: data.trackName.trim(),
            address: manualTrackAddress.trim() || undefined,
            city: data.location?.trim() || undefined,
            state: data.state?.trim() || undefined,
            zip: manualTrackZip.trim() || undefined,
          }),
        });
        if (!r.ok) throw new Error(responseErrorMessage(r.status, await r.json().catch(() => ({}))));
        const track = await r.json();
        setTrackLibrary(prev => [...prev, track].sort((a, b) => a.name.localeCompare(b.name)));
      } else if (selectedLibraryTrackId) {
        const r = await fetch(`/api/tracks/${selectedLibraryTrackId}`, {
          method: "PATCH",
          credentials: "include",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            address: manualTrackAddress.trim() || null,
            city: data.location?.trim() || null,
            state: data.state?.trim() || null,
            zip: manualTrackZip.trim() || null,
          }),
        });
        if (!r.ok) throw new Error(responseErrorMessage(r.status, await r.json().catch(() => ({}))));
        const track = await r.json();
        setTrackLibrary(prev => prev.map(t => t.id === selectedLibraryTrackId ? track : t));
      }
    } catch (err: any) {
      toast({ title: "Event saved, but the track library wasn't updated", description: err?.message, variant: "destructive" });
    }

    // Link to the selected series before leaving the page. Each failure is
    // reported by updateSeriesMutation's onError toast.
    await Promise.allSettled(createSeriesIds.flatMap(sid => {
      const targetSeries = seriesList?.find(s => s.id === sid);
      if (!targetSeries) return [];
      const currentIds = (targetSeries.eventIds as number[]) ?? [];
      return [updateSeriesMutation.mutateAsync({
        seriesId: targetSeries.id,
        data: { eventIds: [...new Set([...currentIds, newEvent.id])] },
      } as any)];
    }));

    // Upload image if one was selected
    if (pendingImageFile) {
      try {
        setCreateImgState("processing");
        let cleanBlob: Blob = pendingImageFile;
        if (removeBgOnCreate) {
          cleanBlob = await removeImageBackground(pendingImageFile);
        }
        setCreateImgState("uploading");
        // Background removal always yields a PNG; otherwise keep the file's own type.
        const contentType = removeBgOnCreate ? "image/png" : (pendingImageFile.type || "image/png");
        const ext = ({ "image/jpeg": "jpg", "image/png": "png", "image/gif": "gif", "image/webp": "webp" } as Record<string, string>)[contentType] ?? "png";
        // Direct binary upload — server saves to local disk and syncs to cloud storage
        const uploadRes = await fetch("/api/storage/uploads/file", {
          method: "POST",
          headers: {
            "Content-Type": contentType,
            "x-file-name": `event-${newEvent.id}-image.${ext}`,
            "x-content-type": contentType,
          },
          credentials: "include",
          body: cleanBlob,
        });
        if (!uploadRes.ok) {
          const body = await uploadRes.json().catch(() => ({})) as { error?: string };
          throw new Error(body.error || "Upload failed");
        }
        const { objectPath } = await uploadRes.json() as { objectPath: string };
        const patchRes = await fetch(`/api/events/${newEvent.id}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          credentials: "include",
          body: JSON.stringify({ imageUrl: `/api/storage${objectPath}` }),
        });
        if (!patchRes.ok) {
          const body = await patchRes.json().catch(() => ({})) as { error?: string };
          throw new Error(body.error || "The image couldn't be attached to the event");
        }
        setCreateImgState("done");
      } catch (err: any) {
        toast({ title: "Event saved, but image upload failed", description: err?.message, variant: "destructive" });
      }
    }

    queryClient.invalidateQueries({ queryKey: getListEventsQueryKey() });
    setIsCreateOpen(false);
    resetCreateForm();
    toast(draft
      ? { title: "Draft saved", description: `"${data.name.trim()}" saved as a draft. Finish it anytime.` }
      : { title: "Event created successfully" });
    setLocation(`/events/${newEvent.id}`);
  };

  const onSubmit = async (data: CreateEventValues) => {
    if (isCreateBusy) return;
    setIsCreateBusy(true);
    try {
      await createEvent(data, data.clubId, false);
    } finally {
      setIsCreateBusy(false);
    }
  };

  const onSaveAsDraft = async () => {
    if (isCreateBusy) return;
    const nameValid = await form.trigger("name");
    if (!nameValid) return;
    const values = form.getValues();
    const effectiveClubId = isSuperAdmin ? values.clubId : (sessionClubId ?? 0);
    if (!effectiveClubId) {
      toast({ title: "No club selected", variant: "destructive" });
      return;
    }
    // A draft may leave anything blank, but what is filled in must be in order.
    const problem = eventDateOrderProblem(values);
    if (problem) {
      form.setError(problem.path, { type: "custom", message: problem.message });
      toast({ title: "Check the dates", description: problem.message, variant: "destructive" });
      return;
    }
    setIsCreateBusy(true);
    setIsSavingDraft(true);
    try {
      await createEvent(values, effectiveClubId, true);
    } finally {
      setIsSavingDraft(false);
      setIsCreateBusy(false);
    }
  };

  /** The Review & Create step: what will be saved, one card per step. */
  const renderCreateReview = () => {
    const v = form.getValues();
    const notSet = (text = "Not set") => <span className="text-muted-foreground">{text}</span>;
    const fmt = (s: string | undefined, pattern: string) => {
      if (!s) return null;
      try { return format(parseISO(s), pattern); } catch { return s; }
    };
    const money = (s: string | undefined) => (s !== undefined && s !== "" ? `${formatMoney(Number(s))}` : null);
    const list = (items: string[]) => (items.length > 0 ? items.join(", ") : notSet("None"));
    const paid = stripeReady && !!v.paymentEnabled;
    const raceStyleLabel = { motocross: "Motocross / Supercross", enduro: "Enduro", cross_country: "Cross Country / Desert" }[v.raceStyle];
    const raceDate = fmt(v.date, "EEE, MMM d, yyyy");
    const endDate = v.multiDay ? fmt(v.endDate, "EEE, MMM d, yyyy") : null;
    const classes = (v.raceClasses ?? []).filter(c => c.name?.trim());
    const seriesName = (id: number) => clubSeriesList.find(s => s.id === id)?.name ?? `Series #${id}`;
    const options = (v.purchaseOptions ?? []).filter(o => o.optionId === RM_TRACKR_OPTION_ID || (o.name?.trim() && o.amount !== ""));

    const basics: [string, ReactNode][] = [
      ["Race style", raceStyleLabel],
      ...(isSuperAdmin ? [["Club", clubs?.find(c => c.id === v.clubId)?.name ?? notSet()] as [string, ReactNode]] : []),
      ["Event name", v.name.trim() || notSet()],
      ["Race date", raceDate ? (endDate && endDate !== raceDate ? `${raceDate} – ${endDate}` : raceDate) : notSet()],
      ["Track", v.trackName?.trim()
        ? <>{v.trackName.trim()}{(manualTrackAddress.trim() || manualTrackZip.trim()) && <span className="block text-muted-foreground">{[manualTrackAddress.trim(), manualTrackZip.trim()].filter(Boolean).join(", ")}</span>}</>
        : notSet()],
      ["City / state", [v.location?.trim(), v.state].filter(Boolean).join(", ") || notSet()],
      ["Event image", pendingImageFile ? `${pendingImageFile.name}${removeBgOnCreate ? " (background removed)" : ""}` : notSet("None")],
    ];
    const registration: [string, ReactNode][] = [
      ["Registration opens", fmt(v.registrationOpen, "MMM d, yyyy 'at' h:mm a") ?? notSet()],
      ["Registration closes", fmt(v.registrationClose, "MMM d, yyyy 'at' h:mm a") ?? notSet()],
      ["Riders must provide", list([
        v.requireAma && "AMA #",
        v.requireClubId && "Club ID #",
        v.requireWaiver && "Rider acknowledgement form",
        v.requireLiabilityWaiver && "Liability waiver e-signature",
      ].filter((x): x is string => !!x))],
      ["Race numbers", v.noDuplicateBibs ? "No duplicates allowed" : "Duplicates allowed"],
      ["Scoring format", pointsTables?.find(t => t.id === v.scoringTableId)?.name ?? notSet("None")],
      ["AMA Event ID", v.amaEventId?.trim() || notSet()],
    ];
    const classRows: [string, ReactNode][] = [
      ["Classes", classes.length === 0 ? notSet("None yet. You can add classes later.") : (
        <ul className="space-y-1.5">
          {classes.map((c, i) => {
            const max = c.maxRiders === "" || c.maxRiders == null ? null : Number(c.maxRiders);
            return (
              <li key={i}>
                <span className="font-semibold">{c.name.trim()}</span>
                <span className="text-muted-foreground">
                  {" · "}{max ? `max ${max} riders` : "unlimited"}
                  {(c.seriesIds ?? []).length > 0 && ` · ${c.seriesIds.map(seriesName).join(", ")}`}
                </span>
                {c.details?.trim() && <span className="block text-xs text-muted-foreground line-clamp-2">{c.details.trim()}</span>}
              </li>
            );
          })}
        </ul>
      )],
      ...(filteredSeriesList.length > 0 ? [["Series for all classes", list(createSeriesIds.map(seriesName))] as [string, ReactNode]] : []),
      ...(!isSuperAdmin ? [["Brand contingencies", list(createContingencyBrands)] as [string, ReactNode]] : []),
    ];
    const fees: [string, ReactNode][] = [
      ["Online payments", paid ? "On" : isSuperAdmin || stripeReady ? "Off" : "Off (Stripe isn't connected)"],
      ...(paid ? [
        ["Entry fee", money(v.entryFee) ?? notSet()],
        ["Early sign-up price", v.earlyBirdEnabled
          ? `${money(v.earlyBirdFee) ?? "No fee set"}${v.earlyBirdEndsAt ? ` through ${fmt(v.earlyBirdEndsAt, "MMM d, yyyy")}` : ""}`
          : notSet("None")],
        ["RFID sticker fee", money(v.rfidStickerFee) ?? notSet("Free")],
      ] as [string, ReactNode][] : []),
      ["Transponder rentals", v.transponderRentalEnabled
        ? `${money(v.transponderRentalFee) ?? "No fee set"} each${paid ? "" : ", paid at the gate"}`
        : notSet("Not offered")],
      ["Purchase options", options.length === 0 ? notSet("None") : (
        <ul className="space-y-0.5">
          {options.map((o, i) => <li key={i}>{o.name.trim()} <span className="text-muted-foreground">· {money(o.amount)}</span></li>)}
        </ul>
      )],
    ];
    const timing: [string, ReactNode][] = [
      ["Timing technology", TIMING_TECHNOLOGY_OPTIONS.find(o => o.value === v.timingTechnology)?.label ?? "RM TrackR transponders"],
      ["Transponder (or RFID tag #) for check-in", v.requireTransponder ? "Required" : "Optional"],
      ["Group race", v.groupRace ? `Yes, ${v.ridersPerGroup || "?"} riders per team. Each team member's transponder counts toward the team` : "No"],
      ["Quick Check-In", v.quickCheckinEnabled ? `On. ${quickCheckinRequirementsSummary(v.quickCheckinRequirements)}` : "Off (staff check riders in at the gate)"],
    ];

    return (
      <div className="space-y-3">
        <ReviewSection title="Event Basics" onEdit={() => editFromReview("basics")} rows={basics} />
        <ReviewSection title="Registration & Rules" onEdit={() => editFromReview("registration")} rows={registration} />
        <ReviewSection title="Classes & Series" onEdit={() => editFromReview("classes")} rows={classRows} />
        <ReviewSection title="Fees & Add-Ons" onEdit={() => editFromReview("fees")} rows={fees} />
        <ReviewSection title="Timing & Check-In" onEdit={() => editFromReview("timing")} rows={timing} />
      </div>
    );
  };

  const todayStr = format(new Date(), "yyyy-MM-dd");

  // A race_day event whose effective end date has already passed is "past but
  // unpublished" — the race happened but the organizer hasn't finalized it yet.
  // We never change the DB status; this is a display-layer reclassification only.
  const isPastRaceDay = (e: { status: string; date: string; endDate?: string | null }) => {
    if (e.status !== "race_day") return false;
    const endStr = e.endDate ? String(e.endDate).substring(0, 10) : e.date.substring(0, 10);
    return endStr < todayStr;
  };

  const draftCount = (events ?? []).filter(e => e.status === "draft").length;

  const filteredEvents = (() => {
    const q = isSuperAdmin ? searchQuery.trim().toLowerCase() : "";
    let all = (events ?? []).filter(e => {
      if (!q) return true;
      return (
        e.name?.toLowerCase().includes(q) ||
        (e.location ?? "").toLowerCase().includes(q) ||
        (e.state ?? "").toLowerCase().includes(q) ||
        ((e as any).clubName ?? "").toLowerCase().includes(q)
      );
    });
    if (filter === "upcoming") {
      return [...all]
        .filter(e => e.status !== "completed" && !isPastRaceDay(e))
        .sort((a, b) => a.date.localeCompare(b.date))
        .slice(0, 10);
    }
    return all.filter(e => {
      if (filter === "all") return true;
      if (filter === "draft") return e.status === "draft";
      if (filter === "registration_open") return e.status === "registration_open";
      // Race Day tab: only events actively happening today, not stale past events
      if (filter === "race_day") return (e.status === "race_day" || e.date.substring(0, 10) === todayStr) && !isPastRaceDay(e);
      // Completed tab: actual completed events + past race_day events (shown as Unpublished)
      if (filter === "completed") return e.status === "completed" || isPastRaceDay(e);
      return true;
    });
  })();

  return (
    <div className="p-8 max-w-6xl mx-auto space-y-8">
      <div className="flex justify-between items-center">
        <div>
          <h1 className="text-4xl font-heading font-bold uppercase tracking-tight">Events</h1>
          <p className="text-muted-foreground mt-1">Manage your club's race events.</p>
        </div>
        
        <div className="flex items-center gap-2">
          {isDesktop && (
            <Button
              variant="outline"
              size="sm"
              onClick={handleSyncFromCloud}
              disabled={isSyncing}
              className="font-heading uppercase tracking-wider"
            >
              {isSyncing ? (
                <><Loader2 size={14} className="mr-1.5 animate-spin" /> Syncing...</>
              ) : (
                <><RefreshCw size={14} className="mr-1.5" /> Sync from Cloud</>
              )}
            </Button>
          )}
        <Dialog open={isCreateOpen} onOpenChange={(open) => { if (!open && isCreateBusy) return; setIsCreateOpen(open); if (!open) resetCreateForm(); }}>
          <DialogTrigger asChild>
            <Button className="font-heading uppercase tracking-wider">
              <Plus size={16} className="mr-2" /> Create Event
            </Button>
          </DialogTrigger>
          <DialogContent ref={createDialogRef} className="sm:max-w-2xl max-h-[90vh] overflow-y-auto top-[5vh] translate-y-0">
            <DialogHeader>
              <DialogTitle className="font-heading uppercase text-xl">Create New Event</DialogTitle>
            </DialogHeader>
            <Form {...form}>
              <form onSubmit={onCreateFormSubmit} className="space-y-4">
                {/* Progress: steps already reached can be reopened */}
                <ol className="flex items-center gap-1.5" aria-label="Create event steps">
                  {CREATE_STEPS.map((s, i) => {
                    const done = i < createStepIndex;
                    const current = i === createStepIndex;
                    const reachable = !current && i <= createMaxStep && !isCreateBusy;
                    return (
                      <li key={s.id} className={`flex items-center gap-1.5 min-w-0 ${i < CREATE_STEPS.length - 1 ? "flex-auto" : ""}`}>
                        <button
                          type="button"
                          disabled={!reachable}
                          onClick={() => { setEditingFromReview(false); setCreateStep(s.id); }}
                          aria-current={current ? "step" : undefined}
                          aria-label={`Step ${i + 1}: ${s.label}`}
                          className="flex items-center gap-1.5 min-w-0 shrink-0 disabled:cursor-default enabled:hover:opacity-80"
                        >
                          <span className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-xs font-bold ${
                            current ? "bg-primary text-primary-foreground"
                              : done || i <= createMaxStep ? "bg-foreground text-background"
                              : "border-2 border-input text-muted-foreground"
                          }`}>
                            {done ? <Check size={12} /> : i + 1}
                          </span>
                          <span className={`hidden lg:inline text-[11px] font-heading font-bold uppercase tracking-wider truncate ${current ? "text-foreground" : "text-muted-foreground"}`}>{s.short}</span>
                        </button>
                        {i < CREATE_STEPS.length - 1 && <span aria-hidden className={`h-0.5 min-w-3 flex-1 rounded-full ${done ? "bg-foreground" : "bg-border"}`} />}
                      </li>
                    );
                  })}
                </ol>
                <div className="border-b pb-3">
                  <p className="text-xs font-bold uppercase tracking-widest text-primary">Step {createStepIndex + 1} of {CREATE_STEPS.length}</p>
                  <h3 className="font-heading font-bold uppercase text-lg leading-tight mt-0.5">{currentCreateStep.label}</h3>
                  <p className="text-sm text-muted-foreground mt-0.5">{currentCreateStep.hint}</p>
                  {createStep !== "review" && (
                    <p className="text-xs text-muted-foreground mt-1.5">
                      {/* Classes and purchase options are only required fields once a row is added. */}
                      {(createStep === "classes" ? fields.length > 0 : createStep === "fees" ? purchaseOptionFields.length > 0 : currentCreateStep.hasRequired)
                        ? <><span className="text-destructive">*</span> Required. Everything else is optional.</>
                        : "Everything on this step is optional."}
                    </p>
                  )}
                </div>

                {createStep === "basics" && (
                  <div className="space-y-4">
                    <FormField
                      control={form.control}
                      name="raceStyle"
                      render={({ field }) => (
                        <FormItem>
                          <FormLabel>Race Style <span className="text-destructive">*</span></FormLabel>
                          <Select onValueChange={field.onChange} value={field.value}>
                            <FormControl>
                              <SelectTrigger>
                                <SelectValue placeholder="Select race style" />
                              </SelectTrigger>
                            </FormControl>
                            <SelectContent>
                              <SelectItem value="motocross">Motocross / Supercross</SelectItem>
                              <SelectItem value="enduro">Enduro</SelectItem>
                              <SelectItem value="cross_country">Cross Country / Desert</SelectItem>
                            </SelectContent>
                          </Select>
                          <FormMessage />
                        </FormItem>
                      )}
                    />

                    {isSuperAdmin && (
                      <FormField
                        control={form.control}
                        name="clubId"
                        render={({ field }) => (
                          <FormItem>
                            <FormLabel>Club <span className="text-destructive">*</span></FormLabel>
                            <Select
                              onValueChange={(v) => field.onChange(Number(v))}
                              value={field.value ? String(field.value) : ""}
                            >
                              <FormControl>
                                <SelectTrigger>
                                  <SelectValue placeholder="Select a club" />
                                </SelectTrigger>
                              </FormControl>
                              <SelectContent>
                                {clubs?.map(c => (
                                  <SelectItem key={c.id} value={String(c.id)}>{c.name}</SelectItem>
                                ))}
                              </SelectContent>
                            </Select>
                            <FormMessage />
                          </FormItem>
                        )}
                      />
                    )}

                    <FormField
                      control={form.control}
                      name="name"
                      render={({ field }) => (
                        <FormItem>
                          <FormLabel>Event Name <span className="text-destructive">*</span></FormLabel>
                          <FormControl><Input placeholder="Spring Classic" {...field} /></FormControl>
                          <FormMessage />
                        </FormItem>
                      )}
                    />

                    <FormField
                      control={form.control}
                      name="date"
                      render={({ field }) => (
                        <FormItem>
                          <FormLabel>Race Date <span className="text-destructive">*</span></FormLabel>
                          <FormControl><Input type="date" {...field} /></FormControl>
                          <FormMessage />
                        </FormItem>
                      )}
                    />

                    {/* Group race: each registration is a team that shares one result. */}
                    <FormField
                      control={form.control}
                      name="groupRace"
                      render={({ field }) => (
                        <FormItem className="flex items-start gap-2 space-y-0">
                          <FormControl>
                            <Checkbox checked={field.value} onCheckedChange={v => {
                              field.onChange(!!v);
                              if (v && !form.getValues("ridersPerGroup")) form.setValue("ridersPerGroup", 2, { shouldDirty: true });
                            }} />
                          </FormControl>
                          <div className="space-y-0.5">
                            <FormLabel className="cursor-pointer font-normal">Group race</FormLabel>
                            <p className="text-xs text-muted-foreground">Teams register together and take turns riding. Each rider uses their own RFID tag or RM TrackR, and every rider's laps add up to the team's total.</p>
                          </div>
                        </FormItem>
                      )}
                    />
                    {form.watch("groupRace") && (
                      <FormField
                        control={form.control}
                        name="ridersPerGroup"
                        render={({ field }) => (
                          <FormItem className="pl-6">
                            <FormLabel>Riders per group</FormLabel>
                            <FormControl><Input type="number" inputMode="numeric" min={2} max={20} step={1} className="w-28" {...field} value={field.value ?? ""} /></FormControl>
                            <p className="text-xs text-muted-foreground">How many riders are on each team (2 to 20).</p>
                            <FormMessage />
                          </FormItem>
                        )}
                      />
                    )}

                    {/* Multi-day toggle + end date */}
                    <FormField
                      control={form.control}
                      name="multiDay"
                      render={({ field }) => (
                        <FormItem className="flex items-center gap-2 space-y-0">
                          <FormControl>
                            <Checkbox checked={field.value} onCheckedChange={field.onChange} />
                          </FormControl>
                          <FormLabel className="cursor-pointer font-normal">Multi-day event</FormLabel>
                        </FormItem>
                      )}
                    />
                    {watchMultiDay && (
                      <FormField
                        control={form.control}
                        name="endDate"
                        render={({ field }) => (
                          <FormItem>
                            <FormLabel>End Date <span className="text-muted-foreground font-normal text-xs">(optional)</span></FormLabel>
                            <FormControl><Input type="date" {...field} /></FormControl>
                            <FormMessage />
                          </FormItem>
                        )}
                      />
                    )}

                    <FormField
                      control={form.control}
                      name="trackName"
                      render={({ field }) => (
                        <FormItem>
                          <FormLabel>Track Name <span className="text-destructive">*</span></FormLabel>
                          {/* Library quick-selects */}
                          {trackLibrary.length > 0 && (
                            <div className="flex flex-wrap gap-1.5">
                              {trackLibrary.map(t => (
                                <button
                                  key={t.id}
                                  type="button"
                                  onClick={() => selectLibraryTrack(t)}
                                  className={`inline-flex items-center gap-1 text-xs px-2.5 py-1 rounded-full border transition-all ${
                                    selectedLibraryTrackId === t.id
                                      ? "border-primary bg-primary text-primary-foreground"
                                      : "border-input bg-muted/40 hover:border-primary/50 text-foreground"
                                  }`}
                                >
                                  {selectedLibraryTrackId === t.id ? <Check size={10} /> : <MapPin size={10} />}
                                  {t.name}
                                </button>
                              ))}
                            </div>
                          )}
                          <FormControl>
                            <Input
                              placeholder="Thunder Valley MX"
                              {...field}
                              onChange={(e) => onTrackNameTyped(e.target.value, field.onChange)}
                            />
                          </FormControl>
                          <p className="text-xs text-muted-foreground">
                            {selectedLibraryTrackId
                              ? "From your track library. Changes to the address are saved to it."
                              : "A new track is saved to your track library when you create the event."}
                          </p>
                          <FormMessage />
                        </FormItem>
                      )}
                    />

                    {/* Street address + ZIP */}
                    <div className="grid grid-cols-[1fr_8rem] gap-4">
                      <FormField
                        control={form.control}
                        name="trackAddress"
                        render={({ field }) => (
                          <FormItem>
                            <FormLabel>Street Address <span className="text-destructive">*</span></FormLabel>
                            <FormControl><Input placeholder="1234 County Road 5" autoComplete="street-address" {...field} /></FormControl>
                            <FormMessage />
                          </FormItem>
                        )}
                      />
                      <FormField
                        control={form.control}
                        name="trackZip"
                        render={({ field }) => (
                          <FormItem>
                            <FormLabel>ZIP <span className="text-destructive">*</span></FormLabel>
                            <FormControl><Input placeholder="80014" inputMode="numeric" autoComplete="postal-code" {...field} /></FormControl>
                            <FormMessage />
                          </FormItem>
                        )}
                      />
                    </div>

                    {/* City + State */}
                    <div className="grid grid-cols-2 gap-4">
                      <FormField
                        control={form.control}
                        name="location"
                        render={({ field }) => (
                          <FormItem>
                            <FormLabel>City <span className="text-destructive">*</span></FormLabel>
                            <FormControl><Input placeholder="Denver" {...field} /></FormControl>
                            <FormMessage />
                          </FormItem>
                        )}
                      />
                      <FormField
                        control={form.control}
                        name="state"
                        render={({ field }) => (
                          <FormItem>
                            <FormLabel>State <span className="text-destructive">*</span></FormLabel>
                            <FormControl>
                              <StateSelect value={field.value} onChange={field.onChange} />
                            </FormControl>
                            <FormMessage />
                          </FormItem>
                        )}
                      />
                    </div>

                    {/* Event Image */}
                    <div className="space-y-1.5 pt-2">
                      <label className="text-sm font-medium flex items-center gap-1.5">
                        <ImageIcon size={14} className="text-primary" /> Event Image <span className="text-muted-foreground font-normal text-xs">(optional)</span>
                      </label>
                      <input
                        id="create-event-img"
                        type="file"
                        accept="image/jpeg,image/png,image/gif,image/webp"
                        className="hidden"
                        onChange={e => {
                          const f = e.target.files?.[0];
                          if (!f) return;
                          e.target.value = "";
                          if (!ALLOWED_IMAGE_TYPES.includes(f.type)) {
                            setImgValidationError("Unsupported file type. Please upload a JPEG, PNG, GIF, or WebP image.");
                            return;
                          }
                          if (f.size > MAX_IMAGE_BYTES) {
                            setImgValidationError("Image is too large. Maximum size is 10 MB — try compressing it first.");
                            return;
                          }
                          setImgValidationError(null);
                          setPendingImageFile(f);
                        }}
                      />
                      {pendingImageFile ? (
                        <div className="flex flex-wrap items-center gap-3 p-3 rounded-md border bg-muted/40">
                          <ImageIcon size={16} className="text-primary shrink-0" />
                          <span className="text-sm flex-1 truncate min-w-0">{pendingImageFile.name}</span>
                          <label className="flex items-center gap-1.5 cursor-pointer select-none text-xs text-muted-foreground shrink-0">
                            <Checkbox checked={removeBgOnCreate} onCheckedChange={v => setRemoveBgOnCreate(!!v)} />
                            Remove background
                          </label>
                          <button type="button" aria-label="Remove image" onClick={() => { setPendingImageFile(null); setImgValidationError(null); }} className="text-muted-foreground hover:text-destructive shrink-0">
                            <X size={14} />
                          </button>
                        </div>
                      ) : (
                        <label htmlFor="create-event-img" className="flex items-center justify-center gap-2 p-3 rounded-md border border-dashed text-sm text-muted-foreground hover:text-foreground hover:border-primary cursor-pointer transition-colors">
                          <Upload size={14} /> Choose image
                        </label>
                      )}
                      {imgValidationError && (
                        <p className="text-sm text-destructive font-medium flex items-center gap-1.5 mt-1">
                          {imgValidationError}
                        </p>
                      )}
                      {!imgValidationError && (
                        <p className="text-xs text-muted-foreground mt-1">JPEG, PNG, GIF, or WebP · Max 10 MB</p>
                      )}
                    </div>
                  </div>
                )}

                {createStep === "registration" && (
                  <div className="space-y-4">
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                      <FormField
                        control={form.control}
                        name="registrationOpen"
                        render={({ field }) => (
                          <FormItem>
                            <FormLabel>Registration Opens <span className="text-muted-foreground font-normal text-xs">(optional)</span></FormLabel>
                            <FormControl>
                              <DateTimePicker value={field.value ?? ""} onChange={field.onChange} />
                            </FormControl>
                            <FormMessage />
                          </FormItem>
                        )}
                      />
                      <FormField
                        control={form.control}
                        name="registrationClose"
                        render={({ field }) => (
                          <FormItem>
                            <FormLabel>Registration Closes <span className="text-muted-foreground font-normal text-xs">(optional)</span></FormLabel>
                            <FormControl>
                              <DateTimePicker value={field.value ?? ""} onChange={field.onChange} />
                            </FormControl>
                            <FormMessage />
                          </FormItem>
                        )}
                      />
                    </div>

                    {/* Registration requirement checkboxes */}
                    <div className="space-y-2 pt-1">
                      <FormField
                        control={form.control}
                        name="requireAma"
                        render={({ field }) => (
                          <FormItem className="flex items-center gap-2 space-y-0">
                            <FormControl>
                              <Checkbox
                                checked={field.value}
                                onCheckedChange={field.onChange}
                              />
                            </FormControl>
                            <FormLabel className="cursor-pointer font-normal">Require AMA #</FormLabel>
                          </FormItem>
                        )}
                      />
                      <FormField
                        control={form.control}
                        name="requireClubId"
                        render={({ field }) => (
                          <FormItem className="flex items-center gap-2 space-y-0">
                            <FormControl>
                              <Checkbox
                                checked={field.value}
                                onCheckedChange={field.onChange}
                              />
                            </FormControl>
                            <FormLabel className="cursor-pointer font-normal">Require Club ID #</FormLabel>
                          </FormItem>
                        )}
                      />
                      <FormField
                        control={form.control}
                        name="noDuplicateBibs"
                        render={({ field }) => (
                          <FormItem className="flex items-center gap-2 space-y-0">
                            <FormControl>
                              <Checkbox
                                checked={field.value}
                                onCheckedChange={field.onChange}
                              />
                            </FormControl>
                            <FormLabel className="cursor-pointer font-normal">Do not allow duplicate race numbers</FormLabel>
                          </FormItem>
                        )}
                      />
                      {!isSuperAdmin && (() => {
                        const hasWaiverText = !!(clubSettingsData?.riderAcknowledgement?.trim() || (clubSettingsData as any)?.waiverPdfUrl);
                        return hasWaiverText ? (
                          <FormField
                            control={form.control}
                            name="requireWaiver"
                            render={({ field }) => (
                              <FormItem className="flex items-center gap-2 space-y-0">
                                <FormControl>
                                  <Checkbox
                                    checked={field.value}
                                    onCheckedChange={field.onChange}
                                  />
                                </FormControl>
                                <FormLabel className="cursor-pointer font-normal">Require rider acknowledgement form</FormLabel>
                              </FormItem>
                            )}
                          />
                        ) : (
                          <Tooltip>
                            <TooltipTrigger asChild>
                              <div className="flex items-center gap-2 cursor-default">
                                <Checkbox disabled checked={false} />
                                <span className="text-sm text-muted-foreground">Require rider acknowledgement form</span>
                                <Info size={14} className="text-muted-foreground" />
                              </div>
                            </TooltipTrigger>
                            <TooltipContent side="right" className="max-w-64">
                              Add your rider acknowledgement form first (Team → Forms).
                            </TooltipContent>
                          </Tooltip>
                        );
                      })()}

                      {!isSuperAdmin && (() => {
                        const hasLiabilityWaiverText = !!((clubSettingsData as any)?.liabilityWaiverText?.trim() || (clubSettingsData as any)?.liabilityWaiverPdfUrl);
                        return hasLiabilityWaiverText ? (
                          <FormField
                            control={form.control}
                            name="requireLiabilityWaiver"
                            render={({ field }) => (
                              <FormItem className="flex items-center gap-2 space-y-0">
                                <FormControl>
                                  <Checkbox
                                    checked={field.value}
                                    onCheckedChange={field.onChange}
                                  />
                                </FormControl>
                                <FormLabel className="cursor-pointer font-normal">Require liability waiver e-signature</FormLabel>
                              </FormItem>
                            )}
                          />
                        ) : (
                          <Tooltip>
                            <TooltipTrigger asChild>
                              <div className="flex items-center gap-2 cursor-default">
                                <Checkbox disabled checked={false} />
                                <span className="text-sm text-muted-foreground">Require liability waiver e-signature</span>
                                <Info size={14} className="text-muted-foreground" />
                              </div>
                            </TooltipTrigger>
                            <TooltipContent side="right" className="max-w-64">
                              Upload your liability waiver first (Team → Forms).
                            </TooltipContent>
                          </Tooltip>
                        );
                      })()}
                    </div>

                    {/* Scoring Format dropdown */}
                    <FormField
                      control={form.control}
                      name="scoringTableId"
                      render={({ field }) => (
                        <FormItem>
                          <FormLabel>Scoring Format <span className="text-muted-foreground font-normal text-xs">(optional)</span></FormLabel>
                          <Select
                            value={field.value != null ? String(field.value) : "none"}
                            onValueChange={(v) => field.onChange(v === "none" ? undefined : Number(v))}
                          >
                            <FormControl>
                              <SelectTrigger>
                                <SelectValue placeholder="Select scoring format (optional)" />
                              </SelectTrigger>
                            </FormControl>
                            <SelectContent>
                              <SelectItem value="none">None</SelectItem>
                              {(pointsTables ?? []).map(t => (
                                <SelectItem key={t.id} value={String(t.id)}>
                                  {t.name}{t.isSystemDefault ? " ★" : ""}
                                </SelectItem>
                              ))}
                            </SelectContent>
                          </Select>
                          <p className="text-xs text-muted-foreground">
                            {form.watch("raceStyle") === "enduro"
                              ? "Enduro: riders are ranked by total test time (plus time-check penalties). A scoring table here only sets series points by each class's overall finish."
                              : "Supercross formats generate Heats + Main Event. AMA/Olympic generate Motos."}
                          </p>
                        </FormItem>
                      )}
                    />

                    <FormField
                      control={form.control}
                      name="amaEventId"
                      render={({ field }) => (
                        <FormItem>
                          <FormLabel>AMA Event ID <span className="text-muted-foreground font-normal text-xs">(optional)</span></FormLabel>
                          <FormControl>
                            <Input placeholder="e.g. 12345" {...field} />
                          </FormControl>
                          <p className="text-xs text-muted-foreground">Used for AMA report export.</p>
                          <FormMessage />
                        </FormItem>
                      )}
                    />
                  </div>
                )}

                {createStep === "classes" && (
                  <div className="space-y-4">
                    {/* Race Classes */}
                    <div>
                      <div className="flex items-center justify-between mb-3">
                        <p className="text-xs font-bold uppercase tracking-widest text-muted-foreground flex items-center gap-1.5">
                          <Flag size={12} /> Race Classes
                        </p>
                      </div>
                      <div className="space-y-2">
                        {defaultClasses.length > 0 && (
                          <div className="mb-3">
                            <div className="flex items-center justify-between mb-2">
                              <p className="text-xs font-bold uppercase tracking-widest text-muted-foreground">Club Classes</p>
                              {defaultClasses.some(cls => !fields.some(f => f.name === cls.name)) && (
                                <button
                                  type="button"
                                  onClick={() => {
                                    const unselected = defaultClasses.filter(cls => !fields.some(f => f.name === cls.name));
                                    unselected.forEach(cls => append({ name: cls.name, maxRiders: "", seriesIds: [], details: cls.details ?? "" }));
                                  }}
                                  className="text-xs text-primary hover:text-primary/80 font-semibold transition-colors"
                                >
                                  Select All
                                </button>
                              )}
                            </div>
                            <div className="flex flex-wrap gap-1.5">
                              {defaultClasses.map(cls => {
                                const isActive = fields.some(f => f.name === cls.name);
                                return (
                                  <button
                                    key={cls.id}
                                    type="button"
                                    onClick={() => {
                                      if (isActive) {
                                        const idx = fields.findIndex(f => f.name === cls.name);
                                        if (idx !== -1) { remove(idx); setExpandedCreateDetailRows(prev => { const next = new Set<number>(); prev.forEach(i => { if (i < idx) next.add(i); else if (i > idx) next.add(i - 1); }); return next; }); }
                                      } else {
                                        append({ name: cls.name, maxRiders: "", seriesIds: [], details: cls.details ?? "" });
                                      }
                                    }}
                                    className={
                                      isActive
                                        ? "inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-medium border cursor-pointer transition-colors bg-primary text-primary-foreground border-primary"
                                        : "inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-medium border cursor-pointer transition-colors bg-muted text-muted-foreground border-border hover:border-primary/50 hover:text-foreground"
                                    }
                                  >
                                    {cls.name}
                                  </button>
                                );
                              })}
                            </div>
                          </div>
                        )}
                        {fields.length > 0 && (
                          <div className="hidden sm:grid grid-cols-[1fr_1fr_140px_32px_32px] gap-2 mb-1">
                            <span className="text-xs font-bold uppercase tracking-wider text-muted-foreground px-1">Class Name <span className="text-destructive">*</span></span>
                            <span className="text-xs font-bold uppercase tracking-wider text-muted-foreground px-1">Series</span>
                            <span className="text-xs font-bold uppercase tracking-wider text-muted-foreground px-1">Max Riders</span>
                            <span />
                            <span />
                          </div>
                        )}
                        {fields.length > 0 && (
                          <p className="sm:hidden text-xs text-muted-foreground">Class name <span className="text-destructive">*</span> is required for each class. Series and max riders are optional.</p>
                        )}
                        {fields.map((field, index) => (
                          <div key={field.id} className="space-y-1">
                          <div className="grid grid-cols-2 sm:grid-cols-[1fr_1fr_140px_32px_32px] gap-2 items-start">
                            <FormField
                              control={form.control}
                              name={`raceClasses.${index}.name`}
                              render={({ field }) => (
                                <FormItem className="col-span-2 sm:col-span-1">
                                  <FormControl>
                                    <Input placeholder="e.g. 450 Pro" aria-label={`Class ${index + 1} name`} {...field} />
                                  </FormControl>
                                  <FormMessage />
                                </FormItem>
                              )}
                            />
                            <FormField
                              control={form.control}
                              name={`raceClasses.${index}.seriesIds`}
                              render={({ field: seriesField }) => {
                                const selected: number[] = seriesField.value ?? [];
                                const seriesOptions = clubSeriesList ?? [];
                                const label = selected.length === 0
                                  ? "None"
                                  : selected.length === 1
                                    ? (seriesOptions.find(s => s.id === selected[0])?.name ?? "1 series")
                                    : `${selected.length} series`;
                                return (
                                  <FormItem>
                                    <Popover>
                                      <PopoverTrigger asChild>
                                        <Button
                                          variant="field"
                                          size="field"
                                          role="combobox"
                                          className="w-full"
                                          type="button"
                                          aria-label={`Class ${index + 1} series: ${label}`}
                                        >
                                          <span className="truncate text-sm"><span className="sm:hidden text-muted-foreground">Series: </span>{label}</span>
                                          <ChevronsUpDown size={14} className="ml-1 shrink-0 opacity-50" />
                                        </Button>
                                      </PopoverTrigger>
                                      <PopoverContent className="w-60 p-2" align="start">
                                        {seriesOptions.length === 0 ? (
                                          <p className="text-xs text-muted-foreground p-1">No series found for this club.</p>
                                        ) : (
                                          seriesOptions.map(s => {
                                            const checked = selected.includes(s.id);
                                            return (
                                              <div role="checkbox" aria-checked={checked} tabIndex={0} onKeyDown={activateOnKey}
                                                key={s.id}
                                                className="flex items-center gap-2 px-2 py-1.5 rounded hover:bg-muted cursor-pointer"
                                                onClick={() => {
                                                  if (checked) {
                                                    seriesField.onChange(selected.filter(id => id !== s.id));
                                                  } else {
                                                    seriesField.onChange([...selected, s.id]);
                                                  }
                                                }}
                                              >
                                                <div className={`h-4 w-4 rounded border flex items-center justify-center shrink-0 ${checked ? "bg-primary border-primary" : "border-input"}`}>
                                                  {checked && <Check size={10} className="text-primary-foreground" />}
                                                </div>
                                                <span className="text-sm">{s.name}</span>
                                              </div>
                                            );
                                          })
                                        )}
                                      </PopoverContent>
                                    </Popover>
                                    <FormMessage />
                                  </FormItem>
                                );
                              }}
                            />
                            <FormField
                              control={form.control}
                              name={`raceClasses.${index}.maxRiders`}
                              render={({ field }) => (
                                <FormItem>
                                  <FormControl>
                                    <Input
                                      type="number" inputMode="numeric"
                                      min="1"
                                      placeholder="Unlimited"
                                      aria-label={`Class ${index + 1} max riders`}
                                      {...field}
                                      value={field.value ?? ""}
                                    />
                                  </FormControl>
                                  <FormMessage />
                                </FormItem>
                              )}
                            />
                            <div className="col-span-2 flex justify-end gap-2 sm:contents">
                            <Button
                              type="button"
                              variant="ghost"
                              size="icon"
                              title={expandedCreateDetailRows.has(index) ? "Hide details" : "Add class rules / details"}
                              aria-label={expandedCreateDetailRows.has(index) ? `Hide class ${index + 1} details` : `Add class ${index + 1} rules / details`}
                              aria-expanded={expandedCreateDetailRows.has(index)}
                              className={`h-9 w-8 mt-0 ${expandedCreateDetailRows.has(index) ? "text-primary bg-primary/10" : "text-muted-foreground hover:text-primary hover:bg-primary/10"}`}
                              onClick={() => setExpandedCreateDetailRows(prev => {
                                const next = new Set(prev);
                                if (next.has(index)) next.delete(index); else next.add(index);
                                return next;
                              })}
                            >
                              <Info size={14} />
                            </Button>
                            <Button
                              type="button"
                              variant="ghost"
                              size="icon"
                              className="h-9 w-8 text-muted-foreground hover:text-destructive hover:bg-destructive/10 mt-0"
                              aria-label={`Remove class ${index + 1}`}
                              onClick={() => {
                                remove(index);
                                setExpandedCreateDetailRows(prev => {
                                  const next = new Set<number>();
                                  prev.forEach(i => { if (i < index) next.add(i); else if (i > index) next.add(i - 1); });
                                  return next;
                                });
                              }}
                            >
                              <Trash2 size={14} />
                            </Button>
                            </div>
                            </div>
                            {expandedCreateDetailRows.has(index) && (
                              <FormField
                                control={form.control}
                                name={`raceClasses.${index}.details`}
                                render={({ field }) => (
                                  <FormItem>
                                    <FormControl>
                                      <textarea
                                        {...field}
                                        rows={3}
                                        aria-label={`Class ${index + 1} rules and details`}
                                        placeholder="Class rules, eligibility requirements, bike specs, or any other details riders should know…"
                                        className="w-full rounded-md border border-input bg-transparent px-3 py-2 text-sm shadow-sm placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring resize-none"
                                      />
                                    </FormControl>
                                    <FormMessage />
                                  </FormItem>
                                )}
                              />
                            )}
                          </div>
                        ))}
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          className="w-full gap-2 border-dashed font-heading uppercase tracking-wider text-muted-foreground hover:text-foreground mt-1"
                          onClick={() => append({ name: "", maxRiders: "", seriesIds: [], details: "" })}
                        >
                          <Plus size={14} /> Add Class
                        </Button>
                      </div>
                    </div>

                    {filteredSeriesList.length > 0 && (
                      <div className="space-y-1.5">
                        <label className="text-sm font-medium">Apply Series to All Classes <span className="text-muted-foreground font-normal text-xs">(optional)</span></label>
                        <Popover>
                          <PopoverTrigger asChild>
                            <Button
                              variant="field"
                              size="field"
                              role="combobox"
                              className="w-full"
                              type="button"
                              aria-label="Apply series to all classes"
                            >
                              <span className="truncate text-sm">
                                {createSeriesIds.length === 0
                                  ? "None"
                                  : createSeriesIds.length === 1
                                    ? (filteredSeriesList.find(s => s.id === createSeriesIds[0])?.name ?? "1 series")
                                    : `${createSeriesIds.length} series`}
                              </span>
                              <ChevronsUpDown size={14} className="ml-1 shrink-0 opacity-50" />
                            </Button>
                          </PopoverTrigger>
                          <PopoverContent className="w-72 p-2" align="start">
                            {filteredSeriesList.map(s => {
                              const checked = createSeriesIds.includes(s.id);
                              return (
                                <div role="checkbox" aria-checked={checked} tabIndex={0} onKeyDown={activateOnKey}
                                  key={s.id}
                                  className="flex items-center gap-2 px-2 py-1.5 rounded hover:bg-muted cursor-pointer"
                                  onClick={() => setCreateSeriesIds(checked
                                    ? createSeriesIds.filter(id => id !== s.id)
                                    : [...createSeriesIds, s.id]
                                  )}
                                >
                                  <div className={`h-4 w-4 rounded border flex items-center justify-center shrink-0 ${checked ? "bg-primary border-primary" : "border-input"}`}>
                                    {checked && <Check size={10} className="text-primary-foreground" />}
                                  </div>
                                  <span className="text-sm">{s.name} <span className="text-muted-foreground">({s.season})</span></span>
                                </div>
                              );
                            })}
                          </PopoverContent>
                        </Popover>
                        <p className="text-xs text-muted-foreground">Selected series are applied to every class above. Use the per-class dropdown for individual overrides.</p>
                        {clubSeriesList.length > filteredSeriesList.length && (
                          <p className="text-xs text-muted-foreground">Only series with a matching scoring format are shown.</p>
                        )}
                      </div>
                    )}

                    {/* Brand Contingencies */}
                    {!isSuperAdmin && (() => {
                      const allKnown = [...new Set([...libraryContingencies, ...createContingencyBrands])];
                      const handleAddBrand = () => {
                        const trimmed = createNewBrandInput.trim();
                        if (!trimmed || allKnown.includes(trimmed)) { setCreateNewBrandInput(""); return; }
                        const updatedLibrary = [...libraryContingencies, trimmed];
                        setCreateContingencyBrands(prev => [...prev, trimmed]);
                        setCreateNewBrandInput("");
                        if (sessionClubId) {
                          putClubSettings.mutate({ clubId: sessionClubId, data: { brandContingencies: updatedLibrary } as any });
                        }
                      };
                      return (
                        <div className="space-y-2">
                          <div className="flex items-center gap-1.5">
                            <Flag size={13} className="text-muted-foreground" />
                            <label className="text-sm font-medium">Brand Contingencies <span className="text-muted-foreground font-normal text-xs">(optional)</span></label>
                          </div>
                          <div className="border rounded-lg p-3 space-y-2.5 bg-muted/20">
                            {allKnown.length === 0 && (
                              <p className="text-xs text-muted-foreground">No contingency brands yet — add one below.</p>
                            )}
                            {allKnown.length > 0 && (
                              <div className="flex flex-wrap gap-1.5">
                                {allKnown.map(brand => {
                                  const selected = createContingencyBrands.includes(brand);
                                  return (
                                    <button
                                      key={brand}
                                      type="button"
                                      onClick={() => setCreateContingencyBrands(selected
                                        ? createContingencyBrands.filter(b => b !== brand)
                                        : [...createContingencyBrands, brand]
                                      )}
                                      className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-xs font-medium border transition-colors ${
                                        selected
                                          ? "bg-primary text-primary-foreground border-primary"
                                          : "bg-background text-foreground border-input hover:bg-muted"
                                      }`}
                                    >
                                      {selected && <Check size={9} />}
                                      {brand}
                                    </button>
                                  );
                                })}
                              </div>
                            )}
                            <div className="flex gap-2">
                              <Input
                                placeholder="Add new brand…"
                                aria-label="New contingency brand"
                                value={createNewBrandInput}
                                onChange={e => setCreateNewBrandInput(e.target.value)}
                                onKeyDown={e => { if (e.key === "Enter") { e.preventDefault(); handleAddBrand(); } }}
                                className="h-8 text-sm"
                              />
                              <Button type="button" variant="outline" size="sm" className="h-8 px-3 shrink-0" aria-label="Add brand" onClick={handleAddBrand}>
                                <Plus size={14} />
                              </Button>
                            </div>
                          </div>
                        </div>
                      );
                    })()}
                  </div>
                )}

                {createStep === "fees" && (
                  <div className="space-y-4">
                    {/* Collect Payments checkbox */}
                    {!isSuperAdmin && (
                      <div className="flex items-center gap-2 pt-1">
                        {stripeReady ? (
                          <FormField
                            control={form.control}
                            name="paymentEnabled"
                            render={({ field }) => (
                              <FormItem className="flex items-center gap-2 space-y-0">
                                <FormControl>
                                  <Checkbox
                                    checked={field.value}
                                    onCheckedChange={field.onChange}
                                  />
                                </FormControl>
                                <FormLabel className="cursor-pointer font-normal">Collect Payments</FormLabel>
                              </FormItem>
                            )}
                          />
                        ) : (
                          <Tooltip>
                            <TooltipTrigger asChild>
                              <div className="flex items-center gap-2 cursor-default">
                                <Checkbox disabled checked={false} />
                                <span className="text-sm text-muted-foreground">Collect Payments</span>
                                <Info size={14} className="text-muted-foreground" />
                              </div>
                            </TooltipTrigger>
                            <TooltipContent side="right" className="max-w-64">
                              <>Set up Stripe Connect under <strong>Payments</strong> in the sidebar to collect entry fees.</>
                            </TooltipContent>
                          </Tooltip>
                        )}
                      </div>
                    )}

                    {/* Entry fee input (only when payment enabled) */}
                    {stripeReady && watchPaymentEnabled && (
                      <FormField
                        control={form.control}
                        name="entryFee"
                        render={({ field }) => (
                          <FormItem>
                            <FormLabel>Entry Fee ($) <span className="text-muted-foreground font-normal text-xs">(optional)</span></FormLabel>
                            <FormControl>
                              <Input
                                type="number" inputMode="decimal"
                                min="0"
                                step="0.01"
                                placeholder="0.00"
                                {...field}
                              />
                            </FormControl>
                            <FormMessage />
                          </FormItem>
                        )}
                      />
                    )}

                    {/* Early sign-up incentive period */}
                    {stripeReady && watchPaymentEnabled && (
                      <div className="space-y-3 pl-0.5">
                        <FormField
                          control={form.control}
                          name="earlyBirdEnabled"
                          render={({ field }) => (
                            <FormItem className="flex items-center gap-2 space-y-0">
                              <FormControl>
                                <Checkbox checked={field.value} onCheckedChange={field.onChange} />
                              </FormControl>
                              <FormLabel className="cursor-pointer font-normal">Add early sign-up incentive period</FormLabel>
                            </FormItem>
                          )}
                        />
                        {watchEarlyBirdEnabled && (
                          <div className="ml-6 grid grid-cols-2 gap-4">
                            <FormField
                              control={form.control}
                              name="earlyBirdFee"
                              render={({ field }) => (
                                <FormItem>
                                  <FormLabel>Early Bird Fee ($) <span className="text-muted-foreground font-normal text-xs">(optional)</span></FormLabel>
                                  <FormControl>
                                    <Input type="number" inputMode="decimal" min="0" step="0.01" placeholder="0.00" {...field} />
                                  </FormControl>
                                  <FormMessage />
                                </FormItem>
                              )}
                            />
                            <FormField
                              control={form.control}
                              name="earlyBirdEndsAt"
                              render={({ field }) => (
                                <FormItem>
                                  <FormLabel>Incentive Period Ends <span className="text-muted-foreground font-normal text-xs">(optional)</span></FormLabel>
                                  <FormControl>
                                    <Input type="date" {...field} />
                                  </FormControl>
                                  <p className="text-xs text-muted-foreground">Last day early fee applies (inclusive).</p>
                                  <FormMessage />
                                </FormItem>
                              )}
                            />
                          </div>
                        )}
                      </div>
                    )}

                    {/* RFID sticker fee (with online payments) */}
                    {stripeReady && watchPaymentEnabled && (
                      <div className="space-y-2 pl-0.5">
                        <FormField
                          control={form.control}
                          name="rfidStickerFee"
                          render={({ field }) => (
                            <FormItem className="ml-0">
                              <FormLabel>RFID Sticker Fee ($) <span className="text-muted-foreground font-normal text-xs">(optional)</span></FormLabel>
                              <FormControl>
                                <Input type="number" inputMode="decimal" min="0" step="0.01" placeholder="Leave blank if free" {...field} />
                              </FormControl>
                              <p className="text-xs text-muted-foreground">Charge riders for an RFID sticker at registration or at the gate.</p>
                              <FormMessage />
                            </FormItem>
                          )}
                        />
                      </div>
                    )}

                    {/* Transponder rental (RM TrackR). Paid online with the
                        entry when payments are on, otherwise collected at the gate. */}
                    {(
                      <div className="space-y-2 pl-0.5">
                        <FormField
                          control={form.control}
                          name="transponderRentalEnabled"
                          render={({ field }) => (
                            <FormItem className="flex items-center gap-2 space-y-0">
                              <FormControl>
                                <Checkbox checked={field.value} onCheckedChange={field.onChange} />
                              </FormControl>
                              <FormLabel className="cursor-pointer font-normal">Offer transponder rentals to riders</FormLabel>
                            </FormItem>
                          )}
                        />
                        {watchTransponderRentalEnabled && (
                          <FormField
                            control={form.control}
                            name="transponderRentalFee"
                            render={({ field }) => (
                              <FormItem className="ml-6">
                                <FormLabel>Rental Fee per Transponder ($) <span className="text-muted-foreground font-normal text-xs">(optional)</span></FormLabel>
                                <FormControl>
                                  <Input type="number" inputMode="decimal" min="0" step="0.01" placeholder="15.00" {...field} />
                                </FormControl>
                                  {!(stripeReady && watchPaymentEnabled) && (
                                    <p className="text-xs text-muted-foreground">Online payments are off, so riders pay the rental at the gate. Check-in shows it as owed.</p>
                                  )}
                                <FormMessage />
                              </FormItem>
                            )}
                          />
                        )}
                      </div>
                    )}

                    {/* Purchase Options */}
                    <div className="space-y-2 pt-1">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <p className="text-sm font-medium text-foreground">Purchase Options <span className="text-muted-foreground font-normal text-xs">(optional)</span></p>
                        <div className="flex flex-wrap gap-2">
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            onClick={() => appendPurchaseOption({ name: "", amount: "" })}
                          >
                            <Plus size={13} className="mr-1" /> Add Purchase Option
                          </Button>
                        </div>
                      </div>
                      <SellItemQuickAdd options={form.watch("purchaseOptions")} onAdd={o => appendPurchaseOption(o as any)} />
                      {purchaseOptionFields.length === 0 ? (
                        <p className="text-xs text-muted-foreground">
                          Add optional items riders can purchase at registration — gate fees, pit passes, etc.
                        </p>
                      ) : (
                        <div className="space-y-2">
                          <p className="text-xs text-muted-foreground">Name <span className="text-destructive">*</span> and price <span className="text-destructive">*</span> are required for each item.</p>
                          {purchaseOptionFields.map((optField, idx) => (
                            <div key={optField.id} className="flex flex-wrap sm:flex-nowrap gap-2 items-start">
                              <FormField
                                control={form.control}
                                name={`purchaseOptions.${idx}.name`}
                                render={({ field }) => (
                                  <FormItem className="w-full sm:w-auto sm:flex-1">
                                    <FormControl>
                                      <Input placeholder="Gate fee, pit pass…" aria-label={`Purchase option ${idx + 1} name`} {...field} readOnly={form.watch(`purchaseOptions.${idx}.optionId`) === RM_TRACKR_OPTION_ID} />
                                    </FormControl>
                                    <FormMessage />
                                  </FormItem>
                                )}
                              />
                              <FormField
                                control={form.control}
                                name={`purchaseOptions.${idx}.amount`}
                                render={({ field }) => (
                                  <FormItem className="flex-1 sm:flex-none sm:w-28">
                                    <FormControl>
                                      <div className="relative">
                                        <span className="absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground text-sm">$</span>
                                        <Input type="number" inputMode="decimal" min="0" step="0.01" placeholder="0.00" className="pl-6" aria-label={`Purchase option ${idx + 1} price`} {...field} readOnly={form.watch(`purchaseOptions.${idx}.optionId`) === RM_TRACKR_OPTION_ID} />
                                      </div>
                                    </FormControl>
                                    <FormMessage />
                                  </FormItem>
                                )}
                              />
                              <Button
                                type="button"
                                variant="ghost"
                                size="icon"
                                className="mt-0.5 shrink-0 text-muted-foreground hover:text-destructive"
                                aria-label={`Remove purchase option ${idx + 1}`}
                                onClick={() => removePurchaseOption(idx)}
                              >
                                <X size={14} />
                              </Button>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  </div>
                )}

                {createStep === "timing" && (
                  <div className="space-y-4">
                    {/* Timing technology: what check-in shows and asks for. */}
                    <FormField
                      control={form.control}
                      name="timingTechnology"
                      render={({ field }) => (
                        <FormItem>
                          <TimingTechnologyPicker value={field.value} onChange={v => field.onChange(v)} />
                          <FormMessage />
                        </FormItem>
                      )}
                    />

                    {/* Require a transponder (or RFID tag #) for check-in, for every race type. */}
                    <FormField
                      control={form.control}
                      name="requireTransponder"
                      render={({ field }) => (
                        <FormItem>
                          <RequireTimingNumberCheckbox checked={!!field.value} onChange={field.onChange} tech={watchTimingTechnology} />
                          {/* RM TrackR-only events also ask riders at registration: offer rentals or sales. */}
                          {field.value && watchTimingTechnology === "active_transponder" && (
                            <TransponderRequirementTip
                              rentalsOffered={!!watchTransponderRentalEnabled}
                              trackrOffered={form.watch("purchaseOptions").some(o => o.optionId === RM_TRACKR_OPTION_ID)}
                              onOfferRentals={() => form.setValue("transponderRentalEnabled", true, { shouldDirty: true })}
                              onOfferTrackr={() => appendPurchaseOption(trackrOption)}
                            />
                          )}
                          <FormMessage />
                        </FormItem>
                      )}
                    />

                    {/* Quick Check-In */}
                    <FormField
                      control={form.control}
                      name="quickCheckinEnabled"
                      render={({ field }) => (
                        <FormItem>
                          <FormLabel className="flex items-center gap-1.5">
                            <MapPin size={14} /> Quick Check-In
                          </FormLabel>
                          <p className="text-xs text-muted-foreground -mt-1 mb-2">
                            Let riders self-check-in from the rider app when they arrive within 1 mile of the track on race day.
                            You choose what riders need first (payment, timing tag, waivers and more).
                          </p>
                          <div className="grid grid-cols-2 gap-2">
                            {[
                              { value: true, label: "Enabled", desc: "Riders nearby get a check-in prompt" },
                              { value: false, label: "Disabled", desc: "Staff checks in riders at the gate" },
                            ].map(opt => (
                              <button
                                key={String(opt.value)}
                                type="button"
                                onClick={() => {
                                  // Turning it on asks what riders need first (everything checked to start).
                                  if (opt.value && !field.value) setQcReqOpen(true);
                                  field.onChange(opt.value);
                                }}
                                className={`flex flex-col items-start px-4 py-3 rounded-md border text-left transition-all ${
                                  field.value === opt.value
                                    ? "border-primary bg-primary/5 text-foreground"
                                    : "border-input bg-transparent text-muted-foreground hover:border-primary/50"
                                }`}
                              >
                                <span className={`text-sm font-semibold ${field.value === opt.value ? "text-primary" : ""}`}>{opt.label}</span>
                                <span className="text-xs mt-0.5">{opt.desc}</span>
                              </button>
                            ))}
                          </div>
                          {field.value && (
                            <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs mt-2">
                              <span className="text-muted-foreground">{quickCheckinRequirementsSummary(form.watch("quickCheckinRequirements"))}</span>
                              <button type="button" className="font-semibold text-primary underline underline-offset-2" onClick={() => setQcReqOpen(true)}>
                                Edit requirements
                              </button>
                            </div>
                          )}
                          <QuickCheckinRequirementsDialog
                            open={qcReqOpen}
                            onOpenChange={setQcReqOpen}
                            value={form.watch("quickCheckinRequirements")}
                            onSave={v => { form.setValue("quickCheckinRequirements", v, { shouldDirty: true }); setQcReqOpen(false); }}
                            context={{
                              paymentEnabled: !!watchPaymentEnabled,
                              requiresWaiver: !!(form.watch("requireWaiver") || form.watch("requireLiabilityWaiver")),
                            }}
                          />
                          {field.value && (
                            <p className="text-xs text-blue-700 bg-blue-50 border border-blue-200 rounded-md px-3 py-2 mt-2">
                              We'll look up the track's location when you save (add a street address for the best match). On race day riders get a phone notification when they arrive within 1 mile, then tap Check In in the rider app.
                            </p>
                          )}
                          <FormMessage />
                        </FormItem>
                      )}
                    />
                  </div>
                )}

                {createStep === "review" && renderCreateReview()}

                <div className="sticky -bottom-6 -mb-6 bg-background border-t pt-4 pb-6 -mx-6 px-6 mt-2 flex flex-wrap justify-between items-center gap-2">
                  <Button
                    type="button"
                    variant="outline"
                    disabled={isCreateBusy || createImgState === "processing" || createImgState === "uploading"}
                    onClick={onSaveAsDraft}
                    className="font-heading uppercase tracking-wider text-muted-foreground"
                  >
                    {isSavingDraft ? <><Loader2 size={14} className="mr-2 animate-spin" /> Saving…</> : <><Pencil size={14} className="mr-2" /> Save as Draft</>}
                  </Button>
                  <div className="flex gap-2 ml-auto">
                    {createStepIndex > 0 && (
                      <Button type="button" variant="outline" disabled={isCreateBusy} onClick={goToPreviousCreateStep} className="font-heading uppercase tracking-wider">
                        <ChevronLeft size={14} /> Back
                      </Button>
                    )}
                    {createStep === "review" ? (
                      <Button key="create" type="submit" disabled={isCreateBusy || createImgState === "processing" || createImgState === "uploading"} className="font-heading uppercase tracking-wider">
                        {createMutation.isPending && !isSavingDraft ? "Creating..." : createImgState === "processing" ? <><Loader2 size={14} className="mr-2 animate-spin" /> Removing background…</> : createImgState === "uploading" ? <><Loader2 size={14} className="mr-2 animate-spin" /> Uploading image…</> : "Create Event"}
                      </Button>
                    ) : (
                      <Button key="next" type="button" disabled={isCreateBusy} onClick={() => void goToNextCreateStep()} className="font-heading uppercase tracking-wider">
                        {editingFromReview ? "Back to Review" : createStepIndex === CREATE_STEPS.length - 2 ? "Review" : "Next"} <ChevronRight size={14} />
                      </Button>
                    )}
                  </div>
                </div>
              </form>
            </Form>
          </DialogContent>
        </Dialog>
        </div>
      </div>

      <Tabs value={filter} onValueChange={setFilter} className="w-full">
        <TabsList className="bg-muted">
          <TabsTrigger value="upcoming" className="font-heading uppercase">Upcoming</TabsTrigger>
          <TabsTrigger value="all" className="font-heading uppercase">All</TabsTrigger>
          <TabsTrigger value="draft" className="font-heading uppercase">
            Draft{draftCount > 0 && <span className="ml-1.5 inline-flex items-center justify-center bg-amber-500/20 text-amber-700 dark:text-amber-400 text-[10px] font-bold px-1.5 py-0.5 rounded-full leading-none">{draftCount}</span>}
          </TabsTrigger>
          <TabsTrigger value="registration_open" className="font-heading uppercase">Reg Open</TabsTrigger>
          <TabsTrigger value="race_day" className="font-heading uppercase">Race Day</TabsTrigger>
          <TabsTrigger value="completed" className="font-heading uppercase">Completed</TabsTrigger>
        </TabsList>
        
        {isSuperAdmin && (
          <div className="relative mt-4">
            <Search size={15} className="absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground pointer-events-none" />
            <Input
              placeholder="Search by event name, location, or track…"
              value={searchQuery}
              onChange={e => setSearchQuery(e.target.value)}
              className="pl-9 pr-8"
            />
            {searchQuery && (
              <button
                type="button"
                onClick={() => setSearchQuery("")}
                aria-label="Clear search"
                className="absolute right-2.5 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
              >
                <X size={14} />
              </button>
            )}
          </div>
        )}

        <TabsContent value={filter} className="mt-6 space-y-4">
          {isLoading ? (
            <div className="space-y-4">
              {[...Array(3)].map((_, i) => <Card key={i} className="h-24 animate-pulse"></Card>)}
            </div>
          ) : filteredEvents.length > 0 ? (
            filteredEvents.map(event => (
              <Link key={event.id} href={`/events/${event.id}`}>
                <Card className="press-card cursor-pointer">
                  <CardContent className="p-0 flex items-center">
                    <div className="bg-sidebar p-4 flex flex-col justify-center items-center text-sidebar-foreground w-24 shrink-0 rounded-l-md border-r">
                      <span className="text-xs font-bold uppercase tracking-widest mb-1">{format(parseISO(event.date.substring(0, 10)), 'MMM')}</span>
                      {(event as any).endDate && String((event as any).endDate).substring(0, 10) !== event.date.substring(0, 10) ? (
                        <span className="text-2xl font-heading font-bold leading-none">
                          {format(parseISO(event.date.substring(0, 10)), 'd')}–{format(parseISO(String((event as any).endDate).substring(0, 10)), 'd')}
                        </span>
                      ) : (
                        <span className="text-3xl font-heading font-bold leading-none">{format(parseISO(event.date.substring(0, 10)), 'dd')}</span>
                      )}
                    </div>
                    <div className="p-4 flex-1 flex items-center justify-between">
                      <div>
                        <h3 className="text-xl font-heading font-bold uppercase">{event.name}</h3>
                        <div className="flex items-center gap-4 text-sm text-muted-foreground mt-1">
                          <span className="flex items-center gap-1"><MapPin size={14} /> {event.location || "TBA"}, {event.state}</span>
                          {isSuperAdmin && event.clubName && (
                            <span className="text-xs bg-muted px-2 py-0.5 rounded">{event.clubName}</span>
                          )}
                        </div>
                      </div>
                      <div className="flex items-center gap-2">
                        {event.isTest && (
                          <span title="Hidden from the public" className="bg-amber-500/15 text-amber-800 border border-amber-500/40 px-2 py-1 rounded text-xs font-bold uppercase tracking-wider">
                            Test
                          </span>
                        )}
                        {(
                          <span className="bg-muted text-muted-foreground border border-border px-2 py-1 rounded text-xs font-bold uppercase tracking-wider">
                            {timingTagsLabel(eventTimingTags(event))}
                          </span>
                        )}
                        {(() => {
                          if (isPastRaceDay(event)) {
                            return (
                              <span className="px-2 py-1 rounded text-xs font-bold uppercase tracking-wider bg-amber-500/15 text-amber-600 border border-amber-500/30">
                                Unpublished
                              </span>
                            );
                          }
                          const isToday = event.date.substring(0, 10) === todayStr;
                          const showRaceDay = isToday && event.status !== "completed" && event.status !== "draft";
                          if (event.status === "draft") {
                            return (
                              <span className="flex items-center gap-1 px-2 py-1 rounded text-xs font-bold uppercase tracking-wider bg-amber-500/15 text-amber-700 dark:text-amber-400 border border-amber-500/30">
                                <Pencil size={11} /> Draft
                              </span>
                            );
                          }
                          return (
                            <span className={`px-2 py-1 rounded text-xs font-bold uppercase tracking-wider ${
                              showRaceDay
                                ? "bg-red-600 text-white border border-red-500"
                                : "bg-primary/10 text-primary border border-primary/20"
                            }`}>
                              {showRaceDay ? "Race Day" : event.status.replace(/_/g, ' ')}
                            </span>
                          );
                        })()}
                        <ChevronRight className="text-muted-foreground ml-4" />
                      </div>
                    </div>
                  </CardContent>
                </Card>
              </Link>
            ))
          ) : (
            <div className="text-center p-12 bg-muted/50 rounded-lg">
              {searchQuery.trim() ? (
                <>
                  <p className="font-medium">No events match "{searchQuery.trim()}"</p>
                  <Button variant="outline" size="sm" className="mt-4" onClick={() => setSearchQuery("")}>Clear search</Button>
                </>
              ) : filter === "upcoming" || filter === "all" ? (
                <>
                  <p className="font-medium">No {filter === "upcoming" ? "upcoming " : ""}events yet</p>
                  <p className="text-sm text-muted-foreground mt-1">Create an event to open registration and run race day.</p>
                  <Button size="sm" className="mt-4" onClick={() => setIsCreateOpen(true)}>Create event</Button>
                </>
              ) : (
                <>
                  <p className="font-medium">No events with this status</p>
                  <Button variant="outline" size="sm" className="mt-4" onClick={() => setFilter("all")}>Show all events</Button>
                </>
              )}
            </div>
          )}
        </TabsContent>
      </Tabs>
    </div>
  );
}
