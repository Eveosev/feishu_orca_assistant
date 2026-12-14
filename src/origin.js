// Dedicated workers report via their coordinator, including Bot item workers.
// Orca condenses the preamble before displaying it in worktree ps.
export function isWorker(agent) {
  return agent.supervisedWorker === true || /^You are working inside Orca, a multi-agent IDE\.[\s\S]*?Your task ID is:\s*task_[\w-]+/u
    .test(String(agent.prompt ?? '').trim());
}

export const marker = ticket => '[feishu_orca_assistant ' + ticket + ']';

export function isNativeTurn(agent) {
  return isWorker(agent) || /^\[feishu_orca_assistant [a-f0-9]{24}\](?:\s|$)/u.test(String(agent.prompt ?? '').trim());
}
