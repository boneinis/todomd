import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { makeRepo, isolateHome, writeCard, git, tmp } from './helpers.js';
import { loadBoard, readCard, moveCard, patchFrontmatter, withRepoLock, withoutRepoLockContext } from '../src/board.js';
import { materializeChunks, advanceEpicChildren } from '../src/chunks.js';
import { reconcileBudget } from '../src/budget-reconcile.js';
import { seedDelivery } from './delivery-fixture.js';
import { addProject } from '../src/registry.js';
import * as pipeline from '../src/pipeline.js';

const chunks = [
  { title: 'first', plan: 'First', criteria: ['first done'] },
  { title: 'second', plan: 'Second', criteria: ['second done'] },
];
const bin = fileURLToPath(new URL('../bin/todomd.js', import.meta.url));
const status = (repo, id) => readCard(repo, id).data.status;
function fixture() {
  isolateHome();
  pipeline.init({ broadcast() {} });
  const repo = makeRepo({ automaticMaintenance: false });
  const cfg = path.join(repo, '.todomd/config.yml');
  fs.writeFileSync(cfg, fs.readFileSync(cfg, 'utf8').replace('mode: launcher', 'mode: budget'));
  writeCard(repo, 'task-epic', { status: 'Planned' });
  git(repo, ['add', '-A']); git(repo, ['commit', '-qm', 'planned epic']);
  return { repo, cfg, project: { name: path.basename(repo), path: repo } };
}

test('fanout from Planned commits the graph visible in a fresh clone', async () => {
  const { repo } = fixture();
  const ids = await materializeChunks(repo, 'task-epic', chunks);
  assert.equal(git(repo, ['status', '--porcelain']), '');
  const clone = path.join(tmp('clone'), 'repo');
  git(repo, ['clone', '-q', repo, clone]);
  assert.deepEqual(readCard(clone, 'task-epic').data.children, ids);
  assert.equal(readCard(clone, 'task-epic').data.epic, true);
  assert.equal(readCard(clone, ids[0]).data.parent, 'task-epic');
  assert.deepEqual(readCard(clone, ids[1]).data.dependencies, [ids[0]]);
});

test('concurrent fanout creates one graph; repeated fanout cannot duplicate it', async () => {
  const { repo } = fixture();
  const result = await Promise.allSettled([materializeChunks(repo, 'task-epic', chunks), materializeChunks(repo, 'task-epic', chunks)]);
  assert.equal(result.filter(r => r.status === 'fulfilled').length, 1);
  assert.match(result.find(r => r.status === 'rejected').reason.message, /already fanned out/);
  assert.equal(loadBoard(repo).cards.filter(c => c.parent === 'task-epic').length, 2);
});

test('failed child commit is reported, preserved, and cannot be duplicated on retry', async () => {
  const { repo } = fixture();
  const lock = path.join(repo, '.git/index.lock');
  fs.writeFileSync(lock, 'owned by test');
  await assert.rejects(materializeChunks(repo, 'task-epic', chunks), /saved but not committed/);
  fs.unlinkSync(lock);
  const before = loadBoard(repo).cards.filter(c => c.parent === 'task-epic');
  assert.equal(before.length, 1);
  await assert.rejects(materializeChunks(repo, 'task-epic', chunks), /partial fanout/);
  assert.equal(loadBoard(repo).cards.filter(c => c.parent === 'task-epic').length, 1);
});

test('failed final parent commit never reports successful fanout', { skip: process.platform === 'win32' }, async () => {
  const { repo } = fixture();
  const realGit = spawnSync('which', ['git'], { encoding: 'utf8' }).stdout.trim();
  const wrappers = tmp('git-wrapper');
  const wrapper = path.join(wrappers, 'git');
  fs.writeFileSync(wrapper, `#!${process.execPath}\nimport { spawnSync } from 'node:child_process';\nconst args = process.argv.slice(2);\nif (args[0] === 'commit' && args.some(a => a.includes('split into'))) process.exit(91);\nconst result = spawnSync(${JSON.stringify(realGit)}, args, { stdio: 'inherit' });\nprocess.exit(result.status ?? 1);\n`);
  // An extensionless Node entrypoint is CommonJS without a nearby package.
  fs.writeFileSync(path.join(wrappers, 'package.json'), '{"type":"module"}');
  fs.chmodSync(wrapper, 0o755);
  const previousPath = process.env.PATH;
  try {
    process.env.PATH = `${wrappers}${path.delimiter}${previousPath}`;
    await assert.rejects(materializeChunks(repo, 'task-epic', chunks), /Fanout parent .*saved but not committed/);
  } finally { process.env.PATH = previousPath; }
  assert.equal(loadBoard(repo).cards.filter(c => c.parent === 'task-epic').length, 2);
  assert.equal(readCard(repo, 'task-epic').data.epic, true);
  assert.doesNotMatch(git(repo, ['show', 'HEAD:.todomd/tasks/task-epic-card.md']), /^epic: true$/m);
  await assert.rejects(materializeChunks(repo, 'task-epic', chunks), /already fanned out/);
  assert.equal(loadBoard(repo).cards.filter(c => c.parent === 'task-epic').length, 2);
});

test('budget boot repairs both Done/advance crash windows without starting work', async () => {
  const { repo, project } = fixture();
  const ids = await materializeChunks(repo, 'task-epic', chunks);
  await pipeline.humanMove(project, 'task-epic', 'Queue');
  addProject(repo);
  await moveCard(repo, ids[0], 'Done');
  await pipeline.reconcileOnBoot();
  assert.equal(status(repo, ids[1]), 'Queue');
  assert.deepEqual(pipeline.getRunStates(project.name), {});
  await moveCard(repo, ids[1], 'Done');
  await pipeline.reconcileOnBoot();
  assert.equal(status(repo, 'task-epic'), 'Done');
  const head = git(repo, ['rev-parse', 'HEAD']);
  await pipeline.reconcileOnBoot();
  assert.equal(git(repo, ['rev-parse', 'HEAD']), head);
});

test('dispatcher CLI repairs an interrupted cascade idempotently', async () => {
  const { repo, project } = fixture();
  const ids = await materializeChunks(repo, 'task-epic', chunks);
  await pipeline.humanMove(project, 'task-epic', 'Queue');
  await moveCard(repo, ids[0], 'Done');
  for (const expected of [[ids[1]], []]) {
    const run = spawnSync(process.execPath, [bin, 'budget-reconcile'], { cwd: repo, encoding: 'utf8' });
    assert.equal(run.status, 0, run.stderr);
    assert.deepEqual(JSON.parse(run.stdout).moved, expected);
  }
});

for (const parentStatus of ['Planned', 'Review', 'Needs Human']) test(`recovery cannot approve or revive ${parentStatus} parents`, async () => {
  const { repo } = fixture();
  const ids = await materializeChunks(repo, 'task-epic', chunks);
  if (parentStatus !== 'Planned') await moveCard(repo, 'task-epic', parentStatus);
  const head = git(repo, ['rev-parse', 'HEAD']);
  await reconcileBudget(repo);
  assert.equal(status(repo, ids[0]), 'Planned');
  assert.equal(status(repo, 'task-epic'), parentStatus);
  assert.equal(git(repo, ['rev-parse', 'HEAD']), head);
});

for (const activeStatus of ['Build', 'Verify', 'Done']) test(`stale advance cannot regress ${activeStatus}`, async () => {
  const { repo } = fixture();
  const ids = await materializeChunks(repo, 'task-epic', chunks);
  await moveCard(repo, 'task-epic', 'Queue');
  let stale;
  await withRepoLock(repo, async () => {
    stale = withoutRepoLockContext(() => advanceEpicChildren(repo, 'task-epic'));
    await moveCard(repo, ids[0], 'Queue');
    await moveCard(repo, ids[0], activeStatus);
  });
  await stale;
  assert.equal(status(repo, ids[0]), activeStatus);
  assert.equal(readCard(repo, ids[0]).data.verification.attempts, 0);
});

test('independent-process advance rechecks a withdrawn parent after waiting for the lock', async () => {
  const { repo } = fixture();
  const ids = await materializeChunks(repo, 'task-epic', chunks);
  await moveCard(repo, 'task-epic', 'Queue');
  let child, done;
  await withRepoLock(repo, async () => {
    child = spawn(process.execPath, ['--input-type=module', '-e',
      `import { advanceEpicChildren } from ${JSON.stringify(new URL('../src/chunks.js', import.meta.url).href)}; console.log('ready'); await advanceEpicChildren(process.cwd(), 'task-epic');`], { cwd: repo, stdio: ['ignore', 'pipe', 'pipe'] });
    done = new Promise((resolve, reject) => { child.on('error', reject); child.on('exit', code => code === 0 ? resolve() : reject(new Error(`child exit ${code}`))); });
    await new Promise((resolve, reject) => { child.stdout.once('data', resolve); child.once('error', reject); });
    await moveCard(repo, 'task-epic', 'Review');
  });
  await done;
  assert.equal(status(repo, ids[0]), 'Planned');
});

test('advance checks changed dependencies inside the lock', async () => {
  const { repo } = fixture();
  const ids = await materializeChunks(repo, 'task-epic', chunks);
  await moveCard(repo, 'task-epic', 'Queue');
  await moveCard(repo, ids[0], 'Done');
  let stale;
  await withRepoLock(repo, async () => {
    stale = withoutRepoLockContext(() => advanceEpicChildren(repo, 'task-epic'));
    await moveCard(repo, ids[0], 'Review');
  });
  await stale;
  assert.equal(status(repo, ids[1]), 'Planned');
});

test('uncommitted Done evidence cannot release the next child', async () => {
  const { repo, project } = fixture();
  const ids = await materializeChunks(repo, 'task-epic', chunks);
  await pipeline.humanMove(project, 'task-epic', 'Queue');
  await patchFrontmatter(repo, ids[0], { status: 'Done' });
  await assert.rejects(reconcileBudget(repo), /Uncommitted chunk graph/);
  assert.equal(status(repo, ids[1]), 'Planned');
});

test('budget reconciliation leaves unified teamwork and archived epics untouched', async () => {
  const { repo } = fixture();
  const ids = await materializeChunks(repo, 'task-epic', chunks);
  await patchFrontmatter(repo, 'task-epic', { epic_build_mode: 'teamwork' });
  await moveCard(repo, 'task-epic', 'Queue');
  const head = git(repo, ['rev-parse', 'HEAD']);
  await reconcileBudget(repo);
  assert.equal(git(repo, ['rev-parse', 'HEAD']), head);
  assert.equal(status(repo, ids[0]), 'Planned');
  await patchFrontmatter(repo, 'task-epic', { epic_build_mode: 'chunks', archived: true });
  git(repo, ['add', '-A']); git(repo, ['commit', '-qm', 'archived epic']);
  await reconcileBudget(repo);
  assert.equal(status(repo, ids[0]), 'Planned');
});

test('mixed delivery ownership holds recovery and fanout without changing cards', async () => {
  const { repo, project } = fixture();
  const ids = await materializeChunks(repo, 'task-epic', chunks);
  await pipeline.humanMove(project, 'task-epic', 'Queue');
  await moveCard(repo, ids[0], 'Done');
  seedDelivery(repo, ids[1], { leased: true });
  const head = git(repo, ['rev-parse', 'HEAD']);
  const before = fs.readFileSync(path.join(repo, '.todomd/tasks', readCard(repo, ids[1]).file));
  assert.equal((await reconcileBudget(repo)).code, 'delivery_managed');
  await assert.rejects(materializeChunks(repo, 'task-epic', chunks), /managed|ownership/);
  assert.equal(git(repo, ['rev-parse', 'HEAD']), head);
  assert.deepEqual(fs.readFileSync(path.join(repo, '.todomd/tasks', readCard(repo, ids[1]).file)), before);
});

for (const route of ['explicit', 'default', 'build', 'complexity', 'plan', 'verify', 'chain', 'triage']) test(`budget refuses unsupported ${route} routing before work`, async () => {
  const { repo, cfg, project } = fixture();
  await patchFrontmatter(repo, 'task-epic', { agent: route === 'explicit' ? 'codex' : '', complexity: 'high' });
  let config = fs.readFileSync(cfg, 'utf8');
  if (route === 'default') config = config.replace('default_agent: claude', 'default_agent: codex');
  if (route === 'build') config = config.replace('  Build:', '  Build:\n    agent: codex');
  if (route === 'complexity') config = config.replace('  Build:', '  Build:\n    route_by_complexity:\n      high: codex');
  if (route === 'plan') config = config.replace('  Plan:', '  Plan:\n    agent: codex');
  if (route === 'verify') config = config.replace('  Verify:', '  Verify:\n    agent: codex');
  if (route === 'chain') config = config.replace('  Verify:', '  Verify:\n    chain:\n      - agent: codex');
  if (route === 'triage') config = config.replace('  enabled: false\n  model: sonnet', '  enabled: true\n  agent: codex\n  model: sonnet');
  fs.writeFileSync(cfg, config);
  git(repo, ['add', '-A']); git(repo, ['commit', '-qm', 'unsupported route']);
  for (const to of ['Plan', 'Queue']) assert.equal((await pipeline.humanMove(project, 'task-epic', to)).code, 'budget_agent_unsupported');
  await assert.rejects(materializeChunks(repo, 'task-epic', chunks), /budget mode requires Claude/);
  assert.equal(status(repo, 'task-epic'), 'Planned');
  await moveCard(repo, 'task-epic', 'Queue'); // an older stranded card
  const head = git(repo, ['rev-parse', 'HEAD']);
  assert.equal((await reconcileBudget(repo)).blocked[0].code, 'budget_agent_unsupported');
  assert.equal(git(repo, ['rev-parse', 'HEAD']), head);
  assert.deepEqual(pipeline.getRunStates(project.name), {});
});
