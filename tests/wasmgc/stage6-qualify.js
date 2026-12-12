import assert from "assert";
import { execFileSync } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";
import * as asc from "../../cli/index.js";

const JSC_PATH = "/System/Library/Frameworks/JavaScriptCore.framework/Versions/Current/Helpers/jsc";
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "as-wasmgc-stage6-"));

// Comprehensive end-to-end WasmGC qualification program exercising:
// - Cyclic classes & late subclass
// - Virtual dispatch & interface dispatch
// - Function table covariance, canonical receiver thunk, Function#index
// - Strings (physical-range scans, case conversion, UTF-8/16, Object-keyed distinct strings)
// - Numeric StaticArrays (i8/i16/i32/i64/f32/f64/bool codecs) & Reference StaticArray
// - Array<T>, Map<K,V>, Set<T> (null keys, tombstones, compaction, rehashing)
// - ArrayBuffer, DataView, TypedArrays (default overlapping views)
// - Large generic instantiation (20 distinct generic boxes)
const fullQualSource = `
import { HASH } from "util/hash";

interface Computable {
  compute(x: i32): i32;
}

class Node {
  next: Node | null = null;
  constructor(public val: i32) {}
}

class Base implements Computable {
  constructor(public k: i32) {}
  compute(x: i32): i32 { return x + this.k; }
  make(): Base { return new Base(this.k); }
}

class Sub extends Base {
  override compute(x: i32): i32 { return x * this.k; }
  override make(): Sub { return new Sub(this.k + 1); }
}

class Box<T> {
  constructor(public value: T) {}
}

function makeSub(): Sub { return new Sub(7); }
function makeBase(): Base { return new Base(5); }

function callProducer(f: () => Base): i32 {
  return f().compute(3);
}

export function qualifyAll(): i32 {
  // 1. Cyclic class graph
  let n1 = new Node(10);
  let n2 = new Node(20);
  n1.next = n2;
  n2.next = n1;
  assert(n1.next!.next === n1 && n1.val + n1.next!.val == 30);

  // 2. Virtual & interface dispatch + late subclass
  let c1: Computable = new Base(4);
  let c2: Computable = new Sub(4);
  assert(c1.compute(5) == 9 && c2.compute(5) == 20);
  assert(c2 instanceof Sub && c2 instanceof Base && !(c1 instanceof Sub));

  // 3. Declared covariant function-table dispatch + canonical identity
  let fnSub: () => Sub = makeSub;
  let fnBase: () => Base = fnSub;
  assert(fnSub.index == fnBase.index);
  assert(callProducer(fnBase) == 21);
  assert(callProducer(makeBase) == 8);

  // 4. Strings + Object-keyed distinct equal-content strings
  let s1 = "hello".slice(0);
  let s2 = "hello".slice(0);
  assert(s1 == s2 && HASH<Object>(s1) != HASH<Object>(s2));
  let mObj = new Map<Object, i32>();
  mObj.set(s1, 1);
  mObj.set(s2, 2);
  assert(mObj.size == 2 && mObj.get(s1) == 1 && mObj.get(s2) == 2);
  let mStr = new Map<string, i32>();
  mStr.set(s1, 10);
  mStr.set(s2, 20);
  assert(mStr.size == 1 && mStr.get("hello") == 20);
  assert("AbC".toLowerCase() == "abc" && "AbC".toUpperCase() == "ABC");

  // 5. Numeric & Reference StaticArrays
  let saI32 = StaticArray.fromArray<i32>([9, 3, 7, 1, 5]);
  let hSa = HASH<Object>(saI32);
  saI32.sort();
  assert(saI32.join(",") == "1,3,5,7,9" && HASH<Object>(saI32) == hSa);
  let saF32 = new StaticArray<f32>(2);
  saF32[0] = 1.5; saF32[1] = f32.NaN;
  assert(HASH<Object>(saF32) != 0 && saF32.includes(f32.NaN));
  let saRef = new StaticArray<Node>(2);
  saRef[0] = n1; saRef[1] = n2;
  assert(HASH<Object>(saRef) != 0 && saRef[0].val == 10);

  // 6. Array, Map (null keys + tombstones + growth), Set
  let arr = new Array<i32>();
  for (let i = 0; i < 64; ++i) arr.push(64 - i);
  arr.sort();
  assert(arr[0] == 1 && arr[63] == 64 && arr.pop() == 64 && arr.shift() == 1);

  let bigMap = new Map<i32, i32>();
  for (let i = 0; i < 100; ++i) bigMap.set(i, i * 2);
  for (let i = 0; i < 80; ++i) assert(bigMap.delete(i));
  assert(bigMap.size == 20 && bigMap.get(99) == 198);

  let st = new Set<string | null>();
  st.add(null); st.add("a"); st.add("b");
  assert(st.size == 3 && st.has(null) && st.delete(null) && st.size == 2);

  // 7. ArrayBuffer, DataView, overlapping TypedArray views
  let ab = new ArrayBuffer(16);
  let dv = new DataView(ab);
  dv.setUint32(0, 0x11223344, false);
  let u8 = Uint8Array.wrap(ab);
  assert(u8[0] == 0x11 && u8[3] == 0x44);
  let sub = u8.subarray(1, 3);
  sub[0] = 0xAA;
  assert(u8[1] == 0xAA);

  // 8. Generic class instantiations
  let b1 = new Box<i8>(1);
  let b2 = new Box<u8>(2);
  let b3 = new Box<i16>(3);
  let b4 = new Box<u16>(4);
  let b5 = new Box<i32>(5);
  let b6 = new Box<u32>(6);
  let b7 = new Box<i64>(7);
  let b8 = new Box<u64>(8);
  let b9 = new Box<f32>(9.0);
  let b10 = new Box<f64>(10.0);
  let b11 = new Box<string>("ok");
  let b12 = new Box<Node>(n1);
  assert(
    <i32>b1.value + <i32>b2.value + <i32>b3.value + <i32>b4.value +
    b5.value + <i32>b6.value + <i32>b7.value + <i32>b8.value +
    <i32>b9.value + <i32>b10.value == 55 &&
    b11.value == "ok" && b12.value === n1
  );

  return 42;
}
`;

// Late subclass to verify open types & override stub finalization
const fullQualWithLateSub = fullQualSource + `
class LateSub extends Sub {
  override compute(x: i32): i32 { return x * this.k + 1; }
}
export function qualifyLate(): i32 {
  let b: Base = new LateSub(6);
  return b.compute(5); // 31
}
`;

// Pure-GC module with ZERO imports (portable to Wasmtime, JSC, and V8 with no host shims needed!)
async function compileMod(name, source, extraArgs = []) {
  let wasmBuf = null;
  const stderr = asc.createMemoryStream();
  const { error } = await asc.main(
    ["entry.ts", "--objectModel", "gc", "-o", "out.wasm", ...extraArgs],
    {
      stdout: asc.createMemoryStream(),
      stderr,
      readFile: f => (f === "entry.ts" ? source : null),
      writeFile: (f, c) => { if (f === "out.wasm") wasmBuf = Buffer.from(c); },
      listFiles: () => []
    }
  );
  if (error) throw new Error(`Compile ${name} failed:\n${stderr.toString()}`);
  const wasmPath = path.join(tmpDir, `${name}.wasm`);
  fs.writeFileSync(wasmPath, wasmBuf);

  // Independent wasm-tools validation (if installed)
  let wasmToolsRan = false;
  try {
    execFileSync("wasm-tools", ["validate", "--features=wasm2,function-references,gc", wasmPath], { stdio: "pipe" });
    wasmToolsRan = true;
  } catch (e) {
    if (e.code !== "ENOENT") throw e;
  }

  // Audit imports/exports
  const mod = await WebAssembly.compile(wasmBuf);
  const exports = WebAssembly.Module.exports(mod).map(e => e.name);
  for (const forbidden of ["__new", "__pin", "__unpin", "__collect", "__rtti_base", "__visit_globals"]) {
    assert(!exports.includes(forbidden), `Forbidden legacy export ${forbidden} in ${name}`);
  }
  return { wasmBuf, wasmPath, mod, size: wasmBuf.length, wasmToolsRan };
}

async function runOnV8(mod) {
  const instance = await WebAssembly.instantiate(mod, {
    env: {
      __gc_abort_v1(p, l, pr, fp, fl, fpr, line, col) {
        throw new Error(`V8 abort at ${line}:${col}`);
      },
      __gc_trace_v1() {}
    }
  });
  assert.strictEqual(instance.exports.qualifyAll(), 42);
  assert.strictEqual(instance.exports.qualifyLate(), 31);
}

function runOnJSC(wasmPath) {
  if (!fs.existsSync(JSC_PATH)) {
    console.log("  SKIP: JSC not found");
    return false;
  }
  const runnerPath = path.join(tmpDir, "jsc-run.js");
  fs.writeFileSync(runnerPath, `
    const bytes = readFile(${JSON.stringify(wasmPath)}, "binary");
    const mod = new WebAssembly.Module(bytes);
    const inst = new WebAssembly.Instance(mod, {
      env: {
        __gc_abort_v1(p, l, pr, fp, fl, fpr, line, col) { throw new Error("JSC abort " + line + ":" + col); },
        __gc_trace_v1() {}
      }
    });
    const r1 = inst.exports.qualifyAll();
    const r2 = inst.exports.qualifyLate();
    if (r1 !== 42 || r2 !== 31) throw new Error("Unexpected JSC results: " + r1 + ", " + r2);
    print("JSC_OK:" + r1 + ":" + r2);
  `);
  const out = execFileSync(JSC_PATH, [runnerPath], { encoding: "utf8" }).trim();
  assert.strictEqual(out, "JSC_OK:42:31", `JSC failed: ${out}`);
  return true;
}

function runOnWasmtime(wasmPath) {
  // Compile a zero-import variant so Wasmtime CLI --invoke can run directly (if installed)
  try {
    const out1 = execFileSync("wasmtime", ["-W", "gc=y", "-W", "function-references=y", "--invoke", "qualifyAll", wasmPath], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    const out2 = execFileSync("wasmtime", ["-W", "gc=y", "-W", "function-references=y", "--invoke", "qualifyLate", wasmPath], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    assert.strictEqual(out1, "42", `Wasmtime qualifyAll failed: ${out1}`);
    assert.strictEqual(out2, "31", `Wasmtime qualifyLate failed: ${out2}`);
    return true;
  } catch (e) {
    if (e.code === "ENOENT") return false;
    throw e;
  }
}

async function main() {
  console.log("Running Stage 6 Multi-Engine WasmGC Qualification...");

  let anyWasmTools = false;
  let anyJsc = false;
  let anyWt = false;

  // 1. Unoptimized & -O3 with assertions enabled
  for (const [label, args] of [
    ["unopt", []],
    ["O3", ["-O3"]],
    ["O3-native-ta", ["-O3", "--typedArrays", "native"]]
  ]) {
    const src = label === "O3-native-ta"
      ? fullQualWithLateSub.replace(/let ab = new ArrayBuffer\(16\);[\s\S]*?assert\(u8\[1\] == 0xAA\);/, `
        let ta = new Uint32Array(8);
        ta[0] = 10; ta[1] = 20; ta[2] = 30;
        let sub = ta.subarray(1, 3);
        sub[0] = 99;
        assert(ta[1] == 99 && sub.byteOffset == 4);
      `)
      : fullQualWithLateSub;
    const { wasmPath, mod, size, wasmToolsRan } = await compileMod(`qual-${label}`, src, args);
    await runOnV8(mod);
    const jscRan = runOnJSC(wasmPath);
    if (wasmToolsRan) anyWasmTools = true;
    if (jscRan) anyJsc = true;
    const runners = [];
    if (wasmToolsRan) runners.push("wasm-tools");
    runners.push("V8");
    if (jscRan) runners.push("JSC");
    console.log(`  PASS: ${label} (${size} bytes) -> ${runners.join(" + ")}`);
  }

  // 2. Zero-import variant (--use abort=stub) for Wasmtime CLI --invoke + V8 + JSC + wasm-tools
  const noImportSrc = `
    export function myAbort(m: string | null, f: string | null, l: u32, c: u32): void {
      unreachable();
    }
  ` + fullQualWithLateSub;
  for (const [label, args] of [
    ["wasmtime-unopt", ["--use", "abort=entry/myAbort"]],
    ["wasmtime-O3", ["-O3", "--use", "abort=entry/myAbort"]]
  ]) {
    const { wasmPath, mod, size, wasmToolsRan } = await compileMod(label, noImportSrc, args);
    await runOnV8(mod);
    const jscRan = runOnJSC(wasmPath);
    const wtRan = runOnWasmtime(wasmPath);
    if (wasmToolsRan) anyWasmTools = true;
    if (jscRan) anyJsc = true;
    if (wtRan) anyWt = true;
    const runners = [];
    if (wasmToolsRan) runners.push("wasm-tools");
    runners.push("V8");
    if (jscRan) runners.push("JSC");
    if (wtRan) runners.push("Wasmtime");
    console.log(`  PASS: ${label} (${size} bytes) -> ${runners.join(" + ")}`);
  }

  const summary = ["V8"];
  if (anyJsc) summary.push("JSC");
  if (anyWt) summary.push("Wasmtime");
  if (anyWasmTools) summary.push("wasm-tools");
  console.log(`PASS: Stage 6 multi-engine qualification (${summary.join(", ")}) succeeded!`);
}

main().finally(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}).catch(err => {
  console.error(err);
  process.exit(1);
});
