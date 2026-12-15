import test from 'node:test';
import assert from 'node:assert/strict';
import { createWorkspaces, workspaceFromRow } from '../src/workspaces.js';
import { noticeBody } from '../src/post.js';
import { collect } from '../src/notifications.js';
import { service } from '../src/service.js';

const workspace = { id: 'work-1', selector: 'identity:work-1', name: 'Demo', repo: 'project', main: true, instance: undefined, workers: [], branch: 'main' };

function fixture(...responses) {
  const calls = [];
  const api = createWorkspaces(async (args, opts) => {
    calls.push({ args, opts });
    if (!responses.length) throw new Error('unexpected CLI call');
    return responses.shift();
  });
  return { api, calls };
}

test('local workspace discovery retries a truncated page, excludes remote and archived rows', async () => {
  const row = {
    worktreeId: 'work-1', displayName: 'Demo', repo: 'project', hostId: 'local', branch: 'refs/heads/main',
    isMainWorktree: true, address: { environment: 'local', worktree: workspace.selector }, preview: 'secret',
  };
  const { api, calls } = fixture({ truncated: true, totalCount: 123 }, { worktrees: [
    row, { ...row, address: null }, { ...row, hostId: 'ssh-1' }, { ...row, isArchived: true },
    { ...row, address: { ...row.address, environment: 'paired' } },
  ] });
  assert.deepEqual(await api.list(), [{ ...workspace, completions: new Map() }]);
  assert.deepEqual(calls[1].args, ['worktree', 'ps', '--limit', '123']);
});

test('chat selection rejects unrelated sessions and never exposes previews', async () => {
  const row = {
    kind: 'chat', orcaSessionId: 'abc', worktreeId: 'work-1', hostId: 'local',
    agent: 'codex', state: 'done', title: 'Demo', lastAssistantMessage: 'private',
  };
  const { api, calls } = fixture({ agents: [
    row, { ...row, kind: 'terminal' }, { ...row, worktreeId: 'other' }, { ...row, hostId: 'ssh' },
    { ...row, orcaSessionId: null },
  ] });
  assert.deepEqual(await api.chats(workspace), [{ id: 'abc', agent: 'codex', updatedAt: undefined, state: 'done', title: 'Demo' }]);
  assert.deepEqual(calls[0].args, ['agent', 'list', '--worktree', workspace.selector]);
  await assert.rejects(api.chats({ ...workspace, selector: 'active' }));
  assert.equal(calls.length, 1);
});

test('sessions exposes the actual notification time only for an unambiguous completed Chat', async () => {
  const since = Date.UTC(2026, 0, 5, 7, 30);
  const turn = {
    orcaSessionId: 'orca_session_id:example', agentType: 'codex', state: 'done', stateStartedAt: since,
    mainAgent: { state: 'done', outcome: 'success', stateStartedAt: since },
    updatedAt: since + 60000, lastAssistantMessage: 'private reply',
  };
  const row = { worktreeId: 'work-1', address: { worktree: 'identity:demo' }, agents: [turn] };
  const { notices } = collect([row], { when: since - 1, data: [] }, since + 1);
  async function query(agents, state = 'done') {
    const { api } = fixture({ agents: [{
      kind: 'chat', hostId: 'local', worktreeId: row.worktreeId, orcaSessionId: 'example',
      agent: 'codex', title: 'Example', state, updatedAt: turn.updatedAt,
    }] });
    const app = service({ ...api, list: async () => [workspaceFromRow({ ...row, agents })],
      installed: async () => ['codex'] });
    const scope = 'demo';
    const { items: [{ project }] } = await app.projects({ scope });
    const { items: [item] } = await app.sessions({ scope, project });
    assert.doesNotMatch(JSON.stringify(item), /private|updatedAt|orca_session_id/);
    return item.completedAt;
  }
  const body = noticeBody(notices[0].meta, '已核对。', 'ou_demo');
  const { title, content } = JSON.parse(body.slice('post:v1:'.length)).zh_cn;
  assert.match(title, /任务已完成/);
  assert.equal(await query([turn]), content.at(-1)[0].text.split('codex · ')[1]);
  assert.equal(await query([turn], 'working'), undefined);
  for (const agents of [[], [turn, turn], [{ ...turn, interrupted: true }], [{ ...turn, mainAgent: null }],
    [{ ...turn, orcaSessionId: 'other' }], [{ ...turn, stateStartedAt: undefined }]])
    assert.equal(await query(agents), undefined);
});

test('a simultaneous terminal notice cannot be quoted to resume a different Chat', async () => {
  const since = Date.UTC(2026, 0, 5, 7, 30);
  const turn = (id, agentType, time) => ({
    orcaSessionId: id, agentType, state: 'done', stateStartedAt: time,
    mainAgent: { state: 'done', outcome: 'success', stateStartedAt: time },
  });
  const chat = turn('chat', 'codex', since + 1);
  const terminal = turn('term', 'codex', since + 400);
  const row = { worktreeId: 'work-1', address: { worktree: 'identity:demo' }, agents: [chat] };
  const api = createWorkspaces(async () => ({ agents: row.agents.map(a => ({
    kind: a === chat ? 'chat' : 'terminal', hostId: 'local', worktreeId: row.worktreeId,
    orcaSessionId: a.orcaSessionId, agent: a.agentType, state: 'done', updatedAt: since + 500,
  })) }));
  const app = service({ ...api, list: async () => [workspaceFromRow(row)], installed: async () => ['codex'] },
    { prepare: () => ({ ticket: 'demo' }), claim() {} });
  const scope = 'demo';
  const { items: [{ project }] } = await app.projects({ scope });
  const sessions = async () => (await app.sessions({ scope, project })).items;
  const [{ session, completedAt }] = await sessions();
  assert.ok(completedAt);
  const p = { scope, project, session, agent: 'codex', task: '继续处理', quotedCompletedAt: completedAt };
  const { ticket } = await app.prepare(p);
  for (const pair of [[chat, terminal], [terminal, chat]]) {
    row.agents = pair;
    assert.equal(collect([row], { when: since, data: [] }, since + 500).notices.length, 2);
    assert.equal((await sessions())[0].completedAt, undefined);
    await assert.rejects(app.prepare(p));
    await assert.rejects(app.claim({ ...p, ticket, approved: true, confirmation: 'confirmed' }));
  }
  for (const other of [turn('term', 'claude', since + 400), turn('term', 'codex', since + 1000)]) {
    row.agents = [chat, other];
    assert.equal((await sessions())[0].completedAt, completedAt);
    assert.equal((await app.prepare(p)).mode, 'resume');
  }
});

test('active worker inventory matches only its endpoint and workspace across pages', async () => {
  const row = { hostId: 'local', worktreeId: 'demo', address: { environment: 'local', worktree: 'identity:one' },
    agents: [{ orcaSessionId: 'worker' }, { orcaSessionId: 'other' }] };
  const { api, calls } = fixture({ worktrees: [row] }, { workers: [], page: { hasMore: true, nextCursor: 'next' } },
    { workers: [
      { terminalState: 'active', resource: { worktreeId: 'demo', endpointIncarnation: 'structured:worker' } },
      { terminalState: 'active', resource: { worktreeId: 'another', endpointIncarnation: 'structured:other' } },
    ] });
  const [w] = await api.observedRows();
  assert.equal(w.agents[0].supervisedWorker, true);
  assert.equal(w.agents[1].supervisedWorker, undefined);
  assert.deepEqual(calls[2].args.slice(-2), ['--cursor', 'next']);
});

test('matching read history and request receipts are mandatory', async () => {
  const { api } = fixture({ status: 'done', requestId: 'another' }, { kind: 'chat', orcaSessionId: 'different', entries: [] });
  await assert.rejects(api.wait('one', 1));
  await assert.rejects(api.read('chat'));
  await assert.rejects(api.worker('--other'));
  await assert.rejects(api.read('chat invalid'));
});

test('quoted post and legacy text identify the same unique successful Chat for confirmed handoff', async () => {
  const since = Date.UTC(2001, 0, 1, 5);
  const turn = (id, time) => ({ orcaSessionId: id, agentType: 'codex', state: 'done', stateStartedAt: time,
    mainAgent: { state: 'done', outcome: 'success', stateStartedAt: time } });
  const row = { worktreeId: 'work-1', address: { worktree: 'identity:demo' },
    repo: 'Sample', displayName: 'Manual', branch: 'refs/heads/docs',
    agents: [turn('first', since - 5000), turn('second', since)] };
  const { notices: [event] } = collect([row], { when: since - 1, data: [] }, since + 1);
  const body = noticeBody(event.meta, '[核对](https://example.org/guide#done)\n已验证。', 'ou_demo');
  const post = JSON.parse(body.slice('post:v1:'.length)).zh_cn;
  const legacy = [post.title, 'Sample · Manual · docs', '摘要　已检查。', post.content.at(-1)[0].text].join('\n');
  const messages = new Map([
    ['om_post', { msg_type: 'post', body: { content: JSON.stringify(post) } }],
    ['om_text', { msg_type: 'text', body: { content: JSON.stringify({ text: legacy }) } }],
  ]);
  const api = createWorkspaces(async () => ({ agents: row.agents.map(a => ({
    kind: 'chat', hostId: 'local', worktreeId: row.worktreeId, orcaSessionId: a.orcaSessionId,
    agent: 'codex', title: 'Demo', state: 'done', updatedAt: since + 10000,
  })) }));
  const app = service({ ...api, list: async () => [workspaceFromRow(row)], installed: async () => ['codex'] },
    { prepare: () => ({ ticket: 'demo' }), claim() {} });
  const scope = 'demo';
  const { items: [{ project }] } = await app.projects({ scope });
  const { items } = await app.sessions({ scope, project });
  for (const reply of [{ parent_id: 'om_post' }, { parent_id: 'om_text' }]) {
    const parent = messages.get(reply.parent_id);
    const decoded = JSON.parse(parent.body.content);
    const lines = parent.msg_type === 'post'
      ? decoded.content.map(row => row.map(n => n.text).join('')) : decoded.text.split('\n').slice(1);
    assert.equal(lines[0], 'Sample · Manual · docs');
    const candidates = items.filter(c => c.resumable && c.agent + ' · ' + c.completedAt === lines.at(-1));
    assert.equal(candidates.length, 1);
    const p = { scope, project, session: candidates[0].session, agent: 'codex', task: '解释示例',
      quotedCompletedAt: lines.at(-1).split(' · ').at(-1) };
    const plan = await app.prepare(p);
    const handoff = await app.claim({ ...p, ticket: plan.ticket, approved: true, confirmation: 'confirmed' });
    assert.equal(handoff.argv[2], 'orca_session_id:second');
  }
});
