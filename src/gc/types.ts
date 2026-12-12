/**
 * @fileoverview WasmGC physical type system, SCC rec-group builder, leaf branding,
 * numeric-prefix codec descriptors, and declared function-supertype chains.
 * @license Apache-2.0
 */

import * as binaryen from "../glue/binaryen";
import {
  TypedArrayProfile
} from "../common";
import {
  DiagnosticCode
} from "../diagnostics";
import {
  Type,
  TypeKind,
  Signature
} from "../types";
import {
  Program,
  Class,
  Property,
  PropertyPrototype,
  ElementKind,
  DecoratorFlags
} from "../program";
import {
  Module,
  TypeRef,
  HeapTypeRef,
  PackedType,
  TypeBuilderErrorReason,
  createType,
  typeFromHeapType,
  typeGetHeapType,
  allocPtrArray,
  allocU32Array,
  allocU8Array
} from "../module";
import {
  Range
} from "../diagnostics";

/** Maximum WasmGC MVP declared subtyping depth. */
export const WASMGC_MAX_SUBTYPE_DEPTH: i32 = 63;

/** Logical origin of String UTF-16 code units (elements [0..1] store u32 hash). */
export const GC_STRING_ORIGIN: i32 = 2;

/** Logical origin of ArrayBuffer bytes (elements [0..3] store u32 hash). */
export const GC_ARRAYBUFFER_ORIGIN: i32 = 4;

/** Physical classification of a source class in WasmGC mode. */
export const enum GCClassKind {
  /** Ordinary managed class struct (`<: $Obj`). */
  Struct = 0,
  /** `Object` base type (`eqref`). */
  Object = 1,
  /** `String` canonical mutable `i16` array (origin 2). */
  String = 2,
  /** `ArrayBuffer` branded mutable `i8` array (origin 4). */
  ArrayBuffer = 3,
  /** Numeric `StaticArray<T>` branded array with width-specific prefix. */
  NumericStaticArray = 4,
  /** Reference-element `StaticArray<T>` wrapper struct (`<: $Obj`) + bare array payload. */
  ReferenceStaticArray = 5,
  /** `Function<T>` common physical `$Fn` struct carrier (`<: $Obj`). */
  FunctionWrapper = 6,
  /** Interface (`(ref null $Obj)`). */
  Interface = 7,
  /** `@unmanaged` class (linear memory `usize`). */
  Unmanaged = 8,
  /** `Array<T>` GC struct (`[classId, hash, data, length]`). */
  Array = 9,
  /** `Map<K,V>` GC struct with specialized parallel arrays. */
  Map = 10,
  /** `Set<T>` GC struct with specialized parallel arrays. */
  Set = 11,
  /** `ArrayBufferView` abstract base / typed array view struct. */
  ArrayBufferView = 12,
  /** Concrete TypedArray (`Int8Array`, `Uint8Array`, etc.). */
  TypedArray = 13,
  /** `DataView` struct. */
  DataView = 14
}

/** Codec kind for reading/writing the 32-bit identity hash prefix of a numeric array. */
export const enum NumericPrefixCodec {
  /** Packed i8 (i8, u8, bool): 4 elements, unsigned byte reconstruction. */
  I8x4 = 0,
  /** Packed i16 (i16, u16): 2 elements, unsigned halfword reconstruction. */
  I16x2 = 1,
  /** i32 / u32 / isize32 / usize32: 1 element, raw bits. */
  I32 = 2,
  /** i64 / u64 / isize64 / usize64: 1 element, zero-extended u32. */
  I64 = 3,
  /** f32: 1 element, bit reinterpretation both ways. */
  F32 = 4,
  /** f64: 1 element, zero-extend u32 to i64 then reinterpret. */
  F64 = 5,
  /** v128: 1 element, i32x4 lane 0 extract/replace. */
  V128 = 6
}

/** Describes physical storage and prefix codec for a numeric `StaticArray<T>`. */
export class NumericPrefixInfo {
  constructor(
    /** Distinct brand ID (> 1; 1 is reserved for ArrayBuffer). */
    public readonly brandId: i32,
    /** Number of physical prefix elements preceding logical element 0. */
    public readonly prefixLen: i32,
    /** Binaryen storage element type. */
    public readonly elementTypeRef: TypeRef,
    /** Binaryen packed element type. */
    public readonly packedType: PackedType,
    /** Whether element reads should sign-extend (for packed i8/i16). */
    public readonly signed: bool,
    /** Identity-hash prefix codec. */
    public readonly codec: NumericPrefixCodec,
    /** Debug type name suffix. */
    public readonly name: string
  ) {}
}

/** Readiness states for demand-driven physical class layout. */
export const enum ClassReadiness {
  Unrequested = 0,
  Requested = 1,
  WaitingForCompleteLayout = 2,
  Building = 3,
  Built = 4
}

/** Field descriptor for a WasmGC struct field. */
export class GCStructField {
  constructor(
    public readonly name: string,
    public readonly fieldType: Type | null,
    public readonly bareArrayKey: string | null,
    public readonly rawTypeRef: TypeRef,
    public readonly packedType: PackedType,
    public readonly mutable: bool,
    public readonly property: Property | null
  ) {}
}

/** Graph node for Tarjan SCC / rec-group construction. */
class TypeGraphNode {
  index: i32 = -1;
  lowlink: i32 = -1;
  onStack: bool = false;
  depth: i32 = 0;
  constructor(
    public readonly key: string,
    public readonly isBareArray: bool,
    public readonly classInstance: Class | null,
    public readonly bareElemType: Type | null
  ) {}
}

/** Mutable state for Tarjan SCC traversal (avoids capturing closures for self-hosting). */
class TarjanState {
  nodesByKey: Map<string, TypeGraphNode> = new Map();
  stack: Array<TypeGraphNode> = new Array();
  sccs: Array<TypeGraphNode[]> = new Array();
  nextIndex: i32 = 0;
}

/** Cached declared signature entry. */
export class GCSignatureEntry {
  constructor(
    public readonly key: string,
    public readonly heapType: HeapTypeRef,
    public readonly parent: GCSignatureEntry | null,
    public readonly depth: i32,
    public readonly paramTypeRefs: TypeRef[],
    public readonly resultTypeRef: TypeRef
  ) {}
}

/** Field indices for core predefined structs. */
export namespace GCObjFields {
  export const ClassId: u32 = 0;
  export const Hash: u32 = 1;
  export const FirstUserField: u32 = 2;
}

export namespace GCFnFields {
  export const ClassId: u32 = 0;
  export const Hash: u32 = 1;
  export const Index: u32 = 2;
  export const Env: u32 = 3;
}

export namespace GCRefStaticArrayFields {
  export const ClassId: u32 = 0;
  export const Hash: u32 = 1;
  export const Data: u32 = 2;
}

export namespace GCArrayFields {
  export const ClassId: u32 = 0;
  export const Hash: u32 = 1;
  export const Data: u32 = 2;
  export const Length: u32 = 3;
}

export namespace GCMapFields {
  export const ClassId: u32 = 0;
  export const Hash: u32 = 1;
  export const Buckets: u32 = 2;
  export const BucketsMask: u32 = 3;
  export const Keys: u32 = 4;
  export const Values: u32 = 5;
  export const Hashes: u32 = 6;
  export const Next: u32 = 7;
  export const States: u32 = 8;
  export const EntriesCapacity: u32 = 9;
  export const EntriesOffset: u32 = 10;
  export const EntriesCount: u32 = 11;
}

export namespace GCSetFields {
  export const ClassId: u32 = 0;
  export const Hash: u32 = 1;
  export const Buckets: u32 = 2;
  export const BucketsMask: u32 = 3;
  export const Keys: u32 = 4;
  export const Hashes: u32 = 5;
  export const Next: u32 = 6;
  export const States: u32 = 7;
  export const EntriesCapacity: u32 = 8;
  export const EntriesOffset: u32 = 9;
  export const EntriesCount: u32 = 10;
}

export namespace GCViewDefaultFields {
  export const ClassId: u32 = 0;
  export const Hash: u32 = 1;
  export const Buffer: u32 = 2;
  export const ByteOffset: u32 = 3;
  export const ByteLength: u32 = 4;
}

export namespace GCViewNativeFields {
  export const ClassId: u32 = 0;
  export const Hash: u32 = 1;
  export const ElementOffset: u32 = 2;
  export const Length: u32 = 3;
  export const AlignLog2: u32 = 4;
  export const Data: u32 = 5;
}

/**
 * Manages all WasmGC physical heap types, rec groups, class field layouts,
 * leaf array brands, and declared signature-supertype chains for a Program.
 */
export class GCTypeSystem {
  program: Program;
  module: Module;

  private initialized: bool = false;

  // Core predefined heap types
  objHeapType: HeapTypeRef = 0;
  fnHeapType: HeapTypeRef = 0;
  stringHeapType: HeapTypeRef = 0;
  arrayBufferHeapType: HeapTypeRef = 0;

  // Predefined nullable TypeRefs
  objTypeRef: TypeRef = 0;
  fnTypeRef: TypeRef = 0;
  stringTypeRef: TypeRef = 0;
  arrayBufferTypeRef: TypeRef = 0;

  // Built-in bare primitive arrays (cached)
  private bareArraysByKey: Map<string, HeapTypeRef> = new Map();
  private bareArrayElemByKey: Map<string, Type> = new Map();

  // Branded numeric StaticArray<T> heap types, keyed by brandId
  private numericStaticArrays: Map<i32, HeapTypeRef> = new Map();
  private numericStaticArrayInfoByBrand: Map<i32, NumericPrefixInfo> = new Map();
  demandedNumericStaticArrayBrands: i32[] = [];

  // Class physical types & layouts
  private classHeapTypes: Map<Class, HeapTypeRef> = new Map();
  private classReadiness: Map<Class, ClassReadiness> = new Map();
  private classFields: Map<Class, GCStructField[]> = new Map();
  private classFieldIndices: Map<Class, Map<Property, u32>> = new Map();
  private classSubtypeDepth: Map<Class, i32> = new Map();

  // Signature registry (key -> GCSignatureEntry)
  private signaturesByKey: Map<string, GCSignatureEntry> = new Map();
  /** Telemetry: total generated declared signature types. */
  generatedSignatureCount: i32 = 0;
  /** Telemetry: maximum observed signature subtype depth. */
  maxSignatureDepth: i32 = 0;

  constructor(program: Program) {
    this.program = program;
    this.module = program.module;
  }

  /** Initializes predefined core GC heap types ($Obj, $Fn, $String, $ArrayBuffer). */
  ensureInitialized(): void {
    if (this.initialized) return;
    this.initialized = true;

    // 1. Build base rec group: $Obj (open) and $Fn <: $Obj (open)
    {
      let tb = binaryen._TypeBuilderCreate(2);
      // 0: $Obj = (sub (struct (field i32) (field (mut i32))))
      let objFields = allocPtrArray([TypeRef.I32, TypeRef.I32]);
      let objPacked = allocU32Array([PackedType.NotPacked, PackedType.NotPacked]);
      let objMuts = allocBoolArray([false, true]);
      binaryen._TypeBuilderSetStructType(tb, 0, objFields, objPacked, objMuts, 2);
      binaryen._TypeBuilderSetOpen(tb, 0);
      binaryen._free(objFields);
      binaryen._free(objPacked);
      binaryen._free(objMuts);

      let objTempHT = binaryen._TypeBuilderGetTempHeapType(tb, 0);

      // 1: $Fn = (sub $Obj (struct (field i32) (field (mut i32)) (field i32) (field (mut eqref))))
      let fnFields = allocPtrArray([TypeRef.I32, TypeRef.I32, TypeRef.I32, TypeRef.Eqref]);
      let fnPacked = allocU32Array([PackedType.NotPacked, PackedType.NotPacked, PackedType.NotPacked, PackedType.NotPacked]);
      let fnMuts = allocBoolArray([false, true, false, true]);
      binaryen._TypeBuilderSetStructType(tb, 1, fnFields, fnPacked, fnMuts, 4);
      binaryen._TypeBuilderSetSubType(tb, 1, objTempHT);
      binaryen._TypeBuilderSetOpen(tb, 1);
      binaryen._free(fnFields);
      binaryen._free(fnPacked);
      binaryen._free(fnMuts);

      binaryen._TypeBuilderCreateRecGroup(tb, 0, 2);
      let built = this.buildTypes(tb, 2);
      this.objHeapType = built[0];
      this.fnHeapType = built[1];
      this.objTypeRef = typeFromHeapType(this.objHeapType, true);
      this.fnTypeRef = typeFromHeapType(this.fnHeapType, true);

      this.module.setTypeName(this.objHeapType, "$Obj");
      this.module.setFieldName(this.objHeapType, GCObjFields.ClassId, "classId");
      this.module.setFieldName(this.objHeapType, GCObjFields.Hash, "hash");

      this.module.setTypeName(this.fnHeapType, "$Fn");
      this.module.setFieldName(this.fnHeapType, GCFnFields.ClassId, "classId");
      this.module.setFieldName(this.fnHeapType, GCFnFields.Hash, "hash");
      this.module.setFieldName(this.fnHeapType, GCFnFields.Index, "index");
      this.module.setFieldName(this.fnHeapType, GCFnFields.Env, "env");
    }

    // 2. Canonical unbranded $String = (array (mut i16)) (compatible with wasm:js-string)
    {
      let tb = binaryen._TypeBuilderCreate(1);
      binaryen._TypeBuilderSetArrayType(tb, 0, TypeRef.I32, PackedType.I16, true);
      let built = this.buildTypes(tb, 1);
      this.stringHeapType = built[0];
      this.stringTypeRef = typeFromHeapType(this.stringHeapType, true);
      this.module.setTypeName(this.stringHeapType, "$String");
    }

    // 3. Branded $ArrayBuffer = brand #1 (array (mut i8))
    {
      this.arrayBufferHeapType = this.buildBrandedArray(1, TypeRef.I32, PackedType.I8, "$ArrayBuffer");
      this.arrayBufferTypeRef = typeFromHeapType(this.arrayBufferHeapType, true);
    }
  }

  /** Executes TypeBuilderBuildAndDispose and returns the built HeapTypeRefs. */
  private buildTypes(tb: binaryen.TypeBuilderRef, count: i32): HeapTypeRef[] {
    let out = binaryen._malloc(max(4 * count, 8));
    let ok = binaryen._TypeBuilderBuildAndDispose(tb, out, out, out + 4);
    if (!ok) {
      let errIdx = binaryen.__i32_load(out);
      let errReason = binaryen.__i32_load(out + 4);
      binaryen._free(out);
      this.program.error(
        DiagnosticCode.Operation_0_is_not_supported_for_managed_WasmGC_type_1,
        null,
        `TypeBuilder(${TypeBuilderErrorReason.toString(errReason)})`,
        `index ${errIdx}`
      );
      let fallback = new Array<HeapTypeRef>(count);
      for (let i = 0; i < count; ++i) unchecked(fallback[i] = this.objHeapType);
      return fallback;
    }
    let result = new Array<HeapTypeRef>(count);
    for (let i = 0; i < count; ++i) {
      unchecked(result[i] = <HeapTypeRef>(binaryen.__i32_load(out + 4 * i) >>> 0));
    }
    binaryen._free(out);
    return result;
  }

  /**
   * Builds a structurally branded mutable array type in its own rec group.
   * Uses a 5-field binary pattern of i32/i64 on a never-instantiated marker
   * struct inside the rec group, guaranteeing nominal disjointness for up to
   * 31 distinct leaf array brands under WasmGC isorecursive equivalence.
   */
  private buildBrandedArray(
    brandId: i32,
    elemTypeRef: TypeRef,
    packedType: PackedType,
    name: string
  ): HeapTypeRef {
    if (brandId < 1 || brandId >= 32) {
      this.program.error(
        DiagnosticCode.Operation_0_is_not_supported_for_managed_WasmGC_type_1,
        null,
        "leaf array brand (max 31 brands)",
        name
      );
      brandId = 31;
    }
    let tb = binaryen._TypeBuilderCreate(2);
    let tagFields = new Array<TypeRef>(5);
    let tagPacked = new Array<u32>(5);
    let tagMuts = new Array<bool>(5);
    for (let bit = 0; bit < 5; ++bit) {
      unchecked(tagFields[bit] = (brandId & (1 << bit)) != 0 ? TypeRef.I64 : TypeRef.I32);
      unchecked(tagPacked[bit] = PackedType.NotPacked);
      unchecked(tagMuts[bit] = false);
    }
    let fPtr = allocPtrArray(tagFields);
    let pPtr = allocU32Array(tagPacked);
    let mPtr = allocBoolArray(tagMuts);
    binaryen._TypeBuilderSetStructType(tb, 0, fPtr, pPtr, mPtr, 5);
    binaryen._free(fPtr);
    binaryen._free(pPtr);
    binaryen._free(mPtr);

    binaryen._TypeBuilderSetArrayType(tb, 1, elemTypeRef, packedType, true);
    binaryen._TypeBuilderCreateRecGroup(tb, 0, 2);

    let built = this.buildTypes(tb, 2);
    let arrHT = built[1];
    this.module.setTypeName(built[0], `${name}$brand`);
    this.module.setTypeName(arrHT, name);
    return arrHT;
  }

  /** Classifies a source Class into its WasmGC physical category. */
  classifyClass(clazz: Class): GCClassKind {
    if (clazz.hasDecorator(DecoratorFlags.Unmanaged)) {
      return GCClassKind.Unmanaged;
    }
    if (clazz.kind == ElementKind.Interface) {
      return GCClassKind.Interface;
    }
    let program = this.program;
    let proto = clazz.prototype;
    let internalName = proto.internalName;
    if (internalName == "~lib/object/Object") return GCClassKind.Object;
    if (internalName == "~lib/string/String") return GCClassKind.String;
    if (internalName == "~lib/arraybuffer/ArrayBuffer") return GCClassKind.ArrayBuffer;
    if (internalName == "~lib/arraybuffer/ArrayBufferView") return GCClassKind.ArrayBufferView;
    if (internalName == "~lib/dataview/DataView") return GCClassKind.DataView;
    if (internalName == "~lib/function/Function") return GCClassKind.FunctionWrapper;
    if (internalName == "~lib/array/Array") return GCClassKind.Array;
    if (internalName == "~lib/map/Map") return GCClassKind.Map;
    if (internalName == "~lib/set/Set") return GCClassKind.Set;
    if (internalName == "~lib/staticarray/StaticArray") {
      let typeArgs = assert(clazz.typeArguments);
      assert(typeArgs.length == 1);
      let elemType = unchecked(typeArgs[0]);
      if (elemType.isReference) {
        return GCClassKind.ReferenceStaticArray;
      }
      return GCClassKind.NumericStaticArray;
    }
    if (this.isTypedArrayClass(clazz)) {
      return GCClassKind.TypedArray;
    }
    if (program.wrapperClasses.has(clazz.type)) {
      return GCClassKind.Struct;
    }
    return GCClassKind.Struct;
  }

  /** Tests if a class is one of the standard TypedArray classes. */
  isTypedArrayClass(clazz: Class): bool {
    let name = clazz.prototype.internalName;
    return (
      name == "~lib/typedarray/Int8Array" ||
      name == "~lib/typedarray/Uint8Array" ||
      name == "~lib/typedarray/Uint8ClampedArray" ||
      name == "~lib/typedarray/Int16Array" ||
      name == "~lib/typedarray/Uint16Array" ||
      name == "~lib/typedarray/Int32Array" ||
      name == "~lib/typedarray/Uint32Array" ||
      name == "~lib/typedarray/Int64Array" ||
      name == "~lib/typedarray/Uint64Array" ||
      name == "~lib/typedarray/Float32Array" ||
      name == "~lib/typedarray/Float64Array"
    );
  }

  /** Gets the element Type for a standard TypedArray class. */
  getTypedArrayElementType(clazz: Class): Type {
    let name = clazz.prototype.internalName;
    if (name == "~lib/typedarray/Int8Array") return Type.i8;
    if (name == "~lib/typedarray/Uint8Array") return Type.u8;
    if (name == "~lib/typedarray/Uint8ClampedArray") return Type.u8;
    if (name == "~lib/typedarray/Int16Array") return Type.i16;
    if (name == "~lib/typedarray/Uint16Array") return Type.u16;
    if (name == "~lib/typedarray/Int32Array") return Type.i32;
    if (name == "~lib/typedarray/Uint32Array") return Type.u32;
    if (name == "~lib/typedarray/Int64Array") return Type.i64;
    if (name == "~lib/typedarray/Uint64Array") return Type.u64;
    if (name == "~lib/typedarray/Float32Array") return Type.f32;
    if (name == "~lib/typedarray/Float64Array") return Type.f64;
    assert(false);
    return Type.u8;
  }

  /** Returns the centralized numeric-prefix codec descriptor for a non-reference element type. */
  getNumericPrefixInfo(elemType: Type): NumericPrefixInfo {
    switch (elemType.kind) {
      case TypeKind.Bool:
        return new NumericPrefixInfo(2, 4, TypeRef.I32, PackedType.I8, false, NumericPrefixCodec.I8x4, "$StaticArray_bool");
      case TypeKind.I8:
        return new NumericPrefixInfo(3, 4, TypeRef.I32, PackedType.I8, true, NumericPrefixCodec.I8x4, "$StaticArray_i8");
      case TypeKind.U8:
        return new NumericPrefixInfo(4, 4, TypeRef.I32, PackedType.I8, false, NumericPrefixCodec.I8x4, "$StaticArray_u8");
      case TypeKind.I16:
        return new NumericPrefixInfo(5, 2, TypeRef.I32, PackedType.I16, true, NumericPrefixCodec.I16x2, "$StaticArray_i16");
      case TypeKind.U16:
        return new NumericPrefixInfo(6, 2, TypeRef.I32, PackedType.I16, false, NumericPrefixCodec.I16x2, "$StaticArray_u16");
      case TypeKind.I32:
        return new NumericPrefixInfo(7, 1, TypeRef.I32, PackedType.NotPacked, true, NumericPrefixCodec.I32, "$StaticArray_i32");
      case TypeKind.U32:
        return new NumericPrefixInfo(8, 1, TypeRef.I32, PackedType.NotPacked, false, NumericPrefixCodec.I32, "$StaticArray_u32");
      case TypeKind.Isize:
        return elemType.size == 64
          ? new NumericPrefixInfo(9, 1, TypeRef.I64, PackedType.NotPacked, true, NumericPrefixCodec.I64, "$StaticArray_isize64")
          : new NumericPrefixInfo(10, 1, TypeRef.I32, PackedType.NotPacked, true, NumericPrefixCodec.I32, "$StaticArray_isize32");
      case TypeKind.Usize:
        return elemType.size == 64
          ? new NumericPrefixInfo(11, 1, TypeRef.I64, PackedType.NotPacked, false, NumericPrefixCodec.I64, "$StaticArray_usize64")
          : new NumericPrefixInfo(12, 1, TypeRef.I32, PackedType.NotPacked, false, NumericPrefixCodec.I32, "$StaticArray_usize32");
      case TypeKind.I64:
        return new NumericPrefixInfo(13, 1, TypeRef.I64, PackedType.NotPacked, true, NumericPrefixCodec.I64, "$StaticArray_i64");
      case TypeKind.U64:
        return new NumericPrefixInfo(14, 1, TypeRef.I64, PackedType.NotPacked, false, NumericPrefixCodec.I64, "$StaticArray_u64");
      case TypeKind.F32:
        return new NumericPrefixInfo(15, 1, TypeRef.F32, PackedType.NotPacked, true, NumericPrefixCodec.F32, "$StaticArray_f32");
      case TypeKind.F64:
        return new NumericPrefixInfo(16, 1, TypeRef.F64, PackedType.NotPacked, true, NumericPrefixCodec.F64, "$StaticArray_f64");
      case TypeKind.V128:
        return new NumericPrefixInfo(17, 1, TypeRef.V128, PackedType.NotPacked, false, NumericPrefixCodec.V128, "$StaticArray_v128");
      default:
        this.program.error(
          DiagnosticCode.Operation_0_is_not_supported_for_managed_WasmGC_type_1,
          null,
          "numeric StaticArray element type",
          elemType.toString()
        );
        return new NumericPrefixInfo(7, 1, TypeRef.I32, PackedType.NotPacked, true, NumericPrefixCodec.I32, "$StaticArray_i32");
    }
  }

  /** Gets or builds the branded heap type for a numeric `StaticArray<T>`. */
  getNumericStaticArrayHeapType(elemType: Type): HeapTypeRef {
    this.ensureInitialized();
    let info = this.getNumericPrefixInfo(elemType);
    if (this.numericStaticArrays.has(info.brandId)) {
      return assert(this.numericStaticArrays.get(info.brandId));
    }
    let ht = this.buildBrandedArray(info.brandId, info.elementTypeRef, info.packedType, info.name);
    this.numericStaticArrays.set(info.brandId, ht);
    this.numericStaticArrayInfoByBrand.set(info.brandId, info);
    this.demandedNumericStaticArrayBrands.push(info.brandId);
    return ht;
  }

  /** Gets the cached NumericPrefixInfo by brand ID. */
  getNumericStaticArrayInfoByBrand(brandId: i32): NumericPrefixInfo {
    return assert(this.numericStaticArrayInfoByBrand.get(brandId));
  }

  /** Gets the cached HeapTypeRef by brand ID. */
  getNumericStaticArrayHeapTypeByBrand(brandId: i32): HeapTypeRef {
    return assert(this.numericStaticArrays.get(brandId));
  }

  /** Computes the canonical key for a bare internal payload array of `elemType`. */
  getBareArrayKey(elemType: Type): string {
    if (elemType.isManaged) {
      let clazz = elemType.getClass();
      if (clazz) {
        let kind = this.classifyClass(clazz);
        if (kind == GCClassKind.Object) return "bare:eqref";
        if (kind == GCClassKind.Interface) return "bare:$Obj";
        if (kind == GCClassKind.FunctionWrapper) return "bare:$Fn";
        if (kind == GCClassKind.String) return "bare:$String";
        if (kind == GCClassKind.ArrayBuffer) return "bare:$ArrayBuffer";
        if (kind == GCClassKind.NumericStaticArray) {
          let info = this.getNumericPrefixInfo(unchecked(clazz.typeArguments![0]));
          return `bare:${info.name}`;
        }
        return `bare:class:${clazz.internalName}`;
      }
      if (elemType.isFunction) return "bare:$Fn";
    }
    if (elemType.isExternalReference) {
      // Backing container arrays store nullable external refs so array.new_default and slot clearing are valid.
      return `bare:ext:${elemType.kind}`;
    }
    switch (elemType.kind) {
      case TypeKind.Bool:
      case TypeKind.I8:
      case TypeKind.U8: return "bare:i8";
      case TypeKind.I16:
      case TypeKind.U16:
        // Invariant: bare `(array (mut i16))` is structurally identical to `$String`
        // (canonical for `wasm:js-string`), so bare internal payloads MUST NEVER be
        // exposed as source `Object`/`eqref` where `ref.test $String` could match them.
        return "bare:i16";
      case TypeKind.I32:
      case TypeKind.U32: return "bare:i32";
      case TypeKind.Isize:
      case TypeKind.Usize: return elemType.size == 64 ? "bare:i64" : "bare:i32";
      case TypeKind.I64:
      case TypeKind.U64: return "bare:i64";
      case TypeKind.F32: return "bare:f32";
      case TypeKind.F64: return "bare:f64";
      case TypeKind.V128: return "bare:v128";
      default:
        this.program.error(
          DiagnosticCode.Operation_0_is_not_supported_for_managed_WasmGC_type_1,
          null,
          "bare array element type",
          elemType.toString()
        );
        return "bare:i32";
    }
  }

  /** Gets or builds a bare internal `(array (mut phys(elemType)))` heap type. */
  getBareArrayHeapType(elemType: Type): HeapTypeRef {
    this.ensureInitialized();
    let key = this.getBareArrayKey(elemType);
    if (this.bareArraysByKey.has(key)) {
      return assert(this.bareArraysByKey.get(key));
    }
    this.bareArrayElemByKey.set(key, elemType);
    this.buildSubgraph(new TypeGraphNode(key, true, null, elemType));
    return assert(this.bareArraysByKey.get(key));
  }

  /** Gets the nullable TypeRef of an already-built bare array by its key. */
  getBareArrayTypeRefByKey(key: string): TypeRef {
    return typeFromHeapType(assert(this.bareArraysByKey.get(key)), true);
  }

  /** Converts any managed AssemblyScript Type to its physical WasmGC nullable TypeRef. */
  getTypeRef(type: Type): TypeRef {
    this.ensureInitialized();
    assert(type.isManaged);
    let clazz = type.getClass();
    if (clazz) {
      let kind = this.classifyClass(clazz);
      switch (kind) {
        case GCClassKind.Object: return TypeRef.Eqref;
        case GCClassKind.Interface: return this.objTypeRef;
        case GCClassKind.String: return this.stringTypeRef;
        case GCClassKind.ArrayBuffer: return this.arrayBufferTypeRef;
        case GCClassKind.FunctionWrapper: return this.fnTypeRef;
        case GCClassKind.NumericStaticArray: {
          let elemType = unchecked(clazz.typeArguments![0]);
          return typeFromHeapType(this.getNumericStaticArrayHeapType(elemType), true);
        }
        case GCClassKind.Unmanaged: {
          return this.program.options.sizeTypeRef;
        }
        default: {
          return typeFromHeapType(this.getClassHeapType(clazz), true);
        }
      }
    }
    // Function signature values always use the single common $Fn physical carrier
    assert(type.isFunction);
    return this.fnTypeRef;
  }

  /** Returns the physical non-nullable TypeRef for `ref.test` / `ref.cast` on a managed Type. */
  getNonNullTypeRef(type: Type): TypeRef {
    let nullableRef = this.getTypeRef(type);
    return typeFromHeapType(typeGetHeapType(nullableRef), false);
  }

  /** Gets or builds the concrete WasmGC HeapTypeRef for a class. */
  getClassHeapType(clazz: Class): HeapTypeRef {
    this.ensureInitialized();
    let kind = this.classifyClass(clazz);
    switch (kind) {
      case GCClassKind.Object: return HeapTypeRef.Eq;
      case GCClassKind.Interface: return this.objHeapType;
      case GCClassKind.String: return this.stringHeapType;
      case GCClassKind.ArrayBuffer: return this.arrayBufferHeapType;
      case GCClassKind.FunctionWrapper: return this.fnHeapType;
      case GCClassKind.NumericStaticArray: {
        return this.getNumericStaticArrayHeapType(unchecked(clazz.typeArguments![0]));
      }
      case GCClassKind.Unmanaged: {
        this.program.error(
          DiagnosticCode.Operation_0_is_not_supported_for_managed_WasmGC_type_1,
          clazz.declaration.range,
          "GC heap type",
          clazz.internalName
        );
        return this.objHeapType;
      }
      default: break;
    }
    if (this.classHeapTypes.has(clazz)) {
      return assert(this.classHeapTypes.get(clazz));
    }
    this.buildSubgraph(new TypeGraphNode(`class:${clazz.internalName}`, false, clazz, null));
    return assert(this.classHeapTypes.get(clazz));
  }

  /** Returns the physical struct field index for a field Property on its class. */
  getFieldIndex(clazz: Class, property: Property): u32 {
    this.getClassHeapType(clazz);
    let fieldMap = this.classFieldIndices.get(clazz);
    if (fieldMap && fieldMap.has(property)) {
      return assert(fieldMap.get(property));
    }
    // Check base classes (inherited property shares the exact same field index)
    let cur = clazz.base;
    while (cur) {
      let curMap = this.classFieldIndices.get(cur);
      if (curMap && curMap.has(property)) {
        return assert(curMap.get(property));
      }
      cur = cur.base;
    }
    // Match by name on user class field descriptors if bound to subtype property instance
    let fields = this.classFields.get(clazz);
    if (fields) {
      for (let i: i32 = GCObjFields.FirstUserField, k = fields.length; i < k; ++i) {
        if (unchecked(fields[i]).name == property.name) {
          return <u32>i;
        }
      }
    }
    this.program.error(
      DiagnosticCode.Operation_0_is_not_supported_for_managed_WasmGC_type_1,
      property.declaration.range,
      `field access '${property.name}'`,
      clazz.internalName
    );
    return GCObjFields.ClassId;
  }

  /** Returns the ordered struct field descriptors for a built struct class. */
  getStructFields(clazz: Class): GCStructField[] {
    this.getClassHeapType(clazz);
    return assert(this.classFields.get(clazz));
  }

  /** Returns the WasmGC supertype Class (skipping `Object`, which maps to `$Obj`), or null if direct `$Obj` subtype. */
  getPhysicalBaseClass(clazz: Class): Class | null {
    let base = clazz.base;
    while (base) {
      let baseKind = this.classifyClass(base);
      if (baseKind == GCClassKind.Object) return null;
      return base;
    }
    return null;
  }

  /** Computes the ordered field list for a struct class (including inherited fields). */
  private computeClassFields(clazz: Class): GCStructField[] {
    let existing = this.classFields.get(clazz);
    if (existing) return existing;

    let kind = this.classifyClass(clazz);
    let fields = new Array<GCStructField>();
    let fieldMap = new Map<Property, u32>();

    // Header from $Obj
    fields.push(new GCStructField("classId", null, null, TypeRef.I32, PackedType.NotPacked, false, null));
    fields.push(new GCStructField("hash", null, null, TypeRef.I32, PackedType.NotPacked, true, null));

    if (kind == GCClassKind.ReferenceStaticArray) {
      let elemType = unchecked(clazz.typeArguments![0]);
      let bareKey = this.getBareArrayKey(elemType);
      this.bareArrayElemByKey.set(bareKey, elemType);
      fields.push(new GCStructField("data", null, bareKey, 0, PackedType.NotPacked, true, null));
    } else if (kind == GCClassKind.Array) {
      let elemType = unchecked(clazz.typeArguments![0]);
      let bareKey = this.getBareArrayKey(elemType);
      this.bareArrayElemByKey.set(bareKey, elemType);
      fields.push(new GCStructField("data", null, bareKey, 0, PackedType.NotPacked, true, null));
      fields.push(new GCStructField("length_", Type.i32, null, TypeRef.I32, PackedType.NotPacked, true, null));
    } else if (kind == GCClassKind.Map) {
      let keyType = unchecked(clazz.typeArguments![0]);
      let valType = unchecked(clazz.typeArguments![1]);
      let i32ArrKey = this.getBareArrayKey(Type.i32);
      let i8ArrKey = this.getBareArrayKey(Type.u8);
      let keyArrKey = this.getBareArrayKey(keyType);
      let valArrKey = this.getBareArrayKey(valType);
      this.bareArrayElemByKey.set(i32ArrKey, Type.i32);
      this.bareArrayElemByKey.set(i8ArrKey, Type.u8);
      this.bareArrayElemByKey.set(keyArrKey, keyType);
      this.bareArrayElemByKey.set(valArrKey, valType);
      fields.push(new GCStructField("buckets", null, i32ArrKey, 0, PackedType.NotPacked, true, null));
      fields.push(new GCStructField("bucketsMask", Type.u32, null, TypeRef.I32, PackedType.NotPacked, true, null));
      fields.push(new GCStructField("keys", null, keyArrKey, 0, PackedType.NotPacked, true, null));
      fields.push(new GCStructField("values", null, valArrKey, 0, PackedType.NotPacked, true, null));
      fields.push(new GCStructField("hashes", null, i32ArrKey, 0, PackedType.NotPacked, true, null));
      fields.push(new GCStructField("next", null, i32ArrKey, 0, PackedType.NotPacked, true, null));
      fields.push(new GCStructField("states", null, i8ArrKey, 0, PackedType.NotPacked, true, null));
      fields.push(new GCStructField("entriesCapacity", Type.i32, null, TypeRef.I32, PackedType.NotPacked, true, null));
      fields.push(new GCStructField("entriesOffset", Type.i32, null, TypeRef.I32, PackedType.NotPacked, true, null));
      fields.push(new GCStructField("entriesCount", Type.i32, null, TypeRef.I32, PackedType.NotPacked, true, null));
    } else if (kind == GCClassKind.Set) {
      let keyType = unchecked(clazz.typeArguments![0]);
      let i32ArrKey = this.getBareArrayKey(Type.i32);
      let i8ArrKey = this.getBareArrayKey(Type.u8);
      let keyArrKey = this.getBareArrayKey(keyType);
      this.bareArrayElemByKey.set(i32ArrKey, Type.i32);
      this.bareArrayElemByKey.set(i8ArrKey, Type.u8);
      this.bareArrayElemByKey.set(keyArrKey, keyType);
      fields.push(new GCStructField("buckets", null, i32ArrKey, 0, PackedType.NotPacked, true, null));
      fields.push(new GCStructField("bucketsMask", Type.u32, null, TypeRef.I32, PackedType.NotPacked, true, null));
      fields.push(new GCStructField("keys", null, keyArrKey, 0, PackedType.NotPacked, true, null));
      fields.push(new GCStructField("hashes", null, i32ArrKey, 0, PackedType.NotPacked, true, null));
      fields.push(new GCStructField("next", null, i32ArrKey, 0, PackedType.NotPacked, true, null));
      fields.push(new GCStructField("states", null, i8ArrKey, 0, PackedType.NotPacked, true, null));
      fields.push(new GCStructField("entriesCapacity", Type.i32, null, TypeRef.I32, PackedType.NotPacked, true, null));
      fields.push(new GCStructField("entriesOffset", Type.i32, null, TypeRef.I32, PackedType.NotPacked, true, null));
      fields.push(new GCStructField("entriesCount", Type.i32, null, TypeRef.I32, PackedType.NotPacked, true, null));
    } else if (kind == GCClassKind.ArrayBufferView && this.program.options.typedArrays == TypedArrayProfile.Native) {
      // Under --typedArrays native, ArrayBufferView stores shared view metadata
      // (elementOffset, length, alignLog2) so polymorphic ArrayBufferView#byteLength /
      // byteOffset work without virtual dispatch, while each TypedArray appends its typed `data`.
      fields.push(new GCStructField("elementOffset", Type.i32, null, TypeRef.I32, PackedType.NotPacked, true, null));
      fields.push(new GCStructField("length", Type.i32, null, TypeRef.I32, PackedType.NotPacked, true, null));
      fields.push(new GCStructField("alignLog2", Type.i32, null, TypeRef.I32, PackedType.NotPacked, true, null));
    } else if (kind == GCClassKind.ArrayBufferView || kind == GCClassKind.DataView || (kind == GCClassKind.TypedArray && this.program.options.typedArrays == TypedArrayProfile.Default)) {
      fields.push(new GCStructField("buffer", null, null, this.arrayBufferTypeRef, PackedType.NotPacked, true, null));
      fields.push(new GCStructField("byteOffset", Type.i32, null, TypeRef.I32, PackedType.NotPacked, true, null));
      fields.push(new GCStructField("byteLength", Type.i32, null, TypeRef.I32, PackedType.NotPacked, true, null));
    } else if (kind == GCClassKind.TypedArray && this.program.options.typedArrays == TypedArrayProfile.Native) {
      let elemType = this.getTypedArrayElementType(clazz);
      let bareKey = this.getBareArrayKey(elemType);
      this.bareArrayElemByKey.set(bareKey, elemType);
      fields.push(new GCStructField("elementOffset", Type.i32, null, TypeRef.I32, PackedType.NotPacked, true, null));
      fields.push(new GCStructField("length", Type.i32, null, TypeRef.I32, PackedType.NotPacked, true, null));
      fields.push(new GCStructField("alignLog2", Type.i32, null, TypeRef.I32, PackedType.NotPacked, true, null));
      fields.push(new GCStructField("data", null, bareKey, 0, PackedType.NotPacked, true, null));
    } else {
      // Ordinary user/stdlib struct class: inherit base fields first, then own fields
      let base = this.getPhysicalBaseClass(clazz);
      if (base) {
        let baseFields = this.computeClassFields(base);
        for (let i = 2, k = baseFields.length; i < k; ++i) {
          let bf = unchecked(baseFields[i]);
          let idx = <u32>fields.length;
          fields.push(bf);
          let bfProp = bf.property;
          if (bfProp) fieldMap.set(bfProp, idx);
        }
      }
      // Collect own fields in deterministic order (by memoryOffset / declaration order)
      let ownProps = new Array<Property>();
      let members = clazz.members;
      if (members) {
        for (let _values = Map_values(members), i = 0, k = _values.length; i < k; ++i) {
          let member = unchecked(_values[i]);
          if (member.kind != ElementKind.PropertyPrototype) continue;
          let prop = (<PropertyPrototype>member).instance;
          if (!prop || !prop.isField) continue;
          if (prop.getBoundClassOrInterface() != clazz) continue;
          // Skip fields already inherited (redeclared with identical type)
          let alreadyInherited = false;
          for (let j = 2, m = fields.length; j < m; ++j) {
            if (unchecked(fields[j]).name == prop.name) {
              fieldMap.set(prop, <u32>j);
              alreadyInherited = true;
              break;
            }
          }
          if (!alreadyInherited) {
            ownProps.push(prop);
          }
        }
      }
      for (let i = 0, k = ownProps.length; i < k; ++i) {
        let prop = unchecked(ownProps[i]);
        let idx = <u32>fields.length;
        fieldMap.set(prop, idx);
        fields.push(new GCStructField(
          prop.name,
          prop.type,
          null,
          0,
          determinePackedType(prop.type),
          true, // mutable initially to support AS constructor initialization
          prop
        ));
      }
    }

    this.classFields.set(clazz, fields);
    this.classFieldIndices.set(clazz, fieldMap);
    return fields;
  }

  /** Computes the inheritance depth of a class (relative to $Obj at depth 0). */
  private getClassDepth(clazz: Class): i32 {
    if (this.classSubtypeDepth.has(clazz)) {
      return assert(this.classSubtypeDepth.get(clazz));
    }
    let base = this.getPhysicalBaseClass(clazz);
    let depth = base ? this.getClassDepth(base) + 1 : 1; // $Obj is 0, direct subclasses are 1
    this.classSubtypeDepth.set(clazz, depth);
    return depth;
  }

  /** Returns whether a TypeGraphNode has already been built. */
  private isNodeBuilt(node: TypeGraphNode): bool {
    if (node.isBareArray) {
      return this.bareArraysByKey.has(node.key);
    }
    return this.classHeapTypes.has(assert(node.classInstance));
  }

  private addClassDep(
    depClass: Class,
    nodesByKey: Map<string, TypeGraphNode>,
    deps: Array<TypeGraphNode>
  ): void {
    let kind = this.classifyClass(depClass);
    if (
      kind == GCClassKind.Object ||
      kind == GCClassKind.Interface ||
      kind == GCClassKind.String ||
      kind == GCClassKind.ArrayBuffer ||
      kind == GCClassKind.FunctionWrapper ||
      kind == GCClassKind.Unmanaged
    ) {
      return;
    }
    if (kind == GCClassKind.NumericStaticArray) {
      // Branded numeric array is built immediately and cannot cycle
      this.getNumericStaticArrayHeapType(unchecked(depClass.typeArguments![0]));
      return;
    }
    if (this.classHeapTypes.has(depClass)) return;
    let key = `class:${depClass.internalName}`;
    let depNode = nodesByKey.get(key);
    if (!depNode) {
      depNode = new TypeGraphNode(key, false, depClass, null);
      nodesByKey.set(key, depNode);
    }
    deps.push(depNode);
  }

  private addBareDep(
    bareKey: string,
    elemType: Type,
    nodesByKey: Map<string, TypeGraphNode>,
    deps: Array<TypeGraphNode>
  ): void {
    if (this.bareArraysByKey.has(bareKey)) return;
    let depNode = nodesByKey.get(bareKey);
    if (!depNode) {
      depNode = new TypeGraphNode(bareKey, true, null, elemType);
      nodesByKey.set(bareKey, depNode);
    }
    deps.push(depNode);
  }

  /** Collects direct unbuilt physical dependencies of a TypeGraphNode. */
  private collectNodeDeps(node: TypeGraphNode, nodesByKey: Map<string, TypeGraphNode>): TypeGraphNode[] {
    let deps = new Array<TypeGraphNode>();

    if (node.isBareArray) {
      let elemType = assert(node.bareElemType);
      if (elemType.isManaged) {
        let depClass = elemType.getClass();
        if (depClass) this.addClassDep(depClass, nodesByKey, deps);
      }
      return deps;
    }

    let clazz = assert(node.classInstance);
    this.classReadiness.set(clazz, ClassReadiness.Requested);

    // Ensure class layout is complete (not stuck in resolver pending set)
    if (this.program.resolver.isClassPending(clazz)) {
      this.classReadiness.set(clazz, ClassReadiness.WaitingForCompleteLayout);
      this.program.resolver.finishPendingClass(clazz);
    }

    let base = this.getPhysicalBaseClass(clazz);
    if (base) this.addClassDep(base, nodesByKey, deps);

    let fields = this.computeClassFields(clazz);
    for (let i = 2, k = fields.length; i < k; ++i) {
      let field = unchecked(fields[i]);
      let bareKey = field.bareArrayKey;
      let fieldType = field.fieldType;
      if (bareKey != null) {
        let elemType = assert(this.bareArrayElemByKey.get(bareKey));
        this.addBareDep(bareKey, elemType, nodesByKey, deps);
      } else if (fieldType != null && fieldType.isManaged) {
        let depClass = fieldType.getClass();
        if (depClass) this.addClassDep(depClass, nodesByKey, deps);
      }
    }
    return deps;
  }

  private strongConnect(v: TypeGraphNode, state: TarjanState): void {
    v.index = state.nextIndex;
    v.lowlink = state.nextIndex;
    state.nextIndex++;
    state.stack.push(v);
    v.onStack = true;

    let deps = this.collectNodeDeps(v, state.nodesByKey);
    for (let i = 0, k = deps.length; i < k; ++i) {
      let w = unchecked(deps[i]);
      if (this.isNodeBuilt(w)) continue;
      if (w.index == -1) {
        this.strongConnect(w, state);
        if (w.lowlink < v.lowlink) v.lowlink = w.lowlink;
      } else if (w.onStack) {
        if (w.index < v.lowlink) v.lowlink = w.index;
      }
    }

    if (v.lowlink == v.index) {
      let scc = new Array<TypeGraphNode>();
      while (true) {
        let w = assert(state.stack.pop());
        w.onStack = false;
        scc.push(w);
        if (w == v) break;
      }
      state.sccs.push(scc);
    }
  }

  /**
   * Computes Tarjan SCCs over all unbuilt physical dependencies reachable from `root`
   * and builds each SCC deterministically as a WasmGC rec group (supertypes before subtypes).
   */
  private buildSubgraph(root: TypeGraphNode): void {
    let state = new TarjanState();
    state.nodesByKey.set(root.key, root);

    this.strongConnect(root, state);

    // Tarjan produces SCCs in reverse topological order (dependencies first!),
    // which is the exact build order we need.
    let sccs = state.sccs;
    for (let s = 0, ns = sccs.length; s < ns; ++s) {
      let scc = unchecked(sccs[s]);
      this.buildSCCRecGroup(scc);
    }
  }

  private resolveTypeRefInBuilder(
    type: Type,
    tb: binaryen.TypeBuilderRef,
    tempByKey: Map<string, HeapTypeRef>
  ): TypeRef {
    if (type.isManaged) {
      let clazz = type.getClass();
      if (clazz) {
        let kind = this.classifyClass(clazz);
        if (kind == GCClassKind.Object) return TypeRef.Eqref;
        if (kind == GCClassKind.Interface) return this.objTypeRef;
        if (kind == GCClassKind.String) return this.stringTypeRef;
        if (kind == GCClassKind.ArrayBuffer) return this.arrayBufferTypeRef;
        if (kind == GCClassKind.FunctionWrapper) return this.fnTypeRef;
        if (kind == GCClassKind.NumericStaticArray) {
          return typeFromHeapType(this.getNumericStaticArrayHeapType(unchecked(clazz.typeArguments![0])), true);
        }
        let key = `class:${clazz.internalName}`;
        if (tempByKey.has(key)) {
          return binaryen._TypeBuilderGetTempRefType(tb, assert(tempByKey.get(key)), true);
        }
        return typeFromHeapType(assert(this.classHeapTypes.get(clazz)), true);
      }
      // Function value -> $Fn
      return this.fnTypeRef;
    }
    if (type.isExternalReference) {
      return type.asNullable().toRef();
    }
    return type.toRef();
  }

  private resolveBareArrayRefInBuilder(
    bareKey: string,
    tb: binaryen.TypeBuilderRef,
    tempByKey: Map<string, HeapTypeRef>
  ): TypeRef {
    if (tempByKey.has(bareKey)) {
      return binaryen._TypeBuilderGetTempRefType(tb, assert(tempByKey.get(bareKey)), true);
    }
    return typeFromHeapType(assert(this.bareArraysByKey.get(bareKey)), true);
  }

  /** Builds one SCC as a single WasmGC rec group with supertypes strictly before subtypes. */
  private buildSCCRecGroup(scc: TypeGraphNode[]): void {
    let n = scc.length;
    if (n == 0) return;

    // Precompute depths and sort deterministically: bare arrays first (no supertype),
    // then classes by ascending inheritance depth, then lexicographically by key.
    for (let i = 0; i < n; ++i) {
      let node = unchecked(scc[i]);
      node.depth = node.isBareArray ? 0 : this.getClassDepth(assert(node.classInstance));
    }
    scc.sort((a: TypeGraphNode, b: TypeGraphNode): i32 => {
      if (a.depth != b.depth) return a.depth - b.depth;
      return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
    });

    // Check subtype depth limit before building
    for (let i = 0; i < n; ++i) {
      let node = unchecked(scc[i]);
      if (!node.isBareArray) {
        let clazz = assert(node.classInstance);
        let depth = node.depth;
        if (depth > WASMGC_MAX_SUBTYPE_DEPTH) {
          this.program.error(
            DiagnosticCode.WasmGC_subtype_depth_limit_0_exceeded_for_1,
            clazz.declaration.range,
            WASMGC_MAX_SUBTYPE_DEPTH.toString(),
            clazz.internalName
          );
        }
        this.classReadiness.set(clazz, ClassReadiness.Building);
      }
    }

    let tb = binaryen._TypeBuilderCreate(<u32>n);
    let tempByKey = new Map<string, HeapTypeRef>();
    for (let i = 0; i < n; ++i) {
      let node = unchecked(scc[i]);
      tempByKey.set(node.key, binaryen._TypeBuilderGetTempHeapType(tb, <u32>i));
    }

    for (let i = 0; i < n; ++i) {
      let node = unchecked(scc[i]);
      if (node.isBareArray) {
        let elemType = assert(node.bareElemType);
        let elemRef = this.resolveTypeRefInBuilder(elemType, tb, tempByKey);
        let packed = determinePackedType(elemType);
        binaryen._TypeBuilderSetArrayType(tb, <u32>i, elemRef, packed, true);
      } else {
        let clazz = assert(node.classInstance);
        let fields = assert(this.classFields.get(clazz));
        let numFields = fields.length;
        let fTypes = new Array<TypeRef>(numFields);
        let fPacked = new Array<u32>(numFields);
        let fMuts = new Array<bool>(numFields);
        for (let j = 0; j < numFields; ++j) {
          let fd = unchecked(fields[j]);
          let bareKey = fd.bareArrayKey;
          let tr: TypeRef;
          if (fd.rawTypeRef != 0) {
            tr = fd.rawTypeRef;
          } else if (bareKey != null) {
            tr = this.resolveBareArrayRefInBuilder(bareKey, tb, tempByKey);
          } else {
            tr = this.resolveTypeRefInBuilder(assert(fd.fieldType), tb, tempByKey);
          }
          unchecked(fTypes[j] = tr);
          unchecked(fPacked[j] = fd.packedType);
          unchecked(fMuts[j] = fd.mutable);
        }
        let fPtr = allocPtrArray(fTypes);
        let pPtr = allocU32Array(fPacked);
        let mPtr = allocBoolArray(fMuts);
        binaryen._TypeBuilderSetStructType(tb, <u32>i, fPtr, pPtr, mPtr, numFields);
        binaryen._free(fPtr);
        binaryen._free(pPtr);
        binaryen._free(mPtr);

        // Set supertype (always already built or at lower index in this SCC)
        let base = this.getPhysicalBaseClass(clazz);
        let superHT: HeapTypeRef;
        if (base) {
          let baseKey = `class:${base.internalName}`;
          superHT = tempByKey.has(baseKey)
            ? assert(tempByKey.get(baseKey))
            : assert(this.classHeapTypes.get(base));
        } else {
          superHT = this.objHeapType;
        }
        binaryen._TypeBuilderSetSubType(tb, <u32>i, superHT);

        // Source-extendable classes must be open from first emission
        if (!clazz.hasDecorator(DecoratorFlags.Final)) {
          binaryen._TypeBuilderSetOpen(tb, <u32>i);
        }
      }
    }

    if (n > 1) {
      binaryen._TypeBuilderCreateRecGroup(tb, 0, <u32>n);
    }

    let built = this.buildTypes(tb, n);
    for (let i = 0; i < n; ++i) {
      let node = unchecked(scc[i]);
      let ht = unchecked(built[i]);
      if (node.isBareArray) {
        this.bareArraysByKey.set(node.key, ht);
        this.module.setTypeName(ht, `$Arr_${node.key}`);
      } else {
        let clazz = assert(node.classInstance);
        this.classHeapTypes.set(clazz, ht);
        this.classReadiness.set(clazz, ClassReadiness.Built);
        this.module.setTypeName(ht, `$${clazz.internalName}`);
        let fields = assert(this.classFields.get(clazz));
        for (let j = 0, nf = fields.length; j < nf; ++j) {
          this.module.setFieldName(ht, <u32>j, unchecked(fields[j]).name);
        }
      }
    }
  }

  // === Declared Function-Supertype Chains =======================================================

  /**
   * Computes the table-ABI parameter TypeRefs for a signature:
   * - Explicit managed `this` receiver is erased to nullable `eqref`.
   * - Ordinary parameters stay precise (physically nullable for managed types).
   */
  getTableParamTypeRefs(signature: Signature): TypeRef[] {
    this.ensureInitialized();
    let params = new Array<TypeRef>();
    let thisType = signature.thisType;
    if (thisType) {
      if (thisType.isManaged) {
        params.push(TypeRef.Eqref);
      } else {
        params.push(thisType.toRef());
      }
    }
    let parameterTypes = signature.parameterTypes;
    for (let i = 0, k = parameterTypes.length; i < k; ++i) {
      params.push(unchecked(parameterTypes[i]).toRef());
    }
    return params;
  }

  /** Tests whether a function with this signature needs a canonical receiver-casting table thunk. */
  needsReceiverThunk(signature: Signature): bool {
    let thisType = signature.thisType;
    if (!thisType || !thisType.isManaged) return false;
    return thisType.toRef() != TypeRef.Eqref;
  }

  /**
   * Returns the physical supertype TypeRef for a result TypeRef in the WasmGC
   * declared covariance chain:
   *   Sub -> Base -> ... -> $Obj -> structref -> eqref -> anyref
   *   LeafArray -> arrayref -> eqref -> anyref
   * Returns 0 if no covariant parent exists.
   */
  private getPhysicalResultSuperType(resultType: Type | null, resultTypeRef: TypeRef): TypeRef {
    if (
      resultTypeRef == TypeRef.None ||
      resultTypeRef == TypeRef.Anyref ||
      resultTypeRef == TypeRef.I32 ||
      resultTypeRef == TypeRef.I64 ||
      resultTypeRef == TypeRef.F32 ||
      resultTypeRef == TypeRef.F64 ||
      resultTypeRef == TypeRef.V128 ||
      resultTypeRef == TypeRef.Externref ||
      resultTypeRef == TypeRef.Funcref
    ) return 0;
    if (resultTypeRef == TypeRef.Eqref) return TypeRef.Anyref;
    if (resultTypeRef == TypeRef.Structref || resultTypeRef == TypeRef.Arrayref || resultTypeRef == TypeRef.I31ref) {
      return TypeRef.Eqref;
    }
    if (resultTypeRef == this.objTypeRef) return TypeRef.Structref;
    if (resultTypeRef == this.fnTypeRef) return this.objTypeRef;
    if (resultTypeRef == this.stringTypeRef || resultTypeRef == this.arrayBufferTypeRef) {
      return TypeRef.Arrayref;
    }
    // Non-nullable reference result -> nullable version of same heap type
    if (!binaryen._BinaryenTypeIsNullable(resultTypeRef)) {
      return typeFromHeapType(typeGetHeapType(resultTypeRef), true);
    }

    if (resultType && resultType.isManaged) {
      let clazz = resultType.getClass();
      if (clazz) {
        let kind = this.classifyClass(clazz);
        if (kind == GCClassKind.NumericStaticArray) {
          return TypeRef.Arrayref;
        }
        if (
          kind == GCClassKind.Struct ||
          kind == GCClassKind.ReferenceStaticArray ||
          kind == GCClassKind.Array ||
          kind == GCClassKind.Map ||
          kind == GCClassKind.Set ||
          kind == GCClassKind.ArrayBufferView ||
          kind == GCClassKind.TypedArray ||
          kind == GCClassKind.DataView
        ) {
          let base = this.getPhysicalBaseClass(clazz);
          if (base) {
            return typeFromHeapType(this.getClassHeapType(base), true);
          }
          return this.objTypeRef;
        }
      }
    }

    // Check by heap type if walking up from a concrete struct/array without a source Type
    let ht = typeGetHeapType(resultTypeRef);
    if (binaryen._BinaryenHeapTypeIsStruct(ht)) {
      return TypeRef.Structref;
    }
    if (binaryen._BinaryenHeapTypeIsArray(ht)) {
      return TypeRef.Arrayref;
    }
    return 0;
  }

  /** Computes a deterministic key for a signature (param TypeRefs + result TypeRef). */
  private makeSigKey(paramRefs: TypeRef[], resultRef: TypeRef): string {
    let sb = new Array<string>(paramRefs.length + 1);
    for (let i = 0, k = paramRefs.length; i < k; ++i) {
      unchecked(sb[i] = (paramRefs[i] >>> 0).toString());
    }
    unchecked(sb[paramRefs.length] = (resultRef >>> 0).toString());
    return sb.join(":");
  }

  /**
   * Ensures a declared table-ABI function signature exists with its full
   * result-covariance supertype chain determined BEFORE first emission.
   */
  ensureTableSignature(signature: Signature, reportRange: Range | null = null): GCSignatureEntry {
    this.ensureInitialized();
    let paramRefs = this.getTableParamTypeRefs(signature);
    let returnType = signature.returnType;
    let resultRef = returnType == Type.void ? TypeRef.None : returnType.toRef();
    return this.ensureSignatureChain(paramRefs, returnType, resultRef, reportRange);
  }

  /**
   * Ensures a declared table-ABI function signature exists for raw param refs + return type
   * (used by user-level `call_indirect<T>(index, ...args)` under WasmGC).
   */
  ensureTableSignatureFromParts(
    paramRefs: TypeRef[],
    returnType: Type,
    reportRange: Range | null = null
  ): GCSignatureEntry {
    this.ensureInitialized();
    let resultRef = returnType == Type.void ? TypeRef.None : returnType.toRef();
    return this.ensureSignatureChain(paramRefs, returnType, resultRef, reportRange);
  }

  /**
   * Ensures a declared concrete body signature exists (with concrete `this`, if any).
   */
  ensureConcreteSignature(signature: Signature, reportRange: Range | null = null): GCSignatureEntry {
    this.ensureInitialized();
    let paramRefs = new Array<TypeRef>();
    let thisType = signature.thisType;
    if (thisType) paramRefs.push(thisType.toRef());
    let parameterTypes = signature.parameterTypes;
    for (let i = 0, k = parameterTypes.length; i < k; ++i) {
      paramRefs.push(unchecked(parameterTypes[i]).toRef());
    }
    let returnType = signature.returnType;
    let resultRef = returnType == Type.void ? TypeRef.None : returnType.toRef();
    return this.ensureSignatureChain(paramRefs, returnType, resultRef, reportRange);
  }

  /** Builds the declared signature chain top-down from root supertype to target result. */
  private ensureSignatureChain(
    paramRefs: TypeRef[],
    returnType: Type | null,
    resultRef: TypeRef,
    reportRange: Range | null
  ): GCSignatureEntry {
    let key = this.makeSigKey(paramRefs, resultRef);
    if (this.signaturesByKey.has(key)) {
      return assert(this.signaturesByKey.get(key));
    }

    // Build parent chain first (top-down)
    let parentEntry: GCSignatureEntry | null = null;
    if (returnType != null && returnType.isManaged) {
      // Walk source class supertype chain when possible so intermediate user classes are included
      let clazz = returnType.getClass();
      let parentSourceType: Type | null = null;
      let parentResultRef: TypeRef = 0;
      if (clazz) {
        let kind = this.classifyClass(clazz);
        if (
          kind == GCClassKind.Struct ||
          kind == GCClassKind.ReferenceStaticArray ||
          kind == GCClassKind.Array ||
          kind == GCClassKind.Map ||
          kind == GCClassKind.Set ||
          kind == GCClassKind.ArrayBufferView ||
          kind == GCClassKind.TypedArray ||
          kind == GCClassKind.DataView
        ) {
          let base = this.getPhysicalBaseClass(clazz);
          if (base) {
            parentSourceType = base.type;
            parentResultRef = typeFromHeapType(this.getClassHeapType(base), true);
          } else {
            parentResultRef = this.objTypeRef;
          }
        } else {
          parentResultRef = this.getPhysicalResultSuperType(returnType, resultRef);
        }
      } else {
        parentResultRef = this.getPhysicalResultSuperType(returnType, resultRef);
      }
      if (parentResultRef != 0 && parentResultRef != resultRef) {
        parentEntry = this.ensureSignatureChain(paramRefs, parentSourceType, parentResultRef, reportRange);
      }
    } else {
      let parentResultRef = this.getPhysicalResultSuperType(null, resultRef);
      if (parentResultRef != 0 && parentResultRef != resultRef) {
        parentEntry = this.ensureSignatureChain(paramRefs, null, parentResultRef, reportRange);
      }
    }

    let depth = parentEntry ? parentEntry.depth + 1 : 0;
    if (depth > WASMGC_MAX_SUBTYPE_DEPTH) {
      this.program.error(
        DiagnosticCode.WasmGC_subtype_depth_limit_0_exceeded_for_1,
        reportRange,
        WASMGC_MAX_SUBTYPE_DEPTH.toString(),
        `signature (${key})`
      );
    }

    let tb = binaryen._TypeBuilderCreate(1);
    let combinedParams = createType(paramRefs);
    binaryen._TypeBuilderSetSignatureType(tb, 0, combinedParams, resultRef);
    if (parentEntry) {
      binaryen._TypeBuilderSetSubType(tb, 0, parentEntry.heapType);
    }
    // Always open if result can have subtypes (any managed/abstract ref result)
    let canHaveSubtypes =
      resultRef == TypeRef.Anyref ||
      resultRef == TypeRef.Eqref ||
      resultRef == TypeRef.Structref ||
      resultRef == TypeRef.Arrayref ||
      resultRef == this.objTypeRef ||
      (returnType != null && returnType.isManaged);
    if (canHaveSubtypes) {
      binaryen._TypeBuilderSetOpen(tb, 0);
    }

    let built = this.buildTypes(tb, 1);
    let sigHT = built[0];
    let entry = new GCSignatureEntry(key, sigHT, parentEntry, depth, paramRefs, resultRef);
    this.signaturesByKey.set(key, entry);
    this.generatedSignatureCount++;
    if (depth > this.maxSignatureDepth) this.maxSignatureDepth = depth;
    return entry;
  }
}

/** Determines the Binaryen packed type for a struct field or array element. */
export function determinePackedType(type: Type): PackedType {
  if (type.isReference) return PackedType.NotPacked;
  switch (type.kind) {
    case TypeKind.Bool:
    case TypeKind.I8:
    case TypeKind.U8: return PackedType.I8;
    case TypeKind.I16:
    case TypeKind.U16: return PackedType.I16;
  }
  return PackedType.NotPacked;
}

function allocBoolArray(bools: bool[]): usize {
  let len = bools.length;
  let u8s = new Uint8Array(len);
  for (let i = 0; i < len; ++i) {
    unchecked(u8s[i] = bools[i] ? 1 : 0);
  }
  return allocU8Array(u8s);
}
