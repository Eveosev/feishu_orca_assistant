import assert from 'node:assert/strict';
import test from 'node:test';
import { noticeBody, requestSize } from '../src/post.js';
import { createLark } from '../src/lark.js';
import { completionTime } from '../src/state.js';

const meta = { repo: 'Sample', displayName: 'Guide', branch: 'refs/heads/docs', agent: 'codex',
  review: false, endedAt: Date.UTC(2001, 0, 1) };
const owner = 'ou_example';
const url = 'https://docs.example.org/docx/abc123?view=full&lang=zh#section-1';

async function payload(answer, options = meta) {
  let actual;
  const lark = createLark({ run: async (bin, args, { input }) => {
    actual = JSON.parse(input);
    return { data: { message_id: 'om_demo' } };
  } });
  await lark.notify(owner, noticeBody(options, answer, owner), 'a'.repeat(40));
  assert.equal(actual.receive_id, owner);
  assert.ok(requestSize(actual) <= (actual.msg_type === 'post' ? 30_000 : 150_000));
  if (actual.msg_type === 'text') return { ...actual, ...JSON.parse(actual.content) };
  const { title, content } = JSON.parse(actual.content).zh_cn;
  const text = [title, ...content.map(row => row.map(n => n.text).join(''))].join('\n');
  return { ...actual, text, nodes: content.flat() };
}

test('posts retain the original order, four items, anchor, emphasis and trailing verification', async () => {
  const answer = '已更新 [说明书](' + url + ')。\n\n新增内容包括：\n\n'
    + '- **第一章**\n- **第二章**，含演示\n- 第三章\n- 第四章\n\n'
    + '已验证示例运行正常。未测试其他版本。';
  const { nodes, text } = await payload(answer);
  assert.equal(nodes.filter(n => n.tag === 'a').length, 1);
  assert.deepEqual(nodes.find(n => n.tag === 'a'), { tag: 'a', text: '说明书', href: url });
  assert.deepEqual(nodes.filter(n => n.style?.includes('bold')).map(n => n.text), ['第一章', '第二章']);
  assert.match(text, /Orca · 任务已完成\nSample · Guide · docs\s+已更新 说明书。\s+新增内容包括：\s+• 第一章\n• 第二章，含演示\n• 第三章\n• 第四章\s+已验证示例运行正常。未测试其他版本。/);
  assert.ok(text.endsWith('codex · ' + completionTime(meta.endedAt)));
  assert.doesNotMatch(text, /摘要|\*\*|\]\(/);
});

test('review order, plain text, punctuation and fenced code remain literal', async () => {
  const { text, nodes } = await payload('## Findings\r\n1. [P2] 继续检查。\r\n2. [P1] 修复后重试。\n\n'
    + '```js\nif (a < b && c > d) {\n  return "**yes**";\n}\n```\n验证 🍊 "a" & b < c。', { ...meta, review: true });
  assert.match(text, /Review 已完成/);
  assert.match(text, /Findings\n1\. \[P2\] 继续检查。\n2\. \[P1\] 修复后重试。/);
  assert.match(text, /验证 🍊 "a" & b < c。/u);
  assert.deepEqual(nodes.filter(n => n.tag === 'code_block'),
    [{ tag: 'code_block', text: 'if (a < b && c > d) {\n  return "**yes**";\n}' }]);
});

test('secrets, unsafe URLs, mention markup, raw HTML images and media never enter delivery', async () => {
  const secret = [
    '<at user_id="ou_private">private-name</at> @all <img src="https://example.org/private.png">',
    '![secret](https://example.org/private.jpg) [坏](javascript:alert("private"))',
    '[本机](file:///Users/private/file) ~/private/path C:\\Users\\private\\dir',
    '[密文](https://private:pass@example.org/) [假](https://example.org/?%74oken=private)',
    'token=private', 'APP_API_KEY=private', 'Authorization: Bearer private', '--password private',
    '[签名](https://example.org/?sign=private) [授权](https://example.org/?access_token=private) 另有说明。',
    'CLIENT_SECRET=private', '访问令牌为 private', '密码是 private', 'cookie: private',
    '```', 'secret="private"', 'private@example.org', 'sk-privateToken',
    '-----BEGIN PRIVATE KEY-----', 'private-material', '-----END PRIVATE KEY-----', '```',
    'ou_privateUser om_privateMessage oc_privateChat \u202e检查成功。',
    '[可访问](' + url + ')',
  ].join('\n');
  const { nodes, text, content } = await payload(secret, { ...meta, branch: 'secret=private' });
  assert.doesNotMatch(content, /private|<at\b|javascript|<img|\u202e/iu);
  assert.ok(nodes.every(n => ['text', 'code_block', 'a'].includes(n.tag)));
  assert.deepEqual(nodes.filter(n => n.tag === 'a').map(n => n.href), [url]);
  assert.match(text, /检查成功。/);
  assert.match(text, /另有说明。/);
});

test('credential values are hidden across lines, inline formatting, code fences and plain-text fallback', async () => {
  const answer = [
    '**密码**：', '', 'privateOne',
    '## 新增内容包括：', '保留普通段落。',
    'pass**word**: PRIVATEtwo', 'AWS_SECRET_ACCESS_KEY=privateThree',
    'DATABASE_URL=postgresql://demo:privateFour@localhost:5432/db',
    '```env', 'CLIENT_SECRET=', 'privateFive', 'REDIS_URL=redis://:privateSix@cache/0', '```',
    'API_KEY:', '```text', 'privateSeven', '```',
    'Bearer', 'privateEight', 'Authorization: Basic', 'privateNine',
    '## Basic', '普通标题后的正文。',
    '验证结果：', '保留验证结论。', '[正常文档](' + url + ')',
  ].join('\n');
  for (const [type, suffix] of [['post', ''], ['text', '\n项目进展'.repeat(1100)]]) {
    const result = await payload(answer + suffix);
    assert.equal(result.msg_type, type);
    assert.doesNotMatch(result.content, /private/iu);
    assert.match(result.text, /保留普通段落。/);
    assert.match(result.text, /普通标题后的正文。/);
    assert.match(result.text, /保留验证结论。/);
    assert.ok(result.content.includes(url));
  }
});

test('encoded credentials stay hidden while balanced parentheses and punctuation survive in links', async () => {
  const doc = 'https://example.org/guides/Plan(v2)';
  const { content, nodes, text } = await payload([
    '[签名](https://example.org/?X-Goog-Signature=private)',
    '[编码](https://example.org/?%2574oken=private)',
    '[用户](https://demo%3Aprivate%40example.org/doc)',
    '参见 ' + doc + '。后文保留。', '（' + url + '）',
    '[说明](https://example.org/%E6%8C%87%E5%8D%97#install)',
  ].join('\n'));
  assert.doesNotMatch(content, /private/iu);
  assert.deepEqual(nodes.filter(n => n.tag === 'a').map(n => n.href),
    [doc, url, 'https://example.org/%E6%8C%87%E5%8D%97#install']);
  assert.match(text, /Plan\(v2\)。后文保留。/);
  assert.match(text, /#section-1）/);
});

test('UTF-8 and JSON overhead determine limits, falling back to one full plain text or an explicit notice', async () => {
  const paragraph = '一段 "中文" & 🍊\n'.repeat(1200);
  const long = await payload('**原文** [手册](' + url + ')\n' + paragraph + '验证通过。');
  assert.equal(long.msg_type, 'text');
  assert.ok(long.text.includes(paragraph + '验证通过。'));
  assert.ok(long.text.includes(url));
  assert.ok(long.text.isWellFormed());
  assert.ok(long.text.endsWith('codex · ' + completionTime(meta.endedAt)));
  for (const over of ['🍊'.repeat(40000), '"'.repeat(40000), '&&'.repeat(18000)]) {
    const excess = await payload('前文' + over + '结束');
    assert.match(excess.text, /超过飞书单条消息容量.*原会话/);
    assert.doesNotMatch(excess.text, /前文|结束/);
    assert.ok(excess.text.endsWith('codex · ' + completionTime(meta.endedAt)));
  }
});
