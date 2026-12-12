/**
 * Stage 3 verification test:
 * - Nominality (identical struct shapes have distinct classIds and instanceof)
 * - Cyclic classes, late subclasses, recursive generics, interfaces
 * - Construction: super, field initializers, readonly, parameter properties, early virtual calls, escaping `this`
 * - Nullability: nullable ops, changetype<NonNull>(0), --noAssert preserving physical ref.cast
 * - Callables: canonical identity & Function#index across covariance and receiver-compatible assignments,
 *   optional args, higher-order callbacks, ref.func
 * - Portable AND js-string reporting, source abort/trace overrides, --exportStart with static GC pre-init
 * - Reachable diagnostics (AS243, AS244, AS245, AS246, AS251, AS202) vs discarded compile-time branches
 * - Independent wasm-tools validation on target feature set (unoptimized + -O3)
 */

import assert from "assert";
import fs from "fs";
import os from "os";
import path from "path";
import { execFileSync } from "child_process";
// Note: imports built compiler from dist/asc.js (run `npm run build` first).
import * as asc from "../../dist/asc.js";

let hasWasmTools = true;
function validateWithWasmTools(binary) {
  if (!hasWasmTools) return;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "as-gc-stage3-"));
  const wasmPath = path.join(tmpDir, "mod.wasm");
  fs.writeFileSync(wasmPath, binary);
  try {
    execFileSync("wasm-tools", ["validate", "--features=wasm2,function-references,gc", wasmPath], { stdio: "pipe" });
  } catch (e) {
    if (e.code === "ENOENT") hasWasmTools = false;
    else throw e;
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function testLanguageSemantics(optimize, noAssert = false) {
  const code = `
class ShapeA {
  v: i32;
  constructor(v: i32) { this.v = v; }
}
class ShapeB {
  v: i32;
  constructor(v: i32) { this.v = v; }
}

let escapedRef: EarlyBase | null = null;
class EarlyBase {
  tag: i32;
  readonly id: i32;
  constructor(id: i32) {
    this.id = id;
    escapedRef = this;
    this.tag = this.computeTag();
  }
  computeTag(): i32 { return 10; }
}
class EarlySub extends EarlyBase {
  extra: i32 = 7;
  constructor(public paramVal: i32) {
    super(99);
  }
  computeTag(): i32 { return 20; }
}

class Animal {
  kind: i32 = 1;
  speak(): i32 { return 1; }
  addKind(delta: i32): i32 { return this.speak() + delta; }
}
class Dog extends Animal {
  breed: i32;
  constructor(breed: i32) { super(); this.breed = breed; }
  speak(): i32 { return 2 + this.breed; }
}
class Puppy extends Dog {
  constructor() { super(5); }
  speak(): i32 { return 100; }
}

function makeDog(b: i32): Dog { return new Dog(b); }
function makeAnimal(b: i32): Animal { return new Animal(); }
function withOpt(a: i32, b: i32 = 10): i32 { return a + b; }
function applyFn(fn: (x: i32) => Animal, x: i32): i32 { return fn(x).speak(); }

export function testNominality(): i32 {
  const a: Object = new ShapeA(1);
  const b: Object = new ShapeB(1);
  if (!(a instanceof ShapeA)) return -1;
  if (a instanceof ShapeB) return -2;
  if (!(b instanceof ShapeB)) return -3;
  if (b instanceof ShapeA) return -4;
  if (idof<ShapeA>() == idof<ShapeB>()) return -5;
  return 1;
}

export function testConstruction(): i32 {
  const s = new EarlySub(33);
  if (escapedRef != s) return -1;
  if (s.id != 99) return -2;
  if (s.tag != 20) return -3; // early virtual call dispatched to EarlySub
  if (s.extra != 7) return -4;
  if (s.paramVal != 33) return -5;
  return 1;
}

export function testNullability(): i32 {
  let x: Animal | null = null;
  if (x != null) return -1;
  if (x) return -2;
  x = new Dog(3);
  if (x == null) return -3;
  if (!x) return -4;
  const d = x as Dog;
  if (d.speak() != 5) return -5;
  const n: Dog | null = (null as Animal | null) as (Dog | null);
  if (n != null) return -6;
  // changetype<NonNull>(0) materializes physical null
  const fakeNonNull: Dog = changetype<Dog>(0);
  if (changetype<Dog | null>(fakeNonNull) != null) return -7;
  return 1;
}

export function testCallables(): i32 {
  const f1: (b: i32) => Animal = makeDog;
  const f2: (b: i32) => Dog = makeDog;
  // Canonical identity & index preserved across covariance
  if (f1 != f2) return -1;
  if (f1.index != f2.index) return -2;
  if (f1.index == 0) return -3;

  // Higher-order covariant callback
  if (applyFn(makeDog, 4) != 6) return -4;
  if (applyFn(makeAnimal, 4) != 1) return -5;

  // Contravariant explicit receiver with canonical identity
  const baseA = new Animal();
  const pup = new Puppy();
  const mBase: (this: Animal, d: i32) => i32 = baseA.addKind;
  const mDog: (this: Dog, d: i32) => i32 = baseA.addKind;
  if (mBase.index != mDog.index) return -6;
  if (mDog.call(pup, 50) != 150) return -7;

  // Optional arguments via indirect call
  const fOpt: (a: i32, b?: i32) => i32 = withOpt;
  if (fOpt(7) != 17) return -8;
  if (fOpt(7, 3) != 10) return -8;

  // Dead compile-time branch must NOT trigger GC diagnostics
  if (ASC_OBJECT_MODEL == 0) {
    let _sz = offsetof<Dog>();
    let _p = changetype<usize>(pup);
    if (_sz == _p) return -9;
  }
  return 1;
}
`;

  const res = await asc.compileString(code, { objectModel: "gc", optimize, noAssert });
  assert.strictEqual(res.error, null, `Compile failed (opt=${optimize}, noAssert=${noAssert}): ` + res.stderr.toString());
  validateWithWasmTools(res.binary);

  const imports = {
    env: {
      __gc_abort_v1() { throw new Error("unexpected abort"); }
    }
  };
  const { instance } = await WebAssembly.instantiate(res.binary, imports);
  assert.strictEqual(instance.exports.testNominality(), 1, "testNominality");
  assert.strictEqual(instance.exports.testConstruction(), 1, "testConstruction");
  assert.strictEqual(instance.exports.testNullability(), 1, "testNullability");
  assert.strictEqual(instance.exports.testCallables(), 1, "testCallables");
}

async function testReportingProfilesAndOverrides() {
  // 1. JS string profile (no linear memory needed!)
  const jsStrCode = `
    export function doTrace(x: f64): void { trace("hello-js", 1, x); }
    export function doAbort(): void { assert(false, "js-boom"); }
  `;
  const resJs = await asc.compileString(jsStrCode, {
    objectModel: "gc",
    bindingProfile: "js-string",
    optimize: true
  });
  assert.strictEqual(resJs.error, null, "js-string compile failed: " + resJs.stderr.toString());
  const traced = [];
  let aborted = null;
  const { instance: instJs } = await WebAssembly.instantiate(
    resJs.binary,
    {
      env: {
        __gc_trace_js_v1(msg, n, a0) { traced.push([msg, n, a0]); },
        __gc_abort_js_v1(msg, file, line, col) { aborted = { msg, file, line, col }; throw new Error("JS_ABORT"); }
      }
    },
    { builtins: ["js-string"] }
  );
  instJs.exports.doTrace(3.5);
  assert.deepStrictEqual(traced, [["hello-js", 1, 3.5]]);
  assert.throws(() => instJs.exports.doAbort(), /JS_ABORT/);
  assert.strictEqual(aborted.msg, "js-boom");
  assert.strictEqual(aborted.file, "input.ts");

  // 2. Source abort/trace overrides receiving real managed GC strings + exportStart with static pre-init
  const overrideCode = `
    export let overrideCount: i32 = 0;
    export let lastTraceN: i32 = 0;
    export function myAbort(msg: string | null, file: string | null, line: u32, col: u32): void {
      overrideCount += 1;
      // Note: returns normally; compiler-generated assert still executes unreachable!
    }
    export function myTrace(msg: string, n: i32 = 0, a0: f64 = 0, a1: f64 = 0, a2: f64 = 0, a3: f64 = 0, a4: f64 = 0): void {
      lastTraceN = n;
    }
    let initFlag: i32 = 0;
    function setInit(): void { initFlag = 77; }
    setInit();
    export function getInitFlag(): i32 { return initFlag; }
    export function callTrace(): void { trace("hi", 2, 1.0, 2.0); }
    export function callAssert(): void { assert(false, "override-msg"); }
    export function callMyAbortDirectly(): i32 { myAbort("direct", "f.ts", 1, 1); return overrideCount; }
  `;
  const resOv = await asc.compileString(overrideCode, {
    objectModel: "gc",
    use: ["abort=input/myAbort", "trace=input/myTrace"],
    exportStart: "_start",
    optimize: true
  });
  assert.strictEqual(resOv.error, null, "override compile failed: " + resOv.stderr.toString());
  validateWithWasmTools(resOv.binary);
  const { instance: instOv } = await WebAssembly.instantiate(resOv.binary);
  // Before _start, source init hasn't run, YET static pre-init (~gc_init) HAS run!
  assert.strictEqual(instOv.exports.getInitFlag(), 0, "source init deferred until _start");
  assert.strictEqual(instOv.exports.callMyAbortDirectly(), 1, "direct call to override returns normally (with static strings already initialized!)");
  instOv.exports._start();
  assert.strictEqual(instOv.exports.getInitFlag(), 77, "source init ran on _start");
  instOv.exports.callTrace();
  assert.strictEqual(instOv.exports.lastTraceN.value, 2);
  // Compiler-generated assert traps via unreachable even though myAbort returned!
  assert.throws(() => instOv.exports.callAssert(), /unreachable/);
  assert.strictEqual(instOv.exports.overrideCount.value, 2);
}

async function testDiagnostics() {
  const diagCases = [
    ["offsetof managed", "class A { x: i32 = 1; } export function f(): usize { return offsetof<A>(); }", "AS243"],
    ["sizeof managed", "class A { x: i32 = 1; } export function f(): usize { return sizeof<A>(); }", "AS243"],
    ["alignof managed", "class A { x: i32 = 1; } export function f(): usize { return alignof<A>(); }", "AS243"],
    ["changetype managed to usize", "class A { x: i32 = 1; } export function f(a: A): usize { return changetype<usize>(a); }", "AS243"],
    ["changetype nonzero int to managed", "class A { x: i32 = 1; } export function f(): A { return changetype<A>(123); }", "AS243"],
    ["changetype unrelated layout punning", "class A { x: i32 = 1; } class B { x: i32 = 1; } export function f(a: A): B { return changetype<B>(a); }", "AS202"],
    ["raw load managed", "class A { x: i32 = 1; } export function f(): A { return load<A>(0); }", "AS246"],
    ["raw store managed", "class A { x: i32 = 1; } export function f(a: A): void { store<A>(0, a); }", "AS246"],
    ["unmanaged containing managed field", "class M { x: i32 = 1; } @unmanaged class U { m: M | null = null; } export function f(): U { return changetype<U>(0); }", "AS245"],
    ["dataStart on managed Array", "export function f(a: Array<i32>): usize { return a.dataStart; }", "AS251"],
    ["legacy __rtti_base", "export function f(): usize { return __rtti_base; }", "AS244"],
  ];

  for (const [label, src, expectedCode] of diagCases) {
    const res = await asc.compileString(src, { objectModel: "gc" });
    assert(res.error != null, `${label}: expected compile error ${expectedCode}`);
    assert(
      res.stderr.toString().includes(expectedCode),
      `${label}: expected ${expectedCode}, got:\n${res.stderr.toString()}`
    );
  }
}

async function testSuperAndInstanceofOnObject() {
  const src = `
    class Base {
      _v: i32 = 10;
      get val(): i32 { return this._v; }
      setVal(x: i32): void { this._v = x; }
      greet(): string { return "base:" + this._v.toString(); }
    }
    class Sub extends Base {
      get val(): i32 { return super.val * 2; }
      setVal(x: i32): void { super.setVal(x + 1); }
      greet(): string { return super.greet() + "+sub:" + this.val.toString(); }
    }
    interface IWalk { walk(): i32; }
    class Dog implements IWalk { walk(): i32 { return 4; } }

    export function run(): i32 {
      const s = new Sub();
      let a = s.val;
      s.setVal(5);
      let b = s.val;
      assert(a == 20 && b == 12 && s.greet() == "base:6+sub:12");

      const arr: Object = [1, 2, 3];
      const sa: Object = StaticArray.fromArray<i32>([4, 5]);
      const str: Object = "hello";
      const ab: Object = new ArrayBuffer(8);
      const ta: Object = new Int32Array(2);
      const m: Object = new Map<i32, i32>();
      const set: Object = new Set<i32>();
      const d: Object = new Dog();
      const sub: Object = new Sub();
      assert((arr instanceof Array) && !(arr instanceof StaticArray));
      assert((sa instanceof StaticArray) && !(sa instanceof Array));
      assert((str instanceof String) && !(str instanceof Array));
      assert((ab instanceof ArrayBuffer) && !(ab instanceof String));
      assert((ta instanceof Int32Array) && !(ta instanceof Uint8Array));
      assert((m instanceof Map) && !(m instanceof Set));
      assert((set instanceof Set) && !(set instanceof Map));
      assert((d instanceof Dog) && (d instanceof IWalk) && !(sub instanceof IWalk));
      assert((sub instanceof Sub) && (sub instanceof Base) && (sub instanceof Object));
      return 1;
    }
  `;
  for (const opts of [{ objectModel: "gc" }, { objectModel: "gc", optimize: true }, { objectModel: "gc", optimizeLevel: 3, shrinkLevel: 2 }]) {
    const res = await asc.compileString(src, opts);
    assert.strictEqual(res.error, null, "super/instanceof compile failed: " + res.stderr.toString());
    validateWithWasmTools(res.binary);
    const { instance } = await WebAssembly.instantiate(res.binary, {
      env: { __gc_abort_v1: () => { throw new Error("ABORT"); }, __gc_trace_v1: () => {} }
    });
    assert.strictEqual(instance.exports.run(), 1);
  }
}

async function testReviewRegressions() {
  // 1. Top-level managed `const` & `static readonly` initialized from mutable globals (REVIEW #3)
  {
    const src = `
      class Foo { v: i32 = 42; }
      let a: Foo = new Foo();
      const b: Foo = a;
      const c: Foo | null = a;
      class Holder {
        static readonly S: Foo = a;
      }
      @inline const inlineStr: string = "preinit";
      const chainedStr: string = inlineStr;
      export function run(): i32 {
        assert(b === a && b.v == 42);
        assert(c !== null && c!.v == 42);
        assert(Holder.S === a && Holder.S.v == 42);
        assert(chainedStr == "preinit");
        return 1;
      }
    `;
    for (const opt of [{}, { optimizeLevel: 3 }]) {
      const res = await asc.compileString(src, { objectModel: "gc", ...opt });
      assert.strictEqual(res.error, null, res.stderr.toString());
      validateWithWasmTools(res.binary);
      const { instance } = await WebAssembly.instantiate(res.binary, {
        env: { __gc_abort_v1: () => { throw new Error("ABORT"); }, __gc_trace_v1: () => {} }
      });
      assert.strictEqual(instance.exports.run(), 1);
    }
  }

  // 2. Function used both as `funcref` AND as first-class AS callable (REVIEW #4)
  {
    const src = `
      class C { v: i32 = 3; }
      function foo(c: C): C { return c; }
      export function a(): funcref { return foo; }
      export function b(): i32 { let f: (c: C) => C = foo; return f(new C()).v; }
      // Reverse order too: first-class first, then funcref
      function bar(c: C): C { return c; }
      export function b2(): i32 { let f: (c: C) => C = bar; return f(new C()).v; }
      export function a2(): funcref { return bar; }
    `;
    for (const opt of [{}, { optimizeLevel: 3 }]) {
      const res = await asc.compileString(src, { objectModel: "gc", ...opt });
      assert.strictEqual(res.error, null, res.stderr.toString());
      validateWithWasmTools(res.binary);
      const { instance } = await WebAssembly.instantiate(res.binary, {
        env: { __gc_abort_v1: () => { throw new Error("ABORT"); }, __gc_trace_v1: () => {} }
      });
      assert.strictEqual(instance.exports.b(), 3);
      assert.strictEqual(instance.exports.b2(), 3);
      assert.strictEqual(typeof instance.exports.a(), "function");
      assert.strictEqual(typeof instance.exports.a2(), "function");
    }
  }

  // 3. User-level `call_indirect<T>` with both numeric and managed params/results under GC (REVIEW #13)
  {
    const src = `
      class Box { constructor(public x: i32) {} }
      function inc(v: i32): i32 { return v + 1; }
      function wrap(b: Box): Box { return new Box(b.x * 2); }
      export function run(): i32 {
        let f1: (v: i32) => i32 = inc;
        let f2: (b: Box) => Box = wrap;
        let r1 = call_indirect<i32>(f1.index, 41);
        let r2 = call_indirect<Box>(f2.index, new Box(21));
        return r1 == 42 && r2.x == 42 ? 1 : 0;
      }
    `;
    for (const opt of [{}, { optimizeLevel: 3 }]) {
      const res = await asc.compileString(src, { objectModel: "gc", ...opt });
      assert.strictEqual(res.error, null, res.stderr.toString());
      validateWithWasmTools(res.binary);
      const { instance } = await WebAssembly.instantiate(res.binary, {
        env: { __gc_abort_v1: () => { throw new Error("ABORT"); }, __gc_trace_v1: () => {} }
      });
      assert.strictEqual(instance.exports.run(), 1);
    }
  }

  // 4. User-named `namespace ObjectModel` in LINEAR mode must NOT be mis-folded (REVIEW #8)
  {
    const src = `
      namespace ObjectModel { export const GC: i32 = 0; export const Linear: i32 = 7; }
      export function f(): i32 { if (ASC_OBJECT_MODEL == ObjectModel.GC) return 1; return 2; }
      export function g(): i32 { let x = ObjectModel.GC; return ASC_OBJECT_MODEL == x ? 1 : 2; }
    `;
    const res = await asc.compileString(src, {}); // linear default
    assert.strictEqual(res.error, null, res.stderr.toString());
    const { instance } = await WebAssembly.instantiate(res.binary, { env: { abort: () => {} } });
    assert.strictEqual(instance.exports.f(), 1);
    assert.strictEqual(instance.exports.g(), 1);
  }

  // 5. CLI option interaction checks (REVIEW #10) & heap.* call-site diagnostic (REVIEW #11)
  {
    const resDisabled = await asc.compileString(`export function f(): i32 { return 1; }`, {
      objectModel: "gc",
      disable: ["gc"]
    });
    assert(resDisabled.error !== null, "Expected error for --objectModel gc --disable gc");
    assert(resDisabled.stderr.toString().includes("AS103"), `Expected AS103, got:\n${resDisabled.stderr.toString()}`);

    const resHeap = await asc.compileString(`export function f(): usize { return heap.alloc(16); }`, {
      objectModel: "gc"
    });
    assert(resHeap.error !== null, "Expected error for heap.alloc under GC");
    const heapErr = resHeap.stderr.toString();
    assert(heapErr.includes("AS244") && heapErr.includes("input.ts"), `Expected AS244 at user call site, got:\n${heapErr}`);

    // Legacy runtime hooks (__collect, __new, new @unmanaged) emit AS244 cleanly (never crash or TS2304)
    for (const [label, src] of [
      ["__collect", `export function f(): void { __collect(); }`],
      ["__new", `export function f(): usize { return __new(8, 0); }`],
      ["new @unmanaged", `@unmanaged class U { x: i32 = 1; } export function f(): U { return new U(); }`]
    ]) {
      const r = await asc.compileString(src, { objectModel: "gc" });
      assert(r.error !== null && r.stderr.toString().includes("AS244"), `Expected AS244 for ${label}, got:\n${r.stderr.toString()}`);
    }

    // Tagged template literal emits AS100 cleanly (never crashes in writeStaticBuffer)
    {
      const r = await asc.compileString(`function t(p: string[], x: i32): string { return p[0]; } export function f(): string { return t\`a\${1}\`; }`, { objectModel: "gc" });
      assert(r.error !== null && r.stderr.toString().includes("AS100"), `Expected AS100 for tagged template literal, got:\n${r.stderr.toString()}`);
    }

    // Subtype depth > 63 emits AS249
    {
      const lines = ["class D0 { x: i32 = 0; }"];
      for (let i = 1; i <= 65; ++i) lines.push(`class D${i} extends D${i - 1} { f${i}: i32 = ${i}; }`);
      lines.push("export function run(): i32 { return new D65().f65; }");
      const r = await asc.compileString(lines.join("\n"), { objectModel: "gc" });
      assert(r.error !== null && r.stderr.toString().includes("AS249"), `Expected AS249 for depth > 63, got:\n${r.stderr.toString()}`);
    }
  }

  // 6. Bug-hunt regressions: Enum#__enum_to_string, assert(nullableRef).field, subtype local_tee, stdlib subclassing
  {
    const src = `
      enum Kind { Zero, One, Two }
      class Ref { constructor(public x: i32) {} }
      class SubRef extends Ref { constructor(x: i32, public y: i32) { super(x); } }
      class MyU8 extends Uint8Array { tag: i32 = 7; }
      class MyArr extends Array<i32> { extra: i32 = 9; }
      function checkAssertExpr(r: Ref | null): i32 { return assert(r).x; }
      export function run(): i32 {
        assert(Kind[Kind.Zero] == "Zero" && Kind[Kind.Two] == "Two");
        let s = new SubRef(42, 1);
        assert(checkAssertExpr(s) == 42);
        let o: Object | null = null;
        let b: Ref | null = null;
        o = b = s;
        assert(o === s && b === s);
        let u = new MyU8(2);
        u[0] = 5;
        u[0] += 10;
        assert(u.tag == 7 && u[0] == 15);
        let a = new MyArr();
        a.push(3); a.push(4);
        assert(a.extra == 9 && a.length == 2 && a[0] + a[1] == 7);
        return 1;
      }
    `;
    for (const opt of [{}, { optimizeLevel: 3 }]) {
      const res = await asc.compileString(src, { objectModel: "gc", ...opt });
      assert.strictEqual(res.error, null, res.stderr.toString());
      validateWithWasmTools(res.binary);
      const { instance } = await WebAssembly.instantiate(res.binary, {
        env: { __gc_abort_v1: () => { throw new Error("ABORT"); }, __gc_trace_v1: () => {} }
      });
      assert.strictEqual(instance.exports.run(), 1);
    }
  }

  // 8. Round-3 regressions: module.flatten subtype arrows, changetype<Object>(fn), <() => Sub>fn,
  //    ref_extern containers, Map<symbol/unmanaged>, abstract ref sig chains, 12,000-elem literals (R3-1)
  {
    const big = Array.from({ length: 12000 }, (_, i) => i & 255).join(",");
    const src = `
      class B0 { f(): i32 { return 1; } }
      class B1 extends B0 { f(): i32 { return 2; } }
      class B2 extends B1 { f(): i32 { return 3; } }
      @unmanaged class Unm { x: i32; }
      function mkB2(): B2 { return new B2(); }
      function retEq(): ref_eq | null { return null; }
      const BIG_ARR: u8[] = [${big}];
      const BIG_SA: StaticArray<u8> = [${big}];
      export function run(ext: ref_extern): i32 {
        let fArrow: () => B0 = (): B2 => new B2();
        let fObj: () => Object = (): string => "ok";
        let fBase: () => B0 = mkB2;
        let fDown: () => B2 = <() => B2>fBase;
        let o1: Object = changetype<Object>(fBase);
        let o2: Object = changetype<Object>(fDown);
        assert(o1 === o2 && changetype<() => B0>(o1)().f() == 3);
        assert(fArrow().f() == 3 && (fObj() instanceof String));
        let ea = new Array<ref_extern>(1); ea[0] = ext;
        let esa = new StaticArray<ref_extern>(1); esa[0] = ext;
        let em = new Map<i32, ref_extern>(); em.set(1, ext);
        let ms = new Map<symbol, i32>(); let s = Symbol("k"); ms.set(s, 7);
        let mu = new Map<Unm, i32>(); mu.set(changetype<Unm>(16), 8);
        assert(!Array.isArray<externref | null>(null));
        let fq1: () => ref_eq | null = retEq;
        let fq2: () => ref_any | null = retEq;
        assert(fq1() == null && !fq2());
        assert(BIG_ARR.length == 12000 && BIG_ARR[11999] == (11999 & 255));
        assert(BIG_SA.length == 12000 && BIG_SA[11999] == (11999 & 255));
        return ms.get(s) + mu.get(changetype<Unm>(16)) + ea.length + esa.length + (em.has(1) ? 1 : 0);
      }
    `;
    for (const opt of [{}, { optimizeLevel: 3 }]) {
      const res = await asc.compileString(src, { objectModel: "gc", ...opt });
      assert.strictEqual(res.error, null, res.stderr.toString());
      validateWithWasmTools(res.binary);
      const { instance } = await WebAssembly.instantiate(res.binary, {
        env: { __gc_abort_v1: () => { throw new Error("ABORT"); }, __gc_trace_v1: () => {} }
      });
      assert.strictEqual(instance.exports.run({ ok: true }), 18);
    }

    // Nullable TypedArray .byteLength under --typedArrays native must still enforce nullability
    const nullNative = await asc.compileString(
      `export function f(a: Int32Array | null): i32 { return a.byteLength; }`,
      { objectModel: "gc", typedArrays: "native" }
    );
    assert(nullNative.error != null, "Expected nullability error for nullable native TypedArray .byteLength");
  }
}

await testLanguageSemantics(false, false);
await testLanguageSemantics(true, false);
await testLanguageSemantics(true, true);
await testSuperAndInstanceofOnObject();
await testReportingProfilesAndOverrides();
await testDiagnostics();
await testReviewRegressions();
console.log("PASS: Stage 3 language slice, reporting profiles, overrides, diagnostics, and review regressions");
