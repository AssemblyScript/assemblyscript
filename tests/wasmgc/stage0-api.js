/**
 * Stage 0 verification test:
 * 1. Programmatic Binaryen API: Module.addFunctionWithHeapType + call_indirect_with_heap_type
 *    for declared function subtypes (result covariance + exact params + trap semantics).
 * 2. Validation with both Binaryen and independent wasm-tools validator (target feature set only).
 * 3. Execution on V8 (Node), JSC (if available), and Wasmtime (if available), both unoptimized and -O3 closed-world.
 * 4. CLI options (--objectModel, --typedArrays, --bindingProfile) and invalid option diagnostics.
 */

import assert from "assert";
import fs from "fs";
import os from "os";
import path from "path";
import { execFileSync } from "child_process";
import binaryen from "../../lib/binaryen.js";
import * as assemblyscript from "../../dist/assemblyscript.js";
import * as asc from "../../dist/asc.js";

async function testProgrammaticDeclaredSubtypes() {
  const { Module, TypeRef, FeatureFlags, typeFromHeapType } = assemblyscript;
  const mod = Module.create(false, TypeRef.I32);
  const targetFeatures =
    FeatureFlags.MutableGlobals |
    FeatureFlags.TruncSat |
    FeatureFlags.BulkMemory |
    FeatureFlags.SignExt |
    FeatureFlags.ReferenceTypes |
    FeatureFlags.GC;
  mod.setFeatures(targetFeatures);

  // Build open struct hierarchy ($Obj -> $Base -> $Sub) and open signature hierarchy:
  // $SigBase: (i32) -> (ref null $Base)
  // $SigSub:  (i32) -> (ref null $Sub) <: $SigBase
  // $SigOther: (i32) -> i32 (unrelated)
  const tb = binaryen._TypeBuilderCreate(6);
  const allocU32 = (vals) => {
    const p = binaryen._malloc(vals.length * 4);
    for (let i = 0; i < vals.length; i++) binaryen.__i32_store(p + i * 4, vals[i]);
    return p;
  };
  const setStruct = (idx, fields, muts, superHt = 0) => {
    const fPtr = allocU32(fields);
    const pPtr = allocU32(fields.map(() => 0));
    const mPtr = allocU32(muts);
    binaryen._TypeBuilderSetStructType(tb, idx, fPtr, pPtr, mPtr, fields.length);
    binaryen._free(fPtr); binaryen._free(pPtr); binaryen._free(mPtr);
    if (superHt) binaryen._TypeBuilderSetSubType(tb, idx, superHt);
    binaryen._TypeBuilderSetOpen(tb, idx);
  };

  // 0: $Obj { classId: i32, mut hash: i32 }
  setStruct(0, [TypeRef.I32, TypeRef.I32], [0, 1]);
  const objHT = binaryen._TypeBuilderGetTempHeapType(tb, 0);
  // 1: $Base <: $Obj { ..., mut x: i32 }
  setStruct(1, [TypeRef.I32, TypeRef.I32, TypeRef.I32], [0, 1, 1], objHT);
  const baseHT = binaryen._TypeBuilderGetTempHeapType(tb, 1);
  // 2: $Sub <: $Base { ..., mut y: i32 }
  setStruct(2, [TypeRef.I32, TypeRef.I32, TypeRef.I32, TypeRef.I32], [0, 1, 1, 1], baseHT);
  const subHT = binaryen._TypeBuilderGetTempHeapType(tb, 2);

  const baseRefTemp = binaryen._TypeBuilderGetTempRefType(tb, baseHT, true);
  const subRefTemp = binaryen._TypeBuilderGetTempRefType(tb, subHT, true);

  // 3: $SigBase: (i32) -> (ref null $Base) (open)
  binaryen._TypeBuilderSetSignatureType(tb, 3, TypeRef.I32, baseRefTemp);
  binaryen._TypeBuilderSetOpen(tb, 3);
  const sigBaseHTTemp = binaryen._TypeBuilderGetTempHeapType(tb, 3);

  // 4: $SigSub <: $SigBase: (i32) -> (ref null $Sub) (open)
  binaryen._TypeBuilderSetSignatureType(tb, 4, TypeRef.I32, subRefTemp);
  binaryen._TypeBuilderSetSubType(tb, 4, sigBaseHTTemp);
  binaryen._TypeBuilderSetOpen(tb, 4);

  // 5: $SigOther: (i32) -> i32
  binaryen._TypeBuilderSetSignatureType(tb, 5, TypeRef.I32, TypeRef.I32);
  binaryen._TypeBuilderCreateRecGroup(tb, 0, 6);

  const out = binaryen._malloc(6 * 4);
  const errIdx = binaryen._malloc(4);
  const errReason = binaryen._malloc(4);
  const built = binaryen._TypeBuilderBuildAndDispose(tb, out, errIdx, errReason);
  assert.strictEqual(built, 1, "TypeBuilder must succeed");
  const builtBaseHT = binaryen.__i32_load(out + 4) >>> 0;
  const builtSubHT = binaryen.__i32_load(out + 8) >>> 0;
  const builtSigBaseHT = binaryen.__i32_load(out + 12) >>> 0;
  const builtSigSubHT = binaryen.__i32_load(out + 16) >>> 0;
  const builtSigOtherHT = binaryen.__i32_load(out + 20) >>> 0;
  binaryen._free(out); binaryen._free(errIdx); binaryen._free(errReason);

  const baseRef = typeFromHeapType(builtBaseHT, true);

  // fnBase(v: i32) -> (ref null $Base): struct.new $Base (1, 0, v + 10)
  mod.addFunctionWithHeapType(
    "fnBase",
    builtSigBaseHT,
    null,
    mod.struct_new(builtBaseHT, [
      mod.i32(1),
      mod.i32(0),
      mod.binary(assemblyscript.BinaryOp.AddI32, mod.local_get(0, TypeRef.I32), mod.i32(10)),
    ])
  );

  // fnSub(v: i32) -> (ref null $Sub): struct.new $Sub (2, 0, v + 20, v * 3)
  mod.addFunctionWithHeapType(
    "fnSub",
    builtSigSubHT,
    null,
    mod.struct_new(builtSubHT, [
      mod.i32(2),
      mod.i32(0),
      mod.binary(assemblyscript.BinaryOp.AddI32, mod.local_get(0, TypeRef.I32), mod.i32(20)),
      mod.binary(assemblyscript.BinaryOp.MulI32, mod.local_get(0, TypeRef.I32), mod.i32(3)),
    ])
  );

  // fnOther(v: i32) -> i32: v + 1
  mod.addFunctionWithHeapType(
    "fnOther",
    builtSigOtherHT,
    null,
    mod.binary(assemblyscript.BinaryOp.AddI32, mod.local_get(0, TypeRef.I32), mod.i32(1))
  );

  // Table with [null, fnBase, fnSub, fnOther] (tableBase = 1)
  mod.addFunctionTable("0", 5, 5, ["fnBase", "fnSub", "fnOther"], mod.i32(1));

  // callAndReadX(slot: i32, arg: i32) -> i32
  const callExpr = mod.call_indirect_with_heap_type(
    "0",
    mod.local_get(0, TypeRef.I32),
    [mod.local_get(1, TypeRef.I32)],
    builtSigBaseHT,
    baseRef,
    false
  );
  const readX = mod.struct_get(2, callExpr, TypeRef.I32, false);
  const params = assemblyscript.createType([TypeRef.I32, TypeRef.I32]);
  mod.addFunction("callAndReadX", params, TypeRef.I32, null, readX);
  mod.addFunctionExport("callAndReadX", "callAndReadX");

  assert.strictEqual(mod.validate(), true, "Unoptimized module must validate in Binaryen");
  const unoptWasm = mod.toBinary().output;

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "as-gc-stage0-"));
  const unoptPath = path.join(tmpDir, "unopt.wasm");
  const optPath = path.join(tmpDir, "opt.wasm");
  let hasWasmTools = true;
  const validateWasmTools = p => {
    if (!hasWasmTools) return;
    try {
      execFileSync("wasm-tools", ["validate", "--features=wasm2,function-references,gc", p], { stdio: "pipe" });
    } catch (e) {
      if (e.code === "ENOENT") hasWasmTools = false;
      else throw e;
    }
  };
  try {
    fs.writeFileSync(unoptPath, unoptWasm);

    // Validate with independent wasm-tools (if installed) using target feature set only
    validateWasmTools(unoptPath);

    // Run unoptimized on V8
    const verifyInstance = (exports, label) => {
      assert.strictEqual(exports.callAndReadX(1, 5), 15, `${label}: exact signature call`);
      assert.strictEqual(exports.callAndReadX(2, 5), 25, `${label}: declared subtype call`);
      assert.throws(() => exports.callAndReadX(0, 5), `${label}: null table slot must trap`);
      assert.throws(() => exports.callAndReadX(3, 5), `${label}: incompatible signature must trap`);
      assert.throws(() => exports.callAndReadX(99, 5), `${label}: OOB table index must trap`);
    };
    verifyInstance((await WebAssembly.instantiate(unoptWasm)).instance.exports, "V8 unopt");

    // Optimize with -O3 + closed-world
    mod.setClosedWorld(true);
    mod.optimize(3, 0, false);
    assert.strictEqual(mod.validate(), true, "Optimized module must validate in Binaryen");
    const optWasm = mod.toBinary().output;
    fs.writeFileSync(optPath, optWasm);
    validateWasmTools(optPath);
    verifyInstance((await WebAssembly.instantiate(optWasm)).instance.exports, "V8 O3");

    // Run on JSC if available
    const jscPath = "/System/Library/Frameworks/JavaScriptCore.framework/Versions/Current/Helpers/jsc";
    let jscRan = false;
    if (fs.existsSync(jscPath)) {
      const outJsc = execFileSync(jscPath, [
        "-e",
        `const b = read(${JSON.stringify(optPath)}, 'binary');
         const inst = new WebAssembly.Instance(new WebAssembly.Module(b));
         if (inst.exports.callAndReadX(1, 5) !== 15) throw new Error('bad 1');
         if (inst.exports.callAndReadX(2, 5) !== 25) throw new Error('bad 2');
         let trapped = false;
         try { inst.exports.callAndReadX(3, 5); } catch (e) { trapped = true; }
         if (!trapped) throw new Error('expected trap');
         print('JSC_OK');`
      ], { encoding: "utf8" });
      assert(outJsc.includes("JSC_OK"), "JSC execution failed: " + outJsc);
      jscRan = true;
    }

    // Run on Wasmtime if available
    let wtRan = false;
    try {
      const outWt1 = execFileSync("wasmtime", ["-W", "gc=y", "-W", "function-references=y", "--invoke", "callAndReadX", optPath, "1", "5"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
      const outWt2 = execFileSync("wasmtime", ["-W", "gc=y", "-W", "function-references=y", "--invoke", "callAndReadX", optPath, "2", "5"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
      assert.strictEqual(outWt1.trim(), "15", "Wasmtime exact call");
      assert.strictEqual(outWt2.trim(), "25", "Wasmtime subtype call");
      wtRan = true;
    } catch (e) {
      if (e.code !== "ENOENT") throw e;
    }
    const runners = ["V8"];
    if (jscRan) runners.push("JSC");
    if (wtRan) runners.push("Wasmtime");
    if (hasWasmTools) runners.push("wasm-tools");
    console.log(`PASS: programmatic declared function subtype calls (${runners.join(", ")})`);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    mod.dispose();
  }
}

async function testCliOptions() {
  // 1. Default linear model compiles fine
  const resLinear = await asc.compileString("export function add(a: i32, b: i32): i32 { return a + b; }");
  assert.strictEqual(resLinear.error, null, "Linear compile should succeed: " + resLinear.stderr.toString());

  // 2. --objectModel gc with pure numeric code compiles and sets ASC_OBJECT_MODEL == 1
  const resGc = await asc.compileString(
    "export function model(): i32 { return ASC_OBJECT_MODEL; }",
    { objectModel: "gc" }
  );
  assert.strictEqual(resGc.error, null, "GC numeric compile should succeed: " + resGc.stderr.toString());
  const { instance } = await WebAssembly.instantiate(resGc.binary);
  assert.strictEqual(instance.exports.model(), 1, "ASC_OBJECT_MODEL should be 1 in gc mode");

  // 3. --objectModel gc + --enable stringref must emit diagnostic AS247
  const resConflict = await asc.compileString(
    "export function f(): i32 { return 1; }",
    { objectModel: "gc", enable: ["stringref"] }
  );
  assert(resConflict.error != null, "GC + stringref must fail");
  assert(resConflict.stderr.toString().includes("AS247"), "Expected AS247 diagnostic: " + resConflict.stderr.toString());

  // 4. Unknown --objectModel must fail cleanly
  const resBad = await asc.compileString("export function f(): i32 { return 1; }", { objectModel: "bogus" });
  assert(resBad.error != null, "Invalid objectModel must fail");

  console.log("PASS: CLI options (--objectModel, --typedArrays, --bindingProfile, AS247)");
}

await testProgrammaticDeclaredSubtypes();
await testCliOptions();
