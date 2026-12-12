import assert from "assert";
import { execFileSync } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";
import { pathToFileURL } from "url";
import * as asc from "../../cli/index.js";
import loader from "../../lib/loader/index.js";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "as-wasmgc-stage5-"));

let hasWasmTools = true;
async function compileWithBindings(name, source, extraArgs = []) {
  const dir = path.join(tmpDir, name);
  fs.mkdirSync(dir, { recursive: true });
  const files = new Map();
  const stdout = asc.createMemoryStream();
  const stderr = asc.createMemoryStream();
  const { error } = await asc.main(
    ["entry.ts", "--objectModel", "gc", "-o", "out.wasm", ...extraArgs],
    {
      stdout,
      stderr,
      readFile: f => (f === "entry.ts" ? source : null),
      writeFile: (f, contents) => {
        files.set(f, contents);
        fs.writeFileSync(path.join(dir, f), contents);
      },
      listFiles: () => []
    }
  );
  if (error) {
    throw new Error(`Compile ${name} failed:\n${stderr.toString()}\n${error.message}`);
  }
  const wasmPath = path.join(dir, "out.wasm");
  if (hasWasmTools) {
    try {
      execFileSync("wasm-tools", ["validate", "--features=wasm2,function-references,gc", wasmPath], { stdio: "pipe" });
    } catch (e) {
      if (e.code === "ENOENT") hasWasmTools = false;
      else throw e;
    }
  }

  // Verify NO legacy linear GC runtime exports exist
  const wasmBuf = Buffer.from(files.get("out.wasm"));
  const isJsString = extraArgs.includes("js-string");
  const mod = await WebAssembly.compile(wasmBuf, isJsString ? { builtins: ["js-string"] } : undefined);
  const exportNames = WebAssembly.Module.exports(mod).map(e => e.name);
  for (const forbidden of ["__new", "__pin", "__unpin", "__collect", "__rtti_base", "__visit_globals"]) {
    assert(!exportNames.includes(forbidden), `Forbidden legacy export ${forbidden} found in GC binary ${name}`);
  }

  return { dir, files, wasmBuf, wasmPath, mod, exportNames };
}

const boundarySource = `
import { HASH } from "util/hash";

@external("env", "hostEcho")
declare function hostEcho(s: string): string;

@external("env", "hostReentrant")
declare function hostReentrant(): void;

export interface Speakable {
  speak(): i32;
}

class Dog implements Speakable {
  constructor(public volume: i32) {}
  speak(): i32 { return this.volume * 2; }
}

class Rock {
  constructor(public weight: i32) {}
}

export function makeDog(v: i32): Dog {
  return new Dog(v);
}

export function makeRock(w: i32): Rock {
  return new Rock(w);
}

export function callSpeak(s: Speakable): i32 {
  return s.speak();
}

export function readDogVolume(d: Dog): i32 {
  return d.volume;
}

export function readNullableDog(d: Dog | null): i32 {
  if (d == null) return -1;
  return d.volume;
}

export function sameHandle(a: Object, b: Object): bool {
  return a === b;
}

export function greet(name: string): string {
  return "Hello, " + name + "!";
}

export function nullableGreet(name: string | null): string | null {
  if (name === null) return null;
  return "Hi " + changetype<string>(name);
}

export function distinctStringHashes(a: string, b: string): bool {
  return a == b && HASH<Object>(a) != HASH<Object>(b);
}

export function roundtripViaHost(s: string): string {
  return hostEcho("wasm:" + s);
}

export function triggerNestedTrace(): void {
  trace("outer-before", 1, 10);
  hostReentrant();
  trace("outer-after", 1, 20);
}

export function innerTrace(): void {
  trace("inner-reentrant", 2, 1, 2);
}

export function triggerAbort(): void {
  abort("boom-msg", "custom.ts", 42, 7);
}
`;

async function testProfile(profile, optArgs) {
  const tag = `${profile}-${optArgs.join("") || "unopt"}`;
  const { dir, files, mod } = await compileWithBindings(
    `raw-${tag}`,
    boundarySource,
    ["--bindingProfile", profile, "--bindings", "raw", ...optArgs]
  );

  // Verify generated JS has no legacy WeakSet/FinalizationRegistry/__pin/__new
  const jsCode = files.get("out.js");
  assert(!jsCode.includes("__pin") && !jsCode.includes("__new") && !jsCode.includes("FinalizationRegistry") && !jsCode.includes("WeakSet"),
    `Generated GC bindings should not contain legacy runtime/WeakSet glue`);

  // Verify .d.ts generated cleanly
  const dtsCode = files.get("out.d.ts");
  assert(dtsCode.includes("greet(name: string): string"), `Expected string signature in .d.ts:\n${dtsCode}`);
  assert(dtsCode.includes("__Internref"), `Expected opaque __Internref handle in .d.ts:\n${dtsCode}`);

  const bindingsMod = await import(pathToFileURL(path.join(dir, "out.js")).href);
  const traces = [];
  let reenterTarget = null;
  let throwOnTrace = false;

  const exports = await bindingsMod.instantiate(mod, {
    env: {
      hostEcho(s) {
        return `host(${s})`;
      },
      hostReentrant() {
        reenterTarget.innerTrace();
      },
      trace(msg, n, a0, a1) {
        traces.push({ msg, n, a0, a1 });
        if (throwOnTrace) throw new Error("HOST_TRACE_BOOM");
      }
    }
  });
  reenterTarget = exports;

  // 1. Opaque handle round-trips + nominal interface dispatch + undefined->null (R2-5)
  const dog = exports.makeDog(21);
  const rock = exports.makeRock(99);
  assert.strictEqual(exports.readDogVolume(dog), 21);
  assert.strictEqual(exports.callSpeak(dog), 42);
  assert.strictEqual(exports.sameHandle(dog, dog), true);
  assert.strictEqual(exports.sameHandle(dog, rock), false);
  assert.strictEqual(exports.readNullableDog(null), -1);
  assert.strictEqual(exports.readNullableDog(undefined), -1);
  assert.strictEqual(exports.readNullableDog(dog), 21);

  // 2. Non-null (TypeError) & nominal host-contract enforcement + consistent string coercion (R2-5)
  assert.throws(() => exports.readDogVolume(null), TypeError, "Expected TypeError when passing null to non-null Dog");
  assert.throws(() => exports.readDogVolume(undefined), TypeError, "Expected TypeError when passing undefined to non-null Dog");
  assert.throws(() => exports.greet(null), TypeError, "Expected TypeError when passing null to non-null string");
  assert.throws(() => exports.callSpeak(rock), "Expected trap when passing non-Speakable Rock to Speakable interface");
  assert.throws(() => exports.readDogVolume(rock), "Expected trap when passing Rock to Dog parameter");
  assert.strictEqual(exports.greet(42), "Hello, 42!", "Non-string input should coerce consistently across profiles");
  assert.strictEqual(exports.nullableGreet(undefined), null);
  assert.strictEqual(exports.nullableGreet(42), "Hi 42");

  // 3. Internal __gc_* runtime helpers must not be exposed on returned bindings object (R2-5)
  assert.strictEqual("__gc_scratch_get_sp" in exports, false, "Internal __gc_scratch_get_sp must be hidden");
  assert.strictEqual("__gc_scratch_set_sp" in exports, false, "Internal __gc_scratch_set_sp must be hidden");
  assert.strictEqual("__gc_str_len_ext" in exports, false, "Internal __gc_str_len_ext must be hidden");

  // 4. String round-trips, nullability, host import echo, fresh private String identity
  assert.strictEqual(exports.greet("WasmGC"), "Hello, WasmGC!");
  assert.strictEqual(exports.nullableGreet(null), null);
  assert.strictEqual(exports.nullableGreet("Ada"), "Hi Ada");
  assert.strictEqual(exports.distinctStringHashes("dup", "dup"), true);
  assert.strictEqual(exports.roundtripViaHost("ping"), "host(wasm:ping)");

  // 5. Nested/reentrant trace
  traces.length = 0;
  exports.triggerNestedTrace();
  assert.deepStrictEqual(traces.map(t => t.msg), ["outer-before", "inner-reentrant", "outer-after"]);
  assert.strictEqual(traces[1].a0, 1);
  assert.strictEqual(traces[1].a1, 2);

  // 6. Exceptional trace unwinding recovers cleanly (Portable profile)
  if (profile === "portable") {
    throwOnTrace = true;
    assert.throws(() => exports.innerTrace(), /HOST_TRACE_BOOM/);
    throwOnTrace = false;
    assert.strictEqual(exports.greet("recovered"), "Hello, recovered!");
  }

  // 6. Default abort throws with decoded message & file:line:col
  assert.throws(() => exports.triggerAbort(), /abort: boom-msg at custom\.ts:42:7/);

  console.log(`  PASS: Raw bindings + Wasm boundary adapters (${tag})`);
}

async function testESMAndStartTime() {
  // Test ESM self-bootstrapping bindings for BOTH js-string and portable profiles
  for (const profile of ["js-string", "portable"]) {
    const src = `
      export function echo(s: string): string {
        return "[" + s + "]";
      }
      export function add(a: i32, b: i32): i32 {
        return a + b;
      }
    `;
    const { dir } = await compileWithBindings(
      `esm-${profile}`,
      src,
      ["--bindingProfile", profile, "--bindings", "esm", "-O3"]
    );
    const esmMod = await import(pathToFileURL(path.join(dir, "out.js")).href);
    assert.strictEqual(esmMod.add(19, 23), 42);
    assert.strictEqual(esmMod.echo("esm-ok"), "[esm-ok]");
    console.log(`  PASS: ESM bindings auto-load (${profile}, -O3)`);
  }

  // Test start-time reporting (literal + dynamic) with --importMemory in Portable profile
  {
    const startSrc = `
      let dyn = "dyn-" + "start";
      trace("start-literal", 1, 7);
      trace(dyn, 1, 9);
      export function ok(): i32 { return 1; }
    `;
    const { dir, mod } = await compileWithBindings(
      "start-portable-import-mem",
      startSrc,
      ["--bindingProfile", "portable", "--bindings", "raw", "--importMemory"]
    );
    const bindingsMod = await import(pathToFileURL(path.join(dir, "out.js")).href);
    const startTraces = [];
    const memory = new WebAssembly.Memory({ initial: 4 });
    const exports = await bindingsMod.instantiate(mod, {
      env: {
        memory,
        trace(msg, n, a0) {
          startTraces.push([msg, n, a0]);
        }
      }
    });
    assert.strictEqual(exports.ok(), 1);
    assert.deepStrictEqual(startTraces, [["start-literal", 1, 7], ["dyn-start", 1, 9]]);
    console.log("  PASS: Start-time literal & dynamic reporting with imported memory (portable)");
  }

  // Test start-time reporting in js-string profile (no linear memory needed!)
  {
    const startSrc = `
      let dyn = "js-" + "start";
      trace("js-literal", 1, 3);
      trace(dyn, 1, 4);
      export function ok(): i32 { return 1; }
    `;
    const { dir, mod } = await compileWithBindings(
      "start-js-string",
      startSrc,
      ["--bindingProfile", "js-string", "--bindings", "raw", "-O3"]
    );
    const bindingsMod = await import(pathToFileURL(path.join(dir, "out.js")).href);
    const startTraces = [];
    const exports = await bindingsMod.instantiate(mod, {
      env: {
        trace(msg, n, a0) {
          startTraces.push([msg, n, a0]);
        }
      }
    });
    assert.strictEqual(exports.ok(), 1);
    assert.deepStrictEqual(startTraces, [["js-literal", 1, 3], ["js-start", 1, 4]]);
    console.log("  PASS: Start-time literal & dynamic reporting (js-string, -O3)");
  }

  // Test @assemblyscript/loader with WasmGC module (portable profile)
  {
    const loaderSrc = `
      export function fail(): void {
        abort("loader-abort", "l.ts", 10, 2);
      }
      export function compute(x: i32): i32 {
        return x * 3;
      }
    `;
    const { wasmBuf } = await compileWithBindings("loader-gc", loaderSrc, ["--bindingProfile", "portable"]);
    const inst = await loader.instantiate(wasmBuf);
    assert.strictEqual(inst.exports.compute(14), 42);
    assert.throws(() => inst.exports.fail(), /abort: loader-abort at l\.ts:10:2/);
    console.log("  PASS: @assemblyscript/loader WasmGC compatibility");
  }
}

async function testGlobalsNonEnvImportsAndUnwinding() {
  const src = `
    @external("host", "echoStr")
    declare function hostEchoStr(s: string | null): string | null;
    @external("host", "maybeThrow")
    declare function hostMaybeThrow(s: string): string;
    export let globalStr: string = "init-global";
    export let globalOptStr: string | null = null;
    export function echo(s: string): string { return "as:" + s; }
    export function callHostEcho(s: string | null): string | null { return hostEchoStr(s); }
    export function callHostThrow(s: string): string { return hostMaybeThrow(s); }
    export function getGlobalStr(): string { return globalStr; }
    export function getGlobalOptStr(): string | null { return globalOptStr; }
  `;
  for (const profile of ["portable", "js-string"]) {
    const { dir, mod } = await compileWithBindings(`globals-${profile}`, src, [
      "--bindingProfile", profile, "--bindings", "raw", "-O3"
    ]);
    const glue = await import(pathToFileURL(path.join(dir, "out.js")).href + `?t=${Date.now()}`);
    let shouldThrow = false;
    const exports = await glue.instantiate(mod, {
      host: {
        echoStr: s => s === null ? null : `[host:${s}]`,
        maybeThrow: s => { if (shouldThrow) throw new Error("HOST_BOOM"); return "ok:" + s; }
      }
    });
    // Non-env module string import + 100KB huge string (chunked UTF-16)
    assert.strictEqual(exports.callHostEcho(null), null);
    assert.strictEqual(exports.callHostEcho("abc"), "[host:abc]");
    const huge = "abcdefghij".repeat(10000);
    assert.strictEqual(exports.echo(huge), "as:" + huge);
    // Exported string & nullable string globals + non-null setter rejection
    assert.strictEqual(exports.globalStr.value, "init-global");
    exports.globalStr.value = "updated";
    assert.strictEqual(exports.getGlobalStr(), "updated");
    assert.throws(() => { exports.globalStr.value = null; }, TypeError);
    assert.strictEqual(exports.globalOptStr.value, null);
    exports.globalOptStr.value = "opt";
    assert.strictEqual(exports.getGlobalOptStr(), "opt");
    exports.globalOptStr.value = null;
    assert.strictEqual(exports.getGlobalOptStr(), null);
    // Repeated exception unwinding through scratch memory (no frame leak)
    for (let i = 0; i < 100; i++) {
      shouldThrow = true;
      assert.throws(() => exports.callHostThrow("payload-".repeat(20)), /HOST_BOOM/);
      shouldThrow = false;
      assert.strictEqual(exports.callHostThrow("ok"), "ok:ok");
    }
    console.log(`  PASS: Exported string globals, non-env imports, 100KB strings, and unwinding (${profile})`);
  }
}

async function testScratchBoundAndEnumBindings() {
  // 1. Bounded scratch stack + 5000 caught aborts + LinearBuffer integrity (REVIEW #2)
  {
    const src = `
      let buf: LinearBuffer | null = null;
      export function setup(): void {
        let b = new LinearBuffer(1 << 16);
        for (let i = 0; i < (1 << 16); i += 4) b.store<i32>(i, 0x11111111);
        buf = b;
      }
      export function checksum(): i32 {
        let b = buf!;
        let bad = 0;
        for (let i = 0; i < (1 << 16); i += 4) if (b.load<i32>(i) != 0x11111111) bad++;
        return bad;
      }
      export function boom(x: i32): i32 {
        assert(x > 0, "x must be positive");
        return x;
      }
    `;
    const { mod } = await compileWithBindings("scratch-bound", src, ["-O3"]);
    const instance = await WebAssembly.instantiate(mod, {
      env: {
        __gc_abort_v1() { throw new Error("CAUGHT_ABORT"); },
        __gc_trace_v1() {}
      }
    });
    const exp = instance.exports;
    exp.setup();
    const spInitial = exp.__gc_scratch_get_sp();
    assert.strictEqual(exp.checksum(), 0);
    for (let i = 0; i < 5000; ++i) {
      assert.throws(() => exp.boom(0), /CAUGHT_ABORT/);
    }
    assert.strictEqual(exp.__gc_scratch_get_sp(), spInitial, "Scratch SP must not leak after 5000 caught aborts");
    assert.strictEqual(exp.checksum(), 0, "LinearBuffer memory must stay 100% intact after 5000 caught aborts");
    // Out-of-bounds __gc_scratch_set_sp must trap
    assert.throws(() => exp.__gc_scratch_set_sp(0), "Out-of-bounds scratch SP must trap");
    console.log("  PASS: Bounded scratch stack & LinearBuffer integrity across 5000 caught aborts");
  }

  // 2. Exported enum parity between .d.ts and GC JS bindings (REVIEW #7)
  for (const profile of ["portable", "js-string"]) {
    const enumSrc = `
      export enum Color { Red = 1, Green = 2, Blue = 5 }
      export const enum Flag { Off = 0, On = 1 }
      export function top(s: string): string { return s + "!"; }
    `;
    const { dir, files } = await compileWithBindings(
      `enum-esm-${profile}`,
      enumSrc,
      ["--bindingProfile", profile, "--bindings", "esm", "-O3"]
    );
    const dts = files.get("out.d.ts");
    const js = files.get("out.js");
    assert(dts.includes("export declare enum Color"), `Expected Color in .d.ts:\n${dts}`);
    assert(js.includes("Color"), `Expected Color in GC JS bindings:\n${js}`);
    const esmMod = await import(pathToFileURL(path.join(dir, "out.js")).href + `?t=${Date.now()}`);
    assert.strictEqual(esmMod.Color.Red, 1);
    assert.strictEqual(esmMod.Color.Green, 2);
    assert.strictEqual(esmMod.Color.Blue, 5);
    assert.strictEqual(esmMod.Color[1], "Red");
    assert.strictEqual(esmMod.top("hi"), "hi!");
    console.log(`  PASS: Exported enum bindings parity with .d.ts (${profile})`);
  }

  // 3. Optional managed string params, bool/u32/u64 globals, closed-world -O3 global mutations, null/huge abort
  for (const profile of ["portable", "js-string"]) {
    const src = `
      export let gBool: bool = true;
      export let gU32: u32 = 0xffffffff;
      export let gU64: u64 = 0xffffffffffffffff;
      export let gStr: string = "start";
      export function optFn(a: i32, b: string = "def", c: bool = true): string {
        return a.toString() + ":" + b + ":" + (c ? "1" : "0");
      }
      export function readGlobals(): i32 {
        return (!gBool && gU32 == 123 && gU64 == 456 && gStr == "changed") ? 1 : 0;
      }
      export function abortNull(): void { abort(null, null, 0, 0); }
      export function abortHuge(): void { abort("X".repeat(40000), "f.ts", 1, 1); }
    `;
    const { dir, mod } = await compileWithBindings(
      `opt-and-globals-${profile}`,
      src,
      ["--bindingProfile", profile, "--bindings", "raw", "-O3"]
    );
    const glue = await import(pathToFileURL(path.join(dir, "out.js")).href + `?t=${Date.now()}`);
    const aborts = [];
    const exp = await glue.instantiate(mod, {
      env: {
        abort(m, f, l, c) { aborts.push([m, f, l, c]); throw new Error("HOST_ABORT"); }
      }
    });
    assert.strictEqual(exp.optFn(1), "1:def:1");
    assert.strictEqual(exp.optFn(2, "hi"), "2:hi:1");
    assert.strictEqual(exp.optFn(3, "yo", false), "3:yo:0");
    assert.throws(() => exp.optFn(1, null), "Explicit null for optional non-null string param must trap");
    assert.strictEqual(exp.gBool.value, true);
    assert.strictEqual(exp.gU32.value, 0xffffffff);
    assert.strictEqual(exp.gU64.value, 0xffffffffffffffffn);
    assert.strictEqual(exp.gStr.value, "start");
    exp.gBool.value = false;
    exp.gU32.value = 123;
    exp.gU64.value = 456n;
    exp.gStr.value = "changed";
    assert.strictEqual(exp.readGlobals(), 1, "Closed-world O3 must reflect host writes to exported globals");
    assert.throws(() => exp.abortNull(), /HOST_ABORT/);
    assert.deepStrictEqual(aborts.pop(), [null, null, 0, 0]);
    assert.throws(() => exp.abortHuge(), /HOST_ABORT/);
    const hugeAbort = aborts.pop();
    assert.strictEqual(hugeAbort[1], "f.ts", "Huge abort must still deliver filename");
    assert.strictEqual(hugeAbort[2], 1);
    assert.strictEqual(hugeAbort[3], 1);
    if (profile === "js-string") {
      assert.strictEqual(hugeAbort[0].length, 40000);
    } else {
      assert(hugeAbort[0].length >= 20000 && /^X+$/.test(hugeAbort[0]), `Expected truncated X prefix, got len=${hugeAbort[0]?.length}`);
    }
    console.log(`  PASS: Optional managed params, typed globals (bool/u32/u64/string), and null/huge abort (${profile}, -O3)`);
  }
}

async function testRound2Regressions() {
  // R2-1: Scratch region is covered by declared memory & never overlaps LinearBuffer
  {
    const src = `
      let buf: LinearBuffer | null = null;
      export function setup(): void {
        let b = new LinearBuffer(2048);
        for (let i = 0; i < 2048; i += 4) b.store<i32>(i, 0x11111111);
        buf = b;
      }
      export function checksum(): i32 {
        let b = buf!;
        let bad = 0;
        for (let i = 0; i < 2048; i += 4) if (b.load<i32>(i) != 0x11111111) bad++;
        return bad;
      }
      export function boom(n: i32): void {
        assert(false, "x".repeat(n));
      }
      export function logHuge(n: i32): void {
        trace("t".repeat(n), 1, 7);
      }
    `;
    const { dir, mod } = await compileWithBindings("r2-1-scratch-mem", src, [
      "--bindingProfile", "portable", "--bindings", "raw", "-O3"
    ]);
    const glue = await import(pathToFileURL(path.join(dir, "out.js")).href + `?t=${Date.now()}`);
    const seenAborts = [];
    const seenTraces = [];
    const exp = await glue.instantiate(mod, {
      env: {
        abort(m, f) { seenAborts.push([m, f]); throw new Error("R2_ABORT"); },
        trace(m, n, a0) { seenTraces.push([m, n, a0]); }
      }
    });
    // Without setup() (no memory.grow): 32,700-unit abort must NOT trap OOB
    assert.throws(() => exp.boom(32700), /R2_ABORT/);
    assert(seenAborts[0][0].length >= 20000 && /^x+$/.test(seenAborts[0][0]));
    // With setup(): LinearBuffer must stay 100% uncorrupted after 32,700-unit abort & 40,000-unit trace
    exp.setup();
    assert.strictEqual(exp.checksum(), 0);
    assert.throws(() => exp.boom(32700), /R2_ABORT/);
    assert.strictEqual(exp.checksum(), 0, "LinearBuffer corrupted by large abort");
    exp.logHuge(40000);
    assert.strictEqual(seenTraces.length, 1);
    assert(seenTraces[0][0].length >= 30000 && /^t+$/.test(seenTraces[0][0]));
    assert.strictEqual(exp.checksum(), 0, "LinearBuffer corrupted by huge trace");

    // --initialMemory 1 must be diagnosed when portable scratch requires 2 pages
    const stderr = asc.createMemoryStream();
    const { error } = await asc.main(
      ["entry.ts", "--objectModel", "gc", "--initialMemory", "1", "-o", "out.wasm"],
      {
        stderr,
        readFile: f => (f === "entry.ts" ? src : null),
        writeFile: () => {},
        listFiles: () => []
      }
    );
    assert(error != null, "Expected --initialMemory 1 with scratch to fail");
    assert(stderr.toString().includes("AS105"), `Expected AS105, got:\n${stderr.toString()}`);
    console.log("  PASS: R2-1 & R2-4 scratch memory sizing, LinearBuffer isolation, and huge abort/trace truncation");
  }

  // R2-2: Stdlib host imports (Math.random, Date.now, console.log) & non-env ESM sibling module imports
  for (const profile of ["portable", "js-string"]) {
    const src = `
      @external("./hostmod.mjs", "add")
      declare function hostAdd(a: i32, b: i32): i32;
      @external("./hostmod.mjs", "greet")
      declare function hostGreet(s: string): string;
      export function runStdlib(): f64 {
        let r = Math.random();
        let now = Date.now();
        console.log("gc-esm-ok");
        return r >= 0.0 && r < 1.0 && now > 0 ? 1.0 : 0.0;
      }
      export function callSibling(a: i32, b: i32, s: string): string {
        return hostGreet(s) + ":" + hostAdd(a, b).toString();
      }
    `;
    const { dir } = await compileWithBindings(`r2-2-esm-${profile}`, src, [
      "--bindingProfile", profile, "--bindings", "esm", "-O3"
    ]);
    fs.writeFileSync(path.join(dir, "hostmod.mjs"), `
      export function add(a, b) { return a + b; }
      export function greet(s) { return "hi " + s; }
    `);
    const origLog = console.log;
    const logs = [];
    console.log = (...args) => logs.push(args.join(" "));
    let esmMod;
    try {
      esmMod = await import(pathToFileURL(path.join(dir, "out.js")).href + `?t=${Date.now()}`);
      assert.strictEqual(esmMod.runStdlib(), 1);
      assert.strictEqual(esmMod.callSibling(1, 2, "x"), "hi x:3");
    } finally {
      console.log = origLog;
    }
    assert(logs.includes("gc-esm-ok"), `Expected console.log output, got: ${JSON.stringify(logs)}`);
    console.log(`  PASS: R2-2 ESM stdlib imports (Math.random, Date.now, console.log) + sibling module (${profile})`);
  }

  // R2-3: Portable & js-string raw bindings consult globalThis fallback for env imports
  for (const profile of ["portable", "js-string"]) {
    const src = `
      @external("env", "hostStrR23")
      declare function hostStrR23(s: string): string;
      export function callGlobal(s: string): string {
        return hostStrR23(s);
      }
    `;
    const { dir, mod } = await compileWithBindings(`r2-3-global-${profile}`, src, [
      "--bindingProfile", profile, "--bindings", "raw", "-O3"
    ]);
    const glue = await import(pathToFileURL(path.join(dir, "out.js")).href + `?t=${Date.now()}`);
    globalThis.hostStrR23 = s => `H(${s})103`;
    try {
      const exp = await glue.instantiate(mod, {});
      assert.strictEqual(exp.callGlobal("q?"), "H(q?)103");
    } finally {
      delete globalThis.hostStrR23;
    }
    console.log(`  PASS: R2-3 globalThis fallback for env string imports (${profile})`);
  }
}

async function testRound3Regressions() {
  // R3-2 & R3-6: Nominal exported global setters + i31ref rejected at Object boundaries + ArrayBufferView nominal check
  {
    const src = `
      export class Pt { x: i32 = 7; }
      export class Twin { x: i32 = 99; }
      export let gPt: Pt = new Pt();
      export let gObj: Object = new Pt();
      export let gObjN: Object | null = null;
      export function mkPt(): Pt { return new Pt(); }
      export function mkTwin(): Twin { return new Twin(); }
      export function mkDV(): DataView { return new DataView(new ArrayBuffer(8)); }
      export function takeObj(o: Object): i32 { return o instanceof Pt ? 1 : 0; }
      export function takeObjN(o: Object | null): i32 { return o == null ? -1 : 1; }
      export function takeView(v: ArrayBufferView): i32 { return v.byteLength; }
      export function readX(): i32 { return gPt.x; }
    `;
    for (const profile of ["portable", "js-string"]) {
      const { dir, mod } = await compileWithBindings(`r3-2-6-${profile}`, src, [
        "--bindingProfile", profile, "--bindings", "raw", "-O3"
      ]);
      const glue = await import(pathToFileURL(path.join(dir, "out.js")).href + `?t=${Date.now()}`);
      const exp = await glue.instantiate(mod, {});
      const pt = exp.mkPt();
      const twin = exp.mkTwin();
      assert.throws(() => { exp.gPt.value = twin; }, "Exported global setter must reject structural twin");
      assert.throws(() => { exp.gPt.value = null; }, TypeError);
      exp.gPt.value = pt;
      assert.strictEqual(exp.readX(), 7);
      assert.throws(() => exp.takeObj(42), "Object param must reject i31ref");
      assert.throws(() => exp.takeObjN(42), "Object|null param must reject i31ref");
      assert.throws(() => { exp.gObj.value = 42; }, "Object global must reject i31ref");
      assert.throws(() => { exp.gObjN.value = 42; }, "Object|null global must reject i31ref");
      assert.throws(() => exp.takeView(exp.mkDV()), "ArrayBufferView boundary must reject DataView");
      assert.strictEqual(exp.takeObj(pt), 1);
      assert.strictEqual(exp.takeObjN(null), -1);
    }
    console.log("  PASS: R3-2 & R3-6 nominal global setters, i31ref rejection, and ArrayBufferView nominal boundary");
  }

  // R3-4: @assemblyscript/loader __newString/__getString (short + 40KB), custom abort/trace, linear-only error
  {
    const src = `
      export function echo(s: string): string { return s + "!"; }
      export function mkArr(): i32[] { return [1, 2, 3]; }
      export function doAbort(): void { abort("ld-msg", "ld.ts", 3, 4); }
      export function doTrace(): void { trace("ld-tr", 1, 2.5); }
    `;
    const { wasmBuf } = await compileWithBindings("r3-4-loader", src, ["--bindingProfile", "portable", "-O3"]);
    const gotAborts = [], gotTraces = [];
    const inst = await loader.instantiate(wasmBuf, {
      env: {
        abort(m, f, l, c) { gotAborts.push([m, f, l, c]); throw new Error("LD_ABORT"); },
        trace(m, n, a0) { gotTraces.push([m, n, a0]); }
      }
    });
    assert.strictEqual(inst.exports.__getString(inst.exports.echo(inst.exports.__newString("hi"))), "hi!");
    const big = "Q".repeat(40000);
    assert.strictEqual(inst.exports.__getString(inst.exports.echo(inst.exports.__newString(big))), big + "!");
    assert.throws(() => inst.exports.__getArray(inst.exports.mkArr()), /specific to linear memory/);
    inst.exports.doTrace();
    assert.deepStrictEqual(gotTraces, [["ld-tr", 1, 2.5]]);
    assert.throws(() => inst.exports.doAbort(), /LD_ABORT/);
    assert.deepStrictEqual(gotAborts, [["ld-msg", "ld.ts", 3, 4]]);
    console.log("  PASS: R3-4 @assemblyscript/loader __newString/__getString + custom abort/trace");
  }

  // Bindings hardening: export *, --exportStart computed enum, param shadowing, export default, .d.ts interface brands (R3-5/R3-7)
  {
    const otherSrc = `
      export function reEcho(s: string): string { return "re:" + s; }
      let base: i32 = 10;
      export enum CompEnum { A = base + 5, B = base + 9 }
    `;
    const entrySrc = `
      export * from "./other";
      export interface Shape { area(): i32; }
      export class Sq implements Shape { area(): i32 { return 9; } }
      export function mkSq(): Sq { return new Sq(); }
      export function area(s: Shape): i32 { return s.area(); }
      @external("env", "extEnvP")
      @external.js("return env.length;")
      declare function extEnvP(env: string): i32;
      @external("env", "argP")
      declare function argP(arguments: string): string;
      export function testShadow(): string { return argP("ok") + ":" + extEnvP("abcd").toString(); }
      function defFn(): i32 { return 77; }
      export { defFn as default };
    `;
    const dir = path.join(tmpDir, "r3-bindings-hardening");
    fs.mkdirSync(dir, { recursive: true });
    const files = new Map();
    const stderr = asc.createMemoryStream();
    const { error } = await asc.main(
      ["entry.ts", "--objectModel", "gc", "--bindings", "esm", "--exportStart", "_start", "-O3", "-o", "out.wasm"],
      {
        stderr,
        readFile: f => f === "entry.ts" ? entrySrc : (f === "other.ts" ? otherSrc : null),
        writeFile: (f, c) => { files.set(f, c); fs.writeFileSync(path.join(dir, f), c); },
        listFiles: () => []
      }
    );
    assert.strictEqual(error, null, stderr.toString());
    const dts = files.get("out.d.ts");
    assert(!dts.includes("extends Number"), "GC .d.ts handles must not extend Number (R3-7)");
    assert(dts.includes("unique symbol"), "GC .d.ts must emit unique symbol nominal/interface brands (R3-5)");
    globalThis.argP = s => `[${s}]`;
    try {
      const esm = await import(pathToFileURL(path.join(dir, "out.js")).href + `?t=${Date.now()}`);
      assert.strictEqual(esm.reEcho("hi"), "re:hi");
      assert.strictEqual(esm.CompEnum.A, 15);
      assert.strictEqual(esm.CompEnum.B, 19);
      assert.strictEqual(esm.area(esm.mkSq()), 9);
      assert.strictEqual(esm.testShadow(), "[ok]:4");
      assert.strictEqual(esm.default(), 77);
    } finally {
      delete globalThis.argP;
    }
    console.log("  PASS: R3-5/R3-7 .d.ts interface brands + export *, computed enum, param shadowing, export default");
  }
}

async function main() {
  console.log("Running Stage 5 WasmGC Host Bindings & Reporting ABI Verification...");
  await testProfile("js-string", []);
  await testProfile("js-string", ["-O3"]);
  await testProfile("js-string", ["-O3", "--noAssert"]);
  await testProfile("portable", []);
  await testProfile("portable", ["-O3"]);
  await testGlobalsNonEnvImportsAndUnwinding();
  await testESMAndStartTime();
  await testScratchBoundAndEnumBindings();
  await testRound2Regressions();
  await testRound3Regressions();
  console.log("PASS: Stage 5 host bindings, reporting ABI, and loader verified!");
}

main().finally(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}).catch(err => {
  console.error(err);
  process.exit(1);
});
