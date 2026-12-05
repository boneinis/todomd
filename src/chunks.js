import { readCard, loadBoard, createCard, patchFrontmatter, appendRunLog, moveCard, deleteCard, withRepoLock, loadConfig, commitCardChanges } from './board.js';
import { legacyMutationGuard } from './delivery-runtime.js';
import { budgetProjectBlocker, budgetRoutingBlocker } from './budget-policy.js';
import { git } from './git.js';
import { resolveCardModes } from './build-mode.js';

const now = () => new Date().toISOString().slice(0, 16).replace('T', ' ') + 'Z';

// Materialize a `## Chunks` breakdown into child card files.
// Sets epic:true and children:[ids] on the epic, moves it to Planned.
// Returns the array of created child card IDs.
export async function materializeChunks(repoPath, epicId, chunks) {
  return withRepoLock(repoPath, async () => {
    const config = loadConfig(repoPath);
    const held = legacyMutationGuard(repoPath, epicId) || budgetProjectBlocker(repoPath, config);
    if (held) throw Object.assign(new Error(held.error), { code: held.code });
    const epic = readCard(repoPath, epicId);
    if (!epic || epic.parseError) throw new Error(epic?.parseError || `card not found: ${epicId}`);
    const blocked = budgetRoutingBlocker(config, epic);
    if (blocked) throw Object.assign(new Error(blocked.error), { code: blocked.code });
    const existing = loadBoard(repoPath, { includeArchived: true }).cards.filter(c => c.parent === epicId);
    if (epic.data.children?.length || existing.length) {
      // A crash may have left committed children before parent metadata. Do not
      // guess their identity or recreate them; preserve the graph for inspection.
      throw new Error(`already fanned out or partial fanout: ${epicId}; preserve existing children and reconcile the parent before retrying`);
    }
    const epicType = epic?.data?.type;
    const epicAgent = epic?.data?.agent;
    const epicModel = epic?.data?.model;
    const ids = [];
    const titleToId = new Map();
    let prev = null;
    let usedDag = false;
    for (let i = 0; i < chunks.length; i++) {
      const c = chunks[i];
      const hasNeeds = Object.prototype.hasOwnProperty.call(c, 'needs');
      const dependencies = [];
      if (hasNeeds) {
        usedDag = true;
        for (const title of Array.isArray(c.needs) ? c.needs : []) {
          const depId = titleToId.get(title);
          if (depId) dependencies.push(depId);
          else await appendRunLog(repoPath, epicId, `  - ⚠ chunk ${i + 1} needs unknown earlier chunk: ${title}`);
        }
      } else if (prev) {
        dependencies.push(prev);
      }
      const res = await createCard(repoPath, {
        title: c.title,
        description: c.title,
        type: c.type || epicType,
        criteria: c.criteria,
        plan: c.plan,
        dependencies,
        parent: epicId,
        status: 'Planned',
        triaged: `n/a (chunk ${i + 1}/${chunks.length} of ${epicId})`,
        agent: epicAgent,
        model: epicModel,
        source: 'chunk',
      });
      if (!res.ok) {
        await appendRunLog(repoPath, epicId, `  - ⚠ chunk ${i + 1} create failed: ${res.error || 'unknown'}`);
        for (let j = ids.length - 1; j >= 0; j--) {
          await deleteCard(repoPath, ids[j]);
        }
        return [];
      }
      if (!res.commit?.committed) throw new Error(`Fanout child ${res.id} was saved but not committed: ${res.commit?.reason || 'commit failed'}. Preserve it and reconcile before retrying.`);
      ids.push(res.id);
      titleToId.set(c.title, res.id);
      prev = res.id;
    }
    if (!ids.length) {
      await moveCard(repoPath, epicId, 'Planned', { reason: 'split produced no chunks; kept as one card' });
      return ids;
    }
    await patchFrontmatter(repoPath, epicId, { epic: true, epic_build_mode: 'chunks', children: ids });
    await appendRunLog(repoPath, epicId,
      `- ${now()} · Plan · split into ${ids.length} ${usedDag ? 'chunks (DAG)' : 'sequential chunks'}: ${ids.join(' → ')}`);
    // Status may already be Planned. That move is deliberately a no-op and
    // cannot be relied upon to commit the graph metadata written above.
    await patchFrontmatter(repoPath, epicId, { status: 'Planned' });
    const committed = await commitCardChanges(repoPath, epicId, `chore(todomd): ${epicId} split into ${ids.length} chunks`);
    if (!committed.committed) throw new Error(`Fanout parent ${epicId} was saved but not committed: ${committed.reason || 'commit failed'}. Preserve the graph and commit the parent before retrying.`);
    return ids;
  });
}

// Move every Planned child of epicId whose dependencies are all Done to Queue.
// Returns the array of moved card IDs. Does NOT call enqueueBuild.
export async function advanceEpicChildren(repoPath, epicId) {
  return withRepoLock(repoPath, async () => {
    const config = loadConfig(repoPath);
    const held = legacyMutationGuard(repoPath, epicId) || budgetProjectBlocker(repoPath, config);
    if (held) return [];
    const epic = readCard(repoPath, epicId);
    if (!epic || epic.parseError || epic.data.archived || !epic.data.epic) return [];
    if (resolveCardModes(epic, config.stages?.Build).epicBuildMode !== 'chunks') return [];
    const board = loadBoard(repoPath, { includeArchived: true });
    const kids = board.cards.filter(c => c.parent === epicId && !c.archived && !c.epic);
    if (budgetRoutingBlocker(config, epic) || kids.some(c => budgetRoutingBlocker(config, { data: c }))) return [];
    // Include terminal children and dependencies: their Done state must also
    // be durable before recovery releases work or completes the parent.
    if (config.mode === 'budget') {
      const dependencyIds = new Set(kids.flatMap(c => c.dependencies || []));
      const graphPaths = [epic, ...kids, ...board.cards.filter(c => dependencyIds.has(c.id))]
        .map(c => `.todomd/tasks/${c.file}`);
      const clean = await git(repoPath, ['status', '--porcelain', '--', ...graphPaths]);
      if (!clean.ok || clean.stdout) throw new Error(`Uncommitted chunk graph for ${epicId}; commit or reconcile it before advancing.`);
    }
    const moved = [];
    // Read eligibility and perform every transition under one lock. The
    // nested board helpers reuse it; no stale pre-lock snapshot can win.
    if (['Queue', 'Build'].includes(epic.data.status)) {
      for (const child of kids.filter(c => c.status === 'Planned' && !c.unparseable)) {
        if (legacyMutationGuard(repoPath, child.id)) continue;
        if ((child.dependencies || []).some(id => {
          const dep = board.cards.find(c => c.id === id);
          return !dep || dep.unparseable || dep.status !== 'Done';
        })) continue;
        const mv = await moveCard(repoPath, child.id, 'Queue', { reason: 'chunk ready' });
        if (!mv.ok || !mv.commit?.committed) throw new Error(mv.error || mv.commit?.reason || 'Chunk advance was not committed; reconcile before retrying.');
        moved.push(child.id);
      }
    }
    if (['Planned', 'Queue', 'Build'].includes(epic.data.status) && kids.length &&
        kids.every(c => c.status === 'Done' && !c.unparseable && !legacyMutationGuard(repoPath, c.id))) {
      const mv = await moveCard(repoPath, epicId, 'Done', { reason: 'all chunks complete' });
      if (!mv.ok || !mv.commit?.committed) throw new Error(mv.error || mv.commit?.reason || 'Epic completion was not committed; reconcile before retrying.');
    }
    return moved;
  });
}

export function calculateEpicRollup(cardsOrRepoPath, epicId) {
  let cards;
  let id = epicId;
  if (typeof epicId !== 'string' && typeof cardsOrRepoPath === 'object' && !Array.isArray(cardsOrRepoPath) && cardsOrRepoPath?.id) {
    id = cardsOrRepoPath.id;
    cards = Array.isArray(epicId) ? epicId : (epicId?.cards || []);
  } else if (typeof cardsOrRepoPath === 'string') {
    cards = loadBoard(cardsOrRepoPath, { includeArchived: true }).cards;
  } else if (Array.isArray(cardsOrRepoPath)) {
    cards = cardsOrRepoPath;
  } else if (cardsOrRepoPath && Array.isArray(cardsOrRepoPath.cards)) {
    cards = cardsOrRepoPath.cards;
  } else {
    cards = [];
  }

  const kids = cards.filter(c => c.parent === id && !c.epic && c.id !== id);
  const total = kids.length;
  let completed = 0, released = 0, in_progress = 0, in_review = 0, ready = 0, backlog = 0, cancelled = 0, blocked = 0;

  for (const child of kids) {
    const deliveryState = child.delivery?.state || (child.status === 'Done' ? 'completed' : child.status === 'Review' || child.status === 'CI' || child.status === 'Verify' ? 'in_review' : child.status === 'Build' ? 'in_progress' : child.status === 'Queue' || child.status === 'Planned' ? 'ready' : 'backlog');
    if (child.blocker) blocked++;
    if (deliveryState === 'released') released++;
    else if (deliveryState === 'completed') completed++;
    else if (deliveryState === 'cancelled') cancelled++;
    else if (deliveryState === 'in_progress') in_progress++;
    else if (deliveryState === 'in_review') in_review++;
    else if (deliveryState === 'ready') ready++;
    else backlog++;
  }

  const activeTotal = total - cancelled;
  const finished = completed + released;
  const progress_ratio = activeTotal > 0 ? finished / activeTotal : 0;
  // An epic becomes accepted only when its required children meet their completion policies
  // Cancelled children do NOT count as successful completion
  const is_accepted = activeTotal > 0 && finished === activeTotal;

  return {
    epic_id: id,
    total,
    active_total: activeTotal,
    completed,
    released,
    in_progress,
    in_review,
    ready,
    backlog,
    cancelled,
    blocked,
    progress_ratio,
    is_accepted,
    children: kids.map(k => k.id),
  };
}
