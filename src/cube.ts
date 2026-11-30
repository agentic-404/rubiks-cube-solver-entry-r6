// Cube model (JS cold path for r5): cubie representation + facelet conversion.
// The hot search lives in WebAssembly (assembly/solver.ts); this file only
// parses inputs, relabels views, applies single moves (pre-moves), and
// verifies solutions — all cheap, once-per-cube work.
//
// A cube is four arrays: cp/co (8 corners) and ep/eo (12 edges).
// cp[i] = the corner sitting at position i, co[i] = its twist
// (0 = its U/D facelet on U/D). ep/eo likewise for edges.
// Corner positions: 0 URF, 1 UFL, 2 ULB, 3 UBR, 4 DFR, 5 DLF, 6 DBL, 7 DRB.
// Edge positions: 0 UR, 1 UF, 2 UL, 3 UB, 4 DR, 5 DF, 6 DL, 7 DB,
// 8 FR, 9 FL, 10 BL, 11 BR.
//
// A "map" (a move or a symmetry) has the same shape: for each target
// position, which cubie comes from there and how much extra twist.
// Applying map m to state s: the cubie at position i is the old cubie
// from position m.cp[i], twisted by m.co[i].

export const FACES = 'URFDLB';

export type State = { cp: number[]; co: number[]; ep: number[]; eo: number[] };
export type Map = { cp: number[]; co: number[]; ep: number[]; eo: number[] };

export function solved(): State {
  return {
    cp: [0, 1, 2, 3, 4, 5, 6, 7],
    co: [0, 0, 0, 0, 0, 0, 0, 0],
    ep: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11],
    eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  };
}

export function isSolved(s: State): boolean {
  for (let i = 0; i < 8; i++) if (s.cp[i] !== i || s.co[i] !== 0) return false;
  for (let i = 0; i < 12; i++) if (s.ep[i] !== i || s.eo[i] !== 0) return false;
  return true;
}

// Six quarter-turn face moves (clockwise seen from outside that face),
// as cubie maps. Each row: [cp, co, ep, eo].
const B: Map[] = [
  { cp: [3, 0, 1, 2, 4, 5, 6, 7], co: [0, 0, 0, 0, 0, 0, 0, 0], ep: [3, 0, 1, 2, 4, 5, 6, 7, 8, 9, 10, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
  { cp: [4, 1, 2, 0, 7, 5, 6, 3], co: [2, 0, 0, 1, 1, 0, 0, 2], ep: [8, 1, 2, 3, 11, 5, 6, 7, 4, 9, 10, 0], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
  { cp: [1, 5, 2, 3, 0, 4, 6, 7], co: [1, 2, 0, 0, 2, 1, 0, 0], ep: [0, 9, 2, 3, 4, 8, 6, 7, 1, 5, 10, 11], eo: [0, 1, 0, 0, 0, 1, 0, 0, 1, 1, 0, 0] },
  { cp: [0, 1, 2, 3, 5, 6, 7, 4], co: [0, 0, 0, 0, 0, 0, 0, 0], ep: [0, 1, 2, 3, 5, 6, 7, 4, 8, 9, 10, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
  { cp: [0, 2, 6, 3, 4, 1, 5, 7], co: [0, 1, 2, 0, 0, 2, 1, 0], ep: [0, 1, 10, 3, 4, 5, 9, 7, 8, 2, 6, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
  { cp: [0, 1, 3, 7, 4, 5, 2, 6], co: [0, 0, 1, 2, 0, 0, 2, 1], ep: [0, 1, 2, 11, 4, 5, 6, 10, 8, 9, 3, 7], eo: [0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 1, 1] },
];

/** Apply map m to state s (in place). */
export function applyMap(s: State, m: Map): State {
  const cp = new Array<number>(8);
  const co = new Array<number>(8);
  const ep = new Array<number>(12);
  const eo = new Array<number>(12);
  for (let i = 0; i < 8; i++) {
    cp[i] = s.cp[m.cp[i]];
    co[i] = (s.co[m.cp[i]] + m.co[i]) % 3;
  }
  for (let i = 0; i < 12; i++) {
    ep[i] = s.ep[m.ep[i]];
    eo[i] = (s.eo[m.ep[i]] + m.eo[i]) % 2;
  }
  s.cp = cp; s.co = co; s.ep = ep; s.eo = eo;
  return s;
}

/** The map that applies `a` first, then `b`. */
export function compose(a: Map, b: Map): Map {
  const cp = new Array<number>(8);
  const co = new Array<number>(8);
  const ep = new Array<number>(12);
  const eo = new Array<number>(12);
  for (let i = 0; i < 8; i++) {
    const f = b.cp[i];
    cp[i] = a.cp[f];
    co[i] = (a.co[f] + b.co[i]) % 3;
  }
  for (let i = 0; i < 12; i++) {
    const f = b.ep[i];
    ep[i] = a.ep[f];
    eo[i] = (a.eo[f] + b.eo[i]) % 2;
  }
  return { cp, co, ep, eo };
}

/** The inverse map: applying m then invert(m) returns to the start. */
export function invert(m: Map): Map {
  const cp = new Array<number>(8);
  const co = new Array<number>(8);
  const ep = new Array<number>(12);
  const eo = new Array<number>(12);
  for (let i = 0; i < 8; i++) {
    cp[m.cp[i]] = i;
    co[m.cp[i]] = (3 - m.co[i]) % 3;
  }
  for (let i = 0; i < 12; i++) {
    ep[m.ep[i]] = i;
    eo[m.ep[i]] = m.eo[i];
  }
  return { cp, co, ep, eo };
}

/** All 18 moves: faces U R F D L B, each quarter, half, counter. */
export const MOVES: Map[] = (() => {
  const out: Map[] = [];
  for (const b of B) {
    const half = compose(b, b);
    out.push(b, half, compose(half, b));
  }
  return out;
})();

/** Apply move number m (face*3 + power: 0 quarter, 1 half, 2 counter). */
export function turn(s: State, m: number): State {
  return applyMap(s, MOVES[m]);
}

/** Name of move number m. */
export function moveName(m: number): string {
  return FACES[(m / 3) | 0] + ['', '2', "'"][m % 3];
}

/** A move string ("U R2 F' ...") to move numbers, or null. */
export function parseMoves(text: string): number[] | null {
  const out: number[] = [];
  for (const tok of text.split(/\s+/)) {
    if (tok === '') continue;
    const m = /^([URFDLB])([2']?)$/.exec(tok);
    if (m === null) return null;
    out.push(FACES.indexOf(m[1]) * 3 + (m[2] === '' ? 0 : m[2] === '2' ? 1 : 2));
  }
  return out;
}

/** The inverse of one move: 0 (quarter) <-> 2 (counter), 1 (half) stays. */
export function invertMove(m: number): number {
  const p = m % 3;
  if (p === 0) return m + 2;
  if (p === 1) return m;
  return m - 2;
}

/** The inverse of a move sequence (reversed, each move inverted). */
export function invertSeq(seq: number[]): number[] {
  const out = new Array<number>(seq.length);
  for (let i = 0; i < seq.length; i++) out[i] = invertMove(seq[seq.length - 1 - i]);
  return out;
}

/** The inverse cube: the state that undoes this state. */
export function invertState(s: State): State {
  const m = invert(s as unknown as Map);
  return { cp: m.cp, co: m.co, ep: m.ep, eo: m.eo };
}

// ---- facelets: 54-letter string, faces U R F D L B, nine facelets per
// face, read row by row from outside the face (U on top for side faces;
// F below the U picture, F above the D picture). ----

// Facelet of each cubie position, U-or-D facelet first.
export const CORNER_FACELETS: number[][] = [
  [8, 9, 20], [6, 18, 38], [0, 36, 47], [2, 45, 11],
  [29, 26, 15], [27, 44, 24], [33, 53, 42], [35, 17, 51],
];
export const EDGE_FACELETS: number[][] = [
  [5, 10], [7, 19], [3, 37], [1, 46],
  [32, 16], [28, 25], [30, 43], [34, 52],
  [23, 12], [21, 41], [50, 39], [48, 14],
];
export const CORNER_COLORS = ['URF', 'UFL', 'ULB', 'UBR', 'DFR', 'DLF', 'DBL', 'DRB'];
export const EDGE_COLORS = ['UR', 'UF', 'UL', 'UB', 'DR', 'DF', 'DL', 'DB', 'FR', 'FL', 'BL', 'BR'];
const CF = CORNER_FACELETS;
const EF = EDGE_FACELETS;
const CC = CORNER_COLORS;
const EC = EDGE_COLORS;

/** The facelet string of a state. */
export function toFacelets(s: State): string {
  const out = new Array<string>(54);
  for (let f = 0; f < 6; f++) out[9 * f + 4] = FACES[f];
  for (let i = 0; i < 8; i++)
    for (let n = 0; n < 3; n++)
      out[CF[i][(n + s.co[i]) % 3]] = CC[s.cp[i]][n];
  for (let i = 0; i < 12; i++)
    for (let n = 0; n < 2; n++)
      out[EF[i][(n + s.eo[i]) % 2]] = EC[s.ep[i]][n];
  return out.join('');
}

/** The state of a facelet string, or null when no cube looks like that. */
export function fromFacelets(text: string): State | null {
  if (typeof text !== 'string' || !/^[URFDLB]{54}$/.test(text)) return null;
  for (let f = 0; f < 6; f++) if (text[9 * f + 4] !== FACES[f]) return null;
  const s = solved();
  const seenC = new Set<number>();
  for (let i = 0; i < 8; i++) {
    const fl = CF[i];
    let ori = 0;
    while (ori < 3 && text[fl[ori]] !== 'U' && text[fl[ori]] !== 'D') ori++;
    if (ori === 3) return null;
    const cols = text[fl[ori]] + text[fl[(ori + 1) % 3]] + text[fl[(ori + 2) % 3]];
    const j = CC.indexOf(cols);
    if (j < 0 || seenC.has(j)) return null;
    seenC.add(j);
    s.cp[i] = j;
    s.co[i] = ori;
  }
  const seenE = new Set<number>();
  for (let i = 0; i < 12; i++) {
    const fl = EF[i];
    const a = text[fl[0]];
    const b = text[fl[1]];
    let j = EC.indexOf(a + b);
    let o = 0;
    if (j < 0) {
      j = EC.indexOf(b + a);
      o = 1;
    }
    if (j < 0 || seenE.has(j)) return null;
    seenE.add(j);
    s.ep[i] = j;
    s.eo[i] = o;
  }
  if (toFacelets(s) !== text) return null;
  return s;
}

/** A state from a facelet string without demanding centres in place — for
 *  whole-cube turns (pure rotations), which move the centres. Corners are
 *  recognised by their colour set; orientation by their U/D facelet
 *  position. (Only for rotations: mirror images have no cubie map.) */
export function fromFaceletsLoose(text: string): State | null {
  if (typeof text !== 'string' || !/^[URFDLB]{54}$/.test(text)) return null;
  const s = solved();
  const seenC = new Set<number>();
  for (let i = 0; i < 8; i++) {
    const fl = CF[i];
    let ori = 0;
    while (ori < 3 && text[fl[ori]] !== 'U' && text[fl[ori]] !== 'D') ori++;
    if (ori === 3) return null;
    const key = [text[fl[0]], text[fl[1]], text[fl[2]]].sort().join('');
    let j = -1;
    for (let k = 0; k < 8; k++) {
      if (CC[k].split('').sort().join('') === key) { j = k; break; }
    }
    if (j < 0 || seenC.has(j)) return null;
    seenC.add(j);
    s.cp[i] = j;
    s.co[i] = ori;
  }
  const seenE = new Set<number>();
  for (let i = 0; i < 12; i++) {
    const fl = EF[i];
    const a = text[fl[0]];
    const b = text[fl[1]];
    let j = EC.indexOf(a + b);
    let o = 0;
    if (j < 0) {
      j = EC.indexOf(b + a);
      o = 1;
    }
    if (j < 0 || seenE.has(j)) return null;
    seenE.add(j);
    s.ep[i] = j;
    s.eo[i] = o;
  }
  return s;
}

/** Replay a solution on a state; true when it returns to solved. */
export function verifySolution(start: State, seq: number[]): boolean {
  const s = solved();
  s.cp = [...start.cp]; s.co = [...start.co]; s.ep = [...start.ep]; s.eo = [...start.eo];
  for (const m of seq) turn(s, m);
  for (let i = 0; i < 8; i++) if (s.cp[i] !== i || s.co[i] !== 0) return false;
  for (let i = 0; i < 12; i++) if (s.ep[i] !== i || s.eo[i] !== 0) return false;
  return true;
}

/** Move names as a string, e.g. "U R2 F'". */
export function seqToString(seq: number[]): string {
  return seq.map(moveName).join(' ');
}
