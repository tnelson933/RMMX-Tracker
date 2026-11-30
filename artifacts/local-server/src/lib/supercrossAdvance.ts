// Supercross: the top finishers of a class's heats go to its Main Event
// (rules in lib/race-day-engine/src/lineups.ts, shared with the website).
import { getDb } from "../db";
import { buildMainLineup } from "./lineupData";

/**
 * A heat just finished: on a Supercross (Main Event Only) table, once every
 * heat of the class is finished, fill the Main Event with the top 30% of the
 * average heat (at least 1 per heat), as the website does by itself.
 */
export function autoAdvanceAfterHeat(motoId: number): void {
  try {
    const db = getDb();
    const moto = db.prepare("SELECT id, event_id, race_class, type FROM motos WHERE id = ?").get(motoId) as any;
    if (!moto || moto.type !== "heat" || !moto.race_class) return;
    const table = db.prepare(
      "SELECT pt.main_event_only FROM events e JOIN points_tables pt ON pt.id = e.scoring_table_id WHERE e.id = ?",
    ).get(moto.event_id) as { main_event_only: number } | undefined;
    if (table?.main_event_only !== 1) return;
    const built = buildMainLineup(db, moto.event_id, moto.race_class, "auto");
    if (typeof built === "string") return;
    db.prepare("UPDATE motos SET lineup = ? WHERE id = ?").run(JSON.stringify(built.lineup), built.mainId);
  } catch (err) {
    console.warn(`[motos] could not advance heat ${motoId} to the main:`, err instanceof Error ? err.message : err);
  }
}
