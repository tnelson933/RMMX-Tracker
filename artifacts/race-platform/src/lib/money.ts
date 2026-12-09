/**
 * Dollar amounts the same way everywhere: "$1,250.00", and "-$5.00" for a
 * refund (not "$-5.00"). Accepts numbers or numeric strings from the API.
 */
const usd = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });

export function formatMoney(amount: number | string | null | undefined): string {
  const n = Number(amount ?? 0);
  return usd.format(Number.isFinite(n) ? n : 0);
}
