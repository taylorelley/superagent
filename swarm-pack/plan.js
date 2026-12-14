// @ts-check
/**
 * Read a superagent implementation plan (skills/writing-plans) into the
 * tasks a swarm run schedules. Pure: text in, data out.
 */

/**
 * @typedef {{ line: number, text: string }} SourceLine a plan line's 1-based number and raw text
 * @typedef {{ n: number, title: string, brief: string, writeGlobs: string[], readGlobs: string[], verify: string | null, deps: number[], line?: number, fileLines?: Record<string, SourceLine> }} PlanTask
 * @typedef {{ title: string, tasks: PlanTask[], source?: string }} Plan
 */

export class PlanError extends Error {}

/**
 * Prefix an error message with where in the plan it happened, quoting the
 * offending line: `plan.md:42: <message> — <line>`. Without a source path
 * (an in-memory plan) it reads `line 42: ...`.
 * @param {string | undefined} source plan path, when known
 * @param {SourceLine | undefined} loc the offending line, when known
 * @param {string} message
 */
export const withSourceLine = (source, loc, message) =>
  loc ? `${source ? `${source}:` : 'line '}${loc.line}: ${message} — ${loc.text.trim()}` : message;

const TASK_HEADING = /^#+[ \t]+Task[ \t]+(\d+)\b[ \t]*[:.\-—]?[ \t]*(.*)$/;
const ANY_HEADING = /^#+\s/;
const DEPS_HEADING = /^#+\s+Task Order & Dependencies\s*$/;
const FILE_LINE = /^\s*[-*]\s*(?:Create|Modify|Test|Delete):\s*`([^`]+)`/;
const VERIFY_LINE = /^\*\*Verify:\*\*\s*`([^`]+)`/;

/**
 * Track code fences the way CommonMark does: a fence opens with three or
 * more backticks or tildes (up to three spaces in), and closes only on the
 * same character, at least as long, with nothing after it. So a four-backtick
 * block that shows a plan with its own three-backtick blocks stays one block.
 * @returns {{ readonly inFence: boolean, step(line: string): boolean }}
 *   `step` feeds a line and returns true when it opens or closes a fence.
 */
export const createFenceTracker = () => {
  /** @type {string | null} */
  let open = null;
  return {
    get inFence() {
      return open !== null;
    },
    step(line) {
      const m = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
      if (!m) return false;
      if (open === null) {
        if (m[1][0] === '`' && m[2].includes('`')) return false;
        open = m[1];
        return true;
      }
      if (m[1][0] === open[0] && m[1].length >= open.length && !m[2].trim()) {
        open = null;
        return true;
      }
      return false;
    },
  };
};

/**
 * @param {string} text
 * @param {string} [source] plan path, quoted in error messages when known
 * @returns {Plan}
 */
export const parsePlan = (text, source = undefined) => {
  const lines = text.split(/\r?\n/);
  const titleLine = lines.find((line) => /^#\s+/.test(line));
  const title = titleLine ? titleLine.replace(/^#\s+/, '').trim() : 'Untitled plan';

  /** @type {{ n: number, title: string, line: number, text: string, lines: string[], files: string[], fileLines: Record<string, SourceLine>, verify: string | null }[]} */
  const sections = [];
  /** @type {Map<number, number[]>} */
  const deps = new Map();
  /** @type {Map<number, SourceLine>} */
  const depLines = new Map();
  const fence = createFenceTracker();
  let inDeps = false;
  /** @type {(typeof sections)[number] | null} */
  let current = null;

  for (const [index, line] of lines.entries()) {
    const loc = { line: index + 1, text: line };
    if (fence.step(line)) {
      current?.lines.push(line);
      continue;
    }
    if (!fence.inFence) {
      const heading = line.match(TASK_HEADING);
      if (heading) {
        current = {
          n: Number(heading[1]),
          title: heading[2].trim(),
          line: loc.line,
          text: loc.text,
          lines: [],
          files: [],
          fileLines: {},
          verify: null,
        };
        sections.push(current);
        inDeps = false;
      } else if (DEPS_HEADING.test(line)) {
        inDeps = true;
        current = null;
        continue;
      } else if (ANY_HEADING.test(line) && !current) {
        inDeps = false;
      }
      if (inDeps && line.trim().startsWith('|')) readDepsRow(line, deps, depLines, loc);
      if (current) {
        const file = line.match(FILE_LINE);
        if (file) {
          const glob = file[1].replace(/:\d+(?:-\d+)?$/, '');
          current.files.push(glob);
          current.fileLines[glob] ??= loc;
        }
        const verify = line.match(VERIFY_LINE);
        if (verify) current.verify = verify[1];
      }
    }
    current?.lines.push(line);
  }

  if (!sections.length) throw new PlanError('no "### Task N" headings found');
  const seen = new Set();
  for (const s of sections) {
    const loc = { line: s.line, text: s.text };
    if (seen.has(s.n))
      throw new PlanError(withSourceLine(source, loc, `Task ${s.n} appears more than once`));
    seen.add(s.n);
    if (!s.files.length) {
      throw new PlanError(
        withSourceLine(
          source,
          loc,
          `Task ${s.n} has no Files: entries; swarm tasks need them to lock and scope-check writes`,
        ),
      );
    }
  }

  /** @type {PlanTask[]} */
  const tasks = sections
    .map((s) => ({
      n: s.n,
      title: s.title,
      brief: trimTrailingBlank(s.lines).join('\n'),
      writeGlobs: [...new Set(s.files)],
      readGlobs: [],
      verify: s.verify,
      deps: deps.get(s.n) ?? [],
      line: s.line,
      fileLines: s.fileLines,
    }))
    .sort((a, b) => a.n - b.n);

  for (const t of tasks) {
    for (const d of t.deps) {
      const loc = depLines.get(t.n);
      if (d === t.n)
        throw new PlanError(withSourceLine(source, loc, `Task ${t.n} depends on itself`));
      if (!seen.has(d))
        throw new PlanError(
          withSourceLine(source, loc, `Task ${t.n} depends on unknown task ${d}`),
        );
    }
  }
  assertAcyclic(tasks, source, new Map(sections.map((s) => [s.n, { line: s.line, text: s.text }])));
  return { title, tasks, ...(source ? { source } : {}) };
};

/**
 * @param {string} line
 * @param {Map<number, number[]>} deps
 * @param {Map<number, SourceLine>} depLines
 * @param {SourceLine} loc
 */
const readDepsRow = (line, deps, depLines, loc) => {
  const cells = line
    .split('|')
    .slice(1, -1)
    .map((c) => c.trim());
  if (cells.length < 3) return;
  const task = cells[0].match(/^(\d+)/);
  if (!task) return;
  const numbers = cells[2].match(/\d+/g) ?? [];
  deps.set(Number(task[1]), [...new Set(numbers.map(Number))]);
  depLines.set(Number(task[1]), loc);
};

/** @param {string[]} lines */
const trimTrailingBlank = (lines) => {
  let end = lines.length;
  while (end > 0 && /^\s*(---)?\s*$/.test(lines[end - 1])) end -= 1;
  return lines.slice(0, end);
};

/** @param {PlanTask[]} tasks @param {string} [source] @param {Map<number, SourceLine>} [headings] */
const assertAcyclic = (tasks, source = undefined, headings = new Map()) => {
  const byN = new Map(tasks.map((t) => [t.n, t]));
  const state = new Map();
  const visit = (/** @type {number} */ n, /** @type {number[]} */ trail) => {
    if (state.get(n) === 'done') return;
    if (state.get(n) === 'active') {
      throw new PlanError(
        withSourceLine(source, headings.get(n), `dependency cycle: ${[...trail, n].join(' → ')}`),
      );
    }
    state.set(n, 'active');
    for (const d of byN.get(n)?.deps ?? []) visit(d, [...trail, n]);
    state.set(n, 'done');
  };
  for (const t of tasks) visit(t.n, []);
};

/**
 * Longest chain from each task to the end of the plan, itself included.
 * The scheduler leases longer chains first.
 * @param {Pick<PlanTask, 'n' | 'deps'>[]} tasks
 * @returns {Map<number, number>}
 */
export const criticalPathLengths = (tasks) => {
  /** @type {Map<number, number[]>} */
  const dependents = new Map(tasks.map((t) => [t.n, []]));
  for (const t of tasks) for (const d of t.deps) dependents.get(d)?.push(t.n);
  /** @type {Map<number, number>} */
  const memo = new Map();
  const length = (/** @type {number} */ n) => {
    const cached = memo.get(n);
    if (cached !== undefined) return cached;
    const next = dependents.get(n) ?? [];
    const value = 1 + (next.length ? Math.max(...next.map(length)) : 0);
    memo.set(n, value);
    return value;
  };
  return new Map(tasks.map((t) => [t.n, length(t.n)]));
};
