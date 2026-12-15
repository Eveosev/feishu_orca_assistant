import { isWorker } from './origin.js';
import { completedTurn, completionTime, key } from './state.js';

export function workspaceFromRow(row) {
  const completions = new Map();
  const bySecond = new Map();
  for (const agent of row.agents ?? []) {
    const id = bareSessionId(agent.orcaSessionId);
    if (!id) continue;
    // An ID visible in two panes is ambiguous. Keep no text from worktree ps.
    const duplicate = completions.has(id);
    completions.set(id, undefined);
    if (agent.parentPaneKey || !agent.agentType || !completedTurn(agent)) continue;
    // Terminals can emit the same footer as Chats but disappear from agent list
    // after filtering for resumable targets. Reject collisions before filtering.
    const completedAt = completionTime(agent.stateStartedAt);
    const footer = agent.agentType + ' · ' + completedAt;
    if (bySecond.has(footer)) {
      completions.set(bySecond.get(footer), undefined);
    } else {
      bySecond.set(footer, id);
      if (!duplicate) completions.set(id, { agent: agent.agentType, completedAt });
    }
  }
  return {
    id: row.worktreeId, selector: row.address?.worktree,
    repo: row.repo, name: row.displayName, branch: (row.branch ?? '').replace(/^refs\/heads\//, ''),
    main: row.isMainWorktree === true, instance: row.worktreeInstanceId,
    workers: (row.agents ?? []).filter(isWorker).map(a => bareSessionId(a.orcaSessionId)), completions,
  };
}

// Re-resolve these fingerprints against live local workspaces and Chats before every reply.
export const workspaceKey = w => key(w.id, w.selector, w.repo, w.name, w.branch, w.instance);
export const chatKey = (id, agent) => key(bareSessionId(id), agent);

// Selectors come from Orca, never from a Feishu message or the active window.
function selector(workspace) {
  if (!workspace?.id || typeof workspace.selector !== 'string' || !/^(id|identity|folder):.+$/u.test(workspace.selector))
    throw new Error('Orca 工作区地址无效，请重新选择项目。');
  return workspace.selector;
}

function identifier(value) {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/.test(value))
    throw new Error('Orca 返回的标识无效。');
  return value;
}

export function bareSessionId(value) {
  return typeof value === 'string' ? value.replace(/^orca_session_id:/, '') : value;
}

function sessionId(value) {
  return identifier(bareSessionId(value));
}

function normalizeSession(result) {
  const id = bareSessionId(result.orcaSessionId);
  return id === result.orcaSessionId ? result : { ...result, orcaSessionId: id };
}

export function createWorkspaces(command) {
  async function localRows() {
    const get = limit => command(['worktree', 'ps', '--limit', String(limit)]);
    let page = await get(100);
    if (page.truncated && Number.isSafeInteger(page.totalCount) && page.totalCount > 100)
      page = await get(page.totalCount);
    if (page.truncated || !Array.isArray(page.worktrees)) throw new Error('无法取得完整的 Orca 工作区列表。');
    return page.worktrees.filter(row => row.hostId === 'local' && !row.isArchived && row.worktreeId
      && row.address?.environment === 'local' && /^(id|identity|folder):.+$/u.test(row.address.worktree));
  }

  return {
    localRows,
    async observedRows() {
      const rows = await localRows();
      const owned = new Set();
      // A worker's condensed prompt can disappear before its last state update.
      // Match the exact native endpoint, never every session in its checkout.
      const seen = new Set();
      let cursor;
      do {
        const result = await command(['orchestration', 'worker-list', '--full', '--limit', '100',
          ...(cursor ? ['--cursor', cursor] : [])]);
        for (const worker of result.workers) {
          const { endpointIncarnation, worktreeId } = worker.resource ?? {};
          if (worktreeId && endpointIncarnation?.startsWith('structured:') && worker.terminalState === 'active')
            owned.add(key(worktreeId, endpointIncarnation.slice('structured:'.length)));
        }
        cursor = result.page?.hasMore && result.page.nextCursor;
        if (result.page?.hasMore && (!cursor || seen.has(cursor))) throw new Error('Worker 分页不完整。');
        seen.add(cursor);
      } while (cursor);
      for (const w of rows)
        for (const a of w.agents ?? [])
          if (owned.has(key(w.worktreeId, bareSessionId(a.orcaSessionId)))) a.supervisedWorker = true;
      return rows;
    },

    async list() {
      return (await localRows()).map(workspaceFromRow);
    },

    async chats(workspace) {
      const result = await command(['agent', 'list', '--worktree', selector(workspace)]);
      if (result.truncated || !Array.isArray(result.agents)) throw new Error('无法识别 Orca 会话列表。');
      return result.agents
        .filter(row => row.kind === 'chat' && row.hostId === 'local'
          && row.worktreeId === workspace.id && row.orcaSessionId
          && !workspace.workers?.includes(bareSessionId(row.orcaSessionId)))
        .map(row => {
          const id = sessionId(row.orcaSessionId);
          const turn = workspace.completions?.get(id);
          return {
            id, title: row.title || row.agent, agent: row.agent,
            updatedAt: row.updatedAt, state: row.state ?? 'unknown',
            ...(row.state === 'done' && turn && turn.agent === row.agent ? { completedAt: turn.completedAt } : {}),
          };
        });
    },

    async installed(workspace) {
      const { agents } = await command(['agent', 'installed', '--worktree', selector(workspace)]);
      return agents.map(a => a.id).filter(id => ['codex', 'claude', 'antigravity'].includes(id));
    },

    async worker(dispatch) {
      return command(['orchestration', 'worker-show', '--dispatch', identifier(dispatch), '--full']);
    },

    async tasks(run) {
      return command(['orchestration', 'task-list', '--run', identifier(run), '--full']);
    },

    async wait(requestId, seconds) {
      if (!Number.isInteger(seconds) || seconds < 1 || seconds > 600) throw new Error('等待时间应为 1 至 600 秒。');
      const result = await command(['agent', 'wait', identifier(requestId), '--timeout', String(seconds)], {
        timeout: seconds * 1000 + 15_000, acceptExitCodes: [0, 1, 2],
      });
      if (!result.status || (result.requestId && result.requestId !== requestId)) throw new Error('Orca 任务状态不匹配。');
      return normalizeSession(result);
    },

    async read(id, { completion = false } = {}) {
      const target = sessionId(id);
      const result = await command(['agent', 'read', 'orca_session_id:' + target, '--limit', '100'],
        completion ? { timeout: 5000 } : {});
      const transcript = completion && result.kind === 'terminal' && result.source === 'transcript';
      if ((!transcript && result.kind !== 'chat') || sessionId(result.orcaSessionId) !== target || !Array.isArray(result.entries))
        throw new Error('Orca 会话记录不匹配。');
      return normalizeSession(result);
    },
  };
}
