import { test } from "node:test";
import assert from "node:assert/strict";
import { formatMoney } from "./money";

test("formats dollars with thousands separators", () => {
  assert.equal(formatMoney(1250), "$1,250.00");
  assert.equal(formatMoney("35"), "$35.00");
  assert.equal(formatMoney(0.5), "$0.50");
});
test("puts the minus sign before the dollar sign", () => {
  assert.equal(formatMoney(-5), "-$5.00");
});
test("treats missing or bad values as zero", () => {
  assert.equal(formatMoney(null), "$0.00");
  assert.equal(formatMoney(undefined), "$0.00");
  assert.equal(formatMoney("abc"), "$0.00");
});
