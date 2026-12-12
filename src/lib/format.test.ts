import { test } from "node:test";
import assert from "node:assert/strict";
import { delta, fmtAgo, fmtCompact, fmtMs, fmtPct, fmtUsd } from "./format";

test("money keeps enough precision for per-call costs", () => {
  assert.equal(fmtUsd(0), "$0");
  assert.equal(fmtUsd(0.0108), "$0.011");
  assert.equal(fmtUsd(0.00002625), "$0.0000263");
  assert.equal(fmtUsd(0.001139), "$0.00114");
  assert.equal(fmtUsd(12.345), "$12.35");
  assert.equal(fmtUsd(null), "—");
});

test("durations, percentages, compact numbers", () => {
  assert.equal(fmtMs(258), "258 ms");
  assert.equal(fmtMs(2693), "2.69 s");
  assert.equal(fmtMs(77602), "77.6 s");
  assert.equal(fmtPct(0.9133), "91.3%");
  assert.equal(fmtCompact(5013), "5K");
  assert.equal(fmtCompact(15030), "15K");
  assert.equal(fmtMs(undefined), "—");
});

test("relative time", () => {
  const now = Date.parse("2026-12-12T12:00:00Z");
  assert.equal(fmtAgo("2026-12-12T11:59:30Z", now), "30s ago");
  assert.equal(fmtAgo("2026-12-12T09:00:00Z", now), "3h ago");
  assert.equal(fmtAgo("2026-12-10T12:00:00Z", now), "2d ago");
});

test("delta is relative change, null without a baseline", () => {
  assert.equal(delta(110, 100), 0.1);
  assert.equal(delta(5, 0), null);
  assert.equal(delta(null, 3), null);
});
