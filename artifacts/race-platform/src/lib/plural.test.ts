import { test } from "node:test";
import assert from "node:assert/strict";
import { plural } from "./plural";

test("singular for one, plural otherwise", () => {
  assert.equal(plural(1, "rider"), "1 rider");
  assert.equal(plural(0, "rider"), "0 riders");
  assert.equal(plural(12, "lap"), "12 laps");
});
test("takes an irregular plural", () => {
  assert.equal(plural(1, "class", "classes"), "1 class");
  assert.equal(plural(2, "class", "classes"), "2 classes");
});
