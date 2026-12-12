import assert from "assert";
import os from "os";
import { execSync } from "child_process";
import { performance } from "perf_hooks";
import * as asc from "../../cli/index.js";

const workloads = [
  {
    name: "tree-alloc-traverse",
    source: `
      class TreeNode {
        left: TreeNode | null;
        right: TreeNode | null;
        val: i32;
        constructor(val: i32, left: TreeNode | null, right: TreeNode | null) {
          this.val = val;
          this.left = left;
          this.right = right;
        }
      }
      function build(depth: i32, seed: i32): TreeNode {
        if (depth <= 0) return new TreeNode(seed, null, null);
        return new TreeNode(seed, build(depth - 1, seed * 3 + 1), build(depth - 1, seed * 3 + 2));
      }
      function sum(n: TreeNode | null): i32 {
        if (n === null) return 0;
        return n.val + sum(n.left) + sum(n.right);
      }
      export function run(iters: i32): i32 {
        let acc = 0;
        for (let i = 0; i < iters; ++i) {
          let root = build(11, i & 7);
          acc ^= sum(root);
        }
        return acc;
      }
    `,
    iters: 40
  },
  {
    name: "virtual-dispatch",
    source: `
      abstract class Op {
        abstract apply(x: i32): i32;
      }
      class AddOp extends Op {
        constructor(public k: i32) { super(); }
        apply(x: i32): i32 { return x + this.k; }
      }
      class MulOp extends Op {
        constructor(public k: i32) { super(); }
        apply(x: i32): i32 { return x * this.k; }
      }
      class XorOp extends Op {
        constructor(public k: i32) { super(); }
        apply(x: i32): i32 { return x ^ this.k; }
      }
      class SubOp extends Op {
        constructor(public k: i32) { super(); }
        apply(x: i32): i32 { return x - this.k; }
      }
      export function run(iters: i32): i32 {
        let ops = new StaticArray<Op>(4);
        ops[0] = new AddOp(7);
        ops[1] = new MulOp(3);
        ops[2] = new XorOp(0x55AA);
        ops[3] = new SubOp(5);
        let acc = 1;
        for (let i = 0; i < iters; ++i) {
          acc = unchecked(ops[i & 3]).apply(acc);
        }
        return acc;
      }
    `,
    iters: 500000
  },
  {
    name: "object-map-identity-hash",
    source: `
      export function run(iters: i32): i32 {
        let total = 0;
        for (let r = 0; r < iters; ++r) {
          let m = new Map<Object, i32>();
          let keys = new StaticArray<string>(256);
          for (let i = 0; i < 256; ++i) {
            let k = "xequal-payload-string".slice(1);
            unchecked(keys[i] = k);
            m.set(k, i);
          }
          for (let i = 0; i < 256; ++i) {
            total += m.get(unchecked(keys[i]));
          }
        }
        return total;
      }
    `,
    iters: 80
  },
  {
    name: "string-scan-hash",
    source: `
      import { HASH } from "util/hash";
      export function run(iters: i32): i32 {
        let s = "the quick brown fox jumps over the lazy dog 0123456789 ".repeat(8);
        let acc: u32 = 0;
        for (let i = 0; i < iters; ++i) {
          acc ^= HASH<string>(s);
          acc += <u32>s.indexOf("lazy");
        }
        return <i32>acc;
      }
    `,
    iters: 20000
  },
  {
    name: "numeric-staticarray-compute",
    source: `
      export function run(iters: i32): i32 {
        let a = new StaticArray<i32>(1024);
        for (let i = 0; i < 1024; ++i) unchecked(a[i] = i * 3 + 1);
        let acc = 0;
        for (let r = 0; r < iters; ++r) {
          let s = 0;
          for (let i = 0; i < 1024; ++i) {
            s = (s + unchecked(a[i])) ^ (i & 15);
          }
          acc ^= s;
        }
        return acc;
      }
    `,
    iters: 10000
  },
  {
    name: "typedarray-i32-compute",
    source: `
      export function run(iters: i32): i32 {
        let a = new Int32Array(1024);
        for (let i = 0; i < 1024; ++i) unchecked(a[i] = i * 3 + 1);
        let acc = 0;
        for (let r = 0; r < iters; ++r) {
          let s = 0;
          for (let i = 0; i < 1024; ++i) {
            s = (s + unchecked(a[i])) ^ (i & 15);
          }
          acc ^= s;
        }
        return acc;
      }
    `,
    iters: 10000
  }
];

async function compile(source, extraArgs) {
  let wasmBuf = null;
  const stderr = asc.createMemoryStream();
  const t0 = performance.now();
  const { error } = await asc.main(
    ["entry.ts", "-O3", "--noAssert", "-o", "out.wasm", ...extraArgs],
    {
      stdout: asc.createMemoryStream(),
      stderr,
      readFile: f => (f === "entry.ts" ? source : null),
      writeFile: (f, c) => { if (f === "out.wasm") wasmBuf = Buffer.from(c); },
      listFiles: () => []
    }
  );
  const compileMs = performance.now() - t0;
  if (error) throw new Error(`Compile failed (${extraArgs.join(" ")}):\n${stderr.toString()}`);
  return { wasmBuf, compileMs, size: wasmBuf.length };
}

async function instantiate(wasmBuf) {
  const { instance } = await WebAssembly.instantiate(wasmBuf, {
    env: {
      abort() { throw new Error("abort"); },
      trace() {},
      __gc_abort_v1() { throw new Error("gc_abort"); },
      __gc_trace_v1() {}
    }
  });
  return instance.exports;
}

function median(arr) {
  const s = [...arr].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
}

async function main() {
  const results = [];
  for (const wl of workloads) {
    const lin = await compile(wl.source, ["--objectModel", "linear", "--runtime", "incremental"]);
    const gc = await compile(wl.source, ["--objectModel", "gc"]);
    const gcNative = wl.name === "typedarray-i32-compute"
      ? await compile(wl.source, ["--objectModel", "gc", "--typedArrays", "native"])
      : null;

    const linExp = await instantiate(lin.wasmBuf);
    const gcExp = await instantiate(gc.wasmBuf);
    const gcNatExp = gcNative ? await instantiate(gcNative.wasmBuf) : null;

    // Warmup & exact result equivalence check
    const rLin = linExp.run(wl.iters);
    const rGc = gcExp.run(wl.iters);
    assert.strictEqual(rLin, rGc, `Result mismatch on ${wl.name}: linear=${rLin} vs gc=${rGc}`);
    if (gcNatExp) {
      assert.strictEqual(rLin, gcNatExp.run(wl.iters), `Result mismatch on ${wl.name} native`);
    }

    // Interleaved 7 timed samples
    const linSamples = [];
    const gcSamples = [];
    const gcNatSamples = [];
    for (let s = 0; s < 7; ++s) {
      let t = performance.now();
      linExp.run(wl.iters);
      linSamples.push(performance.now() - t);

      t = performance.now();
      gcExp.run(wl.iters);
      gcSamples.push(performance.now() - t);

      if (gcNatExp) {
        t = performance.now();
        gcNatExp.run(wl.iters);
        gcNatSamples.push(performance.now() - t);
      }
    }

    const row = {
      workload: wl.name,
      linearSizeB: lin.size,
      gcSizeB: gc.size,
      linearCompileMs: +lin.compileMs.toFixed(1),
      gcCompileMs: +gc.compileMs.toFixed(1),
      linearRunMs: +median(linSamples).toFixed(2),
      gcRunMs: +median(gcSamples).toFixed(2),
      linearSamplesMs: linSamples.map(x => +x.toFixed(2)),
      gcSamplesMs: gcSamples.map(x => +x.toFixed(2)),
      speedupVsLinear: +(median(linSamples) / median(gcSamples)).toFixed(2)
    };
    if (gcNative) {
      row.gcNativeSizeB = gcNative.size;
      row.gcNativeRunMs = +median(gcNatSamples).toFixed(2);
      row.gcNativeSamplesMs = gcNatSamples.map(x => +x.toFixed(2));
      row.nativeSpeedupVsLinear = +(median(linSamples) / median(gcNatSamples)).toFixed(2);
    }
    results.push(row);
  }
  let powerSource = "unknown";
  try {
    powerSource = execSync("pmset -g batt", { encoding: "utf8" }).split("\n")[0].trim();
  } catch { /* non-macOS */ }
  console.log(JSON.stringify({
    timestampUtc: new Date().toISOString(),
    node: process.version,
    v8: process.versions.v8,
    arch: process.arch,
    platform: process.platform,
    powerSource,
    loadAvg: os.loadavg().map(x => +x.toFixed(2)),
    results
  }, null, 2));
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
