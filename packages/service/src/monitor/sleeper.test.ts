import { deepStrictEqual as assertEquals } from "node:assert/strict";
import { test } from "bun:test";
import { decideIdleAction } from "./sleeper.ts";

const CONFIG = { stopAfterMs: 300_000 };

test("busy while running → no action", () => {
  assertEquals(
    decideIdleAction("running", true, 10_000, CONFIG),
    { action: "none" },
  );
});

test("idle below stop threshold → no action", () => {
  assertEquals(
    decideIdleAction("running", false, 299_000, CONFIG),
    { action: "none" },
  );
});

test("idle at/over stop threshold → stop", () => {
  const decision = decideIdleAction("running", false, 300_000, CONFIG);
  assertEquals(decision.action, "stop");
  if (decision.action === "stop") {
    assertEquals(decision.reason.includes("stopAfterMs"), true);
  }
});

test("stop disabled when stopAfterMs is 0", () => {
  assertEquals(
    decideIdleAction("running", false, 10_000_000, { stopAfterMs: 0 }),
    { action: "none" },
  );
});

test("idle while stopped → no action", () => {
  assertEquals(decideIdleAction("stopped", false, 10_000_000, CONFIG), {
    action: "none",
  });
});
