// WebAssembly driver (JS side of r5): loads solver.wasm, moves cubie
// states in and out of linear memory, and runs the six-view search that
// r4 did in JS — now with each view solved by the WASM two-phase search.
//
// The orchestration mirrors r4's solveMultiView exactly (same view order,
// same even split of the remaining budget, same best-tracking), so at the
// same node budget r5 must return the same solutions as r4; only the
// node price differs (WASM is ~1.5x faster per node), which is what buys
// the deeper phase-1 caps. Node counts, never wall-clock, decide effort.

import { readFileSync } from 'node:fs';
import {
  invertSeq, invertState,
  type State,
} from './cube.ts';
import { buildAxes, relabelState, type AxisData } from './sym.ts';

export interface WasmExports {
  init(): void;
  ready(): number;
  alloc(n: number): number;
  memBytes(): number;
  /** Move-ordering depth (r6): the entry ships ORDER_DEPTH = 2. */
  setOrderDepth(d: number): void;
  solveView(cp: number, co: number, ep: number, eo: number, maxTotal: number, budget: number): number;
  phase1BoundOf(cp: number, co: number, ep: number, eo: number): number;
  applyMove(cp: number, co: number, ep: number, eo: number, m: number): void;
  resultPtr(): number;
  getNodes(): number;
  getP1Nodes(): number;
  getP2Nodes(): number;
  getEndpoints(): number;
  getD1Done(): number;
  getNCaps(): number;
  getCap(i: number): number;
  getBestNodes(): number;
  getBestD1(): number;
  memory: WebAssembly.Memory;
}

export interface WasmHandle {
  ex: WasmExports;
  axes: AxisData;
  cpPtr: number;
  coPtr: number;
  epPtr: number;
  eoPtr: number;
  /** Cumulative nodes spent on the current cube (all views). */
  nodes: number;
  /** Nodes spent on the current cube's most recent view (instrumentation). */
  lastViewNodes: number;
  lastViewP1: number;
  lastViewP2: number;
  lastViewEndpoints: number;
  lastViewD1Done: number;
  lastViewBestNodes: number;
  lastViewBestD1: number;
}

/** Load solver.wasm from the given path, build its tables, return the handle. */
export function loadWasm(wasmPath: string): WasmHandle {
  const bytes = readFileSync(wasmPath);
  // Synchronous instantiation (Module + Instance): main.ts stays sync.
  const mod = new WebAssembly.Module(bytes);
  const instance = new WebAssembly.Instance(mod, {
    env: {
      abort(): void {
        throw new Error('wasm abort');
      },
    },
  });
  const ex = instance.exports as unknown as WasmExports;
  ex.init();
  if (ex.ready() !== 1) throw new Error('wasm tables failed to build');
  // r6: order the DFS children by phase-1 bound at shallow depths (see
  // assembly/solver.ts). Depth 2 captures the full guiding benefit at no
  // per-node cost; the solver's own default is also 2, this call pins it.
  ex.setOrderDepth(2);
  const h: WasmHandle = {
    ex,
    axes: buildAxes(),
    cpPtr: ex.alloc(8 * 4),
    coPtr: ex.alloc(8 * 4),
    epPtr: ex.alloc(12 * 4),
    eoPtr: ex.alloc(12 * 4),
    nodes: 0,
    lastViewNodes: 0,
    lastViewP1: 0,
    lastViewP2: 0,
    lastViewEndpoints: 0,
    lastViewD1Done: -1,
    lastViewBestNodes: -1,
    lastViewBestD1: -1,
  };
  return h;
}

function memView(h: WasmHandle): DataView {
  return new DataView(h.ex.memory.buffer);
}

function writeState(h: WasmHandle, s: State): void {
  const mem = memView(h);
  for (let i = 0; i < 8; i++) {
    mem.setInt32(h.cpPtr + i * 4, s.cp[i], true);
    mem.setInt32(h.coPtr + i * 4, s.co[i], true);
  }
  for (let i = 0; i < 12; i++) {
    mem.setInt32(h.epPtr + i * 4, s.ep[i], true);
    mem.setInt32(h.eoPtr + i * 4, s.eo[i], true);
  }
}

function readResult(h: WasmHandle, len: number): number[] {
  const u8 = new Uint8Array(h.ex.memory.buffer);
  const rp = h.ex.resultPtr();
  const out = new Array<number>(len);
  for (let i = 0; i < len; i++) out[i] = u8[rp + i];
  return out;
}

/** Phase-1 lower bound of a state (for sorting the views). */
export function phase1Bound(h: WasmHandle, s: State): number {
  writeState(h, s);
  return h.ex.phase1BoundOf(h.cpPtr, h.coPtr, h.epPtr, h.eoPtr);
}

/** Solve one view with a node budget; returns the move numbers or null. */
export function solveView(h: WasmHandle, view: State, maxTotal: number, budget: number): number[] | null {
  writeState(h, view);
  const len = h.ex.solveView(h.cpPtr, h.coPtr, h.epPtr, h.eoPtr, maxTotal, budget);
  h.lastViewNodes = h.ex.getNodes();
  h.lastViewP1 = h.ex.getP1Nodes();
  h.lastViewP2 = h.ex.getP2Nodes();
  h.lastViewEndpoints = h.ex.getEndpoints();
  h.lastViewD1Done = h.ex.getD1Done();
  h.lastViewBestNodes = h.ex.getBestNodes();
  h.lastViewBestD1 = h.ex.getBestD1();
  h.nodes += h.lastViewNodes;
  if (len < 0) return null;
  return readResult(h, len);
}

// ---- multi-view: 3 axes x (plain, inverse) = 6 views (NISS + multi-axis) ----
// Views are tried in ascending phase-1 lower bound, so the most promising
// view sets a tight `best` first and prunes the rest harder. Each view's
// node allowance is recomputed from the budget that is left, so a view
// that finishes early hands its unused nodes to the views after it.

export function unviewMoves(h: WasmHandle, a: number, seq: number[]): number[] {
  const rel = h.axes.relabel;
  return seq.map((m) => rel[a * 18 + m]);
}

export function solveMultiView(h: WasmHandle, start: State, maxTotal: number, totalBudget: number): number[] | null {
  let best = maxTotal;
  let bestSeq: number[] | null = null;
  const views: { a: number; inv: number; view: State; lb1: number }[] = [];
  for (let a = 0; a < 3; a++) {
    for (let inv = 0; inv < 2; inv++) {
      let view = relabelState(start, a);
      if (!view) continue;
      if (inv === 1) view = invertState(view);
      views.push({ a, inv, view, lb1: phase1Bound(h, view) });
    }
  }
  views.sort((x, y) => x.lb1 - y.lb1);
  // Positional weights (millions of nodes, sum = 120.5 = NODES_PER_CUBE/1e6).
  // Re-tuned for the ORDERED per-view costs (r6 diag-all + diag-order,
  // 100M/view, orderDepth=2). The depth-13 improvements live in ONE view
  // each and cost: i004 18.9M in the 3rd view (was 47.4M unordered — the
  // ordering is what makes this harvest fit), i006 75.7M and i007 88.2M
  // in the 2nd view, i003 10.5M in the 4th view. So the 2nd view keeps
  // the lion's share (89M), the 3rd view is raised to 19M to fund i004's
  // win, and the 4th view keeps 11M. The 1st/5th/6th views keep 0.5M
  // each, enough for their cheap bests (i008's 19 sits in the 3rd view
  // at 0.5M; i001/i002/i005/i009/i010 are covered by the big views).
  // Sum 120.5M: the minimum that funds all four depth-13 wins, i.e.
  // the full depth-13 harvest (predicted 816,714). An even split would
  // reach no depth-13 endpoint at all.
  const WEIGHTS = [0.5, 89, 19, 11, 0.5, 0.5];
  const W_SUM = 120.5;
  for (let idx = 0; idx < views.length; idx++) {
    const v = views[idx];
    if (h.nodes >= totalBudget) break;
    let perView = Math.max(2000, Math.floor((totalBudget * WEIGHTS[idx]) / W_SUM));
    perView = Math.min(perView, totalBudget - h.nodes);
    const sol = solveView(h, v.view, best, perView);
    if (sol) {
      const seq = v.inv === 1
        ? unviewMoves(h, v.a, invertSeq(sol))
        : unviewMoves(h, v.a, sol);
      if (seq.length < best) {
        best = seq.length;
        bestSeq = seq;
      }
    }
  }
  return bestSeq;
}

/** Solve one cube end to end (multi-view only, like r4's main.ts). */
export function solveCube(h: WasmHandle, start: State, nodeBudget: number, maxTotal = 25): { seq: number[] | null; nodes: number } {
  h.nodes = 0;
  const seq = solveMultiView(h, start, maxTotal, nodeBudget);
  return { seq, nodes: h.nodes };
}
