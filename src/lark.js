import { runJson } from './process.js';

function actingAs(as) {
  if (as !== 'bot' && as !== 'user') throw new Error('需要明确指定飞书身份 bot 或 user');
  return ['--as', as];
}

function textArgs(text) {
  if (typeof text !== 'string' || !text.trim()) throw new Error('消息不能为空');
  if (/<at\b/i.test(text)) throw new Error('请移除飞书提及标签。');
  // JSON keeps leading @, dashes and multiline text inside a literal text payload.
  return ['--msg-type', 'text', '--content', JSON.stringify({ text })];
}

function notifyArgs(ownerId, text) {
  if (typeof ownerId !== 'string' || !/^ou_[a-zA-Z0-9_-]+$/.test(ownerId)) {
    throw new Error('无效的飞书通知接收人 ID');
  }
  return ['im', '+messages-send', '--as', 'bot', '--user-id', ownerId, ...textArgs(text)];
}

export function createLark({ bin = 'lark-cli', profile, run: execute = runJson } = {}) {
  const run = (cli, args) => execute(cli, profile ? [...args, '--profile', profile] : args);

  async function send(args, key) {
    if (typeof key !== 'string' || !/^[a-zA-Z0-9_-]{1,50}$/.test(key)) {
      throw new Error('无效的飞书消息幂等键');
    }
    const result = await run(bin, [...args, '--idempotency-key', key]);
    const id = result.data?.message_id ?? result.message_id;
    if (result.dry_run || typeof id !== 'string' || !/^om_[a-zA-Z0-9_-]+$/.test(id)) {
      throw new Error('未能确认飞书发送结果。');
    }
    return result;
  }

  return {
    async identity(as) {
      return run(bin, ['whoami', ...actingAs(as)]);
    },

    async checkNotify(ownerId) {
      const result = await run(bin, [...notifyArgs(ownerId, 'ping'), '--dry-run']);
      return result.dry_run === true;
    },

    async notify(ownerId, text, key) {
      return send(notifyArgs(ownerId, text), key);
    },
  };
}
