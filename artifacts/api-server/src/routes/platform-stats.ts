/**
 * Owner dashboard (owner, 2026-12-09): platform-wide counts for super admins and
 * RM's own employees (staff accounts made on Admin → Users, which have no club).
 * Club organizers and club staff get 403.
 *
 * Aggregates only: club names are shown (they're businesses), never riders'
 * names, emails or any other per-rider data.
 *
 * Counting rules, shown on screen too:
 *  - Registration rows are class entries. A rider in two classes is two entries.
 *    "Riders" is distinct rider profiles; one person can have a profile at more
 *    than one club, so distinct emails are given beside it.
 *  - Voided entries and test events never count. Draft events don't count as held.
 *  - Active club: ran an event in the last 90 days or has one on the calendar in
 *    the next 90 days. Active rider: an entry made, or an event raced, in the last 12 months.
 */
import { Router, type Request, type Response } from "express";
import { db, usersTable } from "@workspace/db";
import { eq, sql, type SQL } from "drizzle-orm";

const router = Router();

export const ACTIVE_CLUB_DAYS = 90;

/** Super admin, or an RM employee: a staff account with no club (made on Admin → Users). */
export function isPlatformTeam(user: { role: string; clubId: number | null } | undefined | null): boolean {
  if (!user) return false;
  return user.role === "super_admin" || (user.role === "staff" && user.clubId == null);
}

async function requirePlatformTeam(req: Request, res: Response): Promise<boolean> {
  const userId = (req.session as any)?.userId;
  if (typeof userId !== "number") { res.status(401).json({ error: "You're signed out. Sign in again, then try once more." }); return false; }
  const [user] = await db.select({ role: usersTable.role, clubId: usersTable.clubId }).from(usersTable).where(eq(usersTable.id, userId));
  if (!isPlatformTeam(user)) { res.status(403).json({ error: "Only RM Roost admins and RM staff can see platform numbers." }); return false; }
  return true;
}

type Unit = "day" | "month" | "year";
type Basis = "entered" | "event";
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_DAYS_BY_DAY = 731;

function isoDay(d: Date): string { return d.toISOString().slice(0, 10); }
function addDays(iso: string, n: number): string {
  const d = new Date(`${iso}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return isoDay(d);
}
function daysBetween(a: string, b: string): number {
  return Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000);
}
function validDate(s: string): boolean {
  if (!ISO_DATE.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && isoDay(d) === s;
}

/** An event's first day as a date; null when the stored text isn't a date. */
const eventDay = (alias: string) => sql.raw(`(case when ${alias}.date ~ '^\\d{4}-\\d{2}-\\d{2}' then substring(${alias}.date, 1, 10)::date end)`);
/** An event's last day (multi-day events). */
const eventLastDay = (alias: string) => sql.raw(`(case when coalesce(${alias}.end_date, ${alias}.date) ~ '^\\d{4}-\\d{2}-\\d{2}' then substring(coalesce(${alias}.end_date, ${alias}.date), 1, 10)::date end)`);

/** The date an entry counts on: when it was made, or the event's date. */
function entryDay(basis: Basis): SQL {
  return basis === "event" ? eventDay("e") : sql.raw(`(r.created_at)::date`);
}

const countedEntry = sql.raw(`r.status <> 'void' and e.is_test = false`);
const heldEvent = (alias: string) => sql.raw(`${alias}.is_test = false and ${alias}.status <> 'draft'`);

async function rows<T>(q: SQL): Promise<T[]> {
  const result = await db.execute(q);
  return (result as unknown as { rows: T[] }).rows;
}
const n = (v: unknown) => Number(v ?? 0) || 0;

async function periodTotals(from: string, to: string, basis: Basis) {
  const day = entryDay(basis);
  const [entries] = await rows<Record<string, unknown>>(sql`
    select count(*) as entries,
           count(distinct r.rider_id) as riders,
           count(distinct lower(trim(rd.email))) filter (where nullif(trim(rd.email), '') is not null) as "riderEmails",
           count(distinct r.event_id) as "eventsWithEntries",
           count(distinct e.club_id) as "clubsWithEntries",
           count(*) filter (where r.payment_status = 'paid' and r.payment_method = 'card') as "cardEntries",
           count(*) filter (where r.payment_status = 'paid' and r.payment_method = 'cash') as "cashEntries",
           count(*) filter (where r.payment_status = 'paid' and coalesce(r.payment_method, '') not in ('card', 'cash')) as "otherPaidEntries",
           count(*) filter (where r.payment_status = 'unpaid') as "unpaidEntries",
           coalesce(sum(r.amount_paid) filter (where r.payment_status = 'paid' and r.payment_method = 'card'), 0) as "cardAmount",
           coalesce(sum(r.amount_paid) filter (where r.payment_status = 'paid' and r.payment_method = 'cash'), 0) as "cashAmount",
           count(*) filter (where r.rm_trackr_purchased) as "rmTrackrSold",
           count(*) filter (where r.transponder_rental) as "transponderRentals"
    from registrations r
    join events e on e.id = r.event_id
    join riders rd on rd.id = r.rider_id
    where ${countedEntry} and ${day} between ${from}::date and ${to}::date
  `);
  const [other] = await rows<Record<string, unknown>>(sql`
    select
      (select count(*) from events ev where ${heldEvent("ev")} and ${eventDay("ev")} between ${from}::date and ${to}::date) as "eventsHeld",
      (select count(*) from clubs c where c.created_at::date between ${from}::date and ${to}::date) as "newClubs",
      (select count(*) from rider_accounts a where a.created_at::date between ${from}::date and ${to}::date) as "newRiderAccounts",
      (select count(*) from riders p where p.created_at::date between ${from}::date and ${to}::date) as "newRiderProfiles"
  `);
  return {
    from, to,
    entries: n(entries?.entries),
    riders: n(entries?.riders),
    riderEmails: n(entries?.riderEmails),
    eventsWithEntries: n(entries?.eventsWithEntries),
    clubsWithEntries: n(entries?.clubsWithEntries),
    eventsHeld: n(other?.eventsHeld),
    newClubs: n(other?.newClubs),
    newRiderAccounts: n(other?.newRiderAccounts),
    newRiderProfiles: n(other?.newRiderProfiles),
    payments: {
      cardEntries: n(entries?.cardEntries),
      cashEntries: n(entries?.cashEntries),
      otherPaidEntries: n(entries?.otherPaidEntries),
      unpaidEntries: n(entries?.unpaidEntries),
      cardAmount: n(entries?.cardAmount),
      cashAmount: n(entries?.cashAmount),
    },
    rmTrackrSold: n(entries?.rmTrackrSold),
    transponderRentals: n(entries?.transponderRentals),
  };
}

// GET /admin/platform-stats?from=YYYY-MM-DD&to=YYYY-MM-DD&groupBy=day|month|year&basis=entered|event
router.get("/admin/platform-stats", async (req, res) => {
  if (!await requirePlatformTeam(req, res)) return;

  const today = isoDay(new Date());
  const groupBy: Unit = req.query.groupBy === "day" || req.query.groupBy === "year" ? req.query.groupBy : "month";
  const basis: Basis = req.query.basis === "event" ? "event" : "entered";
  const defaultFrom = (() => { const d = new Date(`${today}T00:00:00Z`); d.setUTCMonth(d.getUTCMonth() - 11, 1); return isoDay(d); })();
  const from = typeof req.query.from === "string" && req.query.from ? req.query.from : defaultFrom;
  const to = typeof req.query.to === "string" && req.query.to ? req.query.to : today;
  if (!validDate(from) || !validDate(to)) return res.status(400).json({ error: "Pick dates as YYYY-MM-DD." });
  if (from > to) return res.status(400).json({ error: "The start date is after the end date. Pick a start date on or before the end date." });
  const span = daysBetween(from, to) + 1;
  if (groupBy === "day" && span > MAX_DAYS_BY_DAY) return res.status(400).json({ error: "That's too many days to show one by one. Group by month or year, or pick two years or less." });
  if (span > 366 * 30) return res.status(400).json({ error: "Pick a range of 30 years or less." });

  // The same number of days just before, for growth.
  const priorTo = addDays(from, -1);
  const priorFrom = addDays(from, -span);

  const unit = sql.raw(`'${groupBy}'`);
  const step = sql.raw(`interval '1 ${groupBy}'`);
  const day = entryDay(basis);

  const [range, prior, series, clubSnap, riderSnap, eventSnap, timing, trackr, topClubs, states, clubs] = await Promise.all([
    periodTotals(from, to, basis),
    periodTotals(priorFrom, priorTo, basis),

    rows<Record<string, unknown>>(sql`
      with periods as (
        select generate_series(date_trunc(${unit}, ${from}::date), date_trunc(${unit}, ${to}::date), ${step})::date as p
      ),
      ent as (
        select date_trunc(${unit}, ${day})::date as p, count(*) as entries,
               count(distinct r.rider_id) as riders, count(distinct r.event_id) as events,
               count(*) filter (where r.payment_status = 'paid' and r.payment_method = 'card') as card,
               count(*) filter (where r.payment_status = 'paid' and r.payment_method = 'cash') as cash
        from registrations r join events e on e.id = r.event_id
        where ${countedEntry} and ${day} between ${from}::date and ${to}::date
        group by 1
      ),
      held as (
        select date_trunc(${unit}, ${eventDay("ev")})::date as p, count(*) as held
        from events ev where ${heldEvent("ev")} and ${eventDay("ev")} between ${from}::date and ${to}::date
        group by 1
      ),
      nc as (
        select date_trunc(${unit}, c.created_at)::date as p, count(*) as clubs
        from clubs c where c.created_at::date between ${from}::date and ${to}::date group by 1
      ),
      na as (
        select date_trunc(${unit}, a.created_at)::date as p, count(*) as accounts
        from rider_accounts a where a.created_at::date between ${from}::date and ${to}::date group by 1
      )
      select to_char(periods.p, 'YYYY-MM-DD') as period,
             coalesce(ent.entries, 0) as entries, coalesce(ent.riders, 0) as riders,
             coalesce(ent.events, 0) as "eventsWithEntries", coalesce(held.held, 0) as "eventsHeld",
             coalesce(ent.card, 0) as "cardEntries", coalesce(ent.cash, 0) as "cashEntries",
             coalesce(nc.clubs, 0) as "newClubs", coalesce(na.accounts, 0) as "newRiderAccounts"
      from periods
      left join ent on ent.p = periods.p
      left join held on held.p = periods.p
      left join nc on nc.p = periods.p
      left join na on na.p = periods.p
      order by periods.p
    `),

    rows<Record<string, unknown>>(sql`
      with recent as (
        select distinct ev.club_id from events ev
        where ${heldEvent("ev")}
          and ${eventLastDay("ev")} >= current_date - ${ACTIVE_CLUB_DAYS}::int
          and ${eventDay("ev")} <= current_date + ${ACTIVE_CLUB_DAYS}::int
      )
      select count(*) as total,
             count(*) filter (where c.active) as enabled,
             count(*) filter (where not c.active) as disabled,
             count(*) filter (where c.active and c.id in (select club_id from recent)) as active,
             count(*) filter (where c.active and c.id not in (select club_id from recent)
                                and not exists (select 1 from events ev where ev.club_id = c.id and ${heldEvent("ev")})) as "neverRan",
             count(*) filter (where c.stripe_onboarding_complete) as "takingCards"
      from clubs c
    `),

    rows<Record<string, unknown>>(sql`
      select
        (select count(*) from riders) as profiles,
        (select count(distinct r.rider_id) from registrations r join events e on e.id = r.event_id
          where ${countedEntry} and (r.created_at >= now() - interval '12 months'
            or ${eventDay("e")} between current_date - interval '12 months' and current_date)) as "active12m",
        (select count(distinct lower(trim(rd.email))) from registrations r join events e on e.id = r.event_id join riders rd on rd.id = r.rider_id
          where ${countedEntry} and nullif(trim(rd.email), '') is not null and (r.created_at >= now() - interval '12 months'
            or ${eventDay("e")} between current_date - interval '12 months' and current_date)) as "activeEmails12m",
        (select count(*) from rider_accounts) as accounts,
        (select count(distinct t.rider_account_id) from rider_mobile_tokens t) as "appEver",
        (select count(distinct t.rider_account_id) from rider_mobile_tokens t
          where coalesce(t.last_used_at, t.created_at) >= now() - interval '30 days') as "app30d",
        (select count(distinct p.rider_account_id) from rider_push_tokens p) as "pushEnabled"
    `),

    rows<Record<string, unknown>>(sql`
      select count(*) filter (where ${heldEvent("ev")}) as total,
             count(*) filter (where ${heldEvent("ev")} and ${eventLastDay("ev")} >= current_date) as upcoming,
             count(*) filter (where ${heldEvent("ev")} and ${eventLastDay("ev")} < current_date) as past,
             count(*) filter (where ev.is_test = false and ev.status = 'completed') as completed,
             count(*) filter (where ev.is_test = false and ev.status = 'draft' and ${eventLastDay("ev")} >= current_date) as "upcomingDrafts",
             count(*) filter (where ev.is_test) as test
      from events ev
    `),

    rows<Record<string, unknown>>(sql`
      select ev.timing_technology as tech, count(*) as events, count(distinct ev.club_id) as clubs
      from events ev
      where ${heldEvent("ev")} and ${eventDay("ev")} between ${from}::date and ${to}::date
      group by 1 order by 2 desc
    `),

    rows<Record<string, unknown>>(sql`
      select
        (select count(*) from trackr_transponders where status = 'in_stock') as "inStock",
        (select count(*) from trackr_transponders where status = 'sold') as sold,
        (select count(*) from trackr_readers where status = 'active') as readers,
        (select count(*) from trackr_reader_sightings where status = 'pending') as "readersAwaitingReview"
    `),

    rows<Record<string, unknown>>(sql`
      select c.id, c.name, c.state, count(*) as entries, count(distinct r.rider_id) as riders,
             count(distinct r.event_id) as events
      from registrations r join events e on e.id = r.event_id join clubs c on c.id = e.club_id
      where ${countedEntry} and ${day} between ${from}::date and ${to}::date
      group by c.id, c.name, c.state
      order by entries desc, c.name
      limit 10
    `),

    rows<Record<string, unknown>>(sql`
      select upper(trim(e.state)) as state, count(*) as entries, count(distinct r.rider_id) as riders,
             count(distinct r.event_id) as events, count(distinct e.club_id) as clubs
      from registrations r join events e on e.id = r.event_id
      where ${countedEntry} and ${day} between ${from}::date and ${to}::date and nullif(trim(e.state), '') is not null
      group by 1 order by entries desc, 1
    `),

    rows<Record<string, unknown>>(sql`
      select c.id, c.name, c.state, c.active as enabled, to_char(c.created_at, 'YYYY-MM-DD') as "createdAt",
             c.stripe_onboarding_complete as "takingCards",
             (select to_char(max(${eventDay("ev")}), 'YYYY-MM-DD') from events ev
               where ev.club_id = c.id and ${heldEvent("ev")} and ${eventDay("ev")} <= current_date) as "lastEvent",
             (select to_char(min(${eventDay("ev")}), 'YYYY-MM-DD') from events ev
               where ev.club_id = c.id and ${heldEvent("ev")} and ${eventDay("ev")} > current_date) as "nextEvent",
             exists (select 1 from events ev where ev.club_id = c.id and ${heldEvent("ev")}
               and ${eventLastDay("ev")} >= current_date - ${ACTIVE_CLUB_DAYS}::int
               and ${eventDay("ev")} <= current_date + ${ACTIVE_CLUB_DAYS}::int) as "recent",
             (select count(*) from registrations r join events e on e.id = r.event_id
               where e.club_id = c.id and ${countedEntry} and r.created_at >= now() - interval '12 months') as "entries12m"
      from clubs c
      order by c.name
      limit 2000
    `),
  ]);

  const cs = clubSnap[0] ?? {}, rs = riderSnap[0] ?? {}, es = eventSnap[0] ?? {}, ts = trackr[0] ?? {};
  res.setHeader("Cache-Control", "no-store");
  return res.json({
    generatedAt: new Date().toISOString(),
    query: { from, to, groupBy, basis, priorFrom, priorTo },
    definitions: {
      activeClubDays: ACTIVE_CLUB_DAYS,
      activeClub: `Ran an event in the last ${ACTIVE_CLUB_DAYS} days, or has one on the calendar in the next ${ACTIVE_CLUB_DAYS} days. Drafts and test events don't count.`,
      activeRider: "A rider profile with an entry made, or an event raced, in the last 12 months.",
      entries: "Class entries. A rider in two classes is two entries. Voided entries and test events never count.",
    },
    clubs: {
      total: n(cs.total), enabled: n(cs.enabled), disabled: n(cs.disabled), active: n(cs.active),
      inactive: n(cs.enabled) - n(cs.active), neverRan: n(cs.neverRan), takingCards: n(cs.takingCards),
    },
    riders: {
      profiles: n(rs.profiles), active12m: n(rs.active12m), activeEmails12m: n(rs.activeEmails12m),
      accounts: n(rs.accounts), appEver: n(rs.appEver), app30d: n(rs.app30d), pushEnabled: n(rs.pushEnabled),
    },
    events: {
      total: n(es.total), upcoming: n(es.upcoming), past: n(es.past), completed: n(es.completed),
      upcomingDrafts: n(es.upcomingDrafts), test: n(es.test),
    },
    range, prior,
    series: series.map((s) => ({
      period: String(s.period), entries: n(s.entries), riders: n(s.riders), eventsWithEntries: n(s.eventsWithEntries),
      eventsHeld: n(s.eventsHeld), cardEntries: n(s.cardEntries), cashEntries: n(s.cashEntries),
      newClubs: n(s.newClubs), newRiderAccounts: n(s.newRiderAccounts),
    })),
    timing: timing.map((t) => ({ tech: String(t.tech ?? "rfid"), events: n(t.events), clubs: n(t.clubs) })),
    trackr: { inStock: n(ts.inStock), sold: n(ts.sold), readers: n(ts.readers), readersAwaitingReview: n(ts.readersAwaitingReview) },
    topClubs: topClubs.map((c) => ({ id: n(c.id), name: String(c.name), state: String(c.state ?? ""), entries: n(c.entries), riders: n(c.riders), events: n(c.events) })),
    states: states.map((s) => ({ state: String(s.state), entries: n(s.entries), riders: n(s.riders), events: n(s.events), clubs: n(s.clubs) })),
    clubList: clubs.map((c) => ({
      id: n(c.id), name: String(c.name), state: String(c.state ?? ""), enabled: !!c.enabled, createdAt: String(c.createdAt),
      takingCards: !!c.takingCards, lastEvent: (c.lastEvent as string | null) ?? null, nextEvent: (c.nextEvent as string | null) ?? null,
      active: !!c.enabled && !!c.recent, entries12m: n(c.entries12m),
    })),
  });
});

export default router;
