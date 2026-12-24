import assert from "node:assert/strict";
import { test } from "node:test";
import { staffLoginError } from "./login-error.ts";

test("staff sign-in keeps a single generic credential rejection", () => {
  assert.equal(staffLoginError("auth.badCredentials"), "Wrong username or password.");
});

test("staff sign-in distinguishes throttling and invalid form input", () => {
  assert.match(staffLoginError("auth.tooManyAttempts"), /wait before trying again/);
  assert.match(staffLoginError("validation.failed"), /Check your username/);
});

test("service, network and unknown failures never blame credentials or show raw errors", () => {
  for (const code of ["internal", "http 402", "http 500", "net.offline", "net.timeout",
    "csrf.unavailable", "auth.emailNotConfirmed", "private details", ""]) {
    assert.equal(staffLoginError(code), "We couldn’t complete sign-in. Please try again later.");
  }
});
