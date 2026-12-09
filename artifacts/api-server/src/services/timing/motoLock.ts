// ── Per-moto async lock ────────────────────────────────────────────────────────
// Node.js yields at every `await`, so two simultaneous requests can interleave:
//   both read the same prev-crossings list → both compute lap #N → positions flip.
// This lock serialises all crossing processing for a given moto, preventing
// duplicate lap numbers and position collisions under real-track load.
//
// There must be exactly one lock map in the process: every caller imports it
// from here (routes/timing.ts re-exports it for older imports).
const motoLocks = new Map<number, Promise<void>>();

export function withMotoLock<T>(motoId: number, fn: () => Promise<T>): Promise<T> {
  let unlock!: () => void;
  const token = new Promise<void>(r => { unlock = r; });
  const prev = motoLocks.get(motoId) ?? Promise.resolve();
  motoLocks.set(motoId, prev.then(() => token));
  return prev.then(() => fn()).finally(unlock);
}
