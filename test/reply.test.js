import assert from 'node:assert/strict';
import test from 'node:test';
import { finalReply } from '../src/reply.js';
import { key } from '../src/state.js';
import { createWorkspaces } from '../src/workspaces.js';

const candidate = { id: 'sample', meta: { agent: 'codex' } };
const current = { prompt: 'Q', lastAssistantMessage: 'result' };
const prompt = { kind: 'message', role: 'user', text: 'Q' };
const answer = { kind: 'message', role: 'assistant', text: 'result' };
const read = { orcaSessionId: 'sample', kind: 'chat', agent: 'codex', state: 'done', entries: [prompt, answer] };

test('history must end with the complete assistant reply of the expected turn', () => {
  assert.equal(finalReply(read, candidate, current), 'result');
  for (const changes of [
    { orcaSessionId: 'other' }, { state: 'working' }, { state: undefined }, { agent: 'other' },
    { truncated: true }, { outcome: 'failure' }, { interrupted: true }, { kind: 'unknown' },
    { entries: [] }, { entries: [answer, prompt] }, { entries: [answer] },
    { entries: [{ ...prompt, text: 'different' }, answer] },
    { entries: [...read.entries, { kind: 'tool' }] }, { entries: [...read.entries, prompt, { ...answer, text: '' }] },
    ...[{ shortened: true }, { truncated: true }, { role: 'system' }, { role: 'reasoning' }, { text: null },
      { phase: 'commentary' }, { phase: 'analysis' }, { tools: [{}] }, { text: 'stale' }, { text: 'Q' }]
      .map(patch => ({ entries: [prompt, { ...answer, ...patch }] })),
  ]) assert.equal(finalReply({ ...read, ...changes }, candidate, current), undefined);
  for (const reply of [undefined, 'different', '']) {
    assert.equal(finalReply(read, candidate, { ...current, lastAssistantMessage: reply }), undefined);
  }
  assert.equal(finalReply(read, { ...candidate, priorHash: key('result') }, current), undefined);
  assert.equal(finalReply({ ...read, limited: true, entries: [answer] }, candidate, current), 'result');
});

test('agent read is scoped to the exact session, keeps the MCP chat-only contract, and allows completed transcripts', async () => {
  const calls = [];
  const api = createWorkspaces(async (args, options) => {
    calls.push({ args, options });
    return { ...read, kind: 'terminal', source: 'transcript', orcaSessionId: 'orca_session_id:sample' };
  });
  await assert.rejects(api.read('sample'));
  const result = await api.read('sample', { completion: true });
  assert.deepEqual(calls[1], { args: ['agent', 'read', 'orca_session_id:sample', '--limit', '100'], options: { timeout: 5000 } });
  assert.equal(finalReply(result, candidate, current), 'result');
});

test('a preview already seen in flight requires prompt evidence from this turn', () => {
  const early = { ...candidate, priorHash: key('old'), inFlightHash: key('result') };
  assert.equal(finalReply(read, early, current), 'result');
  assert.equal(finalReply({ ...read, limited: true, entries: [answer] }, early, current), undefined);
  assert.equal(finalReply(read, early, { ...current, prompt: null }), undefined);
});
