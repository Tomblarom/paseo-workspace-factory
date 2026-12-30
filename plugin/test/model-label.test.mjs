import assert from "node:assert/strict";
import test from "node:test";
import { modelDisplayName, profileCatalogLabels, profileCatalogProblem } from "../shared/model-label.ts";

test("model display name prefers a distinct catalog label", () => {
  assert.equal(modelDisplayName("gpt-6.1-terra", "GPT-6.1 Terra"), "GPT-6.1 Terra");
  assert.equal(modelDisplayName("claude-opus-5-5", "Opus 5.5"), "Opus 5.5");
});

test("model display name formats a label that only repeats the ID", () => {
  assert.equal(modelDisplayName("gpt-6.2-sol", "gpt-6.2-sol"), "GPT-6.2 Sol");
  assert.equal(modelDisplayName("gpt-6.2-astra"), "GPT-6.2 Astra");
  assert.equal(modelDisplayName("muse-spark-1.3-contributor", null), "Muse Spark 1.3 Contributor");
});

test("model display name keeps non-slug IDs and handles missing values", () => {
  assert.equal(modelDisplayName("anthropic/claude-opus-5-5"), "anthropic/claude-opus-5-5");
  assert.equal(modelDisplayName("us.anthropic.claude:1"), "us.anthropic.claude:1");
  assert.equal(modelDisplayName(null, null), null);
  assert.equal(modelDisplayName("", "  "), null);
});

test("settings profile hints prefer native catalog labels for the provider, model, thinking, and mode", () => {
  const profile = { provider: "demo-a", model: "family/sample", thinkingOptionId: "focused", modeId: "review-only" };
  const entry = {
    provider: "demo-a", label: "Demo A", enabled: true, status: "ready",
    models: [{ id: "sample", label: "Sample model", thinkingOptions: [{ id: "focused", label: "Focused" }] }],
    modes: [{ id: "review-only", label: "Review only" }],
  };
  assert.deepEqual(profileCatalogLabels(profile, [entry]), ["Demo A", "Sample model", "Focused", "Review only"]);
  assert.deepEqual(profileCatalogLabels(profile, []), ["demo-a", "family/sample", "focused", "review-only"]);
});

test("settings distinguish retired, non-selectable and temporarily unavailable native routes", () => {
  const profile = { provider: "demo-a", model: "family/sample" };
  const entry = { provider: "demo-a", label: "Demo A", enabled: true, status: "ready",
    models: [{ id: "sample", label: "Sample model" }] };
  assert.equal(profileCatalogProblem(profile, [entry]), null);
  assert.equal(profileCatalogProblem({ ...profile, model: "removed" }, [entry]), "Model no longer offered.");
  assert.equal(profileCatalogProblem(profile, [{ ...entry, models: [{ id: "sample", isSelectable: false }] }]),
    "Model unavailable for new agents.");
  assert.equal(profileCatalogProblem(profile, [{ ...entry, status: "error", models: [] }]), "Provider is unavailable.");
});
