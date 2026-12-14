// Pack-local unit tests for swarm-pack plan parsing and retry transitions.
// The canonical suite is superswarm's (docs/testing.md); these cover the
// superswarm#8 secondary fixes (#2 retry widening, #5 line-quoting errors)
// without needing the engine checkout. A minimal engine-API stub and an
// in-memory SQLite store stand in for superswarm at load time.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';

/** @param {string} pattern @param {string} value */
const globToRe = (pattern, value) => {
  const re = pattern
    .split('**')
    .map((part) =>
      part
        .split('*')
        .map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\?/g, '[^/]'))
        .join('[^/]*'),
    )
    .join('.*');
  return new RegExp(`^${re}$`).test(value);
};
const globMatches = (pattern, value) => globToRe(pattern, value);
const globsOverlap = (a, b) =>
  globMatches(a, b) ||
  globMatches(b, a) ||
  a
    .replace(/\/\*\*$/, '')
    .split('/')
    .every((p, i) => b.split('/')[i] === p || globMatches(p, b.split('/')[i] ?? '')) === false
    ? globMatches(a, b) || globMatches(b, a)
    : true;

let seq = 0;
const newId = (prefix) => `${prefix}_test${++seq}`;
const emit = (store, at, runId, entity, entityId, type, payload) =>
  store.run(
    'INSERT INTO events (run_id, entity, entity_id, type, payload, at) VALUES (?, ?, ?, ?, ?, ?)',
    runId,
    entity,
    entityId,
    type,
    payload === undefined ? null : JSON.stringify(payload),
    at,
  );
const updater = (table) => (store, at, id, fields) => {
  const keys = Object.keys(fields);
  store.run(
    `UPDATE ${table} SET ${keys.map((k) => `${k} = ?`).join(', ')}, updated_at = ? WHERE id = ?`,
    ...keys.map((k) => fields[k] ?? null),
    at,
    id,
  );
};
globalThis[Symbol.for('superswarm.engine-api')] = {
  ENGINE_API: 1,
  globMatches,
  globsOverlap,
  newId,
  emit,
  updater,
  setRun: updater('runs'),
  getRun: (store, id) => store.get('SELECT * FROM runs WHERE id = ?', id),
  budgetUse: () => null,
  formatUsd: (n) => `$${n}`,
  readJob: (row) => row && { ...row, input: JSON.parse(row.input_json) },
  insertJob: (
    store,
    at,
    { runId, epicId = null, taskId = null, kind, agent, priority = 0, input = {} },
  ) => {
    const id = newId('job');
    store.run(
      `INSERT INTO jobs (id, run_id, epic_id, task_id, kind, agent, status, priority, input_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 'READY', ?, ?, ?, ?)`,
      id,
      runId,
      epicId,
      taskId,
      kind,
      agent,
      priority,
      JSON.stringify(input),
      at,
      at,
    );
    emit(store, at, runId, 'JOB', id, 'CREATED', { kind, taskId });
    return id;
  },
};

const { parsePlan } = await import('../../swarm-pack/plan.js');
const { parseRunPlan, checkEpicPlan } = await import('../../swarm-pack/run-plan.js');
const { retryEntity } = await import('../../swarm-pack/transitions.js');

const SCHEMA = `
CREATE TABLE runs (id TEXT PRIMARY KEY, plan_path TEXT, base_sha TEXT, run_branch TEXT,
  status TEXT, reason TEXT, budget_json TEXT DEFAULT '{}', spent_micros INTEGER DEFAULT 0,
  spent_tokens INTEGER DEFAULT 0, pending_contract TEXT, options_json TEXT DEFAULT '{}',
  created_at INTEGER DEFAULT 0, updated_at INTEGER DEFAULT 0);
CREATE TABLE epics (id TEXT PRIMARY KEY, run_id TEXT, slug TEXT, title TEXT, branch TEXT,
  fork_sha TEXT, tip_sha TEXT, final_head TEXT, final_findings TEXT, status TEXT, reason TEXT,
  goal TEXT DEFAULT '', write_globs TEXT DEFAULT '[]', verify_cmd TEXT, plan_path TEXT,
  priority INTEGER DEFAULT 1, run_sha TEXT, integrated_at INTEGER, updated_at INTEGER DEFAULT 0);
CREATE TABLE epic_deps (epic_id TEXT, depends_on_epic_id TEXT);
CREATE TABLE contracts (run_id TEXT, glob TEXT);
CREATE TABLE tasks (id TEXT PRIMARY KEY, run_id TEXT, epic_id TEXT, n INTEGER, title TEXT,
  brief TEXT, write_globs TEXT DEFAULT '[]', read_globs TEXT DEFAULT '[]', verify_cmd TEXT,
  priority INTEGER DEFAULT 0, status TEXT, reason TEXT, fix_round INTEGER DEFAULT 0,
  adjudications INTEGER DEFAULT 0, fork_sha TEXT, head_sha TEXT, agent_session TEXT,
  agent_node TEXT, report TEXT, findings TEXT, queued_at INTEGER, updated_at INTEGER DEFAULT 0);
CREATE TABLE task_deps (task_id TEXT, depends_on_task_id TEXT);
CREATE TABLE jobs (id TEXT PRIMARY KEY, run_id TEXT, epic_id TEXT, task_id TEXT, kind TEXT,
  agent TEXT, status TEXT, priority INTEGER DEFAULT 0, input_json TEXT DEFAULT '{}',
  output_json TEXT, lease_node TEXT, lease_epoch INTEGER DEFAULT 0, lease_expires_at INTEGER,
  deadline_at INTEGER, infra_retries INTEGER DEFAULT 0, result_ref TEXT,
  created_at INTEGER DEFAULT 0, updated_at INTEGER DEFAULT 0);
CREATE TABLE events (seq INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT, entity TEXT,
  entity_id TEXT, type TEXT, payload TEXT, at INTEGER);
`;

const makeStore = () => {
  const db = new DatabaseSync(':memory:');
  db.exec(SCHEMA);
  const store = {
    get: (sql, ...a) => db.prepare(sql).get(...a),
    all: (sql, ...a) => db.prepare(sql).all(...a),
    run: (sql, ...a) => db.prepare(sql).run(...a),
    tx: (fn) => {
      db.exec('BEGIN');
      try {
        const r = fn();
        db.exec('COMMIT');
        return r;
      } catch (e) {
        db.exec('ROLLBACK');
        throw e;
      }
    },
  };
  store.run(
    "INSERT INTO runs (id, plan_path, status, options_json) VALUES ('run1', 'plan.md', 'EXECUTING', '{}')",
  );
  return store;
};

const seedEpic = (store, { slug = 'core', status = 'EXECUTING', id = 'epic1' } = {}) =>
  store.run(
    `INSERT INTO epics (id, run_id, slug, title, branch, fork_sha, tip_sha, status, write_globs, goal)
     VALUES (?, 'run1', ?, 'Core', 'br', 'sha0', 'sha0', ?, '["src/**"]', 'goal')`,
    id,
    slug,
    status,
  ) || id;

const seedTask = (
  store,
  { id, n, status, epicId = 'epic1', fixRound = 0, adjudications = 0, deps = [] },
) => {
  store.run(
    `INSERT INTO tasks (id, run_id, epic_id, n, title, brief, write_globs, priority, status, fix_round, adjudications, fork_sha, head_sha, agent_session, report, findings)
     VALUES (?, 'run1', ?, ?, ?, 'brief', '["src/a.js"]', 10, ?, ?, ?, 'fork1', 'head1', 'ses1', 'rep', 'find')`,
    id,
    epicId,
    n,
    `Task ${n}`,
    status,
    fixRound,
    adjudications,
  );
  for (const d of deps) store.run('INSERT INTO task_deps VALUES (?, ?)', id, d);
  return id;
};

const seedJob = (store, { id, kind = 'FIX', status = 'READY', taskId = null, epicId = 'epic1' }) =>
  store.run(
    `INSERT INTO jobs (id, run_id, epic_id, task_id, kind, agent, status, input_json) VALUES (?, 'run1', ?, ?, ?, 'agent', ?, '{}')`,
    id,
    epicId,
    taskId,
    kind,
    status,
  );

const taskRow = (store, id) => store.get('SELECT * FROM tasks WHERE id = ?', id);
const epicRow = (store, id) => store.get('SELECT * FROM epics WHERE id = ?', id);
const jobsOf = (store, taskId) =>
  store.all('SELECT * FROM jobs WHERE task_id = ? ORDER BY id', taskId);

// ---------------------------------------------------------------- retry (#2)

test('retry requeues a stalled FIXING task with no leased job', () => {
  const store = makeStore();
  seedEpic(store);
  seedTask(store, { id: 't1', n: 1, status: 'FIXING', fixRound: 2, adjudications: 1 });
  seedJob(store, { id: 'j1', taskId: 't1' });
  assert.deepEqual(retryEntity(store, 100, 't1'), { kind: 'task', n: 1 });
  const t = taskRow(store, 't1');
  assert.equal(t.status, 'READY');
  assert.equal(t.fix_round, 0, 'fix rounds reset for the clean re-run');
  assert.equal(t.adjudications, 1, 'adjudication counter preserved for non-escalated retry');
  assert.equal(t.fork_sha, null);
  assert.equal(t.head_sha, null);
  assert.equal(t.report, null);
  assert.equal(store.get("SELECT status FROM jobs WHERE id = 'j1'").status, 'CANCELLED');
  const fresh = jobsOf(store, 't1').filter((j) => j.status === 'READY');
  assert.equal(fresh.length, 1);
  assert.equal(fresh[0].kind, 'IMPLEMENT');
});

test('retry of a BLOCKED task with unmerged deps re-blocks it, inserting no job', () => {
  const store = makeStore();
  seedEpic(store);
  seedTask(store, { id: 't1', n: 1, status: 'BLOCKED', deps: ['t0'] });
  seedTask(store, { id: 't0', n: 0, status: 'IMPLEMENTING' });
  seedJob(store, { id: 'j1', kind: 'IMPLEMENT', status: 'READY', taskId: 't1' });
  assert.deepEqual(retryEntity(store, 100, 't1'), { kind: 'task', n: 1 });
  const t = taskRow(store, 't1');
  assert.equal(t.status, 'BLOCKED', 'still waits for its dependency; no early start');
  assert.equal(t.head_sha, null);
  assert.equal(jobsOf(store, 't1').filter((j) => j.status === 'READY').length, 0);
});

test('retry refuses a task whose job is leased (actively running)', () => {
  const store = makeStore();
  seedEpic(store);
  seedTask(store, { id: 't1', n: 1, status: 'IMPLEMENTING' });
  seedJob(store, { id: 'j1', kind: 'IMPLEMENT', status: 'LEASED', taskId: 't1' });
  assert.throws(() => retryEntity(store, 100, 't1'), /LEASED|running/);
  assert.equal(taskRow(store, 't1').status, 'IMPLEMENTING');
});

test('retry refuses merged, queued-for-merge and cancelled tasks, naming the state', () => {
  for (const [status, pattern] of [
    ['MERGED', /MERGED/],
    ['CANCELLED', /CANCELLED/],
    ['QUEUED', /QUEUED.*merge|awaiting merge/i],
  ]) {
    const store = makeStore();
    seedEpic(store);
    seedTask(store, { id: 't1', n: 1, status });
    assert.throws(() => retryEntity(store, 100, 't1'), pattern);
    assert.equal(taskRow(store, 't1').status, status);
  }
});

test('retry of an escalated task still resets adjudications (existing policy)', () => {
  const store = makeStore();
  seedEpic(store);
  seedTask(store, { id: 't1', n: 1, status: 'ESCALATED', fixRound: 5, adjudications: 2 });
  retryEntity(store, 100, 't1');
  const t = taskRow(store, 't1');
  assert.equal(t.status, 'READY');
  assert.equal(t.adjudications, 0);
  assert.equal(t.fix_round, 0);
});

test('retry requeues a PLANNING epic with no leased job', () => {
  const store = makeStore();
  seedEpic(store, { status: 'PLANNING' });
  seedJob(store, { id: 'jp', kind: 'PLAN_EPIC', status: 'READY', taskId: null });
  assert.deepEqual(retryEntity(store, 100, 'epic1'), { kind: 'epic', replanned: true });
  assert.equal(epicRow(store, 'epic1').status, 'PLANNING');
  assert.equal(store.get("SELECT status FROM jobs WHERE id = 'jp'").status, 'CANCELLED');
  const fresh = store.all("SELECT * FROM jobs WHERE kind = 'PLAN_EPIC' AND status = 'READY'");
  assert.equal(fresh.length, 1);
});

test('retry of an EXECUTING epic restarts runnable tasks and re-blocks dependents', () => {
  const store = makeStore();
  seedEpic(store, { status: 'EXECUTING' });
  seedTask(store, { id: 't1', n: 1, status: 'FIXING', fixRound: 3 });
  seedTask(store, { id: 't2', n: 2, status: 'IMPLEMENTING', fixRound: 1, deps: ['t1'] });
  seedTask(store, { id: 't3', n: 3, status: 'MERGED' });
  seedJob(store, { id: 'j1', taskId: 't1' });
  seedJob(store, { id: 'j2', kind: 'IMPLEMENT', taskId: 't2' });
  assert.deepEqual(retryEntity(store, 100, 'epic1'), { kind: 'epic' });
  assert.equal(epicRow(store, 'epic1').status, 'EXECUTING');
  const t1 = taskRow(store, 't1');
  assert.equal(t1.status, 'READY');
  assert.equal(t1.fix_round, 0);
  assert.equal(jobsOf(store, 't1').filter((j) => j.status === 'READY').length, 1);
  const t2 = taskRow(store, 't2');
  assert.equal(t2.status, 'BLOCKED', 'dependent waits again, no job inserted');
  assert.equal(t2.fix_round, 0);
  assert.equal(t2.head_sha, null);
  assert.equal(jobsOf(store, 't2').filter((j) => j.status === 'READY').length, 0);
  assert.equal(taskRow(store, 't3').status, 'MERGED', 'merged work untouched');
});

test('epic retry refuses when a task awaits its approved contract change', () => {
  const store = makeStore();
  seedEpic(store, { status: 'EXECUTING' });
  seedTask(store, { id: 't1', n: 1, status: 'ESCALATED' });
  seedTask(store, { id: 't2', n: 2, status: 'FIXING', fixRound: 2 });
  store.run(
    'UPDATE runs SET pending_contract = ? WHERE id = ?',
    JSON.stringify({ jobId: 'ja', taskId: 't1', files: [], ruling: 'ok' }),
    'run1',
  );
  assert.throws(
    () => retryEntity(store, 100, 'epic1'),
    (e) => {
      assert.match(e.message, /task 1 is waiting for its approved contract change/);
      assert.equal(e.status, 409);
      return true;
    },
  );
  const t1 = taskRow(store, 't1');
  assert.equal(t1.status, 'ESCALATED', 'pending-contract task unchanged');
  assert.equal(t1.head_sha, 'head1');
  assert.equal(jobsOf(store, 't1').filter((j) => j.status === 'READY').length, 0, 'no fresh job');
  const t2 = taskRow(store, 't2');
  assert.equal(t2.status, 'FIXING', 'no other task restarted either');
  assert.equal(t2.fix_round, 2);
  assert.equal(jobsOf(store, 't2').filter((j) => j.status === 'READY').length, 0);
});

test('retry refuses epics in BLOCKED, INTEGRATING, INTEGRATED and ABORTED states', () => {
  for (const [status, pattern] of [
    ['BLOCKED', /BLOCKED.*depend/i],
    ['INTEGRATING', /INTEGRATING/],
    ['INTEGRATED', /INTEGRATED/],
    ['ABORTED', /ABORTED/],
  ]) {
    const store = makeStore();
    seedEpic(store, { status });
    assert.throws(() => retryEntity(store, 100, 'epic1'), pattern);
    assert.equal(epicRow(store, 'epic1').status, status);
  }
});

test('retry refuses an epic with a leased job', () => {
  const store = makeStore();
  seedEpic(store, { status: 'EXECUTING' });
  seedTask(store, { id: 't1', n: 1, status: 'IMPLEMENTING' });
  seedJob(store, { id: 'j1', kind: 'IMPLEMENT', status: 'LEASED', taskId: 't1' });
  assert.throws(() => retryEntity(store, 100, 'epic1'), /LEASED|running/);
  assert.equal(taskRow(store, 't1').status, 'IMPLEMENTING');
});

// ------------------------------------------------------- plan errors (#5)

const RUN_PLAN_BAD_SLUG = [
  '# P', // 1
  '', // 2
  '## Epics', // 3
  '', // 4
  '### Epic Bad_Slug: Bad', // 5
  '',
  '**Depends on:** —',
  '**Writes:** `src/**`',
  '',
  'Goal.',
].join('\n');

test('epic-slug error quotes the offending plan line', () => {
  assert.throws(
    () => parseRunPlan(RUN_PLAN_BAD_SLUG, 'plan.md'),
    (e) => {
      assert.match(e.message, /plan\.md:5:/);
      assert.match(e.message, /### Epic Bad_Slug: Bad/);
      assert.match(e.message, /lowercase/);
      return true;
    },
  );
});

test('missing-Writes error quotes the epic heading line', () => {
  const text = [
    '# P', // 1
    '', // 2
    '## Epics', // 3
    '### Epic core: Core', // 4
    '',
    '**Depends on:** —',
    '',
    'Goal.',
  ].join('\n');
  assert.throws(
    () => parseRunPlan(text, 'plan.md'),
    (e) => {
      assert.match(e.message, /plan\.md:4:/);
      assert.match(e.message, /### Epic core: Core/);
      assert.match(e.message, /no \*\*Writes:\*\*/);
      return true;
    },
  );
});

test('unknown-epic dependency error quotes the Depends-on line', () => {
  const text = [
    '# P',
    '## Epics',
    '### Epic core: Core', // 3
    '**Depends on:** ghost', // 4
    '**Writes:** `src/**`',
    'Goal.',
  ].join('\n');
  assert.throws(
    () => parseRunPlan(text, 'plan.md'),
    (e) => {
      assert.match(e.message, /plan\.md:4:/);
      assert.match(e.message, /unknown epic ghost/);
      return true;
    },
  );
});

test('contract-path error quotes the contract heading line', () => {
  const text = [
    '# P', // 1
    '## Contracts', // 2
    '### Contract: `src/*.js`', // 3
    '```',
    'x',
    '```',
    '## Epics',
    '### Epic core: Core',
    '**Depends on:** —',
    '**Writes:** `a/**`',
    'Goal.',
  ].join('\n');
  assert.throws(
    () => parseRunPlan(text, 'plan.md'),
    (e) => {
      assert.match(e.message, /plan\.md:3:/);
      assert.match(e.message, /plain relative file path/);
      return true;
    },
  );
});

test('writes-scope problem for a task plan quotes the offending Files line', () => {
  const text = [
    '# Epic plan', // 1
    '', // 2
    '### Task 1: One', // 3
    '', // 4
    '**Files:**', // 5
    '- Create: `src/ok.js`', // 6
    '- Create: `elsewhere/bad.js`', // 7
  ].join('\n');
  const plan = parsePlan(text, 'epic-plan.md');
  // `swarm start` passes the plan path (runs.readPlan); quoted locations are
  // opt-in so in-memory callers (PLAN_EPIC repairs) keep the plain strings.
  const problems = checkEpicPlan(plan, {
    writeGlobs: ['src/**'],
    contracts: [],
    source: 'epic-plan.md',
  });
  assert.deepEqual(checkEpicPlan(plan, { writeGlobs: ['src/**'], contracts: [] }), [
    "Task 1 names elsewhere/bad.js, outside this epic's paths (src/**)",
  ]);
  assert.equal(problems.length, 1);
  assert.match(problems[0], /epic-plan\.md:7:/);
  assert.match(problems[0], /- Create: `elsewhere\/bad\.js`/);
  assert.match(problems[0], /outside this epic's paths/);
});

test('task-plan errors quote heading and dependency lines', () => {
  const dup = '# P\n### Task 1: A\n- Create: `a`\n### Task 1: B\n- Create: `b`\n';
  assert.throws(() => parsePlan(dup, 'p.md'), /p\.md:4:.*more than once/);
  const noFiles = '# P\n### Task 2: A\nno files\n';
  assert.throws(() => parsePlan(noFiles, 'p.md'), /p\.md:2:.*no Files/);
  const table =
    '# P\n## Task Order & Dependencies\n| Task | Agent | Depends on |\n|---|---|---|\n| 1 | x | 7 |\n### Task 1: A\n- Create: `a`\n';
  assert.throws(() => parsePlan(table, 'p.md'), /p\.md:5:.*unknown task 7/);
});

test('valid plans still parse with the same fields', () => {
  const plan = parsePlan('# P\n\n### Task 1: A\n- Create: `src/a.js`\n', 'p.md');
  assert.deepEqual(
    plan.tasks.map((t) => [t.n, t.writeGlobs]),
    [[1, ['src/a.js']]],
  );
  const run = parseRunPlan(RUN_PLAN_BAD_SLUG.replace('Bad_Slug', 'core'), 'plan.md');
  assert.deepEqual(
    run.epics.map((e) => [e.slug, e.writeGlobs]),
    [['core', ['src/**']]],
  );
});
