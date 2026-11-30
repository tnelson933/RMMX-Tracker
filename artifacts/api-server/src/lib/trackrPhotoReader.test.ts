import assert from "node:assert/strict";
import test from "node:test";
import { cleanPhotoRead, PHOTO_READER_TYPES } from "./trackrPhotoReader";

test("photo reader: numbers are normalized, de-duplicated, and an unsure read stays unsure", () => {
  const r = cleanPhotoRead({
    transponders: [
      { id: "1A2B3C", confidence: "clear" },
      { id: "1a2b 3d", confidence: "clear" },
      { id: "1A2B3C", confidence: "unsure" },
      { id: "1A2B-3E", confidence: "unsure" },
      { id: "MODEL X-200", confidence: "clear" },
      { id: "1234567890", confidence: "clear" },
      { id: "", confidence: "clear" },
    ],
    notes: "6 transponders visible; one label is cut off.",
  });
  assert.deepEqual(r.found, [
    { number: "1a2b3c", confidence: "unsure" },
    { number: "1a2b3d", confidence: "clear" },
    { number: "1a2b3e", confidence: "unsure" },
  ]);
  assert.deepEqual(r.invalid, ["MODEL X-200", "1234567890"]);
  assert.equal(r.notes, "6 transponders visible; one label is cut off.");
});

test("photo reader: a malformed answer gives an empty, safe result", () => {
  assert.deepEqual(cleanPhotoRead(null), { found: [], invalid: [], notes: "" });
  assert.deepEqual(cleanPhotoRead({ transponders: "nope", notes: 5 }), { found: [], invalid: [], notes: "" });
  assert.deepEqual(cleanPhotoRead({ transponders: [{ id: "abcde", confidence: "maybe" }] }).found, [{ number: "abcde", confidence: "unsure" }]);
});

test("photo reader: photos and PDFs only", () => {
  assert.equal(PHOTO_READER_TYPES["image/jpeg"], "image");
  assert.equal(PHOTO_READER_TYPES["application/pdf"], "document");
  assert.equal(PHOTO_READER_TYPES["text/csv"], undefined);
  assert.equal(PHOTO_READER_TYPES["image/heic"], undefined);
});

test("photo reader: a short unit number printed on a cap (e.g. 120) is never taken as an ID", () => {
  const r = cleanPhotoRead({ transponders: [{ id: "120", confidence: "clear" }, { id: "1A420078", confidence: "clear" }, { id: "115", confidence: "clear" }], notes: "" });
  assert.deepEqual(r.found, [{ number: "1a420078", confidence: "clear" }]);
  assert.deepEqual(r.invalid, ["120", "115"]);
});
