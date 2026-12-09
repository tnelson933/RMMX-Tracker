import { useState, useEffect, useMemo, useRef } from "react";
import { removeImageBackground } from "@/lib/removeBackground";
import { activateOnKey } from "@/lib/activateOnKey";
import { formatMoney } from "@/lib/money";
import { StatusPanel } from "@/components/StatusPanel";
import { StateSelect } from "@/components/ui/StateSelect";
import { AdvancedSection } from "@/components/organizer/AdvancedSection";
import { useRoute, useLocation } from "wouter";
import { usePublicOrigin } from "@/lib/publicOrigin";
import { EmbedWidgetCard } from "@/components/organizer/EmbedWidgetCard";
import { useGetEvent, useUpdateEvent, useGetRaceDaySummary, useListSeries, useUpdateSeries, getListSeriesQueryKey, useListPointsTables, getGetEventQueryKey, getListEventsQueryKey, useDeleteEvent, useGetClubSettings, usePutClubSettings } from "@workspace/api-client-react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useAuth } from "@/contexts/AuthContext";
import { RM_TRACKR_OPTION_ID, RM_TRACKR_NAME, RM_TRACKR_PRICE } from "@/lib/rmTrackr";
import { SellItemQuickAdd, useTrackrPurchaseOption } from "@/components/organizer/SellItems";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Checkbox } from "@/components/ui/checkbox";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Form, FormControl, FormDescription, FormField, FormItem, FormLabel, FormMessage } from "@/components/ui/form";
import { useForm, useFieldArray } from "react-hook-form";
import { zodResolver } from "@/lib/zodResolver";
import { z } from "zod";
import { useToast } from "@/hooks/use-toast";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { Calendar, MapPin, Flag, Save, Users, CheckCircle, Link2, Copy, Check, DollarSign, Clock, Plus, Trash2, Info, Upload, ImageIcon, X, Loader2, Sparkles, Ticket, ChevronsUpDown, AlertTriangle } from "lucide-react";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { format, parseISO } from "date-fns";
import { formatEventDatesFull } from "@/lib/eventDates";
import { TransponderRequirementTip } from "@/components/organizer/TransponderRequirementTip";
import { eventTimingTags, timingTagsLabel } from "@/components/organizer/timingTags";
import { DEFAULT_QUICK_CHECKIN_REQUIREMENTS, QuickCheckinRequirementsDialog, quickCheckinRequirementsSummary, toQuickCheckinRequirements } from "@/components/organizer/QuickCheckinRequirements";
import { errorText } from "@/lib/friendlyErrors";
import { PageSkeleton } from "@/components/PageSkeleton";

/** The desktop app (Electron) serves this page from its offline server. */
const IS_DESKTOP = typeof window !== "undefined" && typeof (window as unknown as { electronAPI?: unknown }).electronAPI !== "undefined";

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

function toLocalDatetimeString(d: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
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

const updateEventSchema = z.object({
  raceStyle: z.enum(["motocross", "enduro", "cross_country"]).default("motocross"),
  name: z.string().min(1, "Name is required"),
  date: z.string().min(1, "Date is required"),
  multiDay: z.boolean().default(false),
  endDate: z.string().optional(),
  state: z.string().min(1, "State is required"),
  location: z.string().optional(),
  trackName: z.string().optional(),
  status: z.string(),
  raceClasses: z.array(z.object({
    name: z.string().min(1, "Class name is required"),
    maxRiders: z.coerce.number().int().min(1).optional().or(z.literal("")),
    seriesIds: z.array(z.number()).default([]),
    details: z.string().default(""),
  })),
  paymentEnabled: z.boolean().default(false),
  requireAma: z.boolean().default(false),
  entryFee: z.string().optional(),
  earlyBirdEnabled: z.boolean().default(false),
  earlyBirdFee: z.string().optional(),
  earlyBirdEndsAt: z.string().optional(),
  registrationOpen: z.string().optional(),
  registrationClose: z.string().optional(),
  transponderRentalEnabled: z.boolean().default(false),
  transponderRentalFee: z.string().optional(),
  rfidStickerFee: z.string().optional(),
  noDuplicateBibs: z.boolean().default(false),
  isTest: z.boolean().default(false),
  requireClubId: z.boolean().default(false),
  requireWaiver: z.boolean().default(false),
  requireLiabilityWaiver: z.boolean().default(false),
  requireTransponder: z.boolean().default(false),
  groupRace: z.boolean().default(false),
  ridersPerGroup: z.coerce.number().int().min(2, "At least 2 riders per group").max(20, "At most 20 riders per group").optional().or(z.literal("")),
  quickCheckinEnabled: z.boolean().default(false),
  quickCheckinRequirements: z.object({
    paid: z.boolean(), timing: z.boolean(), waiver: z.boolean(), pickup: z.boolean(), atTrack: z.boolean(),
  }).default(DEFAULT_QUICK_CHECKIN_REQUIREMENTS),
  scoringTableId: z.number().optional(),
  purchaseOptions: z.array(z.object({
    optionId: z.string().optional(),
    name: z.string().min(1, "Name required"),
    amount: z.string().min(1, "Amount required"),
  })).default([]),
  amaEventId: z.string().optional(),
}).refine(
  (data) => !data.multiDay || !data.endDate || data.endDate >= data.date,
  { message: "End date must be on or after start date", path: ["endDate"] },
).refine(
  (data) => !data.groupRace || !!data.ridersPerGroup,
  { message: "Enter how many riders are on each team", path: ["ridersPerGroup"] },
);

type FormValues = z.infer<typeof updateEventSchema>;

export default function EventDetail() {
  const [match, params] = useRoute("/events/:eventId");
  const eventId = parseInt(params?.eventId || "0");
  const queryClient = useQueryClient();
  const [, navigate] = useLocation();
  const { toast } = useToast();
  const { user, hasPermission } = useAuth();
  // Comp codes can be 100% off: staff need the Discount Codes permission (audit S-12).
  const canManageDiscountCodes = hasPermission("discount_codes");
  const isAdmin = user?.role === "super_admin";

  const { data: event, isLoading } = useGetEvent(eventId, { query: { enabled: !!eventId } as any });
  const { data: summary } = useGetRaceDaySummary(eventId, { query: { enabled: !!eventId } as any });
  const { data: seriesList } = useListSeries({ query: {} as any });
  const updateMutation = useUpdateEvent();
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
  const deleteMutation = useDeleteEvent();
  const { data: pointsTables } = useListPointsTables({ query: {} as any });
  const publicOrigin = usePublicOrigin();

  const clubId = (event as any)?.clubId ?? user?.clubId ?? null;
  const { data: clubSettingsData } = useGetClubSettings(clubId ?? 0, { query: { enabled: !!clubId && !isAdmin } as any });
  const putClubSettings = usePutClubSettings();
  const defaultClasses = useMemo<{ id: string; name: string; details?: string | null }[]>(
    () => (clubSettingsData?.defaultClasses as { id: string; name: string; details?: string | null }[] | undefined) ?? [],
    [clubSettingsData]
  );
  const libraryContingencies = useMemo<string[]>(
    () => ((clubSettingsData as any)?.brandContingencies as string[] | undefined) ?? [],
    [clubSettingsData]
  );

  const [editContingencyBrands, setEditContingencyBrands] = useState<string[]>([]);
  const [editNewBrandInput, setEditNewBrandInput] = useState("");

  const [deleteConfirmOpen, setDeleteConfirmOpen] = useState(false);

  const handleDeleteEvent = () => {
    deleteMutation.mutate({ eventId }, {
      onSuccess: () => {
        queryClient.invalidateQueries({ queryKey: getListEventsQueryKey({}) });
        toast({ title: "Event deleted" });
        navigate("/events");
      },
      onError: (err) => toast({ title: "Couldn't delete event", description: errorText(err), variant: "destructive" }),
    });
  };

  const [editSeriesId, setEditSeriesId] = useState<string>("none");

  const { data: stripeStatus } = useQuery({
    queryKey: ["stripe-connect-status"],
    queryFn: async () => {
      const res = await fetch("/api/stripe/connect/status", { credentials: "include" });
      if (!res.ok) return { connected: false, onboardingComplete: false };
      return res.json() as Promise<{ connected: boolean; onboardingComplete: boolean }>;
    },
    enabled: !isAdmin,
  });
  const stripeReady = !isAdmin && (stripeStatus?.connected ?? false);


  const [isEditing, setIsEditing] = useState(false);
  const [copied, setCopied] = useState(false);
  const [imgUploadState, setImgUploadState] = useState<"idle" | "processing" | "uploading" | "done" | "error">("idle");
  const [imgValidationError, setImgValidationError] = useState<string | null>(null);
  const [imgUploadError, setImgUploadError] = useState<string | null>(null);
  const [removeBg, setRemoveBg] = useState(false);

  // Track library state
  const [trackLibrary, setTrackLibrary] = useState<{ id: number; name: string; address: string | null; city: string | null; state: string | null; zip: string | null }[]>([]);
  const [selectedLibraryTrackId, setSelectedLibraryTrackId] = useState<number | null>(null);
  const [manualTrackAddress, setManualTrackAddress] = useState("");
  const [manualTrackZip, setManualTrackZip] = useState("");

  const ALLOWED_IMAGE_TYPES = ["image/jpeg", "image/png", "image/gif", "image/webp"];
  const MAX_IMAGE_BYTES = 10 * 1024 * 1024;

  const [compAmount, setCompAmount] = useState("");
  const [compCount, setCompCount] = useState("1");
  const [compDiscountType, setCompDiscountType] = useState<"fixed" | "percentage">("fixed");
  const [compUsageType, setCompUsageType] = useState<"one_time" | "limited" | "unlimited">("one_time");

  const [expandedDetailRows, setExpandedDetailRows] = useState<Set<number>>(new Set());

  // Scroll helper — keeps the class list from jumping the full page when a row is appended
  const classesScrollRef = useRef<HTMLDivElement>(null);
  const scrollClassesToBottom = () => {
    requestAnimationFrame(() => {
      const el = classesScrollRef.current;
      if (el) el.scrollTop = el.scrollHeight;
    });
  };
  const [compLimitedCount, setCompLimitedCount] = useState("10");
  const [compHasExpiry, setCompHasExpiry] = useState(false);
  const [compExpiresAt, setCompExpiresAt] = useState("");
  const [compCodeMode, setCompCodeMode] = useState<"auto" | "custom">("auto");
  const [compCustomCode, setCompCustomCode] = useState("");
  const [compGenerating, setCompGenerating] = useState(false);
  const [generatedCodes, setGeneratedCodes] = useState<string[]>([]);
  const [generatedAmount, setGeneratedAmount] = useState(0);
  const [generatedDiscountType, setGeneratedDiscountType] = useState<"fixed" | "percentage">("fixed");
  const [existingCodes, setExistingCodes] = useState<Array<{ code: string; discountType: string; amount: number; usesCount: number; maxUses: number }>>([]);
  const [copiedCode, setCopiedCode] = useState<string | null>(null);

  const handleImageUpload = async (file: File) => {
    if (!file || !eventId) return;
    setImgValidationError(null);
    setImgUploadError(null);
    if (!ALLOWED_IMAGE_TYPES.includes(file.type)) {
      setImgValidationError(`"${file.type || file.name.split(".").pop()}" is not supported — please use a JPEG, PNG, GIF, or WebP file.`);
      return;
    }
    const fileSizeMB = (file.size / (1024 * 1024)).toFixed(1);
    if (file.size > MAX_IMAGE_BYTES) {
      setImgValidationError(`File is ${fileSizeMB} MB — max is 10 MB. Try compressing it at tinypng.com or squoosh.app first.`);
      return;
    }
    setImgUploadState("processing");
    let blob: Blob = file;
    if (removeBg) {
      try {
        blob = await removeImageBackground(file);
      } catch {
        blob = file;
      }
    }
    setImgUploadState("uploading");
    try {
      // Direct binary upload — server saves to local disk and syncs to cloud storage
      const uploadRes = await fetch("/api/storage/uploads/file", {
        method: "POST",
        headers: {
          "Content-Type": "image/png",
          "x-file-name": `event-${eventId}-image.png`,
          "x-content-type": "image/png",
        },
        credentials: "include",
        body: blob,
      });
      if (!uploadRes.ok) {
        const body = await uploadRes.json().catch(() => ({})) as { error?: string };
        throw new Error(body.error || `Server error ${uploadRes.status} — please try again`);
      }
      const { objectPath } = await uploadRes.json() as { objectPath: string };
      await fetch(`/api/events/${eventId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({ imageUrl: `/api/storage${objectPath}` }),
      });
      queryClient.invalidateQueries({ queryKey: getGetEventQueryKey(eventId) });
      setImgUploadState("done");
      setTimeout(() => setImgUploadState("idle"), 2500);
    } catch (err) {
      setImgUploadError(err instanceof Error ? err.message : "Upload failed — please try again");
      setImgUploadState("error");
    }
  };

  const handleImageRemove = async () => {
    await fetch(`/api/events/${eventId}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      credentials: "include",
      body: JSON.stringify({ imageUrl: null }),
    });
    queryClient.invalidateQueries({ queryKey: getGetEventQueryKey(eventId) });
  };

  const loadExistingCodes = async () => {
    try {
      const res = await fetch(`/api/events/${eventId}/comp-codes`, { credentials: "include" });
      if (res.ok) setExistingCodes(await res.json());
    } catch {}
  };

  useEffect(() => { if (eventId && canManageDiscountCodes) loadExistingCodes(); }, [eventId, canManageDiscountCodes]);

  const handleGenerateCompCodes = async () => {
    const amount = parseFloat(compAmount);
    if (!amount || amount <= 0) return;
    if (compDiscountType === "percentage" && amount > 100) return;
    if (compCodeMode === "custom" && !compCustomCode.trim()) return;

    let maxUses: number;
    if (compUsageType === "one_time") maxUses = 1;
    else if (compUsageType === "unlimited") maxUses = -1;
    else maxUses = Math.max(1, parseInt(compLimitedCount) || 1);

    const count = compCodeMode === "custom" ? 1 : parseInt(compCount, 10);
    if (!count || count <= 0) return;

    setCompGenerating(true);
    try {
      const body: Record<string, unknown> = {
        amount,
        discountType: compDiscountType,
        maxUses,
        expiresAt: compHasExpiry && compExpiresAt ? new Date(compExpiresAt).toISOString() : null,
      };
      if (compCodeMode === "custom") {
        body.code = compCustomCode.trim().toUpperCase();
      } else {
        body.count = count;
      }
      const res = await fetch(`/api/events/${eventId}/comp-codes`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify(body),
      });
      if (res.ok) {
        const data = await res.json();
        setGeneratedCodes(data.codes);
        setGeneratedAmount(amount);
        setGeneratedDiscountType(compDiscountType);
        if (compCodeMode === "custom") setCompCustomCode("");
        await loadExistingCodes();
      } else {
        const err = await res.json().catch(() => ({}));
        toast({ title: err.error ?? "Couldn't create code", variant: "destructive" });
      }
    } finally {
      setCompGenerating(false);
    }
  };

  const registrationUrl = `${publicOrigin}/register/${eventId}`;

  const copyLink = () => {
    navigator.clipboard.writeText(registrationUrl);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
    toast({ title: "Link copied to clipboard" });
  };

  const form = useForm<FormValues>({
    resolver: zodResolver(updateEventSchema),
    defaultValues: {
      raceStyle: "motocross" as const,
      name: "",
      date: "",
      multiDay: false,
      endDate: "",
      state: "",
      location: "",
      trackName: "",
      status: "draft",
      raceClasses: [],
      paymentEnabled: false,
      requireAma: false,
      entryFee: "",
      earlyBirdEnabled: false,
      earlyBirdFee: "",
      earlyBirdEndsAt: "",
      registrationOpen: "",
      registrationClose: "",
      transponderRentalEnabled: false,
      transponderRentalFee: "",
      rfidStickerFee: "",
      noDuplicateBibs: false,
      isTest: false,
      requireClubId: false,
      requireWaiver: false,
      requireLiabilityWaiver: false,
      requireTransponder: false,
      groupRace: false,
      ridersPerGroup: "",
      quickCheckinEnabled: false,
      quickCheckinRequirements: DEFAULT_QUICK_CHECKIN_REQUIREMENTS,
      scoringTableId: undefined,
      purchaseOptions: [],
      amaEventId: "",
    }
  });

  const watchMultiDay = form.watch("multiDay");

  const watchPaymentEnabled = form.watch("paymentEnabled");
  const [qcReqOpen, setQcReqOpen] = useState(false);
  const [overviewQcReqOpen, setOverviewQcReqOpen] = useState(false);
  const watchEarlyBirdEnabled = form.watch("earlyBirdEnabled");
  const watchTransponderRentalEnabled = form.watch("transponderRentalEnabled");
  const watchRequireTransponder = form.watch("requireTransponder");

  const { fields, append, remove } = useFieldArray({
    control: form.control,
    name: "raceClasses",
  });
  const { fields: purchaseOptionFields, append: appendPurchaseOption, remove: removePurchaseOption } = useFieldArray({ control: form.control, name: "purchaseOptions" });
  const trackrOption = useTrackrPurchaseOption();

  const clubSeriesList = (seriesList ?? []).filter(s => s.clubId === event?.clubId);
  const watchScoringTableId = form.watch("scoringTableId");
  const filteredSeriesList = clubSeriesList.filter(s =>
    !s.scoringTableId || !watchScoringTableId || s.scoringTableId === watchScoringTableId
  );

  const resetFormFromEvent = (evt: typeof event) => {
    if (!evt) return;
    const limits = (evt.raceClassLimits ?? {}) as Record<string, number | null>;
    const evtEndDate = (evt as any).endDate ?? null;
    const evtClassSeriesMap = ((evt as any).raceClassSeriesMap ?? {}) as Record<string, number[]>;
    form.reset({
      raceStyle: ((evt as any).raceStyle ?? "motocross") as "motocross" | "enduro" | "cross_country",
      name: evt.name,
      date: evt.date.substring(0, 10),
      multiDay: !!evtEndDate,
      endDate: evtEndDate ? evtEndDate.substring(0, 10) : "",
      state: evt.state,
      location: evt.location || "",
      trackName: evt.trackName || "",
      status: evt.status,
      raceClasses: (evt.raceClasses ?? []).map((cls) => ({
        name: cls,
        maxRiders: limits[cls] ?? "",
        seriesIds: evtClassSeriesMap[cls] ?? [],
        details: ((evt as any).raceClassDetails ?? {})[cls] ?? "",
      })),
      paymentEnabled: evt.entryFee != null,
      requireAma: evt.requireAma ?? false,
      entryFee: evt.entryFee != null ? String(evt.entryFee) : "",
      earlyBirdEnabled: !!(evt as any).earlyBirdFee && !!(evt as any).earlyBirdEndsAt,
      earlyBirdFee: (evt as any).earlyBirdFee != null ? String((evt as any).earlyBirdFee) : "",
      earlyBirdEndsAt: (evt as any).earlyBirdEndsAt ?? "",
      registrationOpen: evt.registrationOpen ? toLocalDatetimeString(new Date(evt.registrationOpen)) : "",
      registrationClose: evt.registrationClose ? toLocalDatetimeString(new Date(evt.registrationClose)) : "",
      transponderRentalEnabled: (evt as any).transponderRentalEnabled ?? false,
      transponderRentalFee: (evt as any).transponderRentalFee != null ? String((evt as any).transponderRentalFee) : "",
      rfidStickerFee: (evt as any).rfidStickerFee != null ? String((evt as any).rfidStickerFee) : "",
      noDuplicateBibs: (evt as any).noDuplicateBibs ?? false,
      isTest: evt.isTest ?? false,
      requireClubId: (evt as any).requireClubId ?? false,
      requireWaiver: (evt as any).requireWaiver ?? false,
      requireLiabilityWaiver: (evt as any).requireLiabilityWaiver ?? false,
      requireTransponder: (evt as any).requireTransponder ?? false,
      groupRace: (evt as any).groupRace ?? false,
      ridersPerGroup: (evt as any).ridersPerGroup ?? "",
      quickCheckinEnabled: (evt as any).quickCheckinEnabled ?? false,
      quickCheckinRequirements: toQuickCheckinRequirements((evt as any).quickCheckinRequirements),
      scoringTableId: (evt as any).scoringTableId ?? undefined,
      purchaseOptions: ((evt as any).purchaseOptions ?? []).map((o: { id: string; name: string; amount: number }) => ({ optionId: o.id, name: o.name, amount: String(o.amount) })),
      amaEventId: (evt as any).amaEventId ?? "",
    });
    const currentSeries = (seriesList ?? []).find(s => (s.eventIds as number[] ?? []).includes(evt.id));
    setEditSeriesId(currentSeries ? String(currentSeries.id) : "none");
    setEditContingencyBrands(((evt as any)?.contingencyBrands as string[] | null) ?? []);
    setManualTrackAddress((evt as any).streetAddress ?? "");
    setManualTrackZip((evt as any).zip ?? "");
  };

  // Load track library on mount
  useEffect(() => {
    fetch("/api/tracks", { credentials: "include" })
      .then(r => r.ok ? r.json() : [])
      .then(setTrackLibrary)
      .catch(() => {});
  }, []);

  // Reset track state when leaving edit mode
  useEffect(() => {
    if (!isEditing) {
      setSelectedLibraryTrackId(null);
      setManualTrackAddress("");
      setManualTrackZip("");
    }
  }, [isEditing]);

  // Auto-select library track when entering edit mode so address isn't required again
  useEffect(() => {
    if (!isEditing || !event) return;
    const trackName = (event as any).trackName as string | null | undefined;
    if (!trackName?.trim()) return;
    const match = trackLibrary.find(
      t => t.name.trim().toLowerCase() === trackName.trim().toLowerCase()
    );
    if (match) setSelectedLibraryTrackId(match.id);
  }, [isEditing, trackLibrary, (event as any)?.trackName]);

  const selectLibraryTrack = (t: typeof trackLibrary[0]) => {
    form.setValue("trackName", t.name);
    if (t.city) form.setValue("location", t.city);
    if (t.state) form.setValue("state", t.state);
    setSelectedLibraryTrackId(t.id);
    setManualTrackAddress(t.address ?? "");
    setManualTrackZip(t.zip ?? "");
  };

  const onSubmit = (data: FormValues) => {
    const classNames = data.raceClasses.map((r) => r.name.trim()).filter(Boolean);
    const classLimits: Record<string, number | null> = {};
    const classSeriesMap: Record<string, number[]> = {};
    const classDetails: Record<string, string> = {};
    data.raceClasses.forEach((r) => {
      const key = r.name.trim();
      if (!key) return;
      classLimits[key] = r.maxRiders !== "" && r.maxRiders != null ? Number(r.maxRiders) : null;
      if (r.seriesIds && r.seriesIds.length > 0) {
        classSeriesMap[key] = r.seriesIds;
      }
      if (r.details && r.details.trim()) {
        classDetails[key] = r.details.trim();
      }
    });

    // Silently sync class names and notes back to club defaults
    if (clubId && !isAdmin) {
      const existingDefaultNames = new Set(defaultClasses.map(c => c.name));
      const newClassNames = data.raceClasses.map(r => r.name.trim()).filter(n => n && !existingDefaultNames.has(n));
      const hasNoteUpdates = data.raceClasses.some(r => {
        const key = r.name.trim();
        const existing = defaultClasses.find(c => c.name === key);
        return existing && r.details && r.details.trim() && existing.details !== r.details.trim();
      });
      if (newClassNames.length > 0 || hasNoteUpdates) {
        const updated = defaultClasses.map(c => {
          const match = data.raceClasses.find(r => r.name.trim() === c.name);
          return match && match.details && match.details.trim() ? { ...c, details: match.details.trim() } : c;
        });
        newClassNames.forEach(n => {
          const match = data.raceClasses.find(r => r.name.trim() === n);
          updated.push({ id: crypto.randomUUID(), name: n, details: match?.details?.trim() || undefined });
        });
        putClubSettings.mutate({ clubId, data: { defaultClasses: updated } });
      }
    }

    updateMutation.mutate({
      eventId,
      data: {
        raceStyle: data.raceStyle,
        name: data.name,
        date: data.date,
        endDate: data.multiDay && data.endDate ? data.endDate : null,
        state: data.state,
        location: data.location,
        trackName: data.trackName || null,
        streetAddress: data.trackName?.trim() ? (manualTrackAddress.trim() || null) : null,
        zip: data.trackName?.trim() ? (manualTrackZip.trim() || null) : null,
        status: data.status,
        raceClasses: classNames,
        raceClassLimits: classLimits,
        raceClassSeriesMap: classSeriesMap,
        raceClassDetails: classDetails,
        paymentEnabled: data.paymentEnabled,
        requireAma: data.requireAma,
        noDuplicateBibs: data.noDuplicateBibs,
        // Not sent from the desktop app: its offline server doesn't store it.
        ...(IS_DESKTOP ? {} : { isTest: data.isTest }),
        requireClubId: data.requireClubId,
        requireWaiver: data.requireWaiver,
        requireLiabilityWaiver: data.requireLiabilityWaiver,
        requireTransponder: data.requireTransponder,
        groupRace: !!data.groupRace,
        ridersPerGroup: data.groupRace && data.ridersPerGroup ? Number(data.ridersPerGroup) : null,
        quickCheckinEnabled: data.quickCheckinEnabled,
        quickCheckinRequirements: data.quickCheckinRequirements,
        scoringTableId: data.scoringTableId ?? null,
        entryFee: data.paymentEnabled && data.entryFee ? Number(data.entryFee) : undefined,
        earlyBirdFee: data.paymentEnabled && data.earlyBirdEnabled && data.earlyBirdFee ? Number(data.earlyBirdFee) : null,
        earlyBirdEndsAt: data.paymentEnabled && data.earlyBirdEnabled && data.earlyBirdEndsAt ? data.earlyBirdEndsAt : null,
        registrationOpen: data.registrationOpen ? new Date(data.registrationOpen).toISOString() : undefined,
        registrationClose: data.registrationClose ? new Date(data.registrationClose).toISOString() : undefined,
        transponderRentalEnabled: data.transponderRentalEnabled,
        transponderRentalFee: data.transponderRentalEnabled && data.transponderRentalFee ? Number(data.transponderRentalFee) : undefined,
        rfidStickerFee: data.paymentEnabled && data.rfidStickerFee ? Number(data.rfidStickerFee) : undefined,
        purchaseOptions: data.purchaseOptions.map(o => ({ id: o.optionId || crypto.randomUUID(), name: o.name.trim(), amount: Number(o.amount) })),
        amaEventId: data.amaEventId || undefined,
        contingencyBrands: editContingencyBrands.length > 0 ? editContingencyBrands : null,
      } as any
    }, {
      onSuccess: (_, vars) => {
        queryClient.invalidateQueries({ queryKey: getGetEventQueryKey(eventId) });
        // Auto-save new track to library, or update address on an existing one
        const tName = (vars as any)?.data?.trackName;
        if (tName?.trim() && !selectedLibraryTrackId) {
          fetch("/api/tracks", {
            method: "POST",
            credentials: "include",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              name: tName.trim(),
              address: manualTrackAddress.trim() || undefined,
              city: (vars as any)?.data?.location?.trim() || undefined,
              state: (vars as any)?.data?.state?.trim() || undefined,
              zip: manualTrackZip.trim() || undefined,
            }),
          }).then(r => r.ok ? r.json() : null).then(track => {
            if (track) setTrackLibrary(prev => [...prev, track].sort((a, b) => a.name.localeCompare(b.name)));
          }).catch(() => {});
        } else if (selectedLibraryTrackId) {
          // Update address/zip on the existing library track so it stays in sync
          fetch(`/api/tracks/${selectedLibraryTrackId}`, {
            method: "PATCH",
            credentials: "include",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              address: manualTrackAddress.trim() || null,
              city: (vars as any)?.data?.location?.trim() || null,
              state: (vars as any)?.data?.state?.trim() || null,
              zip: manualTrackZip.trim() || null,
            }),
          }).then(r => r.ok ? r.json() : null).then(track => {
            if (track) setTrackLibrary(prev => prev.map(t => t.id === selectedLibraryTrackId ? track : t));
          }).catch(() => {});
        }
        // Handle series linking changes
        const prevSeries = (seriesList ?? []).find(s => (s.eventIds as number[] ?? []).includes(eventId));
        const newSeriesId = editSeriesId !== "none" ? Number(editSeriesId) : null;
        const prevSeriesId = prevSeries?.id ?? null;
        if (prevSeriesId !== newSeriesId) {
          // Remove from old series
          if (prevSeries) {
            const ids = (prevSeries.eventIds as number[]).filter(id => id !== eventId);
            updateSeriesMutation.mutate({ seriesId: prevSeries.id, data: { eventIds: ids } });
          }
          // Add to new series
          if (newSeriesId) {
            const target = (seriesList ?? []).find(s => s.id === newSeriesId);
            if (target) {
              const ids = [...new Set([...((target.eventIds as number[]) ?? []), eventId])];
              updateSeriesMutation.mutate({ seriesId: target.id, data: { eventIds: ids } });
            }
          }
        }
        setIsEditing(false);
        toast({ title: "Event updated" });
      },
      onError: (err) => {
        toast({ title: "Update failed", description: err.message, variant: "destructive" });
      }
    });
  };

  if (isLoading) return <PageSkeleton />;
  if (!event) return <StatusPanel role="alert" title="We can't find this event">It may have been deleted, or it belongs to another club.</StatusPanel>;

  const limits = (event.raceClassLimits ?? {}) as Record<string, number | null>;

  return (
    <div className="p-8 max-w-5xl mx-auto space-y-8">
      {/* Page header — event name (Delete Event is at the bottom of the page) */}
      <div className="flex items-center justify-between">
        <h1 className="font-heading font-bold uppercase tracking-tight text-xl">{event.name}</h1>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-3 gap-8">

        <div className="lg:col-span-2 space-y-6">

          {/* Event Image upload card */}
          {<Card>
            <CardHeader className="pb-3 border-b">
              <CardTitle className="font-heading uppercase text-base flex items-center gap-2">
                <ImageIcon size={16} className="text-primary" /> Event Image
              </CardTitle>
            </CardHeader>
            {(event as any).imageUrl ? (
              <>
                <div className="px-6 pt-5">
                  <img
                    src={(event as any).imageUrl}
                    alt={event.name}
                    className="w-full max-h-48 object-contain rounded-md bg-muted/30"
                  />
                </div>
                <CardContent className="p-5 flex flex-wrap items-center gap-3">
                  <input
                    id="event-img-upload"
                    type="file"
                    accept="image/jpeg,image/png,image/gif,image/webp"
                    className="hidden"
                    onChange={e => { const f = e.target.files?.[0]; if (f) { e.target.value = ""; handleImageUpload(f); } }}
                  />
                  <label htmlFor="event-img-upload" className="cursor-pointer">
                    <Button asChild variant="outline" disabled={imgUploadState === "processing" || imgUploadState === "uploading"} className="font-heading uppercase tracking-wider">
                      <span>
                        {imgUploadState === "processing" ? <><Sparkles size={14} className="mr-2 animate-pulse" /> Removing background…</>
                          : imgUploadState === "uploading" ? <><Loader2 size={14} className="mr-2 animate-spin" /> Uploading…</>
                          : <><Upload size={14} className="mr-2" /> Replace Image</>}
                      </span>
                    </Button>
                  </label>
                  <label className="flex items-center gap-2 cursor-pointer select-none text-sm text-muted-foreground">
                    <Checkbox checked={removeBg} onCheckedChange={v => setRemoveBg(!!v)} disabled={imgUploadState === "processing" || imgUploadState === "uploading"} />
                    Remove background
                  </label>
                  <Button variant="ghost" onClick={handleImageRemove} disabled={imgUploadState === "processing" || imgUploadState === "uploading"} className="text-muted-foreground hover:text-destructive font-heading uppercase tracking-wider">
                    <X size={14} className="mr-1.5" /> Remove
                  </Button>
                  {imgUploadState === "done" && <span className="text-sm text-green-600 font-medium flex items-center gap-1.5"><CheckCircle size={14} /> Saved</span>}
                  {(imgUploadState === "error" || imgUploadError || imgValidationError) && (
                    <span className="text-sm text-destructive font-medium w-full">
                      {imgValidationError || imgUploadError || "Upload failed — please try again"}
                    </span>
                  )}
                </CardContent>
              </>
            ) : (
              <CardContent className="p-6 flex flex-col sm:flex-row items-center gap-6">
                <div className="w-24 h-24 rounded-xl border-2 border-dashed border-muted-foreground/25 bg-muted/20 flex items-center justify-center shrink-0">
                  <ImageIcon size={32} className="text-muted-foreground/30" />
                </div>
                <div className="space-y-3 text-center sm:text-left">
                  <div>
                    <h3 className="font-heading font-bold uppercase tracking-tight text-lg">No Event Image</h3>
                    <p className="text-sm text-muted-foreground mt-1 leading-relaxed">
                      Upload a race-specific flyer or photo. It will appear alongside the club logo on the public registration and race info/live standings pages.
                    </p>
                    <p className="text-xs text-muted-foreground mt-1">JPEG, PNG, GIF, or WebP · Max 10 MB</p>
                  </div>
                  <div className="flex flex-wrap items-center gap-3 justify-center sm:justify-start">
                    <input
                      id="event-img-upload"
                      type="file"
                      accept="image/jpeg,image/png,image/gif,image/webp"
                      className="hidden"
                      onChange={e => { const f = e.target.files?.[0]; if (f) { e.target.value = ""; handleImageUpload(f); } }}
                    />
                    <label htmlFor="event-img-upload" className="cursor-pointer">
                      <Button asChild disabled={imgUploadState === "processing" || imgUploadState === "uploading"} className="font-heading uppercase tracking-wider">
                        <span>
                          {imgUploadState === "processing" ? <><Sparkles size={14} className="mr-2 animate-pulse" /> Removing background…</>
                            : imgUploadState === "uploading" ? <><Loader2 size={14} className="mr-2 animate-spin" /> Uploading…</>
                            : <><Upload size={14} className="mr-2" /> Upload Event Image</>}
                        </span>
                      </Button>
                    </label>
                    <label className="flex items-center gap-2 cursor-pointer select-none text-sm text-muted-foreground">
                      <Checkbox checked={removeBg} onCheckedChange={v => setRemoveBg(!!v)} disabled={imgUploadState === "processing" || imgUploadState === "uploading"} />
                      Remove background
                    </label>
                  </div>
                  {imgUploadState === "done" && <p className="text-sm text-green-600 font-medium flex items-center gap-1.5"><CheckCircle size={14} /> Saved</p>}
                  {(imgUploadState === "error" || imgUploadError || imgValidationError) && (
                    <p className="text-sm text-destructive font-medium">
                      {imgValidationError || imgUploadError || "Upload failed — please try again"}
                    </p>
                  )}
                </div>
              </CardContent>
            )}
          </Card>}

          <Card>
            <CardHeader className="flex flex-row items-center justify-between pb-2 border-b">
              <CardTitle className="font-heading uppercase text-xl">Event Information</CardTitle>
              {!isEditing && (
                <Button variant="outline" size="sm" onClick={() => { resetFormFromEvent(event); setIsEditing(true); }}>Edit</Button>
              )}
            </CardHeader>
            <CardContent className="p-6">
              {isEditing ? (
                <Form {...form}>
                  <form onSubmit={form.handleSubmit(onSubmit)} className="space-y-4">
                    <FormField
                      control={form.control}
                      name="raceStyle"
                      render={({ field }) => (
                        <FormItem>
                          <FormLabel>Race Style</FormLabel>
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
                    <FormField
                      control={form.control}
                      name="name"
                      render={({ field }) => (
                        <FormItem>
                          <FormLabel>Event Name <span className="text-destructive">*</span></FormLabel>
                          <FormControl><Input {...field} /></FormControl>
                          <FormMessage />
                        </FormItem>
                      )}
                    />
                    <div className="grid grid-cols-2 gap-4">
                      <FormField
                        control={form.control}
                        name="date"
                        render={({ field }) => (
                          <FormItem>
                            <FormLabel>Start Date <span className="text-destructive">*</span></FormLabel>
                            <FormControl><Input type="date" {...field} /></FormControl>
                            <FormMessage />
                          </FormItem>
                        )}
                      />
                      <FormField
                        control={form.control}
                        name="status"
                        render={({ field }) => (
                          <FormItem>
                            <FormLabel>Status</FormLabel>
                            <Select value={field.value} onValueChange={field.onChange}>
                              <FormControl>
                                <SelectTrigger><SelectValue placeholder="Select Status" /></SelectTrigger>
                              </FormControl>
                              <SelectContent>
                                <SelectItem value="draft">Draft</SelectItem>
                                <SelectItem value="registration_open">Registration Open</SelectItem>
                                <SelectItem value="registration_closed">Registration Closed</SelectItem>
                                <SelectItem value="race_day">Race Day</SelectItem>
                                <SelectItem value="completed">Completed</SelectItem>
                                <SelectItem value="results_published">Results Published</SelectItem>
                              </SelectContent>
                            </Select>
                            <FormMessage />
                          </FormItem>
                        )}
                      />
                    </div>
                    {/* Test event: off every public list and search; a direct link still opens it.
                        Cloud-only: the desktop's offline server and sync don't carry it, so the
                        desktop shows where to change it instead of a switch that wouldn't stick. */}
                    {IS_DESKTOP ? (
                      <p className="text-xs text-muted-foreground">
                        To hide this event from the public as a test event, open it on rmroost.com and tick "Test event".
                      </p>
                    ) : (
                    <FormField
                      control={form.control}
                      name="isTest"
                      render={({ field }) => (
                        <FormItem className="flex items-start gap-2 space-y-0">
                          <FormControl>
                            <Checkbox checked={field.value} onCheckedChange={field.onChange} className="mt-0.5" />
                          </FormControl>
                          <div className="space-y-0.5">
                            <FormLabel className="cursor-pointer font-normal">Test event (hidden from the public)</FormLabel>
                            <FormDescription className="text-xs">
                              Kept off the home page, results, upcoming lists, series pages and the rider app. Your club still sees and runs it, and its direct link still opens.
                            </FormDescription>
                          </div>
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
                            <FormLabel>End Date</FormLabel>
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
                          <FormLabel>Track Name <span className="text-muted-foreground font-normal text-xs">(optional)</span></FormLabel>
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
                              {...field}
                              onChange={(e) => { field.onChange(e); setSelectedLibraryTrackId(null); setManualTrackAddress(""); setManualTrackZip(""); }}
                            />
                          </FormControl>
                          <FormMessage />
                        </FormItem>
                      )}
                    />
                    {/* Street address — shown whenever a track name is entered */}
                    {form.watch("trackName")?.trim() && (
                      <Input
                        placeholder="Street address"
                        value={manualTrackAddress}
                        onChange={e => setManualTrackAddress(e.target.value)}
                      />
                    )}
                    <div className="grid grid-cols-2 gap-4">
                      <FormField
                        control={form.control}
                        name="location"
                        render={({ field }) => (
                          <FormItem>
                            <FormLabel>City</FormLabel>
                            <FormControl><Input {...field} /></FormControl>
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
                    {/* ZIP — shown whenever a track name is entered */}
                    {form.watch("trackName")?.trim() && (
                      <Input
                        placeholder="ZIP code"
                        value={manualTrackZip}
                        onChange={e => setManualTrackZip(e.target.value)}
                        className="w-36"
                      />
                    )}

                    {/* Timing: no technology to pick. Whatever readers time the event (RM TrackR loops,
                        RFID readers or both) decide which tags riders need. */}
                    <div className="rounded-md border bg-muted/30 px-3 py-2.5 text-xs text-muted-foreground">
                      <span className="font-semibold text-foreground">Timing:</span> use RM TrackR loops, RFID readers, or both. Set up your readers in Reader Setup and place them on the event's Course Map; riders need a tag for each kind of reader you use.
                    </div>

                    <AdvancedSection title="Race format & check-in" active={[form.watch("groupRace") && "Group race", form.watch("requireTransponder") && "Transponder required", form.watch("quickCheckinEnabled") && "Quick Check-In"].filter(Boolean) as string[]}>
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
                            <p className="text-xs text-muted-foreground">Teams register together and take turns riding. Each rider uses their own RFID tag or RM TrackR, and every rider's laps add up to the team's total. Set this before registration opens: entries made before it's on aren't teams.</p>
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

                    {/* Require transponder (for RM TrackR loops). Riders can rent or buy one instead. */}
                    {(
                      <FormField
                        control={form.control}
                        name="requireTransponder"
                        render={({ field }) => (
                          <FormItem>
                            <FormLabel>Require transponder number?</FormLabel>
                            <p className="text-xs text-muted-foreground -mt-1 mb-2">
                              Must riders give a transponder number to register? Renting or buying one at registration also counts.
                            </p>
                            <div className="grid grid-cols-2 gap-2">
                              {[
                                { value: true, label: "Yes – Required" },
                                { value: false, label: "No – Optional" },
                              ].map(opt => (
                                <button
                                  key={String(opt.value)}
                                  type="button"
                                  onClick={() => field.onChange(opt.value)}
                                  className={`flex flex-col items-start px-4 py-3 rounded-md border text-left transition-all ${
                                    field.value === opt.value
                                      ? "border-primary bg-primary/5 text-foreground"
                                      : "border-input bg-transparent text-muted-foreground hover:border-primary/50"
                                  }`}
                                >
                                  <span className={`text-sm font-semibold ${field.value === opt.value ? "text-primary" : ""}`}>{opt.label}</span>
                                </button>
                              ))}
                            </div>
                            {field.value && (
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
                    )}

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
                            Let riders self-check-in from the rider app when they are within 1 mile of the track on race day.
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

                    </AdvancedSection>

                    {/* Race Classes */}
                    <div className="border-t pt-4">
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
                                    if (unselected.length > 0) scrollClassesToBottom();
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
                                        if (idx !== -1) remove(idx);
                                      } else {
                                        append({ name: cls.name, maxRiders: "", seriesIds: [], details: cls.details ?? "" });
                                        scrollClassesToBottom();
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
                          <div className="grid grid-cols-[1fr_1fr_140px_32px_32px] gap-2 mb-1">
                            <span className="text-xs font-bold uppercase tracking-wider text-muted-foreground px-1">Class Name</span>
                            <span className="text-xs font-bold uppercase tracking-wider text-muted-foreground px-1">Series</span>
                            <span className="text-xs font-bold uppercase tracking-wider text-muted-foreground px-1">Max Riders</span>
                            <span />
                            <span />
                          </div>
                        )}
                        <div ref={classesScrollRef} className="max-h-[320px] overflow-y-auto space-y-1 pr-0.5">
                        {fields.map((field, index) => (
                          <div key={field.id} className="space-y-1">
                            <div className="grid grid-cols-[1fr_1fr_140px_32px_32px] gap-2 items-start">
                            <FormField
                              control={form.control}
                              name={`raceClasses.${index}.name`}
                              render={({ field }) => (
                                <FormItem>
                                  <FormControl>
                                    <Input placeholder="e.g. 450 Pro" {...field} />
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
                                        >
                                          <span className="truncate text-sm">{label}</span>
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
                                      {...field}
                                      value={field.value ?? ""}
                                    />
                                  </FormControl>
                                  <FormMessage />
                                </FormItem>
                              )}
                            />
                            <Button
                              type="button"
                              variant="ghost"
                              size="icon"
                              title={expandedDetailRows.has(index) ? "Hide details" : "Add class rules / details"}
                              className={`h-9 w-8 mt-0 ${expandedDetailRows.has(index) ? "text-primary bg-primary/10" : "text-muted-foreground hover:text-primary hover:bg-primary/10"}`}
                              onClick={() => setExpandedDetailRows(prev => {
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
                              onClick={() => {
                                remove(index);
                                setExpandedDetailRows(prev => {
                                  const next = new Set<number>();
                                  prev.forEach(i => { if (i < index) next.add(i); else if (i > index) next.add(i - 1); });
                                  return next;
                                });
                              }}
                            >
                              <Trash2 size={14} />
                            </Button>
                            </div>
                            {expandedDetailRows.has(index) && (
                              <FormField
                                control={form.control}
                                name={`raceClasses.${index}.details`}
                                render={({ field }) => (
                                  <FormItem>
                                    <FormControl>
                                      <textarea
                                        {...field}
                                        rows={3}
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
                        </div>
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          className="w-full gap-2 border-dashed font-heading uppercase tracking-wider text-muted-foreground hover:text-foreground mt-1"
                          onClick={() => { append({ name: "", maxRiders: "", seriesIds: [], details: "" }); scrollClassesToBottom(); }}
                        >
                          <Plus size={14} /> Add Class
                        </Button>
                      </div>
                    </div>

                    <div className="space-y-3">
                      <AdvancedSection title="Rider requirements" active={[form.watch("requireAma") && "AMA #", form.watch("requireClubId") && "Club ID", form.watch("requireWaiver") && "Waiver", form.watch("requireLiabilityWaiver") && "Liability waiver", form.watch("noDuplicateBibs") && "No duplicate bibs"].filter(Boolean) as string[]}>
                      {/* Require AMA# checkbox */}
                      <div className="flex items-center gap-2">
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
                      </div>

                      {/* No Duplicate Bibs checkbox */}
                      <div className="flex items-center gap-2">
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
                      </div>

                      {/* Require Club ID# checkbox */}
                      <div className="flex items-center gap-2">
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
                              <FormLabel className="cursor-pointer font-normal">Require club ID #</FormLabel>
                            </FormItem>
                          )}
                        />
                      </div>

                      {/* Require Waiver checkbox */}
                      {!isAdmin && (() => {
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

                      {/* Require Liability Waiver checkbox */}
                      {!isAdmin && (() => {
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

                      </AdvancedSection>

                      {/* Scoring Format dropdown */}
                      <FormField
                        control={form.control}
                        name="scoringTableId"
                        render={({ field }) => (
                          <FormItem>
                            <FormLabel>Scoring Format</FormLabel>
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
                            <FormLabel>AMA Event ID</FormLabel>
                            <FormControl>
                              <Input placeholder="e.g. 12345" {...field} />
                            </FormControl>
                            <p className="text-xs text-muted-foreground">Optional — used for AMA report export.</p>
                            <FormMessage />
                          </FormItem>
                        )}
                      />


                      {/* Collect Payments toggle */}
                      {!isAdmin && (
                        <div className="flex items-center gap-2">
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
                              <TooltipContent side="right" className="max-w-56">
                                Set up Stripe Connect under <strong>Payments</strong> in the sidebar to collect entry fees.
                              </TooltipContent>
                            </Tooltip>
                          )}
                        </div>
                      )}
                    </div>

                    <div className="grid grid-cols-2 gap-4">
                      <FormField
                        control={form.control}
                        name="entryFee"
                        render={({ field }) => (
                          <FormItem>
                            <FormLabel>Entry Fee ($)</FormLabel>
                            <FormControl>
                              <div className="relative">
                                <DollarSign size={15} className="absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground" />
                                <Input
                                  {...field}
                                  type="number" inputMode="decimal"
                                  min="0"
                                  step="0.01"
                                  placeholder="0.00"
                                  className="pl-8"
                                  disabled={!watchPaymentEnabled}
                                />
                              </div>
                            </FormControl>
                            <FormMessage />
                          </FormItem>
                        )}
                      />
                    </div>

                    <AdvancedSection title="Early sign-up, rentals & add-ons" active={[watchPaymentEnabled && watchEarlyBirdEnabled && "Early sign-up", watchTransponderRentalEnabled && "Transponder rentals", watchPaymentEnabled && Number(form.watch("rfidStickerFee") || 0) > 0 && "Sticker fee"].filter(Boolean) as string[]}>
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
                                  <FormLabel>Early Bird Fee ($)</FormLabel>
                                  <FormControl>
                                    <div className="relative">
                                      <DollarSign size={15} className="absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground" />
                                      <Input type="number" inputMode="decimal" min="0" step="0.01" placeholder="0.00" className="pl-8" {...field} />
                                    </div>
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
                                  <FormLabel>Incentive Period Ends</FormLabel>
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

                    {/* RFID sticker fee — only shown for RFID events with payments */}
                    {stripeReady && watchPaymentEnabled && (
                      <div className="space-y-2 pl-0.5">
                        <FormField
                          control={form.control}
                          name="rfidStickerFee"
                          render={({ field }) => (
                            <FormItem className="ml-0">
                              <FormLabel>RFID Sticker Fee ($) <span className="text-muted-foreground font-normal">(optional)</span></FormLabel>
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

                    {/* Transponder rental — active-transponder events. Paid online with the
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
                                <FormLabel>Rental Fee per Transponder ($)</FormLabel>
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
                      <div className="flex items-center justify-between">
                        <p className="text-sm font-medium text-foreground">Purchase Options</p>
                        <div className="flex gap-2">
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

                    </AdvancedSection>

                    <div className="border-t pt-4">
                      <p className="text-xs font-bold uppercase tracking-widest text-muted-foreground mb-3 flex items-center gap-1.5"><Clock size={12} /> Registration Window</p>
                      <div className="grid grid-cols-2 gap-4">
                        <FormField
                          control={form.control}
                          name="registrationOpen"
                          render={({ field }) => (
                            <FormItem>
                              <FormLabel>Opens</FormLabel>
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
                              <FormLabel>Closes</FormLabel>
                              <FormControl>
                                <DateTimePicker value={field.value ?? ""} onChange={field.onChange} />
                              </FormControl>
                              <FormMessage />
                            </FormItem>
                          )}
                        />
                      </div>
                    </div>

                    <AdvancedSection title="Brand contingencies">
                    {/* Brand Contingencies */}
                    {!isAdmin && (() => {
                      const allKnown = [...new Set([...libraryContingencies, ...editContingencyBrands])];
                      const handleAddBrand = () => {
                        const trimmed = editNewBrandInput.trim();
                        if (!trimmed || allKnown.includes(trimmed)) { setEditNewBrandInput(""); return; }
                        const updatedLibrary = [...libraryContingencies, trimmed];
                        setEditContingencyBrands(prev => [...prev, trimmed]);
                        setEditNewBrandInput("");
                        if (clubId) {
                          putClubSettings.mutate({ clubId, data: { brandContingencies: updatedLibrary } as any });
                        }
                      };
                      return (
                        <div className="space-y-2">
                          <div className="flex items-center gap-1.5">
                            <Flag size={13} className="text-muted-foreground" />
                            <label className="text-sm font-medium">Brand Contingencies</label>
                          </div>
                          <div className="border rounded-lg p-3 space-y-2.5 bg-muted/20">
                            {allKnown.length === 0 && (
                              <p className="text-xs text-muted-foreground">No contingency brands yet — add one below.</p>
                            )}
                            {allKnown.length > 0 && (
                              <div className="flex flex-wrap gap-1.5">
                                {allKnown.map(brand => {
                                  const selected = editContingencyBrands.includes(brand);
                                  return (
                                    <button
                                      key={brand}
                                      type="button"
                                      onClick={() => setEditContingencyBrands(selected
                                        ? editContingencyBrands.filter(b => b !== brand)
                                        : [...editContingencyBrands, brand]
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
                                value={editNewBrandInput}
                                onChange={e => setEditNewBrandInput(e.target.value)}
                                onKeyDown={e => { if (e.key === "Enter") { e.preventDefault(); handleAddBrand(); } }}
                                className="h-8 text-sm"
                              />
                              <Button aria-label="Add brand" type="button" variant="outline" size="sm" className="h-8 px-3 shrink-0" onClick={handleAddBrand}>
                                <Plus size={14} />
                              </Button>
                            </div>
                          </div>
                        </div>
                      );
                    })()}

                    </AdvancedSection>

                    {filteredSeriesList.length > 0 && (
                      <div className="border-t pt-4 space-y-1.5">
                        <label className="text-sm font-medium">Series</label>
                        <Select value={editSeriesId} onValueChange={setEditSeriesId}>
                          <SelectTrigger>
                            <SelectValue placeholder="None" />
                          </SelectTrigger>
                          <SelectContent>
                            <SelectItem value="none">None</SelectItem>
                            {filteredSeriesList.map(s => (
                              <SelectItem key={s.id} value={String(s.id)}>{s.name} ({s.season})</SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                        {clubSeriesList.length > filteredSeriesList.length && (
                          <p className="text-xs text-muted-foreground">Only series with a matching scoring format are shown.</p>
                        )}
                      </div>
                    )}

                    <div className="pt-4 flex justify-end gap-2">
                      <Button variant="ghost" type="button" onClick={() => setIsEditing(false)}>Cancel</Button>
                      <Button type="submit" disabled={updateMutation.isPending} className="font-heading uppercase">
                        <Save size={16} className="mr-2" /> Save Changes
                      </Button>
                    </div>
                  </form>
                </Form>
              ) : (
                <div className="space-y-6">
                  <div className="grid grid-cols-2 gap-y-6">
                    <div>
                      <div className="text-sm font-bold text-muted-foreground uppercase tracking-widest mb-1">Date</div>
                      <div className="font-medium flex items-center gap-2"><Calendar size={16} className="text-primary"/> {formatEventDatesFull(event.date, (event as any).endDate)}</div>
                    </div>
                    <div>
                      <div className="text-sm font-bold text-muted-foreground uppercase tracking-widest mb-1">Status</div>
                      <div className="font-medium inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-bold uppercase tracking-wider bg-primary/10 text-primary border border-primary/20">
                        {event.status.replace(/_/g, ' ')}
                      </div>
                    </div>
                    <div>
                      <div className="text-sm font-bold text-muted-foreground uppercase tracking-widest mb-1">Location</div>
                      <div className="font-medium flex items-center gap-2"><MapPin size={16} className="text-primary"/> {event.location || "TBA"}, {event.state}</div>
                    </div>
                    <div>
                      <div className="text-sm font-bold text-muted-foreground uppercase tracking-widest mb-1">Track</div>
                      <div className="font-medium flex items-center gap-2"><Flag size={16} className="text-primary"/> {event.trackName || "TBA"}</div>
                    </div>
                    <div>
                      <div className="text-sm font-bold text-muted-foreground uppercase tracking-widest mb-1">Timing Technology</div>
                      <div className="font-medium">
                        <span className="inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-bold uppercase tracking-wider bg-muted text-muted-foreground border border-border">
                          {timingTagsLabel(eventTimingTags(event))}
                        </span>
                      </div>
                    </div>
                    <div>
                      <div className="text-sm font-bold text-muted-foreground uppercase tracking-widest mb-1">Quick Check-In</div>
                      <div className="flex items-center gap-3">
                        <span className={`inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-bold uppercase tracking-wider border ${
                          (event as any).quickCheckinEnabled
                            ? "bg-green-100 text-green-700 border-green-200"
                            : "bg-muted text-muted-foreground border-border"
                        }`}>
                          {(event as any).quickCheckinEnabled ? "Enabled" : "Disabled"}
                        </span>
                        <Button
                          variant="outline"
                          size="sm"
                          disabled={updateMutation.isPending}
                          onClick={() => {
                            // Turning it on asks what riders need first.
                            if (!(event as any).quickCheckinEnabled) { setOverviewQcReqOpen(true); return; }
                            updateMutation.mutate(
                              { eventId, data: { quickCheckinEnabled: false } as any },
                              { onSuccess: () => queryClient.invalidateQueries({ queryKey: getGetEventQueryKey(eventId) }) }
                            );
                          }}
                        >
                          {(event as any).quickCheckinEnabled ? "Disable" : "Enable"}
                        </Button>
                        {(event as any).quickCheckinEnabled && (
                          <Button variant="ghost" size="sm" onClick={() => setOverviewQcReqOpen(true)}>Requirements</Button>
                        )}
                      </div>
                      <p className="text-xs text-muted-foreground mt-1">
                        On race day, riders get a phone notification when they arrive within 1 mile of the track and check in from the rider app.
                      </p>
                      {(event as any).quickCheckinEnabled && (
                        <p className="text-xs text-muted-foreground mt-1">
                          {quickCheckinRequirementsSummary(toQuickCheckinRequirements((event as any).quickCheckinRequirements))}
                        </p>
                      )}
                      <QuickCheckinRequirementsDialog
                        open={overviewQcReqOpen}
                        onOpenChange={setOverviewQcReqOpen}
                        value={toQuickCheckinRequirements((event as any).quickCheckinRequirements)}
                        saving={updateMutation.isPending}
                        onSave={v => {
                          updateMutation.mutate(
                            { eventId, data: { quickCheckinEnabled: true, quickCheckinRequirements: v } as any },
                            {
                              onSuccess: () => {
                                setOverviewQcReqOpen(false);
                                queryClient.invalidateQueries({ queryKey: getGetEventQueryKey(eventId) });
                              },
                            }
                          );
                        }}
                        context={{
                          paymentEnabled: !!(event as any).paymentEnabled,
                          requiresWaiver: !!((event as any).requireWaiver || (event as any).requireLiabilityWaiver),
                        }}
                      />
                      {(event as any).quickCheckinEnabled && (event as any).trackLat == null && (
                        <p className="text-xs text-amber-800 bg-amber-50 border border-amber-200 rounded-md px-3 py-2 mt-2 flex gap-1.5">
                          <AlertTriangle size={14} className="shrink-0 mt-0.5" />
                          <span>
                            We couldn't find this track on the map, so riders won't get the arrival alert and the 1-mile check is skipped.
                            Click <strong>Edit</strong> and add the track's street address, city and ZIP, then save.
                          </span>
                        </p>
                      )}
                    </div>
                  </div>

                  <div className="grid grid-cols-2 gap-y-6 pt-2">
                    <div>
                      <div className="text-sm font-bold text-muted-foreground uppercase tracking-widest mb-1">Entry Fee</div>
                      <div className="font-heading font-bold text-xl flex items-center gap-1">
                        {event.entryFee != null
                          ? <><span className="text-primary"><DollarSign size={18} className="inline -mt-0.5" /></span>{Number(event.entryFee).toFixed(2)}</>
                          : <span className="text-muted-foreground text-sm font-normal italic">Not set</span>
                        }
                      </div>
                    </div>
                    {(event as any).transponderRentalEnabled && (
                      <div>
                        <div className="text-sm font-bold text-muted-foreground uppercase tracking-widest mb-1">Transponder Rental</div>
                        <div className="font-heading font-bold text-xl flex items-center gap-1">
                          <span className="text-primary"><DollarSign size={18} className="inline -mt-0.5" /></span>
                          {(event as any).transponderRentalFee != null ? Number((event as any).transponderRentalFee).toFixed(2) : "—"}
                          <span className="text-xs font-normal text-muted-foreground ml-1">/ rider</span>
                        </div>
                      </div>
                    )}
                    {(event as any).rfidStickerFee != null && (
                      <div>
                        <div className="text-sm font-bold text-muted-foreground uppercase tracking-widest mb-1">RFID Sticker Fee</div>
                        <div className="font-heading font-bold text-xl flex items-center gap-1">
                          <span className="text-primary"><DollarSign size={18} className="inline -mt-0.5" /></span>
                          {Number((event as any).rfidStickerFee).toFixed(2)}
                          <span className="text-xs font-normal text-muted-foreground ml-1">/ rider</span>
                        </div>
                      </div>
                    )}
                  </div>

                  <div className="grid grid-cols-2 gap-y-6 pt-2">
                    <div>
                      <div className="text-sm font-bold text-muted-foreground uppercase tracking-widest mb-1">Registration Opens</div>
                      <div className="font-medium flex items-center gap-2">
                        <Clock size={16} className="text-primary" />
                        {event.registrationOpen
                          ? format(new Date(event.registrationOpen), "MMM d, yyyy 'at' h:mm a")
                          : <span className="text-muted-foreground italic text-sm">Not set</span>}
                      </div>
                    </div>
                    <div>
                      <div className="text-sm font-bold text-muted-foreground uppercase tracking-widest mb-1">Registration Closes</div>
                      <div className="font-medium flex items-center gap-2">
                        <Clock size={16} className="text-primary" />
                        {event.registrationClose
                          ? format(new Date(event.registrationClose), "MMM d, yyyy 'at' h:mm a")
                          : <span className="text-muted-foreground italic text-sm">Not set</span>}
                      </div>
                    </div>
                  </div>

                  <div className="pt-4 border-t">
                    <div className="text-sm font-bold text-muted-foreground uppercase tracking-widest mb-3">Race Classes</div>
                    {event.raceClasses?.length ? (
                      <div className="border rounded-sm overflow-hidden">
                        <div className="grid grid-cols-[1fr_120px] text-xs font-bold uppercase tracking-wider text-muted-foreground bg-muted/50 px-3 py-2 border-b">
                          <span>Class</span>
                          <span className="text-right">Max Riders</span>
                        </div>
                        {event.raceClasses.map((cls) => (
                          <div key={cls} className="grid grid-cols-[1fr_120px] px-3 py-2.5 border-b last:border-0 items-center">
                            <span className="font-medium">{cls}</span>
                            <span className="text-right text-sm">
                              {limits[cls] != null
                                ? <span className="font-heading font-bold">{limits[cls]}</span>
                                : <span className="text-muted-foreground italic">Unlimited</span>
                              }
                            </span>
                          </div>
                        ))}
                      </div>
                    ) : (
                      <span className="text-muted-foreground italic text-sm">None defined</span>
                    )}
                  </div>
                </div>
              )}
            </CardContent>
          </Card>

          {/* Embed Widget Card */}
          <EmbedWidgetCard eventId={eventId} />

        </div>

        <div className="space-y-6">
          <Card>
            <CardHeader className="flex flex-row items-center gap-2 pb-3 border-b">
              <Link2 size={18} className="text-primary" />
              <CardTitle className="font-heading uppercase text-base">Registration Link</CardTitle>
            </CardHeader>
            <CardContent className="p-4 space-y-3">
              {event.status === "registration_open" ? (
                <>
                  <p className="text-xs text-muted-foreground">Share this link with riders so they can register online.</p>
                  <div className="bg-muted rounded-md px-3 py-2 text-xs font-mono break-all text-muted-foreground select-all">
                    {registrationUrl}
                  </div>
                  <Button onClick={copyLink} className="w-full font-heading uppercase tracking-wider" size="sm">
                    {copied ? <><Check size={14} className="mr-2" /> Copied!</> : <><Copy size={14} className="mr-2" /> Copy Link</>}
                  </Button>
                  {(event.registrationOpen || event.registrationClose) && (
                    <div className="border-t pt-3 space-y-1.5 text-xs text-muted-foreground">
                      {event.registrationOpen && (
                        <div className="flex items-center justify-between">
                          <span className="font-bold uppercase tracking-wider">Opens</span>
                          <span>{format(new Date(event.registrationOpen), "MMM d 'at' h:mm a")}</span>
                        </div>
                      )}
                      {event.registrationClose && (
                        <div className="flex items-center justify-between">
                          <span className="font-bold uppercase tracking-wider">Closes</span>
                          <span>{format(new Date(event.registrationClose), "MMM d 'at' h:mm a")}</span>
                        </div>
                      )}
                    </div>
                  )}
                </>
              ) : (
                <p className="text-xs text-muted-foreground">
                  Set the event status to <strong>Registration Open</strong> to activate the rider registration link.
                </p>
              )}
            </CardContent>
          </Card>

          {/* Discount Code Generator */}
          {canManageDiscountCodes && (<Card>
            <CardHeader className="flex flex-row items-center gap-2 pb-3 border-b">
              <Ticket size={18} className="text-primary" />
              <CardTitle className="font-heading uppercase text-base">Discount Codes</CardTitle>
            </CardHeader>
            <CardContent className="p-4 space-y-3">
              <p className="text-xs text-muted-foreground">Create codes to give riders a complimentary or discounted entry.</p>

              {/* Auto vs Custom mode */}
              <div className="flex rounded-md border overflow-hidden text-xs">
                <button
                  type="button"
                  className={`flex-1 py-1.5 font-medium transition-colors ${compCodeMode === "auto" ? "bg-primary text-primary-foreground" : "bg-transparent text-muted-foreground hover:bg-muted"}`}
                  onClick={() => setCompCodeMode("auto")}
                >
                  Auto-generate
                </button>
                <button
                  type="button"
                  className={`flex-1 py-1.5 font-medium transition-colors ${compCodeMode === "custom" ? "bg-primary text-primary-foreground" : "bg-transparent text-muted-foreground hover:bg-muted"}`}
                  onClick={() => setCompCodeMode("custom")}
                >
                  Custom code
                </button>
              </div>

              {/* Custom code input */}
              {compCodeMode === "custom" && (
                <div>
                  <label className="text-[10px] font-bold uppercase tracking-widest text-muted-foreground block mb-1">Code String</label>
                  <Input
                    placeholder="e.g. RMROOST2026"
                    value={compCustomCode}
                    onChange={e => setCompCustomCode(e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, ""))}
                    className="h-9 text-sm font-mono uppercase"
                    maxLength={20}
                    autoFocus
                  />
                </div>
              )}

              {/* Discount type toggle */}
              <div className="flex rounded-md border overflow-hidden text-xs">
                <button
                  type="button"
                  className={`flex-1 py-1.5 font-medium transition-colors ${compDiscountType === "fixed" ? "bg-primary text-primary-foreground" : "bg-transparent text-muted-foreground hover:bg-muted"}`}
                  onClick={() => setCompDiscountType("fixed")}
                >
                  $ Fixed
                </button>
                <button
                  type="button"
                  className={`flex-1 py-1.5 font-medium transition-colors ${compDiscountType === "percentage" ? "bg-primary text-primary-foreground" : "bg-transparent text-muted-foreground hover:bg-muted"}`}
                  onClick={() => setCompDiscountType("percentage")}
                >
                  % Off
                </button>
              </div>

              <div className={`gap-2 ${compCodeMode === "auto" ? "grid grid-cols-2" : "flex flex-col"}`}>
                <div>
                  <label className="text-[10px] font-bold uppercase tracking-widest text-muted-foreground block mb-1">
                    {compDiscountType === "percentage" ? "% Amount" : "$ Amount"}
                  </label>
                  <Input
                    type="number" inputMode="decimal"
                    min="0"
                    max={compDiscountType === "percentage" ? "100" : undefined}
                    step={compDiscountType === "percentage" ? "1" : "0.01"}
                    value={compAmount}
                    onChange={e => setCompAmount(e.target.value)}
                    placeholder={compDiscountType === "percentage" ? "10" : "0.00"}
                    className="h-9 text-sm"
                  />
                </div>
                {compCodeMode === "auto" && (
                  <div>
                    <label className="text-[10px] font-bold uppercase tracking-widest text-muted-foreground block mb-1"># Codes</label>
                    <Input
                      type="number" inputMode="numeric"
                      min="1"
                      max="100"
                      value={compCount}
                      onChange={e => setCompCount(e.target.value)}
                      className="h-9 text-sm"
                    />
                  </div>
                )}
              </div>

              {/* Usage type */}
              <div>
                <label className="text-[10px] font-bold uppercase tracking-widest text-muted-foreground block mb-1">Usage</label>
                <Select value={compUsageType} onValueChange={(v: any) => setCompUsageType(v)}>
                  <SelectTrigger className="h-9 text-sm">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="one_time">One-time use</SelectItem>
                    <SelectItem value="limited">Limited uses</SelectItem>
                    <SelectItem value="unlimited">Unlimited</SelectItem>
                  </SelectContent>
                </Select>
                {compUsageType === "limited" && (
                  <Input
                    type="number" inputMode="numeric"
                    min="2"
                    value={compLimitedCount}
                    onChange={e => setCompLimitedCount(e.target.value)}
                    placeholder="Number of uses"
                    className="h-9 text-sm mt-1.5"
                  />
                )}
              </div>

              {/* Expiry */}
              <div>
                <div className="flex items-center gap-2 mb-1">
                  <input
                    type="checkbox"
                    id="comp-has-expiry"
                    checked={compHasExpiry}
                    onChange={e => { setCompHasExpiry(e.target.checked); setCompExpiresAt(""); }}
                    className="h-3.5 w-3.5"
                  />
                  <label htmlFor="comp-has-expiry" className="text-[10px] font-bold uppercase tracking-widest text-muted-foreground cursor-pointer">Set expiry date</label>
                </div>
                {compHasExpiry && (
                  <Input
                    type="datetime-local"
                    value={compExpiresAt}
                    onChange={e => setCompExpiresAt(e.target.value)}
                    className="h-9 text-sm"
                  />
                )}
              </div>

              <Button
                onClick={handleGenerateCompCodes}
                disabled={compGenerating || !compAmount || parseFloat(compAmount) <= 0 || (compCodeMode === "custom" && !compCustomCode.trim())}
                className="w-full font-heading uppercase tracking-wider"
                size="sm"
              >
                {compGenerating
                  ? <><Loader2 size={14} className="mr-2 animate-spin" /> {compCodeMode === "custom" ? "Creating..." : "Generating..."}</>
                  : <><Plus size={14} className="mr-2" /> {compCodeMode === "custom" ? "Create Code" : "Generate Codes"}</>}
              </Button>

              {generatedCodes.length > 0 && (
                <div className="border-t pt-3 space-y-2">
                  <div className="flex items-center justify-between">
                    <p className="text-[10px] font-bold uppercase tracking-widest text-muted-foreground">
                      New — {generatedDiscountType === "percentage" ? `${generatedAmount.toFixed(0)}% off` : `${formatMoney(generatedAmount)}`} each
                    </p>
                    <button
                      onClick={() => {
                        navigator.clipboard.writeText(generatedCodes.join("\n"));
                        setCopiedCode("__all__");
                        setTimeout(() => setCopiedCode(null), 2000);
                      }}
                      className="text-xs text-primary hover:underline"
                    >
                      {copiedCode === "__all__" ? "Copied!" : "Copy all"}
                    </button>
                  </div>
                  <div className="space-y-1">
                    {generatedCodes.map(code => (
                      <div key={code} className="flex items-center justify-between bg-muted rounded px-2.5 py-1.5">
                        <span className="font-mono text-sm font-bold tracking-widest">{code}</span>
                        <button
                          onClick={() => {
                            navigator.clipboard.writeText(code);
                            setCopiedCode(code);
                            setTimeout(() => setCopiedCode(null), 2000);
                          }}
                          className="text-muted-foreground hover:text-foreground transition-colors ml-2"
                        >
                          {copiedCode === code ? <Check size={14} /> : <Copy size={14} />}
                        </button>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {existingCodes.length > 0 && (
                <div className="border-t pt-3">
                  <p className="text-[10px] font-bold uppercase tracking-widest text-muted-foreground mb-2">All Codes</p>
                  <div className="space-y-1 max-h-48 overflow-y-auto">
                    {existingCodes.map((c: any) => (
                      <div key={c.code} className="flex items-center justify-between text-xs py-1.5 border-b last:border-0">
                        <div className="flex items-center gap-2">
                          <span className="font-mono font-bold tracking-widest">{c.code}</span>
                          {c.riderId && (
                            <span className="bg-primary/10 text-primary border border-primary/20 rounded px-1.5 py-0.5 text-[9px] font-bold uppercase tracking-wider leading-none">
                              {c.riderName ? c.riderName : "Rider-specific"}
                            </span>
                          )}
                        </div>
                        <div className="flex items-center gap-3 text-muted-foreground">
                          <span className="font-medium">
                            {c.discountType === "percentage" ? `${c.amount.toFixed(0)}% off` : `${formatMoney(c.amount)}`}
                          </span>
                          <span className={c.usesCount >= c.maxUses ? "text-red-500 font-medium" : "text-green-600 font-medium"}>
                            {c.usesCount >= c.maxUses ? "Used" : `${c.usesCount}/${c.maxUses === 999999 ? "∞" : c.maxUses}`}
                          </span>
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </CardContent>
          </Card>)}

          <Card>
            <CardHeader className="bg-sidebar text-sidebar-foreground border-b rounded-t-lg pb-4">
              <CardTitle className="font-heading uppercase text-xl text-white">Race Day Summary</CardTitle>
            </CardHeader>
            <CardContent className="p-0">
              <div className="divide-y">
                <div className="p-4 flex justify-between items-center">
                  <div className="flex items-center gap-3">
                    <Users className="text-muted-foreground" size={20} />
                    <span className="font-medium">Total Registered</span>
                  </div>
                  <span className="text-xl font-heading font-bold">{summary?.totalRegistered || 0}</span>
                </div>
                <div className="p-4 flex justify-between items-center">
                  <div className="flex items-center gap-3">
                    <CheckCircle className="text-secondary" size={20} />
                    <span className="font-medium">Checked In</span>
                  </div>
                  <span className="text-xl font-heading font-bold text-secondary">{summary?.checkedIn || 0}</span>
                </div>
                <div className="p-4 flex justify-between items-center">
                  <div className="flex items-center gap-3">
                    <Flag className="text-primary" size={20} />
                    <span className="font-medium">Motos Scheduled</span>
                  </div>
                  <span className="text-xl font-heading font-bold">{summary?.motosScheduled || 0}</span>
                </div>
              </div>
            </CardContent>
          </Card>
        </div>
      </div>

      {/* Rare and destructive: kept out of the way at the bottom (Hick's law). */}
      <div className="flex justify-end border-t pt-6">
        <Button
          variant="ghost"
          size="sm"
          className="text-muted-foreground hover:text-destructive hover:bg-destructive/10 font-heading uppercase tracking-wider"
          onClick={() => setDeleteConfirmOpen(true)}
        >
          <Trash2 size={14} className="mr-1.5" /> Delete Event
        </Button>
      </div>

      <AlertDialog open={deleteConfirmOpen} onOpenChange={setDeleteConfirmOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete "{event.name}"?</AlertDialogTitle>
            <AlertDialogDescription>
              This will permanently delete the event and all associated registrations, check-ins, motos, and results. This cannot be undone.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={deleteMutation.isPending}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={handleDeleteEvent}
              disabled={deleteMutation.isPending}
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
            >
              {deleteMutation.isPending ? <><Loader2 size={14} className="mr-1.5 animate-spin" /> Deleting…</> : "Delete Event"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
