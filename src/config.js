import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

import { createLark } from './lark.js';

export const local = process.env.FEISHU_NOTIFY_DIR || fileURLToPath(new URL('../.local/', import.meta.url));
const configFile = join(local, 'config.json');
const openId = /^ou_[a-zA-Z0-9_-]+$/;

export function validate(config) {
  const { appId, ownerId, profile } = config;
  const excluded = config.notifyExcludedWorktreeIds;
  if (excluded !== undefined && (!Array.isArray(excluded)
      || !excluded.every(id => typeof id === 'string' && id.trim() && !/[\r\n\0]/.test(id))))
    throw new Error('notifyExcludedWorktreeIds 应为非空工作区 ID 组成的数组。');
  if (typeof profile !== 'string' || !profile.trim() || /[\r\n\0]/.test(profile))
    throw new Error('请检查 .local/config.json 中的飞书 profile。');
  if (!appId || typeof appId !== 'string' || typeof ownerId !== 'string' || !openId.test(ownerId))
    throw new Error('请检查 .local/config.json 中的应用和主人标识。');
  return { appId, ownerId, profile, notifyExcludedWorktreeIds: excluded };
}

export function loadConfig() {
  if (!existsSync(configFile)) throw new Error('请先运行 npm run setup:notify 绑定本机飞书用户。');
  return validate(JSON.parse(readFileSync(configFile, 'utf8')));
}

export function checkIdentity(config, result, as) {
  if (!result.available || result.identity !== as || result.appId !== config.appId || result.profile !== config.profile ||
      (as === 'user' && result.onBehalfOf?.openId !== config.ownerId)) {
    throw new Error('当前飞书身份与绑定配置不一致或未登录。请检查 lark-cli whoami，恢复原账号后再启动。');
  }
}

export async function setup(lark) {
  if (existsSync(configFile)) throw new Error('已有 .local/config.json，保留原配置。要更换账号请先手动备份并移走此文件。');
  const user = await lark.identity('user');
  const bot = await lark.identity('bot');
  const config = validate({
    profile: user.profile, appId: user.appId, ownerId: user.onBehalfOf?.openId,
    notifyExcludedWorktreeIds: [],
  });
  checkIdentity(config, user, 'user');
  checkIdentity(config, bot, 'bot');
  mkdirSync(local, { recursive: true, mode: 0o700 });
  writeFileSync(configFile, JSON.stringify(config, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
}

if (import.meta.main) {
  setup(createLark({ bin: process.env.LARK_CLI || 'lark-cli' }))
    .then(() => console.log('已绑定，请配置原生 Bot 的工作区排除列表。'))
    .catch(() => { console.error('已有绑定或身份不可用，请核对本机配置。'); process.exitCode = 1; });
}
