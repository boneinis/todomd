// The board UI is ~1000 lines of vanilla JS that nothing else covers: node
// tests can't see a render, so a throw inside renderBoard ships silently. Two
// such bugs were only ever found by loading the page in a browser — a scalar
// `dependencies:` reaching `.some()` blanked the ENTIRE board, and a mapping
// `labels:` made a card un-openable (the click threw, so no drawer at all).
//
// This is deliberately a SMOKE test, not an e2e suite: seed the shapes that
// broke it, then assert the board rendered and the console stayed clean. The
// pipeline is covered properly by the fake-agent tests; driving it through a
// browser would be slow and flaky for no extra coverage.
//
// It lives in test/ui/ so `node --test test/*.test.js` does NOT pick it up:
// `npm test` runs the two globs in sequence. Headless Chrome is ~15 processes,
// and running it alongside 18 subprocess-heavy test files starved them into
// `until()` timeouts — `npm test` is also todomd's verify_command, where a
// flaky suite means false Needs Human escalations on real cards.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { isolateHome, makeRepo, writeCard, until, git, tmp, BUDGET } from '../helpers.js';
import { addProject } from '../../src/registry.js';
import { startServer } from '../../src/server.js';
import { appendIntakeAudit } from '../../src/screen.js';
import { recordUsage } from '../../src/runstore.js';
import { loadConfig, readCard, runSummaryHash, writeSummaryCache } from '../../src/board.js';
import { openPage } from '../browser.js';
import { seedDelivery } from '../delivery-fixture.js';
import { migrateDeliveryBoard } from '../../src/delivery-migration.js';
import { createDeliveryAccess } from '../../src/delivery-access.js';
import { createDeliveryStore } from '../../src/delivery-store.js';
import { deliveryStoreDirectory } from '../../src/delivery-paths.js';

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
}

// Every card shape that has broken the UI, plus one that can't be parsed at
// all. Budget mode so the server manages the board without spawning agents.
function hostileBoard() {
  const repo = makeRepo();
  const cfg = path.join(repo, '.todomd/config.yml');
  fs.writeFileSync(cfg, fs.readFileSync(cfg, 'utf8').replace('mode: launcher', 'mode: budget'));
  const card = (name, body) => fs.writeFileSync(path.join(repo, '.todomd/tasks', name), body);
  card('task-0001-scalar-label.md',
    '---\nid: task-0001\ntitle: labels as a bare string\nstatus: Review\ntype: improvement\n' +
    'dependencies: [P1-01, task-0002]\ncomplexity: very-high\nbuild_profile: long\nlabels: ui\nassignee: 12345\ntldr: The card verifies resilient rendering for hand-edited label metadata.\n---\n\n## Description\n\nhand-edited\n');
  card('task-0002-mapping-label.md',
    '---\nid: task-0002\ntitle: labels as a YAML mapping\nstatus: Queue\ntype: bug\n' +
    'labels: {a: 1}\nneeds_human_reason: 42\nagent: codex\n' +
    'tldr: The card verifies that malformed label metadata cannot break its drawer.\n---\n\n## Description\n\nhand-edited\n');
  card('task-0003-scalar-children.md',
    '---\nid: task-0003\ntitle: epic with scalar children\nstatus: Review\ntype: module\n' +
    'epic: true\nchildren: task-0004\n---\n\n## Description\n\nhand-edited\n');
  card('task-0004-scalar-deps.md',
    // status: Build (a stage/execution column), not Review — task-0029 nests a
    // child under its epic when its own column isn't an active execution
    // column, and this hostile-shapes suite still wants task-0004 as a full
    // card (see test/ui/hierarchy.test.js for the nesting behavior itself).
    '---\nid: task-0004\ntitle: chunk with scalar dependencies\nstatus: Build\ntype: module\n' +
    // Opening the child in the list test must not launch a summary agent or
    // change the seeded usage totals used by the following smoke test.
    'parent: task-0003\ndependencies: task-0002\n' +
    'tldr: The child verifies dependency ordering and drawer access in the list view.\n---\n\n## Description\n\nhand-edited\n');
  // not valid frontmatter at all — must be surfaced, not fatal
  card('task-0005-broken.md', '---\ntitle: "unterminated\nstatus: Review\n---\nbroken\n');
  card('task-0006-resumable.md',
    '---\nid: task-0006\ntitle: resumable orphaned build\nstatus: Needs Human\ntype: bug\n' +
    'labels: []\nneeds_human_reason: orphaned_run\nrecovery_stage: Build\nworktree: todomd/task-0006\n---\n\n## Description\n\npreserved\n');
  card('task-0007-restartable.md',
    '---\nid: task-0007\ntitle: restartable orphaned build\nstatus: Needs Human\ntype: bug\n' +
    'labels: []\nneeds_human_reason: orphaned_run\nworktree: todomd/task-0007\n---\n\n## Description\n\nmissing worktree\n');
  card('task-0008-exhausted.md',
    '---\nid: task-0008\ntitle: CI-failed repair with preserved work\nstatus: Needs Human\ntype: bug\n' +
    'labels: []\nneeds_human_reason: ci_failed\nworktree: todomd/task-0008\n' +
    'verification: { attempts: 3, max_attempts: 3, last_verdict: fail }\n---\n\n## Description\n\nrepair the verifier findings\n');
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-qm', 'hostile UI fixtures']);
  git(repo, ['worktree', 'add', '-q', '-b', 'todomd/task-0006', path.join(repo, '.todomd/worktrees/task-0006')]);
  git(repo, ['worktree', 'add', '-q', '-b', 'todomd/task-0008', path.join(repo, '.todomd/worktrees/task-0008')]);
  const runDir = path.join(repo, '.todomd', 'runs', 'task-0002');
  fs.mkdirSync(runDir, { recursive: true });
  const runEvents = [
    { type: 'thread.started', thread_id: 'ui-agent-chat' },
    { type: 'item.completed', item: { id: 'reason-1', type: 'reasoning', text: 'I checked the card context and selected the focused UI path.' } },
    { type: 'item.started', item: { id: 'cmd-1', type: 'command_execution', command: 'npm test -- --focused', status: 'in_progress' } },
    { type: 'item.completed', item: { id: 'cmd-1', type: 'command_execution', command: 'npm test -- --focused', aggregated_output: '12 passing', exit_code: 0, status: 'completed' } },
    { type: 'item.completed', item: { id: 'msg-1', type: 'agent_message', text: 'The focused UI checks pass. **Next:** verify the complete drawer flow.' } },
    { type: 'turn.completed', usage: { input_tokens: 120, output_tokens: 24 } },
  ];
  fs.writeFileSync(path.join(runDir, 'Build-1.jsonl'), runEvents.map((event) => JSON.stringify(event)).join('\n') + '\n');
  writeSummaryCache(repo, 'task-0002', {
    version: 2,
    description_hash: '',
    description_tldr: '',
    run_hash: runSummaryHash('Build', runEvents),
    last_run_tldr: 'The run validated focused drawer behavior and left complete-flow verification as the next action.',
  });
  return repo;
}

// One Chrome launch and one server for the whole file: `npm test` is also
// todomd's own verify gate, so every build pays this — a second browser boot
// would be ~8s of pure overhead per run.
let page, srv, name, viewerToken, boardRepo;
const SKIP = 'no Chrome/Chromium found (set TODOMD_CHROME_BIN to run this)';
const priorGeminiBin = process.env.TODOMD_GEMINI_BIN;

before(async () => {
  isolateHome();
  // The UI contract uses a fixed model inventory, independent of installed
  // gateway versions or account catalog changes on the machine running tests.
  const gateway = path.join(tmp('ui-models'), 'agy');
  fs.writeFileSync(gateway, '#!/usr/bin/env node\nprocess.stdout.write("gemini-3.7-flash-high\\tFixture\\n");\n', { mode: 0o755 });
  process.env.TODOMD_GEMINI_BIN = gateway;
  recordUsage({ run_id: 'ui-codex', provider: 'codex', model: 'gpt-5.6-sol', execution_type: 'subscription_cli',
    usage: { available: true, input_tokens: 1200, cached_input_tokens: 900, output_tokens: 50 } });
  recordUsage({ run_id: 'ui-gateway', provider: 'gemini', execution_type: 'gateway', usage: { available: false } });
  const repo = hostileBoard();
  boardRepo = repo;
  addProject(repo);
  name = path.basename(repo);
  page = await openPage();
  if (!page) return;
  srv = await startServer({ port: await freePort() });
  viewerToken = fs.readFileSync(path.join(process.env.TODOMD_HOME, '.todomd', 'token-viewer'), 'utf8').trim();
});

after(async () => {
  try { await page?.close(); } catch { /* browser already gone */ }
  try { srv?.close(); } catch { /* already closed */ }
  if (priorGeminiBin === undefined) delete process.env.TODOMD_GEMINI_BIN;
  else process.env.TODOMD_GEMINI_BIN = priorGeminiBin;
});

test('list view keeps hostile cards accessible, expands epics, filters children and persists layout', async (t) => {
  if (!page) return t.skip(SKIP);
  await page.goto(`http://127.0.0.1:${srv.port}/?token=${srv.token}&project=${encodeURIComponent(name)}`);
  await until(async () => await page.eval(`!!boardData?.cards?.length`));
  await page.eval(`document.getElementById('layout-toggle').click()`);
  assert.equal(await page.eval(`document.body.classList.contains('list-layout')`), true);
  assert.equal(await page.eval(`document.querySelectorAll('.list-row').length`), 7);
  assert.equal(await page.eval(`!!document.querySelector('.list-row[data-id="task-0004"]')`), false);
  await page.eval(`document.querySelector('.list-row[data-id="task-0003"] .list-expand').click()`);
  assert.equal(await page.eval(`document.querySelectorAll('.list-row').length`), 8);
  assert.match(await page.eval(`document.querySelector('.list-row[data-id="task-0004"]').textContent`), /Waiting for: task-0002/);
  await page.eval(`document.querySelector('.list-row[data-id="task-0004"] .list-card').click()`);
  await until(async () => /chunk with scalar dependencies/.test(await page.eval(`document.getElementById('drawer-title').textContent`)));
  await page.eval(`closeDrawer(); document.getElementById('filter').value = 'task-0004'; document.getElementById('filter').dispatchEvent(new Event('input'));`);
  assert.equal(await page.eval(`document.querySelectorAll('.list-row').length`), 1);
  assert.equal(await page.eval(`document.querySelector('.list-row').dataset.id`), 'task-0004');
  await page.goto(`http://127.0.0.1:${srv.port}/?project=${encodeURIComponent(name)}`);
  await until(async () => await page.eval(`document.body.classList.contains('list-layout')`));
  assert.equal(await page.eval(`document.querySelectorAll('.list-row').length`), 7);
  await page.eval(`while (layout !== 'board') document.getElementById('layout-toggle').click()`);
  assert.equal(await page.eval(`document.querySelectorAll('.card').length`), 8);
  assert.deepEqual(page.errors, []);
});

test('UI smoke: hostile card shapes render, drawer opens, console stays clean', async (t) => {
  if (!page) return t.skip(SKIP);
  {
    await page.goto(`http://127.0.0.1:${srv.port}/?token=${srv.token}&project=${encodeURIComponent(name)}`);

    // all eight cards render — a throw anywhere in the render path drops the
    // whole board, so the COUNT is the assertion that catches it
    const count = await until(async () => (await page.eval(`document.querySelectorAll('.card').length`)) || null,
      { timeout: BUDGET.stage });
    assert.equal(count, 8, 'every card rendered (a render throw would blank the board)');
    assert.match(await page.eval(`document.querySelector('[data-id="task-0001"] .card-tldr').textContent`),
      /resilient rendering.*hand-edited label metadata/i, 'cards surface an authored semantic TL;DR');
    assert.equal(await page.eval(`document.querySelector('[data-id="task-0001"] .chip-cx').textContent`), 'cx: very-high');
    assert.equal(await page.eval(`document.querySelector('[data-id="task-0001"] .chip-profile').textContent`), 'build: long');
    assert.equal(await page.eval(`getComputedStyle(document.querySelector('[data-id="task-0001"] .chip-cx')).color`),
      'rgb(248, 113, 113)', 'label-chip styling must not override the very-high difficulty color');
    assert.equal(await page.eval(`document.querySelectorAll('[data-id="task-0004"] .chip-cx, [data-id="task-0004"] .chip-profile').length`), 0);
    await page.eval(`openDrawer('task-0001')`);
    await until(async () => /build profile/.test(await page.eval(`document.getElementById('drawer-meta').textContent`)), { timeout: BUDGET.quick });
    assert.match(await page.eval(`document.getElementById('drawer-meta').textContent`), /complexity.*very-high.*build profile.*long/s);
    await page.eval(`closeDrawer()`);
    assert.match(await page.eval(`document.querySelector('[data-id="task-0001"] .card-diagnostics').textContent`), /Unknown dependencies: P1-01.*Waiting for: task-0002/s);
    assert.match(await page.eval(`document.querySelector('[data-id="task-0005"] .card-diagnostics').textContent`), /frontmatter parse error at line/);
    await page.eval(`openDrawer('task-0005')`);
    await until(async () => /frontmatter parse error/.test(await page.eval(`document.getElementById('drawer-diagnostics').textContent`)), { timeout: BUDGET.quick });
    assert.equal(await page.eval(`document.getElementById('drawer-title').textContent`), 'task-0005-broken.md');
    await page.eval(`closeDrawer()`);
    const usageText = await page.eval(`document.getElementById('usage').textContent`);
    assert.match(usageText, /2 AI runs/);
    assert.match(usageText, /1\.2K in \/ 50 out/);
    assert.match(usageText, /1 usage unavailable/);
    assert.equal(await page.eval(`!!document.querySelector('[data-id="task-0005"]')`), true,
      'the unparseable card is surfaced rather than swallowed');

    // the epic/chunk badges are computed FROM the scalar fields — the exact
    // expressions (.some / .length on a list field) that blanked the board
    assert.match(await page.eval(`document.querySelector('[data-id="task-0003"] .card-rel').textContent`),
      /epic 0\/1/, 'scalar children still drives the epic badge');
    assert.match(await page.eval(`document.querySelector('[data-id="task-0004"] .card-rel').textContent`),
      /chunk/, 'scalar dependencies still drives the chunk badge');

    // loadBoard normalizes the payload, so a raw scalar can no longer reach the
    // client through /api/board — which also means the client's OWN guard is
    // only reachable directly. Exercise it here, or it silently rots: if the
    // server ever stops normalizing (or a new endpoint doesn't), the board must
    // still not blank. This is the exact shape that took the whole board down.
    const survived = await page.eval(`(() => {
      const chunk = boardData.cards.find((c) => c.id === 'task-0004');
      chunk.dependencies = 'task-0002';
      chunk.labels = { a: 1 };
      renderBoard();
      return document.querySelectorAll('.card').length;
    })()`);
    assert.equal(survived, 8, 'the client survives a raw scalar on its own, independent of the server');

    // In-column drag uses the reorder endpoint (not the status-move endpoint),
    // persists the rank, then reloads the column in that same order.
    await page.eval(`(() => {
      const source = document.querySelector('[data-id="task-0003"]');
      const first = document.querySelector('[data-id="task-0001"]');
      const column = first.closest('.column');
      const dt = new DataTransfer();
      source.dispatchEvent(new DragEvent('dragstart', { bubbles: true, dataTransfer: dt }));
      column.dispatchEvent(new DragEvent('dragover', {
        bubbles: true, cancelable: true, dataTransfer: dt,
        clientY: first.getBoundingClientRect().top,
      }));
      column.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }));
      source.dispatchEvent(new DragEvent('dragend', { bubbles: true, dataTransfer: dt }));
    })()`);
    const reviewOrder = await until(async () => {
      const ids = await page.eval(`[...document.querySelector('.column[data-status="Review"] .col-cards').children]
        .filter((el) => el.classList.contains('card')).map((el) => el.dataset.id)`);
      return ids[0] === 'task-0003' ? ids : null;
    }, { timeout: BUDGET.quick, label: 'task-0003 reordered before task-0001 in Review' });
    assert.equal(reviewOrder[0], 'task-0003');

    // the drawer is the other place a bad shape aborted mid-render — and this
    // one is NOT masked by the server: /api/cards/:id returns raw frontmatter
    await page.eval(`document.querySelector('[data-id="task-0002"]').click()`);
    await until(async () => (await page.eval(`!document.getElementById('drawer').hidden`)) || null, { timeout: BUDGET.quick });
    assert.match(await page.eval(`document.getElementById('drawer-title').textContent`), /YAML mapping/);
    assert.equal(await page.eval(`document.getElementById('drawer-resume-build').hidden`), true,
      'an ineligible card never shows Resume Build');
    const rollups = await until(async () => {
      const state = await page.eval(`({
        descriptionOpen: document.getElementById('drawer-description').open,
        descriptionMeta: document.getElementById('description-summary').textContent,
        descriptionTldr: document.getElementById('description-tldr').textContent,
        runHidden: document.getElementById('drawer-run').hidden,
        runOpen: document.getElementById('drawer-run').open,
        runTitle: document.getElementById('run-title').textContent,
        runMeta: document.getElementById('run-summary').textContent,
        runTldr: document.getElementById('run-tldr').textContent,
        messages: document.querySelectorAll('#run-log .chat-assistant').length,
        tools: document.querySelectorAll('#run-log .chat-tool').length,
        reasoning: document.querySelectorAll('#run-log .chat-reasoning').length,
      })`);
      return !state.runHidden && state.messages ? state : null;
    }, { timeout: BUDGET.quick, label: 'last run rendered as agent chat' });
    assert.equal(rollups.descriptionOpen, false, 'description is collapsed by default');
    assert.match(rollups.descriptionTldr, /malformed label metadata cannot break its drawer/i,
      'the collapsed Description header shows a semantic card summary');
    assert.equal(await page.eval(`document.getElementById('drawer-prompt').getClientRects().length > 0`), true,
      'full-access drawers include the advisory agent prompt composer');
    assert.match(rollups.descriptionMeta, /words/);
    assert.equal(rollups.runOpen, false, 'the last run is collapsed by default');
    assert.equal(rollups.runTitle, 'last run');
    assert.match(rollups.runMeta, /Build · codex · 5 updates/);
    assert.match(rollups.runTldr, /validated focused drawer behavior.*complete-flow verification/i,
      'the collapsed Last Run header shows a semantic summary of the complete run');
    assert.deepEqual(await page.eval(`(() => {
      const drawerStyle = getComputedStyle(document.getElementById('run-tldr'));
      const cardStyle = getComputedStyle(document.querySelector('[data-id="task-0001"] .card-tldr'));
      return { drawerOverflow: drawerStyle.overflow, cardOverflow: cardStyle.overflow };
    })()`), { drawerOverflow: 'visible', cardOverflow: 'visible' },
    'TL;DR text is not line-clamped in either the drawer or board card');
    assert.deepEqual({ messages: rollups.messages, tools: rollups.tools, reasoning: rollups.reasoning },
      { messages: 1, tools: 1, reasoning: 1 }, 'CLI start/complete pairs collapse into one activity row');
    assert.match(await page.eval(`document.querySelector('#run-log .chat-assistant').textContent`), /focused UI checks pass/);
    await page.eval(`document.querySelector('#run-log .chat-assistant .chat-message-actions button').click()`);
    assert.match(await page.eval(`document.getElementById('agent-prompt').value`), /focused UI checks pass/,
      'an advisor response can become the next agent handoff without copy/paste');
    assert.equal(await page.eval(`document.querySelector('#run-log .chat-tool').open`), false,
      'tool output is folded until requested');
    assert.equal(await page.eval(`document.querySelector('#run-log .chat-reasoning').open`), false,
      'reasoning is folded until requested');
    await page.eval(`appendRunEvent({ type: 'human_message', text: 'What should happen next?' })`);
    assert.match(await page.eval(`document.querySelector('#run-log .chat-user').textContent`),
      /What should happen next\?/, 'human prompts render as a distinct chat message');
    await page.eval(`document.getElementById('drawer-description').open = true; document.getElementById('drawer-run').open = true`);
    assert.deepEqual(await page.eval(`({
      description: document.getElementById('drawer-description').open,
      run: document.getElementById('drawer-run').open,
    })`), { description: true, run: true }, 'both collapsed rollups can be expanded independently');

    await page.eval(`document.querySelector('[data-id="task-0006"]').click()`);
    await until(async () => /resumable orphaned build/.test(
      await page.eval(`document.getElementById('drawer-title').textContent`)) || null, { timeout: BUDGET.quick });
    assert.equal(await page.eval(`document.getElementById('drawer-resume-build').hidden`), false,
      'an eligible card with a registered preserved worktree shows Resume Build');
    assert.equal(await page.eval(`document.getElementById('route-build-profile').value`), 'standard');
    assert.match(await page.eval(`document.getElementById('build-profile-hint').textContent`), /3 checkpoints \/ 60 minutes/,
      'the drawer explains the resolved standard Build limits');
    await page.eval(`document.getElementById('route-build-profile').value = 'long'`);
    await page.eval(`document.getElementById('route-save').click()`);
    await until(async () => /6 checkpoints \/ 120 minutes/.test(
      await page.eval(`document.getElementById('build-profile-hint').textContent`)) || null,
    { timeout: BUDGET.quick, label: 'saved long Build profile refreshes the drawer limits' });
    assert.equal(await page.eval(`document.getElementById('drawer-resume-build').hidden`), false,
      'changing the Build profile does not lose preserved recovery eligibility');

    await page.eval(`document.querySelector('[data-id="task-0007"]').click()`);
    await until(async () => /restartable orphaned build/.test(
      await page.eval(`document.getElementById('drawer-title').textContent`)) || null, { timeout: BUDGET.quick });
    assert.equal(await page.eval(`document.getElementById('drawer-restart-build').hidden`), false,
      'an orphan whose preserved assets are gone shows Restart Build');

    await page.eval(`document.querySelector('[data-id="task-0008"]').click()`);
    await until(async () => /CI-failed repair with preserved work/.test(
      await page.eval(`document.getElementById('drawer-title').textContent`)) || null, { timeout: BUDGET.quick });
    assert.equal(await page.eval(`document.getElementById('drawer-return-build').hidden`), false,
      'a CI-failed card with preserved work shows Return to Build');
    assert.equal(await page.eval(`document.getElementById('agent-return-build').hidden`), false,
      'the card-agent composer can carry its handoff into the guarded repair Build');
    assert.equal(await page.eval(`document.getElementById('drawer-recovery-agent').hidden`), false,
      'a full-access Needs Human drawer offers one-click guarded recovery review');
    assert.deepEqual(await page.eval(`({
      buildAllowed: ![...document.getElementById('move-select').options].find((o) => o.value === 'Build').disabled,
      queueAllowed: ![...document.getElementById('move-select').options].find((o) => o.value === 'Queue').disabled,
      agentStatus: document.getElementById('agent-prompt-status').textContent,
    })`), { buildAllowed: true, queueAllowed: true, agentStatus: 'advisor · handoff ready' },
    'dropdown recovery and the card-agent handoff are both enabled');

    assert.deepEqual(page.errors, [], 'no uncaught exception or console error anywhere in the flow');
  }
});

test('merge recovery explains preserved repair, publication review, and explicit target selection', async (t) => {
  if (!page) return t.skip(SKIP);
  const repo = makeRepo();
  const configFile = path.join(repo, '.todomd/config.yml');
  fs.writeFileSync(configFile, fs.readFileSync(configFile, 'utf8').replace('mode: launcher', 'mode: budget'));
  const reasons = ['merge_conflict', 'publication_review_required', 'base_branch_unknown'];
  for (const [i, reason] of reasons.entries()) {
    const id = `task-000${i + 1}`;
    writeCard(repo, id, { status: 'Needs Human', title: reason,
      extra: `tldr: Recovery control fixture.\nneeds_human_reason: ${reason}\nworktree: todomd/${id}\nbase_branch: ${i === 2 ? 'unknown' : git(repo, ['branch', '--show-current'])}\n` });
  }
  git(repo, ['add', '-A']); git(repo, ['commit', '-qm', 'merge recovery UI fixtures']);
  for (let i = 1; i <= 3; i++) git(repo, ['worktree', 'add', '-q', '-b', `todomd/task-000${i}`, path.join(repo, `.todomd/worktrees/task-000${i}`)]);
  addProject(repo);
  await page.goto(`http://127.0.0.1:${srv.port}/?token=${srv.token}&project=${encodeURIComponent(path.basename(repo))}`);
  await until(async () => await page.eval(`!!document.querySelector('[data-id="task-0001"]')`));
  for (const [i, reason] of reasons.entries()) {
    await page.eval(`openDrawer('task-000${i + 1}')`);
    await until(async () => (await page.eval(`document.getElementById('drawer-title').textContent`)) === reason);
    assert.equal(await page.eval(`document.getElementById('drawer-retry-verify').hidden`), false);
    assert.equal(await page.eval(`document.getElementById('drawer-return-build').hidden`), i !== 0);
    assert.equal(await page.eval(`document.getElementById('drawer-merge-target-field').hidden`), i !== 2);
    assert.match(await page.eval(`document.getElementById('drawer-recovery-hint').textContent`),
      i === 0 ? /preserved candidate/ : i === 1 ? /review workflow.*will not bypass publication review/ : /enter its name/);
    assert.match(await page.eval(`[...document.getElementById('move-select').options].find(o => o.value === 'Planned').textContent`), /discard candidate; reset attempts/);
    assert.equal(await page.eval(`[...document.getElementById('move-select').options].find(o => o.value === 'Build').disabled`), i !== 0);
  }
  await page.eval(`document.getElementById('drawer-merge-target').value = 'not-checked-out'; document.getElementById('drawer-retry-verify').click()`);
  await until(async () => /check out the intended local target branch/.test(await page.eval(`document.body.textContent`)));
  assert.equal(readCard(repo, 'task-0003').data.base_branch, 'unknown');
  assert.equal(readCard(repo, 'task-0003').data.status, 'Needs Human');
  assert.deepEqual(page.errors, []);
});

test('UI smoke: Add Card is prompt-first and preserves Advanced options', async (t) => {
  if (!page) return t.skip(SKIP);
  const repo = makeRepo();
  const cfg = path.join(repo, '.todomd/config.yml');
  fs.writeFileSync(cfg, fs.readFileSync(cfg, 'utf8').replace('mode: launcher', 'mode: budget'));
  addProject(repo);
  const promptProject = path.basename(repo);

  page.errors.length = 0;
  await page.goto(`http://127.0.0.1:${srv.port}/?token=${srv.token}&project=${encodeURIComponent(promptProject)}`);
  await until(async () => (await page.eval(`currentProject`)) === promptProject || null,
    { timeout: BUDGET.stage, label: 'prompt test project selected' });

  await page.eval(`document.getElementById('new-card').click()`);
  const initial = await page.eval(`({
    open: document.getElementById('card-advanced').open,
    focused: document.activeElement?.name,
    promptVisible: document.querySelector('[name=prompt]').getClientRects().length > 0,
    titleVisible: document.querySelector('#card-form [name=title]').getClientRects().length > 0,
  })`);
  assert.deepEqual(initial, { open: false, focused: 'prompt', promptVisible: true, titleVisible: false });

  await page.eval(`document.querySelector('#card-advanced summary').click()`);
  assert.equal(await page.eval(`document.querySelector('#card-form [name=title]').getClientRects().length > 0`), true,
    'the original structured fields remain available under Advanced options');
  await page.setViewport(390, 844);
  const mobileAdvanced = await page.eval(`(() => {
    const form = document.getElementById('card-form');
    return { overflowY: getComputedStyle(form).overflowY, scrolls: form.scrollHeight > form.clientHeight };
  })()`);
  assert.deepEqual(mobileAdvanced, { overflowY: 'auto', scrolls: true },
    'the full Advanced form remains scrollable on a phone-sized viewport');
  await page.setViewport(1280, 900);

  const prompt = '## Fix interrupted builds\n\nResume from the preserved worktree without losing partial changes.';
  await page.eval(`(() => {
    const form = document.getElementById('card-form');
    form.elements.prompt.value = ${JSON.stringify(prompt)};
    form.elements.description.value = 'Keep the board API compatible.';
    form.requestSubmit();
  })()`);
  await until(async () => (await page.eval(
    `!!document.querySelector('[data-id="task-0001"]') && document.getElementById('modal-backdrop').hidden`)) || null,
  { timeout: BUDGET.stage, label: 'prompt-created Review card rendered' });

  const card = readCard(repo, 'task-0001');
  assert.equal(card.data.title, 'Fix interrupted builds');
  assert.equal(card.data.status, 'Review');
  assert.match(card.body, /Resume from the preserved worktree without losing partial changes\./);
  assert.match(card.body, /Additional context:\nKeep the board API compatible\./);
  assert.deepEqual(page.errors, [], 'prompt-first creation produces no browser errors');
});

test('UI smoke: column agent and model selections persist and stay synchronized', async (t) => {
  if (!page) return t.skip(SKIP);
  const repo = makeRepo();
  const cfg = path.join(repo, '.todomd/config.yml');
  fs.writeFileSync(cfg, fs.readFileSync(cfg, 'utf8').replace('mode: launcher', 'mode: budget'));
  addProject(repo);
  const routingProject = path.basename(repo);

  page.errors.length = 0;
  await page.goto(`http://127.0.0.1:${srv.port}/?token=${srv.token}&project=${encodeURIComponent(routingProject)}`);
  // Project selection is set before its board request finishes. Wait for the
  // actual routing control, not just the selected name, before clicking it.
  await until(async () => (await page.eval(`currentProject`)) === routingProject &&
    await page.eval(`!!document.querySelector('.column[data-status="Plan"] .col-edit')`),
    { timeout: BUDGET.stage, label: 'routing test board rendered' });
  await page.eval(`document.querySelector('.column[data-status="Plan"] .col-edit').click()`);
  await until(async () => (await page.eval(
    `!document.getElementById('prompts-backdrop').hidden && document.querySelectorAll('#stage-model option').length > 1`)) || null,
  { timeout: BUDGET.stage, label: 'Plan routing controls loaded' });

  assert.equal(await page.eval(`document.getElementById('stage-model').tagName`), 'SELECT',
    'the model is a real selectable control rather than a fragile free-text datalist');
  await page.eval(`(() => {
    const select = document.getElementById('stage-agent');
    select.value = 'gemini';
    select.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  await until(() => loadConfig(repo).stages.Plan.agent === 'gemini' || null,
    { timeout: BUDGET.quick, label: 'Gemini agent persisted' });
  await until(async () => (await page.eval(
    `document.getElementById('stage-model').value === '' && [...document.querySelectorAll('#stage-model option')].some((o) => o.value === 'gemini-3.7-flash-high')`)) || null,
  { timeout: BUDGET.stage, label: 'model reset and Gemini choices loaded' });

  await page.eval(`(() => {
    const select = document.getElementById('stage-model');
    select.value = 'gemini-3.7-flash-high';
    select.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  await until(() => loadConfig(repo).stages.Plan.model === 'gemini-3.7-flash-high' || null,
    { timeout: BUDGET.quick, label: 'Gemini model persisted' });
  await until(async () => /runs as gemini · gemini-3\.7-flash-high/.test(
    await page.eval(`document.getElementById('stage-routing-note').textContent`)) || null,
  { timeout: BUDGET.quick, label: 'effective-route note matches the saved values' });

  await page.eval(`(() => {
    const select = document.getElementById('stage-agent');
    select.value = 'codex';
    select.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  await until(() => loadConfig(repo).stages.Plan.agent === 'codex' || null,
    { timeout: BUDGET.quick, label: 'Codex agent persisted' });
  await until(async () => (await page.eval(
    `document.getElementById('stage-model').value === '' && [...document.querySelectorAll('#stage-model option')].some((o) => o.value === 'gpt-5.6-sol')`)) || null,
  { timeout: BUDGET.stage, label: 'current Codex choices loaded' });

  await page.eval(`(() => {
    const select = document.getElementById('stage-model');
    select.value = 'gpt-5.6-sol';
    select.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  await until(() => loadConfig(repo).stages.Plan.model === 'gpt-5.6-sol' || null,
    { timeout: BUDGET.quick, label: 'Codex Sol model persisted' });
  await until(async () => /runs as codex · gpt-5\.6-sol/.test(
    await page.eval(`document.getElementById('stage-routing-note').textContent`)) || null,
  { timeout: BUDGET.quick, label: 'Codex effective-route note matches the saved values' });
  assert.deepEqual(page.errors, [], 'routing changes produce no browser errors');
});

// The CI column (task-0041) added three run-state values — 'deferred-for-load',
// 'passed', 'failed' — alongside the existing 'queued'/'running'/'deferred'.
// renderBoard() only ever sees these via runStates, which a WebSocket
// 'run-state' message assigns verbatim (see connectWs) — so writing directly
// into runStates and re-rendering exercises the exact same code path a live
// event would, without needing a real CI run.
test('UI smoke: all five CI job states render their own card class and visible text', async (t) => {
  if (!page) return t.skip(SKIP);
  {
    page.errors.length = 0;
    await page.goto(`http://127.0.0.1:${srv.port}/?token=${srv.token}&project=${encodeURIComponent(name)}`);
    await until(async () => (await page.eval(`document.querySelectorAll('.card').length`)) || null, { timeout: BUDGET.stage });

    const cases = [
      { state: 'queued', stage: 'CI' },
      { state: 'running', stage: 'CI' },
      { state: 'deferred-for-load', stage: 'CI', reason: 'cpu critical' },
      { state: 'passed', stage: 'CI' },
      { state: 'failed', stage: 'CI' },
    ];
    for (const rs of cases) {
      const result = await page.eval(`(() => {
        runStates['task-0001'] = ${JSON.stringify(rs)};
        renderBoard();
        const el = document.querySelector('[data-id="task-0001"]');
        return { classes: [...el.classList], text: el.querySelector('.card-run').textContent };
      })()`);
      assert.ok(result.classes.includes(rs.state), `${rs.state} sets the .${rs.state} card class (got: ${result.classes.join(' ')})`);
      assert.ok(result.text.trim().length > 0, `${rs.state} renders non-empty run-status text`);
    }

    await page.eval(`(() => { delete runStates['task-0001']; renderBoard(); })()`); // leave no state behind for later tests
    assert.deepEqual(page.errors, [], 'no uncaught exception or console error rendering any of the five states');
  }
});

test('UI smoke: an opened Build card shows live continuation progress', async (t) => {
  if (!page) return t.skip(SKIP);
  page.errors.length = 0;
  await page.goto(`http://127.0.0.1:${srv.port}/?token=${srv.token}&project=${encodeURIComponent(name)}`);
  await until(async () => (await page.eval(`document.querySelectorAll('.card').length`)) || null,
    { timeout: BUDGET.stage });
  const startedAt = new Date(Date.now() - 18 * 60_000).toISOString();
  const lastActivityAt = new Date(Date.now() - 3 * 60_000).toISOString();
  await page.eval(`document.querySelector('[data-id="task-0002"]').click()`);
  await until(async () => (await page.eval(
    `document.getElementById('drawer-id').textContent === 'task-0002'`)) || null,
  { timeout: BUDGET.quick });
  await page.eval(`(() => {
    runStates['task-0002'] = {
      state: 'running', stage: 'Build', progress: {
        profile: 'long', slice: 3, maxSlices: 6, budgetMinutes: 120,
        startedAt: ${JSON.stringify(startedAt)}, lastActivityAt: ${JSON.stringify(lastActivityAt)},
        changedPaths: 7, noProgressSlices: 0,
        activity: 'Running npm run test:unit',
        lastCheckpoint: { slice: 2, progressed: true, changedPaths: 5 },
      },
    };
    renderBuildProgress('task-0002');
  })()`);
  await until(async () => (await page.eval(
    `!document.getElementById('drawer-build-progress').hidden`)) || null, { timeout: BUDGET.quick });
  const progress = await page.eval(`(() => {
    const panel = document.getElementById('drawer-build-progress');
    return {
      classes: [...panel.classList],
      state: document.getElementById('build-progress-state').textContent,
      slice: document.getElementById('build-progress-slice').textContent,
      elapsed: document.getElementById('build-progress-elapsed').textContent,
      files: document.getElementById('build-progress-files').textContent,
      activity: document.getElementById('build-progress-current').textContent,
      checkpoint: document.getElementById('build-progress-checkpoint').textContent,
      fill: document.getElementById('build-progress-fill').style.width,
    };
  })()`);
  assert.ok(progress.classes.includes('quiet'));
  assert.equal(progress.state, 'quiet');
  assert.equal(progress.slice, 'slice 3/6');
  assert.match(progress.elapsed, /18m/);
  assert.equal(progress.files, '7');
  assert.match(progress.activity, /npm run test:unit/);
  assert.match(progress.checkpoint, /Progress detected at checkpoint 2\/6 · 5 changed paths/);
  assert.notEqual(progress.fill, '0%');
  assert.deepEqual(page.errors, [], 'the progress panel renders without browser errors');
  await page.eval(`(() => { closeDrawer(); delete runStates['task-0002']; })()`);
});

test('UI smoke: a viewer is not told its session expired when it opens a card', async (t) => {
  if (!page) return t.skip(SKIP);
  {
    page.errors.length = 0; // fresh slate: assert only on this flow
    await page.goto(`http://127.0.0.1:${srv.port}/?token=${viewerToken}&project=${encodeURIComponent(name)}`);
    await until(async () => (await page.eval(`document.querySelectorAll('.card').length`)) || null, { timeout: BUDGET.stage });

    // The drawer fetches the run log, which viewers may not read. That denial
    // must be a 403: the UI turns ANY 401 into "session expired — restart
    // todomd", which nagged every viewer on the default QR link.
    await page.eval(`document.querySelector('[data-id="task-0001"]').click()`);
    await until(async () => (await page.eval(`!document.getElementById('drawer').hidden`)) || null, { timeout: BUDGET.quick });
    assert.equal(await page.eval(`document.getElementById('drawer-prompt').getClientRects().length`), 0,
      'viewer drawers do not expose the agent prompt composer');
    await until(async () => (await page.eval(
      `document.activeElement === document.getElementById('drawer-close')`)) || null,
    { timeout: BUDGET.quick });

    // Viewer mode hides the entire action rail with CSS (rather than hidden
    // attributes), so the focus trap must skip those invisible controls.
    await page.eval(`document.dispatchEvent(new KeyboardEvent('keydown', {
      key: 'Tab', shiftKey: true, bubbles: true, cancelable: true,
    }))`);
    assert.equal(await page.eval(
      `document.activeElement.getClientRects().length > 0 && !document.activeElement.closest('.drawer-rail')`),
    true, 'Shift+Tab wraps to the last rendered modal control, not a CSS-hidden viewer action');
    await page.eval(`document.dispatchEvent(new KeyboardEvent('keydown', {
      key: 'Tab', bubbles: true, cancelable: true,
    }))`);
    assert.equal(await page.eval(`document.activeElement === document.getElementById('drawer-close')`), true,
      'Tab from the last rendered control wraps forward to close');

    const toast = await page.eval(
      `document.getElementById('toast').hidden ? '' : document.getElementById('toast').textContent`);
    assert.doesNotMatch(toast, /session expired/, 'a permitted-but-limited viewer is never told to restart todomd');
    assert.deepEqual(page.errors, [], 'no console error on the viewer path');
  }
});

test('UI smoke: screened email list renders seeded records, and a held email card sits in Needs Human', async (t) => {
  if (!page) return t.skip(SKIP);
  {
    // a separate project so this doesn't disturb hostileBoard()'s card count
    const repo = makeRepo();
    const cfg = path.join(repo, '.todomd/config.yml');
    fs.writeFileSync(cfg, fs.readFileSync(cfg, 'utf8').replace('mode: launcher', 'mode: budget'));
    addProject(repo);
    const emailProject = path.basename(repo);

    writeCard(repo, 'task-0001', {
      status: 'Needs Human',
      title: 'Quick question about export',
      body: 'From: Jane Doe <jane@example.com>\n\nDoes the export feature support CSV?',
      extra: 'needs_human_reason: "Unclear whether this is real work (body is very short)"\n',
    });
    await appendIntakeAudit(repo, {
      timestamp: '2026-07-31T10:00:00.000Z', source: 'main', from: 'Shop <no-reply@shop.example.com>',
      subject: 'Summer sale', messageId: '<a@shop.example.com>', verdict: 'spam',
      reason: 'Looks like marketing/automated mail (has a List-Unsubscribe header)', card: '',
    });
    await appendIntakeAudit(repo, {
      timestamp: '2026-07-31T11:00:00.000Z', source: 'main', from: 'Jane Doe <jane@example.com>',
      subject: 'Quick question about export', messageId: '<b@example.com>', verdict: 'unclear',
      reason: 'Unclear whether this is real work (body is very short)', card: 'task-0001',
    });

    page.errors.length = 0;
    // the project switcher (not a URL param) is how the client picks a board —
    // reload, wait for the registry-backed <select> to list both projects, then
    // switch to the freshly-registered one the way a user would.
    await page.goto(`http://127.0.0.1:${srv.port}/?token=${srv.token}`);
    await until(async () => (await page.eval(`document.querySelectorAll('#project option').length`)) >= 2 || null,
      { timeout: BUDGET.stage });
    await page.eval(`(() => {
      const sel = document.getElementById('project');
      sel.value = ${JSON.stringify(emailProject)};
      sel.dispatchEvent(new Event('change'));
    })()`);

    // the held email card renders in the Needs Human column
    await until(async () => (await page.eval(
      `!!document.querySelector('.column[data-status="Needs Human"] [data-id="task-0001"]')`)) || null,
    { timeout: BUDGET.stage });

    // open the intake settings panel and wait for the screened-email list to load
    await page.eval(`document.getElementById('intake-btn').click()`);
    await until(async () => (await page.eval(`!document.getElementById('intake-backdrop').hidden`)) || null, { timeout: BUDGET.quick });
    await until(async () => (await page.eval(`document.querySelectorAll('#intake-audit-list .intake-audit-row').length`)) || null,
      { timeout: BUDGET.quick });

    const rows = await page.eval(
      `[...document.querySelectorAll('#intake-audit-list .intake-audit-row')].map((r) => r.textContent)`);
    assert.equal(rows.length, 2);
    assert.match(rows[0], /Quick question about export/, 'newest record first');
    assert.match(rows[0], /unclear/);
    assert.match(rows[0], /body is very short/, 'the held-message reason is rendered');
    assert.match(rows[1], /Summer sale/);
    assert.match(rows[1], /spam/);
    assert.match(rows[1], /List-Unsubscribe header/, 'the spam reason is rendered');
    assert.equal(await page.eval(`document.getElementById('intake-audit-empty').hidden`), true,
      'the empty state is hidden once records are present');

    assert.deepEqual(page.errors, [], 'no uncaught exception or console error rendering the screened-email list');
  }
});

test('UI smoke: queue pause control persists across reload and resumes explicitly', async (t) => {
  if (!page) return t.skip(SKIP);
  {
    page.errors.length = 0;
    await page.goto(`http://127.0.0.1:${srv.port}/?token=${srv.token}`);
    // The button ships with textContent 'pause queue' in index.html, so its
    // label says nothing about whether the board has loaded yet — and its
    // click handler no-ops until `boardData` exists with full access. Wait for
    // the loaded board itself, or a click can land on the static markup and
    // silently do nothing.
    const boardLoaded = async () => (await page.eval(`boardData?.access`)) === 'full' || null;
    await until(boardLoaded, { timeout: BUDGET.stage, label: 'the board is loaded with full access' });

    // Poll the WHOLE end state, never a partial one: the button flips straight
    // from the POST response (applyQueuePause), while #usage is only rewritten
    // by the loadBoard() round-trip that follows it. Waiting on aria-pressed
    // and then hard-asserting #usage samples that gap — which widens with
    // server latency — and fails intermittently under load.
    const pauseState = `({
      pressed: document.getElementById('queue-pause').getAttribute('aria-pressed'),
      label: document.getElementById('queue-pause').textContent,
      usage: document.getElementById('usage').textContent,
    })`;
    const pausedEverywhere = (s) => s.pressed === 'true' && s.label === 'resume queue' && /queue paused/.test(s.usage);

    await page.eval(`document.getElementById('queue-pause').click()`);
    await until(async () => pausedEverywhere(await page.eval(pauseState)) || null,
      { timeout: BUDGET.stage, label: 'pause reflected in the button and the usage line' });
    assert.equal(await page.eval(`document.getElementById('queue-run').disabled`), true,
      'run queue is guarded while this project is paused');

    await page.goto(`http://127.0.0.1:${srv.port}/?token=${srv.token}`);
    await until(async () => pausedEverywhere(await page.eval(pauseState)) || null,
      { timeout: BUDGET.stage, label: 'the server-backed pause survives a page and board reload' });

    await until(boardLoaded, { timeout: BUDGET.stage, label: 'the reloaded board is ready for the resume click' });
    await page.eval(`document.getElementById('queue-pause').click()`);
    await until(async () => {
      const s = await page.eval(pauseState);
      return (s.pressed === 'false' && s.label === 'pause queue' && !/queue paused/.test(s.usage)) || null;
    }, { timeout: BUDGET.stage, label: 'resume clears the button and the usage line' });
    assert.deepEqual(page.errors, [], 'pause/resume produces no browser errors');
  }
});

test('UI smoke: token scrubbing preserves the explicit project and card hash', async (t) => {
  if (!page) return t.skip(SKIP);
  await page.eval(`localStorage.setItem('todomd-project', 'stale-project')`);
  await page.goto(`http://127.0.0.1:${srv.port}/?token=${srv.token}&project=${encodeURIComponent(name)}#task-0001`);
  await until(async () => (await page.eval(`currentProject`)) === name || null,
    { timeout: BUDGET.stage, label: 'explicit project selected' });
  const locationState = await page.eval(`({ search: location.search, hash: location.hash, project: currentProject,
    stored: localStorage.getItem('todomd-project') })`);
  assert.equal(locationState.project, name);
  assert.equal(locationState.stored, name);
  assert.match(locationState.search, /project=/);
  assert.doesNotMatch(locationState.search, /token=/);
  assert.equal(locationState.hash, '#task-0001');
});

// task-0045: a scrollbar-consuming column and border-left status stripes both
// shrank a card's content box, so dragging a card between columns (or into a
// running/queued state) visibly changed its width. This test replaces the
// board with a minimal synthetic layout — real .column/.col-cards/.card
// markup, no app state needed — so it exercises the CSS rules directly rather
// than depending on runStates plumbing. It's the LAST test in this file: it
// tears down boardEl's contents and doesn't restore them.
test('UI smoke: card width is unaffected by column overflow or running/queued status', async (t) => {
  if (!page) return t.skip(SKIP);
  {
    await page.goto(`http://127.0.0.1:${srv.port}/?token=${srv.token}&project=${encodeURIComponent(name)}`);
    await until(async () => (await page.eval(`document.querySelectorAll('.card').length`)) || null,
      { timeout: BUDGET.stage });
    await page.setViewport(1200, 900);

    const widths = await page.eval(`(() => {
      boardEl.innerHTML = '';
      const makeColumn = (cardCount) => {
        const col = document.createElement('section');
        col.className = 'column';
        const list = document.createElement('div');
        list.className = 'col-cards';
        for (let i = 0; i < cardCount; i++) {
          const card = document.createElement('div');
          card.className = 'card';
          if (i === 0) card.classList.add('running');
          if (i === 1) card.classList.add('queued');
          list.appendChild(card);
        }
        col.appendChild(list);
        boardEl.appendChild(col);
      };
      makeColumn(80); // enough cards to force .col-cards to scroll
      makeColumn(1);  // no overflow — should still match
      return [...document.querySelectorAll('.card')].map((c) => c.getBoundingClientRect().width);
    })()`);
    const unique = new Set(widths.map((w) => Math.round(w * 100) / 100));
    assert.equal(unique.size, 1,
      `every card (overflowing column, non-overflowing column, running, queued, plain) must report the same width, got ${JSON.stringify(widths)}`);

    assert.deepEqual(page.errors, [], 'no console error building the synthetic card-width layout');
  }
});

test('UI smoke: delivery ownership hold is visible to full and viewer readers and disables legacy actions', async (t) => {
  if (!page) return t.skip(SKIP);
  seedDelivery(boardRepo, 'task-0008', { leased: true });
  const before = readCard(boardRepo, 'task-0008').raw;
  for (const token of [srv.token, viewerToken]) {
    page.errors.length = 0;
    await page.goto(`http://127.0.0.1:${srv.port}/?token=${token}&project=${encodeURIComponent(name)}#task-0008`);
    await until(async () => await page.eval(`!document.getElementById('drawer').hidden && !document.getElementById('drawer-delivery-hold').hidden`));
    const view = await page.eval(`({
      message: document.getElementById('drawer-delivery-hold').textContent,
      visible: document.getElementById('drawer-delivery-hold').getClientRects().length > 0,
      disabled: ['drawer-archive','drawer-delete','move-apply','move-select','route-save','agent-prompt-submit','agent-instruction-save','drawer-recovery-agent'].every(id => document.getElementById(id).disabled),
      recoveryHidden: ['drawer-resume-build','drawer-restart-build','drawer-retry-verify','drawer-return-build'].every(id => document.getElementById(id).hidden)
    })`);
    assert.equal(view.visible, true);
    assert.match(view.message, /project owner must confirm/i);
    assert.match(view.message, /agent-role:builder/);
    assert.equal(view.disabled, true);
    assert.equal(view.recoveryHidden, true);
    assert.doesNotMatch(view.message, /private-run|private-evidence/);
    assert.deepEqual(page.errors, []);
  }
  assert.equal(readCard(boardRepo, 'task-0008').raw, before);
  // Opening a normal card must restore controls instead of inheriting the hold.
  await page.goto(`http://127.0.0.1:${srv.port}/?token=${srv.token}&project=${encodeURIComponent(name)}#task-0001`);
  await until(async () => await page.eval(`drawerCard === 'task-0001' && !document.getElementById('drawer').hidden`));
  assert.equal(await page.eval(`document.getElementById('drawer-delivery-hold').hidden && !document.getElementById('drawer-archive').disabled`), true);
});

test('UI: workspace controls fit narrow screens and list groups never clip their cards', async (t) => {
  if (!page) return t.skip(SKIP);
  await page.goto(`http://127.0.0.1:${srv.port}/?token=${srv.token}&project=${encodeURIComponent(name)}`);
  await until(async () => (await page.eval(`document.querySelectorAll('.card').length`)) || null, { timeout: BUDGET.stage });
  try {
    for (const theme of ['dark', 'light']) {
      await page.eval(`document.body.classList.toggle('light', ${theme === 'light'})`);
      for (const width of [320, 390, 768, 1280]) {
        await page.setViewport(width, 844);
        const overflow = await page.eval(`(() => {
          const controls = [...document.querySelectorAll('.topbar button, .topbar select, .topbar input')];
          return controls.filter(el => { const r = el.getBoundingClientRect(); return r.width > 0 && (r.left < -1 || r.right > innerWidth + 1); }).map(el => el.id);
        })()`);
        assert.deepEqual(overflow, [], `${theme} toolbar fits ${width}px without losing controls`);
        assert.equal(await page.eval(`document.body.scrollWidth <= innerWidth`), true, 'only the board lanes scroll horizontally');
      }
    }
    await page.eval(`document.getElementById('layout-toggle').click()`);
    for (const width of [390, 1280]) {
      await page.setViewport(width, 844);
      assert.equal(await page.eval(`document.querySelectorAll('.list-row').length > 0`), true);
      assert.equal(await page.eval(`[...document.querySelectorAll('.list-group')].every(el => el.scrollHeight <= el.clientHeight + 1)`), true,
        `list groups show all their rows at ${width}px instead of shrinking and clipping`);
    }
  } finally {
    await page.eval(`document.body.classList.remove('light'); while (layout !== 'board') document.getElementById('layout-toggle').click()`);
    await page.setViewport(1280, 900);
  }
});

test('UI: cards open from the keyboard and long epic content cannot widen a lane', async (t) => {
  if (!page) return t.skip(SKIP);
  await page.goto(`http://127.0.0.1:${srv.port}/?token=${srv.token}&project=${encodeURIComponent(name)}`);
  await until(async () => (await page.eval(`document.querySelector('.card[data-id="task-0001"]') !== null`)), { timeout: BUDGET.stage });
  await page.eval(`(() => {
    const card = document.querySelector('.card[data-id="task-0001"]'); card.focus();
    card.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    // A live update can replace the focused card before its fetch completes.
    renderBoard();
  })()`);
  await until(async () => await page.eval(`!document.getElementById('drawer').hidden`), { timeout: BUDGET.quick });
  assert.equal(await page.eval(`document.getElementById('drawer-id').textContent`), 'task-0001');
  await page.eval(`renderBoard(); closeDrawer()`);
  assert.equal(await page.eval(`document.activeElement.dataset.id`), 'task-0001');
  // A queued drawer animation must not steal focus back after closing.
  await page.eval(`new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))`);
  assert.equal(await page.eval(`document.activeElement.dataset.id`), 'task-0001');
  await page.eval(`document.getElementById('layout-toggle').click();
    const opener = document.querySelector('.list-row[data-id="task-0001"] .list-card');
    opener.focus(); opener.click(); renderBoard();`);
  await until(async () => await page.eval(`!document.getElementById('drawer').hidden`), { timeout: BUDGET.quick });
  await page.eval(`renderBoard(); closeDrawer()`);
  assert.equal(await page.eval(`document.activeElement.matches('.list-card') && document.activeElement.closest('.list-row').dataset.id`), 'task-0001');
  await page.eval(`while (layout !== 'board') document.getElementById('layout-toggle').click()`);
  const widths = await page.eval(`(() => {
    const card = document.querySelector('.card[data-id="task-0001"]');
    const list = document.createElement('ul'); list.className = 'card-subtasks';
    const row = document.createElement('li'); row.className = 'subtask-row';
    const title = document.createElement('span'); title.className = 'subtask-title'; title.textContent = 'Long dependency title '.repeat(40);
    const dep = document.createElement('span'); dep.className = 'subtask-dep'; dep.textContent = 'waiting-on-a-very-long-reference'.repeat(20);
    row.append(title, dep); list.append(row); card.append(list);
    return [...document.querySelectorAll('.column')].map(el => Math.round(el.getBoundingClientRect().width));
  })()`);
  assert.equal(new Set(widths).size, 1, 'expanded epics have the same lane width as other cards');
});

test('UI: delivery view toggling, owner filtering, and drawer delivery actions', async (t) => {
  if (!page) return t.skip(SKIP);
  await page.goto(`http://127.0.0.1:${srv.port}/?token=${srv.token}&project=${encodeURIComponent(name)}`);
  await until(async () => (await page.eval(`document.querySelectorAll('.card').length`)) || null);

  // Toggle delivery view
  await page.eval(`document.getElementById('delivery-view-toggle').click()`);
  assert.equal(await page.eval(`document.getElementById('delivery-view-toggle').getAttribute('aria-pressed')`), 'true');
  const deliveryCols = await page.eval(`[...document.querySelectorAll('.column.delivery-column')].map(c => c.dataset.status)`);
  assert.deepEqual(deliveryCols, ['backlog', 'ready', 'in_progress', 'in_review', 'ready_to_release', 'released', 'completed', 'cancelled']);

  // Toggle back to pipeline view
  await page.eval(`document.getElementById('delivery-view-toggle').click()`);
  assert.equal(await page.eval(`document.getElementById('delivery-view-toggle').getAttribute('aria-pressed')`), 'false');

  // Open card drawer and verify delivery section
  await page.goto(`http://127.0.0.1:${srv.port}/?token=${srv.token}&project=${encodeURIComponent(name)}#task-0001`);
  await until(async () => await page.eval(`!document.getElementById('drawer').hidden`));
  const deliveryState = await page.eval(`document.getElementById('delivery-state-badge').textContent`);
  assert.ok(deliveryState);
  assert.equal(await page.eval(`!!document.getElementById('drawer-delivery-section')`), true);
  assert.equal(await page.eval(`document.getElementById('delivery-transition-select').options.length > 0`), true);
});

test('UI: scoped delivery action updates the canonical board without editing its source', async (t) => {
  if (!page) return t.skip(SKIP);
  const repo = makeRepo();
  writeCard(repo, 'task-0001', { status: 'Review', extra: 'tldr: Delivery mutation fixture.\n' });
  assert.equal(migrateDeliveryBoard(repo).ok, true);
  const raw = readCard(repo, 'task-0001').raw;
  const credential = createDeliveryAccess(repo, { enabled: true }).issue({ expected_revision: 0,
    actor_id: 'human:project-owner', operator: true, ttl_ms: 60000 }).token;
  addProject(repo);
  await page.goto(`http://127.0.0.1:${srv.port}/?token=${srv.token}&project=${encodeURIComponent(path.basename(repo))}#task-0001`);
  await until(async () => await page.eval(`!document.getElementById('drawer').hidden && document.getElementById('delivery-state-badge').textContent === 'backlog'`));
  await page.eval(`document.getElementById('delivery-transition-select').value = 'cancelled';
    document.getElementById('delivery-transition-reason').value = 'No longer needed';
    document.getElementById('delivery-credential').value = ${JSON.stringify(credential)};
    document.getElementById('delivery-transition-btn').click();`);
  await until(async () => await page.eval(`document.getElementById('delivery-state-badge').textContent === 'cancelled'`));
  const record = createDeliveryStore(deliveryStoreDirectory(repo)).read('task-0001');
  assert.equal(record.task.delivery.state, 'cancelled');
  assert.equal(record.revision, 2);
  assert.equal(readCard(repo, 'task-0001').raw, raw);
  assert.equal(await page.eval(`Object.values(localStorage).some(v => v.includes(${JSON.stringify(credential)}))`), false);
});
