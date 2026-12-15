import { key } from './state.js';
import { workspaceKey, chatKey } from './workspaces.js';
import { marker } from './origin.js';
import { requireThat } from './ledger.js';
import { summarize } from './summary.js';

const label = text => String(text ?? '').replace(/[\p{Cc}\p{Cf}]/gu, ' ')
  .replaceAll('<', '＜').trim().slice(0, 90).toWellFormed();
const info = w => ({ repo: label(w.repo), name: label(w.name), branch: label(w.branch), main: w.main });
const projectKey = (scope, w) => key(scope, workspaceKey(w));
const sessionKey = (scope, w, c) => key(projectKey(scope, w), chatKey(c.id, c.agent));

function unique(list, predicate) {
  const matches = list.filter(predicate);
  requireThat(matches.length === 1);
  return matches[0];
}

function page(items, { query = '', offset = 0 }) {
  const search = query.trim().toLowerCase();
  const matches = items.filter(item => [item.name, item.repo, item.branch, item.title, item.agent]
    .some(value => value?.toLowerCase().includes(search)));
  return {
    total: matches.length, items: matches.slice(offset, offset + 15),
    nextOffset: offset + 15 < matches.length ? offset + 15 : null,
  };
}

// Last user turn must be the one this Bot handed off. Never use a session preview as a result.
function matchedReply(history, id, tag) {
  if (history.kind !== 'chat' || history.state !== 'done' || history.orcaSessionId !== id) return;
  const messages = history.entries.filter(e => e.kind === 'message');
  const index = messages.findLastIndex(m => m.role === 'user');
  if (index < 0 || !messages[index].text?.startsWith(tag + '\n')) return;
  const last = messages.slice(index + 1).findLast(m => m.role === 'assistant' && m.text?.trim());
  if (last) return summarize(last.text.trim(), false);
}

export function service(api, plans, policy = {}) {
  async function list() {
    return (await api.list()).filter(w => !policy.blockedWorktreeIds?.includes(w.id) &&
      (!policy.allowWorktreeIds || policy.allowWorktreeIds.includes(w.id)));
  }
  async function project(scope, id) {
    return unique(await list(), w => projectKey(scope, w) === id);
  }
  async function chat(scope, w, id, quotedCompletedAt) {
    const chats = await api.chats(w);
    const selected = unique(chats, c => sessionKey(scope, w, c) === id);
    if (quotedCompletedAt !== undefined) {
      // A notice identifies a turn only to the second. Check the whole workspace, not a filtered page.
      const match = unique(chats, c => c.agent === selected.agent && c.completedAt === quotedCompletedAt);
      requireThat(match === selected, '引用时间与选定会话不符，请核对原提醒。');
    }
    return selected;
  }
  async function resolve(p) {
    const w = await project(p.scope, p.project);
    requireThat((await api.installed(w)).includes(p.agent), '此工作区没有所选 Agent。');
    requireThat(p.quotedCompletedAt === undefined || p.session, '引用续办需要指定原会话。');
    const c = p.session && await chat(p.scope, w, p.session, p.quotedCompletedAt);
    if (c) requireThat(c.agent === p.agent && c.state === 'done', '会话忙碌、需要人工处理或 Agent 不符。');
    // Bind quoted turns without changing existing fingerprints for ordinary handoffs.
    const revision = p.quotedCompletedAt === undefined ? c?.updatedAt : [c.updatedAt, p.quotedCompletedAt];
    return { w, c, revision };
  }
  return {
    async projects(p) {
      return page((await list()).map(w => ({ ...info(w), project: projectKey(p.scope, w) })), p);
    },
    async sessions(p) {
      const w = await project(p.scope, p.project);
      const [agents, chats] = await Promise.all([api.installed(w), api.chats(w)]);
      return { workspace: info(w), agents, ...page(chats.map(c => ({
        session: sessionKey(p.scope, w, c), title: label(c.title), agent: c.agent,
        state: c.state, completedAt: c.completedAt, resumable: agents.includes(c.agent) && c.state === 'done',
      })), p) };
    },
    async prepare(p) {
      const { w, c, revision } = await resolve(p);
      return { ...plans.prepare({ ...p, revision }), workspace: info(w), agent: p.agent,
        ...(p.quotedCompletedAt !== undefined && { quotedCompletedAt: p.quotedCompletedAt }),
        mode: c ? 'resume' : 'worker', title: c ? label(c.title) : undefined, task: p.task,
        instruction: '向同一私聊主人展示项目、分支、会话或新任务、Agent 和完整任务，等待明确确认。尚未派发。' };
    },
    async claim(p) {
      const { w, c, revision } = await resolve(p);
      plans.claim({ ...p, revision });
      const body = marker(p.ticket) + '\n' + p.task;
      const common = ['--environment', 'local', '--json'];
      const native = c ? {
        argv: ['agent', 'send', 'orca_session_id:' + c.id, body, ...common],
        receipt: '保存 accepted 的 receipt.requestId，禁止 --now。用 task_status 查询。'
      } : {
        argv: ['orchestration', 'worker-start', '--worktree', w.selector, '--agent', p.agent,
          '--spec-file', '-', ...common],
        stdin: body + '\nPlacement: this machine (local).',
        receipt: '如有原生待办，按 Orca 规则带上 --item。保存 dispatchId，等待 worker_done 并只回原线程一次。'
      };
      return { status: 'handoff_only', ...native,
        instruction: '本工具没有执行任务。由当前 Bot 用 Orca 原生能力提交一次。argv 为独立参数，stdin 为字面正文，严禁拼接 shell、泄露地址或替用户批准权限。回执不明先核查，禁止另派。' };
    },
    async status({ scope, ticket, receipt }) {
      const plan = plans.find(scope, ticket);
      const w = await project(scope, plan.project);
      const tag = marker(ticket);
      if (plan.session) {
        const c = await chat(scope, w, plan.session);
        const r = await api.wait(receipt, 1);
        requireThat(r.requestId === receipt && r.orcaSessionId === c.id && c.agent === plan.agent);
        if (r.status !== 'done' || r.outcome !== 'success' || r.turn !== 'own')
          return { state: r.status, outcome: r.outcome, needsHuman: !!r.blockedOn, verified: false };
        const summary = matchedReply(await api.read(c.id), c.id, tag);
        return { state: r.status, verified: Boolean(summary), summary };
      }
      const { dispatch, worker } = await api.worker(receipt);
      requireThat(dispatch?.id === receipt && worker?.dispatchId === receipt && worker.worktreeId === w.id &&
        worker.startOptions?.agent === plan.agent);
      const result = await api.tasks(dispatch.runId);
      requireThat(result.runId === dispatch.runId);
      const task = unique(result.tasks, t => t.id === dispatch.taskId && t.run_id === dispatch.runId &&
        t.spec?.startsWith(tag + '\n'));
      return { state: task.status, verified: true,
        summary: task.status === 'completed' && typeof task.result === 'string' ?
          summarize(task.result, false) : undefined };
    },
  };
}
