import { test } from "node:test";
import assert from "node:assert/strict";
import { sectionsMissingGates } from "./enduroGates";

const motos = [
  { id: 2, name: "test 2", type: "enduro_test", motoNumber: 2 },
  { id: 1, name: "test 1", type: "enduro_test", motoNumber: 1 },
  { id: 3, name: "Practice", type: "practice", motoNumber: 0 },
  { id: 4, name: "", type: "enduro_test", motoNumber: 3 },
];

test("lists untimed sections in course order, ignoring other motos", () => {
  assert.deepEqual(sectionsMissingGates(motos, []), [
    "test 1 has no start or end reader",
    "test 2 has no start or end reader",
    "Test 3 has no start or end reader",
  ]);
});

test("names the missing side; a course-wide finish line doesn't count", () => {
  const rows = [
    { motoId: 1, role: "start" },
    { motoId: 2, role: "finish" },
    { motoId: null, role: "finish" },
    { motoId: 4, role: "start" },
    { motoId: 4, role: "finish" },
  ];
  assert.deepEqual(sectionsMissingGates(motos, rows), ["test 1 has no end reader", "test 2 has no start reader"]);
});

test("same-gate sections (one reader, start and end rows) are complete", () => {
  const rows = [1, 2, 4].flatMap(id => [{ motoId: id, role: "start" }, { motoId: id, role: "finish" }]);
  assert.deepEqual(sectionsMissingGates(motos, rows), []);
});
