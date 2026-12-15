import { setTimeout as delay } from 'node:timers/promises';
import { completedTurn, key } from './state.js';
import { isNativeTurn } from './origin.js';
import { bareSessionId } from './workspaces.js';

export function sessionIndex(rows) {
  const index = new Map();
  for (const workspace of rows) {
    for (const agent of workspace.agents ?? []) {
      const id = bareSessionId(agent.orcaSessionId);
      if (id) index.set(id, index.has(id) ? null : { workspace, agent });
    }
  }
  return index;
}

// worktree ps flattens line breaks, clips at 200 UTF-16 units and avoids splitting
// surrogate pairs. This string is evidence only, never a source for the body.
function preview(text) {
  return text.trim().replace(/[\r\n\u2028\u2029]+/gu, ' ').slice(0, 200)
    .replace(/[\ud800-\udbff]$/u, '').trimEnd();
}

export function finalReply(history, candidate, current) {
  const { id, meta, priorHash } = candidate;
  if (!history || history.state !== 'done' || history.interrupted || history.truncated ||
      (history.kind === 'terminal' && history.source !== 'transcript') ||
      (history.outcome != null && history.outcome !== 'success') ||
      !['chat', 'terminal'].includes(history.kind) || history.agent !== meta.agent ||
      bareSessionId(history.orcaSessionId) !== id || !Array.isArray(history.entries)) return;

  // Orca only reports done when the newest visible entry belongs to the latest
  // successful turn and is its assistant reply. Never search backwards for prose.
  const last = history.entries.at(-1);
  if (last?.kind !== 'message' || last.role !== 'assistant' || last.shortened || last.truncated ||
      last.tools?.length || (last.phase != null && last.phase !== 'final_answer') ||
      typeof last.text !== 'string' || !last.text.trim()) return;
  const prompt = history.entries.findLast(e => e.kind === 'message' && e.role === 'user');
  const observed = current.prompt?.trim();
  if (candidate.promptHash && candidate.promptHash !== key(observed)) return;
  if (prompt) {
    if (prompt.shortened || typeof prompt.text !== 'string' || !prompt.text.trim() ||
        isNativeTurn({ prompt: prompt.text }) || prompt.text.trim() === last.text.trim() ||
        (observed && preview(prompt.text) !== observed)) return;
  } else if (!history.limited || !observed) {
    // limited can mean older entries fell off the page, including the user message.
    return;
  }
  const check = current.lastAssistantMessage?.trim();
  if (!check || check !== preview(last.text) || check === observed) return;
  const hash = key(check);
  if (hash === priorHash || (candidate.expectedHash && candidate.expectedHash !== hash)) return;
  // A preview seen before success needs the matching user entry as corroboration.
  if (hash === candidate.inFlightHash && (!prompt || !observed)) return;
  return last.text;
}

// agent read has no per-entry timestamps. Bracket the read with the exact ps
// boundaries, including the main agent, and never retarget a newer completion.
export async function resolveReply(candidate, workspaces, signal, pause = delay) {
  const { id, worktree, instance, mainAt, meta } = candidate;
  for (const wait of [0, 300, 1000]) {
    if (wait) await pause(wait, undefined, { signal });
    signal?.throwIfAborted();
    try {
      const history = await workspaces.read(id, { completion: true });
      const found = sessionIndex(await workspaces.localRows()).get(id);
      if (found === null) return { skip: true };
      if (!found) continue;
      const { workspace: w, agent: a } = found;
      if (w.worktreeId !== worktree || w.worktreeInstanceId !== instance ||
          a.agentType !== meta.agent || a.parentPaneKey || isNativeTurn(a)) return { skip: true };
      if (a.stateStartedAt !== meta.endedAt) return {};
      if (!completedTurn(a)) return { skip: true };
      if (a.mainAgent.stateStartedAt !== mainAt) return {};
      const user = history?.entries?.findLast(e => e.kind === 'message' && e.role === 'user');
      if (isNativeTurn({ prompt: user?.text })) return { skip: true };
      const text = finalReply(history, candidate, a);
      if (text) return { text };
    } catch {
      signal?.throwIfAborted();
    }
  }
  return {};
}
