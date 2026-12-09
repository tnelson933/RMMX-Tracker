/** "14:05" or "14:05:00" from the server → "2:05 PM". Anything unparseable is shown as given. */
export function fmtStartTime(t: string | null | undefined): string {
  if (!t) return "";
  const [hStr, mStr] = t.split(":");
  const h = parseInt(hStr, 10);
  const m = parseInt(mStr ?? "0", 10);
  if (isNaN(h)) return t;
  const ampm = h < 12 ? "AM" : "PM";
  const h12 = h === 0 ? 12 : h > 12 ? h - 12 : h;
  return `${h12}:${String(m).padStart(2, "0")} ${ampm}`;
}

/** A birth date typed as YYYY-MM-DD: empty is allowed, anything else must be a real past date. */
export function birthDateProblem(v: string | null | undefined): string | null {
  const t = (v ?? "").trim();
  if (!t) return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(t);
  const d = m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : null;
  if (!m || !d || d.getMonth() !== Number(m[2]) - 1 || d.getDate() !== Number(m[3]) || d > new Date() || Number(m[1]) < 1900) {
    return "Enter the birth date as YYYY-MM-DD, for example 2012-04-30.";
  }
  return null;
}
