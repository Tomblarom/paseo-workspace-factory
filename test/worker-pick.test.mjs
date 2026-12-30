// worker list/pick agreement: both derive from resolveWorkerPick plus the same
// quota/ZeroSub snapshot, so the list marks the profile pick would return and
// skipped rows show the pick skip reason. Table over ZeroSub states.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { resolveWorkerPick } from '../plugin/server/core/models.mjs';

const NOW = Date.parse('2026-11-24T12:00:00Z');
const RESET = '2026-11-24T15:00:00Z';

const CONFIG = {
  version: 1,
  github: { owner: 'Test', cloneProtocol: 'https', upstreamRemote: 'upstream' },
  checkoutRoot: '/tmp/test',
  workspaceTitle: 'Main',
  quota: { warnPct: 75, exhaustedPct: 90 },
  profiles: {
    primary: { provider: 'claude', model: 'sonnet' },
    fallback: { provider: 'codex', model: 'gpt' },
  },
  steers: { slots: { A: 'primary' }, prepare: ['A'], initialActive: 'A' },
  workers: { priority: ['primary', 'fallback'], defaultProfile: 'primary' },
};

const PROVIDERS = [
  { provider: 'claude', enabled: true, status: 'ready', models: [{ id: 'sonnet', thinkingOptions: [] }], modes: [] },
  { provider: 'codex', enabled: true, status: 'ready', models: [{ id: 'gpt', thinkingOptions: [] }], modes: [] },
];

function account(id, family, usedPct) {
  return {
    id, family, label: id, status: 'active', limitedUntil: null,
    windows: [{ id: 'five_hour', usedPct, resetsAt: RESET }],
    maxUsedPct: usedPct, exhausted: false,
  };
}

function zerosub(...accounts) {
  return { accounts, agentAccount: {}, pending: {}, waiting: {}, version: null };
}

const CASES = [
  {
    name: 'first profile exhausted',
    zerosub: zerosub(account('a1', 'claude', 95), account('b1', 'codex', 10)),
    quotaSnapshot: null,
    expectPick: 'fallback',
    expectReason: /^accounts exhausted, earliest reset 2026-11-24T15:00:00Z$/,
  },
  {
    name: 'unknown quota',
    zerosub: null,
    quotaSnapshot: null,
    expectPick: 'primary',
    expectReason: null,
  },
  {
    name: 'all exhausted',
    zerosub: zerosub(account('a1', 'claude', 95), account('b1', 'codex', 99)),
    quotaSnapshot: null,
    expectPick: null,
    expectReason: /^accounts exhausted, earliest reset /,
  },
  {
    name: 'healthy',
    zerosub: zerosub(account('a1', 'claude', 20), account('b1', 'codex', 10)),
    quotaSnapshot: { claude: { sessionPct: 20 }, codex: { sessionPct: 10 } },
    expectPick: 'primary',
    expectReason: null,
  },
];

for (const { name, zerosub: snapshot, quotaSnapshot, expectPick, expectReason } of CASES) {
  test(`worker pick: ${name}`, () => {
    const selection = resolveWorkerPick(CONFIG, PROVIDERS, {
      repoPublic: true, quotaSnapshot, zerosub: snapshot, now: NOW,
    });
    assert.equal(selection.profile?.name ?? null, expectPick, `${name}: pick`);
    if (expectReason) assert.match(selection.skipped[0].reason, expectReason);
  });
}

test('worker pick uses the quota snapshot without ZeroSub', () => {
  const selection = resolveWorkerPick(CONFIG, PROVIDERS, {
    repoPublic: true, quotaSnapshot: { claude: { sessionPct: 95 }, codex: { sessionPct: 10 } }, zerosub: null, now: NOW,
  });
  assert.equal(selection.profile?.name, 'fallback');
  assert.equal(selection.skipped[0].reason, 'pool exhausted');
});
