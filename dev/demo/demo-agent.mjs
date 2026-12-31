// Scripted ACP agent. It uses no model: each role answers with fixed text, and the
// coordinator starts its workers through the native Factory tool.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { appendFileSync, existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { providerFailures } from './provider-failures.mjs';

if (process.argv[2] === 'agy' && process.argv.includes('--version')) {
  console.log('1.5.30');
  process.exit(0);
}

const { AgentSideConnection, ndJsonStream, PROTOCOL_VERSION, RequestError } = await import(pathToFileURL(process.env.DEMO_ACP_SDK));
const role = process.argv[2];
const root = process.env.DEMO_ROOT;
const require = createRequire(process.env.DEMO_PASEO_CLI);
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js');

async function factoryClient(servers) {
  const paseo = servers.find(({ type, name }) => type === 'http' && name === 'paseo');
  if (!paseo) return null;
  const url = new URL(paseo.url);
  assert.equal(url.hostname, '127.0.0.1');
  const headers = Object.fromEntries(paseo.headers.map(({ name, value }) => [name, value]));
  const client = new Client({ name: 'factory-demo', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers } }));
  return client;
}

const WORKERS = [
  { key: 'csv', title: 'CSV serializer', task: 'Write the CSV serializer for archived invoices',
    report: 'The CSV serializer exports archived invoices. Filtering and escaping checks passed.' },
  { key: 'api', title: 'Download endpoint', task: 'Add the download endpoint with a permission check',
    report: 'The download endpoint still needs implementation and a permission check.' },
];
function exportCsv(invoices) {
  const cell = (value) => '"' + String(value).replaceAll('"', '""') + '"';
  const rows = invoices.filter((invoice) => invoice.archivedAt)
    .map(({ id, customer }) => [id, customer].map(cell).join(','));
  return ['id,customer', ...rows].join('\n');
}

async function writeSerializer() {
  const file = join(root, 'storefront/src/export-csv.mjs');
  writeFileSync(file, 'export ' + exportCsv.toString() + '\n');
  const { exportCsv: saved } = await import(pathToFileURL(file));
  assert.equal(saved([{ id: 'open', customer: 'Sample' }]), 'id,customer');
  assert.equal(
    saved([{ id: '1', customer: 'Sample, "Inc."', archivedAt: '2026-01-01' }]),
    'id,customer\n"1","Sample, ""Inc."""',
  );
}
const checkpoint = (fields) => `\n\n\`\`\`\nCHECKPOINT\n${Object.entries(fields).map(([k, v]) => `${k}: ${v}`).join('\n')}\n\`\`\``;
const state = { turns: 0, stop: false };
const geminiConfigOptions = [
  { id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: 'gemini',
    options: [{ value: 'gemini', name: 'Gemini fixture' }] },
  { id: 'mode', name: 'Mode', category: 'mode', type: 'select', currentValue: 'default',
    options: [{ value: 'default', name: 'Default' }] },
];
let calls = 0;

class Demo {
  constructor(connection) {
    this.connection = connection;
    this.servers = [];
  }
  async initialize() { return { protocolVersion: PROTOCOL_VERSION, agentCapabilities: { loadSession: true, mcpCapabilities: { http: true } } }; }
  async authenticate() { return {}; }
  async newSession({ mcpServers }) {
    this.servers = mcpServers ?? [];
    const sessionId = `demo-${role}-${process.pid}`;
    if (role !== 'agy') return { sessionId };
    setImmediate(() => this.connection.sessionUpdate({
      sessionId, update: { sessionUpdate: 'available_commands_update', availableCommands: [] },
    }));
    return { sessionId, configOptions: geminiConfigOptions };
  }
  async loadSession({ mcpServers }) {
    this.servers = mcpServers ?? [];
    return role === 'agy' ? { configOptions: geminiConfigOptions } : {};
  }
  async setSessionConfigOption() { return { configOptions: geminiConfigOptions }; }
  async unstable_setSessionModel() { return {}; }
  async setSessionModel() { return {}; }
  async setSessionMode() { return {}; }
  async cancel() { state.stop = true; }

  async prompt({ sessionId, prompt }) {
    const text = prompt.map((part) => part.text ?? '').join('\n');
    appendFileSync(join(root, 'prompts.log'), `\n===== ${role} ${new Date().toISOString()}\n${text}\n`);
    state.stop = false;
    const update = (value) => this.connection.sessionUpdate({ sessionId, update: value });
    const say = async (message) => {
      for (const word of message.split(/(?<=\s)/)) {
        await update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: word } });
        await sleep(25);
      }
    };
    const run = async (title, name, args) => {
      const toolCallId = `call-${++calls}`;
      await update({ sessionUpdate: 'tool_call', toolCallId, title, kind: 'execute', status: 'in_progress' });
      let output; let status = 'completed';
      const client = await factoryClient(this.servers);
      try {
        assert.ok(client, 'Paseo did not attach its MCP server');
        const result = await client.callTool({ name, arguments: args });
        output = result.content.map((item) => item.text ?? '').join('\n');
        if (result.isError) status = 'failed';
      } catch (error) {
        output = error.message;
        status = 'failed';
      } finally {
        await client?.close();
      }
      appendFileSync(join(root, 'prompts.log'), `----- ${title} [${status}]\n${output}\n`);
      await update({ sessionUpdate: 'tool_call_update', toolCallId, status,
        content: [{ type: 'content', content: { type: 'text', text: output.slice(0, 600) } }] });
    };
    const context = (used) => update({ sessionUpdate: 'usage_update', used, size: 200_000 });

    const toolProbe = text.match(/^QA: tools ([a-z0-9-]+) (.+)$/m);
    if (toolProbe) {
      const [, marker, raw] = toolProbe;
      const script = JSON.parse(raw);
      const client = await factoryClient(this.servers);
      try {
        const list = async () => (await client?.listTools())?.tools.filter(({ name }) => name.startsWith('factory_')) ?? [];
        const before = await list();
        if (script.gate) {
          writeFileSync(join(root, 'gate', `${marker}-ready`), JSON.stringify({ before, pid: process.pid }));
          while (!existsSync(join(root, 'gate', script.gate))) {
            if (state.stop) return { stopReason: 'cancelled' };
            await sleep(100);
          }
        }
        const tools = await list();
        const results = [];
        for (const [name, args] of script.calls) {
          assert.ok(client, 'Paseo did not attach its MCP server');
          const confirmation = args.confirm === '$confirm' && results.at(-1)?.text.match(/Confirm with (\S+)$/)?.[1];
          if (args.confirm === '$confirm' && !confirmation) {
            results.push({ name, isError: true, text: `Missing confirmation from previous call: ${results.at(-1)?.text}` });
            continue;
          }
          const result = await client.callTool({ name, arguments: confirmation ? { ...args, confirm: confirmation } : args });
          results.push({ name, isError: result.isError ?? false, text: result.content.map((item) => item.text ?? '').join('\n') });
        }
        writeFileSync(join(root, 'gate', `${marker}-tools`), JSON.stringify({ before, tools, results, pid: process.pid }));
      } finally {
        await client?.close();
      }
      await say(checkpoint({ task: marker, tests: 'scripted tools', blockers: 'none', next: 'wait',
        ...(role === 'c' ? { status: 'done' } : {}) }));
      return { stopReason: 'end_turn' };
    }

    const replay = text.match(/^QA: provider-limit (claude|codex|antigravity|copilot)$/)?.[1];
    if (replay) {
      const { partial, error: { code, message } } = providerFailures[replay];
      if (role === 'agy' && replay === 'antigravity') {
        // agy reports the error in assistant text and still returns end_turn.
        await say(`${partial}\n⚠️ ${message}\n`);
        return { stopReason: 'end_turn' };
      }
      if (partial) await say(partial);
      // ACP only carries numeric JSON-RPC codes. Preserve native string codes
      // in the message for this transport; unit tests exercise the native field.
      throw new RequestError(typeof code === 'number' ? code : -32000,
        typeof code === 'string' ? `${code}: ${message}` : message);
    }

    const scenario = text.match(/^(?:[Tt]ask: )?QA: (hold|done|checklist|no-checkpoint|limit|network|provider|steer-hold(?:-mixed)?|primer) ([a-z0-9-]+)/m);
    if (scenario) {
      const [, action, marker] = scenario;
      const faultCleared = text.includes('Resume brief for') && existsSync(join(root, 'gate', marker));
      if (action === 'limit' && !faultCleared) {
        throw new RequestError(-32000, "You've hit your 5-hour usage limit. It resets at 18:00.");
      }
      if ((action === 'network' || action === 'provider') && !faultCleared) {
        throw new RequestError(-32000, action === 'network' ? 'ECONNRESET' : 'Provider overloaded (503)');
      }
      if (action === 'primer' || action === 'no-checkpoint') {
        await say(`Output without a checkpoint: ${marker}.`);
        return { stopReason: 'end_turn' };
      }
      if (action === 'checklist') {
        await say(checkpoint({ task: marker, tests: '\n- E2E: import passed\n- Smoke: eight checks passed',
          blockers: '\n- Dependency: awaiting new fixtures', next: 'wait' }));
        return { stopReason: 'end_turn' };
      }
      if (action === 'hold' || action.startsWith('steer-hold')) {
        await say(`Waiting at ${marker}.`);
        while (!existsSync(join(root, 'gate', marker))) {
          if (state.stop) return { stopReason: 'cancelled' };
          await sleep(100);
        }
      }
      await say(checkpoint({
        task: marker, tests: action === 'steer-hold-mixed' ? 'smoke passed\n- E2E: import failed' : 'scripted',
        blockers: 'none', next: 'wait',
        ...(role === 'c' ? { status: 'done' } : {}),
      }));
    } else if (text.startsWith('Steer handoff for warehouse') && text.includes('coordinator-assignment')) {
      await say('Ready to continue from the handover.');
    } else if (role === 'c') {
      const worker = WORKERS.find((item) => text.includes(item.task)) ?? WORKERS[0];
      await say('Working on it.');
      const gate = join(root, 'gate', worker.key);
      while (!existsSync(gate)) {
        if (state.stop) return { stopReason: 'cancelled' };
        await sleep(500);
      }
      if (worker.key === 'csv') await writeSerializer();
      await say(`\n\n${worker.report}${checkpoint({
        task: worker.task, tests: worker.key === 'csv' ? 'filtering and escaping passed' : 'pending',
        blockers: 'none', next: worker.key === 'csv' ? 'none' : 'implement endpoint',
        status: worker.key === 'csv' ? 'done' : 'partial',
      })}`);
    } else if (text.includes('[factory] ')) {
      const done = WORKERS.filter((item) => text.includes(item.title) || text.includes(item.task.slice(0, 30)));
      await say(`Report received. ${done.map((item) => item.report).join(' ')} I’ll review the serializer while the endpoint worker continues.`
        + checkpoint({ task: 'Ship CSV export for archived invoices', tests: 'CSV filtering and escaping checks passed', blockers: 'none', next: 'Review the serializer and wait for the endpoint' }));
      await context(31_000);
    } else if (text.includes('Resume brief for') && /synthetic-(rollback-checkpoint|candidate-resume|prepared-rollback)/.test(text)) {
      // Leave the stored checkpoint untouched after the manual resume.
      await say('I reviewed the continuation brief.');
    } else if (text.startsWith('Assignment for ')) {
      const task = text.match(/^task: (.+)$/m)?.[1] ?? 'Assigned work';
      await say('Assignment received.' + checkpoint({ task, tests: 'scripted', blockers: 'none', next: 'wait',
        ...(task === 'coordinator-assignment' ? { status: 'done' } : {}) }));
    } else if (role === 'b' || text.includes('quota-checkpoint-')) {
      const fields = Object.fromEntries([...text.matchAll(/^(?:> )?(task|tests|blockers|next): (.+)$/gm)]
        .map(([, name, value]) => [name, value]));
      if (text.includes('Continue with the export.')) {
        assert.equal(fields.task, 'Ship CSV export for archived invoices', 'The handover must include the saved task');
        assert.equal(fields.tests, 'pending worker checks');
        assert.ok(WORKERS.every(({ title }) => text.includes(title)), 'The handover must list both workers');
        await say('Picking up where Steer A stopped: ' + fields.task + '. Both workers are still running.'
          + checkpoint({ task: fields.task, tests: fields.tests, blockers: fields.blockers, next: fields.next }));
      } else {
        await say('Ready to continue from the handover.' + (fields.task ? checkpoint(fields) : ''));
      }
      await context(12_000);
    } else if (++state.turns === 1) {
      await say('I will split this into two tasks and give each one to a worker.\n\n');
      for (const worker of WORKERS) {
        await run(`Start worker: ${worker.task}`, 'factory_worker', { task: worker.task, title: worker.title });
      }
      await say('\n\nBoth workers are running. I will review their reports as they arrive.'
        + checkpoint({ task: 'Ship CSV export for archived invoices', tests: 'pending worker checks', blockers: 'none', next: 'Review both worker reports, then add the export button' }));
      await context(148_000);
    } else {
      await say('Looking at the date filter next.\n\n');
      await sleep(800);
      throw new RequestError(-32000, "You've hit your 5-hour usage limit. It resets at 18:00.");
    }
    return { stopReason: 'end_turn' };
  }
}

new AgentSideConnection((connection) => new Demo(connection),
  ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin)));
