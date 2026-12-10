import { useState, useRef, useEffect, useCallback } from "react";
import { useAuth } from "@/contexts/AuthContext";
import { activateOnKey } from "@/lib/activateOnKey";
import { formatMoney } from "@/lib/money";
import { PageSkeleton } from "@/components/PageSkeleton";
import { RENTAL_UNITS_KEY, useRentalUnits } from "@/components/organizer/RentalInventory";
import { Link, useParams } from "wouter";
import { useGetEvent, useListCheckins, useGetRaceDaySummary, useCheckinRider, useAssignRfid, useUpdateRegistration } from "@workspace/api-client-react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Search, CheckCircle, Tag, X, AlertCircle, Clock, RefreshCw, CheckCircle2, Banknote, CreditCard, ExternalLink, Loader2, ShieldCheck, ShieldAlert, Keyboard, Smartphone } from "lucide-react";
import { QRCodeSVG } from "qrcode.react";
import { useOfflineAwareQuery } from "@/hooks/useOfflineAwareQuery";
import { useOfflineStatus } from "@/hooks/useOfflineStatus";
import { useSyncQueue } from "@/hooks/useSyncQueue";
import { CacheStatusBadge } from "@/components/CacheStatusBadge";
import { normalizeActiveTransponderIdentifier } from "@workspace/api-zod";
import { isInvalidAssignedActiveTransponderIdentifier } from "@/lib/activeTransponder";
import { RM_TRACKR_NAME, RM_TRACKR_PRICE } from "@/lib/rmTrackr";
import { eventTimingTags, missingCheckinTag, offeredTags, splitRegistrationTag, type TimingTags } from "@/components/organizer/timingTags";
import { CashTender } from "@/components/organizer/CashTender";
import { TeamTranspondersDialog } from "@/components/organizer/TeamTransponders";

// RFID tags: alphanumeric + dashes, 1–32 characters.
function isInvalidRfid(val: string | null | undefined): boolean {
  if (!val || !val.trim()) return false;
  return !/^[A-Za-z0-9\-]{1,32}$/.test(val.trim());
}
import { getListCheckinsQueryKey, getGetRaceDaySummaryQueryKey, getListRegistrationsQueryKey, getListRidersQueryKey } from "@workspace/api-client-react";
import { CardPaymentPanel, type CardStarted, type CardStartOptions } from "@/components/payments/CardPaymentPanel";
import { responseErrorMessage } from "@/lib/friendlyErrors";
import { useToast } from "@/hooks/use-toast";
import { pulse } from "@/lib/pulse";

type TagKind = "transponder" | "rfid";

/**
 * A check-in row's transponder number and RFID sticker, each on its own. An
 * event can be timed by RM TrackR loops and RFID readers together, so a rider
 * may have both. Older servers (the desktop app) only send the last-set tag.
 */
function riderTags(c: any, tags: TimingTags): { transponder: string | null; rfid: string | null } {
  // An old RFID sticker number in the transponder field is a sticker.
  const regTag = splitRegistrationTag(c.transponderNumber !== undefined ? c.transponderNumber : c.myLapsTransponderNumber);
  const transponder = regTag.transponder;
  let rfid: string | null;
  if (c.rfidTag !== undefined) rfid = c.rfidTag?.trim() || null;
  else {
    const last = c.rfidNumber?.trim() || null;
    rfid = last && last.toLowerCase() !== transponder?.toLowerCase() && tags.rfid ? last : null;
  }
  return { transponder, rfid: rfid ?? regTag.sticker };
}

/**
 * The kinds of number a rider has for the event: on this event (registration,
 * sticker) or on their account (every number they own times them).
 */
function heldKinds(c: any, held: { transponder: string | null; rfid: string | null }): { transponder: boolean; rfid: boolean } {
  const owned: Array<{ kind: string }> = c.ownedTransponders ?? [];
  return {
    transponder: !!held.transponder || !!c.rmTrackrTransponder || owned.some(t => t.kind === "trackr"),
    rfid: !!held.rfid || owned.some(t => t.kind === "rfid"),
  };
}

/** Has the rider a tag of each kind the event uses (either one when it uses both)? */
function hasNeededTags(tags: TimingTags, held: { transponder: boolean; rfid: boolean }): boolean {
  if (!tags.fromReaders) return held.transponder || held.rfid;
  return (!tags.transponder || held.transponder) && (!tags.rfid || held.rfid);
}

function RentalTransponderInput({ registrationId, eventId, onDone, currentNumber }: { registrationId: number; eventId: number; onDone: () => void; currentNumber?: string }) {
  const [value, setValue] = useState(
    () => normalizeActiveTransponderIdentifier(currentNumber) ?? "",
  );
  const inputRef = useRef<HTMLInputElement>(null);
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const [saving, setSaving] = useState(false);
  // The club's available rental units, offered as suggestions (typing any number still works).
  const { data: units = [] } = useRentalUnits();
  const available = units.filter(u => u.status === "available");
  const listId = `rental-units-${registrationId}`;

  useEffect(() => { inputRef.current?.focus(); }, []);

  const submit = async () => {
    const tag = value.trim();
    if (!tag) return;
    const normalizedTag = normalizeActiveTransponderIdentifier(tag);
    if (!normalizedTag) {
      toast({
        title: "Invalid transponder",
        description: "Use 1–9 hexadecimal characters (0–9, A–F).",
        variant: "destructive",
      });
      return;
    }
    setSaving(true);
    try {
      const res = await fetch(`/api/events/${eventId}/registrations/${registrationId}/assign-rental-transponder`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ transponderNumber: normalizedTag }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || "Couldn't assign");
      queryClient.invalidateQueries({ queryKey: getListCheckinsQueryKey(eventId) });
      queryClient.invalidateQueries({ queryKey: RENTAL_UNITS_KEY });
      toast({ title: "Rental assigned", description: `#${normalizedTag.toUpperCase()} — removed from the rider automatically after the event` });
      onDone();
    } catch (e: any) {
      toast({ title: "Couldn't assign transponder", description: e.message, variant: "destructive" });
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="mt-3 flex items-center gap-2 border-t pt-3">
      <Tag size={16} className="text-emerald-600 flex-shrink-0" />
      <Input
        ref={inputRef}
        value={value}
        onChange={e => setValue(e.target.value)}
        onKeyDown={e => { if (e.key === "Enter") submit(); if (e.key === "Escape") onDone(); }}
        placeholder={available.length ? `Pick or type a rental unit (${available.length} available)` : "Enter transponder number…"}
        className="h-9 text-sm font-mono flex-1"
        disabled={saving}
        list={listId}
        aria-label="Rental transponder number"
      />
      <datalist id={listId}>
        {available.map(u => (
          <option key={u.id} value={u.transponderNumber.toUpperCase()}>{u.label ?? ""}</option>
        ))}
      </datalist>
      <Button size="sm" className="h-9 font-heading uppercase px-3 bg-emerald-600 hover:bg-emerald-700" onClick={submit} disabled={!value.trim() || saving}>
        Assign
      </Button>
      <Button size="icon" variant="ghost" className="h-9 w-9 text-muted-foreground" onClick={onDone}>
        <X size={16} />
      </Button>
    </div>
  );
}

function RfidInput({ riderId, eventId, onDone, isActiveTransponder, currentTag, owned = [] }: { riderId: number; eventId: number; onDone: () => void; isActiveTransponder?: boolean; currentTag?: string; owned?: Array<{ number: string; kind: string; label?: string | null }> }) {
  // The rider's own numbers of this kind (they may own one per bike), one tap to use at this event.
  const ownedOfKind = owned.filter((t) => t.kind === (isActiveTransponder ? "trackr" : "rfid"));
  const [value, setValue] = useState(() =>
    isActiveTransponder
      ? normalizeActiveTransponderIdentifier(currentTag) ?? ""
      : currentTag ?? "",
  );
  const inputRef = useRef<HTMLInputElement>(null);
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const assignMutation = useAssignRfid();

  useEffect(() => { inputRef.current?.focus(); }, []);

  const submit = () => {
    const tag = value.trim();
    if (!tag) return;
    const normalizedTag = isActiveTransponder
      ? normalizeActiveTransponderIdentifier(tag)
      : tag;
    if (!normalizedTag) {
      toast({
        title: "Invalid transponder",
        description: "Use 1–9 hexadecimal characters (0–9, A–F).",
        variant: "destructive",
      });
      return;
    }
    assignMutation.mutate({
      data: {
        riderId,
        rfidNumber: normalizedTag,
        eventId,
        ...(isActiveTransponder ? { assignmentType: "active_transponder" as const } : {}),
      },
    }, {
      onSuccess: () => {
        queryClient.invalidateQueries({ queryKey: getListCheckinsQueryKey(eventId) });
        queryClient.invalidateQueries({ queryKey: getGetRaceDaySummaryQueryKey(eventId) });
        queryClient.invalidateQueries({ queryKey: getListRidersQueryKey() });
        toast({ title: isActiveTransponder ? "Transponder assigned" : "RFID tag assigned" });
        onDone();
      },
      onError: (err) => {
        toast({ title: isActiveTransponder ? "Couldn't assign transponder" : "Couldn't assign RFID", description: err.message, variant: "destructive" });
      }
    });
  };

  return (
    <div className="mt-3 flex items-center gap-2 border-t pt-3">
      <Tag size={16} className="text-muted-foreground flex-shrink-0" />
      <Input
        ref={inputRef}
        value={value}
        onChange={e => setValue(e.target.value)}
        onKeyDown={e => { if (e.key === "Enter") submit(); if (e.key === "Escape") onDone(); }}
        placeholder={isActiveTransponder ? "Enter transponder number…" : "Scan or type RFID tag…"}
        className="h-9 text-sm font-mono flex-1"
        disabled={assignMutation.isPending}
        list={ownedOfKind.length ? `owned-${riderId}-${isActiveTransponder ? "trackr" : "rfid"}` : undefined}
      />
      {ownedOfKind.length > 0 && (
        <datalist id={`owned-${riderId}-${isActiveTransponder ? "trackr" : "rfid"}`}>
          {ownedOfKind.map((t) => <option key={t.number} value={t.number}>{t.label ? `On file: ${t.label}` : "On file"}</option>)}
        </datalist>
      )}
      <Button size="sm" className="h-9 font-heading uppercase px-3" onClick={submit} disabled={!value.trim() || assignMutation.isPending}>
        Assign
      </Button>
      <Button size="icon" variant="ghost" className="h-9 w-9 text-muted-foreground" onClick={onDone}>
        <X size={16} />
      </Button>
    </div>
  );
}

type CheckinRow = { checkedIn: boolean; riderId: number; rfidNumber?: string | null };

function CheckinButton({
  checkin,
  pending,
  isPending,
  isPendingSync,
  isBibDuplicate,
  onCheckin,
}: {
  checkin: CheckinRow;
  pending: string | undefined;
  isPending: boolean;
  isPendingSync: boolean;
  isBibDuplicate: (riderId: number, value: string) => boolean;
  onCheckin: (bibToSave?: string) => void;
}) {
  const hasDuplicate = pending !== undefined && isBibDuplicate(checkin.riderId, pending);
  const bibToSave = pending && !hasDuplicate ? pending : undefined;

  if (checkin.checkedIn) {
    return (
      <Button
        className="h-10 md:h-16 w-full text-sm md:text-xl font-heading uppercase tracking-widest mt-2 bg-muted text-muted-foreground hover:bg-muted/80"
        disabled
      >
        <span className="flex items-center gap-2">
          <CheckCircle size={24} /> Checked In
        </span>
      </Button>
    );
  }

  if (isPendingSync) {
    return (
      <Button
        className="h-10 md:h-16 w-full text-sm md:text-xl font-heading uppercase tracking-widest mt-2 bg-amber-500/80 text-white cursor-default hover:bg-amber-500/80"
        disabled
      >
        <span className="flex items-center gap-2">
          <Clock size={18} /> Pending Sync
        </span>
      </Button>
    );
  }

  return (
    <Button
      className={`h-12 md:h-16 w-full text-base md:text-xl font-heading uppercase tracking-widest mt-2 ${
        hasDuplicate
          ? "bg-red-500/80 text-white cursor-not-allowed"
          : "bg-primary hover:bg-primary/90"
      }`}
      onClick={() => !hasDuplicate && onCheckin(bibToSave)}
      disabled={isPending || hasDuplicate}
    >
      Check In
    </Button>
  );
}

const isDesktop = typeof (window as any).electronAPI !== "undefined";

export default function Checkin() {
  const params = useParams();
  const eventId = parseInt(params.eventId || "0");
  const queryClient = useQueryClient();
  const { toast } = useToast();
  // Renting or selling a tag and collecting its fee take money: staff need Payments.
  const canTakePayments = useAuth().hasPermission("payments");

  const [search, setSearch] = useState("");
  const [statusFilter, setStatusFilter] = useState("all");
  // The inline tag input that is open: which rider, and which kind of tag.
  const [tagInput, setTagInput] = useState<{ riderId: number; kind: TagKind } | null>(null);
  const [bibEditId, setBibEditId] = useState<number | null>(null);
  const [bibEdits, setBibEdits] = useState<Map<number, string>>(new Map());
  const [syncingFromCloud, setSyncingFromCloud] = useState(false);

  // Transponder rental modal state
  type RentalStep = "method" | "cash" | "card" | "done";
  /** collect: the rider chose it at registration and still owes for it. */
  interface RentalTarget { registrationId: number; riderName: string; collect?: boolean }
  interface RentalCard extends CardStarted { regId: number; rentalFee: number; }
  const [rentalTarget, setRentalTarget] = useState<RentalTarget | null>(null);
  const [rentalStep, setRentalStep] = useState<RentalStep>("method");
  const [rentalCard, setRentalCard] = useState<RentalCard | null>(null);
  const [rentalSubmitting, setRentalSubmitting] = useState(false);
  const [rentalError, setRentalError] = useState<string | null>(null);
  const [rentalPolling, setRentalPolling] = useState(false);
  const [rentalAssignInputId, setRentalAssignInputId] = useState<number | null>(null);

  // RFID sticker modal state
  type StickerStep = "method" | "cash" | "card";
  interface StickerTarget { registrationId: number; riderName: string; }
  interface StickerCard extends CardStarted { regId: number; stickerFee: number; }
  const [stickerTarget, setStickerTarget] = useState<StickerTarget | null>(null);
  // Group race: the team whose riders' numbers are being entered.
  const [teamTarget, setTeamTarget] = useState<{ registrationId: number; teamName: string | null } | null>(null);
  const [stickerStep, setStickerStep] = useState<StickerStep>("method");
  const [stickerCard, setStickerCard] = useState<StickerCard | null>(null);
  const [stickerSubmitting, setStickerSubmitting] = useState(false);
  const [stickerError, setStickerError] = useState<string | null>(null);

  // RM TrackR sale (POS) modal state
  type TrackrStep = "method" | "cash" | "card";
  interface TrackrTarget { registrationId: number; riderName: string; collect?: boolean }
  interface TrackrCard extends CardStarted { regId: number; price: number; }
  const [trackrTarget, setTrackrTarget] = useState<TrackrTarget | null>(null);
  const [trackrStep, setTrackrStep] = useState<TrackrStep>("method");
  const [trackrCard, setTrackrCard] = useState<TrackrCard | null>(null);
  const [trackrSubmitting, setTrackrSubmitting] = useState(false);
  const [trackrError, setTrackrError] = useState<string | null>(null);

  // Liability waiver modal state
  interface WaiverTarget { riderId: number; registrationId?: number; riderName: string; email: string; rfidNumber?: string | null; bibToSave?: string; }
  const [waiverTarget, setWaiverTarget] = useState<WaiverTarget | null>(null);
  const [waiverPdfUrl, setWaiverPdfUrl] = useState<string>("");
  const [waiverFetching, setWaiverFetching] = useState(false);
  const [waiverConsent, setWaiverConsent] = useState(false);
  const [waiverName, setWaiverName] = useState("");
  const [waiverEmail, setWaiverEmail] = useState("");
  const [waiverSigning, setWaiverSigning] = useState(false);
  const [waiverError, setWaiverError] = useState<string | null>(null);

  // Close any open RFID/rental panels when the search changes
  const handleSearchChange = (value: string) => {
    setSearch(value);
    setTagInput(null);
    setRentalAssignInputId(null);
  };

  // Fresh each time check-in opens (and on return to the tab, and every minute while open):
  // the tags shown and sold follow the club's readers, so a reader added or removed shows up.
  const { data: event, isLoading: eventLoading } = useGetEvent(eventId, {
    query: { enabled: !!eventId, refetchOnMount: "always", refetchOnWindowFocus: true, refetchInterval: 60_000 } as any,
  });
  // Which kinds of tag the event's readers use (RM TrackR, RFID or both).
  const tags = eventTimingTags(event);
  // What check-in shows and sells: every kind any of the club's readers use.
  const offered = offeredTags(tags);
  const { data: rawCheckins, isLoading: checkinsLoading, isError: checkinsError } = useListCheckins(eventId, {
    query: { enabled: !!eventId, refetchInterval: 10000 } as any
  });
  const { data: checkins, isLoading: checkinsOfflineLoading, isFromCache: checkinsFromCache, cachedAt: checkinsCachedAt } =
    useOfflineAwareQuery(`checkins/${eventId}`, rawCheckins, checkinsLoading, checkinsError);
  const { data: summary } = useGetRaceDaySummary(eventId, {
    query: { enabled: !!eventId, refetchInterval: 10000 } as any
  });

  const transponderRentalEnabled = !!(event as any)?.transponderRentalEnabled;
  const transponderRentalFee: number | null = (event as any)?.transponderRentalFee ?? null;
  const { isOffline } = useOfflineStatus();
  // What check-in sells and for how much: the event's own price, else the club's (Admin → Sell Items).
  const { data: sellPrices } = useQuery<{ rmTrackr: number | null; rfidTag: number | null }>({
    queryKey: ["/api/events", eventId, "sell-prices"],
    enabled: !!eventId && !isOffline,
    queryFn: async () => {
      const res = await fetch(`/api/events/${eventId}/sell-prices`, { credentials: "include" });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return res.json();
    },
  });
  const eventStickerFee: number | null = (event as any)?.rfidStickerFee != null && Number((event as any).rfidStickerFee) > 0 ? Number((event as any).rfidStickerFee) : null;
  const rfidStickerFee: number | null = sellPrices?.rfidTag ?? eventStickerFee;
  const trackrPrice: number | null = sellPrices ? sellPrices.rmTrackr : RM_TRACKR_PRICE;
  const groupRace = !!(event as any)?.groupRace;
  const requireLiabilityWaiver = !!(event as any)?.requireLiabilityWaiver;
  // "Require transponder (or RFID tag #) for check-in" (the server refuses too).
  const requireTimingNumber = !!(event as any)?.requireTransponder;

  const { pendingRiderIds, pendingCount, isSyncing, syncError, queueCheckin } = useSyncQueue(eventId);

  // On desktop: flush sync immediately when the page mounts so we always
  // see fresh cloud data without waiting for the next 5-second cycle.
  useEffect(() => {
    if (!isDesktop) return;
    const api = (window as any).electronAPI;
    api?.sync?.flush?.().catch(() => {});
  }, [eventId]);

  // Desktop sync-now handler: flush + immediately refetch.
  const handleSyncNow = async () => {
    if (!isDesktop) return;
    setSyncingFromCloud(true);
    try {
      await (window as any).electronAPI?.sync?.flush?.();
      await queryClient.invalidateQueries({ queryKey: getListCheckinsQueryKey(eventId) });
      await queryClient.invalidateQueries({ queryKey: getGetRaceDaySummaryQueryKey(eventId) });
    } finally {
      setSyncingFromCloud(false);
    }
  };

  const checkinMutation = useCheckinRider();
  const saveBibMutation = useUpdateRegistration();

  const handleSaveBib = (registrationId: number | null | undefined, bib: string) => {
    if (!registrationId || !bib.trim()) return;
    saveBibMutation.mutate({ registrationId, data: { bibNumber: bib.trim() } }, {
      onSuccess: () => {
        queryClient.invalidateQueries({ queryKey: getListRegistrationsQueryKey(eventId) });
        queryClient.invalidateQueries({ queryKey: getListCheckinsQueryKey(eventId) });
      },
    });
  };

  const handleCheckin = (riderId: number, currentRfid?: string | null, bibOverride?: string) => {
    if (isOffline) {
      if (pendingRiderIds.has(riderId)) return; // guard double-tap before async refresh completes
      void queueCheckin(riderId, currentRfid ?? null, bibOverride || null);
      toast({ title: "Check-in saved offline", description: "Will sync automatically when connection returns." });
      return;
    }
    // Show the rider as checked in right away (Doherty threshold: the desk shouldn't
    // wait on the network); the server's answer confirms it, or the list rolls back.
    const listKey = getListCheckinsQueryKey(eventId);
    void queryClient.cancelQueries({ queryKey: listKey });
    const before = queryClient.getQueryData(listKey);
    queryClient.setQueryData(listKey, (rows: unknown) => Array.isArray(rows)
      ? rows.map((r: any) => r.riderId === riderId
          ? { ...r, checkedIn: true, rfidNumber: currentRfid ?? r.rfidNumber, bibNumber: bibOverride || r.bibNumber || r.registrationBib }
          : r)
      : rows);
    // After the card re-renders as checked in (a class change would cut the pulse short).
    setTimeout(() => pulse(document.querySelector(`[data-checkin-rider="${riderId}"]`)), 60);
    checkinMutation.mutate({ eventId, data: { riderId, rfidNumber: currentRfid || undefined, bibNumber: bibOverride || undefined } }, {
      onSuccess: () => {
        queryClient.invalidateQueries({ queryKey: listKey });
        queryClient.invalidateQueries({ queryKey: getGetRaceDaySummaryQueryKey(eventId) });
        queryClient.invalidateQueries({ queryKey: getListRegistrationsQueryKey(eventId) });
        toast({ title: "Check-in successful" });
      },
      onError: (err) => {
        queryClient.setQueryData(listKey, before);
        queryClient.invalidateQueries({ queryKey: listKey });
        toast({ title: "Check-in failed", description: err.message, variant: "destructive" });
      }
    });
  };

  // Liability waiver handlers
  const closeWaiverModal = useCallback(() => {
    setWaiverTarget(null);
    setWaiverPdfUrl("");
    setWaiverConsent(false);
    setWaiverName("");
    setWaiverEmail("");
    setWaiverError(null);
    setWaiverSigning(false);
  }, []);

  const openWaiverModal = useCallback(async (target: WaiverTarget) => {
    setWaiverTarget(target);
    setWaiverName(target.riderName);
    setWaiverEmail(target.email);
    setWaiverConsent(false);
    setWaiverError(null);
    setWaiverFetching(true);
    try {
      const res = await fetch(`/api/public/events/${eventId}/register-info`);
      const json = await res.json();
      setWaiverPdfUrl(json.liabilityWaiverPdfUrl ?? "");
    } catch { setWaiverPdfUrl(""); }
    finally { setWaiverFetching(false); }
  }, [eventId]);

  const handleSignWaiver = async () => {
    if (!waiverTarget || !waiverConsent || !waiverName.trim()) return;
    const emailToUse = (waiverTarget.email || waiverEmail).trim();
    if (!emailToUse) return;
    setWaiverSigning(true);
    setWaiverError(null);
    try {
      const res = await fetch(`/api/public/events/${eventId}/liability-waiver/sign`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          signerName: waiverName.trim(),
          signerEmail: emailToUse,
          consentToEsign: true,
          registrationId: waiverTarget.registrationId,
        }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || "Couldn't sign waiver");
      queryClient.invalidateQueries({ queryKey: getListCheckinsQueryKey(eventId) });
      const t = waiverTarget;
      closeWaiverModal();
      handleCheckin(t.riderId, t.rfidNumber, t.bibToSave);
      toast({ title: "Waiver signed — rider checked in" });
    } catch (e: any) {
      setWaiverError(e.message);
      setWaiverSigning(false);
    }
  };

  // RFID sticker modal close handler
  const closeStickerModal = useCallback(() => {
    setStickerTarget(null);
    setStickerStep("method");
    setStickerCard(null);
    setStickerSubmitting(false);
    setStickerError(null);
  }, []);

  // RFID sticker cash handler
  const handleStickerCash = async (cashTendered: number) => {
    if (!stickerTarget) return;
    setStickerSubmitting(true);
    setStickerError(null);
    try {
      const res = await fetch(`/api/events/${eventId}/registrations/${stickerTarget.registrationId}/add-rfid-sticker`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ paymentMethod: "cash", cashTendered }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || "Couldn't add sticker");
      queryClient.invalidateQueries({ queryKey: getListCheckinsQueryKey(eventId) });
      toast({ title: "RFID tag sold", description: `${formatMoney(Number(json.stickerFee))} collected in cash${json.cashChange ? `, ${formatMoney(Number(json.cashChange))} change given` : ""}. Assign the tag to finish.` });
      closeStickerModal();
    } catch (e: any) {
      setStickerError(e.message);
    } finally {
      setStickerSubmitting(false);
    }
  };

  // RFID sticker card handler — create Stripe session
  // Card: open the payment panel; it starts the payment (in-page form, card reader or rider's phone).
  const handleStickerCard = () => { setStickerError(null); setStickerCard(null); setStickerStep("card"); };
  const startStickerCard = async (opts: CardStartOptions) => {
    if (!stickerTarget) return;
    const json = await startAddonCard("add-rfid-sticker", stickerTarget.registrationId, opts);
    setStickerCard({ ...json, regId: stickerTarget.registrationId, stickerFee: Number(json.stickerFee ?? json.amount ?? rfidStickerFee ?? 0) });
  };

  /** Start a check-in add-on card payment: in-page form (embedded), card reader, or Stripe page for the rider's phone. */
  const startAddonCard = async (action: string, registrationId: number, opts: CardStartOptions) => {
    const res = await fetch(`/api/events/${eventId}/registrations/${registrationId}/${action}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(opts.readerId ? { paymentMethod: "reader", readerId: opts.readerId } : { paymentMethod: "card", embedded: !!opts.embedded }),
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(responseErrorMessage(res.status, json));
    return json as CardStarted & Record<string, any>;
  };
  const startTrackrCard = async (opts: CardStartOptions) => {
    if (!trackrTarget) return;
    const json = await startAddonCard("add-rm-trackr", trackrTarget.registrationId, opts);
    setTrackrCard({ ...json, regId: trackrTarget.registrationId, price: Number(json.price ?? json.amount ?? trackrPrice ?? 0) });
  };

  // RM TrackR sale handlers
  const closeTrackrModal = useCallback(() => {
    setTrackrTarget(null);
    setTrackrStep("method");
    setTrackrCard(null);
    setTrackrSubmitting(false);
    setTrackrError(null);
  }, []);

  const sellTrackr = async (paymentMethod: "cash" | "card", cashTendered?: number) => {
    if (!trackrTarget) return;
    setTrackrSubmitting(true);
    setTrackrError(null);
    try {
      const res = await fetch(`/api/events/${eventId}/registrations/${trackrTarget.registrationId}/add-rm-trackr`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ paymentMethod, ...(cashTendered != null ? { cashTendered } : {}) }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(json.error || `Couldn't sell ${RM_TRACKR_NAME} (error ${res.status})`);
      if (paymentMethod === "cash") {
        queryClient.invalidateQueries({ queryKey: getListCheckinsQueryKey(eventId) });
        toast({ title: `${RM_TRACKR_NAME} sold`, description: `${formatMoney(Number(json.price))} collected in cash${json.cashChange ? `, ${formatMoney(Number(json.cashChange))} change given` : ""}. Assign the transponder to finish.` });
        closeTrackrModal();
      }
    } catch (e: any) {
      setTrackrError(e.message);
    } finally {
      setTrackrSubmitting(false);
    }
  };

  // Poll the RM TrackR Stripe session until paid
  useEffect(() => {
    if (trackrStep !== "card" || !trackrCard) return;
    let stopped = false;
    const poll = async () => {
      while (!stopped) {
        await new Promise(r => setTimeout(r, 3000));
        if (stopped) break;
        try {
          const res = await fetch(`/api/public/registrations/${trackrCard.regId}/verify-rm-trackr`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ sessionId: trackrCard.sessionId }),
          });
          if (res.ok) {
            stopped = true;
            queryClient.invalidateQueries({ queryKey: getListCheckinsQueryKey(eventId) });
            toast({ title: `${RM_TRACKR_NAME} paid`, description: `${formatMoney(Number(trackrCard.price))} collected by card. Assign the transponder to finish.` });
            closeTrackrModal();
          }
        } catch { /* keep polling */ }
      }
    };
    poll();
    return () => { stopped = true; };
  }, [trackrStep, trackrCard]);

  // Rental modal close handler
  const closeRentalModal = useCallback(() => {
    setRentalTarget(null);
    setRentalStep("method");
    setRentalCard(null);
    setRentalSubmitting(false);
    setRentalError(null);
    setRentalPolling(false);
  }, []);

  // Cash rental handler
  const handleRentalCash = async (cashTendered: number) => {
    if (!rentalTarget) return;
    setRentalSubmitting(true);
    setRentalError(null);
    try {
      const res = await fetch(`/api/events/${eventId}/registrations/${rentalTarget.registrationId}/add-transponder-rental`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ paymentMethod: "cash", cashTendered }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || "Couldn't add rental");
      queryClient.invalidateQueries({ queryKey: getListCheckinsQueryKey(eventId) });
      toast({ title: "Transponder rental added", description: `${formatMoney(Number(json.rentalFee))} collected${json.cashChange ? `, ${formatMoney(Number(json.cashChange))} change given` : ""}` });
      closeRentalModal();
    } catch (e: any) {
      setRentalError(e.message);
    } finally {
      setRentalSubmitting(false);
    }
  };

  // Card rental handler — create Stripe session
  const handleRentalCard = () => { setRentalError(null); setRentalCard(null); setRentalStep("card"); };
  const startRentalCard = async (opts: CardStartOptions) => {
    if (!rentalTarget) return;
    const json = await startAddonCard("add-transponder-rental", rentalTarget.registrationId, opts);
    setRentalCard({ ...json, regId: rentalTarget.registrationId, rentalFee: Number(json.rentalFee ?? json.amount ?? transponderRentalFee ?? 0) });
  };

  // Poll Stripe session until paid (RFID sticker)
  useEffect(() => {
    if (stickerStep !== "card" || !stickerCard) return;
    let stopped = false;
    const poll = async () => {
      while (!stopped) {
        await new Promise(r => setTimeout(r, 3000));
        if (stopped) break;
        try {
          const res = await fetch(`/api/public/registrations/${stickerCard.regId}/verify-rfid-sticker`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ sessionId: stickerCard.sessionId }),
          });
          if (res.ok) {
            stopped = true;
            queryClient.invalidateQueries({ queryKey: getListCheckinsQueryKey(eventId) });
            toast({ title: "RFID sticker paid", description: `${formatMoney(Number(stickerCard.stickerFee))} collected via card` });
            closeStickerModal();
          }
        } catch { /* keep polling */ }
      }
    };
    poll();
    return () => { stopped = true; };
  }, [stickerStep, stickerCard]);

  // Poll Stripe session until paid
  useEffect(() => {
    if (rentalStep !== "card" || !rentalCard) return;
    let stopped = false;
    setRentalPolling(true);
    const poll = async () => {
      while (!stopped) {
        await new Promise(r => setTimeout(r, 3000));
        if (stopped) break;
        try {
          const res = await fetch(`/api/public/registrations/${rentalCard.regId}/verify-transponder-rental`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ sessionId: rentalCard.sessionId }),
          });
          if (res.ok) {
            stopped = true;
            queryClient.invalidateQueries({ queryKey: getListCheckinsQueryKey(eventId) });
            toast({ title: "Transponder rental paid", description: `${formatMoney(Number(rentalCard.rentalFee))} collected via card` });
            closeRentalModal();
          }
        } catch { /* keep polling */ }
      }
    };
    poll();
    return () => { stopped = true; setRentalPolling(false); };
  }, [rentalStep, rentalCard]);

  // Mirror the same suggestion logic as Registrations page
  const bibSuggestions = (() => {
    const all = checkins ?? [];
    const confirmedBibs = new Set<number>(
      all.map(c => c.bibNumber ? parseInt(c.bibNumber, 10) : NaN).filter(n => !isNaN(n))
    );
    const suggestions = new Map<number, string>();
    const used = new Set(confirmedBibs);
    for (const c of all) {
      if (!c.bibNumber) {
        let candidate = 1;
        while (used.has(candidate)) candidate++;
        suggestions.set(c.riderId, String(candidate));
        used.add(candidate);
      }
    }
    return suggestions;
  })();

  const allCheckins = checkins ?? [];
  // Group race: a team is missing tags until every rider has a number.
  const missingTags = (c: (typeof allCheckins)[number]) => groupRace
    ? !((Number((c as any).teamRiders) || 0) > 0 && (Number((c as any).teamRidersWithNumbers) || 0) >= Number((c as any).teamRiders))
    : !hasNeededTags(tags, heldKinds(c, riderTags(c, tags)));

  const filterCounts = {
    all: allCheckins.length,
    not_checked_in: allCheckins.filter(c => !c.checkedIn).length,
    checked_in: allCheckins.filter(c => c.checkedIn === true).length,
    no_rfid: allCheckins.filter(c => missingTags(c)).length,
  };

  const q = search.trim().toLowerCase();

  const statusFiltered = allCheckins.filter(c => {
    if (statusFilter === "checked_in") return c.checkedIn === true;
    if (statusFilter === "not_checked_in") return c.checkedIn !== true;
    if (statusFilter === "no_rfid") return missingTags(c);
    return true;
  });

  const searchFiltered = q
    ? statusFiltered.filter(c => {
        const name = c.riderName.toLowerCase();
        const bib = (c.bibNumber ?? "").toLowerCase();
        const email = (c.email ?? "").toLowerCase();
        const phone = (c.phone ?? "").replace(/\D/g, "");
        const transponder = (c.myLapsTransponderNumber ?? "").toLowerCase();
        const rfid = `${c.rfidNumber ?? ""} ${(c as any).rfidTag ?? ""}`.toLowerCase();
        const qDigits = q.replace(/\D/g, "");
        return (
          name.includes(q) ||
          bib.includes(q) ||
          email.includes(q) ||
          (qDigits.length >= 3 && phone.includes(qDigits)) ||
          transponder.includes(q) ||
          rfid.includes(q)
        );
      })
    : statusFiltered;

  const filteredCheckins = q
    ? [...searchFiltered].sort((a, b) => {
        const rank = (c: typeof a) => {
          const name = c.riderName.toLowerCase();
          const bib = (c.bibNumber ?? "").toLowerCase();
          const email = (c.email ?? "").toLowerCase();
          const transponder = (c.myLapsTransponderNumber ?? "").toLowerCase();
          const rfid = (c.rfidNumber ?? "").toLowerCase();
          if (name === q) return 0;
          if (bib === q) return 1;
          if (name.startsWith(q)) return 2;
          if (name.split(/\s+/).some(w => w.startsWith(q))) return 3;
          if (name.includes(q)) return 4;
          if (bib.includes(q) || rfid.includes(q) || transponder.includes(q)) return 5;
          if (email.includes(q)) return 6;
          return 7;
        };
        return rank(a) - rank(b);
      })
    : searchFiltered;

  // Only bibs confirmed in the REGISTRATION table count as truly taken
  const isBibDuplicate = (riderId: number, value: string) => {
    const v = value.trim();
    if (!v) return false;
    return allCheckins.some(c => c.riderId !== riderId && c.registrationBib != null && String(c.registrationBib) === v);
  };

  if (eventLoading || checkinsOfflineLoading) return <PageSkeleton tiles={0} rows={8} />;

  return (
    <>
    <div className="bg-gray-50 min-h-full">
      <div className="bg-sidebar text-sidebar-foreground px-4 py-4 md:p-6 flex flex-col gap-3">
        <div className="flex flex-col md:flex-row justify-between items-start md:items-center gap-3">
          <div className="flex flex-col gap-1.5">
            <h1 className="text-xl md:text-3xl font-heading font-bold uppercase tracking-tight text-white leading-tight">{event?.name} — Check-In</h1>
            {checkinsFromCache && checkinsCachedAt && (
              <CacheStatusBadge cachedAt={checkinsCachedAt} />
            )}
          </div>
          <div className="flex gap-3 w-full md:w-auto items-center">
            <div className="bg-sidebar-accent/50 rounded-lg px-3 py-2 border border-sidebar-border text-center flex-1 md:flex-none md:min-w-32">
              <div className="text-sidebar-foreground/60 text-[10px] font-bold uppercase tracking-widest mb-0.5">Checked In</div>
              <div className="text-xl md:text-2xl font-heading font-bold text-secondary">{summary?.checkedIn || 0} / {summary?.totalRegistered || 0}</div>
            </div>
            <div className="bg-sidebar-accent/50 rounded-lg px-3 py-2 border border-sidebar-border text-center flex-1 md:flex-none md:min-w-32">
              <div className="text-sidebar-foreground/60 text-[10px] font-bold uppercase tracking-widest mb-0.5">Tagged</div>
              <div className="text-xl md:text-2xl font-heading font-bold text-white">{summary?.rfidLinked || 0}</div>
            </div>
            {(pendingCount > 0 || isSyncing) && (
              <div className="bg-amber-500/10 rounded-lg px-3 py-2 border border-amber-500/30 text-center flex-1 md:flex-none md:min-w-32">
                <div className="text-amber-400 text-[10px] font-bold uppercase tracking-widest mb-0.5">Pending Sync</div>
                <div className="text-xl md:text-2xl font-heading font-bold text-amber-400 flex items-center justify-center gap-1.5">
                  {isSyncing ? <RefreshCw size={18} className="animate-spin" /> : <Clock size={18} />}
                  {pendingCount}
                </div>
              </div>
            )}
            {isDesktop && (
              <button aria-label="Pull latest data from cloud"
                onClick={handleSyncNow}
                disabled={syncingFromCloud}
                title="Pull latest data from cloud"
                className="p-2 rounded-lg bg-sidebar-accent/50 border border-sidebar-border text-sidebar-foreground/70 hover:text-white hover:bg-sidebar-accent transition-colors disabled:opacity-50 flex-shrink-0"
              >
                <RefreshCw size={18} className={syncingFromCloud ? "animate-spin" : ""} />
              </button>
            )}
          </div>
        </div>
        {syncError && (
          <div className="text-xs text-red-400 flex items-center gap-1.5">
            <AlertCircle size={12} /> {syncError}
          </div>
        )}
      </div>

      <div className="p-3 md:p-6 flex flex-col gap-4">
        <div className="bg-white p-3 rounded-lg shadow-sm border flex flex-col md:flex-row gap-3 sticky top-0 z-10">
          <div className="relative flex-1">
            <Search className="absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground" size={18} />
            <Input
              value={search}
              onChange={e => handleSearchChange(e.target.value)}
              placeholder="Search by rider name or number #..."
              className="pl-9 pr-9 h-10 text-base font-medium bg-muted/30"
            />
            {search && (
              <button
                onClick={() => handleSearchChange("")}
                className="absolute right-3 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground transition-colors"
              >
                <X size={18} />
              </button>
            )}
          </div>
          <div className="flex gap-1.5 overflow-x-auto pb-0.5 md:pb-0">
            {[
              { key: "all", label: "All" },
              { key: "not_checked_in", label: "Pending" },
              { key: "checked_in", label: "Done" },
              { key: "no_rfid", label: "Missing Tag" },
            ].map(({ key, label }) => (
              <Button
                key={key}
                variant={statusFilter === key ? "default" : "outline"}
                size="sm"
                className="h-10 px-3 text-xs md:text-sm font-heading uppercase flex flex-col gap-0 leading-none shrink-0"
                onClick={() => setStatusFilter(key)}
              >
                <span>{label}</span>
                <span className={`text-[10px] font-mono font-bold ${statusFilter === key ? "opacity-70" : "opacity-50"}`}>
                  {filterCounts[key as keyof typeof filterCounts]}
                </span>
              </Button>
            ))}
          </div>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-3">
            {filteredCheckins.map(checkin => {
              const held = riderTags(checkin, tags);
              const transponderInvalid = isInvalidAssignedActiveTransponderIdentifier(held.transponder);
              const rfidInvalid = isInvalidRfid(held.rfid);
              const isTagInvalid = transponderInvalid || rfidInvalid;
              // Required number still missing (group race: every team member needs one).
              const teamComplete = (Number((checkin as any).teamRiders) || 0) > 0
                && (Number((checkin as any).teamRidersWithNumbers) || 0) >= Number((checkin as any).teamRiders);
              const missingTag = checkin.checkedIn ? null
                : groupRace ? (requireTimingNumber && !teamComplete ? "either" as const : null)
                : missingCheckinTag(requireTimingNumber, tags, heldKinds(checkin, held));
              const toggleTagInput = (kind: TagKind) =>
                setTagInput(tagInput?.riderId === checkin.riderId && tagInput.kind === kind ? null : { riderId: checkin.riderId, kind });
              // Rented or bought a transponder at registration: staff hand one out here.
              // A rental's unit number is stored on the registration when it's assigned.
              const rentalNumber = (checkin as any).transponderRental
                ? ((checkin as any).myLapsTransponderNumber as string | null)?.trim() || null
                : null;
              const needsRental = !!(checkin as any).transponderRental && !rentalNumber;
              const needsTrackr = !!(checkin as any).rmTrackrPurchased && !(checkin as any).rmTrackrFulfilledAt;
              // Chosen at registration but not paid yet (pay-at-gate events, or an unfinished online
              // payment): staff collect it here before handing a transponder over.
              const addonsPaid: string[] = (checkin as any).addonsPaid ?? [];
              const entryPaid = (checkin as any).paymentStatus === "paid";
              const rentalUnpaid = !!(checkin as any).transponderRental && transponderRentalFee != null
                && !entryPaid && !addonsPaid.includes("transponder_rental") && !(checkin as any).transponderReturned;
              const trackrUnpaid = !!(checkin as any).rmTrackrPurchased && !entryPaid && !addonsPaid.includes("rm_trackr");
              return (
              <Card key={checkin.riderId} data-checkin-rider={checkin.riderId} className={`overflow-hidden transition-all ${checkin.checkedIn ? 'border-secondary bg-secondary/5' : pendingRiderIds.has(checkin.riderId) ? 'border-amber-500 bg-amber-500/5' : 'hover:border-primary/50'}`}>
                <CardContent className="p-0 flex h-full">
                  {(() => {
                    // Bib is "locked" (solid, non-editable) ONLY once the rider is checked in.
                    // A registrationBib set from the Registrations tab is a pre-filled suggestion
                    // — still editable here until Check In is pressed.
                    const confirmed = checkin.checkedIn;
                    const pending = bibEdits.get(checkin.riderId);
                    // Pre-fill edit value from registration bib first, then auto-suggestion
                    const suggested = checkin.registrationBib ?? bibSuggestions.get(checkin.riderId) ?? undefined;
                    const isEditing = bibEditId === checkin.riderId;
                    const editVal = pending ?? "";
                    const duplicate = pending !== undefined ? isBibDuplicate(checkin.riderId, pending) : false;

                    // What number to display when not editing
                    const displayNum = checkin.checkedIn
                      ? (checkin.bibNumber ?? "?")
                      : (pending !== undefined ? pending : null) ?? checkin.registrationBib ?? suggested ?? "?";

                    // Text color when not editing
                    const numColor = checkin.checkedIn
                      ? "text-white"
                      : pending !== undefined
                        ? (duplicate ? "text-red-500" : "text-foreground")
                        : checkin.registrationBib
                          ? "text-foreground"     // registration bib confirmed — solid but editable
                          : "text-foreground/35"; // no bib yet — faded

                    const canEdit = !confirmed; // editable any time before check-in

                    return (
                      <div role={canEdit ? "button" : undefined} tabIndex={canEdit ? 0 : undefined} onKeyDown={canEdit ? activateOnKey : undefined}
                        className={`w-16 flex-shrink-0 flex flex-col items-center justify-center gap-0.5 ${checkin.checkedIn ? 'bg-secondary' : 'bg-muted'} ${canEdit ? 'cursor-pointer hover:brightness-95 transition-all' : ''}`}
                        onClick={() => {
                          if (!canEdit || isEditing) return;
                          setBibEditId(checkin.riderId);
                          setBibEdits(prev => {
                            const next = new Map(prev);
                            // Pre-fill with registration bib first, then auto-suggestion
                            if (!next.has(checkin.riderId)) next.set(checkin.riderId, checkin.registrationBib ?? suggested ?? "");
                            return next;
                          });
                        }}
                        title={canEdit ? "Click to set bib number" : undefined}
                      >
                        {isEditing ? (
                          <input
                            autoFocus
                            value={editVal}
                            onChange={e => {
                              const v = e.target.value.replace(/\D/g, "").slice(0, 4);
                              setBibEdits(prev => { const n = new Map(prev); n.set(checkin.riderId, v); return n; });
                            }}
                            onKeyDown={e => {
                              if (e.key === "Enter") {
                                setBibEditId(null);
                                const v = editVal.trim();
                                if (v && !duplicate) handleSaveBib(checkin.registrationId, v);
                              }
                              if (e.key === "Escape") {
                                setBibEditId(null);
                                setBibEdits(prev => { const n = new Map(prev); n.delete(checkin.riderId); return n; });
                              }
                            }}
                            onBlur={() => {
                              setBibEditId(null);
                              const v = editVal.trim();
                              if (v && !duplicate) handleSaveBib(checkin.registrationId, v);
                            }}
                            className={`w-12 bg-transparent text-center font-heading font-black text-xl leading-none outline-none border-b-2 ${duplicate ? 'text-red-500 border-red-400' : 'text-foreground border-primary'}`}
                            style={{ appearance: "none" }}
                            inputMode="numeric"
                            placeholder="—"
                          />
                        ) : (
                          <>
                            <span className={`font-heading font-black text-2xl leading-none ${numColor}`}>
                              {displayNum}
                            </span>
                            {(checkin.checkedIn || !!checkin.registrationBib) && (
                              <span className={`text-[9px] font-bold uppercase tracking-widest ${checkin.checkedIn ? 'text-white/70' : 'text-foreground/40'}`}>
                                BIB
                              </span>
                            )}
                          </>
                        )}
                      </div>
                    );
                  })()}

                  <div className="p-3 flex-1 flex flex-col justify-between">
                    <div>
                      <div className="flex justify-between items-start mb-1.5">
                        <div>
                          <h3 className="font-heading font-bold text-base md:text-2xl uppercase leading-tight">{checkin.riderName}</h3>
                          {(checkin as any).teamName && <p className="text-xs md:text-sm font-semibold text-muted-foreground">Team {(checkin as any).teamName} · captain</p>}
                        </div>
                      </div>
                      <div className="flex items-center gap-2 text-xs md:text-sm font-medium mb-3 flex-wrap">
                        <span className="bg-primary/10 text-primary px-2 py-0.5 rounded uppercase tracking-wider">{checkin.raceClass}</span>
                        {/* Rider said at Quick Check-In that their RM TrackR / RFID numbers are wrong. */}
                        {!checkin.checkedIn && checkin.numbersFlaggedAt && (
                          <span
                            className="flex items-center gap-1 text-amber-800 bg-amber-50 border border-amber-300 px-2 py-0.5 rounded text-xs font-semibold"
                            title={`Reported at Quick Check-In ${new Date(checkin.numbersFlaggedAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}. Check their RM TrackR and RFID sticker numbers, then check them in here.`}
                            data-testid={`numbers-flagged-${checkin.riderId}`}
                          >
                            <AlertCircle size={12} /> Rider says numbers are wrong
                          </span>
                        )}
                        {/* Liability waiver badge */}
                        {requireLiabilityWaiver && (
                          (checkin as any).waiverSigned ? (
                            <span
                              className="flex items-center gap-1 text-emerald-700 bg-emerald-50 border border-emerald-200 px-2 py-0.5 rounded text-xs font-semibold"
                              title="Liability waiver signed"
                            >
                              <ShieldCheck size={12} /> Waiver Signed
                            </span>
                          ) : (
                            <span
                              className="flex items-center gap-1 text-red-600 bg-red-50 border border-red-200 px-2 py-0.5 rounded text-xs font-semibold"
                              title="Liability waiver not signed"
                            >
                              <ShieldAlert size={12} /> No Waiver
                            </span>
                          )
                        )}
                        {/* Transponder rental status */}
                        {(checkin as any).transponderRental ? (
                          <button
                            onClick={() => setRentalAssignInputId(rentalAssignInputId === checkin.registrationId ? null : checkin.registrationId!)}
                            className={`flex items-center gap-1 px-2 py-0.5 rounded text-xs font-semibold transition-colors border ${
                              rentalNumber
                                ? "text-emerald-700 bg-emerald-50 border-emerald-200 hover:bg-emerald-100"
                                : "text-amber-800 bg-amber-100 border-amber-300 hover:bg-amber-200"
                            }`}
                            title={rentalNumber ? "Rental unit given to this rider. Click to change it." : "Rider rented a transponder. Click to record the unit you hand them."}
                          >
                            <Tag size={12} />
                            {rentalNumber
                              ? <>Rental <span className="font-mono">#{rentalNumber.toUpperCase()}</span>{(checkin as any).transponderReturned ? " · returned" : ""}</>
                              : "Rented — Assign Unit"}
                            {/* Paid at check-in, or (pay-at-gate events) with the entry; otherwise still due at the gate. */}
                            {transponderRentalFee != null && (() => {
                              const paidHere = ((checkin as any).addonsPaid ?? []).includes("transponder_rental");
                              const gate = !(event as any)?.paymentEnabled;
                              if (paidHere || (gate && (checkin as any).paymentStatus === "paid")) {
                                return <span className="ml-1 text-emerald-700 font-bold">· {formatMoney(Number(transponderRentalFee))} paid</span>;
                              }
                              return gate ? <span className="ml-1 text-amber-800 font-bold">· {formatMoney(Number(transponderRentalFee))} due</span> : null;
                            })()}
                          </button>
                        ) : null /* Not rented: "+ Add Transponder Rental" is offered with the sell options below. */}
                        {/* RM TrackR: purchased and awaiting a transponder, or sell one here */}
                        {(checkin as any).rmTrackrPurchased ? (
                          (checkin as any).rmTrackrFulfilledAt ? (
                            <span className="flex items-center gap-1 text-emerald-700 bg-emerald-50 border border-emerald-200 px-2 py-0.5 rounded text-xs font-semibold">
                              <CheckCircle2 size={12} /> {RM_TRACKR_NAME} handed out
                              {(checkin as any).rmTrackrTransponder && <span className="font-mono">#{String((checkin as any).rmTrackrTransponder).toUpperCase()}</span>}
                            </span>
                          ) : (
                            <button
                              onClick={() => setTagInput({ riderId: checkin.riderId, kind: "transponder" })}
                              className="flex items-center gap-1 text-amber-800 bg-amber-100 border border-amber-300 px-2 py-0.5 rounded text-xs font-semibold hover:bg-amber-200 transition-colors"
                              title={`Rider bought an ${RM_TRACKR_NAME}. Hand it over and assign its number to mark it fulfilled.`}
                            >
                              <Tag size={12} /> {RM_TRACKR_NAME} Purchased — Assign
                              {/* Paid at check-in, or (pay-at-gate events) with the entry; otherwise still due at the gate. */}
                              {(() => {
                                const price = (trackrPrice ?? RM_TRACKR_PRICE).toFixed(2);
                                const paidHere = ((checkin as any).addonsPaid ?? []).includes("rm_trackr");
                                const gate = !(event as any)?.paymentEnabled;
                                if (paidHere || (gate && (checkin as any).paymentStatus === "paid")) return <span className="ml-1 font-bold text-emerald-700">· ${price} paid</span>;
                                return gate ? <span className="ml-1 font-bold">· ${price} due</span> : null;
                              })()}
                            </button>
                          )
                        ) : null}
                        {(checkin as any).rfidStickerPurchased && (
                          <span className="flex items-center gap-1 text-emerald-700 bg-emerald-50 border border-emerald-200 px-2 py-0.5 rounded text-xs font-semibold">
                            <CheckCircle2 size={12} /> RFID Tag Purchased
                          </span>
                        )}
                        {/* Group race: every team member's numbers (and team tag sales) on one page */}
                        {groupRace && checkin.registrationId != null && !isOffline && (() => {
                          const riders = Number((checkin as any).teamRiders) || 0;
                          const done = Number((checkin as any).teamRidersWithNumbers) || 0;
                          const complete = riders > 0 && done >= riders;
                          return (
                            <button
                              onClick={() => setTeamTarget({ registrationId: checkin.registrationId!, teamName: (checkin as any).teamName ?? null })}
                              className={`flex items-center gap-1 text-xs font-semibold px-2 py-0.5 rounded border transition-colors ${complete
                                ? "text-emerald-700 bg-emerald-50 border-emerald-200 hover:bg-emerald-100"
                                : "text-primary bg-primary/5 border-primary/30 hover:bg-primary/10"}`}
                            >
                              <Tag size={12} /> Team transponder numbers
                              {riders > 0 && <span className="ml-1 font-bold">· {done}/{riders}</span>}
                            </button>
                          );
                        })()}
                        {/* One button rents or sells whichever tag this rider can still get (Hick's law:
                            one chip instead of two). Renting alone keeps its own red button. */}
                        {(() => {
                          if (groupRace || !canTakePayments) return null;
                          const canRent = transponderRentalEnabled && transponderRentalFee != null
                            && !(checkin as any).transponderRental && !(checkin as any).rmTrackrPurchased;
                          const rent = () => setRentalTarget({ registrationId: checkin.registrationId!, riderName: checkin.riderName });
                          const regId = checkin.registrationId;
                          const sellable = !isOffline && regId != null;
                          const canSellTrackr = sellable && offered.transponder && trackrPrice != null && !held.transponder
                            && !(checkin as any).transponderRental && !(checkin as any).rmTrackrPurchased;
                          const canSellRfid = sellable && offered.rfid && rfidStickerFee != null && !held.rfid && !(checkin as any).rfidStickerPurchased;
                          if (canRent && !canSellTrackr && !canSellRfid) {
                            return (
                              <button
                                onClick={rent}
                                className="flex items-center gap-1 text-xs font-semibold text-red-600 bg-red-50 border border-red-200 px-2 py-0.5 rounded hover:bg-red-100 transition-colors"
                              >
                                + Add Transponder Rental
                              </button>
                            );
                          }
                          if (!canSellTrackr && !canSellRfid) return null;
                          const label = canRent ? "Rent or sell a tag" : canSellTrackr && canSellRfid ? "Sell RM TrackR or RFID" : canSellTrackr ? "Sell RM TrackR" : "Sell RFID Tag";
                          // Non-modal, and the dialog opens after the menu closes, so closing the menu doesn't dismiss it.
                          return (
                            <DropdownMenu modal={false}>
                              <DropdownMenuTrigger asChild>
                                <button className="flex items-center gap-1 text-xs font-semibold text-primary bg-primary/5 border border-primary/30 px-2 py-0.5 rounded hover:bg-primary/10 transition-colors">
                                  + {label}
                                </button>
                              </DropdownMenuTrigger>
                              <DropdownMenuContent align="start" onCloseAutoFocus={e => e.preventDefault()}>
                                {canRent && (
                                  <DropdownMenuItem onSelect={() => setTimeout(rent, 0)}>
                                    Transponder rental<span className="ml-auto pl-4 text-muted-foreground">{formatMoney(Number(transponderRentalFee))}</span>
                                  </DropdownMenuItem>
                                )}
                                {canSellTrackr && (
                                  <DropdownMenuItem onSelect={() => setTimeout(() => setTrackrTarget({ registrationId: regId, riderName: checkin.riderName }), 0)}>
                                    {canRent ? `Sell ${RM_TRACKR_NAME}` : RM_TRACKR_NAME}<span className="ml-auto pl-4 text-muted-foreground">{formatMoney(trackrPrice!)}</span>
                                  </DropdownMenuItem>
                                )}
                                {canSellRfid && (
                                  <DropdownMenuItem onSelect={() => setTimeout(() => setStickerTarget({ registrationId: regId, riderName: checkin.riderName }), 0)}>
                                    {canRent ? "Sell RFID Tag" : "RFID Tag"}<span className="ml-auto pl-4 text-muted-foreground">{formatMoney(rfidStickerFee!)}</span>
                                  </DropdownMenuItem>
                                )}
                              </DropdownMenuContent>
                            </DropdownMenu>
                          );
                        })()}
                        {(groupRace ? [] : [
                          // Only the kinds the event's timing technology uses (and RM TrackR rentals).
                          (offered.transponder || transponderRentalEnabled)
                            && { kind: "transponder" as const, name: RM_TRACKR_NAME, value: held.transponder, invalid: transponderInvalid,
                            // A rental or purchase still to hand out has its own notice below.
                            hideMissing: needsRental || needsTrackr },
                          offered.rfid && { kind: "rfid" as const, name: "RFID", value: held.rfid, invalid: rfidInvalid, hideMissing: false },
                        ].filter(Boolean) as Array<{ kind: TagKind; name: string; value: string | null; invalid: boolean; hideMissing: boolean }>).map(t => (
                          t.invalid ? (
                            <button
                              key={t.kind}
                              onClick={() => toggleTagInput(t.kind)}
                              className="flex items-center gap-1 text-destructive hover:text-destructive/80 transition-colors"
                              title={`${t.name} number is invalid — click to fix`}
                            >
                              <AlertCircle size={14} />
                              <span className="font-mono">{t.value}</span>
                              <span className="font-bold">— {t.name} invalid</span>
                            </button>
                          ) : t.value ? (
                            <button
                              key={t.kind}
                              onClick={() => toggleTagInput(t.kind)}
                              className="flex items-center gap-1 text-sidebar-primary/80 hover:text-primary transition-colors underline-offset-2 hover:underline"
                              title={`${t.name}: click to change`}
                            >
                              <Tag size={14} />
                              <span className="text-[10px] font-bold uppercase text-muted-foreground">{t.name}</span>
                              <span className="font-mono">{t.value}</span>
                            </button>
                          ) : !t.hideMissing && (
                            <button
                              key={t.kind}
                              onClick={() => toggleTagInput(t.kind)}
                              className="flex items-center gap-1 text-amber-600 hover:text-amber-700 transition-colors underline-offset-2 hover:underline"
                              title={`Click to assign ${t.kind === "transponder" ? "a transponder" : "an RFID tag"}`}
                            >
                              <Tag size={14} /> {t.kind === "transponder" ? `No ${RM_TRACKR_NAME}` : "No RFID Tag"} — Assign
                            </button>
                          )
                        ))}
                      </div>

                      {/* Required for check-in and still missing: enter it right here. */}
                      {missingTag && (
                        <div className="mb-2 flex flex-wrap items-center gap-2 rounded-md border border-red-300 bg-red-50 px-3 py-2 text-xs text-red-900" data-testid={`timing-number-required-${checkin.riderId}`}>
                          <AlertCircle size={14} className="shrink-0" />
                          <span className="flex-1 min-w-[12rem]">
                            <strong>{groupRace ? "Team numbers needed to check in." : missingTag === "transponder" ? `${RM_TRACKR_NAME} number needed to check in.` : missingTag === "rfid" ? "RFID tag number needed to check in." : `${RM_TRACKR_NAME} or RFID tag number needed to check in.`}</strong>
                          </span>
                          {!groupRace && (missingTag === "transponder" || missingTag === "either") && !(tagInput?.riderId === checkin.riderId && tagInput.kind === "transponder") && (
                            <Button size="sm" variant="outline" className="h-7 text-xs bg-white" onClick={() => setTagInput({ riderId: checkin.riderId, kind: "transponder" })}>
                              Enter {RM_TRACKR_NAME} #
                            </Button>
                          )}
                          {!groupRace && (missingTag === "rfid" || missingTag === "either") && !(tagInput?.riderId === checkin.riderId && tagInput.kind === "rfid") && (
                            <Button size="sm" variant="outline" className="h-7 text-xs bg-white" onClick={() => setTagInput({ riderId: checkin.riderId, kind: "rfid" })}>
                              Enter RFID tag #
                            </Button>
                          )}
                        </div>
                      )}

                      {/* Notice: the rider rented or bought a transponder at registration and needs one handed out */}
                      {(needsRental || rentalUnpaid) && (
                        <div className="mb-2 flex flex-wrap items-center gap-2 rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-900">
                          <AlertCircle size={14} className="shrink-0" />
                          {rentalUnpaid ? (
                            <span className="flex-1 min-w-[12rem]">
                              <strong>Rented a transponder: {formatMoney(Number(transponderRentalFee))} not paid.</strong> Collect the rental fee, then {needsRental ? "hand them a rental unit and record its number." : "they're all set."}
                            </span>
                          ) : (
                            <span className="flex-1 min-w-[12rem]"><strong>Rented a transponder.</strong> Hand them a rental unit and record its number so you know which one comes back.</span>
                          )}
                          {rentalUnpaid && !isOffline && canTakePayments && (
                            <Button size="sm" className="h-7 text-xs bg-red-600 hover:bg-red-700" onClick={() => setRentalTarget({ registrationId: checkin.registrationId!, riderName: checkin.riderName, collect: true })}>
                              Collect {formatMoney(Number(transponderRentalFee))}
                            </Button>
                          )}
                          {needsRental && rentalAssignInputId !== checkin.registrationId && (
                            <Button size="sm" variant={rentalUnpaid ? "outline" : "default"} className={`h-7 text-xs ${rentalUnpaid ? "" : "bg-amber-600 hover:bg-amber-700"}`} onClick={() => setRentalAssignInputId(checkin.registrationId!)}>
                              Record rental unit
                            </Button>
                          )}
                        </div>
                      )}
                      {(needsTrackr || trackrUnpaid) && (
                        <div className="mb-2 flex flex-wrap items-center gap-2 rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-900">
                          <AlertCircle size={14} className="shrink-0" />
                          {trackrUnpaid ? (
                            <span className="flex-1 min-w-[12rem]">
                              <strong>Chose an {RM_TRACKR_NAME}: {formatMoney((trackrPrice ?? RM_TRACKR_PRICE))} not paid.</strong> Collect payment, then {needsTrackr ? "hand them a new one and assign its number." : "they're all set."}
                            </span>
                          ) : (
                            <span className="flex-1 min-w-[12rem]"><strong>Bought an {RM_TRACKR_NAME}.</strong> Hand them a new one and assign its number.</span>
                          )}
                          {trackrUnpaid && !isOffline && canTakePayments && (
                            <Button size="sm" className="h-7 text-xs bg-red-600 hover:bg-red-700" onClick={() => setTrackrTarget({ registrationId: checkin.registrationId!, riderName: checkin.riderName, collect: true })}>
                              Collect {formatMoney((trackrPrice ?? RM_TRACKR_PRICE))}
                            </Button>
                          )}
                          {needsTrackr && !(tagInput?.riderId === checkin.riderId && tagInput.kind === "transponder") && (
                            <Button size="sm" variant={trackrUnpaid ? "outline" : "default"} className={`h-7 text-xs ${trackrUnpaid ? "" : "bg-amber-600 hover:bg-amber-700"}`} onClick={() => setTagInput({ riderId: checkin.riderId, kind: "transponder" })}>
                              Assign transponder
                            </Button>
                          )}
                        </div>
                      )}

                      {/* Inline tag assignment — available whether or not one is already linked */}
                      {tagInput?.riderId === checkin.riderId && (
                        <RfidInput
                          key={tagInput.kind}
                          riderId={checkin.riderId}
                          eventId={eventId}
                          onDone={() => setTagInput(null)}
                          isActiveTransponder={tagInput.kind === "transponder"}
                          currentTag={(tagInput.kind === "transponder" ? held.transponder : held.rfid) ?? undefined}
                          owned={(checkin as any).ownedTransponders ?? []}
                        />
                      )}
                      {/* Inline rental transponder assignment */}
                      {rentalAssignInputId === checkin.registrationId && (
                        <RentalTransponderInput
                          registrationId={checkin.registrationId!}
                          eventId={eventId}
                          onDone={() => setRentalAssignInputId(null)}
                          currentNumber={(checkin as any).myLapsTransponderNumber ?? undefined}
                        />
                      )}
                    </div>

                    <CheckinButton
                      checkin={checkin}
                      pending={bibEdits.get(checkin.riderId)}
                      isPending={checkinMutation.isPending}
                      isPendingSync={pendingRiderIds.has(checkin.riderId)}
                      isBibDuplicate={isBibDuplicate}
                      onCheckin={(bibToSave) => {
                        if (isTagInvalid) {
                          const kind: TagKind = transponderInvalid ? "transponder" : "rfid";
                          const name = kind === "transponder" ? "Transponder" : "RFID";
                          toast({
                            title: `${name} invalid`,
                            description: `Please assign a valid ${name} number before checking in.`,
                            variant: "destructive",
                          });
                          setTagInput({ riderId: checkin.riderId, kind });
                          return;
                        }
                        if (missingTag) {
                          toast({
                            title: "Number needed to check in",
                            description: groupRace
                              ? "This event requires a timing number for check-in. Enter every team member's number first."
                              : `This event requires ${missingTag === "transponder" ? `an ${RM_TRACKR_NAME} number` : missingTag === "rfid" ? "an RFID tag number" : `an ${RM_TRACKR_NAME} or RFID tag number`} for check-in. Enter it on the card, then check them in.`,
                            variant: "destructive",
                          });
                          if (!groupRace) setTagInput({ riderId: checkin.riderId, kind: missingTag === "rfid" ? "rfid" : "transponder" });
                          return;
                        }
                        if (requireLiabilityWaiver && !(checkin as any).waiverSigned) {
                          openWaiverModal({
                            riderId: checkin.riderId,
                            registrationId: (checkin as any).registrationId ?? undefined,
                            riderName: checkin.riderName,
                            email: checkin.email ?? "",
                            rfidNumber: held.rfid,
                            bibToSave,
                          });
                          return;
                        }
                        handleCheckin(checkin.riderId, held.rfid, bibToSave);
                      }}
                    />
                  </div>
                </CardContent>
              </Card>
              );
            })}

            {filteredCheckins.length === 0 && allCheckins.length === 0 && (
              <div className="col-span-full py-12 text-center text-muted-foreground">
                <Search size={40} className="mx-auto mb-3 opacity-20" />
                <p className="text-base font-medium text-foreground">No registrations yet</p>
                <p className="text-sm mt-1">Riders show up here as soon as they register.</p>
                {!isDesktop && (
                  <Link href={`/events/${eventId}/registrations`}>
                    <Button variant="outline" size="sm" className="mt-4">Go to Registrations</Button>
                  </Link>
                )}
                {isDesktop && (
                  <p className="text-sm mt-1 opacity-70">
                    If riders registered via the web portal, tap the&nbsp;
                    <RefreshCw size={12} className="inline-block" />&nbsp;button above to pull the latest data from the cloud.
                  </p>
                )}
              </div>
            )}
            {filteredCheckins.length === 0 && allCheckins.length > 0 && (
              <div className="col-span-full py-12 text-center text-muted-foreground">
                <Search size={40} className="mx-auto mb-3 opacity-20" />
                <p className="text-base font-medium text-foreground">No riders match this search or filter</p>
                <Button variant="outline" size="sm" className="mt-4" onClick={() => { setSearch(""); setStatusFilter("all"); }}>Clear search and filter</Button>
              </div>
            )}
          </div>
        </div>
    </div>

    {/* ── Liability Waiver Modal ── */}
    <Dialog open={!!waiverTarget} onOpenChange={open => { if (!open) closeWaiverModal(); }}>
      <DialogContent className="max-w-lg flex flex-col gap-4" style={{ maxHeight: "90vh" }}>
        <DialogHeader>
          <DialogTitle className="font-heading uppercase tracking-wide flex items-center gap-2 text-destructive">
            <ShieldAlert size={18} /> Rider Has Not Signed Liability Waiver
          </DialogTitle>
        </DialogHeader>
        <p className="text-sm text-muted-foreground -mt-2">
          <strong className="text-foreground">{waiverTarget?.riderName}</strong> must sign the liability waiver before checking in.
          They can complete it digitally right now.
        </p>

        {waiverFetching ? (
          <div className="flex items-center justify-center py-10">
            <Loader2 size={28} className="animate-spin text-muted-foreground" />
          </div>
        ) : (
          <>
            {waiverPdfUrl ? (
              <div className="flex items-center gap-3 rounded-lg border bg-muted/40 px-4 py-3">
                <AlertCircle size={16} className="text-primary shrink-0" />
                <div className="flex-1 min-w-0">
                  <p className="text-sm font-medium">Liability Waiver PDF</p>
                  <a
                    href={waiverPdfUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="text-xs text-primary hover:underline flex items-center gap-1 mt-0.5"
                  >
                    <ExternalLink size={11} /> Open and read before signing →
                  </a>
                </div>
              </div>
            ) : (
              <p className="text-xs text-muted-foreground text-center">No liability waiver PDF configured for this event.</p>
            )}

            {waiverPdfUrl && (
              <div className="flex flex-col gap-3">
                <label className="flex items-start gap-2.5 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={waiverConsent}
                    onChange={e => setWaiverConsent(e.target.checked)}
                    className="mt-0.5 h-4 w-4 rounded border accent-primary flex-shrink-0"
                  />
                  <span className="text-sm leading-snug">
                    I have read the liability waiver PDF and agree to sign electronically.
                  </span>
                </label>

                {waiverConsent && (
                  <div className="flex flex-col gap-2">
                    <label className="text-xs font-semibold text-muted-foreground uppercase tracking-wide">
                      Type Full Legal Name to Sign
                    </label>
                    <Input
                      value={waiverName}
                      onChange={e => setWaiverName(e.target.value)}
                      placeholder="Full legal name…"
                      className="font-mono"
                      autoFocus
                    />
                    {!waiverTarget?.email && (
                      <>
                        <label className="text-xs font-semibold text-muted-foreground uppercase tracking-wide mt-1">
                          Email Address (for signed copy)
                        </label>
                        <Input
                          value={waiverEmail}
                          onChange={e => setWaiverEmail(e.target.value)}
                          placeholder="rider@email.com"
                          type="email"
                        />
                      </>
                    )}
                  </div>
                )}

                {waiverError && (
                  <div className="flex items-center gap-2 text-sm text-destructive bg-destructive/10 rounded-lg p-3">
                    <AlertCircle size={16} className="flex-shrink-0" /> {waiverError}
                  </div>
                )}

                <div className="flex gap-2 pt-1">
                  <Button variant="outline" className="flex-1" onClick={closeWaiverModal} disabled={waiverSigning}>
                    Cancel
                  </Button>
                  <Button
                    className="flex-1 bg-emerald-600 hover:bg-emerald-700 text-white"
                    onClick={handleSignWaiver}
                    disabled={
                      !waiverConsent ||
                      !waiverName.trim() ||
                      (!waiverTarget?.email && !waiverEmail.trim()) ||
                      waiverSigning
                    }
                  >
                    {waiverSigning
                      ? <><Loader2 size={15} className="animate-spin mr-1.5" /> Signing…</>
                      : <><ShieldCheck size={15} className="mr-1.5" /> Sign &amp; Check In</>
                    }
                  </Button>
                </div>
              </div>
            )}
          </>
        )}
      </DialogContent>
    </Dialog>

    {/* ── RFID Sticker Payment Modal ── */}
    <Dialog open={!!stickerTarget} onOpenChange={open => { if (!open) closeStickerModal(); }}>
      <DialogContent className={stickerStep === "card" ? "max-w-lg max-h-[92vh] overflow-y-auto" : "max-w-sm"}>
        <DialogHeader>
          <DialogTitle className="font-heading uppercase tracking-wide">Sell RFID Tag</DialogTitle>
        </DialogHeader>

        {stickerStep === "method" && (
          <div className="flex flex-col gap-4">
            <div className="text-center">
              <p className="text-muted-foreground text-sm">{stickerTarget?.riderName}</p>
              <p className="text-3xl font-heading font-bold mt-1">
                {formatMoney(Number(rfidStickerFee ?? 0))}
              </p>
            </div>

            {stickerError && (
              <div className="flex items-center gap-2 text-sm text-destructive bg-destructive/10 rounded-lg p-3">
                <AlertCircle size={16} className="flex-shrink-0" />
                {stickerError}
              </div>
            )}

            <div className="grid grid-cols-2 gap-3">
              <Button
                variant="outline"
                className="h-16 flex flex-col gap-1"
                onClick={() => { setStickerError(null); setStickerStep("cash"); }}
                disabled={stickerSubmitting}
              >
                {stickerSubmitting ? <Loader2 size={20} className="animate-spin" /> : <Banknote size={20} />}
                <span className="text-xs font-heading uppercase tracking-wide">Collect Cash</span>
              </Button>
              <Button
                className="h-16 flex flex-col gap-1"
                onClick={handleStickerCard}
                disabled={stickerSubmitting}
              >
                {stickerSubmitting ? <Loader2 size={20} className="animate-spin" /> : <CreditCard size={20} />}
                <span className="text-xs font-heading uppercase tracking-wide">Pay with Card</span>
              </Button>
            </div>
          </div>
        )}

        {stickerStep === "cash" && (
          <CashTender due={Number(rfidStickerFee ?? 0)} busy={stickerSubmitting} error={stickerError} onConfirm={handleStickerCash} onBack={() => { setStickerError(null); setStickerStep("method"); }} />
        )}

        {stickerStep === "card" && (
          <CardPaymentPanel eventId={eventId} amount={Number(rfidStickerFee ?? 0)} current={stickerCard} start={startStickerCard} onCancel={closeStickerModal} />
        )}
      </DialogContent>
    </Dialog>

    {/* ── Group race: Team transponder numbers ── */}
    <TeamTranspondersDialog
      eventId={eventId}
      registrationId={teamTarget?.registrationId ?? null}
      teamName={teamTarget?.teamName ?? null}
      ridersPerGroup={Math.max(2, Number((event as any)?.ridersPerGroup) || 2)}
      rfidPrice={rfidStickerFee}
      trackrPrice={trackrPrice}
      rentalPrice={transponderRentalEnabled && transponderRentalFee != null ? Number(transponderRentalFee) : null}
      onClose={() => setTeamTarget(null)}
      onChanged={() => queryClient.invalidateQueries({ queryKey: getListCheckinsQueryKey(eventId) })}
    />

    {/* ── RM TrackR Sale (POS) Modal ── */}
    <Dialog open={!!trackrTarget} onOpenChange={open => { if (!open) closeTrackrModal(); }}>
      <DialogContent className={trackrStep === "card" ? "max-w-lg max-h-[92vh] overflow-y-auto" : "max-w-sm"}>
        <DialogHeader>
          <DialogTitle className="font-heading uppercase tracking-wide">{trackrTarget?.collect ? `Collect ${RM_TRACKR_NAME} payment` : `Sell ${RM_TRACKR_NAME}`}</DialogTitle>
        </DialogHeader>

        {trackrStep === "method" && (
          <div className="flex flex-col gap-4">
            <div className="text-center">
              <p className="text-muted-foreground text-sm">{trackrTarget?.riderName}</p>
              <p className="text-3xl font-heading font-bold mt-1">{formatMoney((trackrPrice ?? RM_TRACKR_PRICE))}</p>
            </div>

            {trackrError && (
              <div className="flex items-center gap-2 text-sm text-destructive bg-destructive/10 rounded-lg p-3">
                <AlertCircle size={16} className="flex-shrink-0" />
                {trackrError}
              </div>
            )}

            <div className="grid grid-cols-2 gap-3">
              <Button
                variant="outline"
                className="h-16 flex flex-col gap-1"
                onClick={() => { setTrackrError(null); setTrackrStep("cash"); }}
                disabled={trackrSubmitting}
              >
                {trackrSubmitting ? <Loader2 size={20} className="animate-spin" /> : <Banknote size={20} />}
                <span className="text-xs font-heading uppercase tracking-wide">Collect Cash</span>
              </Button>
              <Button
                className="h-16 flex flex-col gap-1"
                onClick={() => { setTrackrError(null); setTrackrCard(null); setTrackrStep("card"); }}
                disabled={trackrSubmitting}
              >
                {trackrSubmitting ? <Loader2 size={20} className="animate-spin" /> : <CreditCard size={20} />}
                <span className="text-xs font-heading uppercase tracking-wide">Pay with Card</span>
              </Button>
            </div>
          </div>
        )}

        {trackrStep === "cash" && (
          <CashTender due={trackrPrice ?? RM_TRACKR_PRICE} busy={trackrSubmitting} error={trackrError} onConfirm={t => sellTrackr("cash", t)} onBack={() => { setTrackrError(null); setTrackrStep("method"); }} />
        )}

        {trackrStep === "card" && (
          <CardPaymentPanel eventId={eventId} amount={(trackrPrice ?? RM_TRACKR_PRICE)} current={trackrCard} start={startTrackrCard} onCancel={closeTrackrModal} />
        )}
      </DialogContent>
    </Dialog>

    {/* ── Transponder Rental Payment Modal ── */}
    <Dialog open={!!rentalTarget} onOpenChange={open => { if (!open) closeRentalModal(); }}>
      <DialogContent className={rentalStep === "card" ? "max-w-lg max-h-[92vh] overflow-y-auto" : "max-w-sm"}>
        <DialogHeader>
          <DialogTitle className="font-heading uppercase tracking-wide">{rentalTarget?.collect ? "Collect rental fee" : "Transponder Rental"}</DialogTitle>
        </DialogHeader>

        {rentalStep === "method" && (
          <div className="flex flex-col gap-4">
            <div className="text-center">
              <p className="text-muted-foreground text-sm">{rentalTarget?.riderName}</p>
              <p className="text-3xl font-heading font-bold mt-1">
                {formatMoney(Number(transponderRentalFee ?? 0))}
              </p>
            </div>

            {rentalError && (
              <div className="flex items-center gap-2 text-sm text-destructive bg-destructive/10 rounded-lg p-3">
                <AlertCircle size={16} className="flex-shrink-0" />
                {rentalError}
              </div>
            )}

            <div className="grid grid-cols-2 gap-3">
              <Button
                variant="outline"
                className="h-16 flex flex-col gap-1"
                onClick={() => { setRentalError(null); setRentalStep("cash"); }}
                disabled={rentalSubmitting}
              >
                {rentalSubmitting ? <Loader2 size={20} className="animate-spin" /> : <Banknote size={20} />}
                <span className="text-xs font-heading uppercase tracking-wide">Collect Cash</span>
              </Button>
              <Button
                className="h-16 flex flex-col gap-1"
                onClick={handleRentalCard}
                disabled={rentalSubmitting}
              >
                {rentalSubmitting ? <Loader2 size={20} className="animate-spin" /> : <CreditCard size={20} />}
                <span className="text-xs font-heading uppercase tracking-wide">Pay with Card</span>
              </Button>
            </div>
          </div>
        )}

        {rentalStep === "cash" && (
          <CashTender due={Number(transponderRentalFee ?? 0)} busy={rentalSubmitting} error={rentalError} onConfirm={handleRentalCash} onBack={() => { setRentalError(null); setRentalStep("method"); }} />
        )}

        {rentalStep === "card" && (
          <CardPaymentPanel eventId={eventId} amount={Number(transponderRentalFee ?? 0)} current={rentalCard} start={startRentalCard} onCancel={closeRentalModal} />
        )}
      </DialogContent>
    </Dialog>
    </>
  );
}
