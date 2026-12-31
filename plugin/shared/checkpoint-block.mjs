// Shared by the server parser and the chat checkpoint renderer.
const HEADER = /^\s*(?:#{1,6}\s*)?(?:\*\*|__)?`*\s*CHECKPOINT\s*:?\s*`*(?:\*\*|__)?\s*$/i;
const FIELD = /^\s*(?:[-*+]\s+)?(?:\*\*|__|`)?([a-z][\w-]*(?:[ \t]+[\w-]+)*)\s*(?:(?:\*\*|__|`)\s*:|:(?:\*\*|__|`)?)\s*(.*)$/i;
const CANONICAL_FIELD = /^\s*[-*]?\s*(task|goal|tests|blockers|next|status|workers)\s*:\s*(.*)$/i;
const LIST_ITEM = /^\s*(?:[-*+]\s+|\d+[.)]\s+)(.+)$/;
const FIELD_NAMES = new Set(['task', 'goal', 'tests', 'blockers', 'next', 'status']);
const FENCE = /^\s*(`{3,}|~{3,})(.*)$/;
const NONE = /^(keine?|none|n\/a|[-–—])\.?$/i;
const normalize = (value) => String(value ?? '').trim().replace(/\s+/g, ' ');

function optionalValue(input) {
  const value = normalize(input).replace(/^(?:\*\*([^*]+)\*\*|__([^_]+)__|`([^`]+)`)$/, (_, a, b, c) => a ?? b ?? c);
  return value && !NONE.test(value) ? value : null;
}

function readFields(lines, start, end, { requireAll = false, fenced = false, canonical = false } = {}) {
  const fields = Object.create(null);
  const items = { tests: [], blockers: [] };
  let current = null;
  let fieldIndent = 0;
  let fieldBulletIndent = -1;
  let lastField = start - 1;
  let blank = false;
  for (let i = start; i < end; i += 1) {
    const line = lines[i].trimEnd();
    if (FENCE.test(line) || HEADER.test(line)) break;
    const field = line.match(FIELD);
    const name = field?.[1].toLowerCase();
    const rawMatch = canonical ? line.match(CANONICAL_FIELD) : field;
    const match = rawMatch && (canonical || !current || FIELD_NAMES.has(rawMatch[1].toLowerCase()) || !/^(?:\t|  )/.test(line))
      ? rawMatch : null;
    const list = current === 'tests' || current === 'blockers' ? items[current] : null;
    // The final form accepts adjacent bullets under a bare field and nested
    // bullets under a bulleted field. Detached bullets cannot extend the field.
    const indent = line.length - line.trimStart().length;
    const bullet = list && line.match(LIST_ITEM);
    const item = bullet && name !== 'workers' && !FIELD_NAMES.has(name) &&
      (!canonical || (!blank && indent >= fieldIndent && indent > fieldBulletIndent)) &&
      (indent > fieldBulletIndent || !field || !optionalValue(fields[current]) || list.length ||
        (current === 'blockers' && /^(user|domain|hub|steer|review)$/.test(name)));
    if (item) {
      list.push(bullet[1]);
      lastField = i;
    } else if (list?.length && !match && /^\s+\S/.test(line) &&
        (!canonical || (!blank && !bullet && indent > fieldIndent))) {
      list[list.length - 1] += ' ' + line.trim();
      lastField = i;
    } else if (match) {
      current = match[1].toLowerCase();
      fieldIndent = indent;
      fieldBulletIndent = LIST_ITEM.test(line) ? indent : -1;
      if (FIELD_NAMES.has(current)) {
        fields[current] = match[2];
        if (current === 'tests' || current === 'blockers') items[current] = [];
      } else if ((canonical || (requireAll && lastField < start)) && current !== 'workers') return null;
      lastField = i;
    } else if (line) {
      if (canonical || (!current && requireAll)) return null;
      if (!current || (!fenced && blank && !/^\s|^[-*+]\s/.test(line))) break;
      if (FIELD_NAMES.has(current)) fields[current] += ' ' + line.trim().replace(/^[-*+]\s+/, '');
      lastField = i;
    }
    blank = !line;
  }
  const task = normalize(fields.task);
  if (!task || (requireAll && ['tests', 'blockers', 'next'].some((key) => fields[key] === undefined))) return null;
  const list = (key) => [fields[key], ...items[key]].map(optionalValue).filter((value) => value !== null);
  const status = optionalValue(fields.status)?.toLowerCase();
  const goal = optionalValue(fields.goal);
  return {
    lastField,
    checkpoint: {
      task,
      ...(goal ? { goal } : {}),
      tests: list('tests'),
      blockers: list('blockers'),
      next: optionalValue(fields.next),
      ...(['done', 'partial', 'blocked'].includes(status) ? { status } : {}),
    },
  };
}

function readFence(lines, open, end, closed) {
  let heading = end - 1;
  while (heading > open.line && !HEADER.test(lines[heading])) heading -= 1;
  const unlabelled = heading === open.line && !open.labelled;
  if (!closed && unlabelled) return null;
  const fields = readFields(lines, heading + 1, end, { requireAll: unlabelled, fenced: true });
  return fields && { start: open.line, end: closed ? end : end - 1, checkpoint: fields.checkpoint };
}

/** Finds the last valid block and its inclusive line bounds. Unlabelled blocks need a complete fence and all four fields. */
export function findCheckpointBlock(lines) {
  let open = null;
  let block = null;
  for (let i = 0; i < lines.length; i += 1) {
    const fence = lines[i].trimEnd().match(FENCE);
    if (open) {
      if (!fence || fence[1][0] !== open.marker[0] || fence[1].length < open.marker.length || fence[2]) continue;
      block = readFence(lines, open, i, true) ?? block;
      open = null;
    } else if (fence && (fence[1][0] === '~' || !fence[2].includes('`'))) {
      open = { line: i, marker: fence[1], labelled: /(?:^|\s)checkpoint:?(?:\s|$)/i.test(fence[2]) };
    } else if (HEADER.test(lines[i])) {
      const fields = readFields(lines, i + 1, lines.length);
      if (fields) {
        block = { start: i, end: fields.lastField, checkpoint: fields.checkpoint };
        i = fields.lastField;
      }
    }
  }
  return (open && readFence(lines, open, lines.length, false)) || block;
}

export function parseCheckpointBlock(text) {
  return typeof text === 'string' ? findCheckpointBlock(text.split(/\r?\n/))?.checkpoint ?? null : null;
}

/** A queued handoff needs the canonical block at the end of the completed reply. */
export function parseFinalCheckpointBlock(text) {
  if (typeof text !== 'string') return null;
  const lines = text.trimEnd().split(/\r?\n/);
  const block = findCheckpointBlock(lines);
  if (!block || block.end !== lines.length - 1 || lines[block.end].trim() !== '\`\`\`') return null;
  const opening = lines[block.start].trim();
  const labelled = /^\`\`\`checkpoint$/i.test(opening);
  if (!labelled && (!/^\`\`\`(?:text)?$/i.test(opening) || lines[block.start + 1]?.trim() !== 'CHECKPOINT')) return null;
  const fieldsAt = block.start + (lines[block.start + 1]?.trim() === 'CHECKPOINT' ? 2 : 1);
  return readFields(lines, fieldsAt, block.end, { requireAll: true, canonical: true })?.checkpoint ?? null;
}

/**
 * True when every blocker of the last block is a `user:` item and its status
 * doesn't claim a result. Reads raw lines to reject ambiguous inputs. Everything ambiguous counts
 * as a real blocker, so the steer hears about it: unlabelled items, other
 * labels, unindented extra lines, a repeated field and an unknown status.
 */
export function waitsOnlyForUser(text) {
  if (typeof text !== 'string') return false;
  const lines = text.split(/\r?\n/);
  const block = findCheckpointBlock(lines);
  if (!block) return false;
  const seen = new Set();
  const items = [];
  let current = null;
  for (const line of lines.slice(block.start, block.end + 1)) {
    if (!line.trim() || FENCE.test(line) || HEADER.test(line)) continue;
    const field = line.match(FIELD);
    const name = field?.[1].toLowerCase();
    if (FIELD_NAMES.has(name)) {
      if (seen.has(name)) return false;
      seen.add(name);
      current = name;
      if (name === 'status' && !/^\W*(?:partial|blocked)\b/i.test(field[2])) return false;
      if (name === 'blockers') items.push(...field[2].split(';'));
    } else if (current === 'blockers') {
      const [first, ...rest] = line.split(';');
      if (items.length && !field && /^\s+(?![-*+\s]|\d+[.)])/.test(line)) items.push(`${items.pop()} ${first}`, ...rest);
      else items.push(first.replace(/^\s*[-*+]\s+/, ''), ...rest);
    }
  }
  const filled = items.map(normalize).filter(Boolean);
  return filled.length > 0 && filled.every((item) => {
    const question = item.match(/^[*_`]*user[*_`]*\s*:[*_`]*\s*(.+)$/i)?.[1];
    return question && (question.includes('?') || !/^(?:none|keine?|nichts|n\/a|[-–—]+)(?!\w)/i.test(question)) && !/(?:^|\s)[*_`]*(?:hub|domain|steer|review)[*_`]*\s*:/i.test(question);
  });
}

export function formatCheckpointBlock({ task, goal, tests = [], blockers = [], next = null, status }) {
  const oneLine = (value) => String(value ?? '').replace(/\s*\n\s*/g, ' ').trim();
  const list = (values) => values?.map(oneLine).filter(Boolean).join('; ') || 'none';
  return ['```text', 'CHECKPOINT', `task: ${oneLine(task)}`.trimEnd(), ...(goal ? [`goal: ${oneLine(goal)}`] : []), `tests: ${list(tests)}`, `blockers: ${list(blockers)}`, `next: ${next ? oneLine(next) : 'none'}`, ...(status ? [`status: ${status}`] : []), '```'].join('\n');
}
