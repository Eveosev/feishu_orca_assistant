import { DatabaseSync } from 'node:sqlite';
import { checkIdentity } from './config.js';
import { key } from './state.js';
import { summarize } from './summary.js';
import { isNativeTurn } from './origin.js';

const tenMinutes = 600_000;
const reviewStart = /^(?:\/review\b|\[review\]|【评审】|(?:please\s+|(?:请|麻烦)?(?:帮我)?\s*(?:做一下|做一次|进行一次|进行|做|再)?\s*)(?:代码审查|代码评审|审查|评审|审阅|(?:code[ -]?)?review\b))/iu;
const fromFeishu = /^\[飞书任务 [a-f0-9]{24}(?: (\d{13}))?\]\s*/u;

function safeLabel(value) {
  return String(value ?? '').replace(/[\p{Cc}\p{Cf}]/gu, ' ').replaceAll('<', '＜')
    .trim().slice(0, 80).toWellFormed();
}

function notice(workspace, agent, isReview, endedAt, summary) {
  const project = [...new Set([workspace.repo, workspace.displayName, workspace.branch?.replace(/^refs\/heads\//, '')]
    .map(safeLabel).filter(Boolean))].join(' · ');
  const time = new Date(endedAt).toLocaleString('sv-SE', { hour12: false });
  return [
    isReview ? 'Orca · Review 已完成' : 'Orca · 任务已完成',
    project || '本机工作区',
    summary ? '摘要　' + summary : '未能提取本轮摘要，请在 Orca 查看。',
    (safeLabel(agent.agentType) || 'Agent') + ' · ' + time,
  ].join('\n');
}

// Use actual turn boundaries. updatedAt can change when a title or a preview changes.
export function collect(rows, previous, now, excludedWorktreeIds = new Set(), boot = 0) {
  const known = new Map(previous?.data.map(item => [item.id, item]));
  const notices = [];
  const states = new Map();
  for (const w of rows) {
    const excluded = excludedWorktreeIds.has(w.worktreeId);
    for (const a of w.agents ?? []) {
      if (!a.orcaSessionId || a.parentPaneKey || !Number.isSafeInteger(a.stateStartedAt)) continue;
      const id = key(a.orcaSessionId);
      const old = known.get(id);
      const main = a.mainAgent;
      const since = a.stateStartedAt;
      const same = old?.state === a.state && old.since === since;
      const continuing = old && (same || old.state !== 'done');
      const prompt = String(a.prompt ?? '').trim();
      const marker = fromFeishu.exec(prompt);
      const native = isNativeTurn(a) || Boolean(continuing && old.native);
      const viaFeishu = Boolean(marker || (continuing && old.viaFeishu));
      const review = [prompt.replace(fromFeishu, ''), a.taskTitle, a.conversationName]
        .some(x => typeof x === 'string' && reviewStart.test(x.trim())) || Boolean(continuing && old.review);
      // New submissions carry the dispatch time even if the entire turn fell between
      // scans. For older markers unseen during an outage, use the last observation.
      const submitted = Number(marker?.[1]);
      const started = submitted > 0 && submitted <= since ? submitted
        : continuing ? old.started ?? old.since
        : viaFeishu && a.state === 'done' && previous ? previous.when : since;
      const complete = a.state === 'done' && main?.state === 'done' && main.outcome === 'success'
        && !a.interrupted && Number.isSafeInteger(main.stateStartedAt);
      // A preview can still belong to the preceding turn. Only persist its fingerprint.
      const reply = typeof a.lastAssistantMessage === 'string' ? a.lastAssistantMessage.trim() : '';
      const replyHash = reply ? key(reply) : old?.replyHash;
      states.set(id, { id, state: a.state, since, started, review, viaFeishu, native, complete, replyHash });
      // Keep observing excluded turns so removing the exclusion never replays them.
      if (excluded || native) continue;
      // The initial scan is a baseline. A fresh done timestamp also catches short turns
      // that began and finished between scans, without replaying old sessions on reopen.
      if (!previous || !complete || (same && old.complete !== false)) continue;
      if (old && !same && since <= old.since) continue;
      if (!continuing && since < Math.max(previous.when, boot)) continue;
      // The project bridge already replies to short Feishu submissions. Its own wait
      // expires after ten minutes, so take over notifications for longer tasks.
      if (viaFeishu && since - started < tenMinutes) continue;
      const summary = reply && reply !== prompt && replyHash !== old?.replyHash ? summarize(reply, review) : '';
      notices.push({
        digest: key(id, main.stateStartedAt),
        text: notice(w, a, review, since, summary),
      });
    }
  }
  return { snapshot: { when: now, data: [...states.values()] }, notices };
}

// Separate from events.sqlite, so this watcher can be stopped independently. Hold an
// exclusive lock to keep a second terminal from racing the same delivery.
export function openNotifications(path, config) {
  const db = new DatabaseSync(path);
  const scope = key(config.appId, config.ownerId, config.profile);
  try {
    db.exec('PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE; COMMIT;');
    db.exec('CREATE TABLE IF NOT EXISTS snapshot (scope TEXT PRIMARY KEY, data TEXT NOT NULL);' +
      'CREATE TABLE IF NOT EXISTS deliveries (token TEXT PRIMARY KEY, scope TEXT, body TEXT, ts INTEGER, attempts INTEGER DEFAULT 0)');
  } catch (error) {
    db.close();
    throw error;
  }
  const select = db.prepare('SELECT data FROM snapshot WHERE scope=?');
  const save = db.prepare('INSERT OR REPLACE INTO snapshot VALUES (?, ?)');
  const queue = db.prepare('INSERT OR IGNORE INTO deliveries(token,scope,body,ts) VALUES(?,?,?,?)');
  const pending = db.prepare('SELECT token, body, attempts FROM deliveries WHERE scope=? AND body IS NOT NULL AND attempts < 3 ORDER BY ts');
  const update = db.prepare(`UPDATE deliveries SET attempts=attempts+1,
    body=CASE WHEN ? THEN NULL ELSE body END WHERE token=?`);
  const prune = db.prepare('DELETE FROM deliveries WHERE body IS NULL AND scope = ? AND ts < ?');
  return {
    read() {
      const saved = select.get(scope);
      return saved && JSON.parse(saved.data);
    },
    commit(snapshot, notices) {
      db.exec('BEGIN');
      try {
        for (const { digest, text } of notices)
          queue.run(key(scope, digest), scope, text, snapshot.when);
        save.run(scope, JSON.stringify(snapshot));
        prune.run(scope, snapshot.when - 7 * 86_400_000);
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
    pending: () => pending.all(scope),
    record: (token, finished) => update.run(Number(finished), token),
    close: () => db.close(),
  };
}

export async function verifyRecipient(lark, config) {
  checkIdentity(config, await lark.identity('bot'), 'bot');
  checkIdentity(config, await lark.identity('user'), 'user');
}

export function createNotifier({ store, config, lark, workspaces, signal, now = Date.now, log = console.error }) {
  const excludedWorktreeIds = new Set(config.notifyExcludedWorktreeIds);
  let previous = store.read();
  // Across short restarts keep observed running turns, skip unseen history.
  const boot = now();
  if (previous && (boot - previous.when > 30 * 60_000 || boot < previous.when)) previous = undefined;
  let lastSaved = 0;
  async function scan() {
    const time = now();
    const rows = await workspaces.localRows();
    const { snapshot, notices } = collect(rows, previous, time, excludedWorktreeIds, boot);
    if (!lastSaved && excludedWorktreeIds.size) {
      const matched = rows.filter(w => excludedWorktreeIds.has(w.worktreeId)).length;
      log('已配置 ' + excludedWorktreeIds.size + ' 个工作区 ID，当前跳过 ' + matched + ' 个工作区的完成提醒。');
    }
    if (!lastSaved || !previous || notices.length || time - lastSaved >= 60_000 ||
        JSON.stringify(snapshot.data) !== JSON.stringify(previous.data)) {
      store.commit(snapshot, notices);
      lastSaved = time;
    }
    previous = snapshot;
    for (const item of store.pending()) {
      if (signal?.aborted) break;
      await verifyRecipient(lark, config);
      if (signal?.aborted) break;
      try {
        await lark.notify(config.ownerId, item.body, item.token);
      } catch {
        const exhausted = item.attempts >= 2;
        store.record(item.token, false);
        log(exhausted ? '飞书通知未确认送达，已保留待查，请核对权限与网络。' : '飞书通知未确认送达，将使用相同幂等键重试。');
        continue;
      }
      store.record(item.token, true);
      log('已向绑定的飞书用户发送完成提醒。');
    }
  }
  return { scan };
}
