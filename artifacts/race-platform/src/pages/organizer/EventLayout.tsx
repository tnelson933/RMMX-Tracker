import { Switch, Route, Redirect, useRoute, useLocation } from "wouter";
import { StatusPanel } from "@/components/StatusPanel";
import { Button } from "@/components/ui/button";
import { Link } from "wouter";
import { Component, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { useGetEvent } from "@workspace/api-client-react";
import { ChevronLeft, Users, CheckCircle, Flag, FileText, Settings, Activity, CalendarDays, AlertTriangle, Radio, XCircle, Route as RouteIcon, ChevronDown } from "lucide-react";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";

class PageErrorBoundary extends Component<{ children: ReactNode }, { error: Error | null }> {
  constructor(props: { children: ReactNode }) {
    super(props);
    this.state = { error: null };
  }
  static getDerivedStateFromError(error: Error) {
    return { error };
  }
  render() {
    if (this.state.error) {
      return (
        <div className="p-8 flex flex-col items-center gap-4 text-center">
          <AlertTriangle size={40} className="text-destructive" />
          <div>
            <p className="font-heading font-bold uppercase text-lg">This page crashed</p>
            <p className="text-muted-foreground text-sm mt-1">
              {this.state.error.message}
            </p>
            <pre className="mt-3 text-left text-xs bg-muted rounded p-3 max-w-xl overflow-auto whitespace-pre-wrap">
              {this.state.error.stack}
            </pre>
          </div>
          <button
            onClick={() => this.setState({ error: null })}
            className="px-4 py-2 rounded bg-primary text-primary-foreground text-sm font-bold uppercase tracking-wider"
          >
            Try Again
          </button>
        </div>
      );
    }
    return this.props.children;
  }
}

import EventDetail from "./EventDetail";
import Registrations from "./Registrations";
import Checkin from "./Checkin";
import EventSchedule from "./EventSchedule";
import CourseMap from "./CourseMap";
import Motos from "./Motos";
import Report from "./Report";
import TransponderRentals from "./TransponderRentals";
import Cancellations from "./Cancellations";
import { useListEventCancellations } from "@workspace/api-client-react";
import { PageSkeleton } from "@/components/PageSkeleton";

function ResultsRedirect() {
  const [, params] = useRoute("/events/:eventId/results");
  return <Redirect to={`/events/${params?.eventId ?? ""}/motos`} />;
}

function PracticeRedirect() {
  const [, params] = useRoute("/events/:eventId/practice");
  return <Redirect to={`/events/${params?.eventId ?? ""}/schedule`} />;
}

export default function EventLayout() {
  const [match, params] = useRoute("/events/:eventId/*?");
  const [location] = useLocation();
  const eventId = parseInt(params?.eventId || "0");
  
  const { data: event, isLoading, error: eventError, refetch: refetchEvent, isFetching: eventFetching } = useGetEvent(eventId, { query: { enabled: !!eventId } as any });
  const { data: cancellationsData } = useListEventCancellations(eventId, { query: { enabled: !!eventId } as any });
  const unverifiedCount = cancellationsData?.unverifiedCount ?? 0;
  const tabRow = useRef<HTMLDivElement>(null);
  const tabBar = useSlidingTabBar(tabRow, location, !!event);

  if (isLoading) return <PageSkeleton />;
  if (!event) {
    const missing = !eventError || (eventError as { status?: number }).status === 404;
    return (
      <StatusPanel
        role="alert"
        title={missing ? "We can't find this event" : "Couldn't load this event"}
        actions={<>
          {!missing && (
            <Button disabled={eventFetching} onClick={() => { void refetchEvent(); }}>{eventFetching ? "Trying…" : "Try again"}</Button>
          )}
          <Link href="/events"><Button variant={missing ? "default" : "outline"} className="w-full sm:w-auto">All events</Button></Link>
        </>}
      >
        {missing ? "It may have been deleted, or it belongs to another club." : "Check your connection and try again."}
      </StatusPanel>
    );
  }

  const basePath = `/events/${eventId}`;

  return (
    <div className="flex flex-col h-full bg-background">
      <div className="bg-sidebar border-b border-sidebar-border px-6 py-4">
        <Link href="/events" className="inline-flex items-center text-sm text-sidebar-foreground/60 hover:text-white mb-2 font-medium uppercase tracking-wider">
          <ChevronLeft size={16} className="mr-1" /> All Events
        </Link>
        <div className="flex justify-between items-end">
          <h1 className="text-2xl md:text-3xl font-heading font-bold uppercase tracking-tight text-white">
            {event.name}
          </h1>
          <span className="bg-primary text-white border border-primary px-3 py-1 rounded text-xs font-bold uppercase tracking-wider">
            {event.status.replace('_', ' ')}
          </span>
        </div>
        
        {/* Horizontal Sub-nav */}
        {/* Compact so every tab fits; wraps rather than scrolling on narrow screens.
            Hick's law: everyday tabs first, in race-day order; occasional pages under More.
            Cancellations stays out front because its badge flags work to do. */}
        <div ref={tabRow} className="relative flex flex-wrap gap-x-0.5 gap-y-1 mt-5">
          <NavLink href={`${basePath}`} exact icon={<Settings size={16} />}>Overview</NavLink>
          <NavLink href={`${basePath}/registrations`} icon={<Users size={16} />}>Registrations</NavLink>
          <NavLink href={`${basePath}/checkin`} icon={<CheckCircle size={16} />}>Check-In</NavLink>
          {/* Same order for every race type, in setup order: the course and schedule are
              set up before racing runs on Race Day Management. */}
          <NavLink href={`${basePath}/course`} icon={<RouteIcon size={16} />}>Course Map</NavLink>
          <NavLink href={`${basePath}/schedule`} icon={<CalendarDays size={16} />}>Schedule</NavLink>
          <NavLink href={`${basePath}/motos`} icon={<Flag size={16} />}>Race Day Management</NavLink>
          <NavLink href={`${basePath}/cancellations`} icon={<XCircle size={16} />} badge={unverifiedCount > 0 ? unverifiedCount : undefined}>Cancellations</NavLink>
          <MoreTabs items={[
            { href: `${basePath}/report`, icon: <FileText size={14} />, label: "Report" },
            ...((event as any).transponderRentalEnabled
              ? [{ href: `${basePath}/transponder-rentals`, icon: <Radio size={14} />, label: "Transponder Rentals" }]
              : []),
          ]} />
          {/* One red underline that glides to the open tab (it wraps rows on narrow screens). */}
          <span
            aria-hidden
            className="pointer-events-none absolute left-0 top-0 h-0.5 bg-primary motion-reduce:transition-none"
            style={{
              width: tabBar.pos?.w ?? 0,
              transform: `translate(${tabBar.pos?.x ?? 0}px, ${tabBar.pos?.y ?? 0}px)`,
              opacity: tabBar.pos ? 1 : 0,
              transition: tabBar.animate ? "transform 260ms var(--ease-in-out), width 260ms var(--ease-in-out)" : "none",
            }}
          />
        </div>
      </div>
      
      <div className="flex-1 overflow-auto">
        <PageErrorBoundary key={location}>
          <Switch>
            <Route path="/events/:eventId" component={EventDetail} />
            <Route path="/events/:eventId/registrations" component={Registrations} />
            <Route path="/events/:eventId/checkin" component={Checkin} />
            <Route path="/events/:eventId/schedule" component={EventSchedule} />
            <Route path="/events/:eventId/practice" component={PracticeRedirect} />
            <Route path="/events/:eventId/course" component={CourseMap} />
            <Route path="/events/:eventId/motos" component={Motos} />
            {/* Results are reviewed and finalized on Race Day Management now. */}
            <Route path="/events/:eventId/results" component={ResultsRedirect} />
            <Route path="/events/:eventId/report" component={Report} />
            <Route path="/events/:eventId/cancellations" component={Cancellations} />
            <Route path="/events/:eventId/transponder-rentals" component={TransponderRentals} />
            {/* Unknown event sub-route: send back to the event overview instead of a blank pane. */}
            <Route>
              <Redirect to={basePath} replace />
            </Route>
          </Switch>
        </PageErrorBoundary>
      </div>
    </div>
  );
}

function NavLink({ href, children, icon, exact = false, badge }: { href: string, children: React.ReactNode, icon: React.ReactNode, exact?: boolean, badge?: number }) {
  const [location] = useLocation();
  const active = exact ? location === href : (location === href || location.startsWith(href + "/"));

  return (
    <Link
      href={href}
      data-tab-active={active ? "" : undefined}
      aria-current={active ? "page" : undefined}
      className={`${TAB_CLASS} ${active ? TAB_ACTIVE : TAB_IDLE}`}
    >
      {icon} {children}
      {badge != null && badge > 0 && (
        <span className="ml-1 inline-flex items-center justify-center min-w-[18px] h-[18px] rounded-full bg-destructive text-destructive-foreground text-[10px] font-bold px-1">
          {badge}
        </span>
      )}
    </Link>
  );
}

const TAB_CLASS = "relative flex items-center gap-1.5 px-2 pt-2 pb-2.5 rounded-t font-heading uppercase text-xs font-bold tracking-wide transition-colors whitespace-nowrap [&>svg]:w-3.5 [&>svg]:h-3.5";
// The red underline is drawn by the sliding bar (useSlidingTabBar), so the active tab's own border stays clear.
const TAB_ACTIVE = "bg-background text-foreground";
const TAB_IDLE = "text-sidebar-foreground/60 hover:text-white hover:bg-white/10";

/** The "More" tab: occasional event pages. Shows the open page's name when one of them is open. */
function MoreTabs({ items }: { items: { href: string; icon: React.ReactNode; label: string }[] }) {
  const [location, navigate] = useLocation();
  const current = items.find(i => location === i.href || location.startsWith(i.href + "/"));
  return (
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger data-tab-active={current ? "" : undefined} className={`${TAB_CLASS} ${current ? TAB_ACTIVE : TAB_IDLE}`}>
        {current ? <>{current.icon} {current.label}</> : "More"}
        <ChevronDown size={14} aria-hidden />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start">
        {items.map(i => (
          <DropdownMenuItem key={i.href} className="gap-2" onSelect={() => navigate(i.href)}>
            {i.icon}{i.label}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** Measures the active tab ([data-tab-active]) in the row and returns where the
 *  underline goes. It slides only after it has been placed once. */
function useSlidingTabBar(row: React.RefObject<HTMLDivElement | null>, location: string, ready: boolean) {
  const [pos, setPos] = useState<{ x: number; y: number; w: number } | null>(null);
  const placed = useRef(false);
  const [animate, setAnimate] = useState(false);
  useLayoutEffect(() => {
    const el = row.current;
    if (!el) return;
    const place = () => {
      const t = el.querySelector<HTMLElement>("[data-tab-active]");
      setPos(t ? { x: t.offsetLeft, y: t.offsetTop + t.offsetHeight - 2, w: t.offsetWidth } : null);
    };
    place();
    let id = 0;
    if (!placed.current) {
      placed.current = true;
      id = requestAnimationFrame(() => setAnimate(true));
    }
    const ro = new ResizeObserver(place);
    ro.observe(el);
    return () => { cancelAnimationFrame(id); ro.disconnect(); };
  }, [row, location, ready]);
  return { pos, animate };
}
