import { test } from "node:test";
import assert from "node:assert/strict";
import { InquiryRateLimiter, isHoneypotFilled, parseInquiry, parseInquiryUpdate } from "./organizerInquiry";

const valid = {
  name: "  Sam Example ", email: "Sam@Example.com", phone: "", clubName: "Example MX Park", state: "UT",
  ridersPerEvent: "100–250", eventsPerYear: "", message: "We run about six races a year and want live timing.",
};

test("parseInquiry trims, lower-cases the email and blanks optional fields", () => {
  const r = parseInquiry(valid);
  assert.ok(!("error" in r));
  assert.equal(r.name, "Sam Example");
  assert.equal(r.email, "sam@example.com");
  assert.equal(r.phone, null);
  assert.equal(r.ridersPerEvent, "100–250");
  assert.equal(r.eventsPerYear, null);
});

test("parseInquiry rejects missing or bad fields", () => {
  assert.ok("error" in parseInquiry(undefined));
  assert.ok("error" in parseInquiry({ ...valid, name: "" }));
  assert.ok("error" in parseInquiry({ ...valid, email: "not-an-email" }));
  assert.ok("error" in parseInquiry({ ...valid, phone: "call me" }));
  assert.ok("error" in parseInquiry({ ...valid, clubName: " " }));
  assert.ok("error" in parseInquiry({ ...valid, state: "" }));
  assert.ok("error" in parseInquiry({ ...valid, message: "hi" }));
  assert.ok("error" in parseInquiry({ ...valid, ridersPerEvent: "a million" }));
});

test("parseInquiry caps long text", () => {
  const r = parseInquiry({ ...valid, message: "x".repeat(10_000) });
  assert.ok(!("error" in r) && r.message.length === 4000);
});

test("honeypot", () => {
  assert.equal(isHoneypotFilled(valid), false);
  assert.equal(isHoneypotFilled({ ...valid, website: "http://spam.example" }), true);
  assert.equal(isHoneypotFilled({ ...valid, website: "  " }), false);
});

test("parseInquiryUpdate", () => {
  assert.deepEqual(parseInquiryUpdate({ status: "contacted" }), { status: "contacted" });
  assert.deepEqual(parseInquiryUpdate({ notes: "  Called, sending a quote " }), { notes: "Called, sending a quote" });
  assert.deepEqual(parseInquiryUpdate({ notes: "" }), { notes: null });
  assert.ok("error" in parseInquiryUpdate({ status: "won" }));
  assert.ok("error" in parseInquiryUpdate({}));
});

test("rate limiter allows max per window, then resets", () => {
  const l = new InquiryRateLimiter(2, 1000);
  assert.equal(l.allow("a", 0), true);
  assert.equal(l.allow("a", 10), true);
  assert.equal(l.allow("a", 20), false);
  assert.equal(l.allow("b", 20), true);
  assert.equal(l.allow("a", 1000), true);
});
