// Assigning registered RM TrackR units to a club's rental pool. Moved from
// routes/trackr-registry.ts (Phase E): rental routes use it too.
import { db, rentalTranspondersTable, trackrTranspondersTable } from "@workspace/db";
import { inArray } from "drizzle-orm";
import { parsePackingList } from "@workspace/race-day-engine/trackr-registry";

export async function assignToRentalPool(clubId: number, rawNumbers: string[], label: string | null) {
  const { numbers, invalid } = parsePackingList(rawNumbers.join("\n"));
  const units = numbers.length === 0 ? [] : await db.select().from(trackrTranspondersTable)
    .where(inArray(trackrTranspondersTable.transponderNumber, numbers));
  const byNumber = new Map(units.map((u) => [u.transponderNumber, u]));
  const unregistered: string[] = [];
  const inOtherPool: string[] = [];
  const ok: string[] = [];
  for (const n of numbers) {
    const u = byNumber.get(n);
    if (!u) unregistered.push(n);
    else if (u.clubId != null && u.clubId !== clubId) inOtherPool.push(n);
    else ok.push(n);
  }
  let added = 0;
  if (ok.length > 0) {
    await db.transaction(async (tx) => {
      await tx.update(trackrTranspondersTable).set({ clubId, updatedAt: new Date() })
        .where(inArray(trackrTranspondersTable.transponderNumber, ok));
      const inserted = await tx.insert(rentalTranspondersTable)
        .values(ok.map((n) => ({ clubId, transponderNumber: n, label: ok.length === 1 ? label : null })))
        .onConflictDoNothing()
        .returning({ id: rentalTranspondersTable.id });
      added = inserted.length;
    });
  }
  // retired stays in the reply (always empty) for older pages.
  return { added, alreadyListed: ok.length - added, invalid, unregistered, retired: [] as string[], inOtherPool };
}
