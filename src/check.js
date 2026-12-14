import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

// A real local handshake. Only print counts and installed agent types.
const client = new Client({ name: 'local-check', version: '1' });
try {
  const env = Object.fromEntries(['ORCA_CLI_COMMAND', 'FEISHU_MCP_DIR', 'ORCA_DEV_REPO_ROOT']
    .filter(k => process.env[k]).map(k => [k, process.env[k]]));
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: [fileURLToPath(new URL('./mcp.js', import.meta.url))], env,
  }));
  assert.equal(client.getServerVersion().name, 'feishu_orca_assistant');
  const { tools } = await client.listTools();
  assert.equal(tools.length, 6);
  async function call(name, args) {
    const r = await client.callTool({ name, arguments: args });
    assert.ok(!r.isError);
    return JSON.parse(r.content[0].text);
  }
  const scope = 'local-read-only-check';
  await call('how_to', {});
  const projects = await call('projects', { scope });
  assert.ok(projects.total > 0);
  const result = await call('sessions', { scope, project: projects.items[0].project });
  console.log(JSON.stringify({ tools: tools.length, workspaces: projects.total,
    sampledChats: result.total, agents: result.agents }));
} catch {
  console.error('检查失败。请检查依赖、本机 Orca、工作区权限和 settings.json。');
  process.exitCode = 1;
} finally {
  await client.close();
}
