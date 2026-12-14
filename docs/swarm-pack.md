# The superagent swarm pack

`swarm-pack/` is superagent's workflow pack for
[superswarm](https://github.com/taylorelley/superswarm), a separate install
that runs workflows on a swarm of agents. Superagent does the thinking
(brainstorm, spec, plan); superswarm runs the approved plan in the
background on parallel workers, with this repository's roles, and survives
restarts.

Superagent works the same without superswarm. Nothing else in superagent
imports `swarm-pack/`, and the pack imports nothing from the rest of
superagent, so the plugin never loads it.

## How superswarm finds it

The pack ships with superagent and is exported as `superagent/swarm-pack`.
Superswarm loads it from the superagent you have installed, so the pack is
always the version that matches your skills and roster. Superswarm looks, in
order, at:

1. `packs.superagent` in `superswarm.json`: a path to `swarm-pack/index.js`
   (or to a superagent checkout).
2. The `SUPERSWARM_SUPERAGENT_PACK` environment variable: the same.
3. Superagent installed for OpenCode: `node_modules/superagent` in
   OpenCode's config directory (`$OPENCODE_CONFIG_DIR`, default
   `~/.config/opencode`), then in OpenCode's plugin cache
   (`~/.cache/opencode`).
4. A superagent checkout in superswarm's own `.deps/superagent/` directory
   (how superswarm's tests find it).

`superswarm doctor` reports where it looked and which pack version it found.

## The contract

The pack implements superswarm's workflow pack interface, **engine API 1**
(defined in superswarm's `swarm/pack-api.js`; `swarm/workflows.js` aliases
it). It never imports superswarm: before it
loads a pack, superswarm publishes its engine API on
`globalThis[Symbol.for('superswarm.engine-api')]`, and `swarm-pack/engine.js`
reads it from there and refuses to load under any other API version. Every
other module of the pack gets the engine through `engine.js` only.

The pack's `version` is superagent's own version from `package.json`. A
superswarm broker runs the version it loaded; a run moves to a newer version
only at a safe point, and a remote node with a different version gets no
jobs.

### Roster keys

Superswarm dispatches each job to `<agents prefix><key>`, so the roster must
keep these keys (`core/roster.js`). Renaming one breaks running swarms:

| Job | Roster key |
|---|---|
| IMPLEMENT, FIX | `implementer` |
| FIX (late rounds), FINAL_FIX | `implementer-deep` |
| REVIEW | `task-reviewer` |
| RE_REVIEW, FINAL_RE_REVIEW | `re-reviewer` |
| FINAL_REVIEW | `code-reviewer` |
| PLAN_EPIC, ADJUDICATE, ARCHITECT_DECISION | `oracle` |
| Plan review inside PLAN_EPIC | `plan-reviewer` |

The pack lists them in `agents` so `superswarm doctor` can check a node
offers them.

### Report lines

Nodes parse the agents' replies. The prompts that ask for these lines are in
`swarm-pack/prompts.js`; keep the roster prompts compatible with them:

- Implementers end their report with one of `**Status:** DONE`,
  `DONE_WITH_CONCERNS`, `BLOCKED` or `NEEDS_CONTEXT`, the same status lines
  `subagent-driven-development` uses.
- Reviewers end with `SWARM-VERDICT: approve` or `SWARM-VERDICT: changes`.
- A lead planning an epic replies with the plan between `<<<SWARM-PLAN` and
  `SWARM-PLAN>>>` lines.
- The lead and the architect reply with one `<<<SWARM-DECISION` …
  `SWARM-DECISION>>>` block.

### Plan formats

The pack reads the plans `writing-plans` writes: flat task plans, with the
optional `**Verify:**` line per task, and run plans with `## Contracts` and
`## Epics` (`swarm-pack/plan.js` and `swarm-pack/run-plan.js`). A change to
the plan format in `skills/writing-plans/SKILL.md` needs the matching change
here.

## Testing

The pack's tests live in superswarm, which runs them against a superagent
checkout. CI here clones superswarm and runs its suite with this checkout:

```bash
git clone --branch claude/standalone-phase-b-1797142856 \
  https://github.com/taylorelley/superswarm ../superswarm
SUPERAGENT_DIR="$PWD" bash ../superswarm/tests/swarm/run-tests.sh
```

Use superswarm's `main` (drop `--branch`) once its standalone work
(taylorelley/superswarm#6) is merged; until then `main` still carries its
own copy of the pack and does not test this one. CI pins the same branch.
