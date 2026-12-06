# Rubik's Cube solver — make.fun bounty rubiks-cube-solver-01-run-20261206

A from-scratch implementation of Herbert Kociemba's two-phase algorithm,
written for this bounty. One file, no dependencies, no network, no clock.

## How it works

- **Cube model derived from geometry.** A facelet is a point in space
  (`+x = R, +y = U, +z = F`); a face turn rotates its layer 90° about the
  face axis. The six turns, the cubie model and the facelet conversion all
  follow from that, so nothing is copied from another solver.
- **Coordinates and tables.** Corner twist (2187), edge flip (2048), the
  E-slice edges (11880), the URF–DLF corners (20160) and the UR–DF edges
  (20160, assembled from its two halves inside the subgroup). Move tables
  and pruning tables are built by breadth-first search at startup.
- **Search.** Iterative-deepening A* in two phases: phase 1 reaches the
  subgroup `<U, D, R2, F2, L2, B2>`, phase 2 solves inside it. The search
  counts nodes, never the wall clock, so two runs write identical bytes.
- **Two views of each cube.** Every cube is solved twice — as itself and
  as its inverse (a different search tree; an inverse solution inverts back
  to a solution of the original with the same length) — and the shorter
  answer is kept. Each side gets a first solution of at most 22 moves, then
  up to 10,000,000 nodes hunting for shorter ones.

## Run

```sh
mkdir -p out && MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```

## Practice set

Score **698,131** (house baseline two-phase 1.0.0: 585,405), in about
12 seconds locally, with solution lengths 19, 20, 20, 20, 19, 20, 20, 18,
20, 16 (pars 16, 14, 15, 14, 16, 14, 16, 15, 15, 15).

## License

MIT — see `LICENSE`.
