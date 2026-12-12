/**
 * @fileoverview WasmGC runtime support emission:
 * - Static string and `$Fn` object pre-initialization (`~gc_init` + passive data + `data.drop`)
 * - Mixed-counter identity hashing (`~gc_next_hash`, `~gc_identity_hash`) and all numeric-prefix codecs
 * - First-slice `abort` / `trace` reporting ABI (portable UTF-16LE scratch frames + `wasm:js-string`)
 * - JS string builtin imports (`wasm:js-string`)
 * @license Apache-2.0
 */

import {
  BindingProfile
} from "../common";
import {
  Program,
  Function
} from "../program";
import {
  Module,
  ExpressionRef,
  TypeRef,
  HeapTypeRef,
  UnaryOp,
  BinaryOp,
  SIMDExtractOp,
  SIMDReplaceOp,
  createType,
  typeFromHeapType
} from "../module";
import {
  v128_zero
} from "../util";
import {
  GCTypeSystem,
  GCObjFields,
  GC_STRING_ORIGIN,
  NumericPrefixCodec
} from "./types";

/** Internal Wasm function and global names emitted by the GC runtime. */
export namespace GCRuntimeNames {
  export const init = "~gc_init";
  export const stringsSegment = "~gc_strings";
  export const hashCounter = "~gc_hash_counter";
  export const nextHash = "~gc_next_hash";
  export const identityHash = "~gc_identity_hash";
  export const scratchSp = "~gc_scratch_sp";
  export const scratchBase = "~gc_scratch_base";
  export const scratchEnd = "~gc_scratch_end";
  export const scratchEncodeString = "~gc_scratch_encode_string";
  export const scratchEncodeStringN = "~gc_scratch_encode_string_n";
  export const scratchGetSp = "__gc_scratch_get_sp";
  export const scratchSetSp = "__gc_scratch_set_sp";
  export const scratchAlloc = "__gc_scratch_alloc";
  export const strToScratch = "__gc_str_to_scratch";
  export const strSliceToScratch = "__gc_str_slice_to_scratch";
  export const strLenExt = "__gc_str_len_ext";
  export const strFromScratch = "__gc_str_from_scratch";
  export const strNewExt = "__gc_str_new_ext";
  export const strCopyFromScratch = "__gc_str_copy_from_scratch";
  export const jsToStr = "~gc_js_to_str";
  export const strToJs = "~gc_str_to_js";
  export const strToJsExt = "__gc_str_to_js_ext";
  export const strFromJsExt = "__gc_str_from_js_ext";
  export const abortPortable = "~gc_abort_v1";
  export const tracePortable = "~gc_trace_v1";
  export const abortJs = "~gc_abort_js_v1";
  export const traceJs = "~gc_trace_js_v1";
  export const jsStringFromCharCodeArray = "~wasm_js_string_fromCharCodeArray";
  export const jsStringIntoCharCodeArray = "~wasm_js_string_intoCharCodeArray";
  export const jsStringLength = "~wasm_js_string_length";
  export const jsStringEquals = "~wasm_js_string_equals";
}

/** Fixed identity hash returned for `null` references. */
const NULL_IDENTITY_HASH: i32 = 0x2c6b9b49;

/** Size in bytes of the bounded portable linear scratch stack (64 KiB). */
const GC_SCRATCH_SIZE: i32 = 65536;

/** Pending static string entry initialized in `~gc_init`. */
class StaticStringEntry {
  constructor(
    public readonly globalName: string,
    public readonly byteOffset: i32,
    public readonly totalElements: i32,
    public readonly isEmpty: bool
  ) {}
}

/** Pending static `$Fn` entry initialized in `~gc_init`. */
class StaticFunctionEntry {
  constructor(
    public readonly globalName: string,
    public readonly classId: u32,
    public readonly tableIndex: u32
  ) {}
}

/**
 * Generates WasmGC runtime globals, pre-init, identity hashing, and reporting adapters.
 */
export class GCRuntime {
  program: Program;
  module: Module;
  types: GCTypeSystem;

  // Static string deduplication & passive data buffer
  private staticStringsByValue: Map<string, string> = new Map();
  private staticStringEntries: StaticStringEntry[] = [];
  private stringDataBytes: u8[] = [];
  private nextStaticStringId: i32 = 0;

  // Static $Fn object deduplication (keyed by Function internalName)
  private staticFunctionsByName: Map<string, string> = new Map();
  private staticFunctionEntries: StaticFunctionEntry[] = [];
  private nextStaticFunctionId: i32 = 0;

  // Lazy emission flags
  private emittedNextHash: bool = false;
  needsIdentityHash: bool = false;
  needsLinearMemoryForScratch: bool = false;
  private emittedScratchHelpers: bool = false;
  private emittedJsStringImports: bool = false;
  private emittedJsStringAdapters: bool = false;
  private emittedJsStringBoundary: bool = false;
  private emittedPortableStringBoundary: bool = false;
  private emittedAbortPortableImport: bool = false;
  private emittedTracePortableImport: bool = false;
  private emittedAbortJsImport: bool = false;
  private emittedTraceJsImport: bool = false;
  private finalizedInit: bool = false;
  extraInitStmts: ExpressionRef[] = new Array();
  /** Globals initialized inside `~gc_init` (static strings, static functions, and pre-init const aliases). */
  preInitGlobals: Set<string> = new Set();

  /** Tests whether `globalName` is initialized during `~gc_init`. */
  isPreInitGlobal(globalName: string): bool {
    return this.preInitGlobals.has(globalName);
  }

  constructor(program: Program, types: GCTypeSystem) {
    this.program = program;
    this.module = program.module;
    this.types = types;
  }

  /** Whether any static GC object requires `~gc_init` pre-initialization. */
  get hasStaticPreInit(): bool {
    return (
      this.staticStringEntries.length > 0 ||
      this.staticFunctionEntries.length > 0 ||
      this.extraInitStmts.length > 0
    );
  }

  // === Static Strings & Function Objects ========================================================

  /**
   * Ensures a static String literal exists as a deduplicated GC global and returns
   * a `global.get` expression of type `(ref null $String)`.
   */
  ensureStaticString(value: string): ExpressionRef {
    this.types.ensureInitialized();
    let existing = this.staticStringsByValue.get(value);
    if (existing) {
      return this.module.global_get(existing, this.types.stringTypeRef);
    }

    let id = this.nextStaticStringId++;
    let globalName = value.length == 0 ? "~gc_str_empty" : `~gc_str|${id}`;
    this.staticStringsByValue.set(value, globalName);
    this.preInitGlobals.add(globalName);

    let stringTypeRef = this.types.stringTypeRef;
    this.module.addGlobal(globalName, stringTypeRef, true, this.module.ref_null(stringTypeRef));

    if (value.length == 0) {
      this.staticStringEntries.push(new StaticStringEntry(globalName, 0, GC_STRING_ORIGIN, true));
    } else {
      let byteOffset = this.stringDataBytes.length;
      // 2 zero i16 prefix elements (4 zero bytes) for lazy identity hash
      this.stringDataBytes.push(0);
      this.stringDataBytes.push(0);
      this.stringDataBytes.push(0);
      this.stringDataBytes.push(0);
      // UTF-16LE code units
      for (let i = 0, k = value.length; i < k; ++i) {
        let ch = value.charCodeAt(i);
        this.stringDataBytes.push(<u8>(ch & 0xff));
        this.stringDataBytes.push(<u8>((ch >>> 8) & 0xff));
      }
      this.staticStringEntries.push(
        new StaticStringEntry(globalName, byteOffset, value.length + GC_STRING_ORIGIN, false)
      );
    }

    return this.module.global_get(globalName, stringTypeRef);
  }

  /**
   * Ensures a canonical `$Fn` global exists for a function at `tableIndex`
   * and returns a `global.get` expression of type `(ref null $Fn)`.
   */
  ensureStaticFunction(funcInstance: Function, tableIndex: u32, fnClassId: u32): ExpressionRef {
    this.types.ensureInitialized();
    let key = funcInstance.internalName;
    let existing = this.staticFunctionsByName.get(key);
    if (existing) {
      return this.module.global_get(existing, this.types.fnTypeRef);
    }

    let id = this.nextStaticFunctionId++;
    let globalName = `~gc_fn|${id}`;
    this.staticFunctionsByName.set(key, globalName);
    this.preInitGlobals.add(globalName);

    let fnTypeRef = this.types.fnTypeRef;
    this.module.addGlobal(globalName, fnTypeRef, true, this.module.ref_null(fnTypeRef));
    this.staticFunctionEntries.push(new StaticFunctionEntry(globalName, fnClassId, tableIndex));
    return this.module.global_get(globalName, fnTypeRef);
  }

  /**
   * Finalizes static object pre-initialization (`~gc_init`), emitting the passive
   * string data segment and `data.drop` after initializing all literals.
   * Returns true if `~gc_init` was emitted.
   */
  finalizeGCInit(): bool {
    if (this.finalizedInit) return this.hasStaticPreInit;
    this.finalizedInit = true;
    if (!this.hasStaticPreInit) return false;

    let module = this.module;
    let types = this.types;
    let body = new Array<ExpressionRef>();

    let hasPassiveData = this.stringDataBytes.length > 0;
    if (hasPassiveData) {
      let len = this.stringDataBytes.length;
      let bytes = new Uint8Array(len);
      for (let i = 0; i < len; ++i) {
        unchecked(bytes[i] = this.stringDataBytes[i]);
      }
      module.addDataSegment(GCRuntimeNames.stringsSegment, null, true, 0, bytes);
    }

    let strEntries = this.staticStringEntries;
    for (let i = 0, k = strEntries.length; i < k; ++i) {
      let entry = unchecked(strEntries[i]);
      let initExpr: ExpressionRef;
      if (entry.isEmpty) {
        initExpr = module.array_new_fixed(types.stringHeapType, [
          module.i32(0),
          module.i32(0)
        ]);
      } else {
        initExpr = module.array_new_data(
          types.stringHeapType,
          GCRuntimeNames.stringsSegment,
          module.i32(entry.byteOffset),
          module.i32(entry.totalElements)
        );
      }
      body.push(module.global_set(entry.globalName, initExpr));
    }

    if (hasPassiveData) {
      body.push(module.data_drop(GCRuntimeNames.stringsSegment));
    }

    let fnEntries = this.staticFunctionEntries;
    for (let i = 0, k = fnEntries.length; i < k; ++i) {
      let entry = unchecked(fnEntries[i]);
      body.push(
        module.global_set(
          entry.globalName,
          module.struct_new(types.fnHeapType, [
            module.i32(<i32>entry.classId),
            module.i32(0),
            module.i32(<i32>entry.tableIndex),
            module.ref_null(TypeRef.Eqref)
          ])
        )
      );
    }

    let extra = this.extraInitStmts;
    for (let i = 0, k = extra.length; i < k; ++i) {
      body.push(unchecked(extra[i]));
    }

    module.addFunction(
      GCRuntimeNames.init,
      TypeRef.None,
      TypeRef.None,
      null,
      module.block(null, body, TypeRef.None)
    );
    return true;
  }

  // === Identity Hashing =========================================================================

  /** Ensures `~gc_next_hash(): i32` is emitted (guaranteed nonzero mixed counter). */
  ensureNextHash(): void {
    if (this.emittedNextHash) return;
    this.emittedNextHash = true;

    let module = this.module;
    module.addGlobal(GCRuntimeNames.hashCounter, TypeRef.I32, true, module.i32(0));

    // local 0: h (i32)
    // h = ++counter
    // h ^= h >>> 16; h *= 0x85ebca6b; h ^= h >>> 13; h *= 0xc2b2ae35; h ^= h >>> 16
    // return h ? h : 1
    let stmts: ExpressionRef[] = [
      module.global_set(
        GCRuntimeNames.hashCounter,
        module.local_tee(
          0,
          module.binary(
            BinaryOp.AddI32,
            module.global_get(GCRuntimeNames.hashCounter, TypeRef.I32),
            module.i32(1)
          ),
          false,
          TypeRef.I32
        )
      ),
      module.local_set(
        0,
        module.binary(
          BinaryOp.XorI32,
          module.local_get(0, TypeRef.I32),
          module.binary(BinaryOp.ShrU32, module.local_get(0, TypeRef.I32), module.i32(16))
        ),
        false
      ),
      module.local_set(
        0,
        module.binary(BinaryOp.MulI32, module.local_get(0, TypeRef.I32), module.i32(<i32>0x85ebca6b)),
        false
      ),
      module.local_set(
        0,
        module.binary(
          BinaryOp.XorI32,
          module.local_get(0, TypeRef.I32),
          module.binary(BinaryOp.ShrU32, module.local_get(0, TypeRef.I32), module.i32(13))
        ),
        false
      ),
      module.local_set(
        0,
        module.binary(BinaryOp.MulI32, module.local_get(0, TypeRef.I32), module.i32(<i32>0xc2b2ae35)),
        false
      ),
      module.local_set(
        0,
        module.binary(
          BinaryOp.XorI32,
          module.local_get(0, TypeRef.I32),
          module.binary(BinaryOp.ShrU32, module.local_get(0, TypeRef.I32), module.i32(16))
        ),
        false
      ),
      module.select(
        module.local_get(0, TypeRef.I32),
        module.i32(1),
        module.local_get(0, TypeRef.I32)
      )
    ];

    module.addFunction(
      GCRuntimeNames.nextHash,
      TypeRef.None,
      TypeRef.I32,
      [TypeRef.I32],
      module.block(null, stmts, TypeRef.I32)
    );
  }

  /**
   * Emits a call to `~gc_identity_hash(obj)` (marks the helper for finalization
   * after all demanded numeric StaticArray brands are discovered).
   */
  makeIdentityHashCall(objExpr: ExpressionRef): ExpressionRef {
    this.types.ensureInitialized();
    this.ensureNextHash();
    this.needsIdentityHash = true;
    return this.module.call(GCRuntimeNames.identityHash, [objExpr], TypeRef.I32);
  }

  /** Emits code to read the 32-bit hash prefix from an array local using `codec`. */
  emitReadPrefixHash(arrGet: ExpressionRef, arrLocalIdx: i32, arrTypeRef: TypeRef, codec: NumericPrefixCodec): ExpressionRef {
    let module = this.module;
    switch (codec) {
      case NumericPrefixCodec.I8x4: {
        // Unsigned byte reconstruction: b0 | (b1 << 8) | (b2 << 16) | (b3 << 24)
        let b0 = module.array_get(arrGet, module.i32(0), TypeRef.I32, false);
        let b1 = module.binary(BinaryOp.ShlI32, module.array_get(module.local_get(arrLocalIdx, arrTypeRef), module.i32(1), TypeRef.I32, false), module.i32(8));
        let b2 = module.binary(BinaryOp.ShlI32, module.array_get(module.local_get(arrLocalIdx, arrTypeRef), module.i32(2), TypeRef.I32, false), module.i32(16));
        let b3 = module.binary(BinaryOp.ShlI32, module.array_get(module.local_get(arrLocalIdx, arrTypeRef), module.i32(3), TypeRef.I32, false), module.i32(24));
        return module.binary(BinaryOp.OrI32, module.binary(BinaryOp.OrI32, b0, b1), module.binary(BinaryOp.OrI32, b2, b3));
      }
      case NumericPrefixCodec.I16x2: {
        // Unsigned halfword reconstruction: h0 | (h1 << 16)
        let h0 = module.array_get(arrGet, module.i32(0), TypeRef.I32, false);
        let h1 = module.binary(BinaryOp.ShlI32, module.array_get(module.local_get(arrLocalIdx, arrTypeRef), module.i32(1), TypeRef.I32, false), module.i32(16));
        return module.binary(BinaryOp.OrI32, h0, h1);
      }
      case NumericPrefixCodec.I32: {
        return module.array_get(arrGet, module.i32(0), TypeRef.I32, false);
      }
      case NumericPrefixCodec.I64: {
        return module.unary(UnaryOp.WrapI64ToI32, module.array_get(arrGet, module.i32(0), TypeRef.I64, false));
      }
      case NumericPrefixCodec.F32: {
        return module.unary(UnaryOp.ReinterpretF32ToI32, module.array_get(arrGet, module.i32(0), TypeRef.F32, false));
      }
      case NumericPrefixCodec.F64: {
        return module.unary(
          UnaryOp.WrapI64ToI32,
          module.unary(UnaryOp.ReinterpretF64ToI64, module.array_get(arrGet, module.i32(0), TypeRef.F64, false))
        );
      }
      case NumericPrefixCodec.V128: {
        return module.simd_extract(SIMDExtractOp.ExtractLaneI32x4, module.array_get(arrGet, module.i32(0), TypeRef.V128, false), 0);
      }
      default:
        assert(false);
        return module.i32(0);
    }
  }

  /** Emits code to write a 32-bit hash `hashLocalIdx` into an array's prefix using `codec`. */
  emitWritePrefixHash(arrLocalIdx: i32, arrTypeRef: TypeRef, hashLocalIdx: i32, codec: NumericPrefixCodec): ExpressionRef {
    let module = this.module;
    switch (codec) {
      case NumericPrefixCodec.I8x4: {
        return module.block(null, [
          module.array_set(module.local_get(arrLocalIdx, arrTypeRef), module.i32(0), module.binary(BinaryOp.AndI32, module.local_get(hashLocalIdx, TypeRef.I32), module.i32(0xff))),
          module.array_set(module.local_get(arrLocalIdx, arrTypeRef), module.i32(1), module.binary(BinaryOp.AndI32, module.binary(BinaryOp.ShrU32, module.local_get(hashLocalIdx, TypeRef.I32), module.i32(8)), module.i32(0xff))),
          module.array_set(module.local_get(arrLocalIdx, arrTypeRef), module.i32(2), module.binary(BinaryOp.AndI32, module.binary(BinaryOp.ShrU32, module.local_get(hashLocalIdx, TypeRef.I32), module.i32(16)), module.i32(0xff))),
          module.array_set(module.local_get(arrLocalIdx, arrTypeRef), module.i32(3), module.binary(BinaryOp.ShrU32, module.local_get(hashLocalIdx, TypeRef.I32), module.i32(24)))
        ], TypeRef.None);
      }
      case NumericPrefixCodec.I16x2: {
        return module.block(null, [
          module.array_set(module.local_get(arrLocalIdx, arrTypeRef), module.i32(0), module.binary(BinaryOp.AndI32, module.local_get(hashLocalIdx, TypeRef.I32), module.i32(0xffff))),
          module.array_set(module.local_get(arrLocalIdx, arrTypeRef), module.i32(1), module.binary(BinaryOp.ShrU32, module.local_get(hashLocalIdx, TypeRef.I32), module.i32(16)))
        ], TypeRef.None);
      }
      case NumericPrefixCodec.I32: {
        return module.array_set(module.local_get(arrLocalIdx, arrTypeRef), module.i32(0), module.local_get(hashLocalIdx, TypeRef.I32));
      }
      case NumericPrefixCodec.I64: {
        return module.array_set(module.local_get(arrLocalIdx, arrTypeRef), module.i32(0), module.unary(UnaryOp.ExtendU32ToU64, module.local_get(hashLocalIdx, TypeRef.I32)));
      }
      case NumericPrefixCodec.F32: {
        return module.array_set(module.local_get(arrLocalIdx, arrTypeRef), module.i32(0), module.unary(UnaryOp.ReinterpretI32ToF32, module.local_get(hashLocalIdx, TypeRef.I32)));
      }
      case NumericPrefixCodec.F64: {
        return module.array_set(
          module.local_get(arrLocalIdx, arrTypeRef),
          module.i32(0),
          module.unary(UnaryOp.ReinterpretI64ToF64, module.unary(UnaryOp.ExtendU32ToU64, module.local_get(hashLocalIdx, TypeRef.I32)))
        );
      }
      case NumericPrefixCodec.V128: {
        return module.array_set(
          module.local_get(arrLocalIdx, arrTypeRef),
          module.i32(0),
          module.simd_replace(SIMDReplaceOp.ReplaceLaneI32x4, module.v128(v128_zero), 0, module.local_get(hashLocalIdx, TypeRef.I32))
        );
      }
      default:
        assert(false);
        return module.nop();
    }
  }

  /** Emits one array-branch check for `finalizeIdentityHash`. */
  private makeIdentityHashArrayBranch(
    ht: HeapTypeRef,
    localIdx: i32,
    codec: NumericPrefixCodec
  ): ExpressionRef {
    let module = this.module;
    let arrNonNull = typeFromHeapType(ht, false);
    let arrNull = typeFromHeapType(ht, true);
    return module.if(
      module.ref_test(module.local_get(0, TypeRef.Eqref), arrNonNull),
      module.block(null, [
        module.local_set(localIdx, module.ref_cast(module.local_get(0, TypeRef.Eqref), arrNull), false),
        module.local_set(
          1,
          this.emitReadPrefixHash(module.local_get(localIdx, arrNull), localIdx, arrNull, codec),
          false
        ),
        module.if(
          module.unary(UnaryOp.EqzI32, module.local_get(1, TypeRef.I32)),
          module.block(null, [
            module.local_set(1, module.call(GCRuntimeNames.nextHash, null, TypeRef.I32), false),
            this.emitWritePrefixHash(localIdx, arrNull, 1, codec)
          ], TypeRef.None)
        ),
        module.return(module.local_get(1, TypeRef.I32))
      ], TypeRef.None)
    );
  }

  /**
   * Finalizes `~gc_identity_hash(obj: eqref): i32` once all demanded numeric
   * StaticArray brands are known.
   */
  finalizeIdentityHash(): void {
    if (!this.needsIdentityHash) return;
    this.ensureNextHash();

    let module = this.module;
    let types = this.types;

    // Locals:
    // 0: param obj: eqref
    // 1: h: i32
    // 2: objRef: (ref null $Obj)
    // 3: strRef: (ref null $String)
    // 4: abRef: (ref null $ArrayBuffer)
    // 5..: one local per demanded numeric StaticArray brand
    let brands = types.demandedNumericStaticArrayBrands;
    let varTypes: TypeRef[] = [
      TypeRef.I32,
      types.objTypeRef,
      types.stringTypeRef,
      types.arrayBufferTypeRef
    ];
    for (let i = 0, k = brands.length; i < k; ++i) {
      let ht = types.getNumericStaticArrayHeapTypeByBrand(unchecked(brands[i]));
      varTypes.push(typeFromHeapType(ht, true));
    }

    let stmts = new Array<ExpressionRef>();

    // Null check first (never access header of null)
    stmts.push(
      module.if(
        module.ref_is_null(module.local_get(0, TypeRef.Eqref)),
        module.return(module.i32(NULL_IDENTITY_HASH))
      )
    );

    // 1. $Obj structs (ordinary classes, Array, Map, Set, ref StaticArray, views, $Fn)
    {
      let objNonNull = typeFromHeapType(types.objHeapType, false);
      let castObj = module.ref_cast(module.local_get(0, TypeRef.Eqref), types.objTypeRef);
      stmts.push(
        module.if(
          module.ref_test(module.local_get(0, TypeRef.Eqref), objNonNull),
          module.block(null, [
            module.local_set(2, castObj, false),
            module.local_set(1, module.struct_get(GCObjFields.Hash, module.local_get(2, types.objTypeRef), TypeRef.I32, false), false),
            module.if(
              module.unary(UnaryOp.EqzI32, module.local_get(1, TypeRef.I32)),
              module.block(null, [
                module.local_set(1, module.call(GCRuntimeNames.nextHash, null, TypeRef.I32), false),
                module.struct_set(GCObjFields.Hash, module.local_get(2, types.objTypeRef), module.local_get(1, TypeRef.I32))
              ], TypeRef.None)
            ),
            module.return(module.local_get(1, TypeRef.I32))
          ], TypeRef.None)
        )
      );
    }

    // 2. $String (i16 x 2 prefix)
    stmts.push(this.makeIdentityHashArrayBranch(types.stringHeapType, 3, NumericPrefixCodec.I16x2));

    // 3. $ArrayBuffer (i8 x 4 prefix)
    stmts.push(this.makeIdentityHashArrayBranch(types.arrayBufferHeapType, 4, NumericPrefixCodec.I8x4));

    // 4. All demanded branded numeric StaticArrays
    for (let i = 0, k = brands.length; i < k; ++i) {
      let brandId = unchecked(brands[i]);
      let ht = types.getNumericStaticArrayHeapTypeByBrand(brandId);
      let info = types.getNumericStaticArrayInfoByBrand(brandId);
      stmts.push(this.makeIdentityHashArrayBranch(ht, 5 + i, info.codec));
    }

    // Fallback (e.g. non-AS eqref such as i31ref)
    stmts.push(module.i32(NULL_IDENTITY_HASH));

    module.addFunction(
      GCRuntimeNames.identityHash,
      TypeRef.Eqref,
      TypeRef.I32,
      varTypes,
      module.block(null, stmts, TypeRef.I32)
    );
  }

  // === JS String Builtins Imports ===============================================================

  /** Ensures `wasm:js-string` imports (`fromCharCodeArray`, `intoCharCodeArray`, `length`) exist. */
  ensureJsStringBuiltins(): void {
    if (this.emittedJsStringImports) return;
    this.emittedJsStringImports = true;
    this.types.ensureInitialized();

    let module = this.module;
    let strRef = this.types.stringTypeRef;
    let nonNullExtern = typeFromHeapType(HeapTypeRef.Extern, false);

    module.addFunctionImport(
      GCRuntimeNames.jsStringFromCharCodeArray,
      "wasm:js-string",
      "fromCharCodeArray",
      createType([strRef, TypeRef.I32, TypeRef.I32]),
      nonNullExtern
    );
    module.addFunctionImport(
      GCRuntimeNames.jsStringIntoCharCodeArray,
      "wasm:js-string",
      "intoCharCodeArray",
      createType([TypeRef.Externref, strRef, TypeRef.I32]),
      TypeRef.I32
    );
    module.addFunctionImport(
      GCRuntimeNames.jsStringLength,
      "wasm:js-string",
      "length",
      TypeRef.Externref,
      TypeRef.I32
    );
  }

  // === Portable Scratch Memory Helpers ==========================================================

  /**
   * Ensures linear scratch frame globals and `~gc_scratch_encode_string` exist
   * for the portable reporting/string ABI.
   */
  ensurePortableScratchHelpers(): void {
    if (this.emittedScratchHelpers) return;
    this.emittedScratchHelpers = true;
    this.needsLinearMemoryForScratch = true;
    this.types.ensureInitialized();

    let module = this.module;
    let strRef = this.types.stringTypeRef;

    // Initial scratch base/end/sp are patched after static linear data layout (default 1024..66560)
    module.addGlobal(GCRuntimeNames.scratchBase, TypeRef.I32, false, module.i32(1024));
    module.addGlobal(GCRuntimeNames.scratchEnd, TypeRef.I32, false, module.i32(1024 + GC_SCRATCH_SIZE));
    module.addGlobal(GCRuntimeNames.scratchSp, TypeRef.I32, true, module.i32(1024));

    // Exported frame save/restore helpers so JS entry adapters restore frames on exceptional exit
    module.addFunction(
      GCRuntimeNames.scratchGetSp,
      TypeRef.None,
      TypeRef.I32,
      null,
      module.global_get(GCRuntimeNames.scratchSp, TypeRef.I32)
    );
    module.addFunctionExport(GCRuntimeNames.scratchGetSp, GCRuntimeNames.scratchGetSp);

    // Bounds-checked restore: traps if sp is outside [scratchBase, scratchEnd]
    module.addFunction(
      GCRuntimeNames.scratchSetSp,
      TypeRef.I32,
      TypeRef.None,
      null,
      module.block(null, [
        module.if(
          module.binary(
            BinaryOp.OrI32,
            module.binary(BinaryOp.LtU32, module.local_get(0, TypeRef.I32), module.global_get(GCRuntimeNames.scratchBase, TypeRef.I32)),
            module.binary(BinaryOp.GtU32, module.local_get(0, TypeRef.I32), module.global_get(GCRuntimeNames.scratchEnd, TypeRef.I32))
          ),
          module.unreachable()
        ),
        module.global_set(GCRuntimeNames.scratchSp, module.local_get(0, TypeRef.I32))
      ], TypeRef.None)
    );
    module.addFunctionExport(GCRuntimeNames.scratchSetSp, GCRuntimeNames.scratchSetSp);

    // ~gc_scratch_encode_string(s: (ref null $String)) -> i32 (start byte pointer in linear memory)
    // Writes UTF-16LE code units [2 .. array.len(s)) into the bounded scratch region starting at
    // scratchSp, trapping if the region would overflow (never grows memory or overlaps LinearBuffer).
    // Locals:
    // 0: s: (ref null $String)
    // 1: physLen: i32
    // 2: byteLen: i32
    // 3: ptr: i32
    // 4: endPtr: i32
    // 5: i: i32
    let body = module.block(null, [
      module.if(
        module.ref_is_null(module.local_get(0, strRef)),
        module.return(module.i32(0))
      ),
      module.local_set(1, module.array_len(module.local_get(0, strRef)), false),
      module.local_set(
        2,
        module.binary(
          BinaryOp.ShlI32,
          module.binary(BinaryOp.SubI32, module.local_get(1, TypeRef.I32), module.i32(GC_STRING_ORIGIN)),
          module.i32(1)
        ),
        false
      ),
      // Reject oversize strings before pointer arithmetic to prevent u32 wrap-around
      module.if(
        module.binary(BinaryOp.GtU32, module.local_get(2, TypeRef.I32), module.i32(GC_SCRATCH_SIZE)),
        module.unreachable()
      ),
      module.local_set(3, module.global_get(GCRuntimeNames.scratchSp, TypeRef.I32), false),
      // endPtr = (ptr + byteLen + 3) & ~3
      module.local_set(
        4,
        module.binary(
          BinaryOp.AndI32,
          module.binary(
            BinaryOp.AddI32,
            module.binary(BinaryOp.AddI32, module.local_get(3, TypeRef.I32), module.local_get(2, TypeRef.I32)),
            module.i32(3)
          ),
          module.i32(-4)
        ),
        false
      ),
      // Strictly bound within [scratchBase, scratchEnd] so scratch can never overwrite LinearBuffer
      module.if(
        module.binary(
          BinaryOp.OrI32,
          module.binary(BinaryOp.LtU32, module.local_get(4, TypeRef.I32), module.local_get(3, TypeRef.I32)),
          module.binary(BinaryOp.GtU32, module.local_get(4, TypeRef.I32), module.global_get(GCRuntimeNames.scratchEnd, TypeRef.I32))
        ),
        module.unreachable()
      ),
      // Advance scratchSp before copying
      module.global_set(GCRuntimeNames.scratchSp, module.local_get(4, TypeRef.I32)),
      // Physical-index copy loop: for (i = 2; i < physLen; ++i) store16(ptr + ((i - 2) << 1), array.get_u(s, i))
      module.local_set(5, module.i32(GC_STRING_ORIGIN), false),
      module.loop(
        "copy_str",
        module.if(
          module.binary(BinaryOp.LtU32, module.local_get(5, TypeRef.I32), module.local_get(1, TypeRef.I32)),
          module.block(null, [
            module.store(
              2,
              module.binary(
                BinaryOp.AddI32,
                module.local_get(3, TypeRef.I32),
                module.binary(
                  BinaryOp.ShlI32,
                  module.binary(BinaryOp.SubI32, module.local_get(5, TypeRef.I32), module.i32(GC_STRING_ORIGIN)),
                  module.i32(1)
                )
              ),
              module.array_get(module.local_get(0, strRef), module.local_get(5, TypeRef.I32), TypeRef.I32, false),
              TypeRef.I32,
              0,
              2
            ),
            module.local_set(
              5,
              module.binary(BinaryOp.AddI32, module.local_get(5, TypeRef.I32), module.i32(1)),
              false
            ),
            module.br("copy_str")
          ], TypeRef.None)
        )
      ),
      module.local_get(3, TypeRef.I32)
    ], TypeRef.I32);

    module.addFunction(
      GCRuntimeNames.scratchEncodeString,
      strRef,
      TypeRef.I32,
      [TypeRef.I32, TypeRef.I32, TypeRef.I32, TypeRef.I32, TypeRef.I32],
      body
    );

    // ~gc_scratch_encode_string_n(0: s (ref null $String), 1: count i32) -> i32 (ptr)
    // Writes `count` UTF-16LE code units [0..count) into bounded scratch for truncating abort/trace.
    // Locals: 2: byteLen, 3: ptr, 4: endPtr, 5: i
    let bodyN = module.block(null, [
      module.if(
        module.binary(
          BinaryOp.OrI32,
          module.ref_is_null(module.local_get(0, strRef)),
          module.binary(BinaryOp.LeI32, module.local_get(1, TypeRef.I32), module.i32(0))
        ),
        module.return(module.global_get(GCRuntimeNames.scratchSp, TypeRef.I32))
      ),
      module.local_set(2, module.binary(BinaryOp.ShlI32, module.local_get(1, TypeRef.I32), module.i32(1)), false),
      module.if(
        module.binary(BinaryOp.GtU32, module.local_get(2, TypeRef.I32), module.i32(GC_SCRATCH_SIZE)),
        module.unreachable()
      ),
      module.local_set(3, module.global_get(GCRuntimeNames.scratchSp, TypeRef.I32), false),
      module.local_set(
        4,
        module.binary(
          BinaryOp.AndI32,
          module.binary(
            BinaryOp.AddI32,
            module.binary(BinaryOp.AddI32, module.local_get(3, TypeRef.I32), module.local_get(2, TypeRef.I32)),
            module.i32(3)
          ),
          module.i32(-4)
        ),
        false
      ),
      module.if(
        module.binary(
          BinaryOp.OrI32,
          module.binary(BinaryOp.LtU32, module.local_get(4, TypeRef.I32), module.local_get(3, TypeRef.I32)),
          module.binary(BinaryOp.GtU32, module.local_get(4, TypeRef.I32), module.global_get(GCRuntimeNames.scratchEnd, TypeRef.I32))
        ),
        module.unreachable()
      ),
      module.global_set(GCRuntimeNames.scratchSp, module.local_get(4, TypeRef.I32)),
      module.local_set(5, module.i32(0), false),
      module.loop(
        "copy_str_n",
        module.if(
          module.binary(BinaryOp.LtU32, module.local_get(5, TypeRef.I32), module.local_get(1, TypeRef.I32)),
          module.block(null, [
            module.store(
              2,
              module.binary(
                BinaryOp.AddI32,
                module.local_get(3, TypeRef.I32),
                module.binary(BinaryOp.ShlI32, module.local_get(5, TypeRef.I32), module.i32(1))
              ),
              module.array_get(
                module.local_get(0, strRef),
                module.binary(BinaryOp.AddI32, module.local_get(5, TypeRef.I32), module.i32(GC_STRING_ORIGIN)),
                TypeRef.I32,
                false
              ),
              TypeRef.I32,
              0,
              2
            ),
            module.local_set(5, module.binary(BinaryOp.AddI32, module.local_get(5, TypeRef.I32), module.i32(1)), false),
            module.br("copy_str_n")
          ], TypeRef.None)
        )
      ),
      module.local_get(3, TypeRef.I32)
    ], TypeRef.I32);

    module.addFunction(
      GCRuntimeNames.scratchEncodeStringN,
      createType([strRef, TypeRef.I32]),
      TypeRef.I32,
      [TypeRef.I32, TypeRef.I32, TypeRef.I32, TypeRef.I32],
      bodyN
    );
  }

  /** Patches scratch base/end/sp globals after final linear static data offset is known. Returns new linear end. */
  patchScratchBase(alignedLinearDataEnd: i64): i64 {
    if (!this.emittedScratchHelpers) return alignedLinearDataEnd;
    let minBase = i64_new(1024, 0);
    let base64 = i64_lt_u(alignedLinearDataEnd, minBase) ? minBase : alignedLinearDataEnd;
    let end64 = i64_add(base64, i64_new(GC_SCRATCH_SIZE, 0));
    let base = i64_low(base64);
    let end = i64_low(end64);
    let module = this.module;
    module.removeGlobal(GCRuntimeNames.scratchBase);
    module.removeGlobal(GCRuntimeNames.scratchEnd);
    module.removeGlobal(GCRuntimeNames.scratchSp);
    module.addGlobal(GCRuntimeNames.scratchBase, TypeRef.I32, false, module.i32(base));
    module.addGlobal(GCRuntimeNames.scratchEnd, TypeRef.I32, false, module.i32(end));
    module.addGlobal(GCRuntimeNames.scratchSp, TypeRef.I32, true, module.i32(base));
    return end64;
  }

  // === Reporting ABI Adapters (`abort` and `trace`) =============================================

  /** Converts a nullable GC string parameter local to a JS externref string. */
  private emitNullableStringParamToJsExtern(paramIdx: i32, strRef: TypeRef): ExpressionRef {
    let module = this.module;
    return module.if(
      module.ref_is_null(module.local_get(paramIdx, strRef)),
      module.ref_null(TypeRef.Externref),
      module.call(
        GCRuntimeNames.jsStringFromCharCodeArray,
        [
          module.local_get(paramIdx, strRef),
          module.i32(GC_STRING_ORIGIN),
          module.array_len(module.local_get(paramIdx, strRef))
        ],
        typeFromHeapType(HeapTypeRef.Extern, false)
      )
    );
  }

  /**
   * Compiles the default GC-aware `abort` adapter (`~lib/builtins/abort`)
   * for the active BindingProfile (Portable or JsString).
   */
  compileDefaultAbortAdapter(internalName: string): void {
    this.types.ensureInitialized();
    let module = this.module;
    let strRef = this.types.stringTypeRef;
    let profile = this.program.options.bindingProfile;

    if (profile == BindingProfile.JsString) {
      this.ensureJsStringBuiltins();
      if (!this.emittedAbortJsImport) {
        this.emittedAbortJsImport = true;
        module.addFunctionImport(
          GCRuntimeNames.abortJs,
          "env",
          "__gc_abort_js_v1",
          createType([TypeRef.Externref, TypeRef.Externref, TypeRef.I32, TypeRef.I32]),
          TypeRef.None
        );
      }

      // Params: 0 = msg, 1 = fileName, 2 = lineNumber, 3 = columnNumber
      module.addFunction(
        internalName,
        createType([strRef, strRef, TypeRef.I32, TypeRef.I32]),
        TypeRef.None,
        null,
        module.call(
          GCRuntimeNames.abortJs,
          [
            this.emitNullableStringParamToJsExtern(0, strRef),
            this.emitNullableStringParamToJsExtern(1, strRef),
            module.local_get(2, TypeRef.I32),
            module.local_get(3, TypeRef.I32)
          ],
          TypeRef.None
        )
      );
      return;
    }

    // Portable profile: borrowed UTF-16LE spans with nested-call scratch frames
    this.ensurePortableScratchHelpers();
    if (!this.emittedAbortPortableImport) {
      this.emittedAbortPortableImport = true;
      module.addFunctionImport(
        GCRuntimeNames.abortPortable,
        "env",
        "__gc_abort_v1",
        createType([
          TypeRef.I32, TypeRef.I32, TypeRef.I32, // msgPtr, msgLen, msgPresent
          TypeRef.I32, TypeRef.I32, TypeRef.I32, // filePtr, fileLen, filePresent
          TypeRef.I32, TypeRef.I32               // line, col
        ]),
        TypeRef.None
      );
    }

    // Locals:
    // 0..3: params (msg, fileName, line, col)
    // 4: prevSp, 5: msgPtr, 6: msgLen, 7: msgPresent, 8: filePtr, 9: fileLen, 10: filePresent, 11: avail
    let body = module.block(null, [
      module.local_set(4, module.global_get(GCRuntimeNames.scratchSp, TypeRef.I32), false),
      module.if(
        module.ref_is_null(module.local_get(0, strRef)),
        module.block(null, [
          module.local_set(5, module.i32(0), false),
          module.local_set(6, module.i32(0), false),
          module.local_set(7, module.i32(0), false)
        ], TypeRef.None),
        module.block(null, [
          // Cap msg to available scratch (reserving 8 KiB for fileName when fileName is present)
          module.local_set(
            11,
            module.binary(
              BinaryOp.SubI32,
              module.global_get(GCRuntimeNames.scratchEnd, TypeRef.I32),
              module.global_get(GCRuntimeNames.scratchSp, TypeRef.I32)
            ),
            false
          ),
          // Reserve up to 8 KiB (or 1/4 of remaining scratch when avail <= 8 KiB) for fileName when present
          module.if(
            module.unary(UnaryOp.EqzI32, module.ref_is_null(module.local_get(1, strRef))),
            module.if(
              module.binary(BinaryOp.GtU32, module.local_get(11, TypeRef.I32), module.i32(8192)),
              module.local_set(11, module.binary(BinaryOp.SubI32, module.local_get(11, TypeRef.I32), module.i32(8192)), false),
              module.local_set(
                11,
                module.binary(
                  BinaryOp.SubI32,
                  module.local_get(11, TypeRef.I32),
                  module.binary(BinaryOp.ShrU32, module.local_get(11, TypeRef.I32), module.i32(2))
                ),
                false
              )
            )
          ),
          // maxUnits = (avail & -4) >> 1 so 4-byte aligned endPtr never exceeds scratchEnd
          module.local_set(11, module.binary(BinaryOp.ShrU32, module.binary(BinaryOp.AndI32, module.local_get(11, TypeRef.I32), module.i32(-4)), module.i32(1)), false),
          module.local_set(6, module.binary(BinaryOp.SubI32, module.array_len(module.local_get(0, strRef)), module.i32(GC_STRING_ORIGIN)), false),
          module.if(
            module.binary(BinaryOp.GtU32, module.local_get(6, TypeRef.I32), module.local_get(11, TypeRef.I32)),
            module.local_set(6, module.local_get(11, TypeRef.I32), false)
          ),
          module.local_set(5, module.call(GCRuntimeNames.scratchEncodeStringN, [module.local_get(0, strRef), module.local_get(6, TypeRef.I32)], TypeRef.I32), false),
          module.local_set(7, module.i32(1), false)
        ], TypeRef.None)
      ),
      module.if(
        module.ref_is_null(module.local_get(1, strRef)),
        module.block(null, [
          module.local_set(8, module.i32(0), false),
          module.local_set(9, module.i32(0), false),
          module.local_set(10, module.i32(0), false)
        ], TypeRef.None),
        module.block(null, [
          module.local_set(
            11,
            module.binary(
              BinaryOp.ShrU32,
              module.binary(
                BinaryOp.AndI32,
                module.binary(
                  BinaryOp.SubI32,
                  module.global_get(GCRuntimeNames.scratchEnd, TypeRef.I32),
                  module.global_get(GCRuntimeNames.scratchSp, TypeRef.I32)
                ),
                module.i32(-4)
              ),
              module.i32(1)
            ),
            false
          ),
          module.local_set(9, module.binary(BinaryOp.SubI32, module.array_len(module.local_get(1, strRef)), module.i32(GC_STRING_ORIGIN)), false),
          module.if(
            module.binary(BinaryOp.GtU32, module.local_get(9, TypeRef.I32), module.local_get(11, TypeRef.I32)),
            module.local_set(9, module.local_get(11, TypeRef.I32), false)
          ),
          module.local_set(8, module.call(GCRuntimeNames.scratchEncodeStringN, [module.local_get(1, strRef), module.local_get(9, TypeRef.I32)], TypeRef.I32), false),
          module.local_set(10, module.i32(1), false)
        ], TypeRef.None)
      ),
      // Restore scratchSp BEFORE calling the host abort import so a throwing host never leaks scratch space.
      // Both encoded spans remain valid in linear memory for synchronous host decoding.
      module.global_set(GCRuntimeNames.scratchSp, module.local_get(4, TypeRef.I32)),
      module.call(
        GCRuntimeNames.abortPortable,
        [
          module.local_get(5, TypeRef.I32),
          module.local_get(6, TypeRef.I32),
          module.local_get(7, TypeRef.I32),
          module.local_get(8, TypeRef.I32),
          module.local_get(9, TypeRef.I32),
          module.local_get(10, TypeRef.I32),
          module.local_get(2, TypeRef.I32),
          module.local_get(3, TypeRef.I32)
        ],
        TypeRef.None
      )
    ], TypeRef.None);

    module.addFunction(
      internalName,
      createType([strRef, strRef, TypeRef.I32, TypeRef.I32]),
      TypeRef.None,
      [TypeRef.I32, TypeRef.I32, TypeRef.I32, TypeRef.I32, TypeRef.I32, TypeRef.I32, TypeRef.I32, TypeRef.I32],
      body
    );
  }

  /**
   * Compiles the default GC-aware `trace` adapter (`~lib/builtins/trace`)
   * for the active BindingProfile (Portable or JsString).
   */
  compileDefaultTraceAdapter(internalName: string): void {
    this.types.ensureInitialized();
    let module = this.module;
    let strRef = this.types.stringTypeRef;
    let profile = this.program.options.bindingProfile;
    let traceParams = createType([
      strRef, TypeRef.I32, TypeRef.F64, TypeRef.F64, TypeRef.F64, TypeRef.F64, TypeRef.F64
    ]);

    if (profile == BindingProfile.JsString) {
      this.ensureJsStringBuiltins();
      if (!this.emittedTraceJsImport) {
        this.emittedTraceJsImport = true;
        module.addFunctionImport(
          GCRuntimeNames.traceJs,
          "env",
          "__gc_trace_js_v1",
          createType([
            TypeRef.Externref, TypeRef.I32,
            TypeRef.F64, TypeRef.F64, TypeRef.F64, TypeRef.F64, TypeRef.F64
          ]),
          TypeRef.None
        );
      }

      let msgExtern = module.if(
        module.ref_is_null(module.local_get(0, strRef)),
        module.ref_null(TypeRef.Externref),
        module.call(
          GCRuntimeNames.jsStringFromCharCodeArray,
          [
            module.local_get(0, strRef),
            module.i32(GC_STRING_ORIGIN),
            module.array_len(module.local_get(0, strRef))
          ],
          typeFromHeapType(HeapTypeRef.Extern, false)
        )
      );

      module.addFunction(
        internalName,
        traceParams,
        TypeRef.None,
        null,
        module.call(
          GCRuntimeNames.traceJs,
          [
            msgExtern,
            module.local_get(1, TypeRef.I32),
            module.local_get(2, TypeRef.F64),
            module.local_get(3, TypeRef.F64),
            module.local_get(4, TypeRef.F64),
            module.local_get(5, TypeRef.F64),
            module.local_get(6, TypeRef.F64)
          ],
          TypeRef.None
        )
      );
      return;
    }

    // Portable profile
    this.ensurePortableScratchHelpers();
    if (!this.emittedTracePortableImport) {
      this.emittedTracePortableImport = true;
      module.addFunctionImport(
        GCRuntimeNames.tracePortable,
        "env",
        "__gc_trace_v1",
        createType([
          TypeRef.I32, TypeRef.I32, TypeRef.I32, // msgPtr, msgLen, msgPresent
          TypeRef.I32,                           // n
          TypeRef.F64, TypeRef.F64, TypeRef.F64, TypeRef.F64, TypeRef.F64
        ]),
        TypeRef.None
      );
    }

    // Locals:
    // 0..6: params (msg, n, a0..a4)
    // 7: prevSp, 8: msgPtr, 9: msgLen, 10: msgPresent, 11: maxUnits
    let body = module.block(null, [
      module.local_set(7, module.global_get(GCRuntimeNames.scratchSp, TypeRef.I32), false),
      module.if(
        module.ref_is_null(module.local_get(0, strRef)),
        module.block(null, [
          module.local_set(8, module.i32(0), false),
          module.local_set(9, module.i32(0), false),
          module.local_set(10, module.i32(0), false)
        ], TypeRef.None),
        module.block(null, [
          module.local_set(
            11,
            module.binary(
              BinaryOp.ShrU32,
              module.binary(
                BinaryOp.AndI32,
                module.binary(
                  BinaryOp.SubI32,
                  module.global_get(GCRuntimeNames.scratchEnd, TypeRef.I32),
                  module.global_get(GCRuntimeNames.scratchSp, TypeRef.I32)
                ),
                module.i32(-4)
              ),
              module.i32(1)
            ),
            false
          ),
          module.local_set(9, module.binary(BinaryOp.SubI32, module.array_len(module.local_get(0, strRef)), module.i32(GC_STRING_ORIGIN)), false),
          module.if(
            module.binary(BinaryOp.GtU32, module.local_get(9, TypeRef.I32), module.local_get(11, TypeRef.I32)),
            module.local_set(9, module.local_get(11, TypeRef.I32), false)
          ),
          module.local_set(8, module.call(GCRuntimeNames.scratchEncodeStringN, [module.local_get(0, strRef), module.local_get(9, TypeRef.I32)], TypeRef.I32), false),
          module.local_set(10, module.i32(1), false)
        ], TypeRef.None)
      ),
      // Restore scratchSp BEFORE calling the host trace import so throwing hosts never leak scratch space.
      // The host must decode the borrowed UTF-16LE span synchronously before re-entering Wasm.
      module.global_set(GCRuntimeNames.scratchSp, module.local_get(7, TypeRef.I32)),
      module.call(
        GCRuntimeNames.tracePortable,
        [
          module.local_get(8, TypeRef.I32),
          module.local_get(9, TypeRef.I32),
          module.local_get(10, TypeRef.I32),
          module.local_get(1, TypeRef.I32),
          module.local_get(2, TypeRef.F64),
          module.local_get(3, TypeRef.F64),
          module.local_get(4, TypeRef.F64),
          module.local_get(5, TypeRef.F64),
          module.local_get(6, TypeRef.F64)
        ],
        TypeRef.None
      )
    ], TypeRef.None);

    module.addFunction(
      internalName,
      traceParams,
      TypeRef.None,
      [TypeRef.I32, TypeRef.I32, TypeRef.I32, TypeRef.I32, TypeRef.I32],
      body
    );
  }

  // === Host Boundary String Adapters (JsString & Portable Profiles) =============================

  /**
   * Ensures Wasm-side `wasm:js-string` adapters exist:
   * - `~gc_js_to_str(ext: externref): (ref null $String)` (fresh private String with 2 zero hash slots)
   * - `~gc_str_to_js(s: (ref null $String)): externref`
   */
  ensureJsStringAdapters(): void {
    if (this.emittedJsStringAdapters) return;
    this.emittedJsStringAdapters = true;
    this.ensureJsStringBuiltins();
    let module = this.module;
    let strHT = this.types.stringHeapType;
    let strRef = this.types.stringTypeRef;
    let nonNullExtern = typeFromHeapType(HeapTypeRef.Extern, false);

    // ~gc_js_to_str(0: externref) -> (ref null $String)
    // locals: 1: len (i32), 2: out ((ref null $String))
    let jsToStrBody = module.if(
      module.ref_is_null(module.local_get(0, TypeRef.Externref)),
      module.ref_null(strRef),
      module.block(null, [
        module.local_set(1, module.call(GCRuntimeNames.jsStringLength, [module.local_get(0, TypeRef.Externref)], TypeRef.I32), false),
        module.local_set(
          2,
          module.array_new(
            strHT,
            module.binary(BinaryOp.AddI32, module.local_get(1, TypeRef.I32), module.i32(GC_STRING_ORIGIN)),
            0
          ),
          false
        ),
        module.drop(
          module.call(
            GCRuntimeNames.jsStringIntoCharCodeArray,
            [
              module.local_get(0, TypeRef.Externref),
              module.local_get(2, strRef),
              module.i32(GC_STRING_ORIGIN)
            ],
            TypeRef.I32
          )
        ),
        module.local_get(2, strRef)
      ], strRef)
    );
    module.addFunction(
      GCRuntimeNames.jsToStr,
      TypeRef.Externref,
      strRef,
      [TypeRef.I32, strRef],
      jsToStrBody
    );

    // ~gc_str_to_js(0: (ref null $String)) -> externref
    let strToJsBody = module.if(
      module.ref_is_null(module.local_get(0, strRef)),
      module.ref_null(TypeRef.Externref),
      module.call(
        GCRuntimeNames.jsStringFromCharCodeArray,
        [
          module.local_get(0, strRef),
          module.i32(GC_STRING_ORIGIN),
          module.array_len(module.local_get(0, strRef))
        ],
        nonNullExtern
      )
    );
    module.addFunction(
      GCRuntimeNames.strToJs,
      strRef,
      TypeRef.Externref,
      null,
      strToJsBody
    );
  }

  /**
   * Ensures exported `wasm:js-string` boundary helpers for exported `string` globals:
   * - `__gc_str_to_js_ext(ext: externref): externref`
   * - `__gc_str_from_js_ext(js: externref): externref`
   */
  ensureJsStringBoundaryHelpers(): void {
    if (this.emittedJsStringBoundary) return;
    this.emittedJsStringBoundary = true;
    this.ensureJsStringAdapters();
    let module = this.module;
    let strRef = this.types.stringTypeRef;
    let toJsBody = module.if(
      module.ref_is_null(module.local_get(0, TypeRef.Externref)),
      module.ref_null(TypeRef.Externref),
      module.call(
        GCRuntimeNames.strToJs,
        [module.ref_cast(module.ref_as_any_convert_extern(module.local_get(0, TypeRef.Externref)), strRef)],
        TypeRef.Externref
      )
    );
    module.addFunction(GCRuntimeNames.strToJsExt, TypeRef.Externref, TypeRef.Externref, null, toJsBody);
    module.addFunctionExport(GCRuntimeNames.strToJsExt, GCRuntimeNames.strToJsExt);
    let fromJsBody = module.ref_as_extern_convert_any(
      module.call(GCRuntimeNames.jsToStr, [module.local_get(0, TypeRef.Externref)], strRef)
    );
    module.addFunction(GCRuntimeNames.strFromJsExt, TypeRef.Externref, TypeRef.Externref, null, fromJsBody);
    module.addFunctionExport(GCRuntimeNames.strFromJsExt, GCRuntimeNames.strFromJsExt);
  }

  /**
   * Ensures exported portable UTF-16LE linear scratch string boundary helpers exist:
   * - `__gc_scratch_alloc(bytes: i32): i32`
   * - `__gc_str_len_ext(ext: externref): i32`
   * - `__gc_str_to_scratch(ext: externref): i32`
   * - `__gc_str_from_scratch(ptr: i32, len: i32): externref`
   */
  ensurePortableStringBoundaryHelpers(): void {
    if (this.emittedPortableStringBoundary) return;
    this.emittedPortableStringBoundary = true;
    this.ensurePortableScratchHelpers();
    let module = this.module;
    let strHT = this.types.stringHeapType;
    let strRef = this.types.stringTypeRef;

    // __gc_scratch_alloc(0: bytes i32) -> i32 (strictly bounded within [scratchBase, scratchEnd])
    // locals: 1: aligned, 2: start, 3: end
    let allocBody = module.block(null, [
      module.if(
        module.binary(BinaryOp.GtU32, module.local_get(0, TypeRef.I32), module.i32(GC_SCRATCH_SIZE)),
        module.unreachable()
      ),
      module.local_set(1, module.binary(BinaryOp.AndI32, module.binary(BinaryOp.AddI32, module.local_get(0, TypeRef.I32), module.i32(3)), module.i32(~3)), false),
      module.local_set(2, module.global_get(GCRuntimeNames.scratchSp, TypeRef.I32), false),
      module.local_set(3, module.binary(BinaryOp.AddI32, module.local_get(2, TypeRef.I32), module.local_get(1, TypeRef.I32)), false),
      module.if(
        module.binary(
          BinaryOp.OrI32,
          module.binary(BinaryOp.LtU32, module.local_get(3, TypeRef.I32), module.local_get(2, TypeRef.I32)),
          module.binary(BinaryOp.GtU32, module.local_get(3, TypeRef.I32), module.global_get(GCRuntimeNames.scratchEnd, TypeRef.I32))
        ),
        module.unreachable()
      ),
      module.global_set(GCRuntimeNames.scratchSp, module.local_get(3, TypeRef.I32)),
      module.local_get(2, TypeRef.I32)
    ], TypeRef.I32);
    module.addFunction(
      GCRuntimeNames.scratchAlloc,
      TypeRef.I32,
      TypeRef.I32,
      [TypeRef.I32, TypeRef.I32, TypeRef.I32],
      allocBody
    );
    module.addFunctionExport(GCRuntimeNames.scratchAlloc, GCRuntimeNames.scratchAlloc);

    // __gc_str_len_ext(0: externref) -> i32 (-1 if null)
    let lenExtBody = module.if(
      module.ref_is_null(module.local_get(0, TypeRef.Externref)),
      module.i32(-1),
      module.binary(
        BinaryOp.SubI32,
        module.array_len(module.ref_cast(module.ref_as_any_convert_extern(module.local_get(0, TypeRef.Externref)), strRef)),
        module.i32(GC_STRING_ORIGIN)
      )
    );
    module.addFunction(GCRuntimeNames.strLenExt, TypeRef.Externref, TypeRef.I32, null, lenExtBody);
    module.addFunctionExport(GCRuntimeNames.strLenExt, GCRuntimeNames.strLenExt);

    // __gc_str_to_scratch(0: externref) -> i32 (0 if null)
    let toScratchBody = module.if(
      module.ref_is_null(module.local_get(0, TypeRef.Externref)),
      module.i32(0),
      module.call(
        GCRuntimeNames.scratchEncodeString,
        [module.ref_cast(module.ref_as_any_convert_extern(module.local_get(0, TypeRef.Externref)), strRef)],
        TypeRef.I32
      )
    );
    module.addFunction(GCRuntimeNames.strToScratch, TypeRef.Externref, TypeRef.I32, null, toScratchBody);
    module.addFunctionExport(GCRuntimeNames.strToScratch, GCRuntimeNames.strToScratch);

    // __gc_str_slice_to_scratch(0: externref, 1: off i32, 2: len i32) -> i32
    // Copies `len` UTF-16 code units starting at logical `off` into bounded scratch (for chunked lift of >64KiB strings).
    // locals: 3: s ((ref null $String)), 4: ptr (i32), 5: i (i32)
    let sliceToScratchBody = module.block(null, [
      module.local_set(3, module.ref_cast(module.ref_as_any_convert_extern(module.local_get(0, TypeRef.Externref)), strRef), false),
      module.local_set(4, module.call(GCRuntimeNames.scratchAlloc, [module.binary(BinaryOp.ShlI32, module.local_get(2, TypeRef.I32), module.i32(1))], TypeRef.I32), false),
      module.local_set(5, module.i32(0), false),
      module.loop("~gc_sts",
        module.if(
          module.binary(BinaryOp.LtI32, module.local_get(5, TypeRef.I32), module.local_get(2, TypeRef.I32)),
          module.block(null, [
            module.store(
              2,
              module.binary(
                BinaryOp.AddI32,
                module.local_get(4, TypeRef.I32),
                module.binary(BinaryOp.ShlI32, module.local_get(5, TypeRef.I32), module.i32(1))
              ),
              module.array_get(
                module.local_get(3, strRef),
                module.binary(
                  BinaryOp.AddI32,
                  module.binary(BinaryOp.AddI32, module.local_get(1, TypeRef.I32), module.local_get(5, TypeRef.I32)),
                  module.i32(GC_STRING_ORIGIN)
                ),
                TypeRef.I32,
                false
              ),
              TypeRef.I32,
              0,
              2
            ),
            module.local_set(5, module.binary(BinaryOp.AddI32, module.local_get(5, TypeRef.I32), module.i32(1)), false),
            module.br("~gc_sts")
          ], TypeRef.None)
        )
      ),
      module.local_get(4, TypeRef.I32)
    ], TypeRef.I32);
    module.addFunction(
      GCRuntimeNames.strSliceToScratch,
      createType([TypeRef.Externref, TypeRef.I32, TypeRef.I32]),
      TypeRef.I32,
      [strRef, TypeRef.I32, TypeRef.I32],
      sliceToScratchBody
    );
    module.addFunctionExport(GCRuntimeNames.strSliceToScratch, GCRuntimeNames.strSliceToScratch);

    // __gc_str_new_ext(0: len i32) -> externref (allocates fresh $String with zero hash prefix)
    let newExtBody = module.block(null, [
      module.if(
        module.binary(BinaryOp.GtU32, module.local_get(0, TypeRef.I32), module.i32(0x3fffffff - GC_STRING_ORIGIN)),
        module.unreachable()
      ),
      module.ref_as_extern_convert_any(
        module.array_new(
          strHT,
          module.binary(BinaryOp.AddI32, module.local_get(0, TypeRef.I32), module.i32(GC_STRING_ORIGIN)),
          0
        )
      )
    ], TypeRef.Externref);
    module.addFunction(GCRuntimeNames.strNewExt, TypeRef.I32, TypeRef.Externref, null, newExtBody);
    module.addFunctionExport(GCRuntimeNames.strNewExt, GCRuntimeNames.strNewExt);

    // __gc_str_copy_from_scratch(0: ext externref, 1: dstOff i32, 2: ptr i32, 3: len i32) -> void
    // Copies `len` UTF-16 code units from linear `ptr` into `ext` at logical `dstOff`.
    // locals: 4: s ((ref null $String)), 5: i (i32)
    let copyFromScratchBody = module.block(null, [
      module.local_set(4, module.ref_cast(module.ref_as_any_convert_extern(module.local_get(0, TypeRef.Externref)), strRef), false),
      module.local_set(5, module.i32(0), false),
      module.loop("~gc_cfs",
        module.if(
          module.binary(BinaryOp.LtI32, module.local_get(5, TypeRef.I32), module.local_get(3, TypeRef.I32)),
          module.block(null, [
            module.array_set(
              module.local_get(4, strRef),
              module.binary(
                BinaryOp.AddI32,
                module.binary(BinaryOp.AddI32, module.local_get(1, TypeRef.I32), module.local_get(5, TypeRef.I32)),
                module.i32(GC_STRING_ORIGIN)
              ),
              module.load(
                2,
                false,
                module.binary(
                  BinaryOp.AddI32,
                  module.local_get(2, TypeRef.I32),
                  module.binary(BinaryOp.ShlI32, module.local_get(5, TypeRef.I32), module.i32(1))
                ),
                TypeRef.I32
              )
            ),
            module.local_set(5, module.binary(BinaryOp.AddI32, module.local_get(5, TypeRef.I32), module.i32(1)), false),
            module.br("~gc_cfs")
          ], TypeRef.None)
        )
      )
    ], TypeRef.None);
    module.addFunction(
      GCRuntimeNames.strCopyFromScratch,
      createType([TypeRef.Externref, TypeRef.I32, TypeRef.I32, TypeRef.I32]),
      TypeRef.None,
      [strRef, TypeRef.I32],
      copyFromScratchBody
    );
    module.addFunctionExport(GCRuntimeNames.strCopyFromScratch, GCRuntimeNames.strCopyFromScratch);

    // __gc_str_from_scratch(0: ptr i32, 1: len i32) -> externref
    // locals: 2: out ((ref null $String)), 3: i (i32)
    let fromScratchBody = module.block(null, [
      module.if(
        module.binary(BinaryOp.GtU32, module.local_get(1, TypeRef.I32), module.i32(0x3fffffff - GC_STRING_ORIGIN)),
        module.unreachable()
      ),
      module.local_set(
        2,
        module.array_new(
          strHT,
          module.binary(BinaryOp.AddI32, module.local_get(1, TypeRef.I32), module.i32(GC_STRING_ORIGIN)),
          0
        ),
        false
      ),
      module.local_set(3, module.i32(0), false),
      module.loop("~gc_sfs",
        module.if(
          module.binary(BinaryOp.LtI32, module.local_get(3, TypeRef.I32), module.local_get(1, TypeRef.I32)),
          module.block(null, [
            module.array_set(
              module.local_get(2, strRef),
              module.binary(BinaryOp.AddI32, module.local_get(3, TypeRef.I32), module.i32(GC_STRING_ORIGIN)),
              module.load(
                2,
                false,
                module.binary(
                  BinaryOp.AddI32,
                  module.local_get(0, TypeRef.I32),
                  module.binary(BinaryOp.ShlI32, module.local_get(3, TypeRef.I32), module.i32(1))
                ),
                TypeRef.I32
              )
            ),
            module.local_set(3, module.binary(BinaryOp.AddI32, module.local_get(3, TypeRef.I32), module.i32(1)), false),
            module.br("~gc_sfs")
          ], TypeRef.None)
        )
      ),
      module.ref_as_extern_convert_any(module.local_get(2, strRef))
    ], TypeRef.Externref);
    module.addFunction(
      GCRuntimeNames.strFromScratch,
      createType([TypeRef.I32, TypeRef.I32]),
      TypeRef.Externref,
      [strRef, TypeRef.I32],
      fromScratchBody
    );
    module.addFunctionExport(GCRuntimeNames.strFromScratch, GCRuntimeNames.strFromScratch);
  }
}
