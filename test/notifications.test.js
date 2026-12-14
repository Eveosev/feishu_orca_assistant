import { DatabaseSync } from 'node:sqlite';
import { createLark } from '../src/lark.js';
import { key } from '../src/state.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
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

function finish(lastAssistantMessage, prompt = 'private-prompt') {
  const first = collect(rows(row('working', 20, { prompt })), undefined, 100);
  return collect(rows(row('done', 110, { prompt, lastAssistantMessage })), first.snapshot, 120);
}

test('a task notification summarizes the fix and verification without saving the answer in the snapshot', () => {
  const done = finish('已完成。\n**已修复[会话列表](~/private-demo/app.js)的分页问题。**\n'
    + '修改了三个文件。\n全部 56 项测试通过。\n还有详细操作说明。');
  const { text } = done.notices[0];
  assert.match(text, /已修复会话列表的分页问题。全部 56 项测试通过。/);
  assert.doesNotMatch(text, /修改了三个文件|详细操作|private|\*\*|\[会话列表\]/);
  assert.doesNotMatch(JSON.stringify(done.snapshot), /修复|分页|测试|private/);
});

test('Review highlights the highest-priority finding or the actual clean verdict', () => {
  const report = '## Findings\n- [P2] 列表显示不完整。\n- **[P1] 重试会重复扣款。**\n- [P2] 提示不明确。';
  const review = finish(report, '/review').notices[0].text;
  assert.match(review, /Review 已完成/);
  assert.match(review, /\[P1\] 重试会重复扣款。/);
  assert.ok(review.indexOf('重复扣款') < review.indexOf('列表显示') || !review.includes('列表显示'));
  assert.doesNotMatch(review, /通过|提示不明确/);
  assert.match(finish('未发现阻塞问题。未运行集成测试。', '代码评审').notices[0].text,
    /未发现阻塞问题。未运行集成测试。/);
});

test('a caveat wins over extra details and a flattened preview still reads as plain text', () => {
  const answer = '**总结** 已更新导出功能。新版支持 CSV。单元测试通过。尚未验证生产环境。';
  assert.match(finish(answer).notices[0].text, /已更新导出功能。尚未验证生产环境。/);
});

test('headings, boilerplate and test setup steps do not displace the result', () => {
  const task = '已按要求完成。 **改动** 1. 支持换行选项目。2. 增加测试。 **验证** 8 个测试通过。';
  assert.match(finish(task).notices[0].text, /支持换行选项目。8 个测试通过。/);
  const review = 'Review 完成。未发现阻塞问题。未运行集成测试。';
  assert.match(finish(review, '/review').notices[0].text, /未发现阻塞问题。未运行集成测试。/);
  const english = '**Review summary** No major issues found. All tests passed.';
  assert.match(finish(english, '/review').notices[0].text, /No major issues found. All tests passed./);
});

test('a cut-off preview does not append an unfinished second sentence or expose partial link destinations', () => {
  const cropped = '已更新登录页。' + '详情'.repeat(87) + '。登录流程测试已完成，正在重新检查配置项。';
  const text = finish(cropped.slice(0, 200)).notices[0].text;
  assert.match(text, /已更新登录页。/);
  assert.doesNotMatch(text, /正在|详情/);
  const answer = '已发布新版本。\n在 [更新日志](~/private-demo/local/Credentials 里面';
  assert.doesNotMatch(finish(answer).notices[0].text, /private|Credentials/);
});

test('the queued summary drops code, credentials, paths, links, control characters and mentions', () => {
  const answer = '## 总结\n\u202e已更新**通知**。\n```js\nprivate-code\n```\n'
    + 'token=private-token。\n<at user_id="ou_person">private-name</at>\n'
    + '验证通过，见 [报告](https://example.org/private)。';
  const done = finish(answer);
  assert.match(done.notices[0].text, /已更新通知。验证通过，见 报告。/);
  assert.doesNotMatch(JSON.stringify(done), /private|https|<at|ou_person|\u202e|```/);
});

test('the summary stays short, on one line and never cuts through a surrogate pair', () => {
  const long = finish('优化了界面' + '🍊'.repeat(120)).notices[0].text;
  const line = long.split('\n').find(x => x.includes('优化了界面'));
  assert.ok(line?.endsWith('…') && Array.from(line).length <= 105);
  assert.ok(line.isWellFormed() && !line.includes('�'));
});

test('empty, unsafe, echoed or stale replies never turn into a made-up summary or expose a prompt', () => {
  for (const reply of [null, 42, '', 'private-answer', 'private-prompt', '```bash\nprivate-code', 'Bearer private-token',
    'APP_API_KEY=private-key', 'CLIENT_SECRET=private-value', '访问令牌为 private-key', '密码是 private-key']) {
    const { text } = finish(reply).notices[0];
    assert.match(text, /在 Orca 查看/);
    assert.doesNotMatch(text, /private|测试通过/);
  }
});

test('when the preview starts with a list heading the first change still appears', () => {
  const answer = '已实现以下功能：\n- 工作区列表支持分页\n- 机器人只回复你本人\n- 自动化测试全部通过。';
  const text = finish(answer).notices[0].text;
  assert.match(text, /工作区列表支持分页/);
  assert.match(text, /自动化测试全部通过/);
  assert.doesNotMatch(text, /以下功能/);
});

test('first scan never replays history, idle metadata updates do not notify, new short turns do', () => {
  const first = collect(rows(row('done', 10)), undefined, 100);
  assert.equal(first.notices.length, 0);
  const next = collect(rows(row('done', 10, { updatedAt: 110 })), first.snapshot, 120);
  assert.equal(next.notices.length, 0);
  const done = collect(rows(row('done', 130)), next.snapshot, 140);
  assert.equal(done.notices.length, 1);
  assert.match(done.notices[0].text, /任务已完成\nApp · main\n未能提取本轮摘要，请在 Orca 查看。\ncodex/);
  assert.doesNotMatch(JSON.stringify(done), /private-/);
  const again = collect(rows(row('done', 130)), done.snapshot, 150);
  assert.equal(again.notices.length, 0);
  const reopen = collect(rows(row('done', 100, { orcaSessionId: 'old' })), again.snapshot, 160);
  assert.equal(reopen.notices.length, 0);
});

test('review intent survives completion with a missing prompt, but is not inherited by the next task', () => {
  for (const prompt of ['/review', '请帮我审查这段代码', '代码评审', '请帮我做一下 code review', 'Review these changes', 'code review: test']) {
    const first = collect(rows(row('working', 10, { prompt })), undefined, 100);
    const next = collect(rows(row('done', 120, { prompt: null })), first.snapshot, 130);
    assert.equal(next.notices.length, 1);
    assert.match(next.notices[0].text, /Review 已完成/);
    assert.doesNotMatch(next.notices[0].text, /通过/);
    const third = collect(rows(row('done', 140, { prompt: '请调整 preview 界面' })), next.snapshot, 150);
    assert.match(third.notices[0].text, /任务已完成/);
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
  assert.match(results(time + 20_000).notices[0].text, /Review 已完成/);
  assert.equal(results(completed - 30_000).notices.length, 0);
  assert.equal(results(null).notices.length, 1);
});

function fixture(t, time = 100) {
  const dir = mkdtempSync(join(tmpdir(), 'notify-'));
  const file = join(dir, 'notify.sqlite');
  let store, notifier;
  const workspaces = { async localRows() { return rows(row('working', 80)); } };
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
    notifier = createNotifier({ store, config: settings, lark, workspaces, now: () => time, log() {} });
  }
  restart();
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  return {
    file, lark, workspaces, calls, queued, restart, snapshot: () => store.read(),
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
  assert.match(f.calls[0][1], /Review 已完成\nBots · Assistant\n摘要　done1/);
  assert.match(f.calls[1][1], /Review 已完成\nApp · Assistant\n摘要　done2/);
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
  assert.match(done.notices[0].text, /Review/);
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

test('notification CLI uses only bot identity, fixed recipient, explicit dry run and stable key', async () => {
  const calls = [];
  const lark = createLark({ profile: 'test', run: async (_, args) => {
    calls.push(args);
    return args.includes('--dry-run') ? { dry_run: true } : { message_id: 'om_demo' };
  } });
  assert.equal(await lark.checkNotify(config.ownerId), true);
  await lark.notify(config.ownerId, 'demo', 'stable');
  await assert.rejects(lark.notify('group', 'demo', 'stable'));
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1].slice(0, 6), ['im', '+messages-send', '--as', 'bot', '--user-id', config.ownerId]);
  assert.deepEqual(calls[1].slice(-4), ['--idempotency-key', 'stable', '--profile', 'test']);
});
