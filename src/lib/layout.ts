import { type Node, type Edge, Position } from "@xyflow/react";
import { computeNodeByproducts } from "./plan-helpers";
import type { FlowProductionNode } from "@/types";

interface ElkNode {
  id: string;
  width?: number;
  height?: number;
  x?: number;
  y?: number;
  layoutOptions?: Record<string, string>;
  children?: ElkNode[];
}

interface ElkEdge {
  id: string;
  sources: string[];
  targets: string[];
  layoutOptions?: Record<string, string>;
}

interface ElkGraph {
  id: string;
  layoutOptions?: Record<string, string>;
  children?: ElkNode[];
  edges?: ElkEdge[];
}

type LayoutEngine = {
  layout: (graph: ElkGraph) => Promise<ElkNode>;
  terminateWorker?: () => void;
};

/**
 * Thrown by `getLayoutedElements` when `cancelLayoutLane` killed the
 * lane mid-job. Callers MUST treat it as "discard, don't render" — the
 * generic ELK-error fallback (return unlayouted nodes) deliberately
 * does not apply to cancellations.
 */
export class LayoutCancelledError extends Error {
  constructor() {
    super("layout cancelled");
    this.name = "LayoutCancelledError";
  }
}

/**
 * ELK job lanes. Each lane owns its OWN ELK instance (its own Web
 * Worker): elkjs processes jobs sequentially per worker, so without the
 * split a speculative multi-second prefetch job would queue AHEAD of an
 * interactive layout the user is waiting on.
 *
 *   - "interactive": layouts the visible graph. Preloaded at module
 *     import.
 *   - "prefetch": background pre-computation of the not-currently-shown
 *     view (see `layout-cache.ts`). Created lazily on first use;
 *     terminated aggressively by `cancelLayoutLane` when its job goes
 *     stale.
 */
export type LayoutLane = "interactive" | "prefetch";

type LaneState = {
  enginePromise: Promise<LayoutEngine> | null;
  engine: LayoutEngine | null;
  /** Deferred rejected by `cancelLayoutLane`; pending jobs race it. */
  cancel: { promise: Promise<never>; reject: (e: Error) => void };
};

function makeCancelDeferred(): LaneState["cancel"] {
  let reject!: (e: Error) => void;
  const promise = new Promise<never>((_, rej) => {
    reject = rej;
  });
  // Mark handled: a cancel with no in-flight job must not surface an
  // unhandled-rejection warning. `Promise.race` attaches its own
  // handler independently.
  promise.catch(() => {});
  return { promise, reject };
}

const lanes: Record<LayoutLane, LaneState> = {
  interactive: { enginePromise: null, engine: null, cancel: makeCancelDeferred() },
  prefetch: { enginePromise: null, engine: null, cancel: makeCancelDeferred() },
};

/**
 * Terminate a lane's worker (if any) and reject its in-flight jobs with
 * `LayoutCancelledError`. The engine is re-created lazily on the lane's
 * next job. Called when a job is KNOWN stale — freeing the core beats
 * letting a doomed multi-second NETWORK_SIMPLEX run finish (the whole
 * point of real cancellation vs. ignore-the-result: rapid input spam
 * must not keep a background core grinding).
 *
 * MUST never throw into caller effects: elkjs' bundled main-thread
 * fallback wraps a fake worker that has `postMessage` but NO
 * `terminate`, so `terminateWorker()` itself throws a TypeError there
 * (optional chaining doesn't help — the method exists, its body
 * throws). On the fallback there is no worker to kill anyway; the
 * rejection above is the whole cancellation.
 */
export function cancelLayoutLane(lane: LayoutLane): void {
  const state = lanes[lane];
  state.cancel.reject(new LayoutCancelledError());
  state.cancel = makeCancelDeferred();
  try {
    state.engine?.terminateWorker?.();
  } catch {
    // Main-thread fallback engine — nothing to terminate. See JSDoc.
  } finally {
    state.engine = null;
    state.enginePromise = null;
  }
}

/**
 * Creates the ELK engine, preferring a Web Worker so layout computation
 * never blocks the main thread (large Facility View plans can take ~1s).
 * Falls back to the main-thread bundled build where Workers are
 * unavailable (vitest/node) or worker construction fails.
 */
async function createLayoutEngine(): Promise<LayoutEngine> {
  if (typeof Worker !== "undefined") {
    try {
      const [{ default: ELK }, { default: ElkWorker }] = await Promise.all([
        import("elkjs/lib/elk-api.js"),
        import("elkjs/lib/elk-worker.min.js?worker"),
      ]);
      // elkjs' own typings return an awkward `Omit<any, ...>` from
      // `layout()`; bridge to our minimal structural type.
      return new ELK({
        workerFactory: () => new ElkWorker(),
      }) as unknown as LayoutEngine;
    } catch (error) {
      console.warn(
        "ELK worker initialisation failed; falling back to main thread:",
        error,
      );
    }
  }
  const { default: ELK } = await import("elkjs/lib/elk.bundled.js");
  return new ELK() as unknown as LayoutEngine;
}

/** Memoised lane engine bootstrap (shared by preload + jobs). */
function ensureLane(lane: LayoutLane): Promise<LayoutEngine> {
  const state = lanes[lane];
  if (!state.enginePromise) {
    state.enginePromise = createLayoutEngine().then((engine) => {
      state.engine = engine;
      return engine;
    });
    // A failed creation must not poison the lane forever.
    state.enginePromise.catch(() => {
      if (lanes[lane].engine === null) lanes[lane].enginePromise = null;
    });
  }
  return state.enginePromise;
}

/**
 * Resolve a lane's engine, racing the CALLER-captured cancellation
 * promise — `cancelLayoutLane` swaps the lane's deferred, so a job must
 * race against the one that was current when it started.
 */
async function laneEngine(
  lane: LayoutLane,
  cancel: Promise<never>,
): Promise<LayoutEngine> {
  return Promise.race([ensureLane(lane), cancel]);
}

const NODE_DIMENSIONS = {
  PRODUCTION_NODE: { width: 208, height: 150 },
  TARGET_NODE: { width: 208, height: 160 },
  DISPOSAL_NODE: { width: 208, height: 160 },
} as const;

/**
 * Initiates the loading of ELKJS for the interactive lane.
 * This can be called early to preload the 1.4MB bundle in the background.
 */
export const preloadLayoutEngine = () => ensureLane("interactive");

// Start preloading immediately when this utility module is imported
preloadLayoutEngine();

/**
 * Determines the appropriate dimensions for a node based on its type and data.
 */
function getNodeDimensions(node: Node): { width: number; height: number } {
  if (node.type === "targetSink") {
    return NODE_DIMENSIONS.TARGET_NODE;
  }

  if (node.type === "disposalSink") {
    return NODE_DIMENSIONS.DISPOSAL_NODE;
  }

  if (node.type === "productionNode") {
    const prodNode = node as FlowProductionNode;

    const { productionNode: content, items } = prodNode.data;
    const byproducts = computeNodeByproducts(content, items);
    // CustomProductionNode renders a name and rate for each co-output,
    // then optional status rows below them. Reserve those rows in ELK and
    // in the alignment pass, which both use this same bounding box.
    const partial = "isPartialLoad" in prodNode.data && prodNode.data.isPartialLoad;
    let height = NODE_DIMENSIONS.PRODUCTION_NODE.height + 35 * byproducts.length;
    if (partial) height += 32;
    if (content.binSisterRecipeIds?.length) height += 20;
    if (content.bin?.internalItems.length) height += 32;
    if (content.catalyst) height += 32;
    if (content.prefillCandidates?.length) height += 32;
    return { width: NODE_DIMENSIONS.PRODUCTION_NODE.width, height };
  }

  // Fallback
  return NODE_DIMENSIONS.PRODUCTION_NODE;
}

/**
 * External-source predicate for the left-column alignment: raw-material
 * pickups AND Metastorage import sources. Both are supply-only leaves
 * (no inputs), so pinning them to the leftmost column keeps the
 * left-to-right reading order intact.
 */
function isRawMaterialNode(node: Node): node is FlowProductionNode {
  if (node.type !== "productionNode") return false;
  const data = (node as FlowProductionNode).data.productionNode;
  return data.isRawMaterial || data.metastorageImport !== undefined;
}

const VERTICAL_GAP = 100;

/**
 * After x-alignment, some nodes that were in adjacent sub-layers
 * may now share the same x column and overlap vertically.
 * This pass sorts each column by y and redistributes nodes
 * so there is at least VERTICAL_GAP pixels between them.
 */
function resolveVerticalOverlaps(nodes: Node[]): Node[] {
  if (nodes.length <= 1) return nodes;

  const X_TOLERANCE = 2;
  const columns: Node[][] = [];

  for (const node of nodes) {
    const col = columns.find(
      (c) => Math.abs(c[0].position.x - node.position.x) <= X_TOLERANCE,
    );
    if (col) {
      col.push(node);
    } else {
      columns.push([node]);
    }
  }

  const adjustments = new Map<string, number>();

  for (const col of columns) {
    if (col.length <= 1) continue;

    col.sort((a, b) => a.position.y - b.position.y);

    let cursor = col[0].position.y;
    adjustments.set(col[0].id, cursor);

    for (let i = 1; i < col.length; i++) {
      const prev = col[i - 1];
      const prevHeight = getNodeDimensions(prev).height;
      const minY = cursor + prevHeight + VERTICAL_GAP;
      cursor = Math.max(col[i].position.y, minY);
      adjustments.set(col[i].id, cursor);
    }
  }

  if (adjustments.size === 0) return nodes;

  return nodes.map((node) => {
    const newY = adjustments.get(node.id);
    if (newY === undefined) return node;
    return { ...node, position: { ...node.position, y: newY } };
  });
}

function alignTwoEnds(nodes: Node[]): Node[] {
  if (nodes.length === 0) return nodes;

  const rawNodes = nodes.filter(isRawMaterialNode);
  const targetNodes = nodes.filter((node) => node.type === "targetSink");

  if (rawNodes.length === 0 && targetNodes.length === 0) {
    return nodes;
  }

  const leftX =
    rawNodes.length > 0
      ? Math.min(...rawNodes.map((node) => node.position.x))
      : undefined;

  const maxRight =
    targetNodes.length > 0
      ? Math.max(
          ...targetNodes.map((node) => {
            const dimensions = getNodeDimensions(node);
            return node.position.x + dimensions.width;
          }),
        )
      : undefined;

  return nodes.map((node) => {
    if (leftX !== undefined && isRawMaterialNode(node)) {
      return {
        ...node,
        position: {
          ...node.position,
          x: leftX,
        },
      };
    }

    if (maxRight !== undefined && node.type === "targetSink") {
      const dimensions = getNodeDimensions(node);
      return {
        ...node,
        position: {
          ...node.position,
          x: maxRight - dimensions.width,
        },
      };
    }

    return node;
  });
}

/**
 * Above this node count, the greedy-switch crossing-minimization phase is
 * left on ELK's automatic behaviour (deactivated for graphs > 40 nodes)
 * instead of being force-enabled. Greedy switch is roughly quadratic per
 * layer; at ~200 nodes (a large Facility View plan) it costs ~100ms and
 * cuts crossings by ~40%, but on pathological plans the cost would grow
 * unbounded. The layout runs in a Web Worker, so this gate bounds latency,
 * not jank.
 */
const GREEDY_SWITCH_MAX_NODES = 400;

/**
 * Above this node count, model-order tie-breaking and NETWORK_SIMPLEX
 * node placement are dropped (BRANDES_KOEPF default placement instead).
 * NETWORK_SIMPLEX placement is the big straightness win — measured on
 * the benchmark Facility View plans (straight-line metrics over node
 * centers; React Flow draws point-to-point beziers, so these track
 * visible clutter):
 *
 *   - 425 nodes / 593 edges: total edge length 1.13M → 0.63M px
 *     (−45%), crossings 1485 → 1412
 *   - 250 nodes / 348 edges: length 497k → 379k px (−24%), crossings
 *     821 → 821
 *
 * but its LP grows superlinearly: ~4.5s at 425 nodes, ~26s at 940
 * nodes (vs ~3s BK), which is too slow even off the main thread.
 * Model-order tie-breaking (`considerModelOrder`) keeps same-bank
 * sibling buildings near emission order (bank interleave −23% on the
 * 425-node benchmark) and is cheap, but measured slightly NEGATIVE at
 * 940 nodes (+5% crossings), so it shares the gate.
 *
 * REJECTED EXPERIMENT — do not reintroduce blindly: a post-pass that
 * reordered each column's y-slots to make same-bank buildings fully
 * contiguous ("bank gathering") was measured and dropped. It can only
 * lengthen edges (it drags nodes away from their placement-optimized
 * slots), and the cost was steep: +53% total edge length and +109%
 * crossings on the 250-node benchmark — users read that as MORE
 * long-distance connections, the exact complaint this tuning
 * addresses. If full bank-as-block grouping is ever wanted, the sound
 * route is compound-node layout (`elk.hierarchyHandling:
 * INCLUDE_CHILDREN`), where the engine optimizes edges AROUND the
 * groups instead of position surgery after the fact.
 */
const PLACEMENT_TUNING_MAX_NODES = 600;

/**
 * Lays out React Flow elements using the ELK algorithm.
 * ELK provides better handling of hierarchy and complex cycles than Dagre.
 * Uses static node dimensions for consistent and immediate layout.
 *
 * @param twoEndAlignment When true (separated mode only), forces raw material
 *   nodes to the leftmost layer and target sink nodes to the rightmost layer.
 * @param lane ELK job lane — see `LayoutLane`. Throws
 *   `LayoutCancelledError` when `cancelLayoutLane(lane)` kills the job
 *   mid-flight; every OTHER failure keeps the legacy behaviour of
 *   returning the un-layouted inputs.
 */
export const getLayoutedElements = async (
  nodes: Node[],
  edges: Edge[],
  direction = "RIGHT",
  twoEndAlignment = false,
  lane: LayoutLane = "interactive",
) => {
  // Capture the lane's CURRENT cancel deferred: `cancelLayoutLane`
  // swaps it, so this job races the one live at its start.
  const cancel = lanes[lane].cancel.promise;

  const isHorizontal = direction === "RIGHT" || direction === "LEFT";

  const elkGraph: ElkGraph = {
    id: "root",
    layoutOptions: {
      "elk.algorithm": "layered",
      "elk.direction": direction,
      "elk.layered.spacing.nodeNodeBetweenLayers": "200",
      "elk.spacing.nodeNode":"100",
      "elk.edgeRouting": "SPLINES",
      "elk.layered.feedbackEdges": "true",
      "elk.layered.nodePlacement.favorStraightEdges": "0.2",
      "elk.layered.unnecessaryBendpoints": "true",
      // Crossing-minimization tuning (issue: unreadable large Facility
      // View graphs). React Flow ignores ELK's routed edge shapes — only
      // node placement survives — so layer-sweep quality is what decides
      // visible edge crossings. Measured on a 180-node Facility View
      // plan: 681 → 391 straight-line crossings, −26% total edge length,
      // +~70ms layout time.
      "elk.layered.thoroughness": "30",
      ...(nodes.length <= GREEDY_SWITCH_MAX_NODES
        ? {
            "elk.layered.crossingMinimization.greedySwitch.type": "TWO_SIDED",
            "elk.layered.crossingMinimization.greedySwitch.activationThreshold":
              "0",
          }
        : {}),
      // Straightness + sibling-order tuning, gated by size (see
      // PLACEMENT_TUNING_MAX_NODES for the measured numbers):
      // NETWORK_SIMPLEX placement makes `favorStraightEdges` above
      // actually bite (it is a network-simplex-placement option) and
      // nearly halves total edge length; considerModelOrder biases the
      // layer sweeps toward mapper emission order, keeping same-bank
      // sibling buildings near each other.
      ...(nodes.length <= PLACEMENT_TUNING_MAX_NODES
        ? {
            "elk.layered.nodePlacement.strategy": "NETWORK_SIMPLEX",
            "elk.layered.considerModelOrder.strategy": "NODES_AND_EDGES",
          }
        : {}),
      "org.eclipse.elk.padding": "[top=40,left=40,bottom=40,right=40]",
    },
    children: nodes.map((node) => {
      const dimensions = getNodeDimensions(node);
      const elkNode: ElkNode = {
        id: node.id,
        width: dimensions.width,
        height: dimensions.height,
      };

      if (twoEndAlignment) {
        if (node.type === "productionNode") {
          // Raw pickups AND Metastorage import sources pin to the first
          // layer — both are supply-only leaves (see isRawMaterialNode).
          if (isRawMaterialNode(node)) {
            elkNode.layoutOptions = {
              "org.eclipse.elk.layered.layeringConstraint": "FIRST_SEPARATE",
            };
          }
        } else if (node.type === "targetSink" || node.type === "disposalSink") {
          elkNode.layoutOptions = {
            "org.eclipse.elk.layered.layeringConstraint": "LAST_SEPARATE",
          };
        }
      }

      return elkNode;
    }),
    edges: edges.map((edge) => {
      const isBackward =
        edge.type === "backwardEdge" || edge.data?.direction === "backward";

      // `elk.layered.priority.direction` is an int with lower bound 0
      // (per https://www.eclipse.org/elk/reference/options/org-eclipse-elk-layered-priority-direction.html).
      // Higher values mean "more important to keep this edge pointing in
      // the layout direction" — i.e. less likely to be reversed during
      // cycle breaking. Backward edges get the lowest priority (0) so
      // ELK prefers to reverse them; forward edges get a high priority
      // (10) so ELK avoids reversing them. The previous value of `-10`
      // for backward edges was below the lower bound and silently
      // clamped to 0 — same effective behaviour, but now expressed
      // correctly.
      return {
        id: edge.id,
        sources: [edge.source],
        targets: [edge.target],
        layoutOptions: {
          "elk.layered.priority.direction": isBackward ? "0" : "10",
        },
      };
    }),
  };

  try {
    const engine = await laneEngine(lane, cancel);
    // The raw promise may reject AFTER our race settles (terminated
    // worker) — pre-attach a handler so it never surfaces as an
    // unhandled rejection.
    const rawLayout = engine.layout(elkGraph);
    rawLayout.catch(() => {});
    const layoutedGraph = await Promise.race([rawLayout, cancel]);

    const layoutedNodes = nodes.map((node) => {
      const elkNode = layoutedGraph.children?.find((n) => n.id === node.id);

      if (!elkNode) return node;

      const dimensions = getNodeDimensions(node);
      return {
        ...node,
        position: {
          x: elkNode.x ?? 0,
          y: elkNode.y ?? 0,
        },
        width: dimensions.width,
        height: dimensions.height,
        targetPosition: isHorizontal ? Position.Left : Position.Top,
        sourcePosition: isHorizontal ? Position.Right : Position.Bottom,
      };
    });


    const finalNodes = twoEndAlignment
      ? resolveVerticalOverlaps(alignTwoEnds(layoutedNodes))
      : resolveVerticalOverlaps(layoutedNodes);

    return { nodes: finalNodes, edges };
  } catch (error) {
    // Cancellation is a control-flow signal for the caller (discard the
    // job), NOT a degraded-render situation — never fall through to the
    // unlayouted-nodes fallback with it.
    if (error instanceof LayoutCancelledError) throw error;
    console.error("ELK layout failed:", error);
    return { nodes, edges };
  }
};
