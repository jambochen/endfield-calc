/**
 * Master orchestrator — runs every per-subject extract script in
 * dependency order.
 *
 *   extract-ids        — `src/types/constants.ts` (enums + orphan guard)
 *   extract-facilities — `src/data/facilities.ts` + `facility.json`
 *   extract-recipes    — `src/data/recipes.ts`    + `recipe.json`
 *   extract-items      — `src/data/items.ts`      + `item.json`
 *   extract-aic        — `src/data/aic-plans.ts`  + `aic.json` + `domain.json`
 *
 * The ordering ensures every downstream emitter writes against the
 * freshly-generated enum set:
 *   1. `ids` runs first so any newly-added upstream id is in the
 *      `ItemId`/`RecipeId`/`FacilityId` enums before facilities/recipes/
 *      items reference them.
 *   2. `facilities`, `recipes`, `items` are independent at the
 *      data-shape level (they each read their own subset of upstream
 *      tables); we sequence them deterministically for clean log output.
 *   3. `aic` depends on the facility + recipe sets (joins via machineId
 *      and formulaGroupId), so it runs last.
 *
 * Each subject script exports a `run()` function; calling them in-process
 * shares the imported lib modules (single set of fs reads is still done
 * per script — the upstream tables are small).
 *
 * Failure semantics: each `run()` throws or `process.exit(1)`s on hard
 * errors (missing data dir, orphan refs, etc.); a failure aborts the
 * pipeline immediately, surfacing the original message.
 *
 * Run: `pnpm run extract:all`
 */
import { ensureDataDir } from "./lib/paths";
import { run as runIds } from "./extract-ids";
import { run as runFacilities } from "./extract-facilities";
import { run as runRecipes } from "./extract-recipes";
import { run as runItems } from "./extract-items";
import { run as runMetastorage } from "./extract-metastorage";
import { run as runPower } from "./extract-power";
import { run as runSustain } from "./extract-sustain";
import { run as runStructures } from "./extract-structures";
import { run as runAic } from "./extract-aic";
import { runIfAvailable as runRawCaps } from "./extract-raw-caps";

const SCRIPT_TAG = "extract-all";

interface Stage {
  name: string;
  run: () => void;
}

const PIPELINE: readonly Stage[] = [
  { name: "extract-ids", run: runIds },
  { name: "extract-facilities", run: runFacilities },
  { name: "extract-recipes", run: runRecipes },
  { name: "extract-items", run: runItems },
  { name: "extract-metastorage", run: runMetastorage },
  { name: "extract-power", run: runPower },
  { name: "extract-sustain", run: runSustain },
  { name: "extract-structures", run: runStructures },
  { name: "extract-aic", run: runAic },
  { name: "extract-raw-caps", run: runRawCaps },
];

export function run(): void {
  ensureDataDir(SCRIPT_TAG);

  const t0 = performance.now();
  for (const stage of PIPELINE) {
    const banner = `═══ ${stage.name} `;
    console.log("\n" + banner + "═".repeat(Math.max(0, 60 - banner.length)));
    const stageStart = performance.now();
    stage.run();
    console.log(
      `  (${stage.name} finished in ${(performance.now() - stageStart).toFixed(0)}ms)`,
    );
  }
  const elapsed = (performance.now() - t0) / 1000;
  console.log(`\n[${SCRIPT_TAG}] Finished in ${elapsed.toFixed(1)}s.`);
}
