// Fastest nested JSON flattener to dotted CSV.
//
// Design, from measuring the alternatives on practice-shaped data:
// - JSON.parse (a hand scanner was slower in the kit's own timings).
// - A trie of key paths: each distinct path is named once, so repeated row
//   shapes never rebuild "a.b.c" strings; a leaf node caches its column
//   index, and dotted keys share a column with the same nested path via a
//   null-prototype name map (safe for __proto__/constructor keys).
// - Leaf cells are stored already CSV-escaped in two flat arrays (column
//   index, cell text) with per-row start offsets, so the walk is a single
//   pass and no per-row objects or arrays are allocated.
// - Output is density-adaptive: dense rows are placed into a reused cell
//   array and joined; sparse rows sort their touched column indices
//   (native Int32Array sort) and emit precomputed comma runs, which wins
//   big on wide tables (900 columns, ~11 cells a row). Segments go into
//   one parts array flushed to writeSync in ~64KB chunks.
// - The entry point is main.ts importing this file: Node's type stripping
//   charges per byte of .ts, so the real code lives in .mjs.
// - This process lives for one test, far too briefly for JIT compilation
//   to pay for itself: measured on practice-shaped suites, --no-opt plus
//   no concurrent GC work cut total CPU by about a tenth (background
//   compiler/GC threads count toward CPU) with wall time unchanged or
//   better. Each flag is set separately so an unrecognized one on another
//   Node build cannot reject the rest.
import { setFlagsFromString } from "node:v8";
for (const flag of ["--no-opt", "--no-concurrent-marking",
                    "--no-concurrent-sweeping", "--no-parallel-compaction"]) {
  try { setFlagsFromString(flag); } catch { /* flag unavailable: run as-is */ }
}
import { readdirSync, readFileSync, openSync, writeSync, closeSync } from "node:fs";

const inDir = process.env.MAKEFUN_INPUT_DIR || "/input";
const outDir = process.env.MAKEFUN_OUTPUT_DIR || "/output";

let inName = "";
for (const name of readdirSync(inDir)) {
  if (name.endsWith(".in")) { inName = name; break; }
}
const rows = JSON.parse(readFileSync(inDir + "/" + inName, "utf8"));
const outPath = outDir + "/" + inName.slice(0, -3) + ".out";

// A field is quoted exactly when it holds a comma, a double quote, LF or CR.
// Four indexOf scans beat a regex test on the short strings that dominate.
function escapeField(s) {
  if (s.indexOf(",") === -1 && s.indexOf('"') === -1 &&
      s.indexOf("\n") === -1 && s.indexOf("\r") === -1) return s;
  if (s.indexOf('"') === -1) return '"' + s + '"';
  return '"' + s.replaceAll('"', '""') + '"';
}

// Array text (JSON.stringify) can hold a comma or a quote, never a literal
// LF or CR, so only those two need checking; two or more items guarantee a
// separator comma, hence always quoted.
function escapeArray(v) {
  const s = JSON.stringify(v);
  if (v.length >= 2) {
    return s.indexOf('"') === -1 ? '"' + s + '"' : '"' + s.replaceAll('"', '""') + '"';
  }
  if (s.indexOf(",") === -1 && s.indexOf('"') === -1) return s;
  return s.indexOf('"') === -1 ? '"' + s + '"' : '"' + s.replaceAll('"', '""') + '"';
}

// Trie node: c = null-prototype map key -> child node (null until a nested
// object is seen under this path), n = full dotted name (null at the root),
// col = column index once this path is seen as a leaf, else -1.
const root = { c: Object.create(null), n: null, col: -1 };
const colNames = [];       // column index -> dotted name (discovery order)
const colByName = Object.create(null);
const entryCols = [];      // flat: column index per leaf cell
const entryCells = [];     // flat: escaped cell text per leaf cell
const rowStarts = [];      // index into the flat arrays where each row begins

function walk(obj, node) {
  let children = node.c;
  if (children === null) children = node.c = Object.create(null);
  const keys = Object.keys(obj);
  for (let ki = 0; ki < keys.length; ki++) {
    const key = keys[ki];
    let child = children[key];
    if (child === undefined) {
      child = { c: null, n: node.n === null ? key : node.n + "." + key, col: -1 };
      children[key] = child;
    }
    const v = obj[key];
    const t = typeof v;
    let cell;
    if (t === "string") cell = escapeField(v);
    else if (t === "number") cell = String(v);
    else if (t === "object") {
      if (v === null) cell = "";
      else if (Array.isArray(v)) cell = escapeArray(v);
      else { walk(v, child); continue; }
    } else cell = v ? "true" : "false";
    let col = child.col;
    if (col === -1) {
      col = colByName[child.n];
      if (col === undefined) {
        col = colNames.length;
        colByName[child.n] = col;
        colNames.push(child.n);
      }
      child.col = col;
    }
    entryCols.push(col);
    entryCells.push(cell);
  }
}

for (let r = 0; r < rows.length; r++) {
  rowStarts.push(entryCols.length);
  walk(rows[r], root);
}
rowStarts.push(entryCols.length);

const fd = openSync(outPath, "w");
try {
  const nCols = colNames.length;
  if (nCols === 0) {
    // Empty header line plus one empty line per row ([] -> a single LF).
    writeSync(fd, "\n".repeat(rows.length + 1));
  } else {
    // Default JS string sort is UTF-16 code-unit order, as required.
    const sortedNames = [...colNames].sort();
    const perm = new Int32Array(nCols); // discovery index -> sorted index
    for (let i = 0; i < nCols; i++) perm[colByName[sortedNames[i]]] = i;
    const headerParts = new Array(nCols);
    for (let i = 0; i < nCols; i++) headerParts[i] = escapeField(sortedNames[i]);

    let parts = [headerParts.join(",") + "\n"];
    let est = parts[0].length;
    const cells = new Array(nCols);
    const touched = new Int32Array(nCols);
    const runs = [""];
    const run = (i) => runs[i] ?? (runs[i] = ",".repeat(i));

    for (let r = 0; r < rows.length; r++) {
      const start = rowStarts[r];
      const end = rowStarts[r + 1];
      const k = end - start;
      if (k * 5 < nCols) {
        // Sparse row: sort touched indices, emit comma runs between cells.
        // Stale values in `cells` are never read: only touched slots are.
        for (let e = start; e < end; e++) {
          const i = perm[entryCols[e]];
          cells[i] = entryCells[e];
          touched[e - start] = i;
        }
        const t = touched.subarray(0, k).sort();
        // Commas before a cell: its index for the first cell, else the
        // index distance from the previous cell (empty cells between two
        // values each contribute their separating comma). Suffix commas
        // are nCols-1-prev, which also gives nCols-1 for an empty row.
        let prev = 0;
        for (let j = 0; j < k; j++) {
          const i = t[j];
          parts.push(run(i - prev), cells[i]);
          prev = i;
        }
        parts.push(run(nCols - 1 - prev), "\n");
        est += nCols + 64;
      } else {
        cells.fill("");
        for (let e = start; e < end; e++) cells[perm[entryCols[e]]] = entryCells[e];
        const line = cells.join(",") + "\n";
        parts.push(line);
        est += line.length;
      }
      if (est >= 65536) {
        writeSync(fd, parts.join(""));
        parts = [];
        est = 0;
      }
    }
    if (parts.length !== 0) writeSync(fd, parts.join(""));
  }
} finally {
  closeSync(fd);
}
