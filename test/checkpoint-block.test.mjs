// Fenced CHECKPOINT standard: every factory-generated text carries the
// checkpoint as a triple-backtick code block, and the parser reads the fenced
// form as well as the bare legacy form. Fakes only.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { buildAssignment } from '../plugin/server/core/assign.mjs';
import {
  buildHandoff, CHECKPOINT_KEY, checkpointRules, formatCheckpointBlock, parseCheckpointBlock, switchSteer,
} from '../plugin/server/core/steer.mjs';
import { LABEL, METADATA_KEY } from '../plugin/server/core/paseo.mjs';

const REPO = 'example-owner/example-repo';
const FENCE = '```text\nCHECKPOINT\ntask: ';

// ------------------------------------------------------------------- parser

test('parseCheckpointBlock reads the bare legacy form', () => {
  assert.deepEqual(
    parseCheckpointBlock('Ergebnis.\n\nCHECKPOINT\ntask: Ship it\ntests: keine\nblockers: none\nnext: confirm\n'),
    { task: 'Ship it', tests: [], blockers: [], next: 'confirm' },
  );
});

test('parseCheckpointBlock reads the fenced form with dashes', () => {
  for (const fence of ['```', '```text']) {
    assert.deepEqual(
      parseCheckpointBlock(`Ergebnis.\n\n${fence}\nCHECKPOINT\n- task: Ship it\n- tests: npm test\n- blockers: none\n- next: confirm\n${'```'}\n`),
      { task: 'Ship it', tests: ['npm test'], blockers: [], next: 'confirm' },
    );
  }
});

test('parseCheckpointBlock accepts complete unlabelled fences and an info-string label', () => {
  const report = 'task: Ship it\r\ntests: npm test\r\nblockers: none\r\nnext: confirm\r\nstatus: partial';
  for (const [open, close] of [['```text', '```'], ['```', '```'], ['````text', '````'], ['~~~text', '~~~']]) {
    const answer = ['Result', open, '', report, close, 'Trailing prose'].join('\r\n');
    assert.deepEqual(parseCheckpointBlock(answer), {
      task: 'Ship it', tests: ['npm test'], blockers: [], next: 'confirm', status: 'partial',
    }, open);
  }
  assert.equal(parseCheckpointBlock('```CHECKPOINT\ntask: Labelled in the fence\n```').task, 'Labelled in the fence');
  assert.equal(parseCheckpointBlock(['CHECKPOINT', 'task: Old', '```text', report, '```'].join('\n')).task, 'Ship it');
});

test('parseCheckpointBlock does not infer an unlabelled checkpoint from prose or a partial fence', () => {
  const fields = ['task: Ship it', 'tests: npm test', 'blockers: none', 'next: confirm'];
  for (const lines of [
    ['Result:', ...fields],
    ['```text', ...fields],
    ['```text', ...fields.slice(0, -1), '```', fields.at(-1)],
    ['```text', 'This is an example:', ...fields, '```'],
    ['````text', ...fields, '```'],
  ]) assert.equal(parseCheckpointBlock(lines.join('\n')), null);
});

test('parseCheckpointBlock tolerates an informational workers line', () => {
  const withWorkers = '```text\nCHECKPOINT\n- task: Ship it\n- tests: none\n- blockers: none\n- workers: agent-1, agent-2\n- next: confirm\n```';
  assert.deepEqual(parseCheckpointBlock(withWorkers), { task: 'Ship it', tests: [], blockers: [], next: 'confirm' });
  const trailing = 'CHECKPOINT\ntask: Ship it\nworkers: agent-1\nnext: confirm';
  assert.deepEqual(parseCheckpointBlock(trailing), { task: 'Ship it', tests: [], blockers: [], next: 'confirm' });
});

test('parseCheckpointBlock still takes the last block and requires a task', () => {
  assert.equal(parseCheckpointBlock('```text\nCHECKPOINT\n- task: old\n```\ntext\n```text\nCHECKPOINT\n- task: new\n```').task, 'new');
  assert.equal(parseCheckpointBlock('no block here'), null);
  assert.equal(parseCheckpointBlock('```text\nCHECKPOINT\n- tests: x\n```'), null);
});

test('parseCheckpointBlock reads the optional status line and stays compatible', () => {
  for (const status of ['done', 'partial', 'blocked']) {
    assert.equal(
      parseCheckpointBlock(`\`\`\`text\nCHECKPOINT\n- task: Ship it\n- status: ${status}\n\`\`\``).status,
      status,
    );
    assert.equal(
      parseCheckpointBlock(`CHECKPOINT\ntask: Ship it\nstatus: ${status.toUpperCase()}\n`).status,
      status,
    );
  }
  assert.equal(parseCheckpointBlock('```text\nCHECKPOINT\n- task: Ship it\n- status: finished\n```').status, undefined);
  assert.equal(parseCheckpointBlock('```text\nCHECKPOINT\n- task: Ship it\n```').status, undefined);
  assert.deepEqual(
    parseCheckpointBlock('```text\nCHECKPOINT\n- task: Ship it\n- tests: none\n- blockers: none\n- next: confirm\n```'),
    { task: 'Ship it', tests: [], blockers: [], next: 'confirm' },
  );
});

test('normalizes Markdown labels and continuations in a labelled fence left open at EOF', () => {
  const report = [
    'Result', '`````text', '## **CHECKPOINT**', '**Task:** Ship   parser',
    '  with continuation', '- **Tests**: npm test', 'more verification',
    '- Extra notes: ignored', '  extra continuation', '- Blockers: **NONE.**',
    '- Next: `n/a`', '- Status: **DONE**',
  ];
  const expected = {
    task: 'Ship parser with continuation', tests: ['npm test more verification'], blockers: [], next: null, status: 'done',
  };
  assert.deepEqual(parseCheckpointBlock(report.join('\r\n')), expected);
  assert.deepEqual(parseCheckpointBlock([...report, '`````'].join('\n')), expected);
  assert.equal(parseCheckpointBlock('````CHECKPOINT\nExtra: only'), null);
});

test('preserves indented colon continuations and multiple inline backticks', () => {
  const report = [
    '```text',
    'CHECKPOINT',
    'task: Fix supervision edge cases',
    '  See file: plugin/server/supervise.ts',
    'tests: `npm test` and `tsc`',
    'blockers: none',
    'next: commit',
    '```',
  ].join('\n');
  assert.deepEqual(parseCheckpointBlock(report), {
    task: 'Fix supervision edge cases See file: plugin/server/supervise.ts',
    tests: ['`npm test` and `tsc`'],
    blockers: [],
    next: 'commit',
  });
});

// ------------------------------------------------------------------ builders

test('formatCheckpointBlock renders the fixed fenced form', () => {
  assert.equal(
    formatCheckpointBlock({ task: 'Ship it', tests: ['npm test'], blockers: [], next: null }),
    '```text\nCHECKPOINT\ntask: Ship it\ntests: npm test\nblockers: none\nnext: none\n```',
  );
  assert.equal(
    formatCheckpointBlock({ task: 'a\nb', tests: [], blockers: ['x\ny'], next: '' }).split('\n').length,
    7,
    'values stay single-line so the block parses back',
  );
});

test('checkpoint rules teach the same fenced format as the generated handoff', () => {
  const rules = checkpointRules();
  assert.doesNotMatch(rules, /```/);
  assert.match(rules, /status is done, partial or blocked/);
  assert.doesNotMatch(rules, /^- (task|tests|blockers|next|status):/m);
});

function handoffStatus(checkpoint) {
  return {
    repo: REPO,
    workspace: { id: 'wks_0001', directory: '/p/demo' },
    checkpoint,
    workers: [],
  };
}

const HANDOFF_ARGS = {
  from: { slot: 'A', id: 'agent-a' },
  to: { slot: 'B', id: 'agent-b' },
  epoch: 3,
  git: null,
};

test('buildHandoff carries the fenced block in English and German', () => {
  const checkpoint = {
    task: 'Ship it', tests: ['npm test'], blockers: ['flaky'], next: 'confirm',
    epoch: 3, updatedAt: '2026-11-23T12:00:00.000Z',
  };
  for (const language of ['en', 'de']) {
    const packet = buildHandoff(handoffStatus(checkpoint), { ...HANDOFF_ARGS, language });
    assert.ok(packet.includes(FENCE), `${language} handoff carries the fenced block`);
    assert.deepEqual(parseCheckpointBlock(packet), {
      task: 'Ship it', tests: ['npm test'], blockers: ['flaky'], next: 'confirm',
    });
  }
});

test('buildHandoff without a task carries an empty checkpoint placeholder', () => {
  const packet = buildHandoff(handoffStatus(null), HANDOFF_ARGS);
  assert.match(packet, /NONE RECORDED/);
  assert.equal(packet.match(/^CHECKPOINT$/gm).length, 1);
  assert.equal(parseCheckpointBlock(packet), null);
});

test('buildAssignment carries the fenced block and parses back', () => {
  const packet = buildAssignment({ repo: REPO }, {
    slot: 'A', steerId: 'agent-a', epoch: 3,
    task: 'Ship it', tests: [], blockers: [], next: null,
  });
  assert.ok(packet.includes(FENCE), 'assignment carries the fenced block');
  assert.deepEqual(parseCheckpointBlock(packet), { task: 'Ship it', tests: [], blockers: [], next: null });
  assert.equal(packet, buildAssignment({ repo: REPO }, {
    slot: 'A', steerId: 'agent-a', epoch: 3,
    task: 'Ship it', tests: [], blockers: [], next: null,
  }), 'still deterministic');
});

// ------------------------------------------------------- delivery integration

function fakeWorld(checkpoint) {
  const ws = {
    id: 'wks_0001', projectId: 'prj_1', workspaceDirectory: '/p/demo', workspaceKind: 'local_checkout',
    title: 'Main', name: 'Main',
    metadata: { [METADATA_KEY]: { main: true, activeSteer: 'A', epoch: 3 }, ...(checkpoint ? { [CHECKPOINT_KEY]: checkpoint } : {}) },
    createdAt: '2026-11-23T12:00:00.000Z',
  };
  const agents = ['A', 'B'].map((slot, i) => ({
    id: `agent-${i}`, status: 'idle', archivedAt: null, title: `Steer ${slot}`, workspaceId: ws.id,
    provider: 'codex', model: 'm', labels: { [LABEL.repo]: REPO, [LABEL.role]: 'steer', [LABEL.slot]: slot },
  }));
  return { ws, agents };
}

test('switch delivery carries the fenced block to the new steer', async () => {
  const { ws, agents } = fakeWorld({ task: 'Ship it', tests: [], blockers: [], next: 'confirm', epoch: 3 });
  const client = {
    workspaces: { ref: () => ({ refresh: async () => structuredClone(ws), setMetadata: async () => {} }) },
    agents: {
      ref: () => ({ timeline: { refetch: async () => ({ entries: [] }) } }),
    },
  };
  const discovery = {
    forkName: REPO, mainWorkspace: structuredClone(ws),
    steers: { labelled: structuredClone(agents), legacy: [] }, workers: [], providers: [],
  };
  const git = (cwd, args) => {
    if (args[0] === 'rev-parse') return 'main';
    if (args[0] === 'status') return '';
    throw new Error(`unexpected git ${args.join(' ')}`);
  };
  const result = await switchSteer({ client, discovery, toSlot: 'B', git, lock: (_n, fn) => fn({ verify() {} }) });
  assert.ok(result.packet.includes(FENCE), 'switch packet carries the fenced block');
  assert.equal(parseCheckpointBlock(result.packet).task, 'Ship it');
});

// --------------------------------------------------------------------- docs

const readDoc = (name) => readFileSync(new URL(`../${name}`, import.meta.url), 'utf8');

test('instruction docs require and show the fenced block', () => {
  const instructions = readDoc('docs/steer-instructions.md');
  assert.ok(instructions.includes(FENCE), 'answer template shows the fenced block');
  assert.ok(instructions.includes('\nblockers: <open problems, or "none">'), 'field lines shown directly');
  const required = instructions.match(/fenced CHECKPOINT block/g) ?? [];
  assert.ok(required.length >= 3, `steer, worker and answer-format sections require it (${required.length})`);
  assert.match(readDoc('plugin/server/core/role-prompts.mjs'), /fenced CHECKPOINT block/, 'plugin role rules require it');
});

test('instruction docs document the status line and worker completion', () => {
  const instructions = readDoc('docs/steer-instructions.md');
  assert.ok(instructions.includes('`status: done|partial|blocked`'), 'optional status line documented');
  assert.match(instructions, /worker without a CHECKPOINT block/i, 'unfinished without CHECKPOINT');
  assert.match(instructions, /interrupted/, 'interrupted counts as unfinished');
  assert.match(instructions, /\x60\/factory resume\x60 in its tab/, 'resume uses Factory delivery');
  assert.match(instructions, /resume brief/i, 'resume brief is carried');
  assert.match(instructions, /verify .* against the assignment/i, 'result checked against the task');
});

test('goal survives both checkpoint parsers and the fenced formatter', async () => {
  const { parseFinalCheckpointBlock } = await import('../plugin/shared/checkpoint-block.mjs');
  const checkpoint = { task: 'Ship change', goal: 'Keep the original API working', tests: [], blockers: [], next: null };
  const formatted = formatCheckpointBlock(checkpoint);
  assert.deepEqual(parseCheckpointBlock(formatted), checkpoint);
  assert.deepEqual(parseFinalCheckpointBlock(formatted), checkpoint);
});

test('each brief emits a single checkpoint, quotes pasted blocks, and identifies the workspace', async () => {
  const { buildRefreshPacket, buildResumeBrief } = await import('../plugin/server/core/steer.mjs');
  const cp = { task: 'Ship the feature', goal: 'Preserve existing data', tests: ['npm test'], blockers: [], next: 'Review', epoch: 3 };
  const status = { ...handoffStatus(cp), state: { epoch: 3, activeSteer: 'A' }, steers: [
    { id: 'agent-a', slot: 'A', cwd: '/p/other' }, { id: 'agent-b', slot: 'B', cwd: '/p/other' },
  ] };
  const pasted = formatCheckpointBlock({ task: 'Older task' });
  const from = status.steers[0];
  const to = status.steers[1];
  for (const brief of [
    buildAssignment(status, { ...cp, slot: 'A', steerId: from.id }),
    buildHandoff(status, { ...HANDOFF_ARGS, from, to, lastMessage: pasted }),
    buildRefreshPacket(status, { ...HANDOFF_ARGS, from, to, kind: 'steer', slot: 'A', note: pasted, lastMessage: pasted }),
    buildResumeBrief(status, { agentId: from.id, context: { slot: 'B', answer: pasted } }),
  ]) {
    assert.equal(brief.match(/^CHECKPOINT$/gm).length, 1);
    assert.equal(brief.match(/Ship the feature/g).length, 1);
    assert.equal(parseCheckpointBlock(brief).goal, cp.goal);
    assert.match(brief, /Workspace wks_0001 · \/p\/demo/);
    assert.match(brief, /CWD\/workspace mismatch: \/p\/other/);
  }
});

test('any clipped checkpoint field uses whole words and names the concrete inspect command', () => {
  for (const field of ['goal', 'tests', 'blockers', 'next']) {
    const word = 'abcdefghijklm';
    const value = (word + ' ').repeat(200);
    const cp = { task: 'A short task', epoch: 3, [field]: ['tests', 'blockers'].includes(field) ? [value] : value };
    const packet = buildHandoff(handoffStatus(cp), { ...HANDOFF_ARGS, promptOptions: { pluginDir: '/plugins/wsf' } });
    const parsed = parseCheckpointBlock(packet);
    const clipped = [parsed[field]].flat()[0];
    assert.match(clipped, new RegExp(`^(?:${word} )+\\[…\\]$`));
    assert.match(packet, /factory_status/);
    assert.match(packet, /brief truncated/);
  }
});

test('both checkpoint parsers preserve bulleted blockers and their continuation', async () => {
  const { parseFinalCheckpointBlock } = await import('../plugin/shared/checkpoint-block.mjs');
  const answer = [
    '```text', 'CHECKPOINT', 'task: Ship it', 'tests:', '- npm test', '- tsc passed',
    'blockers: none', '- user: Confirm the release', '  by Monday.',
    '- domain: Request the fixture', 'next: Wait', 'status: partial', '```',
  ].join('\n');
  for (const parse of [parseCheckpointBlock, parseFinalCheckpointBlock]) {
    const checkpoint = parse(answer);
    assert.deepEqual(checkpoint?.tests, ['npm test', 'tsc passed']);
    assert.deepEqual(checkpoint?.blockers, ['user: Confirm the release by Monday.', 'domain: Request the fixture']);
  }
});

test('both checkpoint parsers keep colon-prefixed bullets after inline values', async () => {
  const { parseFinalCheckpointBlock } = await import('../plugin/shared/checkpoint-block.mjs');
  const expected = {
    task: 'Fix imports', tests: ['smoke passed', 'E2E: import failed'],
    blockers: ['pending fixtures', 'Dependency: restore access'], next: 'Rerun E2E',
  };
  for (const [fieldPrefix, bulletPrefix] of [['', ''], ['- ', '  ']]) {
    const answer = [
      '```text', 'CHECKPOINT', fieldPrefix + 'task: Fix imports',
      fieldPrefix + 'tests: smoke passed', bulletPrefix + '- E2E: import failed',
      fieldPrefix + 'blockers: pending fixtures', bulletPrefix + '- Dependency: restore access',
      fieldPrefix + 'next: Rerun E2E', '```',
    ].join('\n');
    assert.deepEqual(parseCheckpointBlock(answer), expected);
    assert.deepEqual(parseFinalCheckpointBlock(answer), expected);
  }
  assert.equal(parseFinalCheckpointBlock('```text\nCHECKPOINT\ntask: Fix imports\ntests: smoke passed\nUnlabelled reply prose\nblockers: none\nnext: retry\n```'), null);
});

test('the final checkpoint rejects detached test bullets', async () => {
  const { parseFinalCheckpointBlock } = await import('../plugin/shared/checkpoint-block.mjs');
  for (const tests of [
    ['tests: smoke passed', '', '- Release policy: manual'],
    ['  tests: smoke passed', '- Release policy: manual'],
    ['  tests: smoke passed', '  - E2E: import failed', '- Release policy: manual'],
  ]) {
    const block = ['```text', 'CHECKPOINT', 'task: Fix imports', ...tests, 'blockers: none', 'next: retry', '```'].join('\n');
    assert.equal(parseFinalCheckpointBlock(block), null, tests.join('\n'));
  }
});

test('handoff keeps the full task and shortens the quoted previous answer', () => {
  const task = 'keep this requirement '.repeat(60) + 'and this ending.';
  const lastMessage = 'prior answer '.repeat(100) + 'answer ending';
  const packet = buildHandoff(handoffStatus({ task, epoch: 3 }), {
    ...HANDOFF_ARGS, budget: 2400, lastMessage, maxLastChars: 2000,
  });
  assert.equal(parseCheckpointBlock(packet).task, task);
  assert.ok(packet.length <= 2400);
  assert.match(packet, /^> prior answer/m);
  assert.doesNotMatch(packet, /answer ending/);
});

test('a queued handoff accepts a complete CHECKPOINT in the opening fence', async () => {
  const { parseFinalCheckpointBlock } = await import('../plugin/shared/checkpoint-block.mjs');
  const answer = ['The handover is queued.', '\`\`\`CHECKPOINT', 'task: Review', 'tests: passed',
    'blockers: none', 'next: wait', '\`\`\`'].join('\n');
  assert.equal(parseFinalCheckpointBlock(answer)?.task, 'Review');
  assert.equal(parseFinalCheckpointBlock(answer.replace('tests: passed\n', '')), null);
  assert.equal(parseFinalCheckpointBlock(answer + '\nMore prose.'), null);
  assert.equal(parseFinalCheckpointBlock(answer.slice(0, -3)), null);
});
