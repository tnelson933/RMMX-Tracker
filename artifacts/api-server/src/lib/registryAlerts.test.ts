import { test } from "node:test";
import assert from "node:assert/strict";
import { clearRegistryAlerts, clearRegistryAlertsFor, recordRegistryAlert, registryAlerts } from "./registryAlerts";

test("registering a reader clears its alerts from every club, and nothing else", () => {
  const [a, b] = [910001, 910002];
  recordRegistryAlert(a, { kind: "reader", key: "U782", message: "U782 isn't registered" });
  recordRegistryAlert(b, { kind: "reader", key: "U782", message: "U782 isn't registered" });
  recordRegistryAlert(a, { kind: "reader", key: "U575", message: "U575 isn't registered" });
  recordRegistryAlert(a, { kind: "transponder", key: "U782", message: "a transponder with the same text" });

  clearRegistryAlertsFor("reader", "U782");

  assert.deepEqual(registryAlerts(a).map((x) => `${x.kind}:${x.key}`).sort(), ["reader:U575", "transponder:U782"]);
  assert.deepEqual(registryAlerts(b), []);
  clearRegistryAlerts(a);
});
