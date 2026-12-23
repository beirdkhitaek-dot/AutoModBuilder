"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const {
  createBuildAccessToken,
  decryptSession,
  encryptSession,
  verifyBuildAccessToken,
} = require("../index");

test("encrypts sessions and rejects tampered cookies", () => {
  const secret = "test-only-session-secret";
  const payload = {
    login: "modder",
    expiresAt: Date.now() + 60_000,
  };
  const cookie = encryptSession(payload, secret);
  const tampered = `${cookie.slice(0, 20)}${cookie[20] === "A" ? "B" : "A"}${cookie.slice(21)}`;
  assert.deepEqual(decryptSession(cookie, secret), payload);
  assert.equal(decryptSession(tampered, secret), null);
  assert.equal(decryptSession(cookie, "different-secret"), null);
});

test("rejects expired encrypted sessions", () => {
  const cookie = encryptSession({
    login: "modder",
    expiresAt: Date.now() - 1,
  }, "test-only-session-secret");
  assert.equal(decryptSession(cookie, "test-only-session-secret"), null);
});

test("build access tokens are signed, user-bound, and expire", () => {
  const secret = "test-only-session-secret";
  const now = Date.now();
  const token = createBuildAccessToken("Modder", "1234abcd1234abcd1234abcd1234abcd", secret, now);
  assert.equal(
    verifyBuildAccessToken(token, "modder", "1234abcd1234abcd1234abcd1234abcd", secret, now),
    true,
  );
  assert.equal(
    verifyBuildAccessToken(token, "another-user", "1234abcd1234abcd1234abcd1234abcd", secret, now),
    false,
  );
  assert.equal(
    verifyBuildAccessToken(token, "modder", "different-build", secret, now),
    false,
  );
  assert.equal(
    verifyBuildAccessToken(token, "modder", "1234abcd1234abcd1234abcd1234abcd", secret, now + 15 * 24 * 60 * 60 * 1000),
    false,
  );
});
