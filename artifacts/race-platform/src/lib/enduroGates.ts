// Enduro sections that can't be timed yet: the Readers card on Race Day Management
// warns about each one and sends the organizer to Course Map.

/**
 * Sections missing a start or end reader, in course order, e.g.
 * "test 1 has no start reader". Same-gate sections save both a start and an end row.
 */
export function sectionsMissingGates(
  motos: Array<{ id: number; name?: string | null; type?: string | null; motoNumber?: number | null }>,
  assignments: Array<{ motoId?: number | null; role: string }>,
): string[] {
  return motos
    .filter(m => m.type === "enduro_test")
    .sort((a, b) => (a.motoNumber ?? 0) - (b.motoNumber ?? 0))
    .flatMap(m => {
      const has = (role: string) => assignments.some(a => a.motoId === m.id && a.role === role);
      const start = has("start");
      const end = has("finish");
      if (start && end) return [];
      const name = m.name?.trim() || `Test ${m.motoNumber ?? m.id}`;
      const missing = !start && !end ? "no start or end reader" : !start ? "no start reader" : "no end reader";
      return [`${name} has ${missing}`];
    });
}
