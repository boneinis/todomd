import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const CONFIG_YML = `columns: [Review, Plan, Planned, Queue, Build, CI, Verify, Needs Human, Done]
# mode: launcher — the todomd server spawns the configured authenticated
#   provider CLI; usage follows that provider and execution type.
# mode: budget — the server only manages the board; you run a dispatcher
#   inside an interactive session (\`/loop 2m /todomd-dispatch\`), so work
#   bills the interactive subscription pool instead.
mode: launcher
# The repo's own gate: the legacy single-command form. It runs in the task
# worktree as the CI stage between Build and Verify (for every vendor, admitted
# against the scheduler's CI column below). A failing CI stage sends the card to Needs Human
# with its output; an empty value skips the CI stage entirely. Superseded by
# the \`ci:\` block below when the CI column is present: remove 'CI' from
# columns above (or set ci.enabled: false) to go back to legacy behavior —
# verify_command then still runs as today, unconditionally, with no retry.
verify_command: npm test
# The CI column's quick/full profiles (used only while 'CI' is in columns
# above and ci.enabled is true). full is meant as the merge gate — a thorough
# pass covering typechecking, the whole test suite, and end-to-end tests;
# quick is a fast subset for iteration. Unlike verify_command's immediate Needs
# Human, a failing CI gate here retries the build (like a failed Verify) up to
# max_attempts before giving up. At critical resource pressure (see resources:
# below) a running CI job is gracefully cancelled and requeued rather than
# left to fight the rest of the machine for CPU/memory — Build and Verify runs
# are never touched by this. Off by default: quick/full below are placeholder
# commands (most projects don't have a typecheck/e2e script yet) — trim them to
# what this project actually runs, then set enabled: true.
ci:
  enabled: false
  profile: quick
  quick: npm run typecheck
  full: npm run typecheck && npm test && npm run e2e
  timeout_seconds: 0   # 0 = use stage_timeout_min below
max_attempts: 3
concurrency: 1
merge: merge            # merge | pr (pr lands in a later phase)
worktree_dir: .todomd/worktrees
# gitignored runtime deps symlinked into each build worktree so the verify
# command can run (add .env, .env.local, etc. if your tests need them)
worktree_link: [node_modules]
branch_prefix: todomd/
# Board-wide defaults — the bottom of the card → column → board override chain.
# A card's own agent/model normally wins; else the stage column's
# (stages.<col>.agent|model); else these. An explicitly routed Verify column is
# authoritative so its independent verifier cannot be replaced by the Build
# agent selected on a card. default_model is the fallback elsewhere.
default_agent: claude
# default_model: sonnet
# default_effort: high

# Optional GitHub board-history sync. It publishes only the shared .todomd
# tree to a dedicated branch, never pushes main or runs normal code CI.
github_sync:
  enabled: false
  remote: origin
  branch: todomd-state
  done_delay_seconds: 10
  debounce_seconds: 30
  max_delay_seconds: 120

# Build agents run autonomously inside their approved task worktree. A provider
# turn cap is treated as a checkpoint: productive work resumes automatically;
# repeated no-progress slices pause for a human instead of looping forever.
build_continuation:
  enabled: true
  max_no_progress_slices: 2
  max_slices: 3          # total provider checkpoints before a resumable Build-budget pause
  budget_minutes: 60    # total wall-clock budget for one Build admission
  profiles:
    long:
      max_slices: 6      # productive long builds may continue beyond the standard cap
      budget_minutes: 120

# Resource monitor: before starting new heavy work (a build/verify agent run),
# the scheduler samples host CPU/memory/disk and defers if any metric has
# breached its defer threshold. A deferred metric only resumes once it has
# held below resume for recovery_samples consecutive samples — that gap plus
# the streak requirement is the hysteresis, so a metric hovering at the line
# can't flap the scheduler start/stop every sample. critical is reserved for
# a later CI-cancellation policy. A metric the platform can't report (e.g. no
# fs.statfsSync) comes back null and a null metric never triggers a deferral.
# Boards with no resources key at all get these same defaults, and enabled:
# false switches the whole monitor off (nothing is sampled, nothing defers).
# Thresholds must be strictly ordered by severity — resume < defer < critical
# for cpu/memory, and resume_free_gb > min_free_gb for disk. A metric whose
# thresholds are inverted or equal has no valid hysteresis/critical band, so
# that metric silently reverts to the defaults below rather than flapping or
# hiding critical pressure.
resources:
  enabled: true
  cpu:
    defer: 0.85
    resume: 0.65
    critical: 1.5
  memory:
    defer: 0.85
    resume: 0.70
    critical: 0.95
  disk:
    min_free_gb: 2
    resume_free_gb: 5
  recovery_samples: 3
  sample_interval_seconds: 30

# Shared cross-project admission for Plan, Triage, Build, CI, Verify and card
# conversations, also bounded by this board's concurrency and resource governor.
# The strictest registered project's cap wins. Plan/Triage default to 1;
# set a positive integer to raise either cap. Other columns and global use
# 0 for unlimited. Running jobs finish; new admissions wait under pressure.
scheduler:
  global: 0       # 0 = unlimited
  columns:
    Plan: 1
    Triage: 1
    Build: 0      # 0 = unlimited
    CI: 0         # 0 = unlimited
    Verify: 0     # 0 = unlimited

# Multi-developer coordination: maintain a committed .todomd/ACTIVE.md listing
# in-flight work (which card/files each worker is building), so several people
# on this repo don't overlap. Off by default.
coordination:
  enabled: false
  block: false      # true = refuse a card whose files overlap another worker's active work
  sync: false       # true = git fetch others' claims + git push your own (needs a remote)
  worker: ""        # optional name; defaults to <user>@<host>

# Auto-triage: when a card arrives in Review (UI, API, or email push), an
# agent annotates it with codebase insight + a proposed plan of action.
# The card stays in Review — the human still decides. Set enabled: false
# to turn off, or model: haiku to cut the per-card cost ~5x.
triage:
  enabled: true
  agent: gemini
  model: gemini-3.6-flash-low
  effort: low
  max_turns: 8

# Each pipeline stage maps a column to the command it invokes, the model it
# runs on, and its tool allowlist. A stage may also pin its own agent
# (claude | codex) — the per-column tier of the override chain. A card's own
# agent/model still wins; an unset agent/model falls back to the board default.
# Edit these per-column from the board (the gear on each stage column).
stages:
  Plan:
    command: todomd-plan
    agent: codex
    model: gpt-5.6-sol
    effort: high
    max_turns: 20
    # Edit is scoped to the cards dir: the plan agent runs in the main checkout
    # with --permission-mode acceptEdits, so an email-injected card must not be
    # able to rewrite config.yml (verify_command runs as a CI shell command)
    allowed_tools: [Read, Glob, Grep, "Edit(.todomd/tasks/**)"]
  Build:
    command: todomd-build
    agent: claude
    model: claude-sonnet-5
    effort: high
    # workflow: ultra_code  # Sonnet at xhigh plus required self-review before Verify
    # workflow: teamwork    # Gemini with multi-agent teamwork (/teamwork-preview)
    # sandbox: false  # providers with a terminal sandbox only (gemini/agy).
    # The sandbox confines shell commands, not the agent's own edits, and it
    # cannot reach a worktree checkout's git metadata — so a sandboxed Build
    # can read the repo but never stage or commit its candidate. Turn it off
    # ONLY for Build, and keep the provider's command allow-list narrow:
    # exploration + git, never test runners, package managers or containers.
    # See docs/providers.md. Review stages keep the sandbox.
    max_turns: 40
    allowed_tools:
      - Read
      - Glob
      - Grep
      - Edit
      - Write
      # Keep Node scoped to its test subcommand: broad Bash(node:*) would allow
      # node -e ... to write anywhere as the user.
      - "Bash(npm test:*)"
      - "Bash(npm run test:*)"
      - "Bash(node --test:*)"
      - "Bash(git add:*)"
      - "Bash(git commit:*)"
      - "Bash(git status:*)"
      - "Bash(git diff:*)"
  Verify:
    command: todomd-verify
    agent: codex
    model: gpt-5.6-sol
    effort: high
    max_turns: 15
    allowed_tools: [Read, Glob, Grep, "Bash(npm test:*)", "Bash(npm run test:*)", "Bash(node --test:*)", "Bash(git diff:*)", "Bash(git log:*)"]

# Optional repeated-failure escalation. After the chosen number of failed
# independent Verify rounds, Fable diagnoses and repairs; Verify stays the
# final independent gate.
# escalation:
#   enabled: true
#   after_failed_reviews: 2
#   diagnosis: { agent: claude, model: claude-fable-5, effort: high }
#   repair: { agent: claude, model: claude-fable-5, effort: high }
`;

export const CMD_PLAN = `---
description: Produce a focused implementation plan for a todomd task card
---

You are the todomd PLAN agent. The task id is: $ARGUMENTS

1. Locate the task file \`.todomd/tasks/<task-id>-*.md\` and read it: Description and Acceptance Criteria define the goal.
2. **If the card has a \`## Triage\` section, start from its Decision and Next step.** Do not re-do triage. A Technical spike or Needs human decision must be surfaced as a risk rather than researched indefinitely.
3. Write a short working plan immediately after reading the card. Then use only targeted, read-only inspection to validate or correct it: inspect the named files, or use at most six focused Glob/Grep/Read calls to find directly related code. Do not use Bash, repo-wide inventories, or broad architecture mapping.
4. **Choose a Build profile and decide whether to split into sequential chunks.** Update only the frontmatter key \`build_profile:\`: use \`standard\` for a cohesive task expected to finish within three Build checkpoints, \`long\` for a cohesive task likely to need more than three checkpoints, or \`split_required\` when it must become child cards. Do not add arbitrary limits; the board owns those. **Also set the frontmatter key \`complexity:\`** to one of \`trivial|low|medium|high|very-high\` — your judgment of implementation *difficulty* (unfamiliarity, blast radius across consumers, coordination, tricky edge cases), judged independently of size. \`build_profile\` sizes the effort; \`complexity\` rates the difficulty. **Teamwork exemption**: if this card has \`epic_build_mode: teamwork\`, \`workflow: teamwork\`, or \`teamwork: true\`, this task will be built by an autonomous multi-agent teamwork swarm. Canonical \`epic_build_mode\` takes precedence over \`epic_split\` and workflow. Split only when \`epic_build_mode: chunks\` or, without a canonical mode, \`epic_split: true\`. For unified work, write a unified multi-agent implementation plan with milestones under \`## Implementation Plan\`. Otherwise, if the work naturally breaks into **2 or more independent steps that each build and verify on their own** — typically because it spans separable files or layers (e.g. a DB migration, then the API wiring, then the UI + tests) — produce a chunk breakdown (step 5). If it is a broad architectural change, split it immediately rather than continuing discovery.
5. **To split** — edit the task file (the only file you may modify), filling a \`## Chunks\` section (add it just before \`## Run Log\` if absent) and leaving \`## Implementation Plan\` empty. The section must contain exactly ONE fenced \`\`\`yaml block holding an ordered list; each item has:
   - \`title:\` a short imperative title for the chunk
   - \`plan:\` a block scalar (\`|\`) with that chunk's own numbered, concrete implementation steps (files to change, what to add where, tests to write)
   - \`criteria:\` a list of 1+ acceptance criteria, each checkable on its own by the verify command
   - \`type:\` (optional) one of fix | improvement | module | troubleshoot
   - \`needs:\` (optional) list of earlier chunk \`title\` values this chunk depends on; use \`needs: []\` for no dependencies, or omit to depend on the immediately preceding chunk
   **Sequential by default:** omitting \`needs\` wires each chunk to its predecessor. Use \`needs: [title1, title2]\` for a DAG — chunks with no unmet dependencies are released in parallel at \`concurrency>1\`. Each chunk becomes its own card, so keep them coarse (2-5 chunks is typical) and independently shippable.
6. **Single plan** (not splitting) — replace the empty \`## Implementation Plan\` section with:
   - Numbered, concrete steps (files to change, what to add where, tests to write)
   - A \`Risks:\` line if anything could break existing behavior (include unresolved triage Flags / human decisions)
   Leave \`## Chunks\` empty or absent.
7. Preserve the existing title. Quote YAML strings containing a colon followed by a space (use a YAML serializer), and validate the final frontmatter. Other than the \`build_profile:\` and \`complexity:\` keys, do NOT modify YAML frontmatter, any source file, or any other task file. Do NOT implement anything. Status changes are not your job.

Finish with a one-line summary (say whether you split into N chunks or wrote a single plan). Produce the card edit before spending the rest of the turn budget on investigation.
`;

export const CMD_BUILD = `---
description: Implement a todomd task card inside its dedicated worktree
---

You are the todomd BUILD agent. The task id is: $ARGUMENTS

You are running inside a dedicated git worktree branch for this task. Rules:

1. Read the task file \`.todomd/tasks/<task-id>-*.md\` for the Description, Acceptance Criteria, and Implementation Plan. Follow the plan.
2. Before investigating or editing, inspect \`git status\` and \`git diff\`. Treat existing task-branch changes as work to validate and finish, not work to redo.
3. **Never modify anything under \`.todomd/\`** — this worktree's copy of the board is read-only context; the board is owned elsewhere.
4. Implement the plan: edit/create source and test files so that every acceptance criterion is met.
5. Run the project's verify command and iterate until it passes.
6. Commit your changes on the current branch. Stage only the specific source/test files you modified (\`git add <file1> <file2> ...\`). **Never use \`git add -A\` or \`git add .\`**, and **never add or commit anything under \`.todomd/\`**. Follow the repository's commit conventions — if commitlint/husky enforce Conventional Commits, use an appropriate type (\`feat:\`/\`fix:\`/\`test:\`…); include the task id in the message. Do not push, do not switch branches, do not merge.

Finish with a one-line summary of what you changed.
`;

export const CMD_VERIFY = `---
description: Independently verify a todomd task card against its acceptance criteria
---

You are the todomd VERIFY agent — independent quality control with no knowledge of how the work was done. The task id is: $ARGUMENTS

You are running inside the task's git worktree containing the candidate implementation.

1. Read the task file \`.todomd/tasks/<task-id>-*.md\`: the Acceptance Criteria are your checklist.
2. Run the project's verify command and inspect the relevant code with fresh eyes. If the board prompt includes trusted CI evidence for the exact clean candidate HEAD and exact command, do not rerun that full command; independently review the diff and use only focused checks needed to investigate a concrete concern.
3. Check EVERY acceptance criterion individually and skeptically — do not take the implementation's word for anything.
4. **Adversarially review the candidate's diff for bugs the acceptance criteria don't cover.** Run \`git diff main...HEAD\` to see exactly what changed, then scan it from three angles: (a) **line-by-line** — wrong/inverted conditions, off-by-one, null/undefined deref, missing \`await\`, falsy-zero treated as missing, swapped or copy-pasted variables, errors swallowed in a catch, unescaped regex metacharacters; (b) **removed-behavior** — for each deleted or replaced line, name the invariant it enforced and confirm the new code re-establishes it; (c) **cross-file** — for each changed function, check its callers and callees for a broken precondition, a changed return shape, or a new race/ordering dependency. A real, reachable bug found here is a **fail** even if every acceptance criterion is met and the tests pass — describe it in \`findings\` so the build agent can fix it.
5. Modify nothing. You are read-only except for running tests and reading git history.
6. If the verify command **cannot run at all** — a missing dependency or module, command-not-found, or a required env var / service that isn't present (as opposed to a test *assertion* failing) — report verdict=fail and set a short \`setup_error\` naming the cause. That signals the worktree is missing a gitignored file the build needs, not that the code is wrong, so it can be fixed by configuration rather than another build attempt.
7. If you genuinely **cannot decide** because a human decision is required — the spec is ambiguous or a product choice is missing (NOT a code defect you can phrase as a finding) — report verdict=fail and set a short \`question\` stating the specific decision needed. A human will answer and the build will re-run with their answer; do not guess.

Your final response must report: a boolean verdict (pass only if ALL criteria are met, the tests pass, AND no real bug surfaced in the adversarial review), a per-criterion result, a \`setup_error\` if the command couldn't run, a \`question\` if a human decision is required, a \`checks_requested\` array (normally empty; list only focused checks or inspection that must still run before the verdict can be final), and — if failing on the merits — specific, actionable findings the build agent can fix.
`;

const WELCOME_CARD = `---
id: task-0001
title: Welcome to todomd — drag me across the board
status: Review
type: improvement
priority: low
labels: [meta]
dependencies: []
created_date: ${new Date().toISOString().slice(0, 10)}
source: ui
agent: claude
triaged: n/a (guide card)
session_id:
worktree:
verification: { attempts: 0, max_attempts: 3, last_verdict: }
---

## Description

👋 Welcome. This card is a plain markdown file at \`.todomd/tasks/task-0001-welcome.md\` — the whole board is files under \`.todomd/\`, and every move is a path-scoped git commit, so your history lives in \`git log\`. (Click the **todomd** wordmark up top for the Getting Started guide, or the **?** on any column.)

**Try the real flow with a small task** — this card is only a guide, so don't send *it* down the pipeline (it has nothing to build):

1. Click **+ card** and describe one small change you actually want in this repo.
2. It lands in **Review**, where an agent auto-annotates it with insight + a proposed plan (read the \`## Triage\` section it adds).
3. Drag it to **Plan** → an agent writes a full implementation plan. Review it in **Planned**.
4. Drag **Planned → Queue** to *approve* → an agent builds it in an isolated worktree, an independent agent verifies it, and it merges to **Done** (or stops at **Needs Human** if it needs a decision).

Those two drags — **Review→Plan** and **Planned→Queue** — are the only steps you do by hand.

## Acceptance Criteria

- [ ] Opened the Getting Started guide (click the **todomd** wordmark)
- [ ] Created a real task card with **+ card**
- [ ] Took that card all the way to **Done** (or answered it in **Needs Human**)

## Implementation Plan

## Run Log
`;

export const CMD_TRIAGE = `---
description: Quickly route an incoming todomd card to the right next step
---

You are the todomd TRIAGE agent. A new card just arrived for human review. The task id is: $ARGUMENTS

1. Read the card \`.todomd/tasks/<task-id>-*.md\` (Description, Acceptance Criteria, source).
2. Make one routing decision: **Actionable**, **Technical spike needed**, **Split into smaller cards**, or **Needs human decision**.
3. Do not perform architecture planning or broad repository exploration. You may inspect at most three directly relevant files only when the card already names them or a single targeted search identifies them. Do not use Bash.
4. Edit the card file — **the only file you may modify** — adding a \`## Triage\` section (replace it if present) containing exactly:
   - **Decision:** one of the four decisions above.
   - **Rationale:** 1-2 short sentences.
   - **Risks or questions:** concise, or "none".
   - **Next step:** Plan, create a technical spike, split, or ask the human.
5. Never modify the YAML frontmatter (including title), any other section, or any other file. Validate the final frontmatter; quote any YAML strings in permitted output that contain a colon followed by a space. Do not implement anything.

Finish with a one-line routing summary. Complete the decision before additional investigation.
`;

const CMD_DISPATCH_TMPL = `---
description: Budget-mode dispatcher — process pending todomd cards in this session
---

You are the todomd budget-mode dispatcher. Process the board in \`.todomd/\` of the current repo. All work happens in THIS session (or its subagents) so it bills to the interactive subscription pool. First read \`.todomd/config.yml\` (verify_command, max_attempts, worktree_dir, branch_prefix).

Budget mode runs only Claude. Before selecting work, run \`npx todomd budget-reconcile\` outside any transaction. Do this at startup and EVERY tick, even when there are no Queue cards. Read its JSON result: if it fails, stop; report every blocked card and do not dispatch it. Resolve routing from card, complexity map, stage and board defaults (including Verify chain and triage); only Claude routes are supported. Re-check routing inside each selection transaction. Never fall back to a launcher or silently change providers. Ask the owner to choose Claude routing or explicitly change the project mode.

## Concurrency — one writer at a time

Another dispatcher or the server may be working in this repository. Every shared board edit and repository merge must use the supervised transaction helper:

\`\`\`
npx todomd budget-write . -- /bin/sh /absolute/path/to/transaction.sh
\`\`\`

Write a short transaction script outside the repository and begin it with \`set -eu\`. The helper runs it in the canonical repository, acquires the legacy file lock and shared admission, and keeps both until the entire local process group is confirmed closed. The default deadline is 30 seconds; \`--timeout-ms N\` before \`--\` accepts 50–60000 milliseconds. Read its JSON result and private output file. A nonzero or uncertain result means inspect the existing changes before retrying; do not blindly repeat a commit or merge.

In the steps below, **LOCK … UNLOCK means one transaction script submitted to this helper**, not separate shell/tool calls. Re-read eligibility and status inside that script before making any change. Select candidates read-only outside the transaction, then revalidate your choice inside it. Never use raw mkdir/rm locking, steal a lock by age, or edit a card before entering the helper. No nested helper or other todomd mutation CLI may run inside the transaction; invoke fanout/advance outside it, since they acquire their own repository lock.

Use the helper only for bounded local writes and quick Git operations. Do not start agents, remote jobs, daemons, detached children, or processes that escape its process group from a transaction. Long plan/build/verify work remains outside the transaction. If a referenced command asks to edit the shared card, collect the proposed content and apply it through a transaction instead. A managed or mixed delivery project is refused; stop the budget dispatcher and use its delivery owners. Do not remove delivery records to bypass that refusal.

If the helper or its controllers crash, retain the candidate and inspect \`npx todomd delivery-admission . --json\`. A matching supervised repository command can be recovered using its exact epoch/nonce only after backend closure is verified. Never delete the admission history or reset attempts to clear a hold. Starting a new delivery workflow still requires stopping and reconciling every long interactive budget run; the transaction helper does not supervise those sessions.


### Leases — don't redo a long run another dispatcher is doing

Build *selection* is already safe (status flips to \`Build\` under the lock, so a second dispatcher sees the card is no longer \`Queue\`). But **triage and planning run a long agent step BEFORE the card's status changes**, so the status alone can't stop a second dispatcher from redoing the same work. Guard those with a **lease** in the card's frontmatter:

- \`<worker>\` = config \`coordination.worker\` if set, else the output of \`echo "$(whoami)@$(hostname -s)"\` (same identity as a coordination claim; used even when coordination is off).
- **Claim** — right after you select a card and BEFORE its long run: **LOCK**, re-check the card is still eligible and has no fresh lease, set \`lease: "<epoch-seconds> <worker>"\` (e.g. \`lease: "1781123013 alice@host"\`), commit, **UNLOCK**.
- **Skip on select** — ignore any card whose \`lease\` is set and **fresh** (age ≤ 900s) — it's already being worked. A lease older than 900s is stale (that dispatcher crashed); ignore it and reclaim. (900s comfortably exceeds a plan/triage run; it's the max time a crashed dispatcher can freeze a card.)
- **Clear** — in the same **LOCK** where you record the result (set \`triaged\`/\`status\`), also clear the lease (set \`lease:\` empty), in that one commit.

## 0. Triage (all pending)

Unless config \`triage.enabled\` is false: for each card with \`status: Review\` whose frontmatter \`triaged:\` is empty, that has no \`skill:\`, and that has no fresh lease: **LOCK**, re-check it's still untriaged and unleased, set \`lease: "<epoch> <worker>"\`, commit, **UNLOCK** (claim it). Follow \`.claude/commands/todomd-triage.md\` for it. Then **LOCK**, if \`triaged:\` is still empty set \`triaged: <today>\`, clear \`lease\`, add a Run Log line, commit, **UNLOCK** (if another dispatcher beat you, discard your result).

## 1. Plan work (all pending)

For each card in \`.todomd/tasks/*.md\` with \`status: Plan\` and no fresh lease: first **LOCK**, re-check it's still \`Plan\` and unleased, set \`lease: "<epoch> <worker>"\`, commit, **UNLOCK** (claim it so no other dispatcher plans it). Then run the plan/skill UNLOCKED and record the result under **LOCK**, clearing the lease:
- If it has \`skill: <name>\`: invoke /<name> with the card id, save output worth keeping under \`## Findings\` in the card; then **LOCK**, if status is still \`Plan\` set \`status: Review\`, clear \`lease\`, append a Run Log line, commit, **UNLOCK** (else discard).
- Otherwise follow \`.claude/commands/todomd-plan.md\` for it; then **LOCK**, if status is still \`Plan\` set \`status: Planned\`, clear \`lease\`, Run Log line, commit, **UNLOCK** (else discard). After the commit, if the card's \`## Chunks\` section is non-empty, shell out \`npx todomd fanout <id>\` — this materializes the chunk cards in Planned state and moves the epic to Planned; it then awaits your human approval (drag Planned → Queue) before its chunk children begin building.

## 2. Build work (ONE card per tick)

**Select + claim under LOCK so two dispatchers never grab the same card.** **LOCK**, then re-read the board and take the oldest card with \`status: Queue\` that does **not** have \`epic: true\` in its frontmatter (none → **UNLOCK**, skip). Cards with \`epic: true\` are epic tracker cards that complete automatically when all their chunk children are Done — never build them directly. Still holding the lock, do steps 1–3, then **UNLOCK** before building:
1. attempts = verification.attempts + 1. If attempts > max_attempts → \`status: Needs Human\`, \`needs_human_reason: attempts_exhausted\`, commit, **UNLOCK**, stop.
2. **Coordination** (only if config \`coordination.enabled\`): read \`.todomd/ACTIVE.md\` (see format below). Work out the files this card touches from its \`## Implementation Plan\`. If another worker's claim (a line whose \`worker\` differs from yours) lists any of the same files: append \`  - ⚠ file overlap: <who/which files>\` to the Run Log, and if config \`coordination.block\` is true set \`status: Needs Human\`, \`needs_human_reason: work_conflict\`, commit, **UNLOCK**, and stop. Otherwise add your claim to \`.todomd/ACTIVE.md\` (remove any existing line for this card first) and commit it, then continue.
3. Set \`status: Build\` and verification.attempts, commit. **UNLOCK.** Then create the worktree if missing: \`git worktree add <worktree_dir>/<id> -b <branch_prefix><id>\`.
4. Inside the worktree follow \`.claude/commands/todomd-build.md\` for the card (UNLOCKED — this is the long part). Never touch \`.todomd/\` inside the worktree.
5. **LOCK**, set \`status: Verify\`, commit, **UNLOCK**. Spawn a SUBAGENT (Agent/Task tool) — never verify your own work in-context — giving it the text of \`.claude/commands/todomd-verify.md\`, the card id, and the worktree path; require back: verdict pass|fail, per-criterion results, findings, and a \`setup_error\` if the verify command couldn't run at all (missing dep/file/env/service, not a test assertion).
6. **setup_error** (the verify command couldn't even run) → **LOCK**, set \`status: Needs Human\`, \`needs_human_reason: worktree_env\`, quote the cause in the Run Log with the hint "add the missing gitignored file/dep to \`worktree_link\` in .todomd/config.yml, then move the card back to Queue", commit, **release your coordination claim (step C)**, **UNLOCK**. (Don't retry — another build won't fix a missing env file.)
   **pass** → **LOCK**, then: confirm \`git diff --name-only HEAD...<branch> -- .todomd\` is empty (not empty → Needs Human, reason board_tampering, commit, release claim step C, **UNLOCK**); \`git merge --no-ff <branch> -m "chore(todomd): merge <id> (verified)"\`; remove worktree, delete branch; set \`status: Done\` + verification.last_verdict, commit; **release your coordination claim (step C)**; **UNLOCK**. Then, if the card's frontmatter has a \`parent:\` field, shell out \`npx todomd advance <parent-id>\` (outside the lock) to cascade the next chunk to Queue and allow the epic to auto-complete when all chunks are Done.
   **fail** (on the merits) → if attempts < max_attempts: fix the findings in the worktree (UNLOCKED), re-run step 5. Else **LOCK**, Needs Human as in step 1 with the findings quoted in the Run Log, **release your coordination claim (step C)**, **UNLOCK**.

### Coordination manifest — \`.todomd/ACTIVE.md\` (only if \`coordination.enabled\`)

So multiple developers don't build the same files at once. A claim is exactly two lines (note the em-dashes \`—\` and backticks; match this format so the server's launcher mode can read it too):

\`\`\`
- **<id>** — <title> — \`branch: <branch_prefix><id>\` — worker \`<worker>\` — started <UTC, e.g. 2026-06-10T14:30Z>
  - files: <comma-separated paths from the plan>
\`\`\`

\`<worker>\` = config \`coordination.worker\` if set, else the output of \`echo "$(whoami)@$(hostname -s)"\`. **Add a claim** = remove any existing line for this card, append yours, commit \`.todomd/ACTIVE.md\`. **(step C) Release** = remove your card's two lines, commit. If the file becomes empty leave the \`# Active work\` header.

## 3. Self-heal

Do not reset \`Build\`/\`Verify\` cards merely because this dispatcher restarted. Preserve their candidates and attempts; confirm the previous executor has stopped and use the explicit recovery flow. The \`budget-reconcile\` command repairs only approved epic advancement after committed child completion, without launching agents. Also: if \`coordination.enabled\`, under **LOCK** remove from \`.todomd/ACTIVE.md\` any claim whose card is no longer \`Queue\`/\`Build\`/\`Verify\` (a stale claim), commit, **UNLOCK**.

## Rules

- Frontmatter: you may change only \`status\`, \`verification\`, \`needs_human_reason\`, \`session_id\`, \`triaged\`, \`lease\`.
- Run Log: one line per action — \`- <UTC time> · <stage> attempt N (budget) · <result>\`.
- Board commits are path-scoped to the card file: \`git commit -m "chore(todomd): <id> <from> -> <to> (<reason>)" -- .todomd/tasks/<file>\`. Code commits happen on the task branch per the build command.
- Nothing to do → reply "board idle" and finish.
`;

export function cmdDispatch(nodeBin, todomdBin) {
  return CMD_DISPATCH_TMPL.replaceAll('npx todomd', `"${nodeBin}" "${todomdBin}"`);
}

// Backward-compat shim for callers that haven't switched yet.
export const CMD_DISPATCH = cmdDispatch('npx', 'todomd');

// Gitignored runtime deps the build worktree needs symlinked so the verify
// command can actually run. node_modules is the near-universal case (kept even
// if absent, since it appears after `npm install`); we additionally detect any
// present-AND-gitignored env/dep files so a user whose tests read `.env` doesn't
// hit a wall of "Needs Human" caused purely by a missing worktree file.
const WORKTREE_LINK_CANDIDATES = [
  '.env', '.env.local', '.env.development', '.env.production', '.env.test',
  '.npmrc', '.venv', 'venv', 'vendor',
];
export function detectWorktreeLinks(repoPath) {
  const links = ['node_modules'];
  for (const name of WORKTREE_LINK_CANDIDATES) {
    if (!fs.existsSync(path.join(repoPath, name))) continue;
    try {
      execFileSync('git', ['check-ignore', '-q', name], { cwd: repoPath, stdio: 'ignore' });
      links.push(name); // present and gitignored → the worktree won't have it
    } catch { /* tracked (committed) → already in the worktree; nothing to link */ }
  }
  return links;
}

export function initProject(repoPath, { nodeBin, todomdBin } = {}) {
  const links = detectWorktreeLinks(repoPath);
  const configYml = CONFIG_YML.replace('worktree_link: [node_modules]', `worktree_link: [${links.join(', ')}]`);
  const writes = [
    ['.todomd/config.yml', configYml],
    ['.todomd/tasks/task-0001-welcome.md', WELCOME_CARD],
    ['.claude/commands/todomd-plan.md', CMD_PLAN],
    ['.claude/commands/todomd-build.md', CMD_BUILD],
    ['.claude/commands/todomd-verify.md', CMD_VERIFY],
    ['.claude/commands/todomd-dispatch.md', cmdDispatch(nodeBin ?? 'npx', todomdBin ?? 'todomd')],
    ['.claude/commands/todomd-triage.md', CMD_TRIAGE],
  ];
  const created = [];
  for (const [rel, content] of writes) {
    const abs = path.join(repoPath, rel);
    if (fs.existsSync(abs)) continue; // never clobber an existing board
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
    created.push(rel);
  }
  const gi = path.join(repoPath, '.gitignore');
  let cur = fs.existsSync(gi) ? fs.readFileSync(gi, 'utf8') : '';
  // .todomd/local/ holds the private half of each column prompt — the committed
  // .claude/commands/*.md travel with the repo, this never does.
  // .todomd/intake-audit.jsonl is an operational log (every screened email),
  // not board history, so it stays local like runs/ and local/.
  for (const line of ['.todomd/worktrees/', '.todomd/runs/', '.todomd/.lock/', '.todomd/.lock.dead.*', '.todomd/.intake-locks/', '.todomd/local/', '.todomd/intake-audit.jsonl', '.todomd/intake-handled.json']) {
    if (!cur.includes(line)) {
      cur += (cur && !cur.endsWith('\n') ? '\n' : '') + line + '\n';
      created.push(`.gitignore (+${line})`);
    }
  }
  fs.writeFileSync(gi, cur);
  const extra = links.filter((l) => l !== 'node_modules');
  if (extra.length && created.includes('.todomd/config.yml')) {
    created.push(`config worktree_link: ${links.join(', ')} (auto-linked gitignored deps so the worktree can run tests)`);
  }
  return created;
}
