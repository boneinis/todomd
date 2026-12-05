import fs from 'node:fs';
import { loadBoard } from './board.js';
import { deliveryStoreDirectory } from './delivery-paths.js';
import { cardVendor, normalizeVendor } from './agent-routing.js';

// Budget is an interactive Claude dispatcher, never a fallback to a billed
// launcher. Resolve the same effective providers as launcher admission.
export function budgetRoutingBlocker(config, card) {
  if (config.mode !== 'budget') return null;
  const routes = ['Plan', 'Build', 'Verify'].map(stage => [stage, cardVendor(config, card, stage)]);
  if (config.triage?.enabled !== false) routes.push(['Triage', normalizeVendor(config.triage?.agent || cardVendor(config, card))]);
  for (const link of config.stages?.Verify?.chain || []) routes.push(['Verify chain', normalizeVendor(link?.agent)]);
  const bad = routes.find(([, agent]) => agent !== 'claude');
  return bad ? { ok: false, code: 'budget_agent_unsupported', card: card?.data?.id,
    error: `${card?.data?.id || 'Card'}: budget mode requires Claude for ${bad[0]} (configured: ${bad[1] || 'missing'}). Choose Claude routing or explicitly switch to launcher mode; no work was started.` } : null;
}

// Match budget-write's whole-project boundary: legacy shell dispatch must not
// operate on a mixed delivery board, even when this particular card is legacy.
export function budgetProjectBlocker(repoPath, config) {
  if (config.mode !== 'budget') return null;
  try {
    const directory = deliveryStoreDirectory(repoPath);
    let entries = [];
    try { entries = fs.readdirSync(directory); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    if (entries.some(n => n.endsWith('.json') || n.endsWith('.lock')) ||
        loadBoard(repoPath, { includeArchived: true }).cards.some(c => c.unparseable || c.schema_version !== undefined && c.schema_version !== 1)) {
      return { ok: false, code: 'delivery_managed', error: 'Budget dispatch is held on a managed or mixed delivery board. Reconcile with its delivery owner; preserve candidates and attempts.' };
    }
  } catch {
    return { ok: false, code: 'delivery_state_unavailable', error: 'Budget dispatch cannot verify project ownership. Preserve existing work and reconcile ownership.' };
  }
  return null;
}
