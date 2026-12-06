import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// Rubik's Cube two-phase solver (Kociemba), written from scratch for the
// make.fun bounty "Build the best Rubik's Cube solver, 6 December 2026".
// Plain JavaScript (no TypeScript annotations) so it runs as main.ts under
// Node 22's native type stripping, and under plain node as .mjs.
//
// Design: the six face turns are derived from 3D geometry at startup (a
// facelet's position in space, rotated about the face axis), and every
// coordinate, move table and pruning table is built from those turns. The
// search is the classic two-phase IDA*: phase 1 reaches the subgroup
// <U, D, R2, F2, L2, B2>, phase 2 solves inside it. It counts search nodes,
// never the wall clock, so two runs write identical bytes.

const FACES = 'URFDLB';

// ---------------------------------------------------------------- 3D geometry
// Axes: +x = R, +y = U, +z = F. A facelet slot is (face, row, col), rows and
// columns as the face is seen from outside, U up for the side faces, F at the
// bottom of U's picture and at the top of D's.
function slotPoint(face, r, c) {
  switch (face) {
    case 0: return [c - 1, 1, r - 1];   // U
    case 1: return [1, 1 - r, 1 - c];   // R
    case 2: return [c - 1, 1 - r, 1];   // F
    case 3: return [c - 1, -1, 1 - r];  // D
    case 4: return [-1, 1 - r, c - 1];  // L
    case 5: return [1 - c, 1 - r, -1];  // B
  }
}
const NORMALS = [[0, 1, 0], [1, 0, 0], [0, 0, 1], [0, -1, 0], [-1, 0, 0], [0, 0, -1]];
// slot index (face, normal) -> slot number, for looking a rotated facelet up.
const SLOT_BY_POINT_NORMAL = new Map();
for (let f = 0; f < 6; f++) for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++)
  SLOT_BY_POINT_NORMAL.set(slotPoint(f, r, c).join(',') + '|' + NORMALS[f].join(','), f * 9 + r * 3 + c);
function slotOf(point, normal) { return SLOT_BY_POINT_NORMAL.get(point.join(',') + '|' + normal.join(',')); }
// A clockwise quarter turn of a face, as seen looking at it, is a -90 degree
// rotation about the face's outward axis (right-hand rule). The six, written
// out: U and D turn about y, R and L about x, F and B about z.
const ROT = [
  ([x, y, z]) => [-z, y, x],   // U: -90 about +y
  ([x, y, z]) => [x, z, -y],   // R: -90 about +x
  ([x, y, z]) => [y, -x, z],   // F: -90 about +z
  ([x, y, z]) => [z, y, -x],   // D: -90 about -y
  ([x, y, z]) => [x, -z, y],   // L: -90 about -x
  ([x, y, z]) => [-y, x, z],   // B: -90 about -z
];
// The layer a face turn moves: the facelets whose point sits on the face's
// plane (axis coordinate at the face's extreme). [axis index, extreme value]
const LAYER = [[1, 1], [0, 1], [2, 1], [1, -1], [0, -1], [2, -1]];
// SLOT_PERM[m]: the slot a facelet at slot s moves to under move m (face*3+power).
const SLOT_PERM = [];
for (let face = 0; face < 6; face++) {
  const rot = ROT[face];
  const [axis, extreme] = LAYER[face];
  const quarter = new Array(54);
  for (let s = 0; s < 54; s++) {
    const f = (s / 9) | 0, rest = s % 9, r = (rest / 3) | 0, c = rest % 3;
    const p = slotPoint(f, r, c);
    quarter[s] = p[axis] === extreme ? slotOf(rot(p), rot(NORMALS[f])) : s;
  }
  SLOT_PERM.push(quarter);
  const half = quarter.map((t) => quarter[t]);
  const inv = quarter.map((t) => half[t]);
  SLOT_PERM.push(half);
  SLOT_PERM.push(inv);
}

// ---------------------------------------------------------------- cubie model
// Corner and edge positions, in the order of their colour names, with their
// 3D points. A corner's name lists its faces U/D first, then the two sides.
const CORNER_NAMES = ['URF', 'UFL', 'ULB', 'UBR', 'DFR', 'DLF', 'DBL', 'DRB'];
const CORNER_POINTS = [[1, 1, 1], [-1, 1, 1], [-1, 1, -1], [1, 1, -1], [1, -1, 1], [-1, -1, 1], [-1, -1, -1], [1, -1, -1]];
const EDGE_NAMES = ['UR', 'UF', 'UL', 'UB', 'DR', 'DF', 'DL', 'DB', 'FR', 'FL', 'BL', 'BR'];
const EDGE_POINTS = [[1, 1, 0], [0, 1, 1], [-1, 1, 0], [0, 1, -1], [1, -1, 0], [0, -1, 1], [-1, -1, 0], [0, -1, -1], [1, 0, 1], [-1, 0, 1], [-1, 0, -1], [1, 0, -1]];
// CORNER_FACELET[p][n] / EDGE_FACELET[p][n]: the slot of position p's n-th
// facelet, in the order of the position's colour name.
function faceletSlots(names, points) {
  return points.map((pt, p) => names[p].split('').map((ch) => slotOf(pt, NORMALS[FACES.indexOf(ch)])));
}
const CORNER_FACELET = faceletSlots(CORNER_NAMES, CORNER_POINTS);
const EDGE_FACELET = faceletSlots(EDGE_NAMES, EDGE_POINTS);
function positionBySlots(faceletTable) {
  const m = new Map();
  faceletTable.forEach((slots, p) => m.set([...slots].sort((a, b) => a - b).join(','), p));
  return m;
}
const CORNER_BY_SLOTS = positionBySlots(CORNER_FACELET);
const EDGE_BY_SLOTS = positionBySlots(EDGE_FACELET);
// The six face turns as cubie permutations and orientation changes, derived
// from the slot permutations: the cubie now at a position is the one whose
// facelets were at the pre-image slots, and its orientation is where its
// U/D (corner) or first-colour (edge) facelet landed.
function deriveBasic() {
  const basics = [];
  for (let face = 0; face < 6; face++) {
    const perm = SLOT_PERM[face * 3];
    const inv = new Array(54);
    for (let s = 0; s < 54; s++) inv[perm[s]] = s;
    const cp = new Array(8), co = new Array(8), ep = new Array(12), eo = new Array(12);
    for (let to = 0; to < 8; to++) {
      const pre = CORNER_FACELET[to].map((s) => inv[s]).sort((a, b) => a - b);
      const from = CORNER_BY_SLOTS.get(pre.join(','));
      cp[to] = from;
      co[to] = CORNER_FACELET[to].indexOf(perm[CORNER_FACELET[from][0]]);
    }
    for (let to = 0; to < 12; to++) {
      const pre = EDGE_FACELET[to].map((s) => inv[s]).sort((a, b) => a - b);
      const from = EDGE_BY_SLOTS.get(pre.join(','));
      ep[to] = from;
      eo[to] = EDGE_FACELET[to][0] === perm[EDGE_FACELET[from][0]] ? 0 : 1;
    }
    basics.push({ cp, co, ep, eo });
  }
  return basics;
}
const BASIC = deriveBasic();

class Cube {
  constructor(o) {
    this.cp = o ? o.cp.slice() : [0, 1, 2, 3, 4, 5, 6, 7];
    this.co = o ? o.co.slice() : [0, 0, 0, 0, 0, 0, 0, 0];
    this.ep = o ? o.ep.slice() : [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11];
    this.eo = o ? o.eo.slice() : [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
  }
  clone() { return new Cube(this); }
  cornerMultiply(m) {
    const cp = new Array(8), co = new Array(8);
    for (let to = 0; to < 8; to++) { const from = m.cp[to]; cp[to] = this.cp[from]; co[to] = (this.co[from] + m.co[to]) % 3; }
    this.cp = cp; this.co = co; return this;
  }
  edgeMultiply(m) {
    const ep = new Array(12), eo = new Array(12);
    for (let to = 0; to < 12; to++) { const from = m.ep[to]; ep[to] = this.ep[from]; eo[to] = (this.eo[from] + m.eo[to]) % 2; }
    this.ep = ep; this.eo = eo; return this;
  }
  turn(m) {
    const face = BASIC[(m / 3) | 0];
    for (let k = 0; k <= m % 3; k++) this.cornerMultiply(face).edgeMultiply(face);
    return this;
  }
  apply(moves) { for (const m of moves) this.turn(m); return this; }
  isSolved() {
    for (let i = 0; i < 8; i++) if (this.cp[i] !== i || this.co[i] !== 0) return false;
    for (let i = 0; i < 12; i++) if (this.ep[i] !== i || this.eo[i] !== 0) return false;
    return true;
  }
  toFacelets() {
    const out = new Array(54);
    for (let i = 0; i < 6; i++) out[9 * i + 4] = FACES[i];
    for (let i = 0; i < 8; i++) for (let n = 0; n < 3; n++) out[CORNER_FACELET[i][(n + this.co[i]) % 3]] = CORNER_NAMES[this.cp[i]][n];
    for (let i = 0; i < 12; i++) for (let n = 0; n < 2; n++) out[EDGE_FACELET[i][(n + this.eo[i]) % 2]] = EDGE_NAMES[this.ep[i]][n];
    return out.join('');
  }
  static fromFacelets(s) {
    if (typeof s !== 'string' || !/^[URFDLB]{54}$/.test(s)) return null;
    for (let i = 0; i < 6; i++) if (s[9 * i + 4] !== FACES[i]) return null;
    const c = new Cube();
    const seenC = new Set();
    for (let i = 0; i < 8; i++) {
      let ori = 0;
      while (ori < 3 && s[CORNER_FACELET[i][ori]] !== 'U' && s[CORNER_FACELET[i][ori]] !== 'D') ori++;
      if (ori === 3) return null;
      const col1 = s[CORNER_FACELET[i][(ori + 1) % 3]];
      const col2 = s[CORNER_FACELET[i][(ori + 2) % 3]];
      const j = CORNER_NAMES.findIndex((cc) => cc[0] === s[CORNER_FACELET[i][ori]] && cc[1] === col1 && cc[2] === col2);
      if (j < 0 || seenC.has(j)) return null;
      seenC.add(j);
      c.cp[i] = j; c.co[i] = ori;
    }
    const seenE = new Set();
    for (let i = 0; i < 12; i++) {
      const a = s[EDGE_FACELET[i][0]], b = s[EDGE_FACELET[i][1]];
      let j = EDGE_NAMES.findIndex((ec) => ec[0] === a && ec[1] === b);
      let o = 0;
      if (j < 0) { j = EDGE_NAMES.findIndex((ec) => ec[0] === b && ec[1] === a); o = 1; }
      if (j < 0 || seenE.has(j)) return null;
      seenE.add(j);
      c.ep[i] = j; c.eo[i] = o;
    }
    if (c.toFacelets() !== s) return null;
    return c;
  }
}

const moveName = (m) => FACES[(m / 3) | 0] + ['', '2', "'"][m % 3];
// The inverse of a cube: the cubie at each position goes back, orientations negate.
function invertCube(c) {
  const cp = new Array(8), co = new Array(8), ep = new Array(12), eo = new Array(12);
  for (let i = 0; i < 8; i++) { cp[c.cp[i]] = i; co[c.cp[i]] = (3 - c.co[i]) % 3; }
  for (let i = 0; i < 12; i++) { ep[c.ep[i]] = i; eo[c.ep[i]] = c.eo[i]; }
  return new Cube({ cp, co, ep, eo });
}
// The inverse of a move sequence: reversed, each move's power inverted.
function invertMoves(moves) {
  return moves.slice().reverse().map((m) => { const f = (m / 3) | 0, p = m % 3; return f * 3 + (p === 0 ? 2 : p === 2 ? 0 : 1); });
}

// ---------------------------------------------------------------- coordinates
// A coordinate is a number naming one aspect of a cube, with set() writing a
// cube that has it and get() reading it back. Twist is the corner
// orientations as a base-3 number (the last corner follows from the sum);
// flip the same in base 2 for edges. A permutation coordinate names a subset
// of cubies: which positions they occupy (a combination, colex rank) and in
// which order (a Lehmer-code rank), as a * n! + b.
const factorial = (n) => { let r = 1; for (let i = 2; i <= n; i++) r *= i; return r; };
const Cnk = (n, k) => {
  if (n < k || k < 0) return 0;
  if (k > n / 2) k = n - k;
  let s = 1;
  for (let i = n, j = 1; i > n - k; i--, j++) { s *= i; s /= j; }
  return s;
};
function permCoordGet(perm, subset, fromEnd = false) {
  const n = subset.length, N = perm.length;
  const pos = subset.map((c) => perm.indexOf(c));
  const sorted = [...pos].sort((a, b) => a - b);
  let a = 0;
  // The combination part: the colex rank of the positions the subset occupies.
  // Counted from the end, the solved arrangement ranks 0 (the tracked cubies
  // sit in the highest positions, so their reversed positions are 0..n-1).
  if (fromEnd) for (let i = 0; i < n; i++) a += Cnk(N - 1 - sorted[n - 1 - i], i + 1);
  else for (let i = 0; i < n; i++) a += Cnk(sorted[i], i + 1);
  // Lehmer rank of the cubies ordered by position, against the sorted subset.
  let b = 0;
  const remaining = [...subset].sort((x, y) => x - y);
  for (let i = 0; i < n; i++) {
    const cubie = perm[sorted[i]];
    const k = remaining.indexOf(cubie);
    b = b * (n - i) + k;
    remaining.splice(k, 1);
  }
  return a * factorial(n) + b;
}
function permCoordSet(perm, subset, index, fromEnd = false) {
  const n = subset.length, N = perm.length;
  const f = factorial(n);
  let b = index % f, a = (index / f) | 0;
  // Unrank the combination (colex): largest c with C(c, i+1) <= a, top down.
  const chosen = new Array(n);
  for (let i = n - 1; i >= 0; i--) {
    let c = i;
    while (Cnk(c + 1, i + 1) <= a) c++;
    chosen[i] = c;
    a -= Cnk(c, i + 1);
  }
  // Counted from the end, the ranked set is the reversed positions.
  if (fromEnd) { const rev = chosen.map((c) => N - 1 - c); for (let i = 0; i < n; i++) chosen[i] = rev[n - 1 - i]; }
  // Unrank the permutation (factorial number system) over the sorted subset.
  const remaining = [...subset].sort((x, y) => x - y);
  const seq = new Array(n);
  for (let i = 0; i < n; i++) {
    const ff = factorial(n - 1 - i);
    const k = (b / ff) | 0;
    seq[i] = remaining[k];
    remaining.splice(k, 1);
    b %= ff;
  }
  for (let j = 0; j < N; j++) perm[j] = -1;
  for (let i = 0; i < n; i++) perm[chosen[i]] = seq[i];
}
const COORD = {
  twist: {
    set(c, v) { let p = 0; for (let i = 6; i >= 0; i--) { c.co[i] = v % 3; p += c.co[i]; v = (v / 3) | 0; } c.co[7] = (3 - (p % 3)) % 3; return c; },
    get(c) { let v = 0; for (let i = 0; i <= 6; i++) v = 3 * v + c.co[i]; return v; },
  },
  flip: {
    set(c, v) { let p = 0; for (let i = 10; i >= 0; i--) { c.eo[i] = v % 2; p += c.eo[i]; v = (v / 2) | 0; } c.eo[11] = (2 - (p % 2)) % 2; return c; },
    get(c) { let v = 0; for (let i = 0; i <= 10; i++) v = 2 * v + c.eo[i]; return v; },
  },
  FRtoBR: { // edges 8..11 (the E-slice edges): 495 combinations x 24 orders, from the end
    set(c, v) { permCoordSet(c.ep, [8, 9, 10, 11], v, true); c.eo.fill(0); return c; },
    get(c) { return permCoordGet(c.ep, [8, 9, 10, 11], true); },
  },
  URtoUL: { // edges 0..2
    set(c, v) { permCoordSet(c.ep, [0, 1, 2], v); c.eo.fill(0); return c; },
    get(c) { return permCoordGet(c.ep, [0, 1, 2]); },
  },
  UBtoDF: { // edges 3..5
    set(c, v) { permCoordSet(c.ep, [3, 4, 5], v); c.eo.fill(0); return c; },
    get(c) { return permCoordGet(c.ep, [3, 4, 5]); },
  },
  URFtoDLF: { // corners 0..5
    set(c, v) { permCoordSet(c.cp, [0, 1, 2, 3, 4, 5], v); c.co.fill(0); return c; },
    get(c) { return permCoordGet(c.cp, [0, 1, 2, 3, 4, 5]); },
  },
  URtoDF: { // edges 0..5
    set(c, v) { permCoordSet(c.ep, [0, 1, 2, 3, 4, 5], v); c.eo.fill(0); return c; },
    get(c) { return permCoordGet(c.ep, [0, 1, 2, 3, 4, 5]); },
  },
};
const cornerParity = (c) => {
  let s = 0;
  for (let i = 7; i >= 1; i--) for (let j = i - 1; j >= 0; j--) if (c.cp[j] > c.cp[i]) s++;
  return s % 2;
};

// ---------------------------------------------------------------- tables
const N_TWIST = 2187, N_FLIP = 2048, N_FRtoBR = 11880, N_SLICE = 495, N_SLICE2 = 24;
const N_URFtoDLF = 20160, N_URtoDF = 20160, N_URtoUL = 1320, N_UBtoDF = 1320;
const MOVES2 = [0, 1, 2, 4, 7, 9, 10, 11, 13, 16]; // phase 2: U,U2,U',R2,F2,D,D2,D',L2,B2
const IN_MOVES2 = new Uint8Array(18);
for (const m of MOVES2) IN_MOVES2[m] = 1;
const PARITY_MOVE = [
  [1, 0, 1, 1, 0, 1, 1, 0, 1, 1, 0, 1, 1, 0, 1, 1, 0, 1],
  [0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0],
];
// Moves allowed after a move of face `last` (no face twice in a row; opposite
// faces only in the order U D, R L, F B). Index 6 is "no previous move".
function allowedAfter(moves, phase2) {
  return Array.from({ length: 7 }, (_, last) => {
    const out = [];
    for (const m of moves) {
      const face = (m / 3) | 0;
      if (last === 6 || (face !== last && face !== last - 3)) out.push(m);
    }
    return Int8Array.from(out);
  });
}
const NEXT1 = allowedAfter(Array.from({ length: 18 }, (_, m) => m), false);
const NEXT2 = allowedAfter(MOVES2, true);

const T = {};
function moveTable(corners, coord, size) {
  const table = new Int32Array(size * 18);
  const apply = corners ? 'cornerMultiply' : 'edgeMultiply';
  const cube = new Cube();
  for (let i = 0; i < size; i++) {
    COORD[coord].set(cube, i);
    for (let j = 0; j < 6; j++) {
      for (let k = 0; k < 3; k++) {
        cube[apply](BASIC[j]);
        table[i * 18 + j * 3 + k] = COORD[coord].get(cube);
      }
      cube[apply](BASIC[j]);
    }
  }
  return table;
}
function pruningTable(size, moves, next) {
  const table = new Uint8Array(size).fill(255);
  table[0] = 0;
  const queue = [0];
  for (let head = 0; head < queue.length; head++) {
    const i = queue[head];
    const d = table[i] + 1;
    for (const m of moves) {
      const j = next(i, m);
      if (table[j] === 255) { table[j] = d; queue.push(j); }
    }
  }
  return table;
}
function initTables() {
  if (T.ready) return;
  T.twist = moveTable(true, 'twist', N_TWIST);
  T.flip = moveTable(false, 'flip', N_FLIP);
  T.FRtoBR = moveTable(false, 'FRtoBR', N_FRtoBR);
  T.URFtoDLF = moveTable(true, 'URFtoDLF', N_URFtoDLF);
  T.URtoDF = moveTable(false, 'URtoDF', N_URtoDF);
  T.URtoUL = moveTable(false, 'URtoUL', N_URtoUL);
  T.UBtoDF = moveTable(false, 'UBtoDF', N_UBtoDF);
  // The URtoDF coordinate is only meaningful inside the subgroup (the E-slice
  // edges in the slice, so edges 0..5 sit in positions 0..7: 28 combinations
  // x 720 orders). It is assembled there from URtoUL and UBtoDF, which are
  // walked through phase 1 instead: each is 8P3 = 336 values in the subgroup.
  T.merge = new Int32Array(336 * 336);
  {
    const a = new Cube(), b = new Cube();
    for (let x = 0; x < 336; x++) for (let y = 0; y < 336; y++) {
      COORD.URtoUL.set(a, x);
      COORD.UBtoDF.set(b, y);
      let v = 0;
      for (let i = 0; i < 8; i++) {
        if (a.ep[i] !== -1) {
          if (b.ep[i] !== -1) { v = -1; break; }
          b.ep[i] = a.ep[i];
        }
      }
      T.merge[x * 336 + y] = v === -1 ? -1 : COORD.URtoDF.get(b);
    }
  }
  const all = Array.from({ length: 18 }, (_, m) => m);
  // Phase 1: how far (twist, E-slice) and (flip, E-slice) are from the subgroup.
  // The slice after a move depends only on the slice combination, so the
  // within-slice order 0 stands in as the representative.
  T.sliceTwist = pruningTable(N_SLICE * N_TWIST, all, (i, m) => {
    const slice = i % N_SLICE, twist = (i / N_SLICE) | 0;
    return T.twist[twist * 18 + m] * N_SLICE + ((T.FRtoBR[slice * N_SLICE2 * 18 + m] / N_SLICE2) | 0);
  });
  T.sliceFlip = pruningTable(N_SLICE * N_FLIP, all, (i, m) => {
    const slice = i % N_SLICE, flip = (i / N_SLICE) | 0;
    return T.flip[flip * 18 + m] * N_SLICE + ((T.FRtoBR[slice * N_SLICE2 * 18 + m] / N_SLICE2) | 0);
  });
  // Phase 2: inside the subgroup the E-slice edges stay in the slice, so the
  // slice combination is 0 and only the within-slice order (0..23) varies.
  T.sliceURFtoDLFParity = pruningTable(N_SLICE2 * N_URFtoDLF * 2, MOVES2, (i, m) => {
    const parity = i % 2, slice = ((i / 2) | 0) % N_SLICE2, c = (i / 2 / N_SLICE2) | 0;
    return (T.URFtoDLF[c * 18 + m] * N_SLICE2 + T.FRtoBR[slice * 18 + m]) * 2 + PARITY_MOVE[parity][m];
  });
  T.sliceURtoDFParity = pruningTable(N_SLICE2 * N_URtoDF * 2, MOVES2, (i, m) => {
    const parity = i % 2, slice = ((i / 2) | 0) % N_SLICE2, c = (i / 2 / N_SLICE2) | 0;
    return (T.URtoDF[c * 18 + m] * N_SLICE2 + T.FRtoBR[slice * 18 + m]) * 2 + PARITY_MOVE[parity][m];
  });
  T.ready = true;
}

// ---------------------------------------------------------------- the search
// IDA* in two phases. Phase 1 (all 18 moves) drives flip, twist and the
// E-slice to zero; phase 2 (the 10 subgroup moves) finishes the cube. The
// node counter is the only budget: no clock is ever read.
function solve(cube, { maxLength = 22, nodes = Infinity, first = false } = {}) {
  initTables();
  const flip0 = COORD.flip.get(cube);
  const twist0 = COORD.twist.get(cube);
  const frtobr0 = COORD.FRtoBR.get(cube);
  const slice0 = (frtobr0 / N_SLICE2) | 0;
  const parity0 = cornerParity(cube);
  const urftodlf0 = COORD.URFtoDLF.get(cube);
  const urtoul0 = COORD.URtoUL.get(cube);
  const ubtodf0 = COORD.UBtoDF.get(cube);

  const path = new Int8Array(64);
  let best = null;
  let bestLen = maxLength + 1;
  let spent = 0;
  let stop = false;
  const twistT = T.twist, flipT = T.flip, frT = T.FRtoBR, urfT = T.URFtoDLF, urT = T.URtoDF;
  const urtoulT = T.URtoUL, ubtodfT = T.UBtoDF, mergeT = T.merge;
  const sFlip = T.sliceFlip, sTwist = T.sliceTwist, sUDF = T.sliceURtoDFParity, sULF = T.sliceURFtoDLFParity;

  const dist1 = (flip, twist, slice) => Math.max(sFlip[N_SLICE * flip + slice], sTwist[N_SLICE * twist + slice]);
  const dist2 = (urtodf, urftodlf, frtobr, parity) =>
    Math.max(sUDF[(N_SLICE2 * urtodf + frtobr) * 2 + parity], sULF[(N_SLICE2 * urftodlf + frtobr) * 2 + parity]);

  function phase2(depth, togo, urtodf, urftodlf, frtobr, parity, last) {
    if (++spent > nodes) { stop = true; return false; }
    const d2 = dist2(urtodf, urftodlf, frtobr, parity);
    if (togo === 0) return d2 === 0;
    if (d2 > togo) return false;
    const next = NEXT2[last];
    for (let k = 0; k < next.length; k++) {
      const m = next[k];
      path[depth] = m;
      if (phase2(depth + 1, togo - 1, urT[urtodf * 18 + m], urfT[urftodlf * 18 + m], frT[frtobr * 18 + m], PARITY_MOVE[parity][m], (m / 3) | 0)) return true;
      if (stop) return false;
    }
    return false;
  }

  function startPhase2(d1) {
    let urftodlf = urftodlf0, frtobr = frtobr0, parity = parity0, urtoul = urtoul0, ubtodf = ubtodf0;
    for (let i = 0; i < d1; i++) {
      const m = path[i];
      urftodlf = urfT[urftodlf * 18 + m];
      frtobr = frT[frtobr * 18 + m];
      parity = PARITY_MOVE[parity][m];
      urtoul = urtoulT[urtoul * 18 + m];
      ubtodf = ubtodfT[ubtodf * 18 + m];
    }
    const urtodf = mergeT[urtoul * 336 + ubtodf];
    const last = d1 === 0 ? 6 : (path[d1 - 1] / 3) | 0;
    const d2min = dist2(urtodf, urftodlf, frtobr, parity);
    for (let d2 = d2min; d1 + d2 < bestLen; d2++) {
      if (phase2(d1, d2, urtodf, urftodlf, frtobr, parity, last)) {
        best = Array.from(path.subarray(0, d1 + d2));
        bestLen = d1 + d2;
        if (first) stop = true;
        return;
      }
      if (stop) return;
    }
  }

  function phase1(depth, togo, flip, twist, slice, last) {
    if (++spent > nodes) { stop = true; return; }
    const d1 = dist1(flip, twist, slice);
    if (togo === 0) {
      if (d1 === 0 && (depth === 0 || !IN_MOVES2[path[depth - 1]])) startPhase2(depth);
      return;
    }
    if (d1 > togo) return;
    const next = NEXT1[last];
    for (let k = 0; k < next.length; k++) {
      const m = next[k];
      path[depth] = m;
      phase1(depth + 1, togo - 1, flipT[flip * 18 + m], twistT[twist * 18 + m], (frT[slice * N_SLICE2 * 18 + m] / N_SLICE2) | 0, (m / 3) | 0);
      if (stop) return;
    }
  }

  for (let d1 = 0; d1 < bestLen && !stop; d1++) phase1(0, d1, flip0, twist0, slice0, 6);
  return { moves: best, nodes: Math.min(spent, nodes) };
}

// ---------------------------------------------------------------- driver
// One variant: a first solution of at most 22 moves, then keep searching for
// shorter ones (at most `cap` moves) until `budget` nodes are spent.
function solveBest(cube, budget, cap) {
  const a = solve(cube, { maxLength: 22, nodes: 5000000, first: true });
  if (!a.moves) {
    const b = solve(cube, { maxLength: 22, nodes: budget, first: false });
    return b.moves;
  }
  if (a.moves.length > cap) {
    const b = solve(cube, { maxLength: cap, nodes: budget, first: false });
    return b.moves;
  }
  const b = solve(cube, { maxLength: Math.min(cap, a.moves.length - 1), nodes: budget, first: false });
  return b.moves || a.moves;
}
// The cube and its inverse are searched separately: the inverse is a
// different search tree, and its solutions invert back to solutions of the
// original with the same length. 10M nodes per side.
function solveCube(cube) {
  let best = solveBest(cube, 10000000, 22);
  const inv = invertCube(cube);
  const cap = best ? best.length - 1 : 22;
  const alt = solveBest(inv, 10000000, cap);
  if (alt) {
    const back = invertMoves(alt);
    if (!best || back.length < best.length) best = back;
  }
  return best;
}


// ---------------------------------------------------------------- the program
// Reads every instance in MAKEFUN_INPUT_DIR (default /input) and writes its
// answer to MAKEFUN_OUTPUT_DIR (default /output), one solution.txt per
// instance, as the kit's starter does. Each cube is answered as soon as it is
// solved, so an interrupted run still leaves the finished ones answered.
// The search is deterministic: fixed node budgets, no clock, no randomness.
const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
initTables();
for (const id of readdirSync(I).sort()) {
  let moves = null;
  try {
    const cube = Cube.fromFacelets(readFileSync(join(I, id, 'cube.txt'), 'utf8').trim());
    if (cube === null) throw new Error(`${id}/cube.txt names no cube`);
    moves = solveCube(cube);
    if (moves && !cube.clone().apply(moves).isSolved()) moves = null;
  } catch (e) {
    moves = null;
  }
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'solution.txt'), (moves ?? []).map(moveName).join(' ') + '\n');
}
