// Model CLI logic (plugin/server/core/models.mjs) with a mocked provider catalog.
// Fixtures mirror the CONFIG/PROVIDERS shape in test/workspace-factory.test.mjs
// and reuse validateConfig()/validateProfilesAgainstCatalog() from plugin/server/core/config.mjs.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { validateConfig } from '../plugin/server/core/config.mjs';
import {
  flagValue, formatCatalog, parseProviderModel,
} from '../plugin/server/core/models.mjs';

const CONFIG = {
  version: 1,
  github: { owner: 'TestOwner', cloneProtocol: 'https', upstreamRemote: 'upstream' },
  checkoutRoot: '/tmp/wsf-test',
  workspaceTitle: 'Main',
  profiles: {
    sol: { provider: 'codex', model: 'gpt-6.2-sol', thinking: 'high', mode: 'full-access' },
    muse: { provider: 'muse', model: 'muse-spark-1.3-contributor', thinking: null, mode: 'allowAll' },
  },
  steers: { slots: { A: 'sol' }, prepare: ['A'], initialActive: 'A' },
  workers: { defaultProfile: 'muse' },
};

const PROVIDERS = [
  { provider: 'codex', enabled: true, status: 'ready', models: [{ id: 'gpt-6.2-sol', thinkingOptions: [{ id: 'high' }, { id: 'low' }] }], modes: [{ id: 'auto' }, { id: 'full-access' }] },
  { provider: 'muse', enabled: true, status: 'ready', models: [{ id: 'muse-spark-1.3-contributor', thinkingOptions: [{ id: 'max' }] }], modes: [{ id: 'onRequest' }, { id: 'allowAll' }] },
  { provider: 'copilot', enabled: true, status: 'ready', models: [{ id: 'claude-sonnet-5.5', thinkingOptions: [{ id: 'high' }] }], modes: [{ id: 'allow-all' }] },
  { provider: 'opencode', enabled: false, status: 'unavailable', models: [], modes: [] },
];

test('parseProviderModel splits on the first slash and rejects junk', () => {
  assert.deepEqual(parseProviderModel('codex/gpt-6.2-sol'), { provider: 'codex', model: 'gpt-6.2-sol' });
  assert.deepEqual(parseProviderModel('p/org/model'), { provider: 'p', model: 'org/model' });
  for (const bad of ['noprovider', '/nomodel', 'provider/', '', null, undefined]) {
    assert.throws(() => parseProviderModel(bad), /<provider>\/<model>/, String(bad));
  }
});

test('flagValue: undefined keeps, "null"/"" means null', () => {
  assert.equal(flagValue(undefined), undefined);
  assert.equal(flagValue('null'), null);
  assert.equal(flagValue(''), null);
  assert.equal(flagValue('high'), 'high');
});

test('formatCatalog lists providers, models, thinking options and modes', () => {
  const text = formatCatalog(PROVIDERS);
  assert.match(text, /codex ready \(enabled\)/);
  assert.match(text, /gpt-6\.2-sol thinking: high, low/);
  assert.match(text, /modes: auto, full-access/);
  assert.match(text, /opencode unavailable \(disabled\)/);
  assert.match(text, /\(no models\)/);
  assert.deepEqual(JSON.parse(formatCatalog(PROVIDERS, { json: true })), PROVIDERS);
});
