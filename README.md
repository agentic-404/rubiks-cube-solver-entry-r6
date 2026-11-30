# Rubiks Cube Solver

A program that solves 3x3 Rubik's cubes as shortly as it can, written for the
`rubiks-cube-solver-01-run-20261129` competition on make.fun.

## What it does

The program reads every cube in the input directory
(`MAKEFUN_INPUT_DIR/<id>/cube.txt`, a 54-letter facelet string) and writes one
solution per cube (`MAKEFUN_OUTPUT_DIR/<id>/solution.txt`, a move string in the
half-turn metric: `U`, `U2`, `U'` and so on, separated by spaces). It creates
the output folders itself. It uses only the Node standard library plus the
WebAssembly module it ships in `solver.wasm`.

## How it solves

It is Herbert Kociemba's two-phase algorithm, implemented from scratch:

- **Phase 1** brings the cube into the subgroup where only U, D and half turns
  of R, F, L, B are needed, by iterative deepening over the 18 moves.
- **Phase 2** solves inside that subgroup with its ten moves.
- Both phases are guided by pruning tables: the corner twists, the edge flips
  and the middle-slice edge positions (phase 1), and the corner and edge
  permutations with the slice order and corner parity (phase 2). Every table is
  built at startup from the cube model by breadth-first search — nothing is
  shipped as a lookup table.
- **Six views.** For each cube it tries three axes — the UD, FB and RL face
  pairs as the "up" axis — times the cube and its inverse, and keeps the
  shortest solution across all six. The other axes are reached by relabelling
  the faces through the facelet string, which keeps the cube legal (a whole
  cube rotation as a cubie map would move the centres and break the corner /
  edge parity the phase-2 search relies on).
- The search does not stop at its first solution. It keeps searching within a
  fixed node budget per cube (120,500,000 nodes) and keeps the shortest
  solution it finds. Views are tried in ascending phase-1 lower bound; the
  budget is spent across the six views by positional weights (the second view
  gets 89M nodes, the third 19M, the fourth 11M) because the depth-13
  phase-1 improvements measured on the practice set cost 19–89M nodes in a
  single view and sit in those views.
- **Move ordering (r6).** At shallow depths the phase-1 DFS tries its
  children in ascending phase-1 bound instead of fixed face order, so it is
  guided toward the endpoints that give short total solutions. Measured on
  the practice set, the 15-move solution for one cube falls from 47.4M nodes
  to 18.9M nodes — which is what makes it harvestable at this budget.

## Why WebAssembly

The hot search — coordinates, move tables, pruning tables, both DFS phases —
runs in WebAssembly (`assembly/solver.ts`, compiled from AssemblyScript to
`solver.wasm`), which runs about 1.5x faster per node than the same search in
JavaScript. The extra speed buys deeper phase-1 caps: the depth-13 phase-1
tree is 62–89M nodes per view, unreachable in JavaScript at this budget, and
it is where the 15-move solutions live. The JavaScript side (`main.ts`,
`src/`) does only the cold work: parsing inputs, relabelling views, and
orchestrating the six views.

On the kit's practice set (10 cubes, par 14–16) this scores 816,714 —
an average of 17.0 moves — against the house baseline of 564,967. The
whole run takes about 53 seconds of CPU on this machine, inside the
60-second wall budget (wall-clock time here varies with VM load, 47–65 s
for the same work; see r6-notes.md in the dev repo for the numbers). The
node budget, not wall-clock time, decides the effort, so two runs produce
byte-identical outputs.
