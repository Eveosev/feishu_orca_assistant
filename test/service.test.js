import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { service } from '../src/service.js';
import { ledger } from '../src/ledger.js';

const scope = 'demo-owner.thread';
async function fixture(t, resume = false) {
  const dir = mkdtempSync(join(tmpdir(), 'handoff-'));
  const file = join(dir, 'plans.sqlite');
  let now = 10;
  const w = { repo: 'demo', name: 'main', branch: 'main', selector: 'identity:one', id: 'one' };
  const c = { id: 'chat', agent: 'codex', title: 'Example', state: 'done', updatedAt: 1 };
  const rows = [w, { ...w, id: 'two', selector: 'identity:two' }, { ...w, id: 'bot' }];
  const api = {
    list: async () => rows, installed: async () => ['codex', 'claude', 'antigravity'],
    chats: async () => [c],
  };
  const db = ledger(file, () => now);
  const second = ledger(file, () => now);
  const make = store => service(api, store, { blockedWorktreeIds: ['bot'] });
  t.after(() => { db.close(); second.close(); rmSync(dir, { recursive: true, force: true }); });
  const app = make(db);
  const list = await app.projects({ scope, query: 'DeMo' });
  const { project } = list.items[0];
  const { items: [chat] } = await app.sessions({ scope, project });
  const intent = {
    scope, project, ...(resume ? { session: chat.session } : {}),
    agent: 'codex', event: 'request', task: '核对示例文档中的格式。',
  };
  const plan = await app.prepare(intent);
  const p = { ...intent, ticket: plan.ticket, approved: true, confirmation: 'reply' };
  return { app, other: make(second), w, c, rows, api, list, intent, p, file, expire() { now += 600_000; } };
}

test('same names stay distinct, no implicit selection or cross-scope and cross-project reuse', async t => {
  const { app, list, p, rows, w } = await fixture(t, true);
  assert.equal(list.total, 2);
  const project = list.items[1].project;
  assert.notEqual(p.project, project);
  await assert.rejects(app.sessions({ scope, project: 'demo' }));
  await assert.rejects(app.sessions({ scope: 'other', project }));
  await assert.rejects(app.prepare({ ...p, project }));
  rows.push({ ...w });
  await assert.rejects(app.claim(p));
});

test('plan is bound to content, owner thread and fresh explicit confirmation, even after restart', async t => {
  const { app, other, intent, p, file, expire } = await fixture(t);
  assert.equal((await other.prepare(intent)).ticket, p.ticket);
  for (const change of [{ approved: false }, { scope: 'other' }, { event: 'other' }, { task: 'changed' },
    { confirmation: p.event }, { ticket: 'other' }, { agent: 'claude' }])
    await assert.rejects(app.claim({ ...p, ...change }));
  await assert.rejects(app.prepare({ ...intent, task: 'different' }));
  await assert.rejects(app.status({ ...p, receipt: 'unclaimed' }));
  assert.equal(readFileSync(file).includes(Buffer.from(intent.task)), false);
  expire();
  await assert.rejects(other.claim(p));
});

test('exactly one process gets native worker argv, no shell and no delivery on replay', async t => {
  const { app, other, p, intent } = await fixture(t);
  const results = await Promise.allSettled([app.claim(p), other.claim(p)]);
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  const out = results.find(r => r.status === 'fulfilled').value;
  assert.deepEqual(out.argv, ['orchestration', 'worker-start', '--worktree', 'identity:one',
    '--agent', 'codex', '--spec-file', '-', '--environment', 'local', '--json']);
  assert.ok(out.stdin.includes(p.ticket) && out.stdin.includes(p.task));
  await assert.rejects(app.prepare(intent));
  const next = { ...intent, event: 'second' };
  const { ticket } = await app.prepare(next);
  await assert.rejects(app.claim({ ...p, ...next, ticket }));
});

test('stale or busy session, missing agent, replaced checkout and changed branch fail closed', async t => {
  const { app, p, c, w, api } = await fixture(t, true);
  for (const state of ['working', 'blocked', 'waiting', 'unknown']) {
    c.state = state;
    await assert.rejects(app.claim(p));
  }
  c.state = 'done';
  c.updatedAt++;
  await assert.rejects(app.claim(p));
  c.updatedAt--;
  w.branch = 'changed';
  await assert.rejects(app.claim(p));
  w.branch = 'main';
  w.instance = 'new';
  await assert.rejects(app.claim(p));
  delete w.instance;
  api.installed = async () => [];
  await assert.rejects(app.claim(p));
});

test('a quoted notice binds a unique completion at preview and claim, never a new worker', async t => {
  const { app, intent, c, api } = await fixture(t, true);
  const quotedCompletedAt = '2001-01-01 09:12:54';
  const quote = { ...intent, event: 'quoted', quotedCompletedAt };
  await assert.rejects(app.prepare({ ...quote, session: undefined }));
  await assert.rejects(app.prepare(quote)); // Missing completion time.
  c.completedAt = quotedCompletedAt;
  const collision = { ...c, id: 'other-chat' };
  api.chats = async () => [collision, c];
  await assert.rejects(app.prepare(quote));
  api.chats = async () => [c, { ...collision, agent: 'claude' }];
  const plan = await app.prepare(quote);
  assert.equal(plan.quotedCompletedAt, quotedCompletedAt);
  const approved = { ...quote, ticket: plan.ticket, approved: true, confirmation: 'reply-quoted' };
  await assert.rejects(app.claim({ ...approved, quotedCompletedAt: undefined }));
  c.completedAt = '2001-01-01 09:12:55';
  await assert.rejects(app.claim(approved));
  await assert.rejects(app.claim({ ...approved, quotedCompletedAt: c.completedAt }));
  c.completedAt = quotedCompletedAt;
  api.chats = async () => [c, collision];
  await assert.rejects(app.claim(approved));
  api.chats = async () => [c];
  assert.deepEqual((await app.claim(approved)).argv.slice(0, 3), ['agent', 'send', 'orca_session_id:chat']);
  await assert.rejects(app.claim(approved));
});

test('worker progress verifies dispatch, local checkout, run, task and marker before summarizing', async t => {
  const { app, p, api, w } = await fixture(t);
  const out = await app.claim(p);
  const dispatch = { id: 'dispatch', runId: 'run', taskId: 'task' };
  const task = { id: 'task', run_id: 'run', status: 'dispatched', spec: out.stdin, result: '检查完成。' };
  const worker = { dispatchId: 'dispatch', worktreeId: w.id, startOptions: { agent: p.agent } };
  api.worker = async () => ({ dispatch, worker });
  api.tasks = async () => ({ runId: 'run', tasks: [task] });
  const args = { ...p, receipt: 'dispatch' };
  assert.equal((await app.status(args)).summary, undefined);
  task.status = 'completed';
  assert.equal((await app.status(args)).summary, task.result);
  await assert.rejects(app.status({ ...args, scope: 'wrong' }));
  await assert.rejects(app.status({ ...args, receipt: 'wrong' }));
  task.spec = 'unrelated';
  await assert.rejects(app.status(args));
});

test('resume handoff and independent turn checks prevent stale or unrelated replies', async t => {
  const { app, api, p } = await fixture(t, true);
  const out = await app.claim(p);
  const body = out.argv[3];
  assert.deepEqual(out.argv, ['agent', 'send', 'orca_session_id:chat', body, '--environment', 'local', '--json']);
  assert.ok(body.includes(p.ticket) && body.endsWith(p.task));
  const args = { ...p, receipt: 'request' };
  const r = { status: 'done', outcome: 'success', turn: 'own', requestId: 'request', orcaSessionId: 'chat' };
  const entries = [{ kind: 'message', role: 'user', text: body },
    { kind: 'message', role: 'assistant', text: '检查通过。' }];
  api.wait = async () => r;
  api.read = async () => ({ kind: 'chat', state: 'done', orcaSessionId: 'chat', entries });
  assert.equal((await app.status(args)).summary, '检查通过。');
  entries.push({ kind: 'message', role: 'user', text: 'different' });
  assert.equal((await app.status(args)).verified, false);
  r.turn = 'shared';
  assert.equal((await app.status(args)).summary, undefined);
  r.orcaSessionId = 'other';
  await assert.rejects(app.status(args));
});
