import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { serverFor } from '../src/mcp.js';
import { ledger } from '../src/ledger.js';
import { service } from '../src/service.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

test('stdio initializes, lists tools and rejects unexpected input before reaching Orca', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'stdio-'));
  const client = new Client({ name: 'test-client', version: '1' });
  t.after(async () => { await client.close(); rmSync(dir, { recursive: true, force: true }); });
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: [fileURLToPath(new URL('../src/mcp.js', import.meta.url))],
    env: { FEISHU_MCP_DIR: dir, ORCA_CLI_COMMAND: 'missing-test-binary' },
  }));
  assert.equal(client.getServerVersion().name, 'feishu_orca_assistant');
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map(t => t.name), ['how_to', 'projects', 'sessions', 'prepare_task', 'claim_handoff', 'task_status']);
  for (const t of tools) assert.equal(t.inputSchema.additionalProperties, false);
  for (const tool of tools.filter(t => ['prepare_task', 'claim_handoff'].includes(t.name))) {
    assert.equal(tool.inputSchema.properties.quotedCompletedAt?.type, 'string');
    assert.ok(!tool.inputSchema.required.includes('quotedCompletedAt'));
  }
  const call = (name, args) => client.callTool({ name, arguments: args });
  assert.match((await call('how_to', {})).content[0].text, /自然语言/);
  for (const args of [{}, { scope: 'test', shell: 'ignored' }, { scope: 'test', offset: -1 }])
    assert.match((await call('projects', args)).content[0].text, /参数无效/);
  const error = await call('projects', { scope: 'test' });
  assert.equal(error.isError, true);
  assert.doesNotMatch(error.content[0].text, /missing-test-binary|ENOENT/);
});

test('MCP confirms a mock handoff once and refuses unknown, missing or modified arguments', async t => {
  const store = ledger(':memory:');
  const [left, right] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'mock-owner', version: '1' });
  const api = {
    list: async () => [{ id: 'demo', name: 'demo', selector: 'identity:demo' }],
    installed: async () => ['antigravity'], chats: async () => [],
  };
  const server = serverFor(service(api, store));
  t.after(async () => { await client.close(); await server.close(); store.close(); });
  await server.connect(right);
  await client.connect(left);
  const call = (name, args) => client.callTool({ name, arguments: args });
  const parse = r => JSON.parse(r.content[0].text);
  const scope = 'example';
  const { items: [{ project }] } = parse(await call('projects', { scope }));
  const { agents } = parse(await call('sessions', { scope, project }));
  const intent = { scope, project, agent: agents[0], event: 'request', task: '检查示例。' };
  const { ticket } = parse(await call('prepare_task', intent));
  const args = { ...intent, ticket, approved: true, confirmation: 'reply' };
  for (const changes of [{ approved: false }, { task: 'changed' }, { selector: 'active' }, { confirmation: undefined }])
    assert.equal((await call('claim_handoff', { ...args, ...changes })).isError, true);
  const native = parse(await call('claim_handoff', args));
  assert.equal(native.status, 'handoff_only');
  assert.equal(native.argv[1], 'worker-start');
  assert.equal(native.argv[5], 'antigravity');
  assert.equal((await call('claim_handoff', args)).isError, true);
});
