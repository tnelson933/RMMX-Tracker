import { test } from "node:test";
import assert from "node:assert/strict";
import { escapeHtml, parseReport, reportKindLabel } from "./contentSafety";

test("parseReport accepts a profile report with a listed reason", () => {
  assert.deepEqual(parseReport({ kind: "profile", reason: "Hateful or offensive" }), { kind: "profile", reason: "Hateful or offensive", details: null });
});

test("parseReport rejects an unknown kind or reason", () => {
  assert.ok("error" in parseReport({ kind: "comment", reason: "Hateful or offensive" }));
  assert.ok("error" in parseReport({ kind: "photo", reason: "I don't like them" }));
  assert.ok("error" in parseReport(undefined));
});

test("'Something else' needs details; details are trimmed and capped", () => {
  assert.ok("error" in parseReport({ kind: "live", reason: "Something else", details: "   " }));
  const r = parseReport({ kind: "live", reason: "Something else", details: `  ${"x".repeat(800)}  ` });
  assert.ok(!("error" in r) && r.details!.length === 500);
});

test("escapeHtml and kind labels", () => {
  assert.equal(escapeHtml(`<b>"Tom" & 'Jo'</b>`), "&lt;b&gt;&quot;Tom&quot; &amp; &#39;Jo&#39;&lt;/b&gt;");
  assert.equal(reportKindLabel("photo"), "photos");
  assert.equal(reportKindLabel("live"), "live video");
});
