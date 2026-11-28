/**
 * Thin translation layer between the jsLPSolver-style `Model` shape
 * used throughout this codebase and HiGHS's CPLEX LP file format.
 *
 * Why this layer exists: the legacy `javascript-lp-solver` accepts a
 * JSON object describing variables, constraints, and an objective.
 * HiGHS (via `@bubblyworld/highs-ts`) accepts a CPLEX `.lp` format
 * STRING (or MPS, or the Model builder API). Rather than rewrite every
 * call site to build LP strings or builder calls directly, we keep
 * the existing Model shape and translate on the way in/out.
 *
 * Format reference:
 * - https://web.mit.edu/lpsolve/doc/CPLEX-format.htm
 * - HiGHS docs: https://ergo-code.github.io/HiGHS/dev/options/definitions/
 *
 * Behavioural parity with jsLPSolver:
 * - Variables default to non-negative continuous (HiGHS's default too).
 * - `ints: { x: 1 }` becomes an `Integer` section listing `x`.
 * - `constraints` with `min: N`, `max: N`, `equal: N` map to
 *   `>= N`, `<= N`, `= N` respectively. `{ min, max }` (range) splits
 *   into two constraints because the LP format's range syntax is
 *   inconsistent across solver builds and we'd rather be explicit.
 * - Objective key (e.g. `optimize: "rawCost"`) names the row in the
 *   `Minimize` / `Maximize` section. Variable coefficients on that
 *   key form the objective expression.
 *
 * Result shape: returns a plain `Record<varName, number>` augmented
 * with `feasible: boolean`, `bounded: boolean`, and `result: number`
 * — matching the legacy jsLPSolver output so call sites don't need
 * to know which solver produced it.
 *
 * The wrapper is async because `@bubblyworld/highs-ts`'s `parse()`
 * and `solve()` return Promises. Call sites awaiting `solve()` need
 * to be async themselves; see `lp-solver.ts` and
 * `multi-formula-packing.ts` for the cascade.
 */
import type { HiGHS } from "@bubblyworld/highs-ts";
import { initHighs, resetHighs } from "./highs-singleton";

/**
 * Effectively-unlimited per-solve time budget (seconds) applied when a
 * model carries no explicit limit. `time_limit` is now set on EVERY
 * solve (see below) — never letting one model's limit leak onto the
 * next via the shared instance.
 */
const NO_TIME_LIMIT_SECONDS = 1e9;

/**
 * Accumulated in-solve wall time per HiGHS instance, in seconds.
 *
 * **Why this exists — the cumulative-clock wedge.** HiGHS checks
 * `time_limit` against a run clock that accumulates across every
 * `Highs_run` on the instance and is never reset (verified empirically:
 * with `time_limit=2`, seven individually-fast optimal solves totalling
 * ~3s of run time left the instance returning `timelimit` for a
 * trivial 1-variable LP — permanently). In production the packer's 30s
 * limit therefore became a SESSION-WIDE budget: once a session's solves
 * totalled 30s, every solve "failed", every plan came back as the
 * empty infeasible shell, and only a page refresh (fresh instance)
 * recovered — the "frozen app" bug.
 *
 * The WASM build exports no clock accessor/reset, so we compensate:
 * track our own per-instance accumulated solve time (an upper bound on
 * the internal run clock — we measure around `solve()`, which contains
 * `Highs_run`) and set `time_limit = accumulated + perSolveBudget`.
 * Remaining internal budget is then ≥ perSolveBudget for every solve.
 *
 * WeakMap keyed on the instance: a `resetHighs()` re-create starts a
 * fresh entry automatically.
 */
const accumulatedSolveSeconds = new WeakMap<HiGHS, number>();

/** Solver-input model — shape matches jsLPSolver's `Model`. */
export type LPModel = {
  optimize: string;
  opType: "min" | "max";
  constraints: Record<
    string,
    { min?: number; max?: number; equal?: number }
  >;
  variables: Record<string, Record<string, number>>;
  ints?: Record<string, 1 | true>;
  /** Optional solver runtime cap in seconds (HiGHS-native `time_limit`). */
  options?: { timeLimitSeconds?: number };
};

/**
 * jsLPSolver-shape result — used by all our solver call sites today.
 * `result` is the objective value at the optimum; per-variable values
 * appear as top-level keys (`{ feasible: true, x: 3, y: 5, ... }`).
 */
export type LPResult = Record<
  string,
  number | boolean | string | undefined
> & {
  feasible: boolean;
  /**
   * `true` if the problem has a bounded optimum, `false` if unbounded.
   * jsLPSolver convention: omitted-or-true means bounded; false means
   * unbounded. We preserve this so call sites can rely on
   * `r.bounded === false` as the unbounded signal.
   */
  bounded?: boolean;
  result?: number;
  /**
   * Raw HiGHS terminal status (`optimal`, `infeasible`, `timelimit`,
   * `error`, `unknown`, …). Lets callers distinguish "HiGHS PROVED
   * infeasible" from "HiGHS COULDN'T solve" — `feasible: false` alone
   * conflates the two (see `solveLP`'s pass-1 reason mapping). Absent
   * only on the pre-solver structural-infeasibility sentinel path,
   * which IS a proven infeasibility.
   */
  status?: string;
};

/**
 * Solve an LP model via HiGHS. Async — `@bubblyworld/highs-ts`'s
 * `parse()` and `solve()` return Promises, and the instance itself is
 * awaited via `initHighs()` (idempotent; also re-creates the instance
 * after a `resetHighs()` self-heal — see the catch below).
 *
 * Returns a jsLPSolver-compatible result object — see `LPResult`.
 *
 * The translation is deterministic: same input always produces
 * structurally-identical LP file, so HiGHS picks the same solution
 * across runs (modulo HiGHS's internal nondeterminism, controlled by
 * the `random_seed: 0` default).
 *
 * NOT concurrent-safe: relies on sequential callers. The shared
 * HiGHS instance is mutated by `setParam` and `parse`, and the
 * subsequent `solve` reads that state. Current callers are all
 * `await`-chained (sequential). If concurrent solves ever become
 * necessary (e.g., a vitest test marked `test.concurrent`), add
 * an internal mutex or switch to instance-per-call (with `free()`
 * afterwards).
 */
export async function solve(model: LPModel): Promise<LPResult> {
  const lpFile = buildLpFileString(model);
  // Sentinel emitted by `buildLpFileString` when a constraint with
  // no variable terms cannot be satisfied (e.g. `0 = 30`). HiGHS
  // can't see the original constraint, so we'd otherwise get a
  // spurious-feasible solution at all-zeros. Bail with infeasible.
  if (lpFile.includes("__STRUCTURALLY_INFEASIBLE__")) {
    return { feasible: false };
  }
  // Await per call: after a `resetHighs()` self-heal the instance is
  // gone and must be recreated here — a synchronous accessor would
  // throw "not initialised" on every solve forever. Idempotent and
  // instant when the instance is already warm.
  const highs = await initHighs();
  try {
    // Tighter feasibility tolerances than HiGHS's defaults (1e-7) so
    // returned variable values clear our LP_EPSILON = 1e-9 check
    // downstream. `1e-10` is the HiGHS option schema's lower bound.
    highs.setParam("primal_feasibility_tolerance", 1e-10);
    highs.setParam("dual_feasibility_tolerance", 1e-10);
    // Per-solve runtime cap, ALWAYS set, offset by the instance's
    // accumulated run time — HiGHS's clock is cumulative and
    // unresettable (see `accumulatedSolveSeconds`). Setting the param
    // unconditionally also stops one model's limit from leaking onto
    // later solves via the shared instance.
    const accumulated = accumulatedSolveSeconds.get(highs) ?? 0;
    const perSolveBudget =
      model.options?.timeLimitSeconds ?? NO_TIME_LIMIT_SECONDS;
    highs.setParam("time_limit", accumulated + perSolveBudget);
    // Each parse() replaces the previously-loaded model on the shared instance.
    await highs.parse(lpFile, "lp");
    const solveStart = performance.now();
    const solution = await highs.solve();
    // Measured wall time around solve() upper-bounds the internal
    // run-clock increment (which only ticks inside Highs_run).
    accumulatedSolveSeconds.set(
      highs,
      accumulated + (performance.now() - solveStart) / 1000,
    );
    if (solution.status === "error" || solution.status === "unknown") {
      // Returned (non-thrown) solver-failure family: kLoadError /
      // kSolveError / kMemoryLimit / kInterrupt / … — the instance is
      // presumed wedged. Discard it so the next solve starts fresh;
      // the caller still receives this result and decides how the
      // failure surfaces (`solveLP` maps it to `solver_error`).
      resetHighs();
    }
    return parseHighsSolution(solution);
  } catch (e) {
    // A throw here usually means the WASM instance is wedged (e.g.
    // after a pathological packing MIP): every later solve on it would
    // throw too, and since callers map throws to fallbacks
    // (`lp-solver` → `solver_error` empty plans, the packer → its
    // singleton path), the app would silently compute nothing until a
    // page reload. Discard the instance so the next solve starts
    // fresh, then rethrow — the CALLER decides how this failure
    // surfaces.
    resetHighs();
    throw e;
  }
}

/**
 * Build a CPLEX `.lp` format string from a jsLPSolver-shape model.
 *
 * Identifier safety: variable and constraint names are emitted as-is.
 * Our call sites use ASCII identifiers (`x_0`, `c_3_item_foo`,
 * `cls_5_total`, etc.) which are all valid CPLEX names. If we ever
 * pass non-ASCII or whitespace-containing names, this needs an
 * escape pass — but today's call sites don't.
 */
function buildLpFileString(model: LPModel): string {
  const lines: string[] = [];

  // === Objective ===
  lines.push(model.opType === "max" ? "Maximize" : "Minimize");
  // Transpose the sparse columns once. Projector load groups add many
  // one- or two-term rows, and every lexicographic pass serializes them.
  const rows = new Map<string, Array<{ varName: string; coef: number }>>();
  for (const [varName, column] of Object.entries(model.variables)) {
    for (const [name, coef] of Object.entries(column)) {
      if (coef === 0) continue;
      const terms = rows.get(name);
      if (terms) terms.push({ varName, coef });
      else rows.set(name, [{ varName, coef }]);
    }
  }
  const objTerms = rows.get(model.optimize) ?? [];
  lines.push(` obj: ${formatExpression(objTerms)}`);
  lines.push("");

  // === Constraints ===
  // CPLEX LP format requires at least one term per constraint. For
  // zero-coefficient rows we drop the constraint, but if the bound
  // is non-satisfiable (e.g. `0 = 30`, which can arise from SCC
  // cycle cancellation collapsing `prod − cons = demand` to
  // `0 = demand`), we flag a sentinel below that `solve()` maps to
  // `{ feasible: false }`.
  let structurallyInfeasible = false;
  lines.push("Subject To");
  for (const [cName, bounds] of Object.entries(model.constraints)) {
    const terms = rows.get(cName) ?? [];
    if (terms.length === 0) {
      // Zero-coefficient constraint: check whether the implicit
      // constant `0` satisfies the bound. If not, the LP is
      // structurally infeasible.
      if (bounds.equal !== undefined && bounds.equal !== 0) {
        structurallyInfeasible = true;
      }
      if (bounds.min !== undefined && bounds.min > 0) {
        structurallyInfeasible = true;
      }
      if (bounds.max !== undefined && bounds.max < 0) {
        structurallyInfeasible = true;
      }
      continue;
    }
    const expr = formatExpression(terms);

    // jsLPSolver allows a single constraint object to carry multiple
    // bound kinds (e.g. `{ min: 0, max: 10 }`). CPLEX LP supports
    // ranged constraints but the syntax varies across solver builds;
    // we emit two separate inequalities for unambiguous parsing.
    if (bounds.equal !== undefined) {
      lines.push(` ${cName}: ${expr} = ${formatNumber(bounds.equal)}`);
    } else {
      if (bounds.min !== undefined) {
        lines.push(` ${cName}_min: ${expr} >= ${formatNumber(bounds.min)}`);
      }
      if (bounds.max !== undefined) {
        lines.push(` ${cName}_max: ${expr} <= ${formatNumber(bounds.max)}`);
      }
    }
  }
  lines.push("");
  if (structurallyInfeasible) {
    // Surface via a sentinel that `solve()` translates to
    // `feasible: false`. We can't tell HiGHS "this is infeasible"
    // through the LP file (it'd just try and succeed with x=0).
    // Caller's `if (!result.feasible)` branches already handle this.
    lines.push("__STRUCTURALLY_INFEASIBLE__");
  }

  // === Bounds ===
  // HiGHS / CPLEX LP defaults: variables are >= 0 and unbounded above.
  // That's what our call sites assume, so we don't need an explicit
  // Bounds section unless we want to override. Skipping keeps the LP
  // file small and reduces parser surface area.

  // === Integer ===
  if (model.ints && Object.keys(model.ints).length > 0) {
    lines.push("Integer");
    for (const varName of Object.keys(model.ints)) {
      lines.push(` ${varName}`);
    }
    lines.push("");
  }

  lines.push("End");
  return lines.join("\n");
}

/**
 * Format a list of `(varName, coef)` pairs as a CPLEX expression:
 *   "2.5 x + y - 3 z"
 *
 * - Leading "+" is omitted ("2.5 x" not "+ 2.5 x").
 * - Coefficient 1 / -1 emits "x" / "- x" (no explicit "1 ").
 * - Subsequent terms emit "+ N x" / "- N x".
 * - Zero terms are skipped upstream.
 */
function formatExpression(
  terms: Array<{ varName: string; coef: number }>,
): string {
  if (terms.length === 0) return "0";
  const parts: string[] = [];
  for (let i = 0; i < terms.length; i++) {
    const { varName, coef } = terms[i];
    const isFirst = i === 0;
    const sign = coef >= 0 ? "+" : "-";
    const absCoef = Math.abs(coef);
    const coefStr = absCoef === 1 ? "" : `${formatNumber(absCoef)} `;
    if (isFirst) {
      // First term: only prepend "-" if negative.
      parts.push(coef >= 0 ? `${coefStr}${varName}` : `- ${coefStr}${varName}`);
    } else {
      parts.push(`${sign} ${coefStr}${varName}`);
    }
  }
  return parts.join(" ");
}

/**
 * Number formatting that preserves precision without scientific
 * notation in the LP file (some LP parsers are finicky about `1e-9`).
 * Uses `Number.toString()` which gives ~17 significant digits when
 * needed and short integer / decimal output for round values.
 */
function formatNumber(n: number): string {
  if (!Number.isFinite(n)) {
    throw new Error(`[HIGHS_WRAPPER] non-finite coefficient: ${n}`);
  }
  return n.toString();
}

/**
 * Convert `@bubblyworld/highs-ts`'s structured `Solution` object back
 * to the jsLPSolver-shape `LPResult` our call sites expect.
 *
 * Status mapping:
 *   - "optimal" → feasible=true, bounded=true.
 *   - "unbounded" → feasible=true, bounded=false.
 *   - "infeasible" / others → feasible=false.
 *
 * Variable values come from `solution.solution.get(name)`. Variables
 * the solver didn't include (zero values may be omitted) are returned
 * as 0 — but in practice `@bubblyworld/highs-ts` returns every
 * variable in the map, including explicit zeros.
 */
/** Subset of `@bubblyworld/highs-ts`'s `SolveResult` we read. */
type BubblySolution = {
  status: string;
  objective?: number;
  solution?: Map<string, number>;
};

function parseHighsSolution(solution: BubblySolution): LPResult {
  const result: LPResult = { feasible: false, status: solution.status };

  switch (solution.status) {
    case "optimal":
      result.feasible = true;
      result.bounded = true;
      break;
    case "unbounded":
      result.feasible = true;
      result.bounded = false;
      break;
    case "infeasible":
    case "unboundedorinfeasible":
    default:
      // timelimit / iterationlimit / solutionlimit / objectivebound /
      // objectivetarget / error / unknown statuses fall here. Treat
      // as infeasible for call-site simplicity; the existing fallback
      // chains (Pass 2 → Pass 1 → singletons) handle this case.
      result.feasible = false;
      break;
  }

  if (result.feasible && solution.solution) {
    result.result = solution.objective;
    for (const [varName, value] of solution.solution.entries()) {
      if (typeof value === "number" && Number.isFinite(value)) {
        result[varName] = value;
      }
    }
  }

  return result;
}
