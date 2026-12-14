import { DatabaseSync } from 'node:sqlite';
import { randomBytes } from 'node:crypto';
import { key } from './state.js';

export class Refusal extends Error {}

export function requireThat(ok, reason = '目标不唯一或已变化，请重新查询。') {
  if (!ok) throw new Refusal(reason);
}

// Consume the right to hand off exactly once, even across multiple stdio processes.
// The native Bot owns execution. No task text, addresses or user IDs are stored here.
export function ledger(filename, clock = Date.now) {
  const db = new DatabaseSync(filename);
  db.exec(`PRAGMA busy_timeout=3000;
    CREATE TABLE IF NOT EXISTS plans (
      ticket TEXT PRIMARY KEY, scope TEXT NOT NULL, event TEXT UNIQUE NOT NULL,
      fingerprint TEXT NOT NULL, project TEXT NOT NULL, session TEXT, agent TEXT NOT NULL,
      expires INTEGER NOT NULL, confirmation TEXT UNIQUE
    )`);
  const byEvent = db.prepare('SELECT * FROM plans WHERE event=?');
  const byTicket = db.prepare('SELECT * FROM plans WHERE ticket=? AND scope=?');
  const insert = db.prepare('INSERT OR IGNORE INTO plans VALUES (?,?,?,?,?,?,?,?,NULL)');
  const consume = db.prepare('UPDATE OR IGNORE plans SET confirmation=? WHERE ticket=? AND scope=? AND fingerprint=? AND expires>? AND confirmation IS NULL');
  const fingerprint = p => key(p.scope, p.event, p.project, p.session, p.agent, p.task, p.revision);
  return {
    prepare(p) {
      const scope = key(p.scope);
      const event = key(scope, p.event);
      const now = clock();
      insert.run(randomBytes(12).toString('hex'), scope, event, fingerprint(p),
        p.project, p.session ?? null, p.agent, now + 10 * 60_000);
      const plan = byEvent.get(event);
      requireThat(plan && plan.fingerprint === fingerprint(p), '同一请求的目标或任务已改变，请由主人重新提出。');
      requireThat(!plan.confirmation && plan.expires > now, '交接已领取或已过期。先核实原任务，禁止重发。');
      return { ticket: plan.ticket, expires: plan.expires };
    },
    claim(p) {
      requireThat(p.approved === true && p.confirmation !== p.event, '需要同一主人在原私聊中的另一次明确确认。');
      const changed = consume.run(key(p.scope, p.confirmation), p.ticket, key(p.scope), fingerprint(p), clock());
      requireThat(changed.changes === 1, '确认无效、过期或已使用。检查原任务，禁止重复派发。');
    },
    find(scope, ticket) {
      const plan = byTicket.get(ticket, key(scope));
      requireThat(plan?.confirmation, '该上下文中没有已交接的任务。');
      return plan;
    },
    close: () => db.close(),
  };
}
