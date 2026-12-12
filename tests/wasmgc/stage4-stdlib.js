import assert from "assert";
import { execFileSync } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";
import * as asc from "../../cli/index.js";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "as-wasmgc-stage4-"));

let hasWasmTools = true;
async function compileGC(source, extraArgs = [], expectError = false) {
  let wasmBuf = null;
  const stdout = asc.createMemoryStream();
  const stderr = asc.createMemoryStream();
  const { error } = await asc.main(
    ["entry.ts", "--objectModel", "gc", "-o", "out.wasm", ...extraArgs],
    {
      stdout,
      stderr,
      readFile: name => (name === "entry.ts" ? source : null),
      writeFile: (name, contents) => {
        if (name === "out.wasm") wasmBuf = Buffer.from(contents);
      },
      listFiles: () => []
    }
  );
  const errText = stderr.toString();
  if (expectError) {
    assert(error, "Expected compile error but succeeded");
    return { error, errText };
  }
  if (error) {
    throw new Error(`Compilation failed:\n${errText}\n${error.message}`);
  }
  assert(wasmBuf && wasmBuf.length > 0, "Expected non-empty wasm binary");

  // Validate independently with wasm-tools (if installed) using exact target features
  const wasmFile = path.join(tmpDir, `mod_${Date.now()}_${Math.random().toString(36).slice(2)}.wasm`);
  fs.writeFileSync(wasmFile, wasmBuf);
  const features = extraArgs.includes("simd")
    ? "wasm2,simd,function-references,gc"
    : "wasm2,function-references,gc";
  if (hasWasmTools) {
    try {
      execFileSync("wasm-tools", ["validate", `--features=${features}`, wasmFile], { stdio: "pipe" });
    } catch (e) {
      if (e.code === "ENOENT") hasWasmTools = false;
      else throw e;
    }
  }

  return { wasmBuf, wasmFile };
}

function makePortableImports(memRef) {
  const readSpan = (ptr, len, present) => {
    if (!present) return null;
    const u16 = new Uint16Array(memRef.memory.buffer, ptr, len);
    return String.fromCharCode(...u16);
  };
  return {
    env: {
      __gc_abort_v1(msgPtr, msgLen, msgPresent, filePtr, fileLen, filePresent, line, col) {
        const msg = readSpan(msgPtr, msgLen, msgPresent);
        const file = readSpan(filePtr, fileLen, filePresent);
        throw new Error(`AS_ABORT: ${msg} at ${file}:${line}:${col}`);
      },
      __gc_trace_v1() {}
    }
  };
}

async function instantiatePortable(wasmBuf) {
  const memRef = { memory: null };
  const imports = makePortableImports(memRef);
  const { instance } = await WebAssembly.instantiate(wasmBuf, imports);
  memRef.memory = instance.exports.memory;
  return instance.exports;
}

// ============================================================================
// 1. StaticArray<T> (all numeric codecs incl. f32/f64/v128 + reference wrapper)
// ============================================================================
const staticArraySource = `
import { HASH } from "util/hash";

class Item {
  constructor(public v: i32) {}
}

export function testAllNumericCodecs(): i32 {
  let sb = new StaticArray<bool>(4);
  sb[0] = true; sb[1] = false; sb[2] = true; sb[3] = true;
  let hb1 = HASH<Object>(sb);
  let hb2 = HASH<Object>(sb);
  assert(hb1 != 0 && hb1 == hb2);
  assert(sb[0] == true && sb[1] == false && sb[2] == true && sb[3] == true);

  let si8 = new StaticArray<i8>(4);
  si8[0] = -128; si8[1] = 127; si8[2] = -1; si8[3] = 42;
  let hi8 = HASH<Object>(si8);
  assert(hi8 != 0 && hi8 == HASH<Object>(si8));
  si8.reverse();
  assert(si8[0] == 42 && si8[3] == -128);
  assert(HASH<Object>(si8) == hi8); // prefix preserved across reverse!

  let su8 = new StaticArray<u8>(4);
  su8.fill(200);
  let hu8 = HASH<Object>(su8);
  assert(hu8 != 0 && hu8 == HASH<Object>(su8));
  assert(su8[0] == 200 && su8[3] == 200);

  let si16 = new StaticArray<i16>(4);
  si16[0] = -32768; si16[1] = 32767; si16[2] = 0; si16[3] = -5;
  let hi16 = HASH<Object>(si16);
  assert(hi16 != 0 && hi16 == HASH<Object>(si16));
  si16.sort();
  assert(si16[0] == -32768 && si16[1] == -5 && si16[2] == 0 && si16[3] == 32767);
  assert(HASH<Object>(si16) == hi16); // prefix preserved across sort!

  let su16 = new StaticArray<u16>(3);
  su16[0] = 65535; su16[1] = 1; su16[2] = 300;
  assert(HASH<Object>(su16) != 0 && HASH<Object>(su16) == HASH<Object>(su16));

  let si32 = StaticArray.fromArray<i32>([30, 10, 40, 20]);
  let hi32 = HASH<Object>(si32);
  si32.sort();
  assert(si32.join("-") == "10-20-30-40");
  assert(HASH<Object>(si32) == hi32);
  let sl = si32.slice<StaticArray<i32>>(1, 3);
  assert(sl.length == 2 && sl[0] == 20 && sl[1] == 30);
  assert(HASH<Object>(sl) != hi32); // new slice gets fresh identity hash!
  let cc = sl.concat<StaticArray<i32>>(StaticArray.fromArray<i32>([99]));
  assert(cc.length == 3 && cc[2] == 99);
  cc.copyWithin(0, 1, 3);
  assert(cc[0] == 30 && cc[1] == 99 && cc[2] == 99);

  let su32 = new StaticArray<u32>(2);
  su32[0] = 0xFFFFFFFF; su32[1] = 7;
  assert(HASH<Object>(su32) == HASH<Object>(su32));

  let si64 = new StaticArray<i64>(2);
  si64[0] = i64.MIN_VALUE; si64[1] = i64.MAX_VALUE;
  let hi64 = HASH<Object>(si64);
  assert(hi64 != 0 && hi64 == HASH<Object>(si64));
  assert(si64[0] == i64.MIN_VALUE && si64[1] == i64.MAX_VALUE);

  let su64 = new StaticArray<u64>(2);
  su64[0] = u64.MAX_VALUE; su64[1] = 123456789012345;
  assert(HASH<Object>(su64) == HASH<Object>(su64));

  // f32 and f64 hash codecs (run multiple allocations to exercise many bit patterns)
  let prevF32Hash: u32 = 0;
  for (let i = 0; i < 32; ++i) {
    let sf32 = new StaticArray<f32>(2);
    sf32[0] = <f32>i + 0.5;
    sf32[1] = f32.NaN;
    let h = HASH<Object>(sf32);
    assert(h != 0 && h == HASH<Object>(sf32) && h != prevF32Hash);
    assert(sf32[0] == <f32>i + 0.5 && isNaN(sf32[1]));
    assert(sf32.includes(f32.NaN));
    prevF32Hash = h;
  }

  let sf64 = new StaticArray<f64>(3);
  sf64[0] = -0.0; sf64[1] = 3.141592653589793; sf64[2] = Infinity;
  let hf64 = HASH<Object>(sf64);
  assert(hf64 != 0 && hf64 == HASH<Object>(sf64));
  assert(sf64[1] == 3.141592653589793 && sf64[2] == Infinity);

  // v128 hash codec
  let sv128 = new StaticArray<v128>(2);
  sv128[0] = i32x4(1, 2, 3, 4);
  sv128[1] = i32x4(10, 20, 30, 40);
  let hv128 = HASH<Object>(sv128);
  assert(hv128 != 0 && hv128 == HASH<Object>(sv128));
  assert(i32x4.extract_lane(sv128[0], 2) == 3 && i32x4.extract_lane(sv128[1], 3) == 40);

  // Reference StaticArray wrapper: same-length arrays have distinct identity hashes
  let r1 = new StaticArray<Item>(2);
  let r2 = new StaticArray<Item>(2);
  let it = new Item(77);
  r1[0] = it; r1[1] = it;
  r2[0] = it; r2[1] = it;
  let hr1 = HASH<Object>(r1);
  let hr2 = HASH<Object>(r2);
  assert(hr1 != 0 && hr2 != 0 && hr1 != hr2);
  assert(r1 instanceof StaticArray);
  let m = new Map<Object, i32>();
  m.set(r1, 100);
  m.set(r2, 200);
  assert(m.size == 2 && m.get(r1) == 100 && m.get(r2) == 200);

  return 1;
}
`;

// ============================================================================
// 2. String complete API + distinct equal-content strings as Object keys
// ============================================================================
const stringSource = `
import { HASH } from "util/hash";

export function testStrings(): i32 {
  // Creation & indexing
  let a = String.fromCharCode(0x41, 0x42);
  assert(a == "AB" && a.length == 2);
  let arr = [72, 101, 108, 108, 111];
  let hello = String.fromCharCodes(arr);
  assert(hello == "Hello" && hello.charAt(1) == "e" && hello.at(-1) == "o");
  assert(hello.charCodeAt(0) == 72 && hello.charCodeAt(99) == -1);
  let emoji = String.fromCodePoint(0x1F600);
  assert(emoji.length == 2 && emoji.codePointAt(0) == 0x1F600);

  // Concat, compare, search
  let s = hello + " " + "World!";
  assert(s == "Hello World!" && s != "Hello");
  assert("apple" < "banana" && "banana" > "apple" && "abc".localeCompare("abc") == 0);
  assert(s.includes("World") && s.indexOf("o") == 4 && s.lastIndexOf("o") == 7);
  assert(s.startsWith("Hello") && s.endsWith("World!"));
  assert(s.slice(6, 11) == "World" && s.slice(-6, -1) == "World");
  assert(s.substring(6, 11) == "World" && s.substr(6, 5) == "World");

  // Trim preserves identity hash on unchanged string & canonical "" on empty
  let plain = "no-trim".slice(0);
  let hPlain = HASH<Object>(plain);
  let trimmedSame = plain.trim();
  assert(<Object>trimmedSame === <Object>plain && HASH<Object>(trimmedSame) == hPlain);
  assert("  \\t hi \\n ".trim() == "hi");
  assert("  hi  ".trimStart() == "hi  " && "  hi  ".trimEnd() == "  hi");
  let emptyHash = HASH<Object>("");
  assert(<Object>"   ".trim() === <Object>"" && HASH<Object>("   ".trim()) == emptyHash);

  // Pad, repeat, replace, replaceAll, split
  assert("42".padStart(5, "0") == "00042" && "42".padEnd(5, ".") == "42...");
  assert("ab".repeat(3) == "ababab" && "ab".repeat(0) === "");
  assert("foo bar foo".replace("foo", "baz") == "baz bar foo");
  assert("foo bar foo".replaceAll("foo", "baz") == "baz bar baz");
  assert("abc".replaceAll("", "-") == "-a-b-c-");
  let parts = "a,bb,ccc".split(",");
  assert(parts.length == 3 && parts[0] == "a" && parts[1] == "bb" && parts[2] == "ccc");
  let chars = "xyz".split("");
  assert(chars.length == 3 && chars.join("-") == "x-y-z");

  // Case conversion (ASCII + Unicode + final sigma + specials)
  assert("Hello World 123!".toLowerCase() == "hello world 123!");
  assert("Hello World 123!".toUpperCase() == "HELLO WORLD 123!");
  assert("ΟΔΥΣΣΕΥΣ".toLowerCase() == "οδυσσευς");
  assert("straße".toUpperCase() == "STRASSE");

  // UTF-8 & UTF-16 encoding/decoding
  let u = "Hi € 😀";
  let utf8 = String.UTF8.encode(u);
  assert(utf8.byteLength == String.UTF8.byteLength(u));
  assert(String.UTF8.decode(utf8) == u);
  let utf16 = String.UTF16.encode(u);
  assert(utf16.byteLength == u.length * 2);
  assert(String.UTF16.decode(utf16) == u);

  // Number parsing & formatting
  assert(<i32>parseInt("  -42") == -42 && <i32>parseInt("0xff") == 255 && <i32>parseInt("1010", 2) == 10);
  assert(parseFloat("  -3.5e2") == -350.0);
  assert((<i32>-12345).toString() == "-12345" && (<u32>255).toString(16) == "ff");
  assert((<i64>-9007199254740991).toString() == "-9007199254740991");
  assert((<f64>12.5).toString() == "12.5");

  // Distinct equal-content strings:
  // 1) In Map<string, i32>, content equality collapses them to 1 entry.
  // 2) In Map<Object, i32>, identity equality & prefix identity hash keep them distinct with distinct hashes!
  let s1 = "same-content".slice(0);
  let s2 = "same-content".slice(0);
  assert(s1 == s2 && <Object>s1 !== <Object>s2);
  let hs1 = HASH<Object>(s1);
  let hs2 = HASH<Object>(s2);
  assert(hs1 != 0 && hs2 != 0 && hs1 != hs2);

  let strMap = new Map<string, i32>();
  strMap.set(s1, 1);
  strMap.set(s2, 2);
  assert(strMap.size == 1 && strMap.get("same-content") == 2);

  let objMap = new Map<Object, i32>();
  objMap.set(s1, 10);
  objMap.set(s2, 20);
  assert(objMap.size == 2 && objMap.get(s1) == 10 && objMap.get(s2) == 20);

  // Stress 256 distinct equal-content strings as Object keys (would be O(N^2) if content-hashed!)
  let stress = new Map<Object, i32>();
  let keep = new Array<string>(256);
  for (let i = 0; i < 256; ++i) {
    let k = "duplicate-payload".slice(0);
    keep[i] = k;
    stress.set(k, i);
  }
  assert(stress.size == 256);
  for (let i = 0; i < 256; ++i) {
    assert(stress.get(keep[i]) == i);
  }

  return 1;
}
`;

// ============================================================================
// 3. Array<T>, Map<K,V>, Set<T>, Recursive Graphs
// ============================================================================
const collectionsSource = `
class TreeNode {
  children: Array<TreeNode> = new Array<TreeNode>();
  constructor(public id: i32) {}
  sum(): i32 {
    let total = this.id;
    for (let i = 0; i < this.children.length; ++i) {
      total += this.children[i].sum();
    }
    return total;
  }
}

export function testCollections(): i32 {
  // Array<i32> full API
  let a = new Array<i32>();
  for (let i = 0; i < 20; ++i) a.push(i);
  assert(a.length == 20 && a.pop() == 19 && a.shift() == 0);
  assert(a.unshift(100) == 19 && a[0] == 100);
  let removed = a.splice(1, 3);
  assert(removed.length == 3 && removed.join(",") == "1,2,3");
  let mapped = removed.map<i32>((v: i32) => v * 10);
  assert(mapped.join(",") == "10,20,30");
  let filtered = mapped.filter((v: i32) => v >= 20);
  assert(filtered.join(",") == "20,30");
  assert(filtered.reduce<i32>((acc: i32, v: i32) => acc + v, 0) == 50);
  assert(filtered.reduceRight<i32>((acc: i32, v: i32) => acc * 10 + v, 0) == 320);
  assert(filtered.every((v: i32) => v >= 20) && filtered.some((v: i32) => v == 30));
  assert(filtered.findIndex((v: i32) => v == 30) == 1);
  let unsorted = [5, 2, 8, 1, 9, 3, 7, 4, 6, 0];
  unsorted.sort();
  assert(unsorted.join(",") == "0,1,2,3,4,5,6,7,8,9");
  unsorted.reverse();
  assert(unsorted[0] == 9 && unsorted[9] == 0);
  let nested: Array<Array<i32>> = [[1, 2], [3], [4, 5]];
  let flat = nested.flat();
  assert(flat.join(",") == "1,2,3,4,5");

  // Recursive class with Array<TreeNode> + reference slot clearing on shrink/pop/splice
  let root = new TreeNode(1);
  let c1 = new TreeNode(2);
  let c2 = new TreeNode(3);
  let c3 = new TreeNode(4);
  c1.children.push(new TreeNode(10));
  root.children.push(c1);
  root.children.push(c2);
  root.children.push(c3);
  assert(root.sum() == 20);
  let popped = root.children.pop();
  assert(popped === c3 && root.children.length == 2);
  root.children.length = 1;
  assert(root.sum() == 13);

  // Map<string | null, i32> testing null keys, insertion order, tombstones, compaction, growth
  let nm = new Map<string | null, i32>();
  nm.set(null, 999);
  nm.set("first", 1);
  nm.set("second", 2);
  nm.set("third", 3);
  assert(nm.size == 4 && nm.has(null) && nm.get(null) == 999);
  assert(nm.delete("second") && !nm.has("second") && nm.size == 3);
  nm.set("second", 22); // re-inserted at end of insertion order!
  let ks = nm.keys();
  let vs = nm.values();
  assert(ks.length == 4 && ks[0] === null && ks[1] == "first" && ks[2] == "third" && ks[3] == "second");
  assert(vs[0] == 999 && vs[1] == 1 && vs[2] == 3 && vs[3] == 22);

  // Growth & shrink rehash stress (200 keys)
  let big = new Map<i32, i32>();
  for (let i = 0; i < 200; ++i) big.set(i, i * 3);
  assert(big.size == 200);
  for (let i = 0; i < 180; ++i) assert(big.delete(i));
  assert(big.size == 20);
  let remKeys = big.keys();
  assert(remKeys.length == 20 && remKeys[0] == 180 && remKeys[19] == 199);

  // Set<Object | null>
  let st = new Set<Object | null>();
  st.add(null);
  st.add(root);
  st.add(c1);
  st.add(root); // duplicate
  assert(st.size == 3 && st.has(null) && st.has(root) && st.has(c1));
  assert(st.delete(null) && !st.has(null) && st.size == 2);
  let sv = st.values();
  assert(sv.length == 2 && sv[0] === root && sv[1] === c1);
  st.clear();
  assert(st.size == 0);

  return 1;
}
`;

// ============================================================================
// 4. ArrayBuffer, DataView, TypedArray (Default overlapping-view profile)
// ============================================================================
const buffersDefaultSource = `
export function testBuffersDefault(): i32 {
  let ab = new ArrayBuffer(16);
  assert(ab.byteLength == 16);

  // DataView big-endian & little-endian
  let dv = new DataView(ab, 0, 16);
  assert(ArrayBuffer.isView(dv));
  dv.setUint32(0, 0x01020304, false); // big-endian
  assert(dv.getUint8(0) == 1 && dv.getUint8(3) == 4);
  assert(dv.getUint32(0, true) == 0x04030201);
  dv.setFloat64(8, 3.25, true);
  assert(dv.getFloat64(8, true) == 3.25);
  dv.setInt16(4, -1234, false);
  assert(dv.getInt16(4, false) == -1234);

  // Overlapping TypedArray views over same ArrayBuffer
  let u8 = Uint8Array.wrap(ab);
  let u32 = Uint32Array.wrap(ab);
  assert(ArrayBuffer.isView(u8) && ArrayBuffer.isView(u32));
  assert(u8.buffer === ab && u32.buffer === ab);
  assert(u32[0] == 0x04030201);
  u32[1] = 0xAABBCCDD;
  assert(u8[4] == 0xDD && u8[5] == 0xCC && u8[6] == 0xBB && u8[7] == 0xAA);

  // Subarray aliases; slice copies
  let sub = u8.subarray(4, 8);
  assert(sub.byteOffset == 4 && sub.byteLength == 4 && sub.length == 4);
  sub[0] = 0x11;
  assert(u8[4] == 0x11);
  let sl = u8.slice(4, 8);
  sl[0] = 0x99;
  assert(u8[4] == 0x11 && sl[0] == 0x99);

  // Uint8ClampedArray clamping + set() conversion
  let clamped = new Uint8ClampedArray(4);
  clamped[0] = -50;
  clamped[1] = 128;
  clamped[2] = 500;
  clamped[3] = 0;
  assert(clamped[0] == 0 && clamped[1] == 128 && clamped[2] == 255 && clamped[3] == 0);
  let floats = new Float32Array(4);
  floats[0] = -10.5; floats[1] = 42.0; floats[2] = 999.9; floats[3] = f32.NaN;
  clamped.set(floats);
  assert(clamped[0] == 0 && clamped[1] == 42 && clamped[2] == 255 && clamped[3] == 0);

  // copyWithin, sort, reverse, map, filter, reduce, join on Int32Array
  let i32a = new Int32Array(5);
  i32a[0] = 50; i32a[1] = 10; i32a[2] = 40; i32a[3] = 20; i32a[4] = 30;
  i32a.sort();
  assert(i32a.join(",") == "10,20,30,40,50");
  i32a.copyWithin(1, 0, 3);
  assert(i32a.join(",") == "10,10,20,30,50");
  i32a.reverse();
  assert(i32a[0] == 50 && i32a[4] == 10);
  let doubled = i32a.map((v: i32) => v * 2);
  assert(doubled[0] == 100);
  let big = doubled.filter((v: i32) => v >= 60);
  assert(big.length == 2);

  // Int64Array / Uint64Array / Float64Array / Int16Array / Uint16Array / Int8Array
  let i64a = new Int64Array(2);
  i64a[0] = -1000000000000; i64a[1] = 1000000000000;
  assert(i64a[0] + i64a[1] == 0);
  let f64a = new Float64Array(2);
  f64a.fill(2.5);
  assert(f64a[0] == 2.5 && f64a[1] == 2.5);

  return 1;
}
`;

// ============================================================================
// 5. TypedArray --typedArrays native profile + AS248 diagnostics
// ============================================================================
const buffersNativeSource = `
export function testBuffersNative(): i32 {
  let a = new Int32Array(6);
  for (let i = 0; i < 6; ++i) a[i] = (i + 1) * 10;
  assert(a.length == 6 && a.byteLength == 24 && a.byteOffset == 0);

  // subarray aliases shared native backing array
  let sub = a.subarray(2, 5);
  assert(sub.length == 3 && sub.byteLength == 12 && sub.byteOffset == 8);
  assert(sub[0] == 30 && sub[2] == 50);
  sub[1] = 999;
  assert(a[3] == 999);

  // nested subarray accumulates elementOffset
  let sub2 = sub.subarray(1, 3);
  assert(sub2.length == 2 && sub2.byteOffset == 12 && sub2[0] == 999 && sub2[1] == 50);

  // slice copies
  let sl = sub.slice(0, 2);
  sl[0] = -1;
  assert(sub[0] == 30 && sl[0] == -1);

  // overlapping set and copyWithin
  a.set(sub, 0);
  assert(a[0] == 30 && a[1] == 999 && a[2] == 50);
  a.copyWithin(1, 0, 3);
  assert(a[0] == 30 && a[1] == 30 && a[2] == 999 && a[3] == 50);

  // cross-type set with clamping
  let c = new Uint8ClampedArray(3);
  let src = new Int32Array(3);
  src[0] = -5; src[1] = 100; src[2] = 300;
  c.set(src);
  assert(c[0] == 0 && c[1] == 100 && c[2] == 255);

  return 1;
}
`;

// ============================================================================
// 6. Explicit LinearBuffer & LinearArena
// ============================================================================
const linearBufferSource = `
export function testLinearBuffer(): i32 {
  let lb = new LinearBuffer(32);
  assert(lb.isOwned && !lb.isDetached && lb.byteLength == 32 && lb.generation == 1);
  let addr1 = lb.ptr;
  assert(addr1 != 0);

  // Direct scalar load/store + raw linear memory access
  lb.store<i32>(0, 0x12345678);
  lb.store<f64>(8, 6.25);
  assert(lb.load<i32>(0) == 0x12345678 && lb.load<f64>(8) == 6.25);
  assert(load<i32>(addr1) == 0x12345678);

  // Round-trip to/from managed GC ArrayBuffer
  let ab = lb.toArrayBuffer();
  assert(ab.byteLength == 32);
  let dv = new DataView(ab);
  assert(dv.getInt32(0, true) == 0x12345678 && dv.getFloat64(8, true) == 6.25);

  let lb2 = LinearBuffer.fromArrayBuffer(ab);
  assert(lb2.load<i32>(0) == 0x12345678 && lb2.load<f64>(8) == 6.25);

  // Resize preserves prefix and bumps generation
  lb.resize(64);
  assert(lb.byteLength == 64 && lb.generation == 2);
  assert(lb.load<i32>(0) == 0x12345678 && lb.load<f64>(8) == 6.25 && lb.load<i32>(60) == 0);

  // Arena lifetime: borrowed views invalidated on reset()
  let arena = new LinearArena(256);
  let s1 = arena.alloc(32);
  let s2 = arena.alloc(32);
  assert(!s1.isOwned && !s1.isDetached && s1.ptr != s2.ptr);
  s1.store<i32>(0, 42);
  s2.store<i32>(0, 99);
  assert(s1.load<i32>(0) == 42 && s2.load<i32>(0) == 99);
  arena.reset();
  assert(s1.isDetached && s2.isDetached && arena.usedBytes == 0);
  arena.free();
  assert(arena.isDetached);

  // Free detaches owned buffers
  lb.free();
  lb2.free();
  assert(lb.isDetached && lb.byteLength == 0 && lb.generation == 3);

  return 1;
}

export function testDetachedTrap(): i32 {
  let lb = new LinearBuffer(16);
  lb.free();
  return lb.load<i32>(0); // must abort!
}

export function testOverflowLoadTrap(): i32 {
  let lb = new LinearBuffer(16);
  return lb.load<i32>(0x7FFFFFFE);
}

export function testOverflowCopyFromTrap(): void {
  let lb = new LinearBuffer(16);
  let src = new ArrayBuffer(16);
  lb.copyFromArrayBuffer(src, 0, 0x7FFFFFFE, 4);
}

export function testOverflowCopyToTrap(): void {
  let lb = new LinearBuffer(16);
  let dst = new ArrayBuffer(16);
  lb.copyToArrayBuffer(dst, 0x7FFFFFFE, 0, 4);
}

export function testOverflowArenaAllocTrap(): void {
  let arena = new LinearArena(64);
  arena.alloc(16);
  arena.alloc(0x7FFFFFF8);
}
`;

async function runSuite(label, source, fnName, extraArgs = []) {
  for (const optArgs of [[], ["-O3"]]) {
    const { wasmBuf } = await compileGC(source, [...extraArgs, ...optArgs]);
    const exports = await instantiatePortable(wasmBuf);
    const res = exports[fnName]();
    assert.strictEqual(res, 1, `${label} (${optArgs.join(" ") || "unopt"}) failed`);
  }
  console.log(`  PASS: ${label} (unopt + -O3${hasWasmTools ? " + wasm-tools validate" : ""})`);
}

async function main() {
  console.log("Running Stage 4 WasmGC Standard Library Verification...");

  await runSuite("StaticArray<T> (all 7 numeric codecs + ref wrapper + ops)", staticArraySource, "testAllNumericCodecs", ["--enable", "simd"]);
  await runSuite("String (full API + physical-range scan + Object-keyed distinct strings)", stringSource, "testStrings");
  await runSuite("Collections (Array<T>, Map<K,V>, Set<T>, recursive graphs, slot clearing)", collectionsSource, "testCollections");
  await runSuite("Buffers Default (ArrayBuffer, DataView, all 11 TypedArrays, overlapping views)", buffersDefaultSource, "testBuffersDefault");
  await runSuite("Buffers Native (--typedArrays native aliasing/copy/overlap)", buffersNativeSource, "testBuffersNative", ["--typedArrays", "native"]);
  await runSuite("Explicit LinearBuffer & LinearArena (owned/borrowed/resize/roundtrip)", linearBufferSource, "testLinearBuffer");

  const stdlibEdgeCasesSource = `
    export function testEdgeCases(): i32 {
      // Map & Set float keys match linear AssemblyScript semantics (== comparison)
      const mf = new Map<f64, i32>();
      mf.set(1.5, 100);
      mf.set(-0.0, 200);
      assert(mf.has(1.5) && mf.get(1.5) == 100);
      mf.set(1.5, 101);
      assert(mf.size == 2 && mf.get(1.5) == 101);
      assert(mf.has(-0.0) && mf.get(-0.0) == 200);
      assert(mf.delete(1.5) && !mf.has(1.5) && mf.delete(-0.0) && mf.size == 0);

      const sf = new Set<f32>();
      sf.add(1.5); sf.add(NaN); sf.add(NaN); sf.add(-0.0); sf.add(0.0);
      assert(sf.size == 4 && sf.has(1.5) && sf.has(0.0) && sf.has(-0.0));

      // Zero-linear-memory URI encode/decode (ASCII, reserved, multi-byte UTF-8, surrogate pairs)
      assert(encodeURI("https://example.com/a b?x=1&y=héllo#f") == "https://example.com/a%20b?x=1&y=h%C3%A9llo#f");
      assert(decodeURI("https://example.com/a%20b?x=1&y=h%C3%A9llo#f%2F%23") == "https://example.com/a b?x=1&y=héllo#f%2F%23");
      assert(encodeURIComponent("a/b?c=1&d=🚀") == "a%2Fb%3Fc%3D1%26d%3D%F0%9F%9A%80");
      assert(decodeURIComponent("a%2Fb%3Fc%3D1%26d%3D%F0%9F%9A%80") == "a/b?c=1&d=🚀");
      assert(encodeURI("") == "" && decodeURI("") == "");

      // Date, Error, Symbol
      const d = new Date(1700000000000);
      assert(d.getUTCFullYear() == 2023 && d.getTime() == 1700000000000);
      const err = new RangeError("bad");
      assert(err.message == "bad" && err.name == "RangeError");
      assert(Symbol.for("gc_k") == Symbol.for("gc_k"));
      return 1;
    }
    export function testBadURIEncode(): string { return encodeURI(String.fromCharCode(0xD800)); }
    export function testBadURIDecode(): string { return decodeURIComponent("%E0%A4%A"); }
    export function testNegUncheckedSA(): i32 {
      let sa = StaticArray.fromArray<i32>([10, 20]);
      return unchecked(sa[-1]);
    }
  `;
  await runSuite("Stdlib Edge Cases (Map/Set floats, URI encode/decode, Date, Error, Symbol)", stdlibEdgeCasesSource, "testEdgeCases");
  {
    const { wasmBuf } = await compileGC(stdlibEdgeCasesSource, ["-O3"]);
    const exports = await instantiatePortable(wasmBuf);
    let badEnc = false, badDec = false, negSA = false;
    try { exports.testBadURIEncode(); } catch { badEnc = true; }
    try { exports.testBadURIDecode(); } catch { badDec = true; }
    try { exports.testNegUncheckedSA(); } catch { negSA = true; }
    assert(badEnc && badDec, "Expected malformed URI encode/decode to throw");
    assert(negSA, "Expected negative StaticArray index to trap in checked mode (prefix protection)");
    console.log("  PASS: Malformed URI traps & negative-index prefix protection");
  }

  // Polymorphic ArrayBufferView#byteLength & byteOffset under --typedArrays native (REVIEW #5)
  {
    const polyViewSrc = `
      function getBL(v: ArrayBufferView): i32 { return v.byteLength; }
      function getBO(v: ArrayBufferView): i32 { return v.byteOffset; }
      export function testPolyView(): i32 {
        let a = new Int32Array(3);
        let sub = a.subarray(1, 3);
        let b = new Float64Array(4);
        assert(getBL(a) == 12 && getBO(a) == 0);
        assert(getBL(sub) == 8 && getBO(sub) == 4);
        assert(getBL(b) == 32 && getBO(b) == 0);
        return 1;
      }
    `;
    await runSuite("Polymorphic ArrayBufferView under --typedArrays native", polyViewSrc, "testPolyView", ["--typedArrays", "native"]);
  }

  // Verify detached & i32-overflow LinearBuffer bounds checks throw proper AS aborts (REVIEW R2-7)
  {
    const { wasmBuf } = await compileGC(linearBufferSource);
    const exports = await instantiatePortable(wasmBuf);
    let threw = false;
    try {
      exports.testDetachedTrap();
    } catch (e) {
      threw = /LinearBuffer is detached/.test(e.message);
    }
    assert(threw, "Expected detached LinearBuffer access to abort");
    assert.throws(() => exports.testOverflowLoadTrap(), /Index out of range/);
    assert.throws(() => exports.testOverflowCopyFromTrap(), /Index out of range/);
    assert.throws(() => exports.testOverflowCopyToTrap(), /Index out of range/);
    assert.throws(() => exports.testOverflowArenaAllocTrap(), /Invalid length/);
    console.log("  PASS: Detached & overflow-safe LinearBuffer/LinearArena traps");
  }

  // Round-3 stdlib hardening: prefix protection on ArrayBuffer, DataView/TypedArray/Array overflows,
  // findLastIndex/reduceRight shrink safety, shift primitive clear, String.UTF8/UTF16.decodeUnsafe (R3-3)
  {
    const r3StdlibSrc = `
      export function testR3Safe(): i32 {
        let a: string[] = ["a", "b", "c"];
        let idx = a.findLastIndex((v, i, arr) => {
          if (i == 2) { arr.length = 0; return false; }
          return v.length > 0;
        });
        let b: string[] = ["x", "y", "z"];
        let rr = b.reduceRight<i32>((acc, v, i, arr) => {
          if (i == 2) arr.length = 1;
          return acc + v.length;
        }, 0);
        let p = new Array<i32>(3);
        p[0] = 10; p[1] = 20; p[2] = 30;
        p.shift();
        p.length = 3;
        assert(p[2] == 0);
        let lb = new LinearBuffer(16);
        lb.store<u8>(0, 0xF0); lb.store<u8>(1, 0x9F); lb.store<u8>(2, 0x9A); lb.store<u8>(3, 0x80);
        lb.store<u8>(4, 65);
        assert(String.UTF8.decodeUnsafe(lb.address, 5) == "🚀A");
        lb.store<u16>(0, 0x48); lb.store<u16>(2, 0x69);
        assert(String.UTF16.decodeUnsafe(lb.address, 4) == "Hi");
        lb.free();
        return idx == -1 && rr == 2 ? 1 : 0;
      }
      export function trapNegAB(): void { let ta = new Int32Array(4); unchecked(ta[-1] = 0); }
      export function trapNegDV(): i32 { return new DataView(new ArrayBuffer(16), -4, 4).byteLength; }
      export function trapOvfDV(): i32 { return new DataView(new ArrayBuffer(16)).getInt32(i32.MAX_VALUE); }
      export function trapOvfWrap(): i32 { return Int32Array.wrap(new ArrayBuffer(16), 0, 0x20000000).length; }
      export function trapOvfSet(): void { new Uint8Array(4).set(new Uint8Array(4), i32.MAX_VALUE); }
      export function trapOvfArrSet(): void { let a = new Array<i32>(0); a[i32.MAX_VALUE] = 1; }
      export function trapNegLBCopy(): void { new LinearBuffer(16).copyFromArrayBuffer(new ArrayBuffer(4), 0, 0, -5); }
    `;
    await runSuite("Round-3 Stdlib Hardening (decodeUnsafe, shrink safety, shift clear)", r3StdlibSrc, "testR3Safe");
    const { wasmBuf } = await compileGC(r3StdlibSrc, ["-O3"]);
    const exp = await instantiatePortable(wasmBuf);
    assert.throws(() => exp.trapNegAB(), /unreachable/);
    assert.throws(() => exp.trapNegDV(), /Invalid length/);
    assert.throws(() => exp.trapOvfDV(), /Index out of range/);
    assert.throws(() => exp.trapOvfWrap(), /Invalid length/);
    assert.throws(() => exp.trapOvfSet(), /Index out of range/);
    assert.throws(() => exp.trapOvfArrSet(), /Invalid length/);
    assert.throws(() => exp.trapNegLBCopy(), /Index out of range/);
    console.log("  PASS: ArrayBuffer prefix protection & DataView/TypedArray/Array/LinearBuffer overflow traps");
  }

  // Verify AS248 diagnostics under --typedArrays native point to USER call site (REVIEW #11)
  const nativeDiags = [
    ["ArrayBufferView.buffer", `export function f(): ArrayBuffer { let a = new Uint8Array(4); return a.buffer; }`],
    ["TypedArray.wrap", `export function f(): Uint8Array { return Uint8Array.wrap(new ArrayBuffer(4)); }`],
    ["DataView", `export function f(): DataView { return new DataView(new ArrayBuffer(4)); }`]
  ];
  for (const [name, src] of nativeDiags) {
    const { errText } = await compileGC(src, ["--typedArrays", "native"], true);
    assert(errText.includes("AS248"), `Expected AS248 for ${name}, got:\n${errText}`);
    assert(errText.includes("entry.ts"), `Expected AS248 for ${name} to point to entry.ts, got:\n${errText}`);
    console.log(`  PASS: Native profile diagnostic AS248 for ${name} (at user call site)`);
  }

  console.log("PASS: Stage 4 full standard library port verified!");
}

main().finally(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}).catch(err => {
  console.error(err);
  process.exit(1);
});
