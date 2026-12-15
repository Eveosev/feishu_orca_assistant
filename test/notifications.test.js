import { DatabaseSync } from 'node:sqlite';
import { createLark } from '../src/lark.js';
import { key } from '../src/state.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { validate } from '../src/config.js';
import { collect, openNotifications, createNotifier } from '../src/notifications.js';

const config = { ownerId: 'ou_owner', profile: 'test', appId: 'demo' };
const user = { identity: 'user', available: true, onBehalfOf: { openId: config.ownerId }, profile: 'test', appId: 'demo' };
const bot = { ...user, identity: 'bot' };
const row = (state, since, data = {}) => ({
  orcaSessionId: 'private-session', state, stateStartedAt: since, agentType: 'codex',
  prompt: 'private-prompt', lastAssistantMessage: 'private-answer',
  mainAgent: { state, stateStartedAt: since, outcome: state === 'done' ? 'success' : undefined },
  ...data,
});
const rows = (...agents) => [{
  repo: 'App', displayName: 'main', branch: 'refs/heads/main', agents,
}];

const message = (role, text) => ({ kind: 'message', role, text });
const history = (id, answer, prompt = 'private-prompt') => ({
  kind: 'chat', agent: 'codex', orcaSessionId: id, state: 'done', limited: true,
  entries: [message('user', 'earlier prompt'), message('assistant', 'earlier answer'),
    message('user', prompt), message('assistant', 'private progress'), { kind: 'tool', name: 'private tool' },
    message('system', 'private state'), message('assistant', answer)],
});
const rendered = body => {
  const { title, content } = JSON.parse(body.slice('post:v1:'.length)).zh_cn;
  return [title, ...content.map(p => p.map(n => n.text).join(''))].join('\n');
};

test('first scan never replays history, idle metadata updates do not notify, new short turns do', () => {
  const first = collect(rows(row('done', 10)), undefined, 100);
  assert.equal(first.notices.length, 0);
  const next = collect(rows(row('done', 10, { updatedAt: 110 })), first.snapshot, 120);
  assert.equal(next.notices.length, 0);
  const done = collect(rows(row('done', 130)), next.snapshot, 140);
  assert.equal(done.notices.length, 1);
  assert.equal(done.notices[0].meta.endedAt, 130);
  assert.doesNotMatch(JSON.stringify(done.snapshot), /private-/);
  const again = collect(rows(row('done', 130)), done.snapshot, 150);
  assert.equal(again.notices.length, 0);
  const reopen = collect(rows(row('done', 100, { orcaSessionId: 'old' })), again.snapshot, 160);
  assert.equal(reopen.notices.length, 0);
});

test('prefixed legacy snapshots and bare session IDs identify the same completion', () => {
  const id = 'private-session';
  const prior = { when: 115, data: [{ id: key('orca_session_id:' + id), state: 'done', since: 115, complete: true }] };
  const done = collect(rows(row('done', 115)), prior, 115);
  assert.equal(done.notices.length, 0);
  const same = collect(rows(row('done', 115, { orcaSessionId: 'orca_session_id:' + id })), done.snapshot, 116);
  assert.equal(same.notices.length, 0);
  assert.equal(same.snapshot.data[0].id, key(id));
});

test('review intent survives completion with a missing prompt, but is not inherited by the next task', () => {
  for (const prompt of ['/review', '请帮我审查这段代码', '代码评审', '请帮我做一下 code review', 'Review these changes', 'code review: test']) {
    const first = collect(rows(row('working', 10, { prompt })), undefined, 100);
    const next = collect(rows(row('done', 120, { prompt: null })), first.snapshot, 130);
    assert.equal(next.notices.length, 1);
    assert.equal(next.notices[0].meta.review, true);
    const third = collect(rows(row('done', 140, { prompt: '请调整 preview 界面' })), next.snapshot, 150);
    assert.equal(third.notices[0].meta.review, false);
  }
});

test('no alerts for waiting, blocked, failed, interrupted, unconfirmed or child tasks', () => {
  const { snapshot } = collect(rows(row('working', 1)), undefined, 2);
  const candidates = [row('waiting', 3), row('blocked', 3), row('working', 3, { mainAgent: { state: 'done', outcome: 'success', stateStartedAt: 3 } }),
    row('done', 3, { parentPaneKey: 'parent' }), row('done', 3, { interrupted: true }),
    ...['failure', 'cancellation', 'superseded', 'unconfirmed', 'interruption', null].map(outcome =>
      row('done', 3, { mainAgent: { state: 'done', stateStartedAt: 3, outcome } }))];
  for (const candidate of candidates) assert.equal(collect(rows(candidate), snapshot, 4).notices.length, 0);
});

test('short bridge tasks get only the existing reply, long tasks get a separate completion', () => {
  const prompt = '[飞书任务 ' + 'a'.repeat(24) + ']\n/任务 测试';
  const { snapshot } = collect(rows(row('working', 1, { prompt })), undefined, 100);
  assert.equal(collect(rows(row('done', 150, { prompt })), snapshot, 200).notices.length, 0);
  assert.equal(collect(rows(row('done', 600_002, { prompt })), snapshot, 600_003).notices.length, 1);
});

test('a long bridge turn entirely between scans still notifies, a recent short one does not', () => {
  const time = 1_800_000_000_000;
  const { snapshot } = collect(rows(row('done', time - 30_000)), undefined, time);
  const completed = time + 720_000;
  const results = at => {
    const prompt = '[飞书任务 ' + 'b'.repeat(24) + (at ? ' ' + at : '') + ']\nreview for release';
    return collect(rows(row('done', completed, { prompt })), snapshot, completed + 10_000);
  };
  assert.equal(results(time + 20_000).notices.length, 1);
  assert.equal(results(time + 20_000).notices[0].meta.review, true);
  assert.equal(results(completed - 30_000).notices.length, 0);
  assert.equal(results(null).notices.length, 1);
});

function fixture(t, time = 100) {
  const dir = mkdtempSync(join(tmpdir(), 'notify-'));
  const file = join(dir, 'notify.sqlite');
  let store, notifier;
  const reads = [];
  const workspaces = {
    async localRows() { return rows(row('working', 80)); },
    async read(id) {
      reads.push(id);
      const a = (await workspaces.localRows()).flatMap(w => w.agents).find(a => a.orcaSessionId === id);
      return history(id, a.lastAssistantMessage, a.prompt);
    },
  };
  const calls = [], queued = [];
  const lark = {
    async identity(as) { return as === 'user' ? user : bot; },
    async notify(...args) { calls.push(args); },
  };
  function restart(options = {}) {
    store?.close();
    const settings = { ...config, ...options };
    store = openNotifications(file, settings);
    const commit = store.commit;
    store.commit = (snapshot, notices) => {
      commit(snapshot, notices);
      queued.push(...notices);
    };
    notifier = createNotifier({ store, config: settings, lark, workspaces, pause: async () => {}, now: () => time, log() {} });
  }
  restart();
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  return {
    file, lark, workspaces, calls, queued, reads, restart, snapshot: () => store.read(),
    async scan(at = time + 10) { time = at; await notifier.scan(); },
    complete() { workspaces.localRows = async () => rows(row('done', 115)); },
  };
}

test('two native Bot completions advance the saved snapshot without queuing or replaying on rollback', async t => {
  // Synthetic clock and sessions.
  const at = clock => Date.parse('2001-01-01T' + clock + '+08:00');
  const turns = [
    [at('08:00:39.000'), at('08:00:47.000')],
    [at('08:01:07.000'), at('08:01:08.000')],
  ];
  const f = fixture(t, at('08:00:25'));
  const options = { notifyExcludedWorktreeIds: ['folder:assistant'] };
  const botRow = agent => ({ worktreeId: 'folder:assistant', repo: 'Bots', displayName: 'Assistant', agents: [agent] });
  f.restart(options);
  f.workspaces.localRows = async () => [botRow(row('working', at('08:00:24')))];
  await f.scan(at('08:00:37'));
  for (const [ended, scanned] of turns) {
    const answer = '本轮已完成 ' + ended;
    f.workspaces.localRows = async () => [botRow(row('done', ended, { lastAssistantMessage: answer }))];
    await f.scan(scanned);
    const saved = f.snapshot();
    assert.equal(saved.when, scanned);
    assert.equal(saved.data.length, 1);
    assert.equal(saved.data[0].since, ended);
    assert.equal(saved.data[0].complete, true);
    assert.ok(saved.data[0].replyHash);
    assert.doesNotMatch(JSON.stringify(saved), /本轮已完成|folder:assistant/);
    await f.scan(scanned + 10_000);
    f.restart(options);
    await f.scan(scanned + 20_000);
  }
  f.restart();
  await f.scan(at('08:01:30'));
  assert.equal(f.queued.length, 0);
  assert.deepEqual(f.reads, []);
  assert.equal(f.calls.length, 0);
  f.workspaces.localRows = async () => [botRow(row('done', at('08:01:35')))];
  await f.scan(at('08:01:40'));
  assert.equal(f.queued.length, 1);
  assert.equal(f.calls.length, 1);
});

test('exclusions use only the exact worktreeId and leave same-name Bots and other workspaces alone', async t => {
  const f = fixture(t);
  f.restart({ notifyExcludedWorktreeIds: ['folder:bot'] });
  const group = (state, since) => ['folder:bot', 'folder:bot-other', 'demo-checkout'].map((worktreeId, i) => ({
    worktreeId, repo: i === 2 ? 'App' : 'Bots', displayName: 'Assistant',
    agents: [row(state, since, { orcaSessionId: 'session-' + i, prompt: '/review', lastAssistantMessage: state + i })],
  }));
  f.workspaces.localRows = async () => group('working', 80);
  await f.scan();
  f.workspaces.localRows = async () => group('done', 115);
  await f.scan();
  await f.scan();
  assert.equal(f.snapshot().data.length, 3);
  assert.equal(f.queued.length, 2);
  assert.equal(f.calls.length, 2);
  assert.deepEqual(f.reads, ['session-1', 'session-2']);
  assert.match(rendered(f.calls[0][1]), /Review 已完成\nBots · Assistant\s+done1/);
  assert.match(rendered(f.calls[1][1]), /Review 已完成\nApp · Assistant\s+done2/);
});

test('notification exclusions are optional and must be an array of non-empty IDs', () => {
  const settings = { ...config };
  assert.doesNotThrow(() => validate(settings));
  for (const ids of [[], ['folder:bot', 'demo checkout']])
    assert.deepEqual(validate({ ...settings, notifyExcludedWorktreeIds: ids }).notifyExcludedWorktreeIds, ids);
  for (const ids of [null, 'folder:bot', [false], [''], ['  '], ['x\ny']])
    assert.throws(() => validate({ ...settings, notifyExcludedWorktreeIds: ids }), /notifyExcludedWorktreeIds/);
});

test('a queued alert keeps its recipient and key across retries, exclusions and restarts', async t => {
  const f = fixture(t);
  await f.scan();
  const completed = rows(row('done', 115, { lastAssistantMessage: '已修复登录超时。' }));
  completed[0].worktreeId = 'folder:bot';
  f.workspaces.localRows = async () => completed;
  const orig = f.lark.notify;
  f.lark.notify = async (...args) => { f.calls.push(args); throw new Error('timeout'); };
  await f.scan();
  f.restart({ notifyExcludedWorktreeIds: ['folder:bot'] });
  f.lark.notify = orig;
  await f.scan();
  f.restart();
  await f.scan();
  assert.equal(f.calls.length, 2);
  assert.deepEqual(f.calls[0], f.calls[1]);
  assert.deepEqual(f.reads, ['private-session']);
  assert.equal(f.calls[0][0], 'ou_owner');
  assert.match(f.calls[0][1], /已修复登录超时。/);
  assert.match(f.calls[0][2], /^[0-9a-f]{40}$/);
});

test('an identity change stops delivery and a second process cannot race the first', async t => {
  const f = fixture(t);
  assert.throws(() => openNotifications(f.file, config), /locked/);
  await f.scan();
  f.complete();
  f.lark.identity = async as => as === 'user' ? { ...user, onBehalfOf: { openId: 'ou_guest' } } : bot;
  await assert.rejects(f.scan(), /身份/);
  assert.equal(f.calls.length, 0);
});

test('a transient Orca outage preserves the active task, no false positive on an empty snapshot', async t => {
  const f = fixture(t);
  await f.scan();
  f.workspaces.localRows = async () => { throw new Error('runtime_unavailable'); };
  await assert.rejects(f.scan(), /runtime_unavailable/);
  assert.equal(f.calls.length, 0);
  f.complete();
  await f.scan();
  assert.equal(f.calls.length, 1);
});

test('native workers, item preambles and long continuations never duplicate a Bot reply', () => {
  const make = (state, time, done = false) => rows(
    row(state, time, { orcaSessionId: 'worker', supervisedWorker: !done }),
    row(state, time, { orcaSessionId: 'item', prompt: 'You are working inside Orca, a multi-agent IDE. Your task ID is: task_demo' }),
    row(state, time, { orcaSessionId: 'chat', prompt: done ? null : '[feishu_orca_assistant ' + 'a'.repeat(24) + '] demo' }),
    row(state, time, { orcaSessionId: 'local', prompt: 'review' }),
  );
  const { snapshot } = collect(make('working', 50), undefined, 100);
  const done = collect(make('done', 800000, true), snapshot, 800100);
  assert.equal(done.notices.length, 1);
  assert.equal(done.notices[0].meta.review, true);
  assert.equal(done.snapshot.data.length, 4);
  const next = collect(rows(row('done', 800200, { orcaSessionId: 'chat', prompt: 'local' })), done.snapshot, 800300);
  assert.equal(next.notices.length, 1);
});

test('compatible five-column queue preserves old pending items, tokens, scopes, and history', t => {
  const dir = mkdtempSync(join(tmpdir(), 'legacy-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'queue.sqlite');
  const old = new DatabaseSync(file);
  old.exec('CREATE TABLE snapshot(scope TEXT PRIMARY KEY,data TEXT NOT NULL);' +
    'CREATE TABLE deliveries(token TEXT PRIMARY KEY,scope TEXT,body TEXT,ts INTEGER,attempts INTEGER DEFAULT 0)');
  const scope = key(config.appId, config.ownerId, config.profile);
  const previous = { data: [], when: 100 };
  old.prepare('INSERT INTO snapshot VALUES(?,?)').run(scope, JSON.stringify(previous));
  const queue = old.prepare('INSERT INTO deliveries VALUES(?,?,?,?,?)');
  queue.run('pending', scope, 'demo', 10, 1);
  queue.run(key(scope, 'seen'), scope, null, 100, 1);
  queue.run('another', 'other', 'foreign', 100, 0);
  old.close();
  const store = openNotifications(file, config);
  assert.deepEqual(store.read(), previous);
  store.commit(previous, [{ digest: 'seen', text: 'duplicate' }]);
  assert.deepEqual(store.pending().map(r => [r.token, r.attempts]), [['pending', 1]]);
  store.commit({ data: [], when: 900000000 }, []);
  assert.equal(store.pending().length, 1);
  store.record('pending', false);
  store.record('pending', false);
  assert.equal(store.pending().length, 0);
  store.close();
  const check = new DatabaseSync(file, { readOnly: true });
  assert.equal(check.prepare('PRAGMA table_info(deliveries)').all().length, 5);
  assert.equal(check.prepare('SELECT count(*) AS n FROM deliveries WHERE body IS NOT NULL').get().n, 2);
  check.close();
});

test('boot skips unseen downtime completions, previously observed live jobs still finish', () => {
  const { snapshot } = collect(rows(row('working', 30)), undefined, 40);
  const { notices } = collect(rows(row('done', 45), row('done', 45, { orcaSessionId: 'offline' })), snapshot, 60, new Set(), 50);
  assert.equal(notices.length, 1);
});

test('only a successful eligible turn reads history, retries and queues its entire final message once', async t => {
  const f = fixture(t);
  const final = '答'.repeat(199) + '🍊\n\n- 第一项\n- 第二项\n**已验证。**';
  await f.scan();
  assert.equal(f.reads.length, 0);
  const done = row('done', 120, { lastAssistantMessage: '答'.repeat(199) });
  f.workspaces.localRows = async () => rows(done,
    row('done', 120, { orcaSessionId: 'worker', supervisedWorker: true }),
    row('done', 120, { orcaSessionId: 'failed', interrupted: true }),
    row('done', 120, { orcaSessionId: 'native', prompt: '[feishu_orca_assistant ' + 'a'.repeat(24) + '] x' }),
    row('done', 120, { orcaSessionId: 'child', parentPaneKey: 'parent' }));
  let reads = 0;
  f.workspaces.read = async id => {
    assert.equal(id, done.orcaSessionId);
    if (++reads === 1) throw new Error('not ready');
    if (reads === 2) return { ...history(id, final), state: 'working' };
    return history(id, final);
  };
  await f.scan(130);
  await f.scan(140);
  f.restart();
  await f.scan(160);
  assert.equal(reads, 3);
  assert.equal(f.calls.length, 1);
  assert.match(rendered(f.calls[0][1]), /答{199}🍊\s+• 第一项\n• 第二项\n已验证。/u);
  assert.doesNotMatch(JSON.stringify(f.queued), /private|earlier|摘要|orca_session/);
  assert.doesNotMatch(JSON.stringify(f.snapshot()), /答|private|earlier/);
});

test('an unverified turn falls back once, never forwards old, shortened, non-final or empty output', async t => {
  const f = fixture(t);
  const answer = 'candidate secret';
  const target = row('done', 120, { lastAssistantMessage: answer });
  await f.scan();
  let reads = 0;
  f.workspaces.localRows = async () => rows(target);
  f.workspaces.read = async id => { reads++; return history(id, 'stale'); };
  await f.scan(130);
  await f.scan(140);
  assert.equal(reads, 3);
  assert.equal(f.calls.length, 1);
  assert.match(rendered(f.calls[0][1]), /原会话查看/);
  assert.doesNotMatch(f.calls[0][1], /candidate|stale|private|摘要/);
});

test('a final preview may appear before the turn or its success signal settles', async t => {
  for (const early of [
    row('working', 105, { lastAssistantMessage: 'new reply' }),
    row('done', 115, { lastAssistantMessage: 'new reply', mainAgent: { state: 'done', stateStartedAt: 115 } }),
  ]) {
    const f = fixture(t);
    f.workspaces.localRows = async () => rows(row('done', 90));
    await f.scan(100);
    f.workspaces.localRows = async () => rows(early);
    await f.scan(116);
    await f.scan(117);
    assert.deepEqual(f.reads, []);
    f.restart();
    f.workspaces.localRows = async () => rows(row('done', 115, { lastAssistantMessage: 'new reply' }));
    await f.scan(120);
    await f.scan(130);
    assert.equal(f.calls.length, 1);
    assert.match(rendered(f.calls[0][1]), /new reply/);
    assert.doesNotMatch(JSON.stringify(f.snapshot()), /new reply|private-/);
  }
});

test('a working preview cannot make the prior completed answer look fresh', async t => {
  const f = fixture(t);
  f.workspaces.localRows = async () => rows(row('done', 90));
  await f.scan(100);
  f.workspaces.localRows = async () => rows(row('working', 105, { lastAssistantMessage: 'progress' }));
  await f.scan(110);
  f.complete();
  await f.scan(120);
  assert.equal(f.calls.length, 1);
  assert.match(rendered(f.calls[0][1]), /原会话/);
  assert.doesNotMatch(f.calls[0][1], /private-answer|progress/);
});

test('a preview already present on first observation has no trusted earlier baseline', async t => {
  const f = fixture(t);
  await f.scan();
  f.complete();
  await f.scan();
  assert.equal(f.calls.length, 1);
  assert.match(rendered(f.calls[0][1]), /原会话/);
  assert.doesNotMatch(f.calls[0][1], /private-answer/);
});

test('an older prefixed delivery key suppresses a repeat even without a snapshot for that chat', async t => {
  const store = openNotifications(':memory:', config);
  t.after(() => store.close());
  const digest = key(key('orca_session_id:private-session'), 115);
  store.commit({ when: 110, data: [] }, [{ digest, text: 'old' }]);
  const [sent] = store.pending();
  store.record(sent.token, true);
  let reads = 0;
  const notifier = createNotifier({
    store, config, now: () => 115, pause: async () => {},
    workspaces: {
      localRows: async () => rows(row('done', 115)),
      read: async () => { reads++; },
    },
  });
  await notifier.scan();
  assert.equal(reads, 0);
  assert.deepEqual(store.pending(), []);
  assert.ok(store.seen(digest));
});

test('resuming during a read cannot attach the next reply, even with an identical preview', async t => {
  const f = fixture(t);
  await f.scan();
  const preview = '文'.repeat(200);
  const done = since => row('done', since, { lastAssistantMessage: preview });
  f.workspaces.localRows = async () => rows(done(120));
  f.workspaces.read = async id => {
    f.workspaces.localRows = async () => rows(done(140));
    return history(id, preview + 'new reply');
  };
  await f.scan(130);
  assert.equal(f.calls.length, 1);
  assert.match(rendered(f.calls[0][1]), /原会话/);
  assert.doesNotMatch(f.calls[0][1], /new reply|文文/);
});

test('a second pane or a changed success/worker signal suppresses the delivery', async t => {
  for (const change of [{ interrupted: true }, { supervisedWorker: true }, { parentPaneKey: 'parent' }]) {
    const f = fixture(t);
    await f.scan();
    const done = row('done', 120, { lastAssistantMessage: 'done' });
    f.workspaces.localRows = async () => rows(done, done);
    await f.scan(130);
    assert.deepEqual(f.reads, []);
    f.workspaces.localRows = async () => rows({ ...done, stateStartedAt: 140 });
    f.workspaces.read = async id => {
      f.workspaces.localRows = async () => rows({ ...done, stateStartedAt: 140, ...change });
      return history(id, 'done');
    };
    await f.scan(150);
    assert.equal(f.calls.length, 0);
  }
});

test('the raw request has one bound recipient and uuid, never puts text or the owner in argv', async () => {
  const calls = [];
  const lark = createLark({ profile: 'test', run: async (_, args, { input }) => {
    const body = JSON.parse(input);
    calls.push({ args, body });
    return args.includes('--dry-run')
      ? { dry_run: true, identity: 'bot', data: { api: [{ method: 'POST', url: '/open-apis/im/v1/messages',
        params: { receive_id_type: 'open_id' }, body }] } }
      : { data: { message_id: 'om_demo' } };
  } });
  assert.equal(await lark.checkNotify(config.ownerId), true);
  assert.equal(calls[0].body.msg_type, 'post');
  await lark.notify(config.ownerId, 'demo', 'stable');
  await assert.rejects(lark.notify('group', 'demo', 'stable'));
  await assert.rejects(lark.notify(config.ownerId, '<at id="all">x</at>', 'stable'));
  await assert.rejects(lark.notify(config.ownerId, 'demo', ''));
  await assert.rejects(lark.notify(config.ownerId,
    'post:v1:{"zh_cn":{"title":"x","content":[[{"tag":"img","image_key":"img_bad"}]]}}', 'stable'));
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1].args, ['api', 'POST', '/open-apis/im/v1/messages', '--as', 'bot',
    '--params', '{"receive_id_type":"open_id"}', '--data', '-', '--profile', 'test']);
  assert.deepEqual(calls[1].body, { msg_type: 'text', content: '{"text":"demo"}', receive_id: config.ownerId, uuid: 'stable' });
});

test('completed delivery leaves only hashes, never a recoverable queued reply in SQLite or its journal', t => {
  const dir = mkdtempSync(join(tmpdir(), 'retention-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'notify.sqlite');
  const store = openNotifications(file, config);
  t.after(() => store.close());
  const text = 'unique-private-test-body'.repeat(1000);
  store.commit({ when: 100, data: [] }, [{ digest: 'test', text }]);
  const [item] = store.pending();
  assert.equal(item.body, text);
  store.record(item.token, true);
  assert.ok(store.seen('test'));
  assert.deepEqual(store.pending(), []);
  for (const path of [file, file + '-journal']) {
    if (existsSync(path)) assert.equal(readFileSync(path).includes('unique-private-test-body'), false);
  }
});
