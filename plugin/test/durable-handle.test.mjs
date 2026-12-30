// Paseo 0.23.0 ends context.paseo when its hook returns. Background work has to
// keep server.paseo, or every later supervision tick fails.
import assert from 'node:assert/strict';
import { register } from 'node:module';
import test from 'node:test';

register('./ts-resolve-hooks.mjs', import.meta.url);

const contribute = (await import('../index.server.ts')).default;
const supervise = await import('../server/supervise.ts');

const ENDED = 'Caller-scoped context.paseo cannot be used after its handler returned';
const TICK_MS = 10_000;

/** A daemon handle that records its use and can end like a scoped one. */
function daemonHandle() {
  const state = { ended: false, uses: 0 };
  const api = (path) => new Proxy(function () {}, {
    get: (_target, key) => (key === 'then' ? undefined : api(`${path}.${String(key)}`)),
    apply: () => {
      if (state.ended) return Promise.reject(new Error(ENDED));
      state.uses += 1;
      if (path.endsWith('.ref')) return api(`${path}()`);
      return Promise.resolve({ entries: [], workspaces: [], agents: [], pageInfo: {} });
    },
  });
  return { paseo: api('paseo'), state };
}

async function run(t, { durable }) {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const errors = [];
  t.mock.method(console, 'log', (line) => errors.push(String(line)));
  t.mock.method(console, 'error', (line) => errors.push(String(line)));
  supervise.resetSupervisionForTests();
  const hooks = new Map();
  const stop = contribute({
    registerSettings: (contract) => ({
      read: async () => ({
        status: 'ready',
        revision: 'r1',
        values: contract.id === 'factory-supervision' ? contract.schema.parse({}) : {},
      }),
      subscribe: () => () => {},
    }),
    handle: () => {},
    addHook: (name, fn) => { hooks.set(name, fn); return () => {}; },
    paseo: durable.paseo,
  }, () => null);
  t.after(() => stop());
  await new Promise((resolve) => setImmediate(resolve));
  const startupReads = durable.state.uses;
  const call = daemonHandle();
  await hooks.get('agent.archive.after')({ agent: { id: 'gone', parentAgentId: null } }, { paseo: call.paseo });
  call.state.ended = true;
  supervise.markBootCheckDone();
  for (let tick = 0; tick < 3; tick += 1) {
    t.mock.timers.tick(TICK_MS);
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
  }
  return { startupReads, failed: errors.filter((line) => line.includes(ENDED)) };
}

test('supervision ticks on server.paseo after the hook handle ended', async (t) => {
  const durable = daemonHandle();
  const { failed, startupReads } = await run(t, { durable });
  assert.deepEqual(failed, []);
  assert.ok(startupReads > 0, 'boot check ran before the first caller');
  assert.ok(durable.state.uses > startupReads, 'the ticks read through server.paseo');
});
