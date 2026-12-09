import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";

register("./ts-resolve-hooks.mjs", import.meta.url);

const settings = await import("../shared/steer-settings.ts");

const TUPLE = { provider: "codex", model: "gpt-6.2-sol", thinking: "high", speed: "default" };

test("thinking normalizes empty and explicit default to null", () => {
  assert.equal(settings.normalizeThinking(null), null);
  assert.equal(settings.normalizeThinking(""), null);
  assert.equal(settings.normalizeThinking("  "), null);
  assert.equal(settings.normalizeThinking("default"), null);
  assert.equal(settings.normalizeThinking("Default"), null);
  assert.equal(settings.normalizeThinking("high"), "high");
  assert.equal(settings.normalizeThinking(" high "), "high");
});

test("speed comes from live options, null when the route reports none", () => {
  assert.equal(settings.speedOfLiveOptions("claude", "m", { fast_mode: true }), "fast");
  assert.equal(settings.speedOfLiveOptions("claude", "m", { fast_mode: false }), "standard");
  assert.equal(settings.speedOfLiveOptions("codex", "m", { service_tier: " Flex " }), "flex");
  assert.equal(settings.speedOfLiveOptions("codex", "m", {}), null);
  assert.equal(settings.speedOfLiveOptions("codex", "m", null), null);
});

test("tuple equality compares normalized settings", () => {
  const current = { provider: "Codex", model: "gpt-6.2-sol", thinking: "default", speed: "Default" };
  const requested = { provider: "codex", model: "gpt-6.2-sol", thinking: null, speed: "default" };
  assert.equal(settings.tuplesEqual(current, requested), true);
  assert.equal(settings.tuplesEqual(TUPLE, { ...TUPLE, thinking: "low" }), false);
  assert.equal(settings.tuplesEqual(TUPLE, { ...TUPLE, speed: "fast" }), false);
  assert.equal(settings.tuplesEqual(TUPLE, { ...TUPLE, model: "gpt-5.5" }), false);
});
