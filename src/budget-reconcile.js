import { loadBoard, loadConfig, withRepoLock } from './board.js';
import { advanceEpicChildren } from './chunks.js';
import { budgetProjectBlocker, budgetRoutingBlocker } from './budget-policy.js';

// Metadata only: no agent launch, orphan sweep, attempt reset or new approval.
// Both server boot and every dispatcher tick use this same idempotent operation.
export function reconcileBudget(repoPath) {
  return withRepoLock(repoPath, async () => {
    const config = loadConfig(repoPath);
    if (config.mode !== 'budget') return { ok: false, code: 'not_budget', error: 'This project is not in budget mode.' };
    const held = budgetProjectBlocker(repoPath, config);
    if (held) return held;
    const cards = loadBoard(repoPath).cards;
    const blocked = cards.filter(c => ['Review', 'Plan', 'Planned', 'Queue', 'Build', 'Verify'].includes(c.status))
      .map(c => budgetRoutingBlocker(config, { data: c })).filter(Boolean);
    const moved = [];
    for (const epic of cards.filter(c => c.epic && ['Queue', 'Build'].includes(c.status))) {
      if (blocked.some(b => b.card === epic.id || cards.some(c => c.id === b.card && c.parent === epic.id))) continue;
      moved.push(...await advanceEpicChildren(repoPath, epic.id));
    }
    return { ok: true, moved, blocked };
  });
}
