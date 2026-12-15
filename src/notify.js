import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { loadConfig, local } from './config.js';
import { createOrca } from './orca.js';
import { createLark } from './lark.js';
import { createNotifier, openNotifications, verifyRecipient } from './notifications.js';

async function main() {
  process.umask(0o077);
  const config = loadConfig();
  if (!config.notifyExcludedWorktreeIds?.length) throw new Error("missing Bot exclusion");
  const controller = new AbortController();
  const { signal } = controller;
  for (const sig of ['SIGTERM', 'SIGINT']) process.once(sig, () => controller.abort());
  const lark = createLark({ bin: process.env.LARK_CLI || 'lark-cli', profile: config.profile });
  const { workspaces } = createOrca({ signal });
  await verifyRecipient(lark, config);
  if (!await lark.checkNotify(config.ownerId)) throw new Error('notify unavailable');
  console.log('飞书身份与机器人私聊富文本载荷预检通过。');
  if (process.argv.includes('--check')) {
    const rows = await workspaces.observedRows();
    console.log('可读取 ' + rows.length + ' 个本机工作区。本次预检不发送消息。');
    return;
  }
  const store = openNotifications(join(local, 'notifications.sqlite'), config);
  try {
    const notifier = createNotifier({ store, config, lark,
      workspaces: { localRows: workspaces.observedRows, read: workspaces.read }, signal });
    let ready = false;
    while (!signal.aborted) {
      try {
        await notifier.scan();
        if (!ready) console.log('Orca 完成提醒已就绪。每 10 秒检查本机任务和 Review，仅向本人转发核对过的终答。Ctrl+C 停止。');
        ready = true;
      } catch {
        if (signal.aborted) break;
        if (ready) console.error('暂时无法检查 Orca 或飞书身份，将自动重试。');
        else console.error('检查未通过，请核对 Orca 运行状态和飞书身份。');
        ready = false;
      }
      await delay(10_000, undefined, { signal }).catch(error => { if (!signal.aborted) throw error; });
    }
  } finally {
    store.close();
  }
}

main().catch(error => {
  console.error(error.errcode === 5 ? '已有完成提醒进程。请勿重复启动。' : '提醒启动失败，请核对配置、飞书应用与权限。');
  process.exitCode = 1;
});
