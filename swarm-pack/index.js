// @ts-check
/**
 * The superagent workflow pack for superswarm: brainstorm, spec and plan
 * happen in superagent; this pack runs the approved plan on superswarm, a
 * separate install (https://github.com/taylorelley/superswarm). Epics,
 * contracts, per-task review with bounded fix rounds, lead and architect
 * rulings, a per-epic merge queue, final review and stacked PRs.
 *
 * It implements superswarm's workflow pack interface (engine API 1) and
 * gets engine code only through `./engine.js`, which reads what superswarm
 * publishes when it loads the pack. Nothing else in superagent imports this
 * directory, and it imports nothing from the rest of superagent: superagent
 * works the same without superswarm. See docs/swarm-pack.md.
 */
import fs from 'node:fs';
import { ENGINE } from './engine.js';
import { applyJobResult } from './transitions.js';
import { createIntegrator } from './integrator.js';
import { runJob } from './jobs.js';
import {
  renderStatus,
  renderRulings,
  renderStack,
  renderStarted,
  renderRetried,
} from './render.js';
import {
  readPlan,
  prepareRun,
  describeStart,
  runOptions,
  initRun,
  claimConflict,
  prepareLease,
  onJobFailed,
  cancelRun,
  afterResume,
  describeRun,
  retry,
  stack,
  panelSnapshot,
} from './runs.js';

/** @type {any} superswarm's `WorkflowPack` (defined once in swarm/pack-api.js in superswarm; swarm/workflows.js aliases it) */
const pack = {
  id: 'superagent',
  /** Superagent's own version: the pack is released with it. */
  version: JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version,
  engine: ENGINE,
  artifacts: 'git',
  /** Roster agents a node must offer to run this pack's jobs (checked by doctor). */
  agents: [
    'implementer',
    'implementer-deep',
    'task-reviewer',
    're-reviewer',
    'code-reviewer',
    'plan-reviewer',
    'oracle',
  ],
  /** Settings this pack reads, under whatever superswarm.json says. */
  defaults: {
    /** Wall-clock cap per job kind, in minutes. */
    deadlines: {
      IMPLEMENT: 45,
      FIX: 45,
      FINAL_FIX: 45,
      REVIEW: 15,
      RE_REVIEW: 15,
      FINAL_REVIEW: 30,
      PLAN_EPIC: 30,
      ADJUDICATE: 20,
      ARCHITECT_DECISION: 20,
    },
    /** Send a task's escalation to the lead (ADJUDICATE) before a human. */
    adjudicate: true,
    /** Lead rulings per task before it waits for a human. */
    maxAdjudications: 2,
    /** Lead/plan-reviewer rounds when planning an epic, before the epic waits for a human. */
    planRounds: 3,
  },

  // Starting a run (broker).
  readPlan,
  prepareRun,
  describeStart,
  runOptions,

  // Inside the scheduler's transactions.
  initRun,
  claimConflict,
  prepareLease,
  applyResult: applyJobResult,
  onJobFailed,
  cancelRun,
  afterResume,
  describeRun,
  retry,

  // Outside transactions (broker).
  createIntegrator,
  stack,
  panelSnapshot,

  // On a node.
  runJob,

  // In the CLI.
  render: {
    status: renderStatus,
    rulings: renderRulings,
    stack: renderStack,
    started: renderStarted,
    retried: renderRetried,
  },
};

export default pack;
