import assert from "node:assert/strict";
import test from "node:test";
import { clientAddress, isCloudflareEdge } from "./clientAddress";

const req = (ip: string, cf?: string) => ({ ip, headers: cf ? { "cf-connecting-ip": cf } : {} }) as any;

test("Cloudflare's visitor address is used only for requests from a Cloudflare edge", () => {
  assert.equal(clientAddress(req("172.68.1.2", "203.0.113.9")), "203.0.113.9");
  assert.equal(clientAddress(req("::ffff:162.158.3.4", "203.0.113.9")), "203.0.113.9");
  assert.equal(clientAddress(req("2606:4700::1", "2001:db8::5")), "2001:db8::5");
});

test("a forged visitor header from anywhere else is ignored", () => {
  assert.equal(clientAddress(req("198.51.100.7", "203.0.113.9")), "198.51.100.7");
  assert.equal(clientAddress(req("198.51.100.7", "203.0.113.10")), "198.51.100.7");
  assert.equal(clientAddress(req("172.68.1.2", "not-an-ip")), "172.68.1.2");
  assert.equal(clientAddress(req("::ffff:198.51.100.7")), "198.51.100.7");
});

test("edge check", () => {
  assert.equal(isCloudflareEdge("104.16.0.1"), true);
  assert.equal(isCloudflareEdge("8.8.8.8"), false);
  assert.equal(isCloudflareEdge(undefined), false);
});
