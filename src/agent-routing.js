export function normalizeVendor(value) {
  const vendor = String(value || '').trim().toLowerCase();
  const aliases = { anthropic: 'claude', openai: 'codex', google: 'gemini', agy: 'gemini', moonshot: 'kimi' };
  return aliases[vendor] || vendor;
}

export const BUILD_PROFILES = new Set(['standard', 'long', 'split_required']);

export function normalizeBuildProfile(value) {
  const profile = String(value || '').trim().toLowerCase();
  return BUILD_PROFILES.has(profile) ? profile : 'standard';
}

export const COMPLEXITY_LEVELS = ['trivial', 'low', 'medium', 'high', 'very-high'];

// Build-only routing by the Plan stage's difficulty rating. `stages.Build.
// route_by_complexity` maps a level to `{ agent, model? }` (or a bare agent
// name). It is consulted only when the card carries no explicit `agent:` (a
// human pin always wins), has a rating, and is a standard-profile build —
// long and split work stays on the column default. A map entry's model is
// authoritative for that provider; absent, the provider's own default applies
// rather than the column's model, which belongs to the column's provider.
// Unknown levels and malformed entries are ignored, so a typo degrades to
// today's routing instead of parking cards. `stages` is an EXEC_KEY, so the
// map is read from the committed config.
export function complexityRoute(config, card, stageName) {
  if (stageName !== 'Build' || !card?.data || card.data.agent) return null;
  const map = (config.stages || {})[stageName]?.route_by_complexity;
  if (!map || typeof map !== 'object' || Array.isArray(map)) return null;
  const level = String(card.data.complexity || '').trim().toLowerCase();
  if (!COMPLEXITY_LEVELS.includes(level)) return null;
  if (normalizeBuildProfile(card.data.build_profile) !== 'standard') return null;
  const spec = map[level];
  const entry = typeof spec === 'string' ? { agent: spec } : (spec && typeof spec === 'object' ? spec : null);
  const agent = String(entry?.agent || '').trim().toLowerCase();
  if (!agent) return null;
  const model = String(entry?.model || '').trim();
  return { level, agent, model: model || undefined };
}

// Override precedence is normally card → column → board. Plan and Verify are
// independent, explicitly-routed stages: a Build provider selected on a card
// must not replace either planning or independent quality control. Build
// alone has one more tier between card and column: the complexity map.
export function cardVendor(config, card, stageName) {
  const stageAgent = stageName && (config.stages || {})[stageName]?.agent;
  if (['Plan', 'Verify', 'Recovery'].includes(stageName) && stageAgent) return normalizeVendor(stageAgent);
  const routed = complexityRoute(config, card, stageName);
  return normalizeVendor(card?.data?.agent || routed?.agent || stageAgent || config.default_agent || 'claude');
}

