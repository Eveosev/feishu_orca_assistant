import { runJson } from './process.js';
import { createWorkspaces } from './workspaces.js';

export const orcaBin = process.env.ORCA_CLI_COMMAND || (process.env.ORCA_DEV_REPO_ROOT
  ? 'orca-dev' : process.platform === 'linux' ? 'orca-ide' : 'orca');

export function createOrca({ bin = orcaBin, run = runJson, signal } = {}) {
  async function command(args, options = {}) {
    const result = await run(bin, [...args, '--environment', 'local', '--json'], { signal, ...options });
    if (!result.result) throw new Error('Orca 没有返回结果。');
    return result.result;
  }
  return { workspaces: createWorkspaces(command) };
}
