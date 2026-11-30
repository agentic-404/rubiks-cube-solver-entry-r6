// Rubiks Cube Solver r5 — WebAssembly core (AssemblyScript).
//
// A port of the r4 two-phase solver's hot path (coordinates, move tables,
// pruning tables, phase-1/phase-2 DFS) to WebAssembly, so the search runs
// at native speed and the phase-1 depth-13 tree (62-89M nodes per view,
// unreachable at JS speed) becomes reachable. The cold path — facelet
// parsing, whole-cube relabelling, view orchestration — stays in JS
// (main.ts) and calls into this module per view.
//
// Design rules for this file (AssemblyScript subset that compiles cleanly
// under --runtime stub, no GC, no closures, no strings, no exceptions):
// - All state lives in module-level typed arrays / StaticArrays.
// - The DFS is plain recursion with explicit parameters; the phase-1
//   endpoint callback is an ordinary function (onG1), not a closure.
// - Tables are built once by init() from the cube model by BFS.
// - The search counts nodes exactly like the JS solver, so the same
//   cube + budget must give the same solution and the same node count.
// - No wall-clock use anywhere: effort is node counts only.
//
// What is deliberately NOT here (lessons from r2/r3/r4):
// - No canonical transposition table (r3: unsound, pruned shorter paths).
// - No symmetry-strengthened bound (r4: exactly zero gain by construction).
// - No upper/lower/merge tables (built by r4 but never used by the search).

// ---- sizes ----
const N_TWIST: i32 = 2187;
const N_FLIP: i32 = 2048;
const N_SLICE: i32 = 495;
const N_ORDER: i32 = 24;
const N_SLICE_COMBO: i32 = 494;
const N_CP: i32 = 20160;
const N_EP: i32 = 20160;

// ---- faces / moves ----
// Move number m = face*3 + power (0 quarter, 1 half, 2 counter).
// Faces: 0 U, 1 R, 2 F, 3 D, 4 L, 5 B.
const FACE: StaticArray<i32> = [0, 0, 0, 1, 1, 1, 2, 2, 2, 3, 3, 3, 4, 4, 4, 5, 5, 5];
// Phase-2 moves: U, U2, U', R2, F2, D, D2, D', L2, B2.
const SUB_MOVES: StaticArray<i32> = [0, 1, 2, 4, 7, 9, 10, 11, 13, 16];
const IN_SUB: StaticArray<i32> = [1, 1, 1, 0, 1, 0, 0, 1, 0, 1, 1, 1, 0, 1, 0, 0, 1, 0];

// Six quarter-turn maps (cubie maps), face order U R F D L B.
// Each map: cp[8], co[8], ep[12], eo[12]. Verified against the kit's BASIC.
const BCP: StaticArray<i32> = [
  3, 0, 1, 2, 4, 5, 6, 7,
  4, 1, 2, 0, 7, 5, 6, 3,
  1, 5, 2, 3, 0, 4, 6, 7,
  0, 1, 2, 3, 5, 6, 7, 4,
  0, 2, 6, 3, 4, 1, 5, 7,
  0, 1, 3, 7, 4, 5, 2, 6,
];
const BCO: StaticArray<i32> = [
  0, 0, 0, 0, 0, 0, 0, 0,
  2, 0, 0, 1, 1, 0, 0, 2,
  1, 2, 0, 0, 2, 1, 0, 0,
  0, 0, 0, 0, 0, 0, 0, 0,
  0, 1, 2, 0, 0, 2, 1, 0,
  0, 0, 1, 2, 0, 0, 2, 1,
];
const BEP: StaticArray<i32> = [
  3, 0, 1, 2, 4, 5, 6, 7, 8, 9, 10, 11,
  8, 1, 2, 3, 11, 5, 6, 7, 4, 9, 10, 0,
  0, 9, 2, 3, 4, 8, 6, 7, 1, 5, 10, 11,
  0, 1, 2, 3, 5, 6, 7, 4, 8, 9, 10, 11,
  0, 1, 10, 3, 4, 5, 9, 7, 8, 2, 6, 11,
  0, 1, 2, 11, 4, 5, 6, 10, 8, 9, 3, 7,
];
const BEO: StaticArray<i32> = [
  0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
  0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
  0, 1, 0, 0, 0, 1, 0, 0, 1, 1, 0, 0,
  0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
  0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
  0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 1, 1,
];

// All 18 move maps, flat: MCP[m*8+i], MCO[m*8+i], MEP[m*12+i], MEO[m*12+i].
const MCP = new StaticArray<i32>(18 * 8);
const MCO = new StaticArray<i32>(18 * 8);
const MEP = new StaticArray<i32>(18 * 12);
const MEO = new StaticArray<i32>(18 * 12);

// Moves allowed after a move of face `last` (0..5, 6 = none yet), flat.
const NEXT1F = new StaticArray<i32>(7 * 18);
const NEXT1L = new StaticArray<i32>(7);
const NEXT2F = new StaticArray<i32>(7 * 18);
const NEXT2L = new StaticArray<i32>(7);

// ---- tables (allocated by init) ----
let TWIST: Int32Array = new Int32Array(0);
let FLIP: Int32Array = new Int32Array(0);
let CORNERPERM: Int32Array = new Int32Array(0);
let EDGEPERM: Int32Array = new Int32Array(0);
let SLICEMOVE: Int16Array = new Int16Array(0);
let ORDERMOVE: Int16Array = new Int16Array(0);
let SLICETWIST: Uint8Array = new Uint8Array(0);
let SLICEFLIP: Uint8Array = new Uint8Array(0);
let TWISTFLIP: Uint8Array = new Uint8Array(0);
let P2CORNERS: Uint8Array = new Uint8Array(0);
let P2EDGES: Uint8Array = new Uint8Array(0);
// BFS queue, sized for the largest table (twistFlip).
let BFS_Q: Int32Array = new Int32Array(0);

// ---- scratch (module-level, single-threaded use) ----
const TT_CO = new StaticArray<i32>(8);
const TT_W = new StaticArray<i32>(8);
const TT_EO = new StaticArray<i32>(12);
const TT_W12 = new StaticArray<i32>(12);
const TT_PERM = new StaticArray<i32>(12);
const TT_WP = new StaticArray<i32>(12);
const ENC_SEQ = new StaticArray<i32>(6);
const DEC_POS = new StaticArray<i32>(6);
const DEC_REST = new StaticArray<i32>(6);
const DEC_SEQ = new StaticArray<i32>(6);
// The view's start state (set by solveView / phase1BoundOf).
const G_CP = new StaticArray<i32>(8);
const G_CO = new StaticArray<i32>(8);
const G_EP = new StaticArray<i32>(12);
const G_EO = new StaticArray<i32>(12);
// Scratch G1 state for onG1.
const H_CP = new StaticArray<i32>(8);
const H_CO = new StaticArray<i32>(8);
const H_EP = new StaticArray<i32>(12);
const H_EO = new StaticArray<i32>(12);
// Temporary state for applyMove / phase1BoundOf.
const T_CP = new StaticArray<i32>(8);
const T_CO = new StaticArray<i32>(8);
const T_EP = new StaticArray<i32>(12);
const T_EO = new StaticArray<i32>(12);
// Temp copies for turnState.
const U_CP = new StaticArray<i32>(8);
const U_CO = new StaticArray<i32>(8);
const U_EP = new StaticArray<i32>(12);
const U_EO = new StaticArray<i32>(12);
// Coordinate outputs.
const P1C = new StaticArray<i32>(3);
const P2C = new StaticArray<i32>(4);
// Search buffers and counters.
const G_SEQ = new StaticArray<i32>(32);
const G_SEQ2 = new StaticArray<i32>(32);
const G_BESTSEQ = new StaticArray<i32>(32);
const G_CAPS = new StaticArray<i32>(32);
const G_RESULT = new StaticArray<u8>(32);
let G_NODES: i32 = 0;
let G_BUDGET: i32 = 0;
let G_BEST: i32 = 25;
let G_BESTLEN: i32 = -1;
let G_P1NODES: i32 = 0;
let G_P2NODES: i32 = 0;
let G_ENDPOINTS: i32 = 0;
let G_D1DONE: i32 = -1;
let G_NCAPS: i32 = 0;
let G_BESTNODES: i32 = -1;
let G_BESTD1: i32 = -1;
let READY: i32 = 0;

// ---- move ordering (r6) ----
// At shallow depths the DFS children are tried in ascending phase-1 bound
// (lowest first) instead of fixed face order, so the search is guided
// toward the endpoints that give short total solutions and finds them in
// far fewer nodes. Deeper levels keep fixed order: the sort cost there
// would dominate, and the shallow ordering already picks the region.
// Measured effect (r6 diag, 100M/view): i004's depth-13 win falls from
// 47.4M to 18.9M nodes (2.5x fewer); i006's from 78.8M to 75.7M; i007's
// main view is unchanged (88.3M -> 88.2M). Ordering can also push a win
// later where the winning path starts with high-bound moves (i007's
// second view: 22.1M -> 73.2M), so the view weights are re-tuned for the
// ordered costs (see src/wasm.ts).
// ORDER_DEPTH is settable (dev experiments); the entry ships a fixed value.
// Measured (r6 diag): depth 2 captures the full guiding benefit — i004's
// 15-move win at 47.4M nodes unordered drops to 18.9M — while deeper
// ordering (4/6/8) gives the same node counts at ~2x the per-node cost.
// So the entry ships ORDER_DEPTH = 2: same guidance, no slowdown.
let ORDER_DEPTH: i32 = 2;
export function setOrderDepth(d: i32): void {
  ORDER_DEPTH = d;
}
// Per-depth ordering scratch (14 levels x 18 children): move, twist, flip,
// slice, bound. One slice per depth, so recursion never clobbers a parent.
const ORD_M = new StaticArray<i32>(14 * 18);
const ORD_TW = new StaticArray<i32>(14 * 18);
const ORD_FL = new StaticArray<i32>(14 * 18);
const ORD_SL = new StaticArray<i32>(14 * 18);
const ORD_B = new StaticArray<i32>(14 * 18);

// ---- small integer helpers ----

function binom(n: i32, k: i32): i32 {
  if (k < 0 || k > n) return 0;
  let kk = k;
  if (kk > n - kk) kk = n - kk;
  let r: i32 = 1;
  for (let i = 0; i < kk; i++) r = (r * (n - i)) / (i + 1);
  return r;
}

function fact(n: i32): i32 {
  let r: i32 = 1;
  for (let i = 2; i <= n; i++) r *= i;
  return r;
}

function twistOf(co: StaticArray<i32>): i32 {
  let v: i32 = 0;
  for (let i = 0; i < 7; i++) v = v * 3 + co[i];
  return v;
}

function twistToCo(v0: i32, co: StaticArray<i32>): void {
  let v = v0;
  let sum: i32 = 0;
  for (let i = 6; i >= 0; i--) {
    co[i] = v % 3;
    sum += co[i];
    v = v / 3;
  }
  co[7] = (3 - (sum % 3)) % 3;
}

function flipOf(eo: StaticArray<i32>): i32 {
  let v: i32 = 0;
  for (let i = 0; i < 11; i++) v = v * 2 + eo[i];
  return v;
}

function flipToEo(v0: i32, eo: StaticArray<i32>): void {
  let v = v0;
  let sum: i32 = 0;
  for (let i = 10; i >= 0; i--) {
    eo[i] = v % 2;
    sum += eo[i];
    v = v / 2;
  }
  eo[11] = (2 - (sum % 2)) % 2;
}

/** Subset coordinate of perm: cubies lo..hi, value = combo*k! + order. */
function subsetEncode(perm: StaticArray<i32>, lo: i32, hi: i32, n: i32): i32 {
  const k = hi - lo + 1;
  let combo: i32 = 0;
  let placed: i32 = 0;
  for (let j = 0; j < n; j++) {
    const v = perm[j];
    if (v >= lo && v <= hi) {
      combo += binom(j, placed + 1);
      ENC_SEQ[placed] = v - lo;
      placed++;
    }
  }
  let order: i32 = 0;
  for (let i = 0; i < k; i++) {
    let smaller: i32 = 0;
    for (let j = i + 1; j < k; j++) if (ENC_SEQ[j] < ENC_SEQ[i]) smaller++;
    order = order * (k - i) + smaller;
  }
  return combo * fact(k) + order;
}

/** Write a subset coordinate into out (cubies lo..hi placed, rest -1). */
function subsetDecode(value: i32, lo: i32, hi: i32, n: i32, out: StaticArray<i32>): void {
  const k = hi - lo + 1;
  const f = fact(k);
  let combo = value / f;
  let order = value % f;
  for (let i = k - 1; i >= 0; i--) {
    let p = n - 1;
    while (binom(p, i + 1) > combo) p--;
    DEC_POS[i] = p;
    combo -= binom(p, i + 1);
  }
  for (let v = 0; v < k; v++) DEC_REST[v] = v;
  for (let i = 0; i < k; i++) {
    const d = fact(k - 1 - i);
    const idx = order / d;
    order %= d;
    DEC_SEQ[i] = DEC_REST[idx];
    for (let j = idx; j < k - 1; j++) DEC_REST[j] = DEC_REST[j + 1];
  }
  for (let j = 0; j < n; j++) out[j] = -1;
  for (let i = 0; i < k; i++) out[DEC_POS[i]] = lo + DEC_SEQ[i];
}

function cornerParity(cp: StaticArray<i32>): i32 {
  let inv: i32 = 0;
  for (let i = 0; i < 8; i++)
    for (let j = i + 1; j < 8; j++) if (cp[i] > cp[j]) inv++;
  return inv & 1;
}

// ---- move-map composition (init-time) ----

/** out = the map that applies a first, then b (indices into the flat arrays). */
function composeInto(a: i32, b: i32, o: i32): void {
  for (let i = 0; i < 8; i++) {
    const f = MCP[b * 8 + i];
    MCP[o * 8 + i] = MCP[a * 8 + f];
    MCO[o * 8 + i] = (MCO[a * 8 + f] + MCO[b * 8 + i]) % 3;
  }
  for (let i = 0; i < 12; i++) {
    const f = MEP[b * 12 + i];
    MEP[o * 12 + i] = MEP[a * 12 + f];
    MEO[o * 12 + i] = (MEO[a * 12 + f] + MEO[b * 12 + i]) % 2;
  }
}

function buildMoveMaps(): void {
  for (let f = 0; f < 6; f++) {
    for (let i = 0; i < 8; i++) {
      MCP[f * 3 * 8 + i] = BCP[f * 8 + i];
      MCO[f * 3 * 8 + i] = BCO[f * 8 + i];
    }
    for (let i = 0; i < 12; i++) {
      MEP[f * 3 * 12 + i] = BEP[f * 12 + i];
      MEO[f * 3 * 12 + i] = BEO[f * 12 + i];
    }
    composeInto(f * 3, f * 3, f * 3 + 1);
    composeInto(f * 3 + 1, f * 3, f * 3 + 2);
  }
  for (let last = 0; last < 7; last++) {
    let n1: i32 = 0;
    let n2: i32 = 0;
    for (let f = 0; f < 6; f++) {
      if (last === 6 || (f !== last && f !== last - 3)) {
        for (let p = 0; p < 3; p++) {
          NEXT1F[last * 18 + n1] = f * 3 + p;
          n1++;
        }
      }
    }
    NEXT1L[last] = n1;
    for (let k = 0; k < 10; k++) {
      const m = SUB_MOVES[k];
      const f = m / 3;
      if (last === 6 || (f !== last && f !== last - 3)) {
        NEXT2F[last * 18 + n2] = m;
        n2++;
      }
    }
    NEXT2L[last] = n2;
  }
}

// ---- move tables (init-time) ----

function twistTable(): Int32Array {
  const t = new Int32Array(N_TWIST * 18);
  for (let i = 0; i < N_TWIST; i++) {
    twistToCo(i, TT_CO);
    for (let m = 0; m < 18; m++) {
      for (let j = 0; j < 8; j++) TT_W[j] = (TT_CO[MCP[m * 8 + j]] + MCO[m * 8 + j]) % 3;
      t[i * 18 + m] = twistOf(TT_W);
    }
  }
  return t;
}

function flipTable(): Int32Array {
  const t = new Int32Array(N_FLIP * 18);
  for (let i = 0; i < N_FLIP; i++) {
    flipToEo(i, TT_EO);
    for (let m = 0; m < 18; m++) {
      for (let j = 0; j < 12; j++) TT_W12[j] = (TT_EO[MEP[m * 12 + j]] + MEO[m * 12 + j]) % 2;
      t[i * 18 + m] = flipOf(TT_W12);
    }
  }
  return t;
}

/** Move table of one subset coordinate (corners when corners=true). */
function subsetTable(size: i32, lo: i32, hi: i32, n: i32, corners: bool): Int32Array {
  const t = new Int32Array(size * 18);
  for (let i = 0; i < size; i++) {
    subsetDecode(i, lo, hi, n, TT_PERM);
    for (let m = 0; m < 18; m++) {
      for (let j = 0; j < n; j++) {
        TT_WP[j] = corners ? TT_PERM[MCP[m * 8 + j]] : TT_PERM[MEP[m * 12 + j]];
      }
      t[i * 18 + m] = subsetEncode(TT_WP, lo, hi, n);
    }
  }
  return t;
}

// ---- BFS pruning tables (one runner, kind selects the transition) ----

function parityAfter(p: i32, m: i32): i32 {
  return p ^ (m % 3 === 1 ? 0 : 1);
}

/**
 * BFS over one projection. kind: 0 sliceTwist, 1 sliceFlip, 2 twistFlip,
 * 3 phase2Corners, 4 phase2Edges. moves/nMoves: ALL (18) or SUB_MOVES (10).
 */
function bfsRun(t: Uint8Array, size: i32, root: i32, kind: i32, moves: StaticArray<i32>, nMoves: i32): void {
  t.fill(255);
  BFS_Q[0] = root;
  t[root] = 0;
  let head: i32 = 0;
  let tail: i32 = 1;
  let done: i32 = 1;
  while (head < tail) {
    const at = BFS_Q[head++];
    const d = t[at] + 1;
    for (let k = 0; k < nMoves; k++) {
      const m = moves[k];
      let to: i32 = -1;
      if (kind === 0) {
        const s = at % N_SLICE;
        const tw = at / N_SLICE;
        to = TWIST[tw * 18 + m] * N_SLICE + SLICEMOVE[s * 18 + m];
      } else if (kind === 1) {
        const s = at % N_SLICE;
        const fl = at / N_SLICE;
        to = FLIP[fl * 18 + m] * N_SLICE + SLICEMOVE[s * 18 + m];
      } else if (kind === 2) {
        const fl = at % N_FLIP;
        const tw = at / N_FLIP;
        to = TWIST[tw * 18 + m] * N_FLIP + FLIP[fl * 18 + m];
      } else if (kind === 3) {
        const p = at % 2;
        const o = (at / 2) % N_ORDER;
        const c = at / (2 * N_ORDER);
        to = (CORNERPERM[c * 18 + m] * N_ORDER + ORDERMOVE[o * 18 + m]) * 2 + parityAfter(p, m);
      } else {
        const p = at % 2;
        const o = (at / 2) % N_ORDER;
        const c = at / (2 * N_ORDER);
        to = (EDGEPERM[c * 18 + m] * N_ORDER + ORDERMOVE[o * 18 + m]) * 2 + parityAfter(p, m);
      }
      if (t[to] === 255) {
        t[to] = d;
        BFS_Q[tail++] = to;
        if (++done === size) return;
      }
    }
  }
}

const ALL_MOVES: StaticArray<i32> = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17];

/** Build every table the search uses. Called once by JS before solving. */
export function init(): void {
  buildMoveMaps();
  TWIST = twistTable();
  FLIP = flipTable();
  const sliceEdges = subsetTable(11880, 8, 11, 12, false);
  CORNERPERM = subsetTable(N_CP, 0, 5, 8, true);
  EDGEPERM = subsetTable(N_EP, 0, 5, 12, false);
  SLICEMOVE = new Int16Array(N_SLICE * 18);
  for (let s = 0; s < N_SLICE; s++)
    for (let m = 0; m < 18; m++)
      SLICEMOVE[s * 18 + m] = ((sliceEdges[(s * N_ORDER) * 18 + m] / N_ORDER) as i16);
  ORDERMOVE = new Int16Array(N_ORDER * 18);
  for (let p = 0; p < N_ORDER; p++)
    for (let m = 0; m < 18; m++)
      ORDERMOVE[p * 18 + m] = (sliceEdges[(N_SLICE_COMBO * N_ORDER + p) * 18 + m] % N_ORDER) as i16;
  BFS_Q = new Int32Array(N_TWIST * N_FLIP);
  SLICETWIST = new Uint8Array(N_SLICE * N_TWIST);
  bfsRun(SLICETWIST, N_SLICE * N_TWIST, N_SLICE_COMBO, 0, ALL_MOVES, 18);
  SLICEFLIP = new Uint8Array(N_SLICE * N_FLIP);
  bfsRun(SLICEFLIP, N_SLICE * N_FLIP, N_SLICE_COMBO, 1, ALL_MOVES, 18);
  TWISTFLIP = new Uint8Array(N_TWIST * N_FLIP);
  bfsRun(TWISTFLIP, N_TWIST * N_FLIP, 0, 2, ALL_MOVES, 18);
  P2CORNERS = new Uint8Array(N_ORDER * N_CP * 2);
  bfsRun(P2CORNERS, N_ORDER * N_CP * 2, 0, 3, SUB_MOVES, 10);
  P2EDGES = new Uint8Array(N_ORDER * N_EP * 2);
  bfsRun(P2EDGES, N_ORDER * N_EP * 2, 0, 4, SUB_MOVES, 10);
  READY = 1;
}

export function ready(): i32 {
  return READY;
}

// ---- coordinates of a state ----

function phase1Coords(cp: StaticArray<i32>, co: StaticArray<i32>, ep: StaticArray<i32>, eo: StaticArray<i32>): void {
  P1C[0] = twistOf(co);
  P1C[1] = flipOf(eo);
  P1C[2] = subsetEncode(ep, 8, 11, 12) / N_ORDER;
}

function phase2Coords(cp: StaticArray<i32>, co: StaticArray<i32>, ep: StaticArray<i32>, eo: StaticArray<i32>): void {
  P2C[0] = subsetEncode(cp, 0, 5, 8);
  P2C[1] = subsetEncode(ep, 0, 5, 12);
  P2C[2] = subsetEncode(ep, 8, 11, 12) % N_ORDER;
  P2C[3] = cornerParity(cp);
}

/** Lower bound on the distance to G1: max of the three pair PDBs. */
function boundPhase1(tw: i32, fl: i32, sl: i32): i32 {
  let b: i32 = TWISTFLIP[tw * 2048 + fl];
  const b2: i32 = SLICETWIST[tw * N_SLICE + sl];
  if (b2 > b) b = b2;
  const b3: i32 = SLICEFLIP[fl * N_SLICE + sl];
  if (b3 > b) b = b3;
  return b;
}

// ---- applying a move to a cubie state (in place) ----

function turnState(cp: StaticArray<i32>, co: StaticArray<i32>, ep: StaticArray<i32>, eo: StaticArray<i32>, m: i32): void {
  for (let i = 0; i < 8; i++) { U_CP[i] = cp[i]; U_CO[i] = co[i]; }
  for (let i = 0; i < 12; i++) { U_EP[i] = ep[i]; U_EO[i] = eo[i]; }
  for (let i = 0; i < 8; i++) {
    cp[i] = U_CP[MCP[m * 8 + i]];
    co[i] = (U_CO[MCP[m * 8 + i]] + MCO[m * 8 + i]) % 3;
  }
  for (let i = 0; i < 12; i++) {
    ep[i] = U_EP[MEP[m * 12 + i]];
    eo[i] = (U_EO[MEP[m * 12 + i]] + MEO[m * 12 + i]) % 2;
  }
}

// ---- phase 2: DFS inside the subgroup ----

function dfsPhase2(cp: i32, ep: i32, so: i32, par: i32, depth: i32, maxDepth: i32, lastFace: i32): i32 {
  G_NODES++;
  G_P2NODES++;
  if (G_NODES > G_BUDGET) return -1;
  let b: i32 = P2CORNERS[(cp * N_ORDER + so) * 2 + par];
  const b2: i32 = P2EDGES[(ep * N_ORDER + so) * 2 + par];
  if (b2 > b) b = b2;
  if (b > maxDepth - depth) return -1;
  if (cp == 0 && ep == 0 && so == 0 && par == 0) return depth;
  if (depth == maxDepth) return -1;
  const n = NEXT2L[lastFace];
  for (let i = 0; i < n; i++) {
    const m = NEXT2F[lastFace * 18 + i];
    const ncp = CORNERPERM[cp * 18 + m];
    const nep = EDGEPERM[ep * 18 + m];
    const nso = ORDERMOVE[so * 18 + m];
    const npar = par ^ (m % 3 == 1 ? 0 : 1);
    G_SEQ2[depth] = m;
    const r = dfsPhase2(ncp, nep, nso, npar, depth + 1, maxDepth, FACE[m]);
    if (r >= 0) return r;
    if (G_NODES > G_BUDGET) return -1;
  }
  return -1;
}

function solvePhase2(cp: i32, ep: i32, so: i32, par: i32, maxDepth: i32, lastFace: i32): i32 {
  let lb: i32 = P2CORNERS[(cp * N_ORDER + so) * 2 + par];
  const lb2: i32 = P2EDGES[(ep * N_ORDER + so) * 2 + par];
  if (lb2 > lb) lb = lb2;
  for (let d = lb; d <= maxDepth; d++) {
    if (G_NODES > G_BUDGET) return -1;
    const r = dfsPhase2(cp, ep, so, par, 0, d, lastFace);
    if (r >= 0) return r;
  }
  return -1;
}

// ---- phase 1: DFS to exactly maxDepth, via onG1 at each endpoint ----

function onG1(d1len: i32): i32 {
  G_ENDPOINTS++;
  for (let i = 0; i < 8; i++) { H_CP[i] = G_CP[i]; H_CO[i] = G_CO[i]; }
  for (let i = 0; i < 12; i++) { H_EP[i] = G_EP[i]; H_EO[i] = G_EO[i]; }
  for (let i = 0; i < d1len; i++) turnState(H_CP, H_CO, H_EP, H_EO, G_SEQ[i]);
  phase2Coords(H_CP, H_CO, H_EP, H_EO);
  const cp = P2C[0];
  const ep = P2C[1];
  const so = P2C[2];
  const par = P2C[3];
  let lb2: i32 = P2CORNERS[(cp * N_ORDER + so) * 2 + par];
  const l2: i32 = P2EDGES[(ep * N_ORDER + so) * 2 + par];
  if (l2 > lb2) lb2 = l2;
  if (d1len + lb2 >= G_BEST) return 0;
  const lastFace2 = d1len == 0 ? 6 : FACE[G_SEQ[d1len - 1]];
  const p2len = solvePhase2(cp, ep, so, par, G_BEST - d1len - 1, lastFace2);
  if (p2len >= 0) {
    const total = d1len + p2len;
    if (total < G_BEST) {
      G_BEST = total;
      G_BESTNODES = G_NODES;
      G_BESTD1 = d1len;
      for (let i = 0; i < d1len; i++) G_BESTSEQ[i] = G_SEQ[i];
      for (let i = 0; i < p2len; i++) G_BESTSEQ[d1len + i] = G_SEQ2[i];
      G_BESTLEN = total;
    }
  }
  return G_NODES > G_BUDGET ? 1 : 0;
}

function dfsPhase1(tw: i32, fl: i32, sl: i32, depth: i32, maxDepth: i32, lastFace: i32, bound: i32): i32 {
  G_NODES++;
  G_P1NODES++;
  if (G_NODES > G_BUDGET) return 1;
  if (depth == maxDepth) {
    if (tw == 0 && fl == 0 && sl == N_SLICE_COMBO) {
      if (depth == 0 || IN_SUB[G_SEQ[depth - 1]] == 0) return onG1(depth);
    }
    return 0;
  }
  if (bound > maxDepth - depth) return 0;
  const tw18 = tw * 18;
  const fl18 = fl * 18;
  const sl18 = sl * 18;
  const n = NEXT1L[lastFace];
  if (depth < ORDER_DEPTH) {
    // Order the children by phase-1 bound, lowest first (stable insertion
    // sort: ties keep the fixed face order, so the search stays deterministic).
    const base = depth * 18;
    for (let i = 0; i < n; i++) {
      const m = NEXT1F[lastFace * 18 + i];
      const ntw = TWIST[tw18 + m];
      const nfl = FLIP[fl18 + m];
      const nsl = SLICEMOVE[sl18 + m];
      ORD_M[base + i] = m;
      ORD_TW[base + i] = ntw;
      ORD_FL[base + i] = nfl;
      ORD_SL[base + i] = nsl;
      ORD_B[base + i] = boundPhase1(ntw, nfl, nsl);
    }
    for (let i = 1; i < n; i++) {
      const bm = ORD_B[base + i];
      const mm = ORD_M[base + i];
      const twm = ORD_TW[base + i];
      const flm = ORD_FL[base + i];
      const slm = ORD_SL[base + i];
      let j = i - 1;
      while (j >= 0 && ORD_B[base + j] > bm) {
        ORD_B[base + j + 1] = ORD_B[base + j];
        ORD_M[base + j + 1] = ORD_M[base + j];
        ORD_TW[base + j + 1] = ORD_TW[base + j];
        ORD_FL[base + j + 1] = ORD_FL[base + j];
        ORD_SL[base + j + 1] = ORD_SL[base + j];
        j--;
      }
      ORD_B[base + j + 1] = bm;
      ORD_M[base + j + 1] = mm;
      ORD_TW[base + j + 1] = twm;
      ORD_FL[base + j + 1] = flm;
      ORD_SL[base + j + 1] = slm;
    }
    for (let i = 0; i < n; i++) {
      const m = ORD_M[base + i];
      G_SEQ[depth] = m;
      const stop = dfsPhase1(ORD_TW[base + i], ORD_FL[base + i], ORD_SL[base + i], depth + 1, maxDepth, FACE[m], ORD_B[base + i]);
      if (stop == 1) return 1;
    }
    return 0;
  }
  for (let i = 0; i < n; i++) {
    const m = NEXT1F[lastFace * 18 + i];
    const ntw = TWIST[tw18 + m];
    const nfl = FLIP[fl18 + m];
    const nsl = SLICEMOVE[sl18 + m];
    G_SEQ[depth] = m;
    const stop = dfsPhase1(ntw, nfl, nsl, depth + 1, maxDepth, FACE[m], boundPhase1(ntw, nfl, nsl));
    if (stop == 1) return 1;
  }
  return 0;
}

// ---- one view: iterative deepening over phase-1 depth ----

function solveOne(maxTotal: i32): i32 {
  phase1Coords(G_CP, G_CO, G_EP, G_EO);
  const tw0 = P1C[0];
  const fl0 = P1C[1];
  const sl0 = P1C[2];
  const lb1 = boundPhase1(tw0, fl0, sl0);
  G_BEST = maxTotal;
  G_BESTLEN = -1;
  G_BESTNODES = -1;
  G_BESTD1 = -1;
  G_NCAPS = 0;
  G_D1DONE = -1;
  for (let d1 = lb1; d1 < G_BEST; d1++) {
    if (G_NODES > G_BUDGET) break;
    const aborted = dfsPhase1(tw0, fl0, sl0, 0, d1, 6, lb1);
    G_CAPS[G_NCAPS] = G_NODES;
    G_NCAPS++;
    if (aborted == 0) G_D1DONE = d1;
    if (aborted == 1 && G_NODES > G_BUDGET) break;
    if (d1 + 1 >= G_BEST) break;
  }
  return G_BESTLEN;
}

// ---- JS-facing exports ----

/**
 * Solve one view (one axis, optionally inverted) of the cube whose cubie
 * arrays sit at the given pointers (8+8+12+12 i32s in linear memory).
 * Writes the best move sequence (bytes 0..17) to the result buffer and
 * returns its length, or -1 when nothing fits in the node budget.
 * Node counting matches the JS solver exactly for the same cube/budget.
 */
export function solveView(cpPtr: i32, coPtr: i32, epPtr: i32, eoPtr: i32, maxTotal: i32, budget: i32): i32 {
  for (let i = 0; i < 8; i++) {
    G_CP[i] = load<i32>(changetype<usize>(cpPtr + i * 4));
    G_CO[i] = load<i32>(changetype<usize>(coPtr + i * 4));
  }
  for (let i = 0; i < 12; i++) {
    G_EP[i] = load<i32>(changetype<usize>(epPtr + i * 4));
    G_EO[i] = load<i32>(changetype<usize>(eoPtr + i * 4));
  }
  G_NODES = 0;
  G_BUDGET = budget;
  G_P1NODES = 0;
  G_P2NODES = 0;
  G_ENDPOINTS = 0;
  const len = solveOne(maxTotal);
  if (len >= 0) {
    for (let i = 0; i < len; i++) G_RESULT[i] = G_BESTSEQ[i] as u8;
  }
  return len;
}

/** Phase-1 lower bound of the cube at the given pointers (for view sorting). */
export function phase1BoundOf(cpPtr: i32, coPtr: i32, epPtr: i32, eoPtr: i32): i32 {
  for (let i = 0; i < 8; i++) {
    T_CP[i] = load<i32>(changetype<usize>(cpPtr + i * 4));
    T_CO[i] = load<i32>(changetype<usize>(coPtr + i * 4));
  }
  for (let i = 0; i < 12; i++) {
    T_EP[i] = load<i32>(changetype<usize>(epPtr + i * 4));
    T_EO[i] = load<i32>(changetype<usize>(eoPtr + i * 4));
  }
  phase1Coords(T_CP, T_CO, T_EP, T_EO);
  return boundPhase1(P1C[0], P1C[1], P1C[2]);
}

/** Apply move m (0..17) in place to the cubie arrays at the pointers. */
export function applyMove(cpPtr: i32, coPtr: i32, epPtr: i32, eoPtr: i32, m: i32): void {
  for (let i = 0; i < 8; i++) {
    T_CP[i] = load<i32>(changetype<usize>(cpPtr + i * 4));
    T_CO[i] = load<i32>(changetype<usize>(coPtr + i * 4));
  }
  for (let i = 0; i < 12; i++) {
    T_EP[i] = load<i32>(changetype<usize>(epPtr + i * 4));
    T_EO[i] = load<i32>(changetype<usize>(eoPtr + i * 4));
  }
  turnState(T_CP, T_CO, T_EP, T_EO, m);
  for (let i = 0; i < 8; i++) {
    store<i32>(changetype<usize>(cpPtr + i * 4), T_CP[i]);
    store<i32>(changetype<usize>(coPtr + i * 4), T_CO[i]);
  }
  for (let i = 0; i < 12; i++) {
    store<i32>(changetype<usize>(epPtr + i * 4), T_EP[i]);
    store<i32>(changetype<usize>(eoPtr + i * 4), T_EO[i]);
  }
}

export function resultPtr(): i32 {
  return changetype<i32>(G_RESULT);
}

export function getNodes(): i32 {
  return G_NODES;
}

export function getP1Nodes(): i32 {
  return G_P1NODES;
}

export function getP2Nodes(): i32 {
  return G_P2NODES;
}

export function getEndpoints(): i32 {
  return G_ENDPOINTS;
}

export function getD1Done(): i32 {
  return G_D1DONE;
}

export function getNCaps(): i32 {
  return G_NCAPS;
}

export function getCap(i: i32): i32 {
  return G_CAPS[i];
}

/** Node count when the best solution was found (-1 if none). */
export function getBestNodes(): i32 {
  return G_BESTNODES;
}

/** Phase-1 depth at which the best solution was found (-1 if none). */
export function getBestD1(): i32 {
  return G_BESTD1;
}

// ---- raw memory allocation for JS callers ----

/** Allocate n bytes in linear memory and return the pointer (JS-owned scratch). */
export function alloc(n: i32): i32 {
  return heap.alloc(n) as i32;
}

/** Current linear memory size in bytes. */
export function memBytes(): i32 {
  return memory.size() * 65536;
}
