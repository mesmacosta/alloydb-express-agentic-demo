import assert from "node:assert/strict";
import test from "node:test";
import {
  formatListenUrl,
  isAllowedLocalHostname,
  isExactAllowedOrigin,
  parseAllowedLocalHost,
} from "../src/host-guard.js";

test("isAllowedLocalHostname accepts only loopback hostnames", () => {
  assert.equal(isAllowedLocalHostname("localhost"), true);
  assert.equal(isAllowedLocalHostname("127.0.0.1"), true);
  assert.equal(isAllowedLocalHostname("[::1]"), true);
  assert.equal(isAllowedLocalHostname("::1"), false);
  assert.equal(isAllowedLocalHostname("evil.com"), false);
});

test("parseAllowedLocalHost accepts valid loopback hosts and ports", () => {
  const cases = [
    ["localhost", "localhost", null],
    ["LOCALHOST:3000", "localhost", 3000],
    ["127.0.0.1", "127.0.0.1", null],
    ["127.0.0.1:3000", "127.0.0.1", 3000],
    ["[::1]", "[::1]", null],
    ["[::1]:3000", "[::1]", 3000],
    ["[::1]:8080", "[::1]", 8080],
    ["localhost:65535", "localhost", 65535],
    ["127.0.0.1:1", "127.0.0.1", 1],
  ];

  for (const [input, expectedHostname, expectedPort] of cases) {
    assert.deepEqual(
      parseAllowedLocalHost(input),
      { ok: true, hostname: expectedHostname, port: expectedPort },
      `Expected valid host: ${input}`
    );
  }
});

test("parseAllowedLocalHost rejects malformed, injected, and non-loopback hosts", () => {
  const invalidCases = [
    undefined,
    null,
    "",
    "evil.com",
    "127.0.0.1.evil.com",
    "2130706433:3000",
    "localhost@evil.com",
    "[::1]@evil.com",
    "localhost/path",
    "localhost\\path",
    "localhost?q=1",
    "localhost:3000#x",
    "localhost:0",
    "localhost:080",
    "localhost:65536",
    "localhost\r\nX-Injected: 1",
    " localhost",
    "localhost ",
    "::1",
    "::1:3000",
    "localhost:",
  ];

  for (const input of invalidCases) {
    assert.deepEqual(
      parseAllowedLocalHost(input),
      { ok: false, hostname: null, port: null },
      `Expected rejected host: ${String(input)}`
    );
  }
});

test("isExactAllowedOrigin enforces http loopback scheme and exact active port", () => {
  assert.equal(isExactAllowedOrigin("http://127.0.0.1:3000", 3000), true);
  assert.equal(isExactAllowedOrigin("http://localhost:3000", 3000), true);
  assert.equal(isExactAllowedOrigin("http://[::1]:3000", 3000), true);
  assert.equal(isExactAllowedOrigin("http://127.0.0.1", 80), true);

  assert.equal(isExactAllowedOrigin("http://localhost:5173", 3000), false);
  assert.equal(isExactAllowedOrigin("https://127.0.0.1:3000", 3000), false);
  assert.equal(isExactAllowedOrigin("null", 3000), false);
  assert.equal(isExactAllowedOrigin("", 3000), false);
  assert.equal(isExactAllowedOrigin("http://127.0.0.1:3000/", 3000), false);
  assert.equal(isExactAllowedOrigin("http://evil.com:3000", 3000), false);
  assert.equal(isExactAllowedOrigin("http://127.0.0.1:3000", 0), false);
});

test("formatListenUrl brackets bare IPv6 literals cleanly", () => {
  assert.equal(formatListenUrl("127.0.0.1", 3000), "http://127.0.0.1:3000");
  assert.equal(formatListenUrl("localhost", 3000), "http://localhost:3000");
  assert.equal(formatListenUrl("::1", 3000), "http://[::1]:3000");
  assert.equal(formatListenUrl("[::1]", 8080), "http://[::1]:8080");
});
