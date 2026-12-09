import { localDateString } from "@/lib/eventDates";
import { activateOnKey } from "@/lib/activateOnKey";
import { useState, useEffect, useRef, useCallback } from "react";
import { useAuth } from "@/contexts/AuthContext";
import { useLocation } from "wouter";
import { useListClubs } from "@workspace/api-client-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { useToast } from "@/hooks/use-toast";
import {
  Play,
  Square,
  Plus,
  Timer,
  Trash2,
  Wifi,
  WifiOff,
  Trophy,
  Clock,
  Tag,
  ChevronDown,
  ChevronUp,
  ChevronRight,
  LayoutList,
  Activity,
  Monitor,
} from "lucide-react";
import { PracticeClock, usePracticeTimeLeft } from "@/components/PracticeClock";
import { responseErrorMessage, errorText } from "@/lib/friendlyErrors";

function formatMs(ms: number | null | undefined): string {
  if (!ms || ms <= 0) return "—";
  const totalSec = Math.floor(ms / 1000);
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  const dec = Math.floor((ms % 1000) / 10);
  return `${mins}:${String(secs).padStart(2, "0")}.${String(dec).padStart(2, "0")}`;
}

type PracticeSession = {
  id: number;
  name: string;
  status: "idle" | "active" | "ended";
  debounceMs: number;
  venueName: string | null;
  startedAt: string | null;
  endedAt: string | null;
  createdAt: string;
  /** Countdown length (null: no timer). */
  durationMs?: number | null;
  /** Time left when the server sent this (the race clock ends the session at 0). */
  timeRemainingMs?: number | null;
};

type PracticeRiderRow = {
  rfidNumber: string;
  riderId: number | null;
  riderName: string | null;
  bibNumber: string | null;
  lapCount: number;
  bestLapMs: number | null;
  lastLapMs: number | null;
  lastCrossingTime: string;
  laps: { lapNumber: number; lapTimeMs: number | null; crossingTime: string }[];
  /** Sector times per timed lap (track with split readers only). */
  sectorLaps?: Array<{ lapNumber: number; sectorsMs: Array<number | null>; complete: boolean }>;
  bestSectors?: Array<number | null>;
};

type LiveBoard = {
  session: PracticeSession;
  riders: PracticeRiderRow[];
  /** "Finish → Whoops", … — empty when the track has no split readers. */
  sectorNames?: string[];
};

export default function StandalonePractice() {
  const { user } = useAuth();
  const { toast } = useToast();
  const [, setLocation] = useLocation();
  const isSuperAdmin = user?.role === "super_admin";

  const [sessions, setSessions] = useState<PracticeSession[]>([]);
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [liveBoard, setLiveBoard] = useState<LiveBoard | null>(null);
  const [sseConnected, setSseConnected] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [newName, setNewName] = useState("");
  const [creating, setCreating] = useState(false);
  const creatingRef = useRef(false);
  const [showNewForm, setShowNewForm] = useState(false);
  const [selectedClubId, setSelectedClubId] = useState<number | "">("");
  const [expandedRfids, setExpandedRfids] = useState<Set<string>>(new Set());
  const [mobilePanel, setMobilePanel] = useState<"sidebar" | "board">("board");
  const [expandedDates, setExpandedDates] = useState<Set<string>>(() => new Set([localDateString()]));
  const [tracks, setTracks] = useState<{ id: number; name: string }[]>([]);
  const [selectedVenue, setSelectedVenue] = useState("");
  const [newDurationMin, setNewDurationMin] = useState("");
  const esRef = useRef<EventSource | null>(null);
  // The active session seen on the last poll: follow a newly started session,
  // but let the organizer stay on an ended one they chose to review.
  const lastActiveIdRef = useRef<number | null>(null);
  const [sessionsLoaded, setSessionsLoaded] = useState(false);
  // Board data arrives over SSE; until the first message, don't claim "no crossings".
  const [boardLoaded, setBoardLoaded] = useState(false);

  const { data: clubs = [] } = useListClubs({ query: { enabled: isSuperAdmin } as any });

  const loadSessions = useCallback(async () => {
    try {
      const res = await fetch("/api/practice", { credentials: "include" });
      if (!res.ok) {
        setLoadError(`Server error (${res.status}) — check your connection and refresh.`);
        return;
      }
      const data: PracticeSession[] = await res.json();
      setLoadError(null);
      setSessions(data);
      setSessionsLoaded(true);
      const active = data.find((s: PracticeSession) => s.status === "active");
      const newlyActive = active && active.id !== lastActiveIdRef.current ? active : null;
      lastActiveIdRef.current = active?.id ?? null;
      setSelectedId(prev => {
        if (!prev && data.length > 0) {
          return (active ?? data[0]).id;
        }
        // Jump to a session only when it has just gone live.
        if (newlyActive) return newlyActive.id;
        return prev;
      });
    } catch {
      setLoadError("Could not reach the server — check your connection and refresh.");
    }
  }, []);

  useEffect(() => {
    loadSessions();
    const interval = setInterval(loadSessions, 10_000);
    return () => clearInterval(interval);
  }, []);

  // Load track library for picker
  useEffect(() => {
    fetch("/api/tracks", { credentials: "include" })
      .then(r => r.ok ? r.json() : [])
      .then(setTracks)
      .catch(() => {});
  }, []);

  // SSE connection for selected session
  useEffect(() => {
    esRef.current?.close();
    esRef.current = null;
    setSseConnected(false);
    setLiveBoard(null);
    setBoardLoaded(false);

    if (!selectedId) return;

    const es = new EventSource(`/api/practice/${selectedId}/live`, { withCredentials: true });
    esRef.current = es;

    es.onopen = () => setSseConnected(true);
    es.onerror = () => setSseConnected(false);
    es.onmessage = (e) => {
      try {
        const data: LiveBoard = JSON.parse(e.data);
        setLiveBoard(data);
        setBoardLoaded(true);
        setSseConnected(true);
        setSessions(prev =>
          prev.map(s => s.id === data.session.id ? data.session : s)
        );
      } catch { /* ignore */ }
    };

    return () => {
      es.close();
      esRef.current = null;
    };
  }, [selectedId]);

  async function createSession() {
    // Same guards as the Create button, so Enter can't bypass them or double-submit.
    if (creating || creatingRef.current) return;
    if (!newName.trim()) return;
    if (!selectedVenue.trim()) {
      toast({ title: "Select a venue first", variant: "destructive" });
      return;
    }
    if (isSuperAdmin && !selectedClubId) {
      toast({ title: "Select a club first", variant: "destructive" });
      return;
    }
    creatingRef.current = true;
    setCreating(true);
    try {
      const res = await fetch("/api/practice", {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: newName.trim(),
          ...(selectedVenue ? { venueName: selectedVenue } : {}),
          ...(newDurationMin.trim() ? { durationMinutes: Number(newDurationMin) } : {}),
          ...(isSuperAdmin && selectedClubId ? { clubId: selectedClubId } : {}),
        }),
      });
      if (!res.ok) {
        const body = await res.json().catch(() => null);
        throw new Error(responseErrorMessage(res.status, body));
      }
      const session: PracticeSession = await res.json();
      setSessions(prev => [session, ...prev]);
      lastActiveIdRef.current = session.id;
      setSelectedId(session.id);
      // The server ended the club's other live session: refresh the list.
      void loadSessions();
      setNewName("");
      setNewDurationMin("");
      setShowNewForm(false);
      setMobilePanel("board");
      toast({ title: "Practice session created" });
    } catch (err) {
      toast({
        title: "Couldn't create session",
        description: err instanceof Error && err.message ? err.message : undefined,
        variant: "destructive",
      });
    } finally {
      creatingRef.current = false;
      setCreating(false);
    }
  }

  async function patchSession(id: number, body: object) {
    const res = await fetch(`/api/practice/${id}`, {
      method: "PATCH",
      credentials: "include",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      const body = await res.json().catch(() => null);
      throw new Error(responseErrorMessage(res.status, body));
    }
    const session: PracticeSession = await res.json();
    setSessions(prev => prev.map(s => s.id === id ? session : s));
    return session;
  }

  async function startSession(id: number) {
    try {
      await patchSession(id, { status: "active" });
      toast({ title: "Practice session started" });
    } catch (err) {
      toast({ title: "Couldn't start session", description: errorText(err), variant: "destructive" });
    }
  }

  // A new tab on the website; the desktop app opens no extra windows, so the screen replaces this page there.
  function openTvScreen(id: number) {
    const path = `/practice/${id}/display`;
    if ((window as any).electronAPI) setLocation(path);
    else window.open(`${import.meta.env.BASE_URL.replace(/\/$/, "")}${path}`, "_blank", "noopener");
  }

  async function addFiveMinutes(s: PracticeSession) {
    try {
      await patchSession(s.id, { durationMinutes: Math.round(((s.durationMs ?? 0) + 5 * 60_000) / 60_000) });
      toast({ title: "5 minutes added" });
    } catch (err) {
      toast({ title: "Couldn't change the timer", description: errorText(err), variant: "destructive" });
    }
  }

  async function endSession(id: number) {
    try {
      await patchSession(id, { status: "ended" });
      toast({ title: "Practice session ended" });
    } catch (err) {
      toast({ title: "Couldn't end session", description: errorText(err), variant: "destructive" });
    }
  }

  async function deleteSession(id: number) {
    try {
      const res = await fetch(`/api/practice/${id}`, { method: "DELETE", credentials: "include" });
      if (!res.ok) throw new Error();
      setSessions(prev => prev.filter(s => s.id !== id));
      if (selectedId === id) {
        const remaining = sessions.filter(s => s.id !== id);
        setSelectedId(remaining[0]?.id ?? null);
      }
      toast({ title: "Session deleted" });
    } catch (err) {
      toast({ title: "Couldn't delete session", description: errorText(err), variant: "destructive" });
    }
  }

  function toggleExpand(rfid: string) {
    setExpandedRfids(prev => {
      const next = new Set(prev);
      if (next.has(rfid)) next.delete(rfid);
      else next.add(rfid);
      return next;
    });
  }

  function selectSession(id: number) {
    setSelectedId(id);
    setMobilePanel("board");
  }

  const selectedSession = sessions.find(s => s.id === selectedId);
  const timeLeft = usePracticeTimeLeft(selectedSession);
  const riders: PracticeRiderRow[] = liveBoard?.riders ?? [];

  function statusBadgeProps(status: string) {
    if (status === "active") return { className: "border-primary text-primary bg-primary/10", label: "LIVE" };
    if (status === "ended") return { className: "border-muted-foreground/30 text-muted-foreground", label: "Ended" };
    return { className: "border-muted-foreground/30 text-muted-foreground", label: "Ready" };
  }

  return (
    <div className="flex flex-col h-full overflow-hidden">
      {/* Mobile panel toggle — only visible below md */}
      <div className="md:hidden flex shrink-0 border-b border-border bg-sidebar">
        <button
          className={`flex-1 flex items-center justify-center gap-2 py-3 text-xs font-heading uppercase tracking-wider transition-colors ${
            mobilePanel === "sidebar"
              ? "text-primary border-b-2 border-primary"
              : "text-sidebar-foreground/60 hover:text-sidebar-foreground"
          }`}
          onClick={() => setMobilePanel("sidebar")}
        >
          <LayoutList size={14} />
          Sessions
          {sessions.length > 0 && (
            <span className="ml-0.5 text-[10px] bg-sidebar-accent/60 px-1.5 py-0.5 rounded-full">
              {sessions.length}
            </span>
          )}
        </button>
        <button
          className={`flex-1 flex items-center justify-center gap-2 py-3 text-xs font-heading uppercase tracking-wider transition-colors ${
            mobilePanel === "board"
              ? "text-primary border-b-2 border-primary"
              : "text-sidebar-foreground/60 hover:text-sidebar-foreground"
          }`}
          onClick={() => setMobilePanel("board")}
        >
          <Activity size={14} />
          Live Board
          {selectedSession?.status === "active" && (
            <span className="w-1.5 h-1.5 rounded-full bg-primary animate-pulse ml-0.5" />
          )}
        </button>
      </div>

      {/* Main split layout */}
      <div className="flex-1 flex overflow-hidden">
        {/* Left panel — session management */}
        <div className={`${mobilePanel === "board" ? "hidden" : "flex"} md:flex w-full md:w-56 lg:w-72 shrink-0 border-r border-border bg-sidebar flex-col`}>
          <div className="px-4 py-4 border-b border-sidebar-border">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <Timer size={16} className="text-white" />
                <span className="font-heading font-bold uppercase tracking-wider text-white text-sm">
                  Practice Sessions
                </span>
              </div>
              <Button
                size="icon"
                variant="ghost"
                className="h-7 w-7 text-sidebar-foreground/60 hover:text-white hover:bg-sidebar-accent tap-target"
                onClick={() => setShowNewForm(v => !v)}
                title="New session"
              >
                <Plus size={14} />
              </Button>
            </div>

            {showNewForm && (
              <div className="mt-3 space-y-2">
                {isSuperAdmin && (
                  <select
                    value={selectedClubId}
                    onChange={e => setSelectedClubId(e.target.value ? Number(e.target.value) : "")}
                    className="h-8 w-full text-sm bg-sidebar-accent border border-sidebar-border text-white rounded-md px-2 focus:outline-none focus:ring-1 focus:ring-primary"
                  >
                    <option value="">Select club…</option>
                    {clubs.map((c: any) => (
                      <option key={c.id} value={c.id}>{c.name}</option>
                    ))}
                  </select>
                )}
                <Input
                  value={newName}
                  onChange={e => setNewName(e.target.value)}
                  onKeyDown={e => { if (e.key === "Enter") createSession(); if (e.key === "Escape") setShowNewForm(false); }}
                  placeholder="Session name…"
                  className="h-8 text-sm bg-sidebar-accent border-sidebar-border text-white placeholder:text-sidebar-foreground/40 w-full"
                  autoFocus
                />
                {tracks.length > 0 ? (
                  <select
                    value={selectedVenue}
                    onChange={e => setSelectedVenue(e.target.value)}
                    className="h-8 w-full text-sm bg-sidebar-accent border border-sidebar-border text-white rounded-md px-2 focus:outline-none focus:ring-1 focus:ring-primary"
                  >
                    <option value="">Select track… (required)</option>
                    {tracks.map(t => (
                      <option key={t.id} value={t.name}>{t.name}</option>
                    ))}
                  </select>
                ) : (
                  <Input
                    value={selectedVenue}
                    onChange={e => setSelectedVenue(e.target.value)}
                    placeholder="Track name (required)…"
                    className="h-8 text-sm bg-sidebar-accent border-sidebar-border text-white placeholder:text-sidebar-foreground/40 w-full"
                  />
                )}
                <label className="block text-xs text-sidebar-foreground/70">
                  Practice length in minutes (optional)
                  <Input
                    type="number"
                    min={1}
                    max={240}
                    inputMode="numeric"
                    value={newDurationMin}
                    onChange={e => setNewDurationMin(e.target.value)}
                    placeholder="No timer"
                    className="mt-1 h-8 text-sm bg-sidebar-accent border-sidebar-border text-white placeholder:text-sidebar-foreground/40 w-full"
                  />
                  <span className="mt-1 block text-sidebar-foreground/50">When time runs out, the practice ends by itself.</span>
                </label>
                <Button
                  size="sm"
                  className="h-8 w-full font-heading uppercase text-xs"
                  onClick={createSession}
                  disabled={creating || !newName.trim() || !selectedVenue.trim() || (isSuperAdmin && !selectedClubId)}
                >
                  Add
                </Button>
              </div>
            )}
          </div>

          <div className="flex-1 overflow-y-auto">
            {loadError && (
              <div className="mx-3 mt-3 rounded-md bg-destructive/10 border border-destructive/20 px-3 py-2 text-xs text-destructive">
                {loadError}
              </div>
            )}
            {!loadError && !sessionsLoaded && (
              <div className="p-4 text-sm text-white/60">Loading sessions…</div>
            )}
            {!loadError && sessionsLoaded && sessions.length === 0 && (
              <div className="p-6 text-center text-sidebar-foreground/40 text-sm">
                No sessions yet.
                <br />
                <button
                  className="text-white underline mt-1 hover:text-white/80 text-xs"
                  onClick={() => setShowNewForm(true)}
                >
                  Create one
                </button>
              </div>
            )}
            {(() => {
              const today = localDateString();
              const yesterday = localDateString(new Date(Date.now() - 86400000));
              const groups: Map<string, PracticeSession[]> = new Map();
              for (const s of sessions) {
                // Group by the organizer's local day, not the UTC date.
                const key = localDateString(new Date(s.createdAt));
                if (!groups.has(key)) groups.set(key, []);
                groups.get(key)!.push(s);
              }
              const sortedKeys = [...groups.keys()].sort((a, b) => b.localeCompare(a));
              return sortedKeys.map(dateKey => {
                const daySessions = groups.get(dateKey)!;
                const hasActive = daySessions.some(s => s.status === "active");
                const hasSelected = daySessions.some(s => s.id === selectedId);
                const isOpen = expandedDates.has(dateKey) || hasActive || hasSelected;
                const label = dateKey === today ? "Today" : dateKey === yesterday ? "Yesterday"
                  : new Date(dateKey + "T12:00:00").toLocaleDateString([], { month: "short", day: "numeric", year: "numeric" });
                return (
                  <div key={dateKey}>
                    <button
                      className="w-full flex items-center justify-between px-4 py-2 bg-sidebar-accent/20 hover:bg-sidebar-accent/40 transition-colors border-b border-sidebar-border/40 group"
                      onClick={() => setExpandedDates(prev => {
                        const next = new Set(prev);
                        if (isOpen) next.delete(dateKey); else next.add(dateKey);
                        return next;
                      })}
                    >
                      <div className="flex items-center gap-2">
                        {isOpen
                          ? <ChevronDown size={14} className="text-sidebar-foreground/50 shrink-0" />
                          : <ChevronRight size={14} className="text-sidebar-foreground/50 shrink-0" />}
                        <span className="text-xs font-bold uppercase tracking-wider text-sidebar-foreground/70">{label}</span>
                      </div>
                      <div className="flex items-center gap-1.5">
                        {hasActive && <span className="w-1.5 h-1.5 rounded-full bg-primary animate-pulse" />}
                        <span className="text-xs text-sidebar-foreground/40">{daySessions.length}</span>
                      </div>
                    </button>
                    {isOpen && daySessions.map(s => {
                      const bp = statusBadgeProps(s.status);
                      const isSelected = s.id === selectedId;
                      return (
                        <div role="button" tabIndex={0} onKeyDown={activateOnKey}
                          key={s.id}
                          className={`px-4 py-3 border-b border-sidebar-border/30 cursor-pointer hover:bg-sidebar-accent/30 transition-colors ${
                            isSelected ? "bg-sidebar-accent/40 border-l-2 border-l-primary" : "pl-[1.125rem]"
                          }`}
                          onClick={() => selectSession(s.id)}
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span className={`font-medium text-sm truncate ${isSelected ? "text-white" : "text-sidebar-foreground/80"}`}>
                              {s.name}
                            </span>
                            <Badge variant="outline" className={`text-xs shrink-0 font-bold ${bp.className}`}>
                              {bp.label}
                            </Badge>
                          </div>
                          <div className="text-xs text-sidebar-foreground/40 mt-0.5">
                            {s.startedAt
                              ? new Date(s.startedAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
                              : "Not started"}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                );
              });
            })()}
          </div>
        </div>

        {/* Right panel — live timing board */}
        <div className={`${mobilePanel === "sidebar" ? "hidden" : "flex"} md:flex flex-1 flex-col overflow-hidden`}>
          {/* Session header */}
          {selectedSession ? (
            <>
              <div className="bg-sidebar border-b border-sidebar-border px-4 md:px-6 py-3 flex items-center justify-between gap-3 shrink-0 flex-wrap">
                <div className="min-w-0">
                  <div className="flex items-center gap-2 flex-wrap">
                    <span className="font-heading font-bold uppercase tracking-wider text-white text-base md:text-lg truncate">
                      {selectedSession.name}
                    </span>
                    {selectedSession.status === "active" && (
                      <div className="flex items-center gap-1.5 shrink-0">
                        <span className="w-2 h-2 rounded-full bg-primary animate-pulse" />
                        <span className="text-xs text-primary font-bold uppercase tracking-widest">Live</span>
                        {sseConnected
                          ? <Wifi size={12} className="text-primary" />
                          : <WifiOff size={12} className="text-sidebar-foreground/40" />}
                      </div>
                    )}
                  </div>
                  {selectedSession.venueName && (
                    <div className="text-xs text-sidebar-foreground/60 mt-0.5 flex items-center gap-1">
                      <Tag size={10} />
                      {selectedSession.venueName}
                    </div>
                  )}
                  {selectedSession.startedAt && (
                    <div className="text-xs text-sidebar-foreground/50 mt-0.5">
                      Started {new Date(selectedSession.startedAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}
                    </div>
                  )}
                </div>

                <div className="flex items-center gap-2 shrink-0 flex-wrap">
                  {selectedSession.status === "active" && timeLeft != null && (
                    <div className="text-right mr-1">
                      <div className="text-[10px] uppercase tracking-widest text-sidebar-foreground/60">Time left</div>
                      <PracticeClock msLeft={timeLeft} className="text-2xl font-bold text-white" />
                    </div>
                  )}
                  {selectedSession.status === "active" && selectedSession.durationMs != null && (
                    <Button variant="outline" size="sm" className="h-10 text-xs bg-transparent border-white/40 text-white hover:bg-white/10 hover:text-white" onClick={() => addFiveMinutes(selectedSession)}>
                      +5 min
                    </Button>
                  )}
                  <Button
                    variant="outline"
                    size="sm"
                    className="h-10 text-xs bg-transparent border-white/40 text-white hover:bg-white/10 hover:text-white"
                    onClick={() => openTvScreen(selectedSession.id)}
                    title="Open a full-screen board for a TV or second screen"
                  >
                    <Monitor size={14} className="mr-1.5" /> TV screen
                  </Button>
                  {selectedSession.status === "active" && (
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => endSession(selectedSession.id)}
                      className="font-heading uppercase tracking-wider border-red-500/50 text-red-400 hover:bg-red-500/10 hover:text-red-300 h-10 min-w-[7rem] text-xs"
                    >
                      <Square size={14} className="mr-1.5" /> End Session
                    </Button>
                  )}
                  {selectedSession.status !== "active" && (
                    <Button
                      variant="ghost"
                      size="icon"
                      className="h-10 w-10 text-muted-foreground hover:text-destructive shrink-0"
                      onClick={() => deleteSession(selectedSession.id)}
                      title="Delete session"
                    >
                      <Trash2 size={15} />
                    </Button>
                  )}
                </div>
              </div>

              {/* Board */}
              <div className="flex-1 overflow-y-auto p-4 md:p-6">
                {riders.length === 0 && !boardLoaded && (
                  <div className="flex items-center justify-center h-full text-sm text-muted-foreground">
                    {sseConnected ? "Loading laps…" : "Connecting to live timing…"}
                  </div>
                )}
                {riders.length === 0 && boardLoaded && (
                  <div className="flex flex-col items-center justify-center h-full gap-4 text-center">
                    <div className="w-20 h-20 rounded-full bg-primary/10 border border-primary/20 flex items-center justify-center">
                      <Tag size={32} className="text-primary/60" />
                    </div>
                    <div>
                      <div className="font-heading font-bold uppercase tracking-wider text-foreground text-xl mb-1">
                        {selectedSession.status === "active"
                          ? "Waiting for Crossings…"
                          : "No Crossings Recorded"}
                      </div>
                      <div className="text-muted-foreground text-sm max-w-sm">
                        {selectedSession.status === "active"
                          ? "Riders will appear here as they cross the timing gate. Make sure your RFID reader is powered on and the bridge is running."
                          : "No lap data was captured in this session."}
                      </div>
                    </div>
                  </div>
                )}

                {riders.length > 0 && (
                  <div className="space-y-3">
                    {/* Summary bar */}
                    <div className="flex items-center gap-4 mb-4 px-1 flex-wrap">
                      <div className="text-sm text-muted-foreground">
                        <span className="font-bold text-foreground">{riders.length}</span> rider{riders.length !== 1 ? "s" : ""}
                      </div>
                      <div className="text-sm text-muted-foreground">
                        <span className="font-bold text-foreground">
                          {riders.reduce((t, r) => t + r.lapCount, 0)}
                        </span> total laps
                      </div>
                      {riders[0]?.bestLapMs && (
                        <div className="text-sm text-muted-foreground">
                          Fastest: <span className="font-bold text-primary font-mono">{formatMs(riders[0].bestLapMs)}</span>
                        </div>
                      )}
                    </div>

                    {riders.map((rider, idx) => {
                      const isLeader = idx === 0;
                      const displayName = rider.riderName ?? rider.rfidNumber;
                      const isExpanded = expandedRfids.has(rider.rfidNumber);
                      const lapsWithTime = rider.laps.filter(l => l.lapTimeMs !== null);

                      return (
                        <div
                          key={rider.rfidNumber}
                          className={`rounded-xl border overflow-hidden transition-all ${
                            isLeader ? "border-primary/40 bg-primary/5" : "border-border bg-card"
                          }`}
                        >
                          {/* Rider row */}
                          <div className="flex items-center gap-3 px-4 py-3 md:gap-4 md:px-5 md:py-4">
                            {/* Position */}
                            <div className="w-7 md:w-8 shrink-0 text-center">
                              {isLeader
                                ? <Trophy size={18} className="text-primary mx-auto" />
                                : <span className="font-heading font-bold text-muted-foreground text-lg md:text-xl">{idx + 1}</span>}
                            </div>

                            {/* Identity */}
                            <div className="flex-1 min-w-0">
                              <div className="flex items-center gap-1.5 flex-wrap">
                                {rider.bibNumber && (
                                  <span className={`text-xs font-bold font-mono px-1.5 py-0.5 rounded shrink-0 ${
                                    isLeader ? "bg-primary/20 text-primary" : "bg-muted text-muted-foreground"
                                  }`}>
                                    #{rider.bibNumber}
                                  </span>
                                )}
                                <span className={`font-semibold text-sm md:text-base truncate ${isLeader ? "text-primary" : "text-foreground"}`}>
                                  {displayName}
                                </span>
                              </div>
                              {/* Best lap shown inline on mobile */}
                              <div className="flex items-center gap-3 mt-0.5">
                                <div className="sm:hidden flex items-center gap-1">
                                  <Trophy size={10} className="text-muted-foreground/50 shrink-0" />
                                  <span className={`font-mono text-xs font-bold ${isLeader ? "text-primary" : "text-muted-foreground"}`}>
                                    {formatMs(rider.bestLapMs)}
                                  </span>
                                </div>
                                {!rider.riderName && (
                                  <span className="text-xs text-muted-foreground/50 font-mono truncate">{rider.rfidNumber}</span>
                                )}
                              </div>
                            </div>

                            {/* Stats — lap count always visible; best/last hidden on xs */}
                            <div className="flex items-center gap-4 md:gap-6 shrink-0">
                              <div className="text-center">
                                <div className={`font-heading font-bold text-2xl md:text-3xl leading-none ${isLeader ? "text-primary" : "text-foreground"}`}>
                                  {rider.lapCount}
                                </div>
                                <div className="text-xs text-muted-foreground uppercase tracking-wider mt-0.5">Laps</div>
                              </div>
                              <div className="text-center hidden sm:block">
                                <div className={`font-mono font-bold text-lg leading-none ${isLeader ? "text-primary" : "text-foreground"}`}>
                                  {formatMs(rider.bestLapMs)}
                                </div>
                                <div className="flex items-center gap-1 justify-center mt-0.5">
                                  <Trophy size={10} className="text-muted-foreground/50" />
                                  <div className="text-xs text-muted-foreground uppercase tracking-wider">Best</div>
                                </div>
                              </div>
                              <div className="text-center hidden sm:block">
                                <div className="font-mono text-lg leading-none text-muted-foreground">
                                  {formatMs(rider.lastLapMs)}
                                </div>
                                <div className="flex items-center gap-1 justify-center mt-0.5">
                                  <Clock size={10} className="text-muted-foreground/50" />
                                  <div className="text-xs text-muted-foreground uppercase tracking-wider">Last</div>
                                </div>
                              </div>
                            </div>

                            {/* Expand toggle */}
                            {lapsWithTime.length > 0 && (
                              <button
                                onClick={() => toggleExpand(rider.rfidNumber)}
                                className="text-muted-foreground hover:text-foreground transition-colors p-2 rounded min-h-[44px] min-w-[44px] flex items-center justify-center"
                              >
                                {isExpanded ? <ChevronUp size={16} /> : <ChevronDown size={16} />}
                              </button>
                            )}
                          </div>

                          {/* Lap detail */}
                          {isExpanded && lapsWithTime.length > 0 && (
                            <div className="border-t border-border/50 bg-muted/30 px-4 md:px-5 py-3">
                              <div className="grid grid-cols-[2.5rem_5.5rem_5.5rem_1fr] gap-2 text-xs font-bold uppercase tracking-widest text-muted-foreground mb-2 px-1">
                                <span>Lap</span>
                                <span>Time</span>
                                <span>Clock</span>
                                <span />
                              </div>
                              <div className="space-y-1">
                                {lapsWithTime.map((lap, lapIdx) => {
                                  const isBest = lap.lapTimeMs === rider.bestLapMs;
                                  return (
                                    <div
                                      key={lap.lapNumber}
                                      className={`grid grid-cols-[2.5rem_5.5rem_5.5rem_1fr] gap-2 items-center px-1 py-1.5 rounded text-sm ${
                                        isBest ? "bg-primary/10 text-primary" : "text-foreground"
                                      }`}
                                    >
                                      {/* Timed lap number (the first pass only starts the clock). */}
                                      <span className="font-mono font-bold text-muted-foreground">{lapIdx + 1}</span>
                                      <span className={`font-mono font-bold ${isBest ? "text-primary" : ""}`}>
                                        {formatMs(lap.lapTimeMs)}
                                      </span>
                                      <span className="text-xs text-muted-foreground/60 font-mono">
                                        {new Date(lap.crossingTime).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" })}
                                      </span>
                                      {isBest && (
                                        <span className="text-xs text-primary font-bold uppercase tracking-widest">Best</span>
                                      )}
                                    </div>
                                  );
                                })}
                              </div>
                              {(liveBoard?.sectorNames?.length ?? 0) > 0 && (rider.sectorLaps?.length ?? 0) > 0 && (
                                <SectorTable names={liveBoard!.sectorNames!} laps={rider.sectorLaps!} best={rider.bestSectors ?? []} />
                              )}
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            </>
          ) : (
            <div className="flex flex-col items-center justify-center h-full gap-4 text-center p-8">
              <div className="w-20 h-20 rounded-full bg-primary/10 border border-primary/20 flex items-center justify-center">
                <Timer size={36} className="text-primary/60" />
              </div>
              <div>
                <div className="font-heading font-bold uppercase tracking-wider text-foreground text-xl mb-1">
                  Open Practice Timing
                </div>
                <div className="text-muted-foreground text-sm max-w-sm">
                  Create a practice session to start capturing lap times. Any RFID transponder crossing your reader will be automatically logged, with rider names looked up from your event history.
                </div>
              </div>
              <Button
                onClick={() => { setShowNewForm(true); setMobilePanel("sidebar"); }}
                className="font-heading uppercase tracking-wider mt-2"
              >
                <Plus size={16} className="mr-2" /> Create Practice Session
              </Button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

/** Segment times per lap from the track's split readers, best per segment highlighted. */
function SectorTable({ names, laps, best }: {
  names: string[];
  laps: Array<{ lapNumber: number; sectorsMs: Array<number | null>; complete: boolean }>;
  best: Array<number | null>;
}) {
  const fmt = (ms: number | null) => (ms == null ? "—" : (ms / 1000).toFixed(3));
  return (
    <div className="mt-3 overflow-x-auto">
      <p className="text-xs font-bold uppercase tracking-widest text-muted-foreground mb-1 px-1">Segments</p>
      <table className="text-xs font-mono w-max">
        <thead>
          <tr className="text-muted-foreground">
            <th className="text-left px-1 py-1 font-bold">Lap</th>
            {names.map((n, i) => <th key={i} className="text-right px-2 py-1 font-bold" title={n}>Seg {i + 1}</th>)}
          </tr>
        </thead>
        <tbody>
          {laps.map(l => (
            <tr key={l.lapNumber} className={l.complete ? "" : "text-muted-foreground/60"}>
              <td className="px-1 py-0.5 font-bold text-muted-foreground">{l.lapNumber}</td>
              {names.map((_, i) => {
                const v = l.sectorsMs[i] ?? null;
                const isBest = v != null && v === best[i];
                return <td key={i} className={`text-right px-2 py-0.5 ${isBest ? "text-primary font-bold" : ""}`}>{fmt(v)}</td>;
              })}
            </tr>
          ))}
          <tr className="border-t border-border/50">
            <td className="px-1 py-1 font-bold text-primary">Best</td>
            {names.map((_, i) => <td key={i} className="text-right px-2 py-1 font-bold text-primary">{fmt(best[i] ?? null)}</td>)}
          </tr>
        </tbody>
      </table>
      <p className="text-[11px] text-muted-foreground mt-1 px-1">{names.map((n, i) => `Seg ${i + 1} ${n}`).join(" · ")}</p>
    </div>
  );
}
