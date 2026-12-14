import { createHash } from 'node:crypto';

export function key(...parts) {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 40);
}

// Match a completion notice by the host's turn boundary, never by a title edit (updatedAt).
export function completedTurn(agent) {
  const main = agent.mainAgent;
  return agent.state === 'done' && main?.state === 'done' && main.outcome === 'success'
    && !agent.interrupted && Number.isSafeInteger(main.stateStartedAt)
    && Number.isSafeInteger(agent.stateStartedAt);
}

export const completionTime = timestamp => new Date(timestamp).toLocaleString('sv-SE', { hour12: false });
