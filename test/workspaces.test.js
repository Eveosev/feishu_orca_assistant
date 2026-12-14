import test from 'node:test';
import assert from 'node:assert/strict';
import { createWorkspaces, workspaceFromRow } from '../src/workspaces.js';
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
  assert.equal(await query([turn]), notices[0].text.split('codex · ')[1]);
  assert.equal(await query([turn], 'working'), undefined);
  for (const agents of [[], [turn, turn], [{ ...turn, interrupted: true }], [{ ...turn, mainAgent: null }],
    [{ ...turn, orcaSessionId: 'other' }], [{ ...turn, stateStartedAt: undefined }]])
    assert.equal(await query(agents), undefined);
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
