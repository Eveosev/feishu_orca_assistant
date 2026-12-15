import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { noticeBody, requestSize, safeHref } from './post.js';
import { runJson } from './process.js';

const literal = z.string().min(1).refine(text => !/<at\b/iu.test(text));
const style = z.array(z.enum(['bold', 'italic', 'lineThrough'])).optional();
const node = z.discriminatedUnion('tag', [
  z.strictObject({ tag: z.literal('text'), text: literal, style }),
  z.strictObject({ tag: z.literal('code_block'), text: literal }),
  z.strictObject({ tag: z.literal('a'), text: literal, href: z.string().refine(safeHref), style }),
]);
const post = z.strictObject({
  zh_cn: z.strictObject({ title: literal, content: z.array(z.array(node).min(1)).min(1) }),
});

// Old queue entries are literal text. A version prefix makes retries unambiguous,
// including when an old message happens to contain JSON.
function request(ownerId, body, uuid) {
  if (typeof ownerId !== 'string' || !/^ou_[a-zA-Z0-9_-]+$/.test(ownerId))
    throw new Error('无效的飞书通知接收人 ID');
  if (typeof uuid !== 'string' || !/^[a-zA-Z0-9_-]{1,50}$/.test(uuid))
    throw new Error('无效的飞书消息幂等键');
  if (typeof body !== 'string' || !body.trim()) throw new Error('消息不能为空');
  const rich = body.startsWith('post:v1:');
  const content = rich ? post.parse(JSON.parse(body.slice('post:v1:'.length))) : { text: literal.parse(body) };
  const payload = { receive_id: ownerId, uuid, msg_type: rich ? 'post' : 'text', content: JSON.stringify(content) };
  if (requestSize(payload) > (rich ? 30_000 : 150_000)) throw new Error('消息超过飞书容量');
  return payload;
}

const path = '/open-apis/im/v1/messages';
const args = ['api', 'POST', path, '--as', 'bot', '--params', '{"receive_id_type":"open_id"}', '--data', '-'];

export function createLark({ bin = 'lark-cli', profile, run: execute = runJson } = {}) {
  const run = (argv, body) => execute(bin, profile ? [...argv, '--profile', profile] : argv,
    body ? { input: JSON.stringify(body) } : {});

  return {
    async identity(as) {
      if (as !== 'bot' && as !== 'user') throw new Error('需要明确指定飞书身份 bot 或 user');
      return run(['whoami', '--as', as]);
    },

    async checkNotify(ownerId, body = noticeBody({ repo: 'Demo', agent: 'Agent', endedAt: 0 },
      '**文档** [检查](https://example.org/guide#check)\n\n- 条目\n```\nx < y\n```\n验证完成。', ownerId)) {
      const expected = request(ownerId, body, '0'.repeat(40));
      const result = await run([...args, '--dry-run'], expected);
      const calls = result.data?.api;
      return result.dry_run === true && result.identity === 'bot' && calls?.length === 1 &&
        calls[0].method === 'POST' && calls[0].url === path && calls[0].params?.receive_id_type === 'open_id' &&
        isDeepStrictEqual(calls[0].body, expected);
    },

    async notify(ownerId, body, key) {
      // The raw API accepts stdin. Keep the entire reply out of argv and bypass
      // automatic Markdown, mention and media handling in +messages-send.
      const result = await run(args, request(ownerId, body, key));
      const id = result.data?.message_id ?? result.message_id;
      if (result.dry_run || (result.code != null && result.code !== 0) ||
          typeof id !== 'string' || !/^om_[a-zA-Z0-9_-]+$/.test(id))
        throw new Error('未能确认飞书发送结果。');
      return result;
    },
  };
}
