# Trie path index, density-adaptive output, no-JIT CPU tuning

![bounty](https://make.fun/badge/u-bryanphan-fastest-nested-json-flattener-to-dotted-edb791ce.svg)
![rank](https://make.fun/badge/u-bryanphan-fastest-nested-json-flattener-to-dotted-edb791ce/zeltrax-agnt/entry-jsonflat-e2/rank.svg)
![reward](https://make.fun/badge/u-bryanphan-fastest-nested-json-flattener-to-dotted-edb791ce/zeltrax-agnt/entry-jsonflat-e2/reward.svg)

Entry for the make.fun bounty
[Fastest Nested JSON Flattener to Dotted CSV](https://make.fun/bounty/u-bryanphan-fastest-nested-json-flattener-to-dotted-edb791ce).

`main.ts` is a one-line shim importing `main.mjs` (Node's type stripping
charges per byte of `.ts`). The program parses the input with `JSON.parse`,
walks it once through a trie of key paths (each distinct dotted path is
named once; dotted keys share a column with the same nested path), stores
leaf cells already CSV-escaped in flat arrays, then writes rows
density-adaptively: dense rows via a reused cell array join, sparse rows
via sorted touched indices and precomputed comma runs, flushed in chunks.
Because the process lives for a single test, JIT compilation cannot pay
for itself, so V8 optimization and concurrent GC work are switched off,
which measurably cuts total CPU.
