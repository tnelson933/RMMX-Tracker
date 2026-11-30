/**
 * Race points (race-day engine). Pure rules with no database: the cloud API
 * and the desktop's offline server each load a race's rows from their own
 * database, call these, and save the points that come back. Used when a race
 * finishes, for a manual results save, enduro event awards, re-scoring after
 * a table change, and series scoring.
 */
import { formulaPoints } from "./safeFormula";
import { AMA_POINTS, isLowerBetter, olympicPenalty } from "./overallOrder";

/** No scoring table: the current AMA scale (see overallOrder.ts). */
export const FALLBACK_POINTS = AMA_POINTS;

/** Points for one result under a scoring table (shared by event and series scoring). */
export function calcPoints(opts: {
  position: number;
  dnf: boolean;
  dns: boolean;
  totalStarters: number;
  scoringMethod: string;
  pointsScale: number[];
  scoringFormula: string | null;
  mainEventOnly: boolean;
  motoType: string;
  autoDnfEnabled?: boolean;
  autoDnfThreshold?: number;
  lapsCompleted?: number;
  leaderLapsCompleted?: number;
  /** Olympic DNF/DNS scores use the moto's starters (riders who aren't DNS); defaults to totalStarters. */
  classSize?: number;
}): number {
  if (opts.mainEventOnly && opts.motoType !== "main") return 0;
  // Olympic (lowest wins): a DNF or DNS scores a penalty, not 0 (lib/overallOrder.ts).
  const olympic = isLowerBetter(opts.scoringMethod);
  const classSize = opts.classSize ?? opts.totalStarters;
  if (opts.dns) return olympic ? olympicPenalty("dns", classSize) : 0;
  if (opts.dnf) return olympic ? olympicPenalty("dnf", classSize) : 0;

  // Auto DNF: rider completed too few laps vs the leader → treat as DNF for scoring
  if (
    opts.autoDnfEnabled &&
    opts.leaderLapsCompleted != null &&
    opts.leaderLapsCompleted > 0 &&
    opts.lapsCompleted != null &&
    opts.autoDnfThreshold != null
  ) {
    // Laps required = threshold % of the leader's laps, rounded UP: a rider
    // must complete at least the threshold (75% of 7 = 5.25 → 6 laps; 5 is
    // only 71%). The epsilon keeps an exact result (75% of 4 = 3) at 3.
    const minLaps = Math.ceil(opts.leaderLapsCompleted * opts.autoDnfThreshold / 100 - 1e-9);
    if (opts.lapsCompleted < minLaps) return olympic ? olympicPenalty("dnf", classSize) : 0;
  }

  switch (opts.scoringMethod) {
    case "formula":
      if (!opts.scoringFormula) return 0;
      return formulaPoints(opts.scoringFormula, opts.position, opts.totalStarters);
    case "per_rider":
      return Math.max(0, opts.totalStarters - opts.position + 1);
    case "highest_points":
      return opts.pointsScale[opts.position - 1] ?? 0;
    case "lowest_positions":
      return opts.pointsScale[opts.position - 1] ?? opts.position;
    default:
      return FALLBACK_POINTS[opts.position - 1] ?? 0;
  }
}

/** An event's scoring table and its club's Auto DNF setting. */
export interface MotoScoringSettings {
  scoringMethod: string;
  pointsScale: number[];
  scoringFormula: string | null;
  mainEventOnly: boolean;
  autoDnfEnabled?: boolean;
  autoDnfThreshold?: number;
}

/** A scoring table as stored (either server), or none. */
export interface StoredScoringTable {
  scoringMethod: string | null | undefined;
  /** A list, or the desktop's JSON text of one. */
  pointsScale: unknown;
  scoringFormula: string | null | undefined;
  mainEventOnly: boolean | number | null | undefined;
}

/** A club's Auto DNF setting as stored, or none. */
export interface StoredAutoDnf {
  autoDnfEnabled: boolean | number | null | undefined;
  autoDnfThreshold: number | null | undefined;
}

/** Default Auto DNF threshold: a rider must finish 75% of the leader's laps. */
export const DEFAULT_AUTO_DNF_THRESHOLD = 75;

/** A points scale from storage: a list, JSON text of one, or nothing. Anything else is no scale. */
export function parsePointsScale(raw: unknown): number[] {
  let v = raw;
  if (typeof v === "string") {
    try { v = JSON.parse(v); } catch { return []; }
  }
  return Array.isArray(v) ? (v as number[]) : [];
}

/**
 * An event's scoring settings from its scoring table and its club. No table:
 * the AMA scale. Auto DNF is a club setting and applies whatever the table.
 * (SQLite stores true as 1, so 1 and true are the same here.)
 */
export function scoringSettings(table: StoredScoringTable | null | undefined, club: StoredAutoDnf | null | undefined): MotoScoringSettings {
  return {
    scoringMethod: table ? String(table.scoringMethod ?? "highest_points") : "fallback",
    pointsScale: table ? parsePointsScale(table.pointsScale) : [],
    scoringFormula: table?.scoringFormula ?? null,
    mainEventOnly: table?.mainEventOnly === true || table?.mainEventOnly === 1,
    autoDnfEnabled: club?.autoDnfEnabled === true || club?.autoDnfEnabled === 1,
    autoDnfThreshold: club?.autoDnfThreshold ?? DEFAULT_AUTO_DNF_THRESHOLD,
  };
}

/** One result of a moto as the scorer needs it. */
export interface MotoResultInput {
  position: number;
  dnf: boolean | null | undefined;
  dns: boolean | null | undefined;
  /** Laps completed (lap times recorded). */
  lapsCompleted: number;
}

/**
 * Points for every result of one moto from its finishing order, in the same
 * order as `results`. Starters are the riders who aren't DNS; the leader (for
 * Auto DNF) is the rider in 1st who finished.
 */
export function scoreMoto(results: MotoResultInput[], settings: MotoScoringSettings, motoType: string): number[] {
  const totalStarters = results.filter(r => !r.dns).length;
  const leader = results.find(r => r.position === 1 && !r.dnf && !r.dns);
  const leaderLapsCompleted = settings.autoDnfEnabled && leader ? leader.lapsCompleted : undefined;
  return results.map(r => calcPoints({
    position: r.position,
    dnf: !!r.dnf,
    dns: !!r.dns,
    totalStarters,
    ...settings,
    motoType,
    lapsCompleted: r.lapsCompleted,
    leaderLapsCompleted,
  }));
}

/** Laps completed from stored lap times: a list, or the desktop's JSON text of one. */
export function lapsCompleted(lapTimes: unknown): number {
  let v = lapTimes;
  if (typeof v === "string") {
    try { v = JSON.parse(v); } catch { return 0; }
  }
  return Array.isArray(v) ? v.length : 0;
}

/** One stored result of a moto. */
export interface MotoPointsRow {
  id: number;
  position: number;
  dnf: boolean | number | null;
  dns: boolean | number | null;
  lapTimes: unknown;
}

/** Points per result id for one finished moto's stored results (SQLite's 1/0 count as true/false). */
export function scoreMotoRows(rows: MotoPointsRow[], settings: MotoScoringSettings, motoType: string): Map<number, number> {
  const points = scoreMoto(
    rows.map(r => ({ position: r.position, dnf: !!r.dnf, dns: !!r.dns, lapsCompleted: lapsCompleted(r.lapTimes) })),
    settings,
    motoType,
  );
  return new Map(rows.map((r, i) => [r.id, points[i]]));
}

/**
 * How a finished race is scored: practice never is; an enduro test is scored
 * for the whole event (enduroEventAwards); anything else on its own.
 */
export type MotoScoring = "none" | "moto" | "enduro_event";
export function motoScoring(motoType: string | null | undefined): MotoScoring {
  if (motoType === "practice") return "none";
  if (motoType === "enduro_test") return "enduro_event";
  return "moto";
}

/** A rider in an enduro event overall (one class). */
export interface EnduroOverallRiderInput {
  riderId: number;
  position: number;
  enduro?: { status: string } | null;
}

/** One stored enduro test result. */
export interface EnduroResultRow {
  id: number;
  riderId: number;
  dnf: boolean | number | null;
  dns: boolean | number | null;
}

/**
 * Enduro points: one award per rider per event, from their class's event
 * overall position (sum of finished tests plus time-check penalties), scored
 * with the event's table like a main event. The award goes on the rider's
 * latest test result that they finished (else their latest result); their
 * other results get 0, so series totals and the overall count it once. Riders
 * with no completed run or a time-check DQ score 0.
 *
 * `rows` must be the event's finished-test results, latest test first.
 * Returns points per result id; results of riders not in the overall are left out.
 */
export function enduroEventAwards(
  classes: Array<{ riders: EnduroOverallRiderInput[] }>,
  rows: EnduroResultRow[],
  settings: Pick<MotoScoringSettings, "scoringMethod" | "pointsScale" | "scoringFormula">,
): Map<number, number> {
  const out = new Map<number, number>();
  const ranked = (r: EnduroOverallRiderInput) => r.enduro != null && r.enduro.status !== "dq" && r.enduro.status !== "no_time";
  for (const cls of classes) {
    const scored = cls.riders.filter(ranked);
    for (const rider of cls.riders) {
      const award = ranked(rider) ? calcPoints({
        position: rider.position,
        dnf: false,
        dns: false,
        totalStarters: scored.length,
        classSize: cls.riders.length,
        scoringMethod: settings.scoringMethod,
        pointsScale: settings.pointsScale,
        scoringFormula: settings.scoringFormula,
        mainEventOnly: false,
        motoType: "main",
      }) : 0;
      const mine = rows.filter(r => r.riderId === rider.riderId);
      const carrier = mine.find(r => !r.dnf && !r.dns) ?? mine[0];
      for (const r of mine) out.set(r.id, r === carrier ? award : 0);
    }
  }
  return out;
}

/**
 * Results entered by hand that have no finishing place (missing, not a whole
 * number, or below 1). A save with any of these is refused, so a race is never
 * stored with a rider silently in last place. (Enduro tests are exempt: their
 * places come from run times.)
 */
export function resultsMissingPlace<T extends { position?: unknown }>(results: T[]): T[] {
  return results.filter(r => !(typeof r.position === "number" && Number.isInteger(r.position) && r.position >= 1));
}

/** What the organizer is told when a save is refused for a missing place. */
export function missingPlaceMessage(result: { riderName?: unknown; bibNumber?: unknown }): string {
  const name = typeof result.riderName === "string" ? result.riderName.trim() : "";
  const bib = result.bibNumber != null && String(result.bibNumber).trim() !== "" ? String(result.bibNumber).trim() : "";
  const who = name || (bib ? `Rider #${bib}` : "A rider");
  return `${who} has no finishing place. Give every rider a place, then save again.`;
}

/** Did an event edit change its Scoring Format (none and "" are the same: the AMA scale)? */
export function scoringFormatChanged(before: unknown, after: unknown): boolean {
  const id = (v: unknown) => (v == null || v === "" ? null : Number(v));
  return id(before) !== id(after);
}

/**
 * A moto whose results arrived from the desktop app needs its points worked
 * out here: the upload carries positions, laps and DNF/DNS but not points.
 * Only finished races score (practice never does; a race still running is
 * scored when it finishes).
 */
export function motoNeedsScoringAfterPush(moto: { type: string | null; status: string | null } | undefined): boolean {
  return !!moto && moto.status === "completed" && moto.type !== "practice";
}

/**
 * A race can only count toward a series scored the same way: series totals
 * add the points each race stored under its own event's table, so a mismatch
 * (an Olympic event in a points series) would rank the series wrongly.
 */
export const SCORING_STYLE_MISMATCH =
  "This points scoring style does not match the series you have selected. Please update the points scoring style or remove the series this race is tied to.";

/** What decides a result's points: two tables with the same values score the same. */
export interface ScoringStyle {
  scoringMethod: string;
  pointsScale: number[];
  scoringFormula: string | null;
  mainEventOnly: boolean;
}

/**
 * Do two scoring styles give every finish the same points? No table means the
 * AMA scale, so it matches a Highest Points table holding that scale. Trailing
 * zeros in a scale don't matter (a place past the end scores 0 anyway).
 */
export function scoringStylesMatch(a: ScoringStyle, b: ScoringStyle): boolean {
  const norm = (s: ScoringStyle) => {
    const known = ["highest_points", "lowest_positions", "per_rider", "formula"].includes(s.scoringMethod);
    const method = known ? s.scoringMethod : "highest_points";
    let scale = method === "highest_points" || method === "lowest_positions" ? [...(known ? s.pointsScale ?? [] : FALLBACK_POINTS)] : [];
    if (method === "highest_points") while (scale.length && scale[scale.length - 1] === 0) scale = scale.slice(0, -1);
    return JSON.stringify([method, scale, method === "formula" ? (s.scoringFormula ?? "").replace(/\s+/g, "") : "", !!s.mainEventOnly]);
  };
  return norm(a) === norm(b);
}

/**
 * Do a race's stored positions need working out again? Not when they already
 * are a complete finishing order: every place from 1 to the number of results,
 * each used once. (Live timing's placeholder 999, a gap or a repeated place
 * means the order is unfinished.)
 */
export function positionsNeedSorting(positions: number[]): boolean {
  const seen = new Set(positions);
  if (seen.size !== positions.length) return true;
  for (let p = 1; p <= positions.length; p++) if (!seen.has(p)) return true;
  return false;
}
