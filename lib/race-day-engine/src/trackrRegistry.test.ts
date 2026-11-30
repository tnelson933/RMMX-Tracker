import assert from "node:assert/strict";
import test from "node:test";
import {
  classifyRead,
  isTrackrRead,
  normalizeReaderMachineId,
  parsePackingList,
  registryKeys,
  trackrNumberMessage,
  unregisteredTransponderAlert,
} from "./trackrRegistry";

// ── Rules (no database) ─────────────────────────────────────────────────────

test("an RM TrackR read: machine ID, RM TrackR source, RM TrackR reader, or an RM TrackR-shaped tag", () => {
  assert.equal(isTrackrRead({ tag: "E2801160600002", machineId: "0F2A11" }), true);
  assert.equal(isTrackrRead({ tag: "1a2b3c", source: "connector_live_tcp" }), true);
  assert.equal(isTrackrRead({ tag: "1a2b3c", source: "f2000_rewind" }), true);
  assert.equal(isTrackrRead({ tag: "anything", readerType: "active_transponder" }), true);
  // Facility URL, no reader identity: decided by the tag's shape.
  assert.equal(isTrackrRead({ tag: "1A2B3C" }), true);
  assert.equal(isTrackrRead({ tag: "E28011606000020866D0A1B2" }), false);
  // A passive reader's reads stay open, even short ones (hand-scanned stickers).
  assert.equal(isTrackrRead({ tag: "1234", readerType: "rfid" }), false);
  // An unknown source doesn't make a passive read an RM TrackR one.
  assert.equal(isTrackrRead({ tag: "E28011606000020866D0A1B2", source: "reader_token_ingest" }), false);
});

test("machine IDs are compared trimmed and upper-case", () => {
  assert.equal(normalizeReaderMachineId(" 0f2a11 "), "0F2A11");
  assert.equal(normalizeReaderMachineId(""), null);
  assert.equal(normalizeReaderMachineId("bad id"), null);
  assert.equal(normalizeReaderMachineId(null), null);
});

test("packing list: any separator, 0x prefix dropped, duplicates once, headers reported", () => {
  const list = parsePackingList("Transponder ID\n1A2B3C\n0x1a2b3d, 1a2b3e;1a2b3c\t1A2B3F\nnot-a-tag 1234567890");
  assert.deepEqual(list.numbers, ["1a2b3c", "1a2b3d", "1a2b3e", "1a2b3f"]);
  assert.deepEqual(list.invalid, ["Transponder", "ID", "not-a-tag", "1234567890"]);
  assert.deepEqual(parsePackingList("").numbers, []);
});

test("messages name the number and what to do", () => {
  assert.equal(trackrNumberMessage("1a2b3c", "registered"), null);
  assert.match(trackrNumberMessage("1a2b3c", "unregistered")!, /1a2b3c isn't a registered RM TrackR/);
  assert.match(trackrNumberMessage("1a2b3c", "retired")!, /retired/);
  assert.equal(unregisteredTransponderAlert("1A2B3C", "Finish loop"), "Unregistered transponder 1a2b3c seen at Finish loop. It isn't timed.");
  assert.equal(unregisteredTransponderAlert("1a2b3c", null), "Unregistered transponder 1a2b3c seen at the loop. It isn't timed.");
});

test("classifyRead: reader first (403), then transponder (409); non-RM TrackR reads pass", () => {
  const passive = { tag: "E28011606000020866D0A1B2" };
  assert.equal(registryKeys(passive), null);
  assert.deepEqual(classifyRead(passive, null, {}), { ok: true, trackr: false });

  const read = { tag: "1A2B3C", machineId: "0f2a11", where: "Finish" };
  const keys = registryKeys(read);
  assert.deepEqual(keys, { machineId: "0F2A11", tag: "1a2b3c" });
  assert.deepEqual(classifyRead(read, keys, { reader: "registered", transponder: "registered" }), { ok: true, trackr: true });

  const badTag = classifyRead(read, keys, { reader: "registered", transponder: "unregistered" });
  assert.deepEqual(badTag, { ok: false, status: 409, message: "Unregistered transponder 1a2b3c seen at Finish. It isn't timed.", alert: { kind: "transponder", key: "1a2b3c" } });
  const retired = classifyRead(read, keys, { reader: "registered", transponder: "retired" });
  assert.equal(!retired.ok && retired.message, "Retired transponder 1a2b3c seen at Finish. It isn't timed.");

  for (const reader of ["unregistered", "retired", null] as const) {
    const r = classifyRead(read, keys, { reader, transponder: "registered" });
    assert.equal(!r.ok && r.status, 403, `reader ${reader}`);
    assert.deepEqual(!r.ok && r.alert, { kind: "reader", key: "0F2A11" });
  }
  // No machine ID at all (an old RM Connect or desktop): refused, told to update.
  const old = { tag: "1a2b3c", source: "connector_live_tcp", where: "Start" };
  const r = classifyRead(old, registryKeys(old), { reader: "registered", transponder: "registered" });
  assert.equal(!r.ok && r.status, 403);
  assert.match(!r.ok ? r.message : "", /didn't send its machine ID/);
});

test("classifyRead: an RM TrackR read sent without a paired key is refused first (401)", () => {
  const read = { tag: "1a2b3c", machineId: "0F2A11", where: "Finish" };
  const r = classifyRead(read, registryKeys(read), { reader: "registered", transponder: "registered", paired: false });
  assert.equal(!r.ok && r.status, 401);
  assert.deepEqual(!r.ok && r.alert, { kind: "reader", key: "unpaired:0F2A11" });
  // The desktop's own server doesn't pass `paired`: only the registry decides.
  assert.deepEqual(classifyRead(read, registryKeys(read), { reader: "registered", transponder: "registered" }), { ok: true, trackr: true });
});
