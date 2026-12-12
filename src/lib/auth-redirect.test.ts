import { test } from "node:test";
import assert from "node:assert/strict";
import { safeCallbackPath, signInPath } from "./auth-redirect";

test("same-origin paths pass through", () => {
  assert.equal(safeCallbackPath("/projects/abc/traces?page=2"), "/projects/abc/traces?page=2");
});

test("anything that could leave the site falls back", () => {
  for (const bad of ["https://evil.com", "//evil.com", "/\\evil.com", "evil.com", "javascript:alert(1)", "", null, undefined]) {
    assert.equal(safeCallbackPath(bad as string | null | undefined), "/projects", String(bad));
  }
});

test("signInPath encodes the destination", () => {
  assert.equal(signInPath("/projects/a?x=1&y=2"), "/login?callbackUrl=%2Fprojects%2Fa%3Fx%3D1%26y%3D2");
  assert.equal(signInPath("https://evil.com"), "/login?callbackUrl=%2Fprojects");
});
