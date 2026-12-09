import { useState, useRef, useEffect } from "react";
import { useAuth } from "@/contexts/AuthContext";
import { formatMoney } from "@/lib/money";
import { TableRowsSkeleton } from "@/components/PageSkeleton";
import { StateSelect } from "@/components/ui/StateSelect";
import { useRoute } from "wouter";
import { useForm } from "react-hook-form";
import { zodResolver } from "@/lib/zodResolver";
import { z } from "zod";
import { useListRegistrations, useUpdateRegistration, useGetEvent, getListRegistrationsQueryKey } from "@workspace/api-client-react";
import { useOfflineAwareQuery } from "@/hooks/useOfflineAwareQuery";
import { CacheStatusBadge } from "@/components/CacheStatusBadge";
import { useQueryClient } from "@tanstack/react-query";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Form, FormControl, FormField, FormItem, FormLabel, FormMessage } from "@/components/ui/form";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import {
  Plus, Search, Check, X, Download, Pencil, Loader2, AlertCircle,
  CheckCircle2, Banknote, CreditCard, ExternalLink, DollarSign, Smartphone,
  ShieldCheck, ShieldAlert, Minus,
} from "lucide-react";
import { Checkbox } from "@/components/ui/checkbox";
import { QRCodeSVG } from "qrcode.react";
import { useToast } from "@/hooks/use-toast";
import { format } from "date-fns";
import { isInvalidAssignedActiveTransponderIdentifier } from "@/lib/activeTransponder";
import { eventTimingTags, offeredTags, splitRegistrationTag } from "@/components/organizer/timingTags";
import { CashTender } from "@/components/organizer/CashTender";
import { responseErrorMessage } from "@/lib/friendlyErrors";
import { CardPaymentPanel, type CardStarted, type CardStartOptions } from "@/components/payments/CardPaymentPanel";

// RFID tags are alphanumeric + dashes, 1–32 characters.
// Spaces, special chars, or extreme lengths are invalid.
function isInvalidRfid(val: string | null | undefined): boolean {
  if (!val || !val.trim()) return false;
  return !/^[A-Za-z0-9\-]{1,32}$/.test(val.trim());
}

const BIKE_BRANDS = [
  { name: "KTM",       color: "#FF6600", text: "#ffffff" },
  { name: "Honda",     color: "#CC0000", text: "#ffffff" },
  { name: "Gas Gas",   color: "#E30613", text: "#ffffff" },
  { name: "Husqvarna", color: "#F5C222", text: "#000000" },
  { name: "Yamaha",    color: "#003087", text: "#ffffff" },
  { name: "Kawasaki",  color: "#3D9B35", text: "#ffffff" },
  { name: "Suzuki",    color: "#FFDE00", text: "#000000" },
  { name: "Beta",      color: "#E8220D", text: "#ffffff" },
] as const;

// ── Form schema ──────────────────────────────────────────────────────────────
// ── Edit registration schema ──────────────────────────────────────────────────
const editRegSchema = z.object({
  firstName: z.string().min(1, "Required"),
  lastName: z.string().min(1, "Required"),
  email: z.string().email("Valid email required"),
  phone: z.string().optional(),
  dateOfBirth: z.string().optional(),
  emergencyContact: z.string().optional(),
  emergencyPhone: z.string().optional(),
  raceClass: z.string().min(1, "Required"),
});
type EditRegForm = z.infer<typeof editRegSchema>;

const onSiteRegSchema = z.object({
  firstName: z.string().min(1, "Required"),
  lastName: z.string().min(1, "Required"),
  email: z.string().email("Valid email required"),
  phone: z.string().optional(),
  dateOfBirth: z.string().optional(),
  emergencyContact: z.string().optional(),
  emergencyPhone: z.string().optional(),
  streetAddress: z.string().optional(),
  city: z.string().optional(),
  homeState: z.string().optional(),
  zip: z.string().optional(),
  raceClass: z.string().min(1, "Race class is required"),
  bibNumber: z.string().optional(),
  amaNumber: z.string().optional(),
  clubIdNumber: z.string().optional(),
  bikeBrand: z.string().optional(),
  bikeModel: z.string().optional(),
  bikeYear: z.string().optional(),
  sponsors: z.string().optional(),
  rentTransponder: z.boolean().default(false),
  purchaseRfidSticker: z.boolean().default(false),
  myLapsTransponderNumber: z.string().optional(),
  selectedPurchaseOptions: z.array(z.string()).default([]),
  paymentMethod: z.enum(["cash", "waived", "other"]).default("cash"),
  amountPaid: z.string().optional(),
});
type OnSiteRegForm = z.infer<typeof onSiteRegSchema>;

interface RiderOption {
  id: number;
  firstName: string;
  lastName: string;
  phone: string;
  dateOfBirth: string;
  emergencyContact: string;
  emergencyPhone: string;
  streetAddress: string;
  city: string;
  homeState: string;
  zip: string;
  amaNumber: string;
  clubIdNumber: string;
  bikeBrand: string;
  bikeModel: string;
  bikeYear: string;
  bibNumber: string;
  sponsors: string;
  myLapsTransponderNumber: string;
}

// ── Dialog step state ────────────────────────────────────────────────────────
type Step =
  | "form"          // registration input form
  | "pay-prompt"    // "collect payment?" prompt
  | "pay-method"    // cash or card choice
  | "pay-cash"      // cash amount entry
  | "pay-card"      // stripe checkout (pending/polling)
  | "pay-done"      // payment recorded — registration confirmed
  | "reg-done"      // registration confirmed, free event (no payment needed)
  | "pending-done"  // registration saved as pending — payment not yet collected
  ;

interface RegSuccess {
  id: number;
  riderName: string;
  raceClass: string;
}

interface PendingCard extends CardStarted {
  regId: number;
  entryFee: number;
  rentalFee: number;
  purchaseOptionsTotal: number;
  /** RM Roost's service fee, paid by the rider on top (0 when off). */
  serviceFee: number;
}

interface PaymentDone {
  method: "cash" | "card";
  amount: number;
  /** Cash only: what the rider handed over and the change given back. */
  tendered?: number;
  change?: number;
}

export default function Registrations() {
  const [, params] = useRoute("/events/:eventId/registrations");
  const eventId = parseInt(params?.eventId || "0");
  const queryClient = useQueryClient();
  const { toast } = useToast();
  // Collecting an entry fee takes money: staff need Payments (organizers always can).
  const canTakePayments = useAuth().hasPermission("payments");

  const isDesktop = typeof (window as any).electronAPI !== "undefined";

  // ── Table state ─────────────────────────────────────────────────────────────
  const [search, setSearch] = useState("");
  const [showVoided, setShowVoided] = useState(false);
  const [confirmVoid, setConfirmVoid] = useState<{ id: number; riderName: string; raceClass: string } | null>(null);

  // Inline bib editing
  const [editingBibId, setEditingBibId] = useState<number | null>(null);
  const [editBibValue, setEditBibValue] = useState("");
  const bibInputRef = useRef<HTMLInputElement>(null);

  // Inline class editing
  const [editingClassId, setEditingClassId] = useState<number | null>(null);
  const [editClassValue, setEditClassValue] = useState("");
  const [classSaving, setClassSaving] = useState(false);

  // ── Dialog state ─────────────────────────────────────────────────────────────
  const [isAddOpen, setIsAddOpen] = useState(false);
  const [step, setStep] = useState<Step>("form");
  const [regSuccess, setRegSuccess] = useState<RegSuccess | null>(null);
  const [pendingCard, setPendingCard] = useState<PendingCard | null>(null);
  const [paymentDone, setPaymentDone] = useState<PaymentDone | null>(null);
  const [cashAmount, setCashAmount] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [paymentError, setPaymentError] = useState<string | null>(null);
  const [lookupState, setLookupState] = useState<"idle" | "loading" | "found" | "not_found" | "pick">("idle");
  const [lookedUpName, setLookedUpName] = useState("");
  const [riderOptions, setRiderOptions] = useState<RiderOption[] | null>(null);
  const [selectedRiderId, setSelectedRiderId] = useState<number | null>(null);
  // Group race walk-up: the team name and every member besides the captain (the rider on the form).
  const [teamName, setTeamName] = useState("");
  const [teamMembers, setTeamMembers] = useState<Array<{ firstName: string; lastName: string; email: string }>>([]);
  const lookupRequestRef = useRef(0);
  const [bibCheckState, setBibCheckState] = useState<"idle" | "checking" | "taken" | "available">("idle");

  // ── Data ─────────────────────────────────────────────────────────────────────
  const { data: event } = useGetEvent(eventId, { query: { enabled: !!eventId } as any });
  const { data: rawRegistrations, isLoading, isError: registrationsError } = useListRegistrations(eventId, { query: { enabled: !!eventId } as any });
  const { data: registrations, isLoading: registrationsOfflineLoading, isFromCache: registrationsFromCache, cachedAt: registrationsCachedAt } =
    useOfflineAwareQuery(`registrations/${eventId}`, rawRegistrations, isLoading, registrationsError);
  const updateMutation = useUpdateRegistration();

  const eventEntryFee: number | null = (event as any)?.entryFee ?? null;

  // ── Registration form ─────────────────────────────────────────────────────────
  const form = useForm<OnSiteRegForm>({
    resolver: zodResolver(onSiteRegSchema),
    defaultValues: {
      firstName: "", lastName: "", email: "", phone: "",
      dateOfBirth: "", emergencyContact: "", emergencyPhone: "",
      streetAddress: "", city: "", homeState: "", zip: "",
      raceClass: "", bibNumber: "", amaNumber: "", clubIdNumber: "", bikeBrand: "",
      bikeModel: "", bikeYear: "", sponsors: "",
      rentTransponder: false, purchaseRfidSticker: false, myLapsTransponderNumber: "", selectedPurchaseOptions: [],
      paymentMethod: "cash" as const, amountPaid: "",
    },
  });

  // ── Edit dialog state ─────────────────────────────────────────────────────────
  const [editingReg, setEditingReg] = useState<null | { id: number; riderId: number; firstName: string; lastName: string; email: string; phone: string; dateOfBirth: string; emergencyContact: string; emergencyPhone: string; raceClass: string }>(null);
  const [editSaving, setEditSaving] = useState(false);
  const editForm = useForm<EditRegForm>({
    resolver: zodResolver(editRegSchema),
    defaultValues: { firstName: "", lastName: "", email: "", phone: "", dateOfBirth: "", emergencyContact: "", emergencyPhone: "", raceClass: "" },
  });

  useEffect(() => {
    if (editingReg) {
      editForm.reset({
        firstName: editingReg.firstName,
        lastName: editingReg.lastName,
        email: editingReg.email,
        phone: editingReg.phone,
        dateOfBirth: editingReg.dateOfBirth,
        emergencyContact: editingReg.emergencyContact,
        emergencyPhone: editingReg.emergencyPhone,
        raceClass: editingReg.raceClass,
      });
    }
  }, [editingReg]);

  const handleEditSave = async (data: EditRegForm) => {
    if (!editingReg) return;
    setEditSaving(true);
    try {
      // A registration edit always updates its existing rider profile.  In
      // particular, changing a name must never silently create and switch to a
      // second rider record.
      const riderRes = await fetch(`/api/riders/${editingReg.riderId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          firstName: data.firstName,
          lastName: data.lastName,
          email: data.email,
          phone: data.phone || null,
          dateOfBirth: data.dateOfBirth || null,
          emergencyContact: data.emergencyContact || null,
          emergencyPhone: data.emergencyPhone || null,
        }),
      });
      if (!riderRes.ok) { const j = await riderRes.json(); throw new Error(j.error || "Couldn't update rider"); }

      // Registration-specific fields only; retain its original riderId.
      const regRes = await fetch(`/api/registrations/${editingReg.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          raceClass: data.raceClass,
          displayFirstName: null,
          displayLastName: null,
        }),
      });
      if (!regRes.ok) { const j = await regRes.json(); throw new Error(j.error || "Couldn't update registration"); }

      await queryClient.invalidateQueries({ queryKey: getListRegistrationsQueryKey(eventId) });
      setEditingReg(null);
      toast({ title: "Registration updated" });
    } catch (e: any) {
      toast({ title: "Couldn't update", description: e.message, variant: "destructive" });
    } finally {
      setEditSaving(false);
    }
  };

  // Which kinds of tag the event's readers use (RM TrackR, RFID or both).
  const tags = eventTimingTags(event);
  const transponderRentalEnabled = !!(event as any)?.transponderRentalEnabled;
  const transponderRentalFee: number | null = (event as any)?.transponderRentalFee ?? null;
  const rfidStickerFee: number | null = (event as any)?.rfidStickerFee ?? null;
  // The transponder field shows when RM TrackR loops time the event, or transponders are required or rented.
  const isActiveTransponder = tags.transponder || !!(event as any)?.requireTransponder || transponderRentalEnabled;
  const eventPurchaseOptions = ((event as any)?.purchaseOptions ?? []) as Array<{ id: string; name: string; amount: number }>;

  useEffect(() => {
    if (editingBibId !== null) bibInputRef.current?.focus();
  }, [editingBibId]);

  // Reset all dialog state when dialog closes
  useEffect(() => {
    if (!isAddOpen) {
      form.reset();
      setStep("form");
      setTeamName("");
      setTeamMembers([]);
      setRegSuccess(null);
      setPendingCard(null);
      setPaymentDone(null);
      setCashAmount("");
      setSubmitting(false);
      setSubmitError(null);
      setPaymentError(null);
      setLookupState("idle");
      setLookedUpName("");
      setRiderOptions(null);
      setSelectedRiderId(null);
      lookupRequestRef.current++;
      setBibCheckState("idle");
    }
  }, [isAddOpen]);

  // A walk-up saved as Pending Payment: open the payment steps for that entry.
  const openCollectPayment = (reg: { id: number; riderName: string; raceClass: string }) => {
    setRegSuccess({ id: reg.id, riderName: reg.riderName, raceClass: reg.raceClass });
    setCashAmount(eventEntryFee ? eventEntryFee.toFixed(2) : "");
    setStep("pay-method");
    setIsAddOpen(true);
  };

  const noDuplicateBibs = !!(event as any)?.noDuplicateBibs;
  const requireClubId = !!(event as any)?.requireClubId;
  const groupRace = !!(event as any)?.groupRace;
  const teamSize = Math.max(2, Number((event as any)?.ridersPerGroup) || 2);
  // Another class for a team already entered: the team comes from that entry.
  const captainHasTeam = groupRace && selectedRiderId != null
    && (registrations ?? []).some(r => r.riderId === selectedRiderId && r.status !== "void" && !!(r as any).teamName);
  const watchedBib = form.watch("bibNumber");
  useEffect(() => {
    if (!noDuplicateBibs) { setBibCheckState("idle"); return; }
    const bib = (watchedBib ?? "").trim();
    if (!bib) { setBibCheckState("idle"); return; }
    setBibCheckState("checking");
    const timer = setTimeout(() => {
      fetch(`/api/public/events/${eventId}/check-bib?bib=${encodeURIComponent(bib)}`)
        .then(r => {
          // A failed check (rate limit, server error) must not read as "available".
          if (!r.ok) throw new Error(`Couldn\'t check that bib number. ${responseErrorMessage(r.status)}`);
          return r.json();
        })
        .then(data => setBibCheckState(data?.taken ? "taken" : "available"))
        .catch(() => setBibCheckState("idle"));
    }, 400);
    return () => clearTimeout(timer);
  }, [watchedBib, eventId, noDuplicateBibs]);

  // ── Email lookup — finds existing rider profile and pre-fills the form ────────
  const populateFromRider = (rider: RiderOption) => {
    const profileValues: Partial<OnSiteRegForm> = {
      firstName: rider.firstName ?? "",
      lastName: rider.lastName ?? "",
      phone: rider.phone ?? "",
      dateOfBirth: rider.dateOfBirth ?? "",
      emergencyContact: rider.emergencyContact ?? "",
      emergencyPhone: rider.emergencyPhone ?? "",
      streetAddress: rider.streetAddress ?? "",
      city: rider.city ?? "",
      homeState: rider.homeState ?? "",
      zip: rider.zip ?? "",
      amaNumber: rider.amaNumber ?? "",
      clubIdNumber: rider.clubIdNumber ?? "",
      bikeBrand: rider.bikeBrand ?? "",
      bikeModel: rider.bikeModel ?? "",
      bikeYear: rider.bikeYear ?? "",
      bibNumber: rider.bibNumber ?? "",
      sponsors: rider.sponsors ?? "",
      myLapsTransponderNumber: rider.myLapsTransponderNumber ?? "",
    };
    for (const [name, value] of Object.entries(profileValues) as Array<[keyof OnSiteRegForm, OnSiteRegForm[keyof OnSiteRegForm]]>) {
      if (!form.getFieldState(name).isDirty) {
        form.setValue(name, value, { shouldDirty: false });
      }
    }
    setSelectedRiderId(rider.id);
    setLookedUpName(`${rider.firstName} ${rider.lastName}`);
    setRiderOptions(null);
    setLookupState("found");
  };

  const lookupByEmail = async (email: string) => {
    const trimmed = email.trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed)) return;
    const request = ++lookupRequestRef.current;
    setLookupState("loading");
    setLookedUpName("");
    setRiderOptions(null);
    try {
      const res = await fetch(`/api/public/riders/lookup?email=${encodeURIComponent(trimmed)}`);
      const data = await res.json();
      if (request !== lookupRequestRef.current || form.getValues("email").trim().toLowerCase() !== trimmed.toLowerCase()) return;
      if (!data.found || data.count === 0) {
        setLookupState("not_found");
      } else if (data.count === 1) {
        populateFromRider(data.riders[0]);
      } else {
        setRiderOptions(data.riders);
        setLookupState("pick");
      }
    } catch {
      if (request !== lookupRequestRef.current) return;
      setLookupState("not_found");
    }
  };

  // Auto-poll card payment every 4s while on card step
  useEffect(() => {
    if (step !== "pay-card" || !pendingCard) return;
    const id = setInterval(async () => {
      try {
        const res = await fetch(`/api/public/registrations/${pendingCard.regId}/verify-payment`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ sessionId: pendingCard.sessionId }),
        });
        if (res.ok) {
          const data = await res.json();
          if (data.registrationId) {
            await queryClient.invalidateQueries({ queryKey: getListRegistrationsQueryKey(eventId) });
            setPaymentDone({ method: "card", amount: data.amountPaid ?? pendingCard.entryFee });
            setStep("pay-done");
          }
        }
      } catch {}
    }, 4000);
    return () => clearInterval(id);
  }, [step, pendingCard?.sessionId]);

  // ── Bib suggestions ──────────────────────────────────────────────────────────
  const confirmedBibSet = new Set<number>(
    (registrations ?? [])
      .map(r => r.bibNumber ? parseInt(r.bibNumber, 10) : NaN)
      .filter(n => !isNaN(n))
  );

  function computeSuggestions(regs: typeof registrations): Map<number, string> {
    const suggestions = new Map<number, string>();
    if (!regs) return suggestions;
    const used = new Set(confirmedBibSet);
    for (const reg of regs) {
      if (!reg.bibNumber) {
        let candidate = 1;
        while (used.has(candidate)) candidate++;
        suggestions.set(reg.id, String(candidate));
        used.add(candidate);
      }
    }
    return suggestions;
  }

  const suggestions = computeSuggestions(registrations);

  // Track unique rider IDs per bib — only flag duplicate if 2+ DIFFERENT riders share a bib
  const bibRiders = new Map<string, Set<number>>();
  for (const reg of registrations ?? []) {
    const bib = reg.bibNumber || suggestions.get(reg.id) || "";
    if (!bib) continue;
    const riders = bibRiders.get(bib) ?? new Set<number>();
    riders.add(reg.riderId);
    bibRiders.set(bib, riders);
  }

  const voidedCount = (registrations ?? []).filter(r => r.status === 'void').length;

  const filteredRegs = (registrations ?? []).filter(r => {
    if (!showVoided && r.status === 'void') return false;
    return (
      (r.riderName ?? "").toLowerCase().includes(search.toLowerCase()) ||
      String(r.bibNumber ?? "").includes(search) ||
      (suggestions.get(r.id) ?? "").includes(search)
    );
  });

  // What needs the organizer's attention on an entry (the same things its row flags).
  const issuesOf = (r: any): string[] => {
    if (r.status === "void") return [];
    const issues: string[] = [];
    const regTag = splitRegistrationTag(r.myLapsTransponderNumber);
    const rawRfid = r.rfidNumber as string | null;
    const rfid = (rawRfid && rawRfid.trim().toLowerCase() !== regTag.transponder?.trim().toLowerCase() ? rawRfid : null) ?? regTag.sticker;
    if (isInvalidAssignedActiveTransponderIdentifier(regTag.transponder)) issues.push("Transponder invalid");
    if (isInvalidRfid(rfid)) issues.push("RFID invalid");
    const bib = r.bibNumber || suggestions.get(r.id) || "";
    if (bib && (bibRiders.get(bib)?.size ?? 0) > 1) issues.push("Duplicate number");
    if (r.status === "pending") issues.push("Payment pending");
    if ((event as any)?.requireWaiver && !r.waiverAcknowledgedAt) issues.push("Acknowledgement missing");
    return issues;
  };
  const issuesById = new Map(filteredRegs.map(r => [r.id, issuesOf(r)]));
  const issueCount = [...issuesById.values()].filter(i => i.length > 0).length;
  // Entries with issues first, so they're seen right away (otherwise the list's order).
  const sortedRegs = [...filteredRegs].sort((a, b) =>
    Number((issuesById.get(b.id)?.length ?? 0) > 0) - Number((issuesById.get(a.id)?.length ?? 0) > 0));

  // ── Handlers ─────────────────────────────────────────────────────────────────
  const handleCreate = async (data: OnSiteRegForm) => {
    if (lookupState === "pick" || (riderOptions !== null && selectedRiderId === null)) {
      setSubmitError("Select the correct rider profile for this email before registering.");
      return;
    }
    if (groupRace && !captainHasTeam) {
      if (!teamName.trim()) { setSubmitError("Enter the team name."); return; }
      for (let i = 0; i < teamSize - 1; i++) {
        const m = teamMembers[i];
        if (!m?.firstName.trim() || !m?.lastName.trim()) { setSubmitError(`Enter rider ${i + 2}'s first and last name.`); return; }
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(m.email.trim())) { setSubmitError(`Enter a valid email address for rider ${i + 2}.`); return; }
      }
    }
    setSubmitting(true);
    setSubmitError(null);
    try {
      const body: Record<string, unknown> = {
        firstName: data.firstName,
        lastName: data.lastName,
        email: data.email,
        // Profile fields are deliberate values, including blanks, so an
        // organizer can clear stale data on an existing selected rider.
        phone: data.phone,
        dateOfBirth: data.dateOfBirth,
        emergencyContact: data.emergencyContact,
        emergencyPhone: data.emergencyPhone,
        streetAddress: data.streetAddress,
        city: data.city,
        homeState: data.homeState,
        zip: data.zip,
        riderId: selectedRiderId ?? undefined,
        raceClass: data.raceClass,
        bibNumber: data.bibNumber,
        amaNumber: data.amaNumber,
        clubIdNumber: data.clubIdNumber || undefined,
        bikeBrand: data.bikeBrand,
        bikeModel: data.bikeModel,
        bikeYear: data.bikeYear,
        sponsors: data.sponsors,
        rentTransponder: data.rentTransponder || undefined,
        wantsRfidSticker: data.purchaseRfidSticker || undefined,
        myLapsTransponderNumber: data.myLapsTransponderNumber || undefined,
        selectedPurchaseOptions: eventPurchaseOptions.filter(o => data.selectedPurchaseOptions.includes(o.id)),
      };
      if (groupRace) {
        body.teamName = teamName.trim();
        body.teamMembers = Array.from({ length: teamSize - 1 }, (_, i) => teamMembers[i] ?? { firstName: "", lastName: "", email: "" });
      }

      // On desktop: include payment info inline and confirm the registration immediately
      if (isDesktop) {
        body.paymentMethod = data.paymentMethod;
        const parsed = parseFloat(data.amountPaid ?? "");
        if (!isNaN(parsed) && parsed >= 0) body.amountPaid = parsed;
        body.status = "confirmed";
      }

      const res = await fetch(`/api/events/${eventId}/registrations`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || "Registration failed");

      const registrationsQueryKey = getListRegistrationsQueryKey(eventId);
      queryClient.setQueryData(registrationsQueryKey, (current: any[] | undefined) => {
        const createdRegistration = {
          id: json.id,
          eventId,
          riderId: json.riderId,
          riderName: json.riderName,
          firstName: data.firstName,
          lastName: data.lastName,
          email: data.email,
          phone: data.phone || "",
          dateOfBirth: data.dateOfBirth || "",
          emergencyContact: data.emergencyContact || "",
          emergencyPhone: data.emergencyPhone || "",
          raceClass: json.raceClass,
          status: json.status,
          paymentStatus: json.paymentStatus,
          amountPaid: json.amountPaid,
          bibNumber: data.bibNumber || null,
          myLapsTransponderNumber: data.myLapsTransponderNumber || null,
          transponderRental: data.rentTransponder,
          rfidNumber: null,
          waiverAcknowledgedAt: null,
          createdAt: json.createdAt,
        };

        return [...(current ?? []).filter(registration => registration.id !== json.id), createdRegistration];
      });
      await queryClient.invalidateQueries({ queryKey: registrationsQueryKey });
      setRegSuccess({ id: json.id, riderName: json.riderName, raceClass: json.raceClass });

      // Desktop: payment collected inline — go straight to success
      if (isDesktop) {
        setStep("reg-done");
        return;
      }

      // Cloud: if event has an entry fee, prompt for payment; otherwise show basic success
      if (eventEntryFee && eventEntryFee > 0) {
        const rentalTotal = (data.rentTransponder && transponderRentalFee) ? transponderRentalFee : 0;
        const stickerTotal = (data.purchaseRfidSticker && rfidStickerFee) ? rfidStickerFee : 0;
        const purchasesTotal = eventPurchaseOptions
          .filter(o => data.selectedPurchaseOptions.includes(o.id))
          .reduce((sum, o) => sum + Number(o.amount), 0);
        setCashAmount((eventEntryFee + rentalTotal + stickerTotal + purchasesTotal).toFixed(2));
        setStep(canTakePayments ? "pay-prompt" : "pending-done");
      } else {
        setStep("reg-done");
      }
    } catch (e: any) {
      setSubmitError(e.message || "Something went wrong. Please try again.");
    } finally {
      setSubmitting(false);
    }
  };

  /** Start (or switch) the card payment: in-page form, card reader, or Stripe page for the rider's phone. */
  const startCardPayment = async (opts: CardStartOptions) => {
    if (!regSuccess) return;
    const res = await fetch(`/api/events/${eventId}/registrations/${regSuccess.id}/charge`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(opts.readerId ? { readerId: opts.readerId } : { embedded: !!opts.embedded }),
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(responseErrorMessage(res.status, json));
    setPendingCard(prev => ({
      regId: regSuccess.id,
      sessionId: json.sessionId,
      checkoutUrl: json.checkoutUrl ?? null,
      clientSecret: json.clientSecret ?? null,
      stripeAccount: json.stripeAccount ?? null,
      paymentIntentId: json.paymentIntentId ?? null,
      entryFee: json.entryFee ?? prev?.entryFee ?? 0,
      rentalFee: json.rentalFee ?? prev?.rentalFee ?? 0,
      purchaseOptionsTotal: json.purchaseOptionsTotal ?? prev?.purchaseOptionsTotal ?? 0,
      serviceFee: json.serviceFee ?? prev?.serviceFee ?? 0,
    }));
  };

  const handleStartCardPayment = async () => {
    if (!regSuccess) return;
    setSubmitting(true);
    setPaymentError(null);
    try {
      setPendingCard(null);
      await startCardPayment({ embedded: true });
      setStep("pay-card");
    } catch (e: any) {
      setPaymentError(e.message || "Could not start card payment.");
    } finally {
      setSubmitting(false);
    }
  };

  const handleManualVerifyCard = async () => {
    if (!pendingCard) return;
    setSubmitting(true);
    setPaymentError(null);
    try {
      const res = await fetch(`/api/public/registrations/${pendingCard.regId}/verify-payment`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sessionId: pendingCard.sessionId }),
      });
      const data = await res.json();
      if (res.ok && data.registrationId) {
        await queryClient.invalidateQueries({ queryKey: getListRegistrationsQueryKey(eventId) });
        setPaymentDone({ method: "card", amount: data.amountPaid ?? pendingCard.entryFee });
        setStep("pay-done");
      } else if (res.status === 402) {
        setPaymentError("Payment hasn't completed yet. Ask the rider to finish checkout.");
      } else {
        setPaymentError(data.error || "Could not verify payment.");
      }
    } catch {
      setPaymentError("Something went wrong. Please try again.");
    } finally {
      setSubmitting(false);
    }
  };

  // Cash: recorded at the amount due, with what the rider handed over and the change given.
  const handleCashPayment = async (cashTendered: number) => {
    if (!regSuccess) return;
    const amount = parseFloat(cashAmount);
    if (isNaN(amount) || amount < 0) {
      setPaymentError("Enter a valid amount.");
      return;
    }
    setSubmitting(true);
    setPaymentError(null);
    try {
      const res = await fetch(`/api/registrations/${regSuccess.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ paymentStatus: "paid", amountPaid: amount, paymentMethod: "cash", cashTendered }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(json.error || "Couldn't record payment");
      await queryClient.invalidateQueries({ queryKey: getListRegistrationsQueryKey(eventId) });
      setPaymentDone({ method: "cash", amount, tendered: cashTendered, change: Math.round((cashTendered - amount) * 100) / 100 });
      setStep("pay-done");
    } catch (e: any) {
      setPaymentError(e.message || "Could not record cash payment.");
    } finally {
      setSubmitting(false);
    }
  };

  const handleUpdateStatus = (regId: number, status: string) => {
    updateMutation.mutate({ registrationId: regId, data: { status } }, {
      onSuccess: () => queryClient.invalidateQueries({ queryKey: getListRegistrationsQueryKey(eventId) }),
    });
  };

  const startEditBib = (regId: number, currentBib: string | null | undefined, suggested: string | undefined) => {
    setEditingBibId(regId);
    setEditBibValue(currentBib ?? suggested ?? "");
  };

  const commitBib = (regId: number) => {
    const bib = editBibValue.trim();
    if (!bib) { setEditingBibId(null); return; }
    updateMutation.mutate({ registrationId: regId, data: { bibNumber: bib } }, {
      onSuccess: () => {
        queryClient.invalidateQueries({ queryKey: getListRegistrationsQueryKey(eventId) });
        setEditingBibId(null);
        toast({ title: "# saved" });
      },
      onError: (err) => {
        toast({ title: "Couldn't save bib", description: err.message, variant: "destructive" });
      }
    });
  };

  const handleSaveClass = async (regId: number) => {
    if (!editClassValue || classSaving) return;
    setClassSaving(true);
    try {
      const res = await fetch(`/api/registrations/${regId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ raceClass: editClassValue }),
      });
      if (!res.ok) { const j = await res.json(); throw new Error(j.error || "Couldn't update class"); }
      await queryClient.invalidateQueries({ queryKey: getListRegistrationsQueryKey(eventId) });
      setEditingClassId(null);
      toast({ title: "Class updated", description: "Check-in and results updated automatically." });
    } catch (e: any) {
      toast({ title: "Couldn't update class", description: e.message, variant: "destructive" });
    } finally {
      setClassSaving(false);
    }
  };

  const handleExport = async () => {
    const XLSX = await import("xlsx");
    const rows = (registrations ?? []).map((r) => ({
      "Registration ID": r.id,
      "Rider Name": r.riderName,
      "Race Class": r.raceClass,
      "#": r.bibNumber ?? suggestions.get(r.id) ?? "",
      "# Status": r.bibNumber ? "confirmed" : "suggested",
      "Status": r.status,
    }));
    const ws = XLSX.utils.json_to_sheet(rows);
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, "Registrations");
    const slug = (event?.name ?? `event-${eventId}`).replace(/[^a-z0-9]/gi, "_").toLowerCase();
    XLSX.writeFile(wb, `${slug}_registrations_${format(new Date(), "yyyy-MM-dd")}.xlsx`);
  };

  // ── Dialog content ────────────────────────────────────────────────────────────

  function renderDialogContent() {

    // ── Registration form ──────────────────────────────────────────────────
    if (step === "form") {
      return (
        <Form {...form}>
          <form onSubmit={form.handleSubmit(handleCreate)} className="space-y-5 py-2">

            {/* ── Email first — triggers rider lookup ── */}
            <div className="space-y-2">
              <h3 className="font-heading font-bold uppercase tracking-wide text-xs text-muted-foreground border-b pb-1.5">Rider Lookup</h3>
              <FormField control={form.control} name="email" render={({ field }) => (
                <FormItem>
                  <FormLabel>Email <span className="text-destructive">*</span></FormLabel>
                  <FormControl>
                    <Input
                      type="email" autoComplete="off"
                      placeholder="rider@example.com"
                      {...field}
                      onChange={e => {
                        lookupRequestRef.current++;
                        setSelectedRiderId(null);
                        setRiderOptions(null);
                        setLookedUpName("");
                        setLookupState("idle");
                        field.onChange(e);
                      }}
                      onBlur={e => { field.onBlur(); lookupByEmail(e.target.value); }}
                    />
                  </FormControl>
                  <FormMessage />
                </FormItem>
              )} />

              {lookupState === "loading" && (
                <div className="flex items-center gap-2 text-sm text-muted-foreground">
                  <Loader2 size={14} className="animate-spin" />
                  Looking up rider profile...
                </div>
              )}
              {lookupState === "found" && (
                <div className="flex items-center gap-2 rounded-md bg-green-50 border border-green-200 text-green-800 px-4 py-3 text-sm">
                  <CheckCircle2 size={16} className="shrink-0 text-green-600" />
                  <span>Found <strong>{lookedUpName}</strong> — details pre-filled. Review and update anything that's changed.</span>
                </div>
              )}
              {lookupState === "pick" && riderOptions && (
                <div className="rounded-md border border-primary/30 bg-primary/5 p-4 space-y-3">
                  <p className="text-sm font-semibold">Multiple rider profiles use this email. Select the rider to register:</p>
                  <div className="space-y-2">
                    {riderOptions.map(rider => (
                      <button
                        key={rider.id}
                        type="button"
                        onClick={() => populateFromRider(rider)}
                        className="w-full text-left rounded-lg border border-border bg-background px-4 py-3 hover:border-primary hover:bg-primary/5 transition-colors focus:outline-none focus:ring-2 focus:ring-ring"
                      >
                        <div className="font-semibold text-sm">{rider.firstName} {rider.lastName}</div>
                        <div className="text-xs text-muted-foreground mt-0.5">
                          {[
                            rider.dateOfBirth ? `DOB ${rider.dateOfBirth}` : "",
                            rider.phone,
                            [rider.city, rider.homeState].filter(Boolean).join(", "),
                            rider.bibNumber ? `#${rider.bibNumber}` : "",
                          ].filter(Boolean).join(" · ") || `Profile ID ${rider.id}`}
                        </div>
                      </button>
                    ))}
                  </div>
                </div>
              )}
              {lookupState === "not_found" && (
                <p className="text-xs text-muted-foreground">No existing profile found — fill in the rider's details below and we'll create one.</p>
              )}
            </div>

            {/* ── Team (group races) ── */}
            {groupRace && (
              <div className="space-y-3">
                <h3 className="font-heading font-bold uppercase tracking-wide text-xs text-muted-foreground border-b pb-1.5">Team</h3>
                {captainHasTeam ? (
                  <p className="text-sm text-muted-foreground">This rider is already the captain of a team at this event. This entry joins that team.</p>
                ) : (
                  <>
                    <p className="text-xs text-muted-foreground">Group race: the rider above is the team captain (rider 1). Enter the team name and the other {teamSize - 1} rider{teamSize - 1 === 1 ? "" : "s"}. Their transponder numbers go in at check-in.</p>
                    <Input aria-label="Team name" placeholder="Team name *" maxLength={80} value={teamName} onChange={e => setTeamName(e.target.value)} />
                    {Array.from({ length: teamSize - 1 }, (_, i) => {
                      const m = teamMembers[i] ?? { firstName: "", lastName: "", email: "" };
                      const set = (patch: Partial<typeof m>) => setTeamMembers(prev => {
                        const next = [...prev];
                        while (next.length <= i) next.push({ firstName: "", lastName: "", email: "" });
                        next[i] = { ...next[i], ...patch };
                        return next;
                      });
                      return (
                        <div key={i} className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                          <Input aria-label={`Rider ${i + 2} first name`} placeholder={`Rider ${i + 2} first name *`} value={m.firstName} onChange={e => set({ firstName: e.target.value })} />
                          <Input aria-label={`Rider ${i + 2} last name`} placeholder="Last name *" value={m.lastName} onChange={e => set({ lastName: e.target.value })} />
                          <Input aria-label={`Rider ${i + 2} email`} type="email" autoComplete="off" placeholder="Email *" value={m.email} onChange={e => set({ email: e.target.value })}
                            onBlur={async e => {
                              // A rider on file: fill in their name (their numbers come up at check-in).
                              const email = e.target.value.trim();
                              if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || (m.firstName.trim() && m.lastName.trim())) return;
                              try {
                                const data = await fetch(`/api/public/riders/lookup?email=${encodeURIComponent(email)}`).then(r => (r.ok ? r.json() : null));
                                const only = data?.riders?.length === 1 ? data.riders[0] : null;
                                if (only) set({ firstName: m.firstName.trim() || only.firstName, lastName: m.lastName.trim() || only.lastName });
                              } catch { /* typing still works */ }
                            }} />
                        </div>
                      );
                    })}
                  </>
                )}
              </div>
            )}

            {/* ── Race class ── */}
            <div className="space-y-2">
              <h3 className="font-heading font-bold uppercase tracking-wide text-xs text-muted-foreground border-b pb-1.5">Race Class</h3>
              <FormField control={form.control} name="raceClass" render={({ field }) => (
                <FormItem>
                  <FormLabel>Class <span className="text-destructive">*</span></FormLabel>
                  <Select onValueChange={field.onChange} value={field.value}>
                    <FormControl>
                      <SelectTrigger><SelectValue placeholder="Select race class" /></SelectTrigger>
                    </FormControl>
                    <SelectContent>
                      {event?.raceClasses?.map(c => <SelectItem key={c} value={c}>{c}</SelectItem>)}
                    </SelectContent>
                  </Select>
                  <FormMessage />
                </FormItem>
              )} />
            </div>

            {/* ── Active transponder (conditional) ── */}
            {isActiveTransponder && (
              <div className="space-y-3 rounded-lg border border-primary/30 bg-primary/[0.03] p-4">
                <h3 className="font-heading font-bold uppercase tracking-wide text-xs text-muted-foreground border-b pb-1.5">RM TrackR Transponder</h3>
                <FormField control={form.control} name="myLapsTransponderNumber" render={({ field }) => (
                  <FormItem>
                    <FormLabel>Transponder Number</FormLabel>
                    <FormControl>
                      <Input
                        {...field}
                        placeholder="e.g. 123456789"
                        disabled={form.watch("rentTransponder")}
                        onChange={e => {
                          field.onChange(e);
                          if (e.target.value.trim()) form.setValue("rentTransponder", false);
                        }}
                      />
                    </FormControl>
                    <p className="text-xs text-muted-foreground">Number printed on the rider's personal active transponder.</p>
                    <FormMessage />
                  </FormItem>
                )} />

                {transponderRentalEnabled && transponderRentalFee != null && (
                  <>
                    <div className="flex items-center gap-3 text-xs text-muted-foreground">
                      <div className="h-px flex-1 bg-border" />
                      <span className="uppercase tracking-widest font-semibold">or</span>
                      <div className="h-px flex-1 bg-border" />
                    </div>
                    <FormField control={form.control} name="rentTransponder" render={({ field }) => (
                      <FormItem>
                        <div className="flex items-start gap-3 rounded-lg border bg-background px-4 py-3.5">
                          <FormControl>
                            <Checkbox
                              id="rent-transponder-onsite"
                              checked={field.value}
                              disabled={!!form.watch("myLapsTransponderNumber")?.trim()}
                              onCheckedChange={val => {
                                field.onChange(val);
                                if (val) form.setValue("myLapsTransponderNumber", "");
                              }}
                              className="mt-0.5"
                            />
                          </FormControl>
                          <div className="space-y-0.5 leading-none">
                            <label htmlFor="rent-transponder-onsite" className="text-sm font-semibold cursor-pointer">
                              Rent an active transponder — <span className="text-primary">{formatMoney(Number(transponderRentalFee))}</span>
                            </label>
                            <p className="text-xs text-muted-foreground">Rider doesn't have their own transponder.</p>
                          </div>
                        </div>
                      </FormItem>
                    )} />
                  </>
                )}
              </div>
            )}

            {/* ── RFID Sticker ── */}
            {rfidStickerFee != null && (
              <div className="space-y-2">
                <h3 className="font-heading font-bold uppercase tracking-wide text-xs text-muted-foreground border-b pb-1.5">RFID Sticker</h3>
                <FormField control={form.control} name="purchaseRfidSticker" render={({ field }) => (
                  <FormItem>
                    <div className="flex items-start gap-3 rounded-lg border bg-background px-4 py-3.5">
                      <FormControl>
                        <Checkbox
                          id="purchase-rfid-sticker-onsite"
                          checked={field.value}
                          onCheckedChange={field.onChange}
                          className="mt-0.5"
                        />
                      </FormControl>
                      <div className="space-y-0.5 leading-none">
                        <label htmlFor="purchase-rfid-sticker-onsite" className="text-sm font-semibold cursor-pointer">
                          Purchase RFID sticker — <span className="text-primary">{formatMoney(Number(rfidStickerFee))}</span>
                        </label>
                        <p className="text-xs text-muted-foreground">Required for RFID timing. Rider doesn't have one yet.</p>
                      </div>
                    </div>
                  </FormItem>
                )} />
              </div>
            )}

            {/* ── Purchase Options ── */}
            {eventPurchaseOptions.length > 0 && (
              <div className="space-y-3">
                <h3 className="font-heading font-bold uppercase tracking-wide text-xs text-muted-foreground border-b pb-1.5">Add-ons</h3>
                <div className="space-y-2">
                  {eventPurchaseOptions.map(opt => (
                    <FormField
                      key={opt.id}
                      control={form.control}
                      name="selectedPurchaseOptions"
                      render={({ field }) => (
                        <FormItem>
                          <div className="flex items-center gap-3 rounded-lg border bg-background px-4 py-3">
                            <FormControl>
                              <Checkbox
                                id={`onsite-opt-${opt.id}`}
                                checked={field.value.includes(opt.id)}
                                onCheckedChange={checked => {
                                  if (checked) {
                                    field.onChange([...field.value, opt.id]);
                                  } else {
                                    field.onChange(field.value.filter((id: string) => id !== opt.id));
                                  }
                                }}
                              />
                            </FormControl>
                            <label htmlFor={`onsite-opt-${opt.id}`} className="text-sm font-semibold cursor-pointer flex-1 flex items-center justify-between">
                              <span>{opt.name}</span>
                              <span className="text-primary">{formatMoney(Number(opt.amount))}</span>
                            </label>
                          </div>
                        </FormItem>
                      )}
                    />
                  ))}
                </div>
              </div>
            )}

            {/* ── Rider info ── */}
            <div className="space-y-3">
              <h3 className="font-heading font-bold uppercase tracking-wide text-xs text-muted-foreground border-b pb-1.5">Rider Info</h3>
              <div className="grid grid-cols-2 gap-3">
                <FormField control={form.control} name="firstName" render={({ field }) => (
                  <FormItem>
                    <FormLabel>First Name <span className="text-destructive">*</span></FormLabel>
                    <FormControl><Input placeholder="Jake" {...field} /></FormControl>
                    <FormMessage />
                  </FormItem>
                )} />
                <FormField control={form.control} name="lastName" render={({ field }) => (
                  <FormItem>
                    <FormLabel>Last Name <span className="text-destructive">*</span></FormLabel>
                    <FormControl><Input placeholder="Morrison" {...field} /></FormControl>
                    <FormMessage />
                  </FormItem>
                )} />
              </div>
              <div className="grid grid-cols-2 gap-3">
                <FormField control={form.control} name="phone" render={({ field }) => (
                  <FormItem>
                    <FormLabel>Phone</FormLabel>
                    <FormControl><Input placeholder="602-555-0100" {...field} /></FormControl>
                    <FormMessage />
                  </FormItem>
                )} />
                <FormField control={form.control} name="dateOfBirth" render={({ field }) => (
                  <FormItem>
                    <FormLabel>Date of Birth</FormLabel>
                    <FormControl><Input type="date" {...field} /></FormControl>
                    <FormMessage />
                  </FormItem>
                )} />
              </div>
              <FormField control={form.control} name="bibNumber" render={({ field }) => (
                <FormItem>
                  <FormLabel>
                    Preferred #
                    {noDuplicateBibs && <span className="text-destructive ml-1">*</span>}
                  </FormLabel>
                  <FormControl>
                    <div className="relative">
                      <Input placeholder="101" {...field} className={bibCheckState === "taken" ? "border-destructive pr-8" : bibCheckState === "available" ? "border-green-500 pr-8" : ""} />
                      {bibCheckState === "checking" && <Loader2 size={14} className="absolute right-2 top-1/2 -translate-y-1/2 animate-spin text-muted-foreground" />}
                      {bibCheckState === "taken" && <AlertCircle size={14} className="absolute right-2 top-1/2 -translate-y-1/2 text-destructive" />}
                      {bibCheckState === "available" && <Check size={14} className="absolute right-2 top-1/2 -translate-y-1/2 text-green-500" />}
                    </div>
                  </FormControl>
                  {bibCheckState === "taken" && <p className="text-xs text-destructive">#{field.value} is already taken for this event</p>}
                  {bibCheckState === "available" && <p className="text-xs text-green-600">#{field.value} is available</p>}
                  <FormMessage />
                </FormItem>
              )} />
              {requireClubId && (
                <FormField control={form.control} name="clubIdNumber" render={({ field }) => (
                  <FormItem>
                    <FormLabel>Club ID # <span className="text-destructive">*</span></FormLabel>
                    <FormControl><Input placeholder="Club membership number" {...field} /></FormControl>
                    <FormMessage />
                  </FormItem>
                )} />
              )}
              <FormField control={form.control} name="amaNumber" render={({ field }) => (
                <FormItem>
                  <FormLabel>AMA # {(event as any)?.requireAma && <span className="text-destructive">*</span>}</FormLabel>
                  <FormControl><Input placeholder="AMA membership number" {...field} /></FormControl>
                  <FormMessage />
                </FormItem>
              )} />
              <FormField control={form.control} name="bikeBrand" render={({ field }) => (
                <FormItem>
                  <FormLabel>Bike Manufacturer</FormLabel>
                  <div className="grid grid-cols-4 gap-1.5 mt-0.5">
                    {BIKE_BRANDS.map(brand => {
                      const selected = field.value === brand.name;
                      return (
                        <button
                          key={brand.name}
                          type="button"
                          onClick={() => field.onChange(selected ? "" : brand.name)}
                          className="rounded px-1.5 py-2 text-xs font-bold font-heading uppercase tracking-wide transition-all border-2"
                          style={selected
                            ? { backgroundColor: brand.color, color: brand.text, borderColor: brand.color }
                            : { backgroundColor: "transparent", color: "inherit", borderColor: brand.color + "60" }
                          }
                        >
                          {brand.name}
                        </button>
                      );
                    })}
                  </div>
                  <FormMessage />
                </FormItem>
              )} />
              <div className="grid grid-cols-2 gap-3">
                <FormField control={form.control} name="bikeModel" render={({ field }) => (
                  <FormItem>
                    <FormLabel>Bike Model</FormLabel>
                    <FormControl><Input placeholder="450 SX-F" {...field} /></FormControl>
                    <FormMessage />
                  </FormItem>
                )} />
                <FormField control={form.control} name="bikeYear" render={({ field }) => (
                  <FormItem>
                    <FormLabel>Bike Year</FormLabel>
                    <FormControl><Input placeholder="2024" inputMode="numeric" {...field} /></FormControl>
                    <FormMessage />
                  </FormItem>
                )} />
              </div>
              <FormField control={form.control} name="sponsors" render={({ field }) => (
                <FormItem>
                  <FormLabel>Sponsors</FormLabel>
                  <FormControl><Input placeholder="Sponsors (comma separated)" {...field} /></FormControl>
                  <FormMessage />
                </FormItem>
              )} />
            </div>

            {/* ── Address ── */}
            <FormField control={form.control} name="streetAddress" render={({ field }) => (
              <FormItem>
                <FormLabel>Street Address</FormLabel>
                <FormControl><Input placeholder="123 Dirt Track Rd" {...field} /></FormControl>
                <FormMessage />
              </FormItem>
            )} />
            <div className="grid grid-cols-3 gap-3">
              <FormField control={form.control} name="city" render={({ field }) => (
                <FormItem>
                  <FormLabel>City</FormLabel>
                  <FormControl><Input placeholder="Tucson" {...field} /></FormControl>
                  <FormMessage />
                </FormItem>
              )} />
              <FormField control={form.control} name="homeState" render={({ field }) => (
                <FormItem>
                  <FormLabel>State</FormLabel>
                  <FormControl><StateSelect value={field.value} onChange={field.onChange} /></FormControl>
                  <FormMessage />
                </FormItem>
              )} />
              <FormField control={form.control} name="zip" render={({ field }) => (
                <FormItem>
                  <FormLabel>ZIP</FormLabel>
                  <FormControl><Input placeholder="85701" maxLength={10} {...field} /></FormControl>
                  <FormMessage />
                </FormItem>
              )} />
            </div>

            {/* ── Emergency contact ── */}
            <div className="space-y-3">
              <h3 className="font-heading font-bold uppercase tracking-wide text-xs text-muted-foreground border-b pb-1.5">Emergency Contact</h3>
              <div className="grid grid-cols-2 gap-3">
                <FormField control={form.control} name="emergencyContact" render={({ field }) => (
                  <FormItem>
                    <FormLabel>Contact Name</FormLabel>
                    <FormControl><Input placeholder="Jane Morrison" {...field} /></FormControl>
                    <FormMessage />
                  </FormItem>
                )} />
                <FormField control={form.control} name="emergencyPhone" render={({ field }) => (
                  <FormItem>
                    <FormLabel>Contact Phone</FormLabel>
                    <FormControl><Input placeholder="602-555-0200" {...field} /></FormControl>
                    <FormMessage />
                  </FormItem>
                )} />
              </div>
            </div>

            {/* ── Payment (desktop walk-up only) ── */}
            {isDesktop && (
              <div className="space-y-3 rounded-lg border border-green-200 bg-green-50/50 p-4">
                <h3 className="font-heading font-bold uppercase tracking-wide text-xs text-muted-foreground border-b border-green-200 pb-1.5">Payment</h3>
                <div className="grid grid-cols-2 gap-3">
                  <FormField control={form.control} name="paymentMethod" render={({ field }) => (
                    <FormItem>
                      <FormLabel>Method</FormLabel>
                      <Select onValueChange={field.onChange} value={field.value}>
                        <FormControl>
                          <SelectTrigger><SelectValue /></SelectTrigger>
                        </FormControl>
                        <SelectContent>
                          <SelectItem value="cash">Cash</SelectItem>
                          <SelectItem value="waived">Waived</SelectItem>
                          <SelectItem value="other">Other</SelectItem>
                        </SelectContent>
                      </Select>
                      <FormMessage />
                    </FormItem>
                  )} />
                  <FormField control={form.control} name="amountPaid" render={({ field }) => (
                    <FormItem>
                      <FormLabel>Amount Paid ($)</FormLabel>
                      <FormControl>
                        <div className="relative">
                          <DollarSign size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground" />
                          <Input
                            type="number" inputMode="decimal"
                            step="0.01"
                            min="0"
                            placeholder={eventEntryFee ? eventEntryFee.toFixed(2) : "0.00"}
                            className="pl-7"
                            {...field}
                          />
                        </div>
                      </FormControl>
                      <FormMessage />
                    </FormItem>
                  )} />
                </div>
                {eventEntryFee && eventEntryFee > 0 && (
                  <p className="text-xs text-muted-foreground">Entry fee: {formatMoney(eventEntryFee)}</p>
                )}
              </div>
            )}

            {submitError && (
              <div className="bg-destructive/10 border border-destructive/30 text-destructive rounded-md px-3 py-2.5 text-sm flex items-center gap-2">
                <AlertCircle size={15} className="shrink-0" />{submitError}
              </div>
            )}

            <Button type="submit" disabled={submitting || lookupState === "pick" || (riderOptions !== null && selectedRiderId === null) || bibCheckState === "taken" || bibCheckState === "checking"} className="w-full font-heading uppercase tracking-wider h-11">
              {submitting ? <><Loader2 size={16} className="mr-2 animate-spin" /> Registering...</> : "Complete Registration →"}
            </Button>
          </form>
        </Form>
      );
    }

    // ── Registration success, no entry fee ────────────────────────────────
    if (step === "reg-done") {
      return (
        <div className="py-6 space-y-6 text-center">
          <div className="w-16 h-16 rounded-full bg-green-100 flex items-center justify-center mx-auto">
            <CheckCircle2 size={32} className="text-green-600" />
          </div>
          <div>
            <h3 className="text-xl font-heading font-bold uppercase">Registered!</h3>
            <p className="text-muted-foreground mt-1">Rider confirmed and added to check-in.</p>
          </div>
          {regSuccess && <ConfirmationCard reg={regSuccess} />}
          <div className="flex gap-3">
            <Button variant="outline" className="flex-1 font-heading uppercase" onClick={() => {
              form.reset();
              lookupRequestRef.current++;
              setSelectedRiderId(null);
              setRiderOptions(null);
              setLookedUpName("");
              setLookupState("idle");
              setStep("form");
              setRegSuccess(null);
            }}>
              Register Another
            </Button>
            <Button className="flex-1 font-heading uppercase" onClick={() => setIsAddOpen(false)}>Done</Button>
          </div>
        </div>
      );
    }

    // ── Registration saved as pending, payment not yet collected ──────────
    if (step === "pending-done") {
      return (
        <div className="py-6 space-y-6 text-center">
          <div className="w-16 h-16 rounded-full bg-amber-100 flex items-center justify-center mx-auto">
            <CreditCard size={32} className="text-amber-600" />
          </div>
          <div>
            <h3 className="text-xl font-heading font-bold uppercase">Registration Pending</h3>
            <p className="text-muted-foreground mt-1">
              Spot is <strong>not confirmed</strong> until payment is collected. Collect it later with the card button on the rider's row in the registrations list.
            </p>
          </div>
          {regSuccess && (
            <ConfirmationCard
              reg={regSuccess}
              entryFee={eventEntryFee}
              rentalFee={(form.getValues("rentTransponder") && transponderRentalFee) ? transponderRentalFee : 0}
              purchaseOptionsTotal={eventPurchaseOptions.filter(o => form.getValues("selectedPurchaseOptions").includes(o.id)).reduce((s, o) => s + Number(o.amount), 0)}
            />
          )}
          <div className="flex gap-3">
            <Button variant="outline" className="flex-1 font-heading uppercase" onClick={() => {
              form.reset();
              lookupRequestRef.current++;
              setSelectedRiderId(null);
              setRiderOptions(null);
              setLookedUpName("");
              setLookupState("idle");
              setStep("form");
              setRegSuccess(null);
            }}>
              Register Another
            </Button>
            <Button className="flex-1 font-heading uppercase" onClick={() => setIsAddOpen(false)}>Done</Button>
          </div>
        </div>
      );
    }

    // ── Payment prompt ────────────────────────────────────────────────────
    if (step === "pay-prompt") {
      return (
        <div className="py-6 space-y-6">
          <div className="text-center space-y-2">
            <div className="w-16 h-16 rounded-full bg-amber-100 flex items-center justify-center mx-auto">
              <CreditCard size={32} className="text-amber-600" />
            </div>
            <h3 className="text-xl font-heading font-bold uppercase">Payment Required</h3>
            <p className="text-muted-foreground">
              Rider is registered but <strong>not yet confirmed</strong>. Collect payment to secure their spot.
            </p>
          </div>

          {regSuccess && (
            <ConfirmationCard
              reg={regSuccess}
              entryFee={eventEntryFee}
              rentalFee={(form.getValues("rentTransponder") && transponderRentalFee) ? transponderRentalFee : 0}
              purchaseOptionsTotal={eventPurchaseOptions.filter(o => form.getValues("selectedPurchaseOptions").includes(o.id)).reduce((s, o) => s + Number(o.amount), 0)}
            />
          )}

          <div className="border rounded-lg p-4 space-y-3 bg-muted/30">
            <p className="font-medium text-center">Collect payment now?</p>
            <div className="flex gap-3">
              <Button className="flex-1 font-heading uppercase" onClick={() => setStep("pay-method")}>
                Yes, Collect Payment
              </Button>
              <Button variant="outline" className="flex-1 font-heading uppercase" onClick={() => setStep("pending-done")}>
                Save as Pending
              </Button>
            </div>
          </div>
        </div>
      );
    }

    // ── Payment method choice ─────────────────────────────────────────────
    if (step === "pay-method") {
      return (
        <div className="py-6 space-y-6">
          <div className="text-center">
            <h3 className="text-xl font-heading font-bold uppercase">How will the rider pay?</h3>
            {eventEntryFee && (() => {
              const rentalFee = (form.getValues("rentTransponder") && transponderRentalFee) ? transponderRentalFee : 0;
              const selectedOpts = eventPurchaseOptions.filter(o => form.getValues("selectedPurchaseOptions").includes(o.id));
              const purchasesTotal = selectedOpts.reduce((s, o) => s + Number(o.amount), 0);
              const total = eventEntryFee + rentalFee + purchasesTotal;
              const hasExtras = rentalFee > 0 || purchasesTotal > 0;
              return (
                <div className="mt-2 inline-block text-left bg-muted rounded-lg px-4 py-2.5 space-y-1">
                  <div className="flex justify-between gap-8 text-sm">
                    <span className="text-muted-foreground">Entry fee</span>
                    <span className="font-medium">{formatMoney(eventEntryFee)}</span>
                  </div>
                  {rentalFee > 0 && (
                    <div className="flex justify-between gap-8 text-sm">
                      <span className="text-muted-foreground">Transponder rental</span>
                      <span className="font-medium">{formatMoney(rentalFee)}</span>
                    </div>
                  )}
                  {selectedOpts.map(o => (
                    <div key={o.id} className="flex justify-between gap-8 text-sm">
                      <span className="text-muted-foreground">{o.name}</span>
                      <span className="font-medium">{formatMoney(Number(o.amount))}</span>
                    </div>
                  ))}
                  {hasExtras && (
                    <div className="flex justify-between gap-8 text-sm border-t pt-1 mt-0.5">
                      <span className="font-bold">Total</span>
                      <span className="font-bold text-primary">{formatMoney(total)}</span>
                    </div>
                  )}
                </div>
              );
            })()}
          </div>

          <div className={`grid ${isDesktop ? "grid-cols-1" : "grid-cols-2"} gap-4`}>
            <button
              onClick={() => setStep("pay-cash")}
              className="flex flex-col items-center gap-3 rounded-xl border-2 border-border hover:border-primary/50 hover:bg-primary/5 p-6 transition-all group"
            >
              <div className="w-14 h-14 rounded-full bg-green-100 flex items-center justify-center group-hover:bg-green-200 transition-colors">
                <Banknote size={28} className="text-green-700" />
              </div>
              <span className="font-heading font-bold uppercase tracking-wide">Cash</span>
              <span className="text-xs text-muted-foreground text-center">Record amount collected on site</span>
            </button>

            {!isDesktop && (
              <button
                onClick={handleStartCardPayment}
                disabled={submitting}
                className="flex flex-col items-center gap-3 rounded-xl border-2 border-border hover:border-primary/50 hover:bg-primary/5 p-6 transition-all group disabled:opacity-60"
              >
                <div className="w-14 h-14 rounded-full bg-blue-100 flex items-center justify-center group-hover:bg-blue-200 transition-colors">
                  {submitting ? <Loader2 size={28} className="text-blue-700 animate-spin" /> : <CreditCard size={28} className="text-blue-700" />}
                </div>
                <span className="font-heading font-bold uppercase tracking-wide">Card</span>
                <span className="text-xs text-muted-foreground text-center">Stripe checkout via link or QR</span>
              </button>
            )}
          </div>

          {paymentError && (
            <div className="bg-destructive/10 border border-destructive/30 text-destructive rounded-md px-3 py-2.5 text-sm flex items-center gap-2">
              <AlertCircle size={15} className="shrink-0" />{paymentError}
            </div>
          )}

          <Button variant="ghost" size="sm" className="w-full text-muted-foreground" onClick={() => setStep("pay-prompt")}>
            ← Back
          </Button>
        </div>
      );
    }

    // ── Cash payment entry ────────────────────────────────────────────────
    if (step === "pay-cash") {
      return (
        <div className="py-6 space-y-6">
          <div className="text-center">
            <div className="w-14 h-14 rounded-full bg-green-100 flex items-center justify-center mx-auto mb-3">
              <Banknote size={26} className="text-green-700" />
            </div>
            <h3 className="text-xl font-heading font-bold uppercase">Cash Payment</h3>
            <p className="text-muted-foreground mt-1">Enter what the rider hands you; the change to give back shows below.</p>
          </div>

          <div className="space-y-2">
            {eventEntryFee && (() => {
              const rentalFee = (form.getValues("rentTransponder") && transponderRentalFee) ? transponderRentalFee : 0;
              const purchasesTotal = eventPurchaseOptions
                .filter(o => form.getValues("selectedPurchaseOptions").includes(o.id))
                .reduce((s, o) => s + Number(o.amount), 0);
              const total = eventEntryFee + rentalFee + purchasesTotal;
              return (
                <p className="text-xs text-muted-foreground">
                  Entry fee {formatMoney(eventEntryFee)}
                  {rentalFee > 0 ? ` + ${formatMoney(rentalFee)} transponder rental` : ""}
                  {purchasesTotal > 0 ? ` + ${formatMoney(purchasesTotal)} add-ons` : ""}
                  {(rentalFee > 0 || purchasesTotal > 0) ? ` = ${formatMoney(total)} total` : ""}
                </p>
              );
            })()}
          </div>

          <CashTender
            due={parseFloat(cashAmount) || 0}
            busy={submitting}
            error={paymentError}
            onConfirm={handleCashPayment}
            onBack={() => { setPaymentError(null); setStep("pay-method"); }}
          />
        </div>
      );
    }

    // ── Card payment pending (Stripe) — QR code first ────────────────────
    if (step === "pay-card" && pendingCard) {
      return (
        <div className="py-4 space-y-5">
          {/* Header */}
          <div className="text-center space-y-1">
            <h3 className="text-xl font-heading font-bold uppercase">Card Payment</h3>
            <p className="text-muted-foreground text-sm">
              Type the card here, charge it on a card reader, or let the rider pay on their phone.
            </p>
          </div>

          {/* Amount due */}
          <div className="bg-muted rounded-lg px-4 py-3 space-y-1.5">
            <div className="flex items-center justify-between">
              <span className="text-sm text-muted-foreground">Entry Fee</span>
              <span className="text-sm font-medium">{formatMoney(pendingCard.entryFee)}</span>
            </div>
            {pendingCard.rentalFee > 0 && (
              <div className="flex items-center justify-between">
                <span className="text-sm text-muted-foreground">Transponder Rental</span>
                <span className="text-sm font-medium">{formatMoney(pendingCard.rentalFee)}</span>
              </div>
            )}
            {pendingCard.purchaseOptionsTotal > 0 && (
              <div className="flex items-center justify-between">
                <span className="text-sm text-muted-foreground">Add-ons</span>
                <span className="text-sm font-medium">{formatMoney(pendingCard.purchaseOptionsTotal)}</span>
              </div>
            )}
            {pendingCard.serviceFee > 0 && (
              <div className="flex items-center justify-between">
                <span className="text-sm text-muted-foreground">Service fee (RM Roost)</span>
                <span className="text-sm font-medium">{formatMoney(pendingCard.serviceFee)}</span>
              </div>
            )}
            <div className="flex items-center justify-between border-t pt-1.5 mt-1">
              <span className="text-sm font-bold text-muted-foreground uppercase tracking-widest">Total Due</span>
              <span className="font-heading font-bold text-lg">{formatMoney((pendingCard.entryFee + pendingCard.rentalFee + pendingCard.purchaseOptionsTotal + pendingCard.serviceFee))}</span>
            </div>
          </div>

          <CardPaymentPanel
            eventId={eventId}
            amount={pendingCard.entryFee + pendingCard.rentalFee + pendingCard.purchaseOptionsTotal + pendingCard.serviceFee}
            current={pendingCard}
            start={startCardPayment}
            onCancel={() => { setPaymentError(null); setStep("pay-method"); }}
          />

          {paymentError && (
            <div className="bg-destructive/10 border border-destructive/30 text-destructive rounded-md px-3 py-2.5 text-sm flex items-center gap-2">
              <AlertCircle size={15} className="shrink-0" />{paymentError}
            </div>
          )}

          <div className="space-y-2 pt-1">
            {/* Manual verify */}
            <Button className="w-full font-heading uppercase" onClick={handleManualVerifyCard} disabled={submitting}>
              {submitting ? <><Loader2 size={16} className="mr-2 animate-spin" />Checking…</> : "Verify Payment Now"}
            </Button>

            <Button variant="ghost" size="sm" className="w-full text-muted-foreground" onClick={() => { setPaymentError(null); setStep("pay-method"); }}>
              ← Change Method
            </Button>
          </div>
        </div>
      );
    }

    // ── Payment done ──────────────────────────────────────────────────────
    if (step === "pay-done" && paymentDone && regSuccess) {
      return (
        <div className="py-6 space-y-6 text-center">
          <div className="w-16 h-16 rounded-full bg-green-100 flex items-center justify-center mx-auto">
            <CheckCircle2 size={32} className="text-green-600" />
          </div>
          <div>
            <h3 className="text-xl font-heading font-bold uppercase">Payment Recorded!</h3>
            <p className="text-muted-foreground mt-1">Rider is fully registered and paid.</p>
          </div>
          <div className="bg-muted rounded-lg p-4 space-y-3 text-left">
            <div className="flex justify-between">
              <span className="text-xs text-muted-foreground font-bold uppercase tracking-widest">Rider</span>
              <span className="font-heading font-bold">{regSuccess.riderName}</span>
            </div>
            <div className="flex justify-between">
              <span className="text-xs text-muted-foreground font-bold uppercase tracking-widest">Class</span>
              <span className="font-heading font-bold text-primary">{regSuccess.raceClass}</span>
            </div>
            <div className="flex justify-between">
              <span className="text-xs text-muted-foreground font-bold uppercase tracking-widest">Confirmation #</span>
              <span className="font-mono text-sm">REG-{regSuccess.id.toString().padStart(5, "0")}</span>
            </div>
            <div className="flex justify-between border-t pt-3">
              <span className="text-xs text-muted-foreground font-bold uppercase tracking-widest">Paid</span>
              <span className="font-heading font-bold text-green-600">{formatMoney(paymentDone.amount)}</span>
            </div>
            <div className="flex justify-between">
              <span className="text-xs text-muted-foreground font-bold uppercase tracking-widest">Method</span>
              <span className="capitalize font-medium">{paymentDone.method}</span>
            </div>
            {paymentDone.tendered != null && (
              <>
                <div className="flex justify-between">
                  <span className="text-xs text-muted-foreground font-bold uppercase tracking-widest">Tendered</span>
                  <span className="font-medium">{formatMoney(paymentDone.tendered)}</span>
                </div>
                <div className="flex justify-between">
                  <span className="text-xs text-muted-foreground font-bold uppercase tracking-widest">Change given</span>
                  <span className="font-medium">{formatMoney((paymentDone.change ?? 0))}</span>
                </div>
              </>
            )}
          </div>
          <div className="flex gap-3">
            <Button variant="outline" className="flex-1 font-heading uppercase" onClick={() => {
              form.reset();
              setStep("form");
              setRegSuccess(null);
              setPendingCard(null);
              setPaymentDone(null);
              setCashAmount("");
              setSubmitError(null);
              setPaymentError(null);
            }}>
              Register Another
            </Button>
            <Button className="flex-1 font-heading uppercase" onClick={() => setIsAddOpen(false)}>Done</Button>
          </div>
        </div>
      );
    }

    return null;
  }

  // ── Render ────────────────────────────────────────────────────────────────────
  return (
    <div className="p-8 max-w-7xl mx-auto space-y-6">
      {registrationsFromCache && registrationsCachedAt && (
        <CacheStatusBadge cachedAt={registrationsCachedAt} />
      )}
      <div className="flex flex-col sm:flex-row justify-between items-center gap-4">
        <div className="relative w-full max-w-md">
          <Search className="absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground" size={18} />
          <Input
            value={search}
            onChange={e => setSearch(e.target.value)}
            placeholder="Search registrations..."
            className="pl-10"
          />
        </div>

        <div className="flex gap-2 w-full sm:w-auto">
          {voidedCount > 0 && (
            <Button
              variant={showVoided ? "secondary" : "outline"}
              onClick={() => setShowVoided(v => !v)}
              className="font-heading uppercase tracking-wider w-full sm:w-auto"
            >
              {showVoided ? `Hide Voided (${voidedCount})` : `Show Voided (${voidedCount})`}
            </Button>
          )}
          {(registrations?.length ?? 0) > 0 && (
            <Button variant="outline" onClick={handleExport} className="font-heading uppercase tracking-wider w-full sm:w-auto">
              <Download size={16} className="mr-2" /> Export Excel
            </Button>
          )}
          <Dialog open={isAddOpen} onOpenChange={setIsAddOpen}>
            <DialogTrigger asChild>
              <Button className="font-heading uppercase tracking-wider w-full sm:w-auto">
                <Plus size={16} className="mr-2" /> Add Registration
              </Button>
            </DialogTrigger>
            <DialogContent className="max-w-2xl max-h-[90vh] overflow-y-auto">
              <DialogHeader>
                <DialogTitle className="font-heading uppercase text-xl">
                  {step === "form" ? "On-Site Registration" :
                   step === "pay-prompt" ? "Collect Payment" :
                   step === "pay-method" ? "Collect Payment" :
                   step === "pay-cash" ? "Cash Payment" :
                   step === "pay-card" ? "Card Payment" :
                   step === "pay-done" ? "Registration Confirmed!" :
                   step === "pending-done" ? "Registration Pending" :
                   "Registration Complete"}
                </DialogTitle>
              </DialogHeader>
              {renderDialogContent()}
            </DialogContent>
          </Dialog>
        </div>
      </div>

      {/* ── Edit Registration Dialog ─────────────────────────────────────────── */}
      <Dialog open={!!editingReg} onOpenChange={open => { if (!open) setEditingReg(null); }}>
        <DialogContent className="max-w-lg max-h-[90vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle className="font-heading uppercase text-xl">Edit Registration</DialogTitle>
          </DialogHeader>
          <Form {...editForm}>
            <form onSubmit={editForm.handleSubmit(handleEditSave)} className="space-y-4 py-2">
              <div className="space-y-2">
                <h3 className="font-heading font-bold uppercase tracking-wide text-xs text-muted-foreground border-b pb-1.5">Rider Info</h3>
                <p className="text-xs text-muted-foreground bg-muted/40 rounded px-3 py-2 border border-dashed">
                  Updating a rider's info here changes their profile — name and contact info will reflect across check-in, results, and all pages for this event.
                </p>
                <div className="grid grid-cols-2 gap-3">
                  <FormField control={editForm.control} name="firstName" render={({ field }) => (
                    <FormItem>
                      <FormLabel>First Name <span className="text-destructive">*</span></FormLabel>
                      <FormControl><Input {...field} /></FormControl>
                      <FormMessage />
                    </FormItem>
                  )} />
                  <FormField control={editForm.control} name="lastName" render={({ field }) => (
                    <FormItem>
                      <FormLabel>Last Name <span className="text-destructive">*</span></FormLabel>
                      <FormControl><Input {...field} /></FormControl>
                      <FormMessage />
                    </FormItem>
                  )} />
                </div>
                <FormField control={editForm.control} name="email" render={({ field }) => (
                  <FormItem>
                    <FormLabel>Email <span className="text-destructive">*</span></FormLabel>
                    <FormControl><Input type="email" autoComplete="off" {...field} /></FormControl>
                    <FormMessage />
                  </FormItem>
                )} />
                <div className="grid grid-cols-2 gap-3">
                  <FormField control={editForm.control} name="phone" render={({ field }) => (
                    <FormItem>
                      <FormLabel>Phone</FormLabel>
                      <FormControl><Input {...field} /></FormControl>
                      <FormMessage />
                    </FormItem>
                  )} />
                  <FormField control={editForm.control} name="dateOfBirth" render={({ field }) => (
                    <FormItem>
                      <FormLabel>Date of Birth</FormLabel>
                      <FormControl><Input type="date" {...field} /></FormControl>
                      <FormMessage />
                    </FormItem>
                  )} />
                </div>
              </div>
              <div className="space-y-2">
                <h3 className="font-heading font-bold uppercase tracking-wide text-xs text-muted-foreground border-b pb-1.5">Emergency Contact</h3>
                <div className="grid grid-cols-2 gap-3">
                  <FormField control={editForm.control} name="emergencyContact" render={({ field }) => (
                    <FormItem>
                      <FormLabel>Contact Name</FormLabel>
                      <FormControl><Input {...field} /></FormControl>
                      <FormMessage />
                    </FormItem>
                  )} />
                  <FormField control={editForm.control} name="emergencyPhone" render={({ field }) => (
                    <FormItem>
                      <FormLabel>Contact Phone</FormLabel>
                      <FormControl><Input {...field} /></FormControl>
                      <FormMessage />
                    </FormItem>
                  )} />
                </div>
              </div>
              <div className="space-y-2">
                <h3 className="font-heading font-bold uppercase tracking-wide text-xs text-muted-foreground border-b pb-1.5">Race Class</h3>
                <FormField control={editForm.control} name="raceClass" render={({ field }) => (
                  <FormItem>
                    <FormLabel>Class <span className="text-destructive">*</span></FormLabel>
                    <Select onValueChange={field.onChange} value={field.value}>
                      <FormControl>
                        <SelectTrigger><SelectValue placeholder="Select race class" /></SelectTrigger>
                      </FormControl>
                      <SelectContent>
                        {event?.raceClasses?.map(c => <SelectItem key={c} value={c}>{c}</SelectItem>)}
                      </SelectContent>
                    </Select>
                    <FormMessage />
                  </FormItem>
                )} />
              </div>
              <div className="flex gap-3 pt-2">
                <Button type="button" variant="outline" className="flex-1 font-heading uppercase" onClick={() => setEditingReg(null)}>
                  Cancel
                </Button>
                <Button type="submit" disabled={editSaving} className="flex-1 font-heading uppercase">
                  {editSaving ? <><Loader2 size={16} className="mr-2 animate-spin" />Saving...</> : "Save Changes"}
                </Button>
              </div>
            </form>
          </Form>
        </DialogContent>
      </Dialog>

      {/* ── Void confirmation dialog ─────────────────────────────────────────── */}
      <Dialog open={!!confirmVoid} onOpenChange={open => { if (!open) setConfirmVoid(null); }}>
        <DialogContent className="max-w-sm">
          <DialogHeader>
            <DialogTitle className="font-heading uppercase text-lg">Void Registration?</DialogTitle>
          </DialogHeader>
          <div className="py-2 space-y-1 text-sm">
            <p className="text-muted-foreground">This will mark the following registration as void:</p>
            <div className="mt-3 rounded-lg bg-muted px-4 py-3 space-y-1 border">
              <p className="font-bold">{confirmVoid?.riderName}</p>
              <p className="text-muted-foreground text-xs uppercase tracking-wider">{confirmVoid?.raceClass}</p>
              <p className="font-mono text-xs text-muted-foreground">Reg #{confirmVoid?.id}</p>
            </div>
            <p className="text-muted-foreground pt-1">The registration will be hidden by default but can be shown with "Show Voided".</p>
          </div>
          <div className="flex gap-3 pt-2">
            <Button variant="outline" className="flex-1 font-heading uppercase" onClick={() => setConfirmVoid(null)}>
              Cancel
            </Button>
            <Button
              variant="destructive"
              className="flex-1 font-heading uppercase"
              onClick={() => {
                if (confirmVoid) {
                  handleUpdateStatus(confirmVoid.id, 'void');
                  setConfirmVoid(null);
                }
              }}
            >
              Void Registration
            </Button>
          </div>
        </DialogContent>
      </Dialog>

      {issueCount > 0 && (
        <div className="mb-3 flex items-center gap-2 rounded-md border border-destructive/30 bg-destructive/5 px-4 py-2.5 text-sm text-destructive">
          <AlertCircle size={15} className="shrink-0" />
          <span>
            <strong>{issueCount} {issueCount === 1 ? "entry needs" : "entries need"} attention</strong>, shown first: duplicate numbers, invalid transponder or RFID numbers, payments still pending, or a missing acknowledgement.
          </span>
        </div>
      )}

      <Card>
        <div className="rounded-md border">
          <Table>
            <TableHeader className="bg-muted/50">
              <TableRow>
                <TableHead className="w-16">ID</TableHead>
                <TableHead className="font-heading font-bold uppercase tracking-wider">Rider</TableHead>
                <TableHead className="font-heading font-bold uppercase tracking-wider">Class</TableHead>
                <TableHead className="font-heading font-bold uppercase tracking-wider">#</TableHead>
                <TableHead className="font-heading font-bold uppercase tracking-wider">{offeredTags(tags).transponder && offeredTags(tags).rfid ? "Tags" : offeredTags(tags).transponder ? "Transponder" : "RFID"}</TableHead>
                <TableHead className="font-heading font-bold uppercase tracking-wider">Status</TableHead>
                <TableHead className="font-heading font-bold uppercase tracking-wider">Waiver</TableHead>
                <TableHead className="text-right font-heading font-bold uppercase tracking-wider">Actions</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {registrationsOfflineLoading ? (
                <TableRowsSkeleton rows={8} cols={8} />
              ) : sortedRegs.length > 0 ? (
                sortedRegs.map(reg => {
                  const suggested = suggestions.get(reg.id);
                  const effectiveBib = reg.bibNumber || suggested || "";
                  const isDuplicate = effectiveBib ? (bibRiders.get(effectiveBib)?.size ?? 0) > 1 : false;
                  const isSuggested = !reg.bibNumber && !!suggested;
                  const isEditing = editingBibId === reg.id;
                  // An old RFID sticker number in the transponder field is a sticker.
                  const regTag = splitRegistrationTag((reg as any).myLapsTransponderNumber);
                  const transponderVal = regTag.transponder;
                  const transponderIsRental = !!(reg as any).transponderRental;
                  const hasInvalidTransponder = isInvalidAssignedActiveTransponderIdentifier(transponderVal);
                  // Older registrations also stored the transponder as a sticker: don't show it twice.
                  const rawRfid = (reg as any).rfidNumber as string | null;
                  const rfidVal = (rawRfid && rawRfid.trim().toLowerCase() !== transponderVal?.trim().toLowerCase() ? rawRfid : null) ?? regTag.sticker;
                  const hasInvalidRfid = isInvalidRfid(rfidVal);
                  // Show each kind of tag the event uses, or any the rider has anyway.
                  const showTransponder = offeredTags(tags).transponder || !!transponderVal || transponderIsRental;
                  const showRfid = offeredTags(tags).rfid || !!rfidVal;

                  return (
                    <TableRow
                      key={reg.id}
                      className={(issuesById.get(reg.id)?.length ?? 0) > 0 ? "bg-red-50 dark:bg-red-950/20 border-l-4 border-l-destructive" : ""}
                      title={(issuesById.get(reg.id)?.length ?? 0) > 0 ? `Needs attention: ${issuesById.get(reg.id)!.join(", ")}` : undefined}
                    >
                      <TableCell className="text-muted-foreground font-mono">{reg.id}</TableCell>
                      <TableCell>
                        <button
                          onClick={() => setEditingReg({
                            id: reg.id,
                            riderId: reg.riderId,
                            firstName: (reg as any).firstName ?? "",
                            lastName: (reg as any).lastName ?? "",
                            email: (reg as any).email ?? "",
                            phone: (reg as any).phone ?? "",
                            dateOfBirth: (reg as any).dateOfBirth ?? "",
                            emergencyContact: (reg as any).emergencyContact ?? "",
                            emergencyPhone: (reg as any).emergencyPhone ?? "",
                            raceClass: reg.raceClass,
                          })}
                          className="group flex items-center gap-1.5 font-bold hover:text-primary transition-colors text-left"
                          title="Click to edit registration"
                        >
                          {reg.riderName}
                          <Pencil size={12} className="opacity-0 group-hover:opacity-50 transition-opacity shrink-0" />
                        </button>
                        {reg.teamName && <p className="text-xs text-muted-foreground">Team {reg.teamName} (captain)</p>}
                      </TableCell>
                      <TableCell>
                        {editingClassId === reg.id ? (
                          <div className="flex items-center gap-1">
                            <Select
                              value={editClassValue}
                              onValueChange={setEditClassValue}
                            >
                              <SelectTrigger className="h-7 text-xs w-36">
                                <SelectValue />
                              </SelectTrigger>
                              <SelectContent>
                                {(event?.raceClasses ?? []).map(c => (
                                  <SelectItem key={c} value={c} className="text-xs">{c}</SelectItem>
                                ))}
                              </SelectContent>
                            </Select>
                            <Button
                              variant="ghost"
                              size="icon"
                              className="h-7 w-7 text-secondary hover:text-secondary tap-target"
                              onClick={() => handleSaveClass(reg.id)}
                              disabled={classSaving || editClassValue === reg.raceClass}
                              title="Save class change"
                            >
                              {classSaving ? <Loader2 size={13} className="animate-spin" /> : <Check size={13} />}
                            </Button>
                            <Button
                              variant="ghost"
                              size="icon"
                              className="h-7 w-7 text-muted-foreground tap-target"
                              onClick={() => setEditingClassId(null)}
                              title="Cancel"
                            >
                              <X size={13} />
                            </Button>
                          </div>
                        ) : (
                          <button
                            onClick={() => {
                              setEditingClassId(reg.id);
                              setEditClassValue(reg.raceClass);
                            }}
                            className="group flex items-center gap-1.5 bg-secondary/10 text-secondary px-2 py-1 rounded text-xs font-bold uppercase tracking-wider hover:bg-secondary/20 border border-transparent hover:border-secondary/30 transition-colors"
                            title="Click to change class"
                          >
                            {reg.raceClass}
                            <Pencil size={10} className="opacity-0 group-hover:opacity-60 transition-opacity shrink-0" />
                          </button>
                        )}
                      </TableCell>
                      <TableCell>
                        {isEditing ? (
                          <div className="flex items-center gap-1">
                            <Input
                              ref={bibInputRef}
                              value={editBibValue}
                              onChange={e => setEditBibValue(e.target.value)}
                              onKeyDown={e => {
                                if (e.key === "Enter") commitBib(reg.id);
                                if (e.key === "Escape") setEditingBibId(null);
                              }}
                              className="h-7 w-20 font-mono text-sm px-2"
                            />
                            <Button variant="ghost" size="icon" className="h-7 w-7 text-secondary hover:text-secondary tap-target" onClick={() => commitBib(reg.id)} disabled={updateMutation.isPending}>
                              <Check size={14} />
                            </Button>
                            <Button variant="ghost" size="icon" className="h-7 w-7 text-muted-foreground tap-target" onClick={() => setEditingBibId(null)}>
                              <X size={14} />
                            </Button>
                          </div>
                        ) : effectiveBib ? (
                          <button
                            onClick={() => startEditBib(reg.id, reg.bibNumber, suggested)}
                            className={`group flex items-center gap-1.5 font-mono px-2 py-1 rounded border transition-colors hover:border-primary/40 hover:bg-primary/5 ${
                              isDuplicate
                                ? "bg-destructive/10 border-destructive/40 text-destructive"
                                : isSuggested
                                ? "bg-transparent border-dashed border-muted-foreground/30 text-muted-foreground italic"
                                : "bg-muted border-border text-foreground"
                            }`}
                            title={isSuggested ? "Suggested — click to confirm or change" : isDuplicate ? "Duplicate bib number" : "Click to edit"}
                          >
                            {effectiveBib}
                            <Pencil size={10} className="opacity-0 group-hover:opacity-60 transition-opacity" />
                          </button>
                        ) : (
                          <button onClick={() => startEditBib(reg.id, null, undefined)} className="text-muted-foreground/40 hover:text-muted-foreground text-sm italic transition-colors">
                            —
                          </button>
                        )}
                      </TableCell>
                      <TableCell>
                        <div className="flex flex-col gap-0.5">
                        {showTransponder && (
                          hasInvalidTransponder ? (
                            <div className="flex items-center gap-1.5">
                              <span className="font-mono text-sm text-destructive">{transponderVal}</span>
                              <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-xs font-bold bg-destructive/10 text-destructive border border-destructive/20 whitespace-nowrap">
                                <AlertCircle size={10} />
                                Transponder invalid
                              </span>
                            </div>
                          ) : transponderVal ? (
                            <span className="font-mono text-sm">{showRfid && <span className="text-[10px] font-sans font-bold uppercase text-muted-foreground mr-1">TrackR</span>}{transponderVal}</span>
                          ) : transponderIsRental ? (
                            <span className="text-xs text-muted-foreground italic">Rental</span>
                          ) : (
                            <span className="text-muted-foreground/40 text-sm">{showRfid ? "TrackR —" : "—"}</span>
                          )
                        )}
                        {showRfid && (
                          hasInvalidRfid ? (
                            <div className="flex items-center gap-1.5">
                              <span className="font-mono text-sm text-destructive">{rfidVal}</span>
                              <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-xs font-bold bg-destructive/10 text-destructive border border-destructive/20 whitespace-nowrap">
                                <AlertCircle size={10} />
                                RFID invalid
                              </span>
                            </div>
                          ) : rfidVal ? (
                            <span className="font-mono text-sm">{showTransponder && <span className="text-[10px] font-sans font-bold uppercase text-muted-foreground mr-1">RFID</span>}{rfidVal}</span>
                          ) : (
                            <span className="text-muted-foreground/40 text-sm">{showTransponder ? "RFID —" : "—"}</span>
                          )
                        )}
                        </div>
                      </TableCell>
                      <TableCell>
                        <div className="flex items-center gap-1.5 flex-wrap">
                          <span className={`px-2 py-1 rounded text-xs font-bold uppercase tracking-wider border ${
                            reg.status === 'confirmed' ? 'bg-secondary/10 text-secondary border-secondary/20' :
                            reg.status === 'pending' ? 'bg-amber-500/10 text-amber-600 border-amber-500/20' :
                            'bg-muted text-muted-foreground border-border'
                          }`}>
                            {reg.status === 'pending' ? 'Pending Payment' : reg.status}
                          </span>
                          {(reg as any).paymentStatus === 'paid' && (
                            <span className="px-1.5 py-0.5 rounded text-xs font-bold uppercase tracking-wider bg-green-500/10 text-green-600 border border-green-500/20">
                              Paid
                            </span>
                          )}
                        </div>
                      </TableCell>
                      <TableCell>
                        {(() => {
                          const waiverAcknowledgedAt = (reg as any).waiverAcknowledgedAt as string | null;
                          const requireWaiver = !!(event as any)?.requireWaiver;
                          if (waiverAcknowledgedAt) {
                            const ts = format(new Date(waiverAcknowledgedAt), "MMM d, yyyy h:mm a");
                            return (
                              <span
                                className="inline-flex items-center gap-1 px-2 py-1 rounded text-xs font-bold bg-green-500/10 text-green-700 border border-green-500/20 cursor-default"
                                title={`Accepted ${ts}`}
                              >
                                <ShieldCheck size={13} />
                                Accepted
                              </span>
                            );
                          }
                          if (requireWaiver) {
                            return (
                              <span className="inline-flex items-center gap-1 px-2 py-1 rounded text-xs font-bold bg-destructive/10 text-destructive border border-destructive/20">
                                <ShieldAlert size={13} />
                                Missing
                              </span>
                            );
                          }
                          return (
                            <span className="inline-flex items-center gap-1 px-2 py-1 rounded text-xs font-bold bg-amber-500/10 text-amber-600 border border-amber-500/20">
                              <Minus size={13} />
                              N/A
                            </span>
                          );
                        })()}
                      </TableCell>
                      <TableCell className="text-right">
                        {reg.status === 'pending' && eventEntryFee && canTakePayments && (
                          <Button variant="ghost" size="icon" title="Collect payment" aria-label="Collect payment" onClick={() => openCollectPayment(reg)} className="text-primary hover:text-primary hover:bg-primary/10">
                            <CreditCard size={18} />
                          </Button>
                        )}
                        {reg.status !== 'confirmed' && (
                          <Button variant="ghost" size="icon" title="Confirm this registration" aria-label="Confirm this registration" onClick={() => handleUpdateStatus(reg.id, 'confirmed')} className="text-secondary hover:text-secondary hover:bg-secondary/10">
                            <Check size={18} />
                          </Button>
                        )}
                        {reg.status !== 'void' && (
                          <Button
                            variant="ghost"
                            size="icon"
                            onClick={() => setConfirmVoid({ id: reg.id, riderName: reg.riderName, raceClass: reg.raceClass })}
                            className="text-destructive hover:text-destructive hover:bg-destructive/10"
                            title="Void this registration"
                          >
                            <X size={18} />
                          </Button>
                        )}
                      </TableCell>
                    </TableRow>
                  );
                })
              ) : (
                <TableRow>
                  <TableCell colSpan={8} className="text-center py-12">
                    {search.trim() ? (
                      <>
                        <p className="font-medium">No entries match "{search.trim()}"</p>
                        <p className="text-sm text-muted-foreground mt-1">Search by rider name or number.</p>
                        <Button variant="outline" size="sm" className="mt-4" onClick={() => setSearch("")}>Clear search</Button>
                      </>
                    ) : (
                      <>
                        <p className="font-medium">No registrations yet</p>
                        <p className="text-sm text-muted-foreground mt-1">Riders who sign up online appear here. Add a walk-up rider with Add Registration.</p>
                      </>
                    )}
                  </TableCell>
                </TableRow>
              )}
            </TableBody>
          </Table>
        </div>
      </Card>
    </div>
  );
}

// ── Small helper component ────────────────────────────────────────────────────
function ConfirmationCard({ reg, entryFee, rentalFee, purchaseOptionsTotal }: { reg: { id: number; riderName: string; raceClass: string }; entryFee?: number | null; rentalFee?: number | null; purchaseOptionsTotal?: number | null }) {
  const hasRental = rentalFee != null && rentalFee > 0;
  const hasPurchases = purchaseOptionsTotal != null && purchaseOptionsTotal > 0;
  const total = (entryFee ?? 0) + (hasRental ? (rentalFee ?? 0) : 0) + (hasPurchases ? (purchaseOptionsTotal ?? 0) : 0);
  const hasExtras = hasRental || hasPurchases;
  return (
    <div className="bg-muted rounded-lg p-4 space-y-2 text-left text-sm">
      <div className="flex justify-between">
        <span className="text-muted-foreground font-bold uppercase tracking-widest text-xs">Rider</span>
        <span className="font-heading font-bold">{reg.riderName}</span>
      </div>
      <div className="flex justify-between">
        <span className="text-muted-foreground font-bold uppercase tracking-widest text-xs">Class</span>
        <span className="font-heading font-bold text-primary">{reg.raceClass}</span>
      </div>
      <div className="flex justify-between">
        <span className="text-muted-foreground font-bold uppercase tracking-widest text-xs">Confirmation #</span>
        <span className="font-mono">REG-{reg.id.toString().padStart(5, "0")}</span>
      </div>
      {entryFee != null && entryFee > 0 && (
        <div className="border-t pt-2 mt-1 space-y-1.5">
          <div className="flex justify-between">
            <span className="text-muted-foreground font-bold uppercase tracking-widest text-xs">Entry Fee</span>
            <span className="font-heading font-bold">{formatMoney(entryFee)}</span>
          </div>
          {hasRental && (
            <div className="flex justify-between">
              <span className="text-muted-foreground font-bold uppercase tracking-widest text-xs">Transponder Rental</span>
              <span className="font-heading font-bold">{formatMoney((rentalFee as number))}</span>
            </div>
          )}
          {hasPurchases && (
            <div className="flex justify-between">
              <span className="text-muted-foreground font-bold uppercase tracking-widest text-xs">Add-ons</span>
              <span className="font-heading font-bold">{formatMoney((purchaseOptionsTotal as number))}</span>
            </div>
          )}
          {hasExtras && (
            <div className="flex justify-between border-t pt-1.5">
              <span className="text-muted-foreground font-bold uppercase tracking-widest text-xs">Total Due</span>
              <span className="font-heading font-bold text-primary">{formatMoney(total)}</span>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
