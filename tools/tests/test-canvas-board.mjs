import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const source = new URL('../../', import.meta.url);

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'canvas-board-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cli = join(root, 'tools', 'canvas-board.mjs');
  const folder = join(root, 'docs', 'canvas-v2');
  const backlog = join(folder, 'backlog.json');
  mkdirSync(join(root, 'tools'));
  mkdirSync(join(folder, 'implementation'), { recursive: true });
  cpSync(new URL('tools/canvas-board.mjs', source), cli);
  cpSync(new URL('docs/canvas-v2/backlog.json', source), backlog);
  const call = async (...args) => (await exec(process.execPath, [cli, ...args])).stdout;
  return { call, backlog, folder };
}

test('handoff, evidence and dependent ticket readiness', async t => {
  const { call } = fixture(t);
  await assert.rejects(call('start', 'CAN-004', '等待', '--owner', 'A'), /依赖尚未完成/);
  await call('start', 'CAN-003', '--owner', 'A', '分支 work');
  await call('block', 'CAN-003', '等待样例');
  assert.match(await call('next'), /等待样例/);
  await call('resume', 'CAN-003', '得到样例', '--owner', 'B');
  assert.match(await call('next'), /B · 得到样例/);
  await call('note', 'CAN-003', '已验证账户流程');
  await assert.rejects(call('done', 'CAN-003', '缺证据'), /缺少非空字段/);
  await call('done', 'CAN-003', '提交 abc', '--unit', '单元结果', '--live', '浏览器记录', '--perf', '延迟基线');
  assert.match(await call('next'), /ready    CAN-004/);
  assert.match(await call('show', 'CAN-003'), /浏览器记录/);
  await assert.rejects(call('resume', 'CAN-003', '重复启动'), /不允许/);
  assert.match(await call('check'), /OK/);
});

test('concurrent claims have one winner and parallel notes are retained', async t => {
  const { call } = fixture(t);
  const claims = await Promise.allSettled(['A', 'B'].map(who => call('start', 'CAN-002', '领取', '--owner', who)));
  assert.equal(claims.filter(c => c.status === 'fulfilled').length, 1);
  assert.match(claims.find(c => c.status === 'rejected').reason.message, /不允许 active/);
  await Promise.all(['笔记一', '笔记二'].map(note => call('note', 'CAN-002', note)));
  const result = await call('show', 'CAN-002');
  assert.match(result, /笔记一/);
  assert.match(result, /笔记二/);
});

test('unknown and cyclic dependencies fail validation', async t => {
  const { call, backlog } = fixture(t);
  const catalog = JSON.parse(readFileSync(backlog));
  const ticket = catalog[0].tickets[0];
  for (const bad of [['CAN-999'], [ticket.id]]) {
    ticket.depends = bad;
    writeFileSync(backlog, JSON.stringify(catalog));
    await assert.rejects(call('check'), /依赖/);
  }
});

test('existing implementation history survives pickup and subsequent writes', async t => {
  const { call, folder } = fixture(t);
  const original = [
    { action: 'start', message: '试点', owner: '分析师', at: '2026-12-06T09:26:49+00:00' },
    { action: 'block', message: '待报表', at: '2026-12-06T09:26:49+00:00' },
  ];
  const path = join(folder, 'implementation', 'CAN-001.json');
  writeFileSync(path, JSON.stringify(original));
  assert.match(await call('next'), /分析师 · 待报表/);
  await call('resume', 'CAN-001', '资料已到');
  const entries = JSON.parse(readFileSync(path));
  assert.deepEqual(entries.slice(0, -1), original);
  assert.equal(entries.at(-1).action, 'resume');
});
