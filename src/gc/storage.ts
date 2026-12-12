/**
 * @fileoverview Centralized WasmGC storage lowering builtins (`~lib/util/gcstorage/*`).
 * Keeps all prefix origins, codecs, array layouts, and container storage seams in one place.
 * @license Apache-2.0
 */

import {
  Compiler,
  Constraints
} from "../compiler";
import {
  BuiltinFunctionContext
} from "../builtins";
import {
  DiagnosticCode
} from "../diagnostics";
import {
  LiteralKind,
  StringLiteralExpression
} from "../ast";
import {
  Class
} from "../program";
import {
  Type,
  TypeKind
} from "../types";
import {
  ExpressionRef,
  TypeRef,
  UnaryOp,
  BinaryOp,
  createType as binaryenCreateType,
  typeFromHeapType
} from "../module";
import {
  GC_STRING_ORIGIN,
  GC_ARRAYBUFFER_ORIGIN,
  GCFnFields,
  GCRefStaticArrayFields,
  GCArrayFields,
  GCMapFields,
  GCSetFields,
  GCViewDefaultFields,
  GCViewNativeFields
} from "./types";

const PREFIX = "~lib/util/gcstorage/";

function compileArg(ctx: BuiltinFunctionContext, idx: i32, expected: Type): ExpressionRef {
  return ctx.compiler.compileExpression(ctx.operands[idx], expected, Constraints.ConvImplicit);
}

function isSignedPacked(t: Type): bool {
  return t.isShortIntegerValue && t.isSignedIntegerValue;
}

/**
 * Adds a logical-to-physical prefix origin to `idxExpr`.
 * In checked builds (`!noAssert`), traps on negative indices so unchecked
 * accesses cannot read or overwrite the identity-hash prefix.
 */
function addPrefixOffset(compiler: Compiler, idxExpr: ExpressionRef, origin: i32): ExpressionRef {
  let module = compiler.module;
  if (compiler.options.noAssert) {
    return module.binary(BinaryOp.AddI32, idxExpr, module.i32(origin));
  }
  let tmp = compiler.currentFlow.getTempLocal(Type.i32);
  return module.block(null, [
    module.local_set(tmp.index, idxExpr, false),
    module.if(
      module.binary(BinaryOp.LtI32, module.local_get(tmp.index, TypeRef.I32), module.i32(0)),
      module.unreachable()
    ),
    module.binary(BinaryOp.AddI32, module.local_get(tmp.index, TypeRef.I32), module.i32(origin))
  ], TypeRef.I32);
}

function resolveHashTableClass(ctx: BuiltinFunctionContext, isMap: bool): Class {
  if (isMap) {
    return assert(ctx.compiler.resolver.resolveClass(ctx.compiler.program.mapPrototype, [ctx.typeArguments![0], ctx.typeArguments![1]]));
  }
  return assert(ctx.compiler.resolver.resolveClass(ctx.compiler.program.setPrototype, [ctx.typeArguments![0]]));
}

function compileHashTableI32Get(ctx: BuiltinFunctionContext, isMap: bool, fieldIdx: u32, resType: Type): ExpressionRef {
  let cls = resolveHashTableClass(ctx, isMap);
  let obj = compileArg(ctx, 0, cls.type);
  ctx.compiler.currentType = resType;
  return ctx.compiler.module.struct_get(fieldIdx, obj, TypeRef.I32, false);
}

function compileHashTableI32Set(ctx: BuiltinFunctionContext, isMap: bool, fieldIdx: u32): ExpressionRef {
  let cls = resolveHashTableClass(ctx, isMap);
  let obj = compileArg(ctx, 0, cls.type);
  let val = compileArg(ctx, 1, Type.i32);
  ctx.compiler.currentType = Type.void;
  return ctx.compiler.module.struct_set(fieldIdx, obj, val);
}

function makeStorageZero(compiler: Compiler, elemType: Type): ExpressionRef {
  if (elemType.isExternalReference) {
    return compiler.module.ref_null(elemType.asNullable().toRef());
  }
  return compiler.makeZero(elemType);
}

function getStorageElemRef(elemType: Type): TypeRef {
  return elemType.isExternalReference ? elemType.asNullable().toRef() : elemType.toRef();
}

function refineStorageRead(compiler: Compiler, read: ExpressionRef, elemType: Type): ExpressionRef {
  if (elemType.kind == TypeKind.Bool) {
    return compiler.module.binary(BinaryOp.NeI32, read, compiler.module.i32(0));
  }
  if (elemType.isExternalReference && !elemType.isNullableReference) {
    return compiler.module.ref_as_nonnull(read);
  }
  return read;
}

function compileHashTableArrGet(
  ctx: BuiltinFunctionContext,
  isMap: bool,
  fieldIdx: u32,
  elemType: Type,
  bareType: Type
): ExpressionRef {
  let compiler = ctx.compiler;
  let cls = resolveHashTableClass(ctx, isMap);
  let obj = compileArg(ctx, 0, cls.type);
  let idx = compileArg(ctx, 1, Type.i32);
  let arrRef = typeFromHeapType(compiler.program.gcTypes.getBareArrayHeapType(bareType), true);
  let read = compiler.module.array_get(
    compiler.module.struct_get(fieldIdx, obj, arrRef, false),
    idx,
    getStorageElemRef(elemType),
    isSignedPacked(elemType)
  );
  compiler.currentType = elemType;
  return refineStorageRead(compiler, read, elemType);
}

function compileHashTableArrSet(
  ctx: BuiltinFunctionContext,
  isMap: bool,
  fieldIdx: u32,
  elemType: Type,
  bareType: Type
): ExpressionRef {
  let compiler = ctx.compiler;
  let cls = resolveHashTableClass(ctx, isMap);
  let obj = compileArg(ctx, 0, cls.type);
  let idx = compileArg(ctx, 1, Type.i32);
  let val = compileArg(ctx, 2, elemType);
  let arrRef = typeFromHeapType(compiler.program.gcTypes.getBareArrayHeapType(bareType), true);
  compiler.currentType = Type.void;
  return compiler.module.array_set(compiler.module.struct_get(fieldIdx, obj, arrRef, false), idx, val);
}

function compileHashTableAlloc(ctx: BuiltinFunctionContext, isMap: bool): ExpressionRef {
  let compiler = ctx.compiler;
  let module = compiler.module;
  let gcTypes = compiler.program.gcTypes;
  let tag = isMap ? "map" : "set";
  let fBuckets = isMap ? GCMapFields.Buckets : GCSetFields.Buckets;
  let fMask = isMap ? GCMapFields.BucketsMask : GCSetFields.BucketsMask;
  let fKeys = isMap ? GCMapFields.Keys : GCSetFields.Keys;
  let fHashes = isMap ? GCMapFields.Hashes : GCSetFields.Hashes;
  let fNext = isMap ? GCMapFields.Next : GCSetFields.Next;
  let fStates = isMap ? GCMapFields.States : GCSetFields.States;
  let fCap = isMap ? GCMapFields.EntriesCapacity : GCSetFields.EntriesCapacity;
  let fOffset = isMap ? GCMapFields.EntriesOffset : GCSetFields.EntriesOffset;
  let fCount = isMap ? GCMapFields.EntriesCount : GCSetFields.EntriesCount;
  let keyType = ctx.typeArguments![0];
  let cls = resolveHashTableClass(ctx, isMap);
  let obj = compileArg(ctx, 0, cls.type);
  let bucketCount = compileArg(ctx, 1, Type.i32);
  let entryCap = compileArg(ctx, 2, Type.i32);
  let helperName = `~gc_${tag}_alloc|${cls.internalName}`;
  if (!module.hasFunction(helperName)) {
    let i32ArrHT = gcTypes.getBareArrayHeapType(Type.i32);
    let u8ArrHT = gcTypes.getBareArrayHeapType(Type.u8);
    let keyArrHT = gcTypes.getBareArrayHeapType(keyType);
    let objRef = cls.type.toRef();
    let stmts: ExpressionRef[] = [
      module.struct_set(fBuckets, module.local_get(0, objRef), module.array_new(i32ArrHT, module.local_get(1, TypeRef.I32), module.i32(-1))),
      module.struct_set(fMask, module.local_get(0, objRef), module.binary(BinaryOp.SubI32, module.local_get(1, TypeRef.I32), module.i32(1))),
      module.struct_set(fKeys, module.local_get(0, objRef), module.array_new(keyArrHT, module.local_get(2, TypeRef.I32), 0))
    ];
    if (isMap) {
      let valArrHT = gcTypes.getBareArrayHeapType(ctx.typeArguments![1]);
      stmts.push(module.struct_set(GCMapFields.Values, module.local_get(0, objRef), module.array_new(valArrHT, module.local_get(2, TypeRef.I32), 0)));
    }
    stmts.push(module.struct_set(fHashes, module.local_get(0, objRef), module.array_new(i32ArrHT, module.local_get(2, TypeRef.I32), 0)));
    stmts.push(module.struct_set(fNext, module.local_get(0, objRef), module.array_new(i32ArrHT, module.local_get(2, TypeRef.I32), module.i32(-1))));
    stmts.push(module.struct_set(fStates, module.local_get(0, objRef), module.array_new(u8ArrHT, module.local_get(2, TypeRef.I32), 0)));
    stmts.push(module.struct_set(fCap, module.local_get(0, objRef), module.local_get(2, TypeRef.I32)));
    stmts.push(module.struct_set(fOffset, module.local_get(0, objRef), module.i32(0)));
    stmts.push(module.struct_set(fCount, module.local_get(0, objRef), module.i32(0)));
    module.addFunction(helperName, binaryenCreateType([objRef, TypeRef.I32, TypeRef.I32]), TypeRef.None, null, module.block(null, stmts, TypeRef.None));
  }
  compiler.currentType = Type.void;
  return module.call(helperName, [obj, bucketCount, entryCap], TypeRef.None);
}

function compileHashTableClearSlot(ctx: BuiltinFunctionContext, isMap: bool): ExpressionRef {
  let compiler = ctx.compiler;
  let module = compiler.module;
  let gcTypes = compiler.program.gcTypes;
  let fKeys = isMap ? GCMapFields.Keys : GCSetFields.Keys;
  let keyType = ctx.typeArguments![0];
  let valType = isMap ? ctx.typeArguments![1] : null;
  let cls = resolveHashTableClass(ctx, isMap);
  let obj = compileArg(ctx, 0, cls.type);
  let idx = compileArg(ctx, 1, Type.i32);
  compiler.currentType = Type.void;
  if (!keyType.isReference && (valType == null || !valType.isReference)) {
    return module.block(null, [module.drop(obj), module.drop(idx)], TypeRef.None);
  }
  let tmpO = compiler.currentFlow.getTempLocal(cls.type);
  let tmpIdx = compiler.currentFlow.getTempLocal(Type.i32);
  let stmts: ExpressionRef[] = [
    module.local_set(tmpO.index, obj, false),
    module.local_set(tmpIdx.index, idx, false)
  ];
  if (keyType.isReference) {
    let keyArrRef = typeFromHeapType(gcTypes.getBareArrayHeapType(keyType), true);
    stmts.push(module.array_set(
      module.struct_get(fKeys, module.local_get(tmpO.index, cls.type.toRef()), keyArrRef, false),
      module.local_get(tmpIdx.index, TypeRef.I32),
      makeStorageZero(compiler, keyType)
    ));
  }
  if (valType != null && valType.isReference) {
    let valArrRef = typeFromHeapType(gcTypes.getBareArrayHeapType(valType), true);
    stmts.push(module.array_set(
      module.struct_get(GCMapFields.Values, module.local_get(tmpO.index, cls.type.toRef()), valArrRef, false),
      module.local_get(tmpIdx.index, TypeRef.I32),
      makeStorageZero(compiler, valType)
    ));
  }
  return module.block(null, stmts, TypeRef.None);
}

function compileHashTablePublish(ctx: BuiltinFunctionContext, isMap: bool): ExpressionRef {
  let compiler = ctx.compiler;
  let module = compiler.module;
  let gcTypes = compiler.program.gcTypes;
  let tag = isMap ? "map" : "set";
  let fBuckets = isMap ? GCMapFields.Buckets : GCSetFields.Buckets;
  let fMask = isMap ? GCMapFields.BucketsMask : GCSetFields.BucketsMask;
  let fKeys = isMap ? GCMapFields.Keys : GCSetFields.Keys;
  let fHashes = isMap ? GCMapFields.Hashes : GCSetFields.Hashes;
  let fNext = isMap ? GCMapFields.Next : GCSetFields.Next;
  let fStates = isMap ? GCMapFields.States : GCSetFields.States;
  let fCap = isMap ? GCMapFields.EntriesCapacity : GCSetFields.EntriesCapacity;
  let fOffset = isMap ? GCMapFields.EntriesOffset : GCSetFields.EntriesOffset;
  let fCount = isMap ? GCMapFields.EntriesCount : GCSetFields.EntriesCount;
  let keyType = ctx.typeArguments![0];
  let cls = resolveHashTableClass(ctx, isMap);
  let dst = compileArg(ctx, 0, cls.type);
  let src = compileArg(ctx, 1, cls.type);
  let helperName = `~gc_${tag}_publish|${cls.internalName}`;
  if (!module.hasFunction(helperName)) {
    let objRef = cls.type.toRef();
    let i32ArrRef = typeFromHeapType(gcTypes.getBareArrayHeapType(Type.i32), true);
    let u8ArrRef = typeFromHeapType(gcTypes.getBareArrayHeapType(Type.u8), true);
    let keyArrRef = typeFromHeapType(gcTypes.getBareArrayHeapType(keyType), true);
    let stmts: ExpressionRef[] = [
      module.struct_set(fBuckets, module.local_get(0, objRef), module.struct_get(fBuckets, module.local_get(1, objRef), i32ArrRef, false)),
      module.struct_set(fMask, module.local_get(0, objRef), module.struct_get(fMask, module.local_get(1, objRef), TypeRef.I32, false)),
      module.struct_set(fKeys, module.local_get(0, objRef), module.struct_get(fKeys, module.local_get(1, objRef), keyArrRef, false))
    ];
    if (isMap) {
      let valArrRef = typeFromHeapType(gcTypes.getBareArrayHeapType(ctx.typeArguments![1]), true);
      stmts.push(module.struct_set(GCMapFields.Values, module.local_get(0, objRef), module.struct_get(GCMapFields.Values, module.local_get(1, objRef), valArrRef, false)));
    }
    stmts.push(module.struct_set(fHashes, module.local_get(0, objRef), module.struct_get(fHashes, module.local_get(1, objRef), i32ArrRef, false)));
    stmts.push(module.struct_set(fNext, module.local_get(0, objRef), module.struct_get(fNext, module.local_get(1, objRef), i32ArrRef, false)));
    stmts.push(module.struct_set(fStates, module.local_get(0, objRef), module.struct_get(fStates, module.local_get(1, objRef), u8ArrRef, false)));
    stmts.push(module.struct_set(fCap, module.local_get(0, objRef), module.struct_get(fCap, module.local_get(1, objRef), TypeRef.I32, false)));
    stmts.push(module.struct_set(fOffset, module.local_get(0, objRef), module.struct_get(fOffset, module.local_get(1, objRef), TypeRef.I32, false)));
    stmts.push(module.struct_set(fCount, module.local_get(0, objRef), module.struct_get(fCount, module.local_get(1, objRef), TypeRef.I32, false)));
    module.addFunction(helperName, binaryenCreateType([objRef, objRef]), TypeRef.None, null, module.block(null, stmts, TypeRef.None));
  }
  compiler.currentType = Type.void;
  return module.call(helperName, [dst, src], TypeRef.None);
}

/** Registers all WasmGC storage lowering builtins into `builtinFunctions`. */
export function registerGCStorageBuiltins(
  builtinFunctions: Map<string, (ctx: BuiltinFunctionContext) => ExpressionRef>
): void {
  // === Identity Hash & Function Index ===

  builtinFunctions.set(PREFIX + "__gc_identity_hash", (ctx: BuiltinFunctionContext): ExpressionRef => {
    let compiler = ctx.compiler;
    let objExpr = compiler.compileExpression(ctx.operands[0], Type.auto);
    let actualType = compiler.currentType;
    compiler.currentType = Type.u32;
    if (!actualType.isManaged) {
      if (actualType.isExternalReference) {
        compiler.error(
          DiagnosticCode.Operation_0_is_not_supported_for_managed_WasmGC_type_1,
          ctx.reportNode.range, "identity hash", actualType.toString()
        );
        return compiler.module.unreachable();
      }
      // Unmanaged pointer fallback: mix pointer bits directly
      return compiler.options.isWasm64
        ? compiler.module.unary(UnaryOp.WrapI64ToI32, objExpr)
        : objExpr;
    }
    return compiler.program.gcRuntime.makeIdentityHashCall(objExpr);
  });

  builtinFunctions.set(PREFIX + "__gc_is_null", (ctx: BuiltinFunctionContext): ExpressionRef => {
    let compiler = ctx.compiler;
    let objExpr = compiler.compileExpression(ctx.operands[0], Type.auto);
    let actualType = compiler.currentType;
    compiler.currentType = Type.bool;
    if (actualType.isManaged || actualType.isExternalReference) {
      return compiler.module.ref_is_null(objExpr);
    }
    // Unmanaged reference (pointer) fallback
    return compiler.module.unary(
      compiler.options.isWasm64 ? UnaryOp.EqzI64 : UnaryOp.EqzI32,
      objExpr
    );
  });

  builtinFunctions.set(PREFIX + "__gc_ref_eq", (ctx: BuiltinFunctionContext): ExpressionRef => {
    let compiler = ctx.compiler;
    let aExpr = compiler.compileExpression(ctx.operands[0], Type.auto);
    let aType = compiler.currentType;
    let bExpr = compiler.compileExpression(ctx.operands[1], aType);
    compiler.currentType = Type.bool;
    if (aType.isManaged) {
      return compiler.module.ref_eq(aExpr, bExpr);
    }
    if (aType.isExternalReference) {
      let k = aType.kind;
      if (k == TypeKind.Eq || k == TypeKind.Struct || k == TypeKind.Array || k == TypeKind.I31) {
        return compiler.module.ref_eq(aExpr, bExpr);
      }
      compiler.error(
        DiagnosticCode.Operation_0_cannot_be_applied_to_type_1,
        ctx.reportNode.range, "ref.eq", aType.toString()
      );
      return compiler.module.unreachable();
    }
    return compiler.module.binary(
      compiler.options.isWasm64 ? BinaryOp.EqI64 : BinaryOp.EqI32,
      aExpr,
      bExpr
    );
  });

  builtinFunctions.set(PREFIX + "__gc_fn_index", (ctx: BuiltinFunctionContext): ExpressionRef => {
    let compiler = ctx.compiler;
    let fnExpr = compiler.compileExpression(ctx.operands[0], Type.auto);
    compiler.currentType = Type.u32;
    return compiler.module.struct_get(GCFnFields.Index, fnExpr, TypeRef.I32, false);
  });

  // === String Storage (canonical mutable i16 array, logical origin = 2) ===

  builtinFunctions.set(PREFIX + "__gc_str_new", (ctx: BuiltinFunctionContext): ExpressionRef => {
    let compiler = ctx.compiler;
    let module = compiler.module;
    let gcTypes = compiler.program.gcTypes;
    gcTypes.ensureInitialized();
    let lenExpr = compileArg(ctx, 0, Type.i32);
    // Check source length limits and prefix addition before allocation
    let temp = compiler.currentFlow.getTempLocal(Type.i32);
    let maxLogical = 0x3fffffff - GC_STRING_ORIGIN;
    let body = module.block(null, [
      module.local_set(temp.index, lenExpr, false),
      module.if(
        module.binary(BinaryOp.GtU32, module.local_get(temp.index, TypeRef.I32), module.i32(maxLogical)),
        compiler.makeStaticAbort(compiler.ensureStaticString("Invalid string length"), ctx.reportNode)
      ),
      module.array_new(
        gcTypes.stringHeapType,
        module.binary(BinaryOp.AddI32, module.local_get(temp.index, TypeRef.I32), module.i32(GC_STRING_ORIGIN)),
        0
      )
    ], gcTypes.stringTypeRef);
    compiler.currentType = compiler.program.stringInstance.type;
    return body;
  });

  builtinFunctions.set(PREFIX + "__gc_str_len", (ctx: BuiltinFunctionContext): ExpressionRef => {
    let compiler = ctx.compiler;
    let module = compiler.module;
    let sExpr = compileArg(ctx, 0, compiler.program.stringInstance.type);
    compiler.currentType = Type.i32;
    return module.binary(BinaryOp.SubI32, module.array_len(sExpr), module.i32(GC_STRING_ORIGIN));
  });

  builtinFunctions.set(PREFIX + "__gc_str_phys_len", (ctx: BuiltinFunctionContext): ExpressionRef => {
    let compiler = ctx.compiler;
    let sExpr = compileArg(ctx, 0, compiler.program.stringInstance.type);
    compiler.currentType = Type.i32;
    return compiler.module.array_len(sExpr);
  });

  builtinFunctions.set(PREFIX + "__gc_str_phys_get", (ctx: BuiltinFunctionContext): ExpressionRef => {
    let compiler = ctx.compiler;
    let sExpr = compileArg(ctx, 0, compiler.program.stringInstance.type);
    let idxExpr = compileArg(ctx, 1, Type.i32);
    compiler.currentType = Type.u16;
    return compiler.module.array_get(sExpr, idxExpr, TypeRef.I32, false);
  });

  builtinFunctions.set(PREFIX + "__gc_str_phys_set", (ctx: BuiltinFunctionContext): ExpressionRef => {
    let compiler = ctx.compiler;
    let sExpr = compileArg(ctx, 0, compiler.program.stringInstance.type);
    let idxExpr = compileArg(ctx, 1, Type.i32);
    let valExpr = compileArg(ctx, 2, Type.u16);
    compiler.currentType = Type.void;
    return compiler.module.array_set(sExpr, idxExpr, valExpr);
  });

  builtinFunctions.set(PREFIX + "__gc_str_get", (ctx: BuiltinFunctionContext): ExpressionRef => {
    let compiler = ctx.compiler;
    let module = compiler.module;
    let sExpr = compileArg(ctx, 0, compiler.program.stringInstance.type);
    let idxExpr = compileArg(ctx, 1, Type.i32);
    compiler.currentType = Type.u16;
    return module.array_get(sExpr, addPrefixOffset(compiler, idxExpr, GC_STRING_ORIGIN), TypeRef.I32, false);
  });

  builtinFunctions.set(PREFIX + "__gc_str_set", (ctx: BuiltinFunctionContext): ExpressionRef => {
    let compiler = ctx.compiler;
    let module = compiler.module;
    let sExpr = compileArg(ctx, 0, compiler.program.stringInstance.type);
    let idxExpr = compileArg(ctx, 1, Type.i32);
    let valExpr = compileArg(ctx, 2, Type.u16);
    compiler.currentType = Type.void;
    return module.array_set(sExpr, addPrefixOffset(compiler, idxExpr, GC_STRING_ORIGIN), valExpr);
  });

  builtinFunctions.set(PREFIX + "__gc_str_copy", (ctx: BuiltinFunctionContext): ExpressionRef => {
    let compiler = ctx.compiler;
    let module = compiler.module;
    let strType = compiler.program.stringInstance.type;
    let dst = compileArg(ctx, 0, strType);
    let dstIdx = compileArg(ctx, 1, Type.i32);
    let src = compileArg(ctx, 2, strType);
    let srcIdx = compileArg(ctx, 3, Type.i32);
    let len = compileArg(ctx, 4, Type.i32);
    compiler.currentType = Type.void;
    return module.array_copy(
      dst,
      addPrefixOffset(compiler, dstIdx, GC_STRING_ORIGIN),
      src,
      addPrefixOffset(compiler, srcIdx, GC_STRING_ORIGIN),
      len
    );
  });

  builtinFunctions.set(PREFIX + "__gc_str_fill", (ctx: BuiltinFunctionContext): ExpressionRef => {
    let compiler = ctx.compiler;
    let module = compiler.module;
    let dst = compileArg(ctx, 0, compiler.program.stringInstance.type);
    let dstIdx = compileArg(ctx, 1, Type.i32);
    let val = compileArg(ctx, 2, Type.u16);
    let len = compileArg(ctx, 3, Type.i32);
    compiler.currentType = Type.void;
    return module.array_fill(dst, addPrefixOffset(compiler, dstIdx, GC_STRING_ORIGIN), val, len);
  });

  // === ArrayBuffer Storage (branded mutable i8 array, logical origin = 4) ===

  builtinFunctions.set(PREFIX + "__gc_ab_new", (ctx: BuiltinFunctionContext): ExpressionRef => {
    let compiler = ctx.compiler;
    let module = compiler.module;
    let gcTypes = compiler.program.gcTypes;
    gcTypes.ensureInitialized();
    let lenExpr = compileArg(ctx, 0, Type.i32);
    let temp = compiler.currentFlow.getTempLocal(Type.i32);
    let maxLogical = 0x3fffffff - GC_ARRAYBUFFER_ORIGIN;
    let body = module.block(null, [
      module.local_set(temp.index, lenExpr, false),
      module.if(
        module.binary(BinaryOp.GtU32, module.local_get(temp.index, TypeRef.I32), module.i32(maxLogical)),
        compiler.makeStaticAbort(compiler.ensureStaticString("Invalid array buffer length"), ctx.reportNode)
      ),
      module.array_new(
        gcTypes.arrayBufferHeapType,
        module.binary(BinaryOp.AddI32, module.local_get(temp.index, TypeRef.I32), module.i32(GC_ARRAYBUFFER_ORIGIN)),
        0
      )
    ], gcTypes.arrayBufferTypeRef);
    compiler.currentType = compiler.program.arrayBufferInstance.type;
    return body;
  });

  builtinFunctions.set(PREFIX + "__gc_ab_len", (ctx: BuiltinFunctionContext): ExpressionRef => {
    let compiler = ctx.compiler;
    let module = compiler.module;
    let ab = compileArg(ctx, 0, compiler.program.arrayBufferInstance.type);
    compiler.currentType = Type.i32;
    return module.binary(BinaryOp.SubI32, module.array_len(ab), module.i32(GC_ARRAYBUFFER_ORIGIN));
  });

  builtinFunctions.set(PREFIX + "__gc_ab_get_u8", (ctx: BuiltinFunctionContext): ExpressionRef => {
    let compiler = ctx.compiler;
    let module = compiler.module;
    let ab = compileArg(ctx, 0, compiler.program.arrayBufferInstance.type);
    let off = compileArg(ctx, 1, Type.i32);
    compiler.currentType = Type.u8;
    return module.array_get(ab, addPrefixOffset(compiler, off, GC_ARRAYBUFFER_ORIGIN), TypeRef.I32, false);
  });

  builtinFunctions.set(PREFIX + "__gc_ab_get_i8", (ctx: BuiltinFunctionContext): ExpressionRef => {
    let compiler = ctx.compiler;
    let module = compiler.module;
    let ab = compileArg(ctx, 0, compiler.program.arrayBufferInstance.type);
    let off = compileArg(ctx, 1, Type.i32);
    compiler.currentType = Type.i8;
    return module.array_get(ab, addPrefixOffset(compiler, off, GC_ARRAYBUFFER_ORIGIN), TypeRef.I32, true);
  });

  builtinFunctions.set(PREFIX + "__gc_ab_set_u8", (ctx: BuiltinFunctionContext): ExpressionRef => {
    let compiler = ctx.compiler;
    let module = compiler.module;
    let ab = compileArg(ctx, 0, compiler.program.arrayBufferInstance.type);
    let off = compileArg(ctx, 1, Type.i32);
    let val = compileArg(ctx, 2, Type.u8);
    compiler.currentType = Type.void;
    return module.array_set(ab, addPrefixOffset(compiler, off, GC_ARRAYBUFFER_ORIGIN), val);
  });

  builtinFunctions.set(PREFIX + "__gc_ab_copy", (ctx: BuiltinFunctionContext): ExpressionRef => {
    let compiler = ctx.compiler;
    let module = compiler.module;
    let abType = compiler.program.arrayBufferInstance.type;
    let dst = compileArg(ctx, 0, abType);
    let dstOff = compileArg(ctx, 1, Type.i32);
    let src = compileArg(ctx, 2, abType);
    let srcOff = compileArg(ctx, 3, Type.i32);
    let len = compileArg(ctx, 4, Type.i32);
    compiler.currentType = Type.void;
    return module.array_copy(
      dst,
      addPrefixOffset(compiler, dstOff, GC_ARRAYBUFFER_ORIGIN),
      src,
      addPrefixOffset(compiler, srcOff, GC_ARRAYBUFFER_ORIGIN),
      len
    );
  });

  builtinFunctions.set(PREFIX + "__gc_ab_fill", (ctx: BuiltinFunctionContext): ExpressionRef => {
    let compiler = ctx.compiler;
    let module = compiler.module;
    let dst = compileArg(ctx, 0, compiler.program.arrayBufferInstance.type);
    let dstOff = compileArg(ctx, 1, Type.i32);
    let val = compileArg(ctx, 2, Type.u8);
    let len = compileArg(ctx, 3, Type.i32);
    compiler.currentType = Type.void;
    return module.array_fill(dst, addPrefixOffset(compiler, dstOff, GC_ARRAYBUFFER_ORIGIN), val, len);
  });

  // === StaticArray<T> Storage ===

  builtinFunctions.set(PREFIX + "__gc_sa_new", (ctx: BuiltinFunctionContext): ExpressionRef => {
    let compiler = ctx.compiler;
    let module = compiler.module;
    let program = compiler.program;
    let gcTypes = program.gcTypes;
    let elemType = ctx.typeArguments![0];
    let saClass = assert(compiler.resolver.resolveClass(program.staticArrayPrototype, [elemType]));
    let lenExpr = compileArg(ctx, 0, Type.i32);
    let temp = compiler.currentFlow.getTempLocal(Type.i32);

    if (!elemType.isReference) {
      let info = gcTypes.getNumericPrefixInfo(elemType);
      let ht = gcTypes.getNumericStaticArrayHeapType(elemType);
      let maxLogical = 0x3fffffff - info.prefixLen;
      let body = module.block(null, [
        module.local_set(temp.index, lenExpr, false),
        module.if(
          module.binary(BinaryOp.GtU32, module.local_get(temp.index, TypeRef.I32), module.i32(maxLogical)),
          compiler.makeStaticAbort(compiler.ensureStaticString("Invalid array length"), ctx.reportNode)
        ),
        module.array_new(
          ht,
          module.binary(BinaryOp.AddI32, module.local_get(temp.index, TypeRef.I32), module.i32(info.prefixLen)),
          0
        )
      ], saClass.type.toRef());
      compiler.currentType = saClass.type;
      return body;
    }

    // Reference-element StaticArray<T>: $Obj wrapper + bare precise backing array
    let wrapperHT = gcTypes.getClassHeapType(saClass);
    let bareHT = gcTypes.getBareArrayHeapType(elemType);
    let body = module.block(null, [
      module.local_set(temp.index, lenExpr, false),
      module.if(
        module.binary(BinaryOp.GtU32, module.local_get(temp.index, TypeRef.I32), module.i32(0x3fffffff)),
        compiler.makeStaticAbort(compiler.ensureStaticString("Invalid array length"), ctx.reportNode)
      ),
      module.struct_new(wrapperHT, [
        module.i32(<i32>saClass.id),
        module.i32(0),
        module.array_new(bareHT, module.local_get(temp.index, TypeRef.I32), 0)
      ])
    ], saClass.type.toRef());
    compiler.currentType = saClass.type;
    return body;
  });

  builtinFunctions.set(PREFIX + "__gc_sa_len", (ctx: BuiltinFunctionContext): ExpressionRef => {
    let compiler = ctx.compiler;
    let module = compiler.module;
    let program = compiler.program;
    let gcTypes = program.gcTypes;
    let elemType = ctx.typeArguments![0];
    let saClass = assert(compiler.resolver.resolveClass(program.staticArrayPrototype, [elemType]));
    let saExpr = compileArg(ctx, 0, saClass.type);
    compiler.currentType = Type.i32;
    if (!elemType.isReference) {
      let info = gcTypes.getNumericPrefixInfo(elemType);
      return module.binary(BinaryOp.SubI32, module.array_len(saExpr), module.i32(info.prefixLen));
    }
    let bareRef = typeFromHeapType(gcTypes.getBareArrayHeapType(elemType), true);
    return module.array_len(module.struct_get(GCRefStaticArrayFields.Data, saExpr, bareRef, false));
  });

  builtinFunctions.set(PREFIX + "__gc_sa_get", (ctx: BuiltinFunctionContext): ExpressionRef => {
    let compiler = ctx.compiler;
    let module = compiler.module;
    let program = compiler.program;
    let gcTypes = program.gcTypes;
    let elemType = ctx.typeArguments![0];
    let saClass = assert(compiler.resolver.resolveClass(program.staticArrayPrototype, [elemType]));
    let saExpr = compileArg(ctx, 0, saClass.type);
    let idxExpr = compileArg(ctx, 1, Type.i32);
    compiler.currentType = elemType;
    if (!elemType.isReference) {
      let info = gcTypes.getNumericPrefixInfo(elemType);
      let read = module.array_get(
        saExpr,
        addPrefixOffset(compiler, idxExpr, info.prefixLen),
        elemType.toRef(),
        isSignedPacked(elemType)
      );
      if (elemType.kind == TypeKind.Bool) {
        return module.binary(BinaryOp.NeI32, read, module.i32(0));
      }
      return read;
    }
    let bareRef = typeFromHeapType(gcTypes.getBareArrayHeapType(elemType), true);
    let arrExpr = module.struct_get(GCRefStaticArrayFields.Data, saExpr, bareRef, false);
    let read = module.array_get(arrExpr, idxExpr, getStorageElemRef(elemType), false);
    return refineStorageRead(compiler, read, elemType);
  });

  builtinFunctions.set(PREFIX + "__gc_sa_set", (ctx: BuiltinFunctionContext): ExpressionRef => {
    let compiler = ctx.compiler;
    let module = compiler.module;
    let program = compiler.program;
    let gcTypes = program.gcTypes;
    let elemType = ctx.typeArguments![0];
    let saClass = assert(compiler.resolver.resolveClass(program.staticArrayPrototype, [elemType]));
    let saExpr = compileArg(ctx, 0, saClass.type);
    let idxExpr = compileArg(ctx, 1, Type.i32);
    let valExpr = compileArg(ctx, 2, elemType);
    compiler.currentType = Type.void;
    if (!elemType.isReference) {
      let info = gcTypes.getNumericPrefixInfo(elemType);
      return module.array_set(saExpr, addPrefixOffset(compiler, idxExpr, info.prefixLen), valExpr);
    }
    let bareRef = typeFromHeapType(gcTypes.getBareArrayHeapType(elemType), true);
    let arrExpr = module.struct_get(GCRefStaticArrayFields.Data, saExpr, bareRef, false);
    return module.array_set(arrExpr, idxExpr, valExpr);
  });

  builtinFunctions.set(PREFIX + "__gc_sa_copy", (ctx: BuiltinFunctionContext): ExpressionRef => {
    let compiler = ctx.compiler;
    let module = compiler.module;
    let program = compiler.program;
    let gcTypes = program.gcTypes;
    let elemType = ctx.typeArguments![0];
    let saClass = assert(compiler.resolver.resolveClass(program.staticArrayPrototype, [elemType]));
    let dst = compileArg(ctx, 0, saClass.type);
    let dstIdx = compileArg(ctx, 1, Type.i32);
    let src = compileArg(ctx, 2, saClass.type);
    let srcIdx = compileArg(ctx, 3, Type.i32);
    let len = compileArg(ctx, 4, Type.i32);
    compiler.currentType = Type.void;
    if (!elemType.isReference) {
      let info = gcTypes.getNumericPrefixInfo(elemType);
      return module.array_copy(
        dst,
        addPrefixOffset(compiler, dstIdx, info.prefixLen),
        src,
        addPrefixOffset(compiler, srcIdx, info.prefixLen),
        len
      );
    }
    let bareRef = typeFromHeapType(gcTypes.getBareArrayHeapType(elemType), true);
    return module.array_copy(
      module.struct_get(GCRefStaticArrayFields.Data, dst, bareRef, false),
      dstIdx,
      module.struct_get(GCRefStaticArrayFields.Data, src, bareRef, false),
      srcIdx,
      len
    );
  });

  builtinFunctions.set(PREFIX + "__gc_sa_fill", (ctx: BuiltinFunctionContext): ExpressionRef => {
    let compiler = ctx.compiler;
    let module = compiler.module;
    let program = compiler.program;
    let gcTypes = program.gcTypes;
    let elemType = ctx.typeArguments![0];
    let saClass = assert(compiler.resolver.resolveClass(program.staticArrayPrototype, [elemType]));
    let dst = compileArg(ctx, 0, saClass.type);
    let dstIdx = compileArg(ctx, 1, Type.i32);
    let val = compileArg(ctx, 2, elemType);
    let len = compileArg(ctx, 3, Type.i32);
    compiler.currentType = Type.void;
    if (!elemType.isReference) {
      let info = gcTypes.getNumericPrefixInfo(elemType);
      return module.array_fill(dst, addPrefixOffset(compiler, dstIdx, info.prefixLen), val, len);
    }
    let bareRef = typeFromHeapType(gcTypes.getBareArrayHeapType(elemType), true);
    return module.array_fill(
      module.struct_get(GCRefStaticArrayFields.Data, dst, bareRef, false),
      dstIdx,
      val,
      len
    );
  });

  // === Array<T> Storage ===

  builtinFunctions.set(PREFIX + "__gc_arr_alloc", (ctx: BuiltinFunctionContext): ExpressionRef => {
    let compiler = ctx.compiler;
    let module = compiler.module;
    let program = compiler.program;
    let gcTypes = program.gcTypes;
    let elemType = ctx.typeArguments![0];
    let arrClass = assert(compiler.resolver.resolveClass(program.arrayPrototype, [elemType]));
    let arrExpr = compileArg(ctx, 0, arrClass.type);
    let capExpr = compileArg(ctx, 1, Type.i32);
    let lenExpr = compileArg(ctx, 2, Type.i32);
    let bareHT = gcTypes.getBareArrayHeapType(elemType);
    let tmpArr = compiler.currentFlow.getTempLocal(arrClass.type);
    compiler.currentType = Type.void;
    return module.block(null, [
      module.local_set(tmpArr.index, arrExpr, false),
      module.struct_set(GCArrayFields.Data, module.local_get(tmpArr.index, arrClass.type.toRef()), module.array_new(bareHT, capExpr, 0)),
      module.struct_set(GCArrayFields.Length, module.local_get(tmpArr.index, arrClass.type.toRef()), lenExpr)
    ], TypeRef.None);
  });

  builtinFunctions.set(PREFIX + "__gc_arr_cap", (ctx: BuiltinFunctionContext): ExpressionRef => {
    let compiler = ctx.compiler;
    let module = compiler.module;
    let program = compiler.program;
    let gcTypes = program.gcTypes;
    let elemType = ctx.typeArguments![0];
    let arrClass = assert(compiler.resolver.resolveClass(program.arrayPrototype, [elemType]));
    let arrExpr = compileArg(ctx, 0, arrClass.type);
    let bareRef = typeFromHeapType(gcTypes.getBareArrayHeapType(elemType), true);
    compiler.currentType = Type.i32;
    return module.array_len(module.struct_get(GCArrayFields.Data, arrExpr, bareRef, false));
  });

  builtinFunctions.set(PREFIX + "__gc_arr_len", (ctx: BuiltinFunctionContext): ExpressionRef => {
    let compiler = ctx.compiler;
    let elemType = ctx.typeArguments![0];
    let arrClass = assert(compiler.resolver.resolveClass(compiler.program.arrayPrototype, [elemType]));
    let arrExpr = compileArg(ctx, 0, arrClass.type);
    compiler.currentType = Type.i32;
    return compiler.module.struct_get(GCArrayFields.Length, arrExpr, TypeRef.I32, false);
  });

  builtinFunctions.set(PREFIX + "__gc_arr_set_len", (ctx: BuiltinFunctionContext): ExpressionRef => {
    let compiler = ctx.compiler;
    let elemType = ctx.typeArguments![0];
    let arrClass = assert(compiler.resolver.resolveClass(compiler.program.arrayPrototype, [elemType]));
    let arrExpr = compileArg(ctx, 0, arrClass.type);
    let lenExpr = compileArg(ctx, 1, Type.i32);
    compiler.currentType = Type.void;
    return compiler.module.struct_set(GCArrayFields.Length, arrExpr, lenExpr);
  });

  builtinFunctions.set(PREFIX + "__gc_arr_get", (ctx: BuiltinFunctionContext): ExpressionRef => {
    let compiler = ctx.compiler;
    let module = compiler.module;
    let elemType = ctx.typeArguments![0];
    let arrClass = assert(compiler.resolver.resolveClass(compiler.program.arrayPrototype, [elemType]));
    let arrExpr = compileArg(ctx, 0, arrClass.type);
    let idxExpr = compileArg(ctx, 1, Type.i32);
    let bareRef = typeFromHeapType(compiler.program.gcTypes.getBareArrayHeapType(elemType), true);
    let read = module.array_get(
      module.struct_get(GCArrayFields.Data, arrExpr, bareRef, false),
      idxExpr,
      getStorageElemRef(elemType),
      isSignedPacked(elemType)
    );
    compiler.currentType = elemType;
    return refineStorageRead(compiler, read, elemType);
  });

  builtinFunctions.set(PREFIX + "__gc_arr_set", (ctx: BuiltinFunctionContext): ExpressionRef => {
    let compiler = ctx.compiler;
    let module = compiler.module;
    let elemType = ctx.typeArguments![0];
    let arrClass = assert(compiler.resolver.resolveClass(compiler.program.arrayPrototype, [elemType]));
    let arrExpr = compileArg(ctx, 0, arrClass.type);
    let idxExpr = compileArg(ctx, 1, Type.i32);
    let valExpr = compileArg(ctx, 2, elemType);
    let bareRef = typeFromHeapType(compiler.program.gcTypes.getBareArrayHeapType(elemType), true);
    compiler.currentType = Type.void;
    return module.array_set(
      module.struct_get(GCArrayFields.Data, arrExpr, bareRef, false),
      idxExpr,
      valExpr
    );
  });

  builtinFunctions.set(PREFIX + "__gc_arr_clear", (ctx: BuiltinFunctionContext): ExpressionRef => {
    let compiler = ctx.compiler;
    let module = compiler.module;
    let elemType = ctx.typeArguments![0];
    let arrClass = assert(compiler.resolver.resolveClass(compiler.program.arrayPrototype, [elemType]));
    let arrExpr = compileArg(ctx, 0, arrClass.type);
    let startExpr = compileArg(ctx, 1, Type.i32);
    let lenExpr = compileArg(ctx, 2, Type.i32);
    let bareRef = typeFromHeapType(compiler.program.gcTypes.getBareArrayHeapType(elemType), true);
    compiler.currentType = Type.void;
    return module.array_fill(
      module.struct_get(GCArrayFields.Data, arrExpr, bareRef, false),
      startExpr,
      makeStorageZero(compiler, elemType),
      lenExpr
    );
  });

  builtinFunctions.set(PREFIX + "__gc_arr_copy", (ctx: BuiltinFunctionContext): ExpressionRef => {
    let compiler = ctx.compiler;
    let module = compiler.module;
    let elemType = ctx.typeArguments![0];
    let arrClass = assert(compiler.resolver.resolveClass(compiler.program.arrayPrototype, [elemType]));
    let dst = compileArg(ctx, 0, arrClass.type);
    let dstIdx = compileArg(ctx, 1, Type.i32);
    let src = compileArg(ctx, 2, arrClass.type);
    let srcIdx = compileArg(ctx, 3, Type.i32);
    let len = compileArg(ctx, 4, Type.i32);
    let bareRef = typeFromHeapType(compiler.program.gcTypes.getBareArrayHeapType(elemType), true);
    compiler.currentType = Type.void;
    return module.array_copy(
      module.struct_get(GCArrayFields.Data, dst, bareRef, false),
      dstIdx,
      module.struct_get(GCArrayFields.Data, src, bareRef, false),
      srcIdx,
      len
    );
  });

  builtinFunctions.set(PREFIX + "__gc_arr_fill", (ctx: BuiltinFunctionContext): ExpressionRef => {
    let compiler = ctx.compiler;
    let module = compiler.module;
    let elemType = ctx.typeArguments![0];
    let arrClass = assert(compiler.resolver.resolveClass(compiler.program.arrayPrototype, [elemType]));
    let arrExpr = compileArg(ctx, 0, arrClass.type);
    let startExpr = compileArg(ctx, 1, Type.i32);
    let valExpr = compileArg(ctx, 2, elemType);
    let lenExpr = compileArg(ctx, 3, Type.i32);
    let bareRef = typeFromHeapType(compiler.program.gcTypes.getBareArrayHeapType(elemType), true);
    compiler.currentType = Type.void;
    return module.array_fill(
      module.struct_get(GCArrayFields.Data, arrExpr, bareRef, false),
      startExpr,
      valExpr,
      lenExpr
    );
  });

  builtinFunctions.set(PREFIX + "__gc_arr_grow", (ctx: BuiltinFunctionContext): ExpressionRef => {
    let compiler = ctx.compiler;
    let module = compiler.module;
    let gcTypes = compiler.program.gcTypes;
    let elemType = ctx.typeArguments![0];
    let arrClass = assert(compiler.resolver.resolveClass(compiler.program.arrayPrototype, [elemType]));
    let arrExpr = compileArg(ctx, 0, arrClass.type);
    let newCapExpr = compileArg(ctx, 1, Type.i32);
    let copyLenExpr = compileArg(ctx, 2, Type.i32);
    let bareHT = gcTypes.getBareArrayHeapType(elemType);
    let bareRef = typeFromHeapType(bareHT, true);
    let helperName = `~gc_arr_grow|${arrClass.internalName}`;
    if (!module.hasFunction(helperName)) {
      let arrTypeRef = arrClass.type.toRef();
      let hBody = module.block(null, [
        module.local_set(3, module.struct_get(GCArrayFields.Data, module.local_get(0, arrTypeRef), bareRef, false), false),
        module.local_set(4, module.array_new(bareHT, module.local_get(1, TypeRef.I32), 0), false),
        module.if(
          module.binary(BinaryOp.GtI32, module.local_get(2, TypeRef.I32), module.i32(0)),
          module.array_copy(
            module.local_get(4, bareRef),
            module.i32(0),
            module.local_get(3, bareRef),
            module.i32(0),
            module.local_get(2, TypeRef.I32)
          )
        ),
        module.struct_set(GCArrayFields.Data, module.local_get(0, arrTypeRef), module.local_get(4, bareRef))
      ], TypeRef.None);
      let params = binaryenCreateType([arrTypeRef, TypeRef.I32, TypeRef.I32]);
      module.addFunction(helperName, params, TypeRef.None, [bareRef, bareRef], hBody);
    }
    compiler.currentType = Type.void;
    return module.call(helperName, [arrExpr, newCapExpr, copyLenExpr], TypeRef.None);
  });

  // === Map<K, V> & Set<T> Parallel-Array Storage ===

  builtinFunctions.set(PREFIX + "__gc_map_alloc", (ctx: BuiltinFunctionContext): ExpressionRef => compileHashTableAlloc(ctx, true));
  builtinFunctions.set(PREFIX + "__gc_map_get_mask", (ctx: BuiltinFunctionContext): ExpressionRef => compileHashTableI32Get(ctx, true, GCMapFields.BucketsMask, Type.u32));
  builtinFunctions.set(PREFIX + "__gc_map_get_cap", (ctx: BuiltinFunctionContext): ExpressionRef => compileHashTableI32Get(ctx, true, GCMapFields.EntriesCapacity, Type.i32));
  builtinFunctions.set(PREFIX + "__gc_map_get_offset", (ctx: BuiltinFunctionContext): ExpressionRef => compileHashTableI32Get(ctx, true, GCMapFields.EntriesOffset, Type.i32));
  builtinFunctions.set(PREFIX + "__gc_map_set_offset", (ctx: BuiltinFunctionContext): ExpressionRef => compileHashTableI32Set(ctx, true, GCMapFields.EntriesOffset));
  builtinFunctions.set(PREFIX + "__gc_map_get_count", (ctx: BuiltinFunctionContext): ExpressionRef => compileHashTableI32Get(ctx, true, GCMapFields.EntriesCount, Type.i32));
  builtinFunctions.set(PREFIX + "__gc_map_set_count", (ctx: BuiltinFunctionContext): ExpressionRef => compileHashTableI32Set(ctx, true, GCMapFields.EntriesCount));
  builtinFunctions.set(PREFIX + "__gc_map_bucket_get", (ctx: BuiltinFunctionContext): ExpressionRef => compileHashTableArrGet(ctx, true, GCMapFields.Buckets, Type.i32, Type.i32));
  builtinFunctions.set(PREFIX + "__gc_map_bucket_set", (ctx: BuiltinFunctionContext): ExpressionRef => compileHashTableArrSet(ctx, true, GCMapFields.Buckets, Type.i32, Type.i32));
  builtinFunctions.set(PREFIX + "__gc_map_key_get", (ctx: BuiltinFunctionContext): ExpressionRef => compileHashTableArrGet(ctx, true, GCMapFields.Keys, ctx.typeArguments![0], ctx.typeArguments![0]));
  builtinFunctions.set(PREFIX + "__gc_map_key_set", (ctx: BuiltinFunctionContext): ExpressionRef => compileHashTableArrSet(ctx, true, GCMapFields.Keys, ctx.typeArguments![0], ctx.typeArguments![0]));
  builtinFunctions.set(PREFIX + "__gc_map_val_get", (ctx: BuiltinFunctionContext): ExpressionRef => compileHashTableArrGet(ctx, true, GCMapFields.Values, ctx.typeArguments![1], ctx.typeArguments![1]));
  builtinFunctions.set(PREFIX + "__gc_map_val_set", (ctx: BuiltinFunctionContext): ExpressionRef => compileHashTableArrSet(ctx, true, GCMapFields.Values, ctx.typeArguments![1], ctx.typeArguments![1]));
  builtinFunctions.set(PREFIX + "__gc_map_hash_get", (ctx: BuiltinFunctionContext): ExpressionRef => compileHashTableArrGet(ctx, true, GCMapFields.Hashes, Type.u32, Type.i32));
  builtinFunctions.set(PREFIX + "__gc_map_hash_set", (ctx: BuiltinFunctionContext): ExpressionRef => compileHashTableArrSet(ctx, true, GCMapFields.Hashes, Type.u32, Type.i32));
  builtinFunctions.set(PREFIX + "__gc_map_next_get", (ctx: BuiltinFunctionContext): ExpressionRef => compileHashTableArrGet(ctx, true, GCMapFields.Next, Type.i32, Type.i32));
  builtinFunctions.set(PREFIX + "__gc_map_next_set", (ctx: BuiltinFunctionContext): ExpressionRef => compileHashTableArrSet(ctx, true, GCMapFields.Next, Type.i32, Type.i32));
  builtinFunctions.set(PREFIX + "__gc_map_state_get", (ctx: BuiltinFunctionContext): ExpressionRef => compileHashTableArrGet(ctx, true, GCMapFields.States, Type.u8, Type.u8));
  builtinFunctions.set(PREFIX + "__gc_map_state_set", (ctx: BuiltinFunctionContext): ExpressionRef => compileHashTableArrSet(ctx, true, GCMapFields.States, Type.u8, Type.u8));
  builtinFunctions.set(PREFIX + "__gc_map_clear_slot", (ctx: BuiltinFunctionContext): ExpressionRef => compileHashTableClearSlot(ctx, true));
  builtinFunctions.set(PREFIX + "__gc_map_publish", (ctx: BuiltinFunctionContext): ExpressionRef => compileHashTablePublish(ctx, true));

  builtinFunctions.set(PREFIX + "__gc_set_alloc", (ctx: BuiltinFunctionContext): ExpressionRef => compileHashTableAlloc(ctx, false));
  builtinFunctions.set(PREFIX + "__gc_set_get_mask", (ctx: BuiltinFunctionContext): ExpressionRef => compileHashTableI32Get(ctx, false, GCSetFields.BucketsMask, Type.u32));
  builtinFunctions.set(PREFIX + "__gc_set_get_cap", (ctx: BuiltinFunctionContext): ExpressionRef => compileHashTableI32Get(ctx, false, GCSetFields.EntriesCapacity, Type.i32));
  builtinFunctions.set(PREFIX + "__gc_set_get_offset", (ctx: BuiltinFunctionContext): ExpressionRef => compileHashTableI32Get(ctx, false, GCSetFields.EntriesOffset, Type.i32));
  builtinFunctions.set(PREFIX + "__gc_set_set_offset", (ctx: BuiltinFunctionContext): ExpressionRef => compileHashTableI32Set(ctx, false, GCSetFields.EntriesOffset));
  builtinFunctions.set(PREFIX + "__gc_set_get_count", (ctx: BuiltinFunctionContext): ExpressionRef => compileHashTableI32Get(ctx, false, GCSetFields.EntriesCount, Type.i32));
  builtinFunctions.set(PREFIX + "__gc_set_set_count", (ctx: BuiltinFunctionContext): ExpressionRef => compileHashTableI32Set(ctx, false, GCSetFields.EntriesCount));
  builtinFunctions.set(PREFIX + "__gc_set_bucket_get", (ctx: BuiltinFunctionContext): ExpressionRef => compileHashTableArrGet(ctx, false, GCSetFields.Buckets, Type.i32, Type.i32));
  builtinFunctions.set(PREFIX + "__gc_set_bucket_set", (ctx: BuiltinFunctionContext): ExpressionRef => compileHashTableArrSet(ctx, false, GCSetFields.Buckets, Type.i32, Type.i32));
  builtinFunctions.set(PREFIX + "__gc_set_key_get", (ctx: BuiltinFunctionContext): ExpressionRef => compileHashTableArrGet(ctx, false, GCSetFields.Keys, ctx.typeArguments![0], ctx.typeArguments![0]));
  builtinFunctions.set(PREFIX + "__gc_set_key_set", (ctx: BuiltinFunctionContext): ExpressionRef => compileHashTableArrSet(ctx, false, GCSetFields.Keys, ctx.typeArguments![0], ctx.typeArguments![0]));
  builtinFunctions.set(PREFIX + "__gc_set_hash_get", (ctx: BuiltinFunctionContext): ExpressionRef => compileHashTableArrGet(ctx, false, GCSetFields.Hashes, Type.u32, Type.i32));
  builtinFunctions.set(PREFIX + "__gc_set_hash_set", (ctx: BuiltinFunctionContext): ExpressionRef => compileHashTableArrSet(ctx, false, GCSetFields.Hashes, Type.u32, Type.i32));
  builtinFunctions.set(PREFIX + "__gc_set_next_get", (ctx: BuiltinFunctionContext): ExpressionRef => compileHashTableArrGet(ctx, false, GCSetFields.Next, Type.i32, Type.i32));
  builtinFunctions.set(PREFIX + "__gc_set_next_set", (ctx: BuiltinFunctionContext): ExpressionRef => compileHashTableArrSet(ctx, false, GCSetFields.Next, Type.i32, Type.i32));
  builtinFunctions.set(PREFIX + "__gc_set_state_get", (ctx: BuiltinFunctionContext): ExpressionRef => compileHashTableArrGet(ctx, false, GCSetFields.States, Type.u8, Type.u8));
  builtinFunctions.set(PREFIX + "__gc_set_state_set", (ctx: BuiltinFunctionContext): ExpressionRef => compileHashTableArrSet(ctx, false, GCSetFields.States, Type.u8, Type.u8));
  builtinFunctions.set(PREFIX + "__gc_set_clear_slot", (ctx: BuiltinFunctionContext): ExpressionRef => compileHashTableClearSlot(ctx, false));
  builtinFunctions.set(PREFIX + "__gc_set_publish", (ctx: BuiltinFunctionContext): ExpressionRef => compileHashTablePublish(ctx, false));

  // === TypedArray & DataView Storage (Default & Native Profiles) ===

  builtinFunctions.set(PREFIX + "__gc_view_init", (ctx: BuiltinFunctionContext): ExpressionRef => {
    let compiler = ctx.compiler;
    let module = compiler.module;
    let typeArgs = ctx.typeArguments;
    let vExpr = typeArgs ? compileArg(ctx, 0, typeArgs[0]) : compiler.compileExpression(ctx.operands[0], Type.auto);
    let viewType = typeArgs ? typeArgs[0] : compiler.currentType;
    let bufExpr = compileArg(ctx, 1, compiler.program.arrayBufferInstance.type);
    let offExpr = compileArg(ctx, 2, Type.i32);
    let lenExpr = compileArg(ctx, 3, Type.i32);
    let tmpV = compiler.currentFlow.getTempLocal(viewType);
    let vRef = viewType.toRef();
    compiler.currentType = Type.void;
    return module.block(null, [
      module.local_set(tmpV.index, vExpr, false),
      module.struct_set(GCViewDefaultFields.Buffer, module.local_get(tmpV.index, vRef), bufExpr),
      module.struct_set(GCViewDefaultFields.ByteOffset, module.local_get(tmpV.index, vRef), offExpr),
      module.struct_set(GCViewDefaultFields.ByteLength, module.local_get(tmpV.index, vRef), lenExpr)
    ], TypeRef.None);
  });

  builtinFunctions.set(PREFIX + "__gc_view_buffer", (ctx: BuiltinFunctionContext): ExpressionRef => {
    let compiler = ctx.compiler;
    let typeArgs = ctx.typeArguments;
    let vExpr = typeArgs ? compileArg(ctx, 0, typeArgs[0]) : compiler.compileExpression(ctx.operands[0], Type.auto);
    compiler.currentType = compiler.program.arrayBufferInstance.type;
    return compiler.module.struct_get(GCViewDefaultFields.Buffer, vExpr, compiler.program.gcTypes.arrayBufferTypeRef, false);
  });

  builtinFunctions.set(PREFIX + "__gc_view_byte_offset", (ctx: BuiltinFunctionContext): ExpressionRef => {
    let compiler = ctx.compiler;
    let typeArgs = ctx.typeArguments;
    let vExpr = typeArgs ? compileArg(ctx, 0, typeArgs[0]) : compiler.compileExpression(ctx.operands[0], Type.auto);
    compiler.currentType = Type.i32;
    return compiler.module.struct_get(GCViewDefaultFields.ByteOffset, vExpr, TypeRef.I32, false);
  });

  builtinFunctions.set(PREFIX + "__gc_view_byte_length", (ctx: BuiltinFunctionContext): ExpressionRef => {
    let compiler = ctx.compiler;
    let typeArgs = ctx.typeArguments;
    let vExpr = typeArgs ? compileArg(ctx, 0, typeArgs[0]) : compiler.compileExpression(ctx.operands[0], Type.auto);
    compiler.currentType = Type.i32;
    return compiler.module.struct_get(GCViewDefaultFields.ByteLength, vExpr, TypeRef.I32, false);
  });

  builtinFunctions.set(PREFIX + "__gc_nview_alloc", (ctx: BuiltinFunctionContext): ExpressionRef => {
    let compiler = ctx.compiler;
    let module = compiler.module;
    let viewType = ctx.typeArguments![0];
    let elemType = ctx.typeArguments![1];
    let vExpr = compileArg(ctx, 0, viewType);
    let lenExpr = compileArg(ctx, 1, Type.i32);
    let bareHT = compiler.program.gcTypes.getBareArrayHeapType(elemType);
    let tmpV = compiler.currentFlow.getTempLocal(viewType);
    let tmpLen = compiler.currentFlow.getTempLocal(Type.i32);
    let vRef = viewType.toRef();
    compiler.currentType = Type.void;
    return module.block(null, [
      module.local_set(tmpV.index, vExpr, false),
      module.local_set(tmpLen.index, lenExpr, false),
      module.struct_set(GCViewNativeFields.Data, module.local_get(tmpV.index, vRef), module.array_new(bareHT, module.local_get(tmpLen.index, TypeRef.I32), 0)),
      module.struct_set(GCViewNativeFields.ElementOffset, module.local_get(tmpV.index, vRef), module.i32(0)),
      module.struct_set(GCViewNativeFields.Length, module.local_get(tmpV.index, vRef), module.local_get(tmpLen.index, TypeRef.I32)),
      module.struct_set(GCViewNativeFields.AlignLog2, module.local_get(tmpV.index, vRef), module.i32(elemType.alignLog2))
    ], TypeRef.None);
  });

  builtinFunctions.set(PREFIX + "__gc_nview_subarray", (ctx: BuiltinFunctionContext): ExpressionRef => {
    let compiler = ctx.compiler;
    let module = compiler.module;
    let viewType = ctx.typeArguments![0];
    let elemType = ctx.typeArguments![1];
    let dstExpr = compileArg(ctx, 0, viewType);
    let srcExpr = compileArg(ctx, 1, viewType);
    let offExpr = compileArg(ctx, 2, Type.i32);
    let lenExpr = compileArg(ctx, 3, Type.i32);
    let bareRef = typeFromHeapType(compiler.program.gcTypes.getBareArrayHeapType(elemType), true);
    let tmpD = compiler.currentFlow.getTempLocal(viewType);
    let tmpS = compiler.currentFlow.getTempLocal(viewType);
    let vRef = viewType.toRef();
    compiler.currentType = Type.void;
    return module.block(null, [
      module.local_set(tmpD.index, dstExpr, false),
      module.local_set(tmpS.index, srcExpr, false),
      module.struct_set(GCViewNativeFields.Data, module.local_get(tmpD.index, vRef), module.struct_get(GCViewNativeFields.Data, module.local_get(tmpS.index, vRef), bareRef, false)),
      module.struct_set(
        GCViewNativeFields.ElementOffset,
        module.local_get(tmpD.index, vRef),
        module.binary(
          BinaryOp.AddI32,
          module.struct_get(GCViewNativeFields.ElementOffset, module.local_get(tmpS.index, vRef), TypeRef.I32, false),
          offExpr
        )
      ),
      module.struct_set(GCViewNativeFields.Length, module.local_get(tmpD.index, vRef), lenExpr),
      module.struct_set(GCViewNativeFields.AlignLog2, module.local_get(tmpD.index, vRef), module.i32(elemType.alignLog2))
    ], TypeRef.None);
  });

  builtinFunctions.set(PREFIX + "__gc_nview_len", (ctx: BuiltinFunctionContext): ExpressionRef => {
    let compiler = ctx.compiler;
    let typeArgs = ctx.typeArguments;
    let vExpr = typeArgs ? compileArg(ctx, 0, typeArgs[0]) : compiler.compileExpression(ctx.operands[0], Type.auto);
    compiler.currentType = Type.i32;
    return compiler.module.struct_get(GCViewNativeFields.Length, vExpr, TypeRef.I32, false);
  });

  builtinFunctions.set(PREFIX + "__gc_nview_get", (ctx: BuiltinFunctionContext): ExpressionRef => {
    let compiler = ctx.compiler;
    let module = compiler.module;
    let viewType = ctx.typeArguments![0];
    let elemType = ctx.typeArguments![1];
    let vExpr = compileArg(ctx, 0, viewType);
    let idxExpr = compileArg(ctx, 1, Type.i32);
    let bareRef = typeFromHeapType(compiler.program.gcTypes.getBareArrayHeapType(elemType), true);
    let tmpV = compiler.currentFlow.getTempLocal(viewType);
    let vRef = viewType.toRef();
    compiler.currentType = elemType;
    return module.block(null, [
      module.local_set(tmpV.index, vExpr, false),
      module.array_get(
        module.struct_get(GCViewNativeFields.Data, module.local_get(tmpV.index, vRef), bareRef, false),
        module.binary(
          BinaryOp.AddI32,
          module.struct_get(GCViewNativeFields.ElementOffset, module.local_get(tmpV.index, vRef), TypeRef.I32, false),
          idxExpr
        ),
        elemType.toRef(),
        isSignedPacked(elemType)
      )
    ], elemType.toRef());
  });

  builtinFunctions.set(PREFIX + "__gc_nview_set", (ctx: BuiltinFunctionContext): ExpressionRef => {
    let compiler = ctx.compiler;
    let module = compiler.module;
    let viewType = ctx.typeArguments![0];
    let elemType = ctx.typeArguments![1];
    let vExpr = compileArg(ctx, 0, viewType);
    let idxExpr = compileArg(ctx, 1, Type.i32);
    let valExpr = compileArg(ctx, 2, elemType);
    let bareRef = typeFromHeapType(compiler.program.gcTypes.getBareArrayHeapType(elemType), true);
    let tmpV = compiler.currentFlow.getTempLocal(viewType);
    let vRef = viewType.toRef();
    compiler.currentType = Type.void;
    return module.block(null, [
      module.local_set(tmpV.index, vExpr, false),
      module.array_set(
        module.struct_get(GCViewNativeFields.Data, module.local_get(tmpV.index, vRef), bareRef, false),
        module.binary(
          BinaryOp.AddI32,
          module.struct_get(GCViewNativeFields.ElementOffset, module.local_get(tmpV.index, vRef), TypeRef.I32, false),
          idxExpr
        ),
        valExpr
      )
    ], TypeRef.None);
  });

  builtinFunctions.set(PREFIX + "__gc_nview_copy", (ctx: BuiltinFunctionContext): ExpressionRef => {
    let compiler = ctx.compiler;
    let module = compiler.module;
    let viewType = ctx.typeArguments![0];
    let elemType = ctx.typeArguments![1];
    let dstExpr = compileArg(ctx, 0, viewType);
    let dstIdx = compileArg(ctx, 1, Type.i32);
    let srcExpr = compileArg(ctx, 2, viewType);
    let srcIdx = compileArg(ctx, 3, Type.i32);
    let lenExpr = compileArg(ctx, 4, Type.i32);
    let bareRef = typeFromHeapType(compiler.program.gcTypes.getBareArrayHeapType(elemType), true);
    let tmpD = compiler.currentFlow.getTempLocal(viewType);
    let tmpS = compiler.currentFlow.getTempLocal(viewType);
    let vRef = viewType.toRef();
    compiler.currentType = Type.void;
    return module.block(null, [
      module.local_set(tmpD.index, dstExpr, false),
      module.local_set(tmpS.index, srcExpr, false),
      module.array_copy(
        module.struct_get(GCViewNativeFields.Data, module.local_get(tmpD.index, vRef), bareRef, false),
        module.binary(
          BinaryOp.AddI32,
          module.struct_get(GCViewNativeFields.ElementOffset, module.local_get(tmpD.index, vRef), TypeRef.I32, false),
          dstIdx
        ),
        module.struct_get(GCViewNativeFields.Data, module.local_get(tmpS.index, vRef), bareRef, false),
        module.binary(
          BinaryOp.AddI32,
          module.struct_get(GCViewNativeFields.ElementOffset, module.local_get(tmpS.index, vRef), TypeRef.I32, false),
          srcIdx
        ),
        lenExpr
      )
    ], TypeRef.None);
  });

  builtinFunctions.set(PREFIX + "__gc_nview_fill", (ctx: BuiltinFunctionContext): ExpressionRef => {
    let compiler = ctx.compiler;
    let module = compiler.module;
    let viewType = ctx.typeArguments![0];
    let elemType = ctx.typeArguments![1];
    let vExpr = compileArg(ctx, 0, viewType);
    let idxExpr = compileArg(ctx, 1, Type.i32);
    let valExpr = compileArg(ctx, 2, elemType);
    let lenExpr = compileArg(ctx, 3, Type.i32);
    let bareRef = typeFromHeapType(compiler.program.gcTypes.getBareArrayHeapType(elemType), true);
    let tmpV = compiler.currentFlow.getTempLocal(viewType);
    let vRef = viewType.toRef();
    compiler.currentType = Type.void;
    return module.block(null, [
      module.local_set(tmpV.index, vExpr, false),
      module.array_fill(
        module.struct_get(GCViewNativeFields.Data, module.local_get(tmpV.index, vRef), bareRef, false),
        module.binary(
          BinaryOp.AddI32,
          module.struct_get(GCViewNativeFields.ElementOffset, module.local_get(tmpV.index, vRef), TypeRef.I32, false),
          idxExpr
        ),
        valExpr,
        lenExpr
      )
    ], TypeRef.None);
  });

  builtinFunctions.set(PREFIX + "__gc_diag_native_typedarray", (ctx: BuiltinFunctionContext): ExpressionRef => {
    let compiler = ctx.compiler;
    let opName = "operation";
    if (ctx.operands.length > 0 && ctx.operands[0].isLiteralKind(LiteralKind.String)) {
      opName = (<StringLiteralExpression>ctx.operands[0]).value;
    }
    compiler.error(
      DiagnosticCode.Operation_0_is_not_supported_under_typedArrays_native,
      ctx.reportNode.range,
      opName
    );
    compiler.currentType = Type.void;
    return compiler.module.unreachable();
  });
}
