import { useEffect, useState } from "react";
import { toast } from "@/hooks/use-toast";
import { confirmAction } from "@/components/ConfirmHost";
import { RegistryAlerts } from "@/components/organizer/RegistryAlerts";
import { Link, useLocation } from "wouter";
import { useAuth } from "@/contexts/AuthContext";
import { useLogout } from "@workspace/api-client-react";
import { PastEventCheckDialog } from "@/components/organizer/PastEventCheckDialog";
import { UnpublishedResultsDialog } from "@/components/organizer/UnpublishedResultsDialog";
import { ProductTour } from "@/components/organizer/ProductTour";
import { AIAssistant } from "@/components/organizer/AIAssistant";
import { LocalSyncBadge } from "@/components/LocalSyncBadge";
import { useBroadcast, isStreaming, formatDuration } from "@/contexts/BroadcastContext";
import {
  LayoutDashboard,
  CalendarDays,
  Users,
  Trophy,
  Building2,
  UserCog,
  LogOut,
  ShieldCheck,
  Wifi,
  CreditCard,
  Menu,
  X,
  Mic,
  MicOff,
  Video,
  VideoOff,
  ListOrdered,
  Timer,
  WifiOff,
  Tag,
  UsersRound,
  Bell,
  Monitor,
  Eye,
  LifeBuoy,
  Fuel,
  Flag,
  ChevronDown,
  SlidersHorizontal,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { MirrorDialog, SuperAdminRail, MirrorBanner, quitMirror, type MirrorInfo } from "./MirrorControls";
import { OrganizerInquiriesNavLink } from "./OrganizerInquiriesNavLink";
import { isPlatformStaff, isPlatformTeam, RACE_RUNNING_PERM_KEYS } from "@/lib/platformTeam";

/** Hick's law: everyday race-day pages up top; setup/admin pages in a "Setup" group
 *  that stays collapsed until opened (and opens itself on one of its pages). */
const SETUP_OPEN_KEY = "rm-nav-setup-open";

const NAV_ITEMS: { href: string; label: string; icon: typeof LayoutDashboard; permKey: string; tourId?: string; group?: "setup" }[] = [
  { href: "/dashboard", label: "Dashboard", icon: LayoutDashboard, permKey: "dashboard", tourId: undefined },
  { href: "/events", label: "Events", icon: CalendarDays, permKey: "events", tourId: "nav-events" },
  { href: "/practice", label: "Practice", icon: Timer, permKey: "practice", tourId: "nav-practice" },
  { href: "/riders", label: "Riders", icon: Users, permKey: "riders", tourId: "nav-riders" },
  { href: "/series", label: "Series", icon: Trophy, permKey: "series", tourId: "nav-series" , group: "setup"},
  { href: "/points-tables", label: "Points Scoring Tables", icon: ListOrdered, permKey: "points_tables", tourId: undefined , group: "setup"},
  { href: "/payments", label: "Payments", icon: CreditCard, permKey: "payments", tourId: "nav-payments" , group: "setup"},
  { href: "/discount-codes", label: "Discount Codes", icon: Tag, permKey: "discount_codes", tourId: "nav-discount-codes" , group: "setup"},
  { href: "/notifications", label: "Notifications", icon: Bell, permKey: "notifications", tourId: "nav-notifications" , group: "setup"},
  { href: "/race-day-display", label: "Race Day Display", icon: Monitor, permKey: "gate_schedule", tourId: "nav-race-day-display" },
  { href: "/rfid/setup", label: "Reader Setup", icon: Wifi, permKey: "reader_setup", tourId: "nav-rfid" , group: "setup"},
  { href: "/offline-mode", label: "Offline Mode", icon: WifiOff, permKey: "offline_mode", tourId: "nav-offline" , group: "setup"},
];

export function OrganizerLayout({ children }: { children: React.ReactNode }) {
  const [location] = useLocation();
  const { user, permissions } = useAuth();
  const logout = useLogout();
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const { cameras, now, toggleMic, toggleCam, stopAll } = useBroadcast();
  const streaming = cameras.filter(isStreaming);
  const isLive = streaming.length > 0;
  const soleCamera = streaming.length === 1 ? streaming[0] : null;
  const anyReconnecting = streaming.some(c => c.state === "reconnecting");
  const liveSince = Math.min(...streaming.map(c => c.liveSince ?? now));
  // Set while a super admin is mirroring this organizer.
  const mirror = ((user as any)?.mirror ?? null) as MirrorInfo | null;
  // The tour walks through race-day and setup pages, which the RM platform team doesn't have.
  const showTour = user !== null && user !== undefined && !user.tourCompleted && !mirror && !isPlatformTeam(user);
  const [mirrorDialogOpen, setMirrorDialogOpen] = useState(false);
  // "Mirror someone else" from the mirror rail lands here with ?mirror=1.
  useEffect(() => {
    if (user?.role !== "super_admin") return;
    const params = new URLSearchParams(window.location.search);
    if (params.get("mirror") !== "1") return;
    setMirrorDialogOpen(true);
    // Open once: a reload shouldn't bring the dialog back.
    params.delete("mirror");
    const rest = params.toString();
    window.history.replaceState(null, "", window.location.pathname + (rest ? `?${rest}` : ""));
  }, [user?.role]);
  const [quitting, setQuitting] = useState(false);
  const quit = async () => {
    setQuitting(true);
    try { await quitMirror(); }
    catch { setQuitting(false); toast({ title: "Couldn't quit mirroring", description: "Check your connection and try again.", variant: "destructive" }); }
  };

  const isStaff = user?.role === "staff";
  const isAdmin = user?.role === "super_admin";
  const isOrganizer = user?.role === "club_organizer";
  const clubId = user?.clubId;

  const eventRouteMatch = location.match(/^\/events\/(\d+)/);
  const currentEventId = eventRouteMatch ? parseInt(eventRouteMatch[1]) : undefined;


  const handleLogout = () => {
    logout.mutate(undefined, {
      onSuccess: () => {
        window.location.href = "/";
      },
    });
  };

  const close = () => setSidebarOpen(false);
  const [setupPref, setSetupPref] = useState(() => {
    try { return localStorage.getItem(SETUP_OPEN_KEY) === "1"; } catch { return false; }
  });
  const toggleSetup = () => setSetupPref(v => {
    try { localStorage.setItem(SETUP_OPEN_KEY, v ? "0" : "1"); } catch { /* private mode */ }
    return !v;
  });

  // For staff: only show nav items they have permissions for
  // For organizer/admin: show all nav items
  // The RM platform team (super admins, RM staff) doesn't run races: no race-day,
  // practice or setup pages; RM staff get the owner dashboard only.
  const platformTeam = isPlatformTeam(user);
  const visibleNavItems = NAV_ITEMS.filter((item) => {
    if (isPlatformStaff(user)) return item.href === "/dashboard";
    if (platformTeam && RACE_RUNNING_PERM_KEYS.has(item.permKey)) return false;
    if (!isStaff) return true;
    return permissions.includes(item.permKey);
  });
  const everydayItems = visibleNavItems.filter(i => i.group !== "setup");
  const setupItems = visibleNavItems.filter(i => i.group === "setup");
  const onSetupPage = setupItems.some(i => location.startsWith(i.href))
    || (isOrganizer && (location.startsWith("/team") || location.startsWith("/staff")));
  // The product tour points at Setup pages, so it opens the group too.
  const setupOpen = setupPref || onSetupPage || showTour;
  const renderNavItem = (item: (typeof NAV_ITEMS)[number]) => {
    const isActive = location.startsWith(item.href);
    const Icon = item.icon;
    return (
      <Link
        key={item.href}
        href={item.href}
        onClick={close}
        {...(item.tourId ? { "data-tour": item.tourId } : {})}
        className={`flex items-center gap-3 px-3 py-2 rounded-md font-medium text-sm transition-colors ${
          isActive
            ? "bg-sidebar-primary text-sidebar-primary-foreground"
            : "text-sidebar-foreground/70 hover:bg-sidebar-accent hover:text-sidebar-accent-foreground"
        }`}
      >
        <Icon size={18} />
        {item.label}
      </Link>
    );
  };


  const SidebarContent = () => (
    <>
      <div className="h-16 flex items-center px-4 gap-3 border-b border-sidebar-border/50 shrink-0">
        <img width={640} height={200} src={`${import.meta.env.BASE_URL}brand/rm-roost-banner-640.png`} alt="RM Roost" className="h-11 w-auto shrink-0" />
        {/* Close button — mobile only */}
        <button
          className="ml-auto md:hidden p-1 rounded hover:bg-sidebar-accent text-sidebar-foreground/70"
          onClick={close}
          aria-label="Close menu"
        >
          <X size={20} />
        </button>
      </div>

      <div className="p-4 border-b border-sidebar-border/50 shrink-0">
        <div className="font-heading font-semibold text-lg">{user?.name}</div>
        <div className="text-xs text-sidebar-foreground/70 uppercase tracking-wider">
          {user?.role.replace("_", " ")}
        </div>
        <div className="mt-2">
          <LocalSyncBadge />
        </div>
      </div>

      <nav className="flex-1 min-h-0 py-4 flex flex-col gap-1 px-3 overflow-y-auto">
        {everydayItems.map(renderNavItem)}

        {(setupItems.length > 0 || isOrganizer) && (
          <>
            <button
              type="button"
              onClick={toggleSetup}
              aria-expanded={setupOpen}
              className="mt-3 flex items-center gap-3 px-3 py-1.5 rounded-md text-xs font-bold uppercase tracking-wider text-sidebar-foreground/50 hover:text-sidebar-foreground transition-colors"
            >
              <SlidersHorizontal size={14} />
              Setup
              <ChevronDown size={14} className={`ml-auto transition-transform duration-200 motion-reduce:transition-none ${setupOpen ? "rotate-180" : ""}`} />
            </button>
            {setupOpen && (
              <div className="flex flex-col gap-1 animate-in fade-in-0 slide-in-from-top-1 duration-150 motion-reduce:animate-none">
                {setupItems.map(renderNavItem)}
                {/* Admin and Staff: organizers only (not staff, not super_admin) */}
                {isOrganizer && renderNavItem({ href: "/team", label: "Admin", icon: UsersRound, permKey: "", tourId: "nav-admin" })}
                {isOrganizer && renderNavItem({ href: "/staff", label: "Staff", icon: UsersRound, permKey: "", tourId: "nav-staff" })}
              </div>
            )}
          </>
        )}

        {isAdmin && (
          <div className="mt-4 pt-4 border-t border-sidebar-border/40">
            <div className="flex items-center gap-2 px-3 mb-2">
              <ShieldCheck size={12} className="text-primary" />
              <span className="text-[10px] font-heading font-bold uppercase tracking-widest text-primary">
                Admin
              </span>
            </div>
            <Link
              href="/admin/users"
              onClick={close}
              className={`flex items-center gap-3 px-3 py-2 rounded-md font-medium text-sm transition-colors ${
                location.startsWith("/admin/users")
                  ? "bg-sidebar-primary text-sidebar-primary-foreground"
                  : "text-sidebar-foreground/70 hover:bg-sidebar-accent hover:text-sidebar-accent-foreground"
              }`}
            >
              <UserCog size={18} />
              Users
            </Link>
            <Link
              href="/admin/clubs"
              onClick={close}
              className={`flex items-center gap-3 px-3 py-2 rounded-md font-medium text-sm transition-colors ${
                location.startsWith("/admin/clubs")
                  ? "bg-sidebar-primary text-sidebar-primary-foreground"
                  : "text-sidebar-foreground/70 hover:bg-sidebar-accent hover:text-sidebar-accent-foreground"
              }`}
            >
              <Building2 size={18} />
              Clubs
            </Link>
            <button
              onClick={() => { close(); setMirrorDialogOpen(true); }}
              className="w-full flex items-center gap-3 px-3 py-2 rounded-md font-medium text-sm transition-colors text-sidebar-foreground/70 hover:bg-sidebar-accent hover:text-sidebar-accent-foreground"
              title="See and work in RM Roost as an organizer"
            >
              <Eye size={18} />
              Mirror
            </button>
            <Link
              href="/admin/notifications"
              onClick={close}
              className={`flex items-center gap-3 px-3 py-2 rounded-md font-medium text-sm transition-colors ${
                location.startsWith("/admin/notifications")
                  ? "bg-sidebar-primary text-sidebar-primary-foreground"
                  : "text-sidebar-foreground/70 hover:bg-sidebar-accent hover:text-sidebar-accent-foreground"
              }`}
            >
              <Bell size={18} />
              Notifications
            </Link>
            <Link
              href="/admin/support"
              onClick={close}
              className={`flex items-center gap-3 px-3 py-2 rounded-md font-medium text-sm transition-colors ${
                location.startsWith("/admin/support")
                  ? "bg-sidebar-primary text-sidebar-primary-foreground"
                  : "text-sidebar-foreground/70 hover:bg-sidebar-accent hover:text-sidebar-accent-foreground"
              }`}
            >
              <LifeBuoy size={18} />
              Support
            </Link>
            <OrganizerInquiriesNavLink onClick={close} />
            <Link
              href="/admin/content-reports"
              onClick={close}
              className={`flex items-center gap-3 px-3 py-2 rounded-md font-medium text-sm transition-colors ${
                location.startsWith("/admin/content-reports")
                  ? "bg-sidebar-primary text-sidebar-primary-foreground"
                  : "text-sidebar-foreground/70 hover:bg-sidebar-accent hover:text-sidebar-accent-foreground"
              }`}
            >
              <Flag size={18} />
              Reports
            </Link>
            <Link
              href="/admin/race-gas"
              onClick={close}
              className={`flex items-center gap-3 px-3 py-2 rounded-md font-medium text-sm transition-colors ${
                location.startsWith("/admin/race-gas")
                  ? "bg-sidebar-primary text-sidebar-primary-foreground"
                  : "text-sidebar-foreground/70 hover:bg-sidebar-accent hover:text-sidebar-accent-foreground"
              }`}
            >
              <Fuel size={18} />
              Race Gas
            </Link>
            <Link
              href="/admin/trackr-registry"
              onClick={close}
              className={`flex items-center gap-3 px-3 py-2 rounded-md font-medium text-sm transition-colors ${
                location.startsWith("/admin/trackr-registry")
                  ? "bg-sidebar-primary text-sidebar-primary-foreground"
                  : "text-sidebar-foreground/70 hover:bg-sidebar-accent hover:text-sidebar-accent-foreground"
              }`}
            >
              <ShieldCheck size={18} />
              RM TrackR Registry
            </Link>
          </div>
        )}
        {/* People a super admin gave RM TrackR registry access. */}
        {!isAdmin && ((user as any)?.permissions ?? []).includes("trackr_registry") && (
          <Link
            href="/admin/trackr-registry"
            onClick={close}
            className={`flex items-center gap-3 px-3 py-2 rounded-md font-medium text-sm transition-colors ${
              location.startsWith("/admin/trackr-registry")
                ? "bg-sidebar-primary text-sidebar-primary-foreground"
                : "text-sidebar-foreground/70 hover:bg-sidebar-accent hover:text-sidebar-accent-foreground"
            }`}
          >
            <ShieldCheck size={18} />
            RM TrackR Registry
          </Link>
        )}
      </nav>

      <div className="p-4 border-t border-sidebar-border/50 shrink-0">
        {mirror ? (
          <Button
            variant="ghost"
            className="w-full justify-start gap-3 text-sidebar-foreground/70 hover:bg-sidebar-accent hover:text-sidebar-accent-foreground border-transparent bg-transparent"
            onClick={() => void quit()}
            disabled={quitting}
          >
            <LogOut size={18} />
            Quit mirror
          </Button>
        ) : (
          <Button
            variant="ghost"
            className="w-full justify-start gap-3 text-sidebar-foreground/70 hover:bg-sidebar-accent hover:text-sidebar-accent-foreground border-transparent bg-transparent"
            onClick={handleLogout}
            disabled={logout.isPending}
          >
            <LogOut size={18} />
            Logout
          </Button>
        )}
      </div>
    </>
  );

  return (
    <div className="h-[100dvh] flex bg-gray-50 overflow-hidden">

      {/* Super admin menu stays on the far left while mirroring an organizer */}
      {mirror && <SuperAdminRail mirror={mirror} organizerName={user?.name} organizerEmail={user?.email} />}

      {/* Desktop sidebar — always visible */}
      <aside className="hidden md:flex w-64 bg-sidebar text-sidebar-foreground flex-col border-r border-sidebar-border shrink-0 h-[100dvh] sticky top-0">
        {SidebarContent()}
      </aside>

      {/* Mobile sidebar — slide-in drawer */}
      {sidebarOpen && (
        <>
          {/* Backdrop */}
          <div
            className="md:hidden fixed inset-0 z-40 bg-black/50"
            onClick={close}
          />
          {/* Drawer */}
          <aside className="md:hidden fixed inset-y-0 left-0 z-50 w-72 bg-sidebar text-sidebar-foreground flex flex-col border-r border-sidebar-border shadow-2xl">
            {SidebarContent()}
          </aside>
        </>
      )}

      {/* Main content */}
      <div className="flex-1 flex flex-col min-w-0 h-[100dvh] overflow-hidden">

        {/* Mobile top bar */}
        <div className="md:hidden flex items-center gap-3 px-4 h-14 bg-sidebar text-sidebar-foreground border-b border-sidebar-border shrink-0">
          <button
            onClick={() => setSidebarOpen(true)}
            className="p-1.5 rounded hover:bg-sidebar-accent transition-colors"
            aria-label="Open menu"
          >
            <Menu size={22} />
          </button>
          <img width={640} height={200} src={`${import.meta.env.BASE_URL}brand/rm-roost-banner-640.png`} alt="RM Roost" className="h-8 w-auto" />
          <div className="ml-auto">
            <LocalSyncBadge />
          </div>
        </div>

        {mirror && <MirrorBanner mirror={mirror} organizerEmail={user?.email} />}

        {/* Unregistered RM TrackR transponders/readers at this club's loops (not for a super admin without a club). */}
        {(!isPlatformTeam(user) || mirror) && <RegistryAlerts />}

        <main className="flex-1 overflow-y-auto">
          {children}
        </main>
      </div>

      {clubId && <PastEventCheckDialog clubId={clubId} />}
      {clubId && <UnpublishedResultsDialog clubId={clubId} />}

      {/* Floating live broadcast bar — visible on every organizer page while streaming */}
      {isLive && (
        <div className="fixed bottom-4 left-1/2 -translate-x-1/2 z-50 flex items-center gap-3 bg-gray-900/95 backdrop-blur border border-red-600/50 rounded-full px-4 py-2 shadow-2xl shadow-red-900/30">
          {/* Live indicator */}
          <span className="flex items-center gap-1.5 text-white text-xs font-bold font-heading uppercase tracking-wider">
            <span className="relative flex h-2 w-2">
              <span className={`animate-ping absolute inline-flex h-full w-full rounded-full opacity-75 ${anyReconnecting ? "bg-amber-400" : "bg-red-500"}`} />
              <span className={`relative inline-flex rounded-full h-2 w-2 ${anyReconnecting ? "bg-amber-400" : "bg-red-500"}`} />
            </span>
            {anyReconnecting ? "Reconnecting" : "LIVE"}
            {streaming.length > 1 && ` · ${streaming.length} cameras`} · {formatDuration(now - liveSince)}
          </span>

          {soleCamera && (
            <>
              <span className="w-px h-4 bg-white/20" />
              <button
                onClick={() => toggleMic(soleCamera.key)}
                title={soleCamera.micEnabled ? "Mute mic" : "Unmute mic"}
                className={`p-1.5 rounded-full transition-colors ${soleCamera.micEnabled ? "text-white hover:bg-white/10" : "text-red-400 hover:bg-red-400/10"}`}
              >
                {soleCamera.micEnabled ? <Mic size={14} /> : <MicOff size={14} />}
              </button>
              <button
                onClick={() => toggleCam(soleCamera.key)}
                title={soleCamera.camEnabled ? "Hide camera" : "Show camera"}
                className={`p-1.5 rounded-full transition-colors ${soleCamera.camEnabled ? "text-white hover:bg-white/10" : "text-red-400 hover:bg-red-400/10"}`}
              >
                {soleCamera.camEnabled ? <Video size={14} /> : <VideoOff size={14} />}
              </button>
            </>
          )}

          <span className="w-px h-4 bg-white/20" />

          <Button
            size="sm"
            variant="ghost"
            onClick={async () => {
              if (streaming.length === 1 || await confirmAction({ title: `End all ${streaming.length} live cameras?`, confirmLabel: "End all", destructive: true })) stopAll();
            }}
            className="h-7 text-xs font-heading uppercase tracking-wider text-red-400 hover:bg-red-500/20 hover:text-red-300 px-3"
          >
            {streaming.length > 1 ? "End all" : "End Stream"}
          </Button>
        </div>
      )}

      {isAdmin && <MirrorDialog open={mirrorDialogOpen} onOpenChange={setMirrorDialogOpen} />}

      {/* First-login product tour */}
      {showTour && <ProductTour onComplete={() => {}} />}

      {/* AI Assistant — cloud only (requires Anthropic API, not available offline) */}
      {!isPlatformStaff(user) && <AIAssistant eventId={currentEventId} />}
    </div>
  );
}
