import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import { createReconnectBudget, isLiveStation } from "../../frontend/src/media/policy.ts";

test("only a station stream is treated as live radio", () => {
  for (const src of [
    "/media/stream/station/3",
    "/api/media/stream/station/3?token=abc",
    "https://host.example/aurral/api/media/stream/station/3",
  ]) {
    assert.equal(isLiveStation({ src }), true, src);
  }
  for (const src of ["/api/library/stream/1/2", "https://radio.example/stream", "", null]) {
    assert.equal(isLiveStation({ src }), false, String(src));
  }
});

test("a dropped station is retried a few times and then given up", () => {
  const retry = createReconnectBudget();
  assert.deepEqual(
    [0, 1000, 2000, 3000].map((at) => retry("a", at)),
    [true, true, true, false],
  );
  assert.equal(retry("b", 3000), true);
  assert.equal(retry("a", 100_000), true);
});
