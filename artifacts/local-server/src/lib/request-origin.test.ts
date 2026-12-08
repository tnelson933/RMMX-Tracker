/**
 * Host and Origin checks that keep web pages on the timing laptop (DNS
 * rebinding) away from the offline race server.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { isAllowedHostHeader, isAllowedBrowserOrigin } from "./request-origin";

test("loopback names and IP addresses are accepted as Host", () => {
  for (const host of [
    "127.0.0.1:9090",
    "localhost:9090",
    "localhost",
    "rmtracker.localhost:19869",
    "[::1]:9090",
    "192.168.1.20:9090",
  ]) {
    assert.equal(isAllowedHostHeader(host), true, host);
  }
});

test("other host names are refused (DNS rebinding)", () => {
  for (const host of [
    "evil.example.com:9090",
    "127.0.0.1.evil.example:9090",
    "localhost.evil.example",
    "rmroost.com",
    "",
    undefined,
    "bad host:9090",
  ]) {
    assert.equal(isAllowedHostHeader(host), false, String(host));
  }
});

test("browser origins: own IP origin yes, rebinding origin no", () => {
  assert.equal(isAllowedBrowserOrigin("http://127.0.0.1:9090", "127.0.0.1:9090"), true);
  assert.equal(isAllowedBrowserOrigin("http://192.168.1.20:9090", "192.168.1.20:9090"), true);
  assert.equal(isAllowedBrowserOrigin("http://evil.example.com:9090", "evil.example.com:9090"), false);
});
