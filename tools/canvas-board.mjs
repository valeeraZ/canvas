import { randomUUID } from 'node:crypto';
import { readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const project = fileURLToPath(new URL('../docs/canvas-v2/', import.meta.url));
const history = join(project, 'implementation');
const fields = ['title', 'scope', 'change', 'unit', 'live', 'perf'];
const transitions = new Map([
  ['start', { from: ['backlog'], to: 'active' }],
  ['note', { from: ['active', 'blocked'] }],
  ['block', { from: ['active'], to: 'blocked' }],
  ['resume', { from: ['blocked'], to: 'active' }],
  ['done', { from: ['active'], to: 'done' }],
]);

function requireText(record, key) {
  if (typeof record[key] !== 'string' || !record[key].trim()) {
    throw new Error('缺少非空字段 ' + key);
  }
  return record[key];
}

function indexById(records, pattern) {
  const items = new Map();
  for (const record of records) {
    const id = requireText(record, 'id');
    if (!pattern.test(id) || items.has(id)) throw new Error('无效或重复 ID ' + id);
    items.set(id, record);
  }
  return items;
}

function stateAfter(events) {
  if (!Array.isArray(events)) throw new Error('实施记录必须是数组');
  let state = 'backlog';
  for (const event of events) {
    const rule = transitions.get(event.action);
    if (!rule?.from.includes(state)) throw new Error(`不允许 ${state} → ${event.action}`);
    requireText(event, 'at');
    requireText(event, 'message');
    if (event.action === 'start' || Object.hasOwn(event, 'owner')) requireText(event, 'owner');
    if (event.action === 'done') {
      for (const field of ['unit', 'live', 'perf']) requireText(event, field);
    }
    state = rule.to ?? state;
  }
  return state;
}

function validateDependencies(tickets) {
  const visited = new Set();
  const visiting = new Set();
  function visit(id) {
    if (visited.has(id)) return;
    if (visiting.has(id)) throw new Error('循环依赖 ' + id);
    visiting.add(id);
    const { depends } = tickets.get(id);
    if (!Array.isArray(depends) || new Set(depends).size !== depends.length) {
      throw new Error(id + ' 依赖无效');
    }
    for (const dependency of depends) {
      if (!tickets.has(dependency)) throw new Error(id + ' 依赖无效：' + dependency);
      visit(dependency);
    }
    visiting.delete(id);
    visited.add(id);
  }
  for (const id of tickets.keys()) visit(id);
}

function readJson(path) {
  return JSON.parse(readFileSync(path, 'utf8'));
}

function loadBoard() {
  const features = indexById(readJson(join(project, 'backlog.json')), /^F\d{2,}$/u);
  for (const feature of features.values()) {
    requireText(feature, 'title');
    requireText(feature, 'outcome');
    if (!Array.isArray(feature.tickets) || !feature.tickets.length) throw new Error('空 feature ' + feature.id);
  }
  const tickets = indexById([...features.values()].flatMap(f => f.tickets), /^CAN-\d{3,}$/u);
  for (const ticket of tickets.values()) {
    for (const field of fields) requireText(ticket, field);
    if (!['pilot', 'expansion'].includes(ticket.milestone)) throw new Error(ticket.id + ' 里程碑无效');
  }
  validateDependencies(tickets);
  const logs = new Map();
  const states = new Map();
  for (const file of readdirSync(history).filter(name => name.endsWith('.json'))) {
    const id = file.slice(0, -5);
    if (!tickets.has(id)) throw new Error('无对应工单的实施记录 ' + file);
    const entries = readJson(join(history, file));
    logs.set(id, entries);
    states.set(id, stateAfter(entries));
  }
  for (const ticket of tickets.values()) {
    const ready = ticket.depends.every(dep => states.get(dep) === 'done');
    if (!states.has(ticket.id) || states.get(ticket.id) === 'backlog') {
      states.set(ticket.id, ready ? 'ready' : 'waiting');
    } else if (!ready) {
      throw new Error(ticket.id + ' 已启动但有未完成依赖');
    }
  }
  return { features, tickets, logs, states };
}

const usage = [
  'node tools/canvas-board.mjs list | next | check | show ID',
  'node tools/canvas-board.mjs start ID 消息 --owner 负责人',
  'node tools/canvas-board.mjs note | resume ID 消息 [--owner 负责人]',
  'node tools/canvas-board.mjs block ID 消息',
  'node tools/canvas-board.mjs done ID 消息 --unit 证据 --live 证据 --perf 证据',
].join('\n');

function readCommand(args) {
  const [action, ...rest] = args;
  if (action === '--help' || action === '-h' || rest.includes('--help')) return { action: 'help' };
  if (!transitions.has(action) && !['list', 'next', 'check', 'show'].includes(action)) throw new Error(usage);
  const names = { start: ['owner'], note: ['owner'], resume: ['owner'], done: ['unit', 'live', 'perf'] };
  const options = Object.fromEntries((names[action] ?? []).map(name => [name, { type: 'string' }]));
  const { positionals, values } = parseArgs({ args: rest, options, allowPositionals: true });
  const count = transitions.has(action) ? 2 : Number(action === 'show');
  if (positionals.length !== count) throw new Error(usage);
  const [id, message] = positionals;
  return { action, id, message, ...values };
}

function saveEvents(id, events) {
  const target = join(history, id + '.json');
  const temporary = join(history, '.canvas-board-' + randomUUID() + '.tmp');
  try {
    writeFileSync(temporary, JSON.stringify(events, null, 2) + '\n', { flag: 'wx', flush: true, mode: 0o600 });
    renameSync(temporary, target);
  } finally {
    rmSync(temporary, { force: true });
  }
}

function run({ action, id, ...input }, { features, tickets, logs, states }) {
  if (action === 'check') {
    console.log(`OK · ${features.size} features · ${tickets.size} tickets · 依赖与实施记录有效`);
    return;
  }
  if (action === 'list') {
    for (const feature of features.values()) {
      const done = feature.tickets.filter(t => states.get(t.id) === 'done').length;
      console.log(`${feature.id} ${feature.title} (${done}/${feature.tickets.length})`);
      for (const t of feature.tickets) {
        console.log(`  ${t.id} ${states.get(t.id).padEnd(8)} ${t.milestone.padEnd(9)} ${t.title}`);
      }
    }
    return;
  }
  if (action === 'next') {
    const ordered = [...tickets.values()].sort((a, b) =>
      Number(b.milestone === 'pilot') - Number(a.milestone === 'pilot') || a.id.localeCompare(b.id));
    for (const label of ['active', 'blocked', 'ready']) {
      for (const t of ordered.filter(t => states.get(t.id) === label)) {
        console.log(`${label.padEnd(8)} ${t.id} [${t.milestone}] ${t.title}`);
        const entries = logs.get(t.id);
        if (entries?.length) console.log(`         ${entries.findLast(e => e.owner).owner} · ${entries.at(-1).message}`);
      }
    }
    return;
  }
  const ticket = tickets.get(id);
  if (!ticket) throw new Error('未知工单 ' + id);
  const entries = logs.get(id) ?? [];
  if (action === 'show') {
    console.log(`${id} · ${states.get(id)} · ${ticket.milestone} · ${ticket.title}`);
    console.log('依赖', ticket.depends.join(', ') || '无');
    for (const field of fields.slice(1)) console.log(field + '  ' + ticket[field]);
    for (const entry of entries) console.log(JSON.stringify(entry));
    return;
  }
  if (action === 'start' && states.get(id) === 'waiting') {
    throw new Error('依赖尚未完成：' + ticket.depends.filter(d => states.get(d) !== 'done').join(', '));
  }
  const updated = [...entries, { action, ...input, at: new Date().toISOString() }];
  const state = stateAfter(updated);
  saveEvents(id, updated);
  console.log(`${id} · ${state} · ${input.message}`);
}

async function runLocked(command) {
  // SQLite owns only the OS lock. The versioned JSON files are the board.
  const { DatabaseSync } = await import('node:sqlite');
  const lock = new DatabaseSync(join(history, '.canvas-board-lock.sqlite'));
  try {
    lock.exec('PRAGMA busy_timeout = 10000; BEGIN IMMEDIATE');
    run(command, loadBoard());
  } finally {
    lock.close();
  }
}

async function main() {
  const command = readCommand(process.argv.slice(2));
  if (command.action === 'help') return console.log(usage);
  if (!transitions.has(command.action)) {
    // Writers replace files by rename. A concurrent replacement changes the
    // directory timestamp; retry under lock before displaying any results.
    const changedAt = () => statSync(history, { bigint: true }).ctimeNs;
    const before = changedAt();
    let board;
    try {
      board = loadBoard();
    } catch (error) {
      if (before === changedAt()) throw error;
    }
    if (board && before === changedAt()) return run(command, board);
  }
  await runLocked(command);
}

try {
  await main();
} catch (error) {
  console.error('看板错误：' + error.message);
  process.exitCode = 1;
}
