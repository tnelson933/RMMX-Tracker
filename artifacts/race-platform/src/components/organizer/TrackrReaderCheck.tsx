import { useQuery } from "@tanstack/react-query";
import { BadgeCheck, CloudOff, ShieldAlert, Loader2 } from "lucide-react";

/**
 * Desktop Reader Setup: the one-time RM TrackR registry check of a connected
 * reader. The local server answers from this computer's registry (a verified
 * reader keeps working offline) or asks RM Roost once when online.
 */
type State = "verified" | "not_registered" | "offline";

export function TrackrReaderCheck({ machineId, where }: { machineId: string; where?: string }) {
  const { data, isLoading } = useQuery<{ state: State }>({
    queryKey: ["trackr-reader-check", machineId],
    queryFn: async () => {
      const q = new URLSearchParams({ machineId, ...(where ? { where } : {}) });
      const res = await fetch(`/api/trackr-registry/reader-check?${q}`, { credentials: "include" });
      if (!res.ok) throw new Error("check failed");
      return res.json();
    },
    // Verified is final; otherwise look again every minute (RM may register it).
    refetchInterval: (query) => (query.state.data?.state === "verified" ? false : 60_000),
    staleTime: 30_000,
  });
  if (isLoading) {
    return <p className="text-xs text-muted-foreground flex items-center gap-1"><Loader2 size={12} className="animate-spin" /> Checking with RM Roost…</p>;
  }
  if (data?.state === "verified") {
    return <p className="text-xs font-semibold text-emerald-700 flex items-center gap-1"><BadgeCheck size={13} /> Verified RM TrackR reader</p>;
  }
  if (data?.state === "not_registered") {
    return (
      <p className="text-xs font-semibold text-red-700 flex items-start gap-1">
        <ShieldAlert size={13} className="mt-px shrink-0" />
        This reader isn't registered yet, so its reads aren't timed. Rocky Mountain ATV/MC has been told and will contact you.
      </p>
    );
  }
  return (
    <p className="text-xs text-amber-800 flex items-start gap-1">
      <CloudOff size={13} className="mt-px shrink-0" />
      Not verified yet: connect this computer to the internet once so RM Roost can check this reader.
    </p>
  );
}
