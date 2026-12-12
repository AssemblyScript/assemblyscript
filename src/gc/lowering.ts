/**
 * @fileoverview WasmGC compiler lowering helpers extracted from `src/compiler.ts`:
 * - Host `externref` boundary export/import adapters
 * - Canonical `$Fn` function-table finalization and receiver-casting entry thunks
 * - Static `ASC_OBJECT_MODEL` / `ASC_TYPED_ARRAYS` / `ASC_BINDING_PROFILE` condition folding
 * - Dynamic `instanceof`, checked downcasts, `new` struct allocation, and array/template literals
 * - Managed property diagnostics (`dataStart`, `--typedArrays native`)
 * @license Apache-2.0
 */

import {
  BindingProfile,
  CommonFlags,
  CommonNames,
  ObjectModel,
  TypedArrayProfile
} from "../common";

import {
  DiagnosticCode
} from "../diagnostics";

import {
  BinaryExpression,
  Expression,
  IdentifierExpression,
  Node,
  NodeKind,
  PropertyAccessExpression,
  TemplateLiteralExpression
} from "../ast";

import {
  Token
} from "../tokenizer";

import {
  Class,
  ElementKind,
  Function,
  Global,
  Property
} from "../program";

import {
  ReportMode
} from "../resolver";

import {
  Signature,
  Type
} from "../types";

import {
  ConditionKind
} from "../flow";

import {
  BinaryOp,
  ExpressionRef,
  FunctionRef,
  HeapTypeRef,
  TypeRef,
  UnaryOp,
  createType,
  typeFromHeapType
} from "../module";

import {
  v128_zero
} from "../util";

import {
  Compiler,
  Constraints
} from "../compiler";

import {
  GCClassKind,
  GCObjFields,
  GCArrayFields,
  GCRefStaticArrayFields,
  GCViewNativeFields
} from "./types";

import {
  GCRuntimeNames
} from "./runtime";

/** Tests whether a signature has any managed GC parameter or return type crossing the host boundary. */
export function hasManagedBoundary(signature: Signature): bool {
  let thisType = signature.thisType;
  if (thisType && thisType.isManaged) return true;
  let params = signature.parameterTypes;
  for (let i = 0, k = params.length; i < k; ++i) {
    if (unchecked(params[i]).isManaged) return true;
  }
  return signature.returnType.isManaged;
}

/** Converts an incoming `externref` boundary value to an internal GC managed type with null & nominal checks. */
function makeGCBoundaryLower(
  compiler: Compiler,
  extExpr: ExpressionRef,
  targetType: Type,
  locals: TypeRef[],
  paramCount: i32
): ExpressionRef {
  let module = compiler.module;
  let gcTypes = compiler.program.gcTypes;
  let gcRuntime = compiler.program.gcRuntime;
  let clazz = targetType.classReference;
  let isStr = clazz != null && gcTypes.classifyClass(clazz) == GCClassKind.String;
  let targetRef = targetType.toRef();

  let converted: ExpressionRef;
  if (isStr && compiler.options.bindingProfile == BindingProfile.JsString) {
    gcRuntime.ensureJsStringAdapters();
    converted = module.call(GCRuntimeNames.jsToStr, [extExpr], gcTypes.stringTypeRef);
  } else {
    if (isStr && compiler.options.bindingProfile == BindingProfile.Portable) {
      gcRuntime.ensurePortableStringBoundaryHelpers();
    }
    converted = module.ref_cast(module.ref_as_any_convert_extern(extExpr), targetRef);
  }

  let needsNonNull = !targetType.isNullableReference;
  let kind = clazz != null ? gcTypes.classifyClass(clazz) : GCClassKind.Unmanaged;
  let rejectI31 = kind == GCClassKind.Object;
  let needsNominalCheck = clazz != null && (
    kind == GCClassKind.Interface ||
    kind == GCClassKind.Struct ||
    kind == GCClassKind.ReferenceStaticArray ||
    kind == GCClassKind.Array ||
    kind == GCClassKind.Map ||
    kind == GCClassKind.Set ||
    kind == GCClassKind.ArrayBufferView ||
    kind == GCClassKind.TypedArray ||
    kind == GCClassKind.DataView ||
    kind == GCClassKind.FunctionWrapper
  );
  if (!needsNonNull && !needsNominalCheck && !rejectI31) return converted;

  let locIdx = paramCount + locals.length;
  locals.push(targetRef);
  let checks = new Array<ExpressionRef>();
  checks.push(module.local_set(locIdx, converted, false));
  if (needsNonNull) {
    checks.push(
      module.if(
        module.ref_is_null(module.local_get(locIdx, targetRef)),
        module.unreachable()
      )
    );
  }
  if (rejectI31) {
    // Reject JS small integers (i31ref) at Object boundaries; Object only admits WasmGC heap objects.
    checks.push(
      module.if(
        module.ref_test(module.local_get(locIdx, targetRef), typeFromHeapType(HeapTypeRef.I31, false)),
        module.unreachable()
      )
    );
  }
  if (needsNominalCheck && clazz != null) {
    let helperName = compiler.prepareInstanceOf(clazz);
    checks.push(
      module.if(
        module.if(
          module.ref_is_null(module.local_get(locIdx, targetRef)),
          module.i32(0),
          module.unary(
            UnaryOp.EqzI32,
            module.call(helperName, [module.local_get(locIdx, targetRef)], TypeRef.I32)
          )
        ),
        module.unreachable()
      )
    );
  }
  checks.push(module.local_get(locIdx, targetRef));
  return module.block(null, checks, targetRef);
}

/** Converts an outgoing internal GC managed value to an `externref` boundary value. */
function makeGCBoundaryLift(compiler: Compiler, valExpr: ExpressionRef, sourceType: Type): ExpressionRef {
  let module = compiler.module;
  let gcTypes = compiler.program.gcTypes;
  let gcRuntime = compiler.program.gcRuntime;
  let clazz = sourceType.classReference;
  let isStr = clazz != null && gcTypes.classifyClass(clazz) == GCClassKind.String;
  if (isStr && compiler.options.bindingProfile == BindingProfile.JsString) {
    gcRuntime.ensureJsStringAdapters();
    return module.call(GCRuntimeNames.strToJs, [valExpr], TypeRef.Externref);
  }
  if (isStr && compiler.options.bindingProfile == BindingProfile.Portable) {
    gcRuntime.ensurePortableStringBoundaryHelpers();
  }
  return module.ref_as_extern_convert_any(valExpr);
}

function collectBoundaryTypes(signature: Signature): Type[] {
  let internalTypes = new Array<Type>();
  let thisType = signature.thisType;
  if (thisType) internalTypes.push(thisType);
  let paramTypes = signature.parameterTypes;
  for (let i = 0, k = paramTypes.length; i < k; ++i) {
    internalTypes.push(unchecked(paramTypes[i]));
  }
  return internalTypes;
}

/** Emits a Wasm-side `externref` export adapter for a GC function with managed parameters or result. */
export function makeGCExportWrapper(
  compiler: Compiler,
  func: Function,
  exportName: string,
  requiredParameters: i32 = func.signature.requiredParameters
): string {
  let wrapperName = `~gc_export|${exportName}`;
  let module = compiler.module;
  if (module.hasFunction(wrapperName)) return wrapperName;

  let signature = func.signature;
  let internalTypes = collectBoundaryTypes(signature);
  let numParams = internalTypes.length;
  let extParamRefs = new Array<TypeRef>(numParams);
  for (let i = 0; i < numParams; ++i) {
    let t = unchecked(internalTypes[i]);
    unchecked(extParamRefs[i] = t.isManaged ? TypeRef.Externref : t.toRef());
  }
  let retType = signature.returnType;
  let extResultRef = retType.isManaged ? TypeRef.Externref : retType.toRef();

  let locals = new Array<TypeRef>();
  let callArgs = new Array<ExpressionRef>(numParams);
  let hasThis = signature.thisType != null;
  for (let i = 0; i < numParams; ++i) {
    let t = unchecked(internalTypes[i]);
    let getP = module.local_get(i, unchecked(extParamRefs[i]));
    if (t.isManaged) {
      let lowered = makeGCBoundaryLower(compiler, getP, t, locals, numParams);
      let paramIdx = hasThis ? i - 1 : i;
      if (paramIdx >= requiredParameters) {
        // Optional parameter: if omitted by the caller (`~argumentsLength <= paramIdx`),
        // pass physical null so the varargs trampoline can substitute the default value
        // instead of trapping on non-null / nominal boundary checks.
        let argLenGlobal = compiler.ensureArgumentsLength();
        unchecked(callArgs[i] = module.if(
          module.binary(BinaryOp.LeU32, module.global_get(argLenGlobal, TypeRef.I32), module.i32(paramIdx)),
          module.ref_null(t.toRef()),
          lowered
        ));
      } else {
        unchecked(callArgs[i] = lowered);
      }
    } else {
      unchecked(callArgs[i] = getP);
    }
  }

  let callExpr = module.call(func.internalName, callArgs, retType.toRef());
  let body = retType.isManaged ? makeGCBoundaryLift(compiler, callExpr, retType) : callExpr;
  module.addFunction(wrapperName, createType(extParamRefs), extResultRef, locals.length > 0 ? locals : null, body);
  return wrapperName;
}

/**
 * Emits an exported Wasm-side `externref` setter wrapper `__gc_set_global|<exportName>`
 * for a mutable exported managed global so JS writes enforce non-null, `i31` rejection,
 * and nominal `~instanceof` checks identically to function boundaries.
 */
export function makeGCGlobalSetterWrapper(
  compiler: Compiler,
  global: Global,
  exportName: string
): string {
  let wrapperName = `__gc_set_global|${exportName}`;
  let module = compiler.module;
  if (module.hasFunction(wrapperName)) return wrapperName;
  let locals = new Array<TypeRef>();
  let lowered = makeGCBoundaryLower(compiler, module.local_get(0, TypeRef.Externref), global.type, locals, 1);
  let body = module.global_set(global.internalName, lowered);
  module.addFunction(wrapperName, TypeRef.Externref, TypeRef.None, locals.length > 0 ? locals : null, body);
  module.addFunctionExport(wrapperName, wrapperName);
  return wrapperName;
}

/** Emits a Wasm-side `externref` import adapter for an ambient GC import with managed parameters or result. */
export function makeGCImportWrapper(
  compiler: Compiler,
  func: Function,
  moduleName: string,
  elementName: string
): FunctionRef {
  let module = compiler.module;
  let signature = func.signature;
  let internalTypes = collectBoundaryTypes(signature);
  let numParams = internalTypes.length;
  let extParamRefs = new Array<TypeRef>(numParams);
  for (let i = 0; i < numParams; ++i) {
    let t = unchecked(internalTypes[i]);
    unchecked(extParamRefs[i] = t.isManaged ? TypeRef.Externref : t.toRef());
  }
  let retType = signature.returnType;
  let extResultRef = retType.isManaged ? TypeRef.Externref : retType.toRef();

  let rawImportName = `~gc_import|${func.internalName}`;
  module.addFunctionImport(rawImportName, moduleName, elementName, createType(extParamRefs), extResultRef);

  let locals = new Array<TypeRef>();
  let callArgs = new Array<ExpressionRef>(numParams);
  for (let i = 0; i < numParams; ++i) {
    let t = unchecked(internalTypes[i]);
    let getP = module.local_get(i, t.toRef());
    unchecked(callArgs[i] = t.isManaged ? makeGCBoundaryLift(compiler, getP, t) : getP);
  }
  let callExpr = module.call(rawImportName, callArgs, extResultRef);
  let body = retType.isManaged ? makeGCBoundaryLower(compiler, callExpr, retType, locals, numParams) : callExpr;
  return module.addFunction(func.internalName, signature.paramRefs, signature.resultRefs, locals.length > 0 ? locals : null, body);
}

/**
 * Finalizes WasmGC function-table entries:
 * - Functions with an explicit managed receiver get ONE canonical receiver-casting
 *   entry thunk whose table-ABI signature erases only `this` to nullable `eqref`.
 * - Other table functions receive their declared covariant table-ABI signature directly.
 */
export function finalizeGCFunctionTable(compiler: Compiler, functionTable: Function[]): void {
  let module = compiler.module;
  let gcTypes = compiler.program.gcTypes;
  for (let i = 0, k = functionTable.length; i < k; ++i) {
    let entryFn = unchecked(functionTable[i]);
    let sig = entryFn.signature;
    let tableSig = gcTypes.ensureTableSignature(sig, entryFn.declaration ? entryFn.declaration.range : null);
    if (gcTypes.needsReceiverThunk(sig)) {
      let thunkName = `~fnthunk|${entryFn.internalName}`;
      if (!module.hasFunction(thunkName)) {
        let concreteThisRef = assert(sig.thisType).toRef();
        let paramTypes = sig.parameterTypes;
        let numParams = paramTypes.length;
        let callArgs = new Array<ExpressionRef>(1 + numParams);
        callArgs[0] = module.ref_cast(module.local_get(0, TypeRef.Eqref), concreteThisRef);
        for (let p = 0; p < numParams; ++p) {
          unchecked(callArgs[1 + p] = module.local_get(1 + p, unchecked(paramTypes[p]).toRef()));
        }
        let resultRef = sig.returnType == Type.void ? TypeRef.None : sig.returnType.toRef();
        let body = module.call(entryFn.internalName, callArgs, resultRef);
        module.addFunctionWithHeapType(thunkName, tableSig.heapType, null, body);
      }
      let thunkStub = entryFn.newStub("fnthunk");
      thunkStub.internalName = thunkName;
      thunkStub.ref = module.getFunction(thunkName);
      thunkStub.set(CommonFlags.Compiled);
      unchecked(functionTable[i] = thunkStub);
    } else {
      let fnRef = entryFn.ref || module.getFunction(entryFn.internalName);
      assert(fnRef != 0);
      module.setFunctionType(fnRef, tableSig.heapType);
    }
  }
}

function resolveStaticObjectModelInt(compiler: Compiler, expr: Expression): i32 {
  if (expr.kind == NodeKind.Identifier) {
    let text = (<IdentifierExpression>expr).text;
    if (
      text != CommonNames.ASC_OBJECT_MODEL &&
      text != CommonNames.ASC_TYPED_ARRAYS &&
      text != CommonNames.ASC_BINDING_PROFILE
    ) {
      return -1;
    }
    let elem = compiler.resolver.lookupExpression(expr, compiler.currentFlow, Type.i32, ReportMode.Swallow);
    if (!elem || elem.kind != ElementKind.Global || elem.parent != compiler.program.nativeFile) return -1;
    let name = elem.name;
    if (name == CommonNames.ASC_OBJECT_MODEL) return compiler.options.objectModel;
    if (name == CommonNames.ASC_TYPED_ARRAYS) return compiler.options.typedArrays;
    if (name == CommonNames.ASC_BINDING_PROFILE) return compiler.options.bindingProfile;
    return -1;
  }
  if (expr.kind == NodeKind.PropertyAccess) {
    let prop = <PropertyAccessExpression>expr;
    let name = prop.property.text;
    if (
      name != "Linear" &&
      name != "GC" &&
      name != "Default" &&
      name != "Native" &&
      name != "Portable" &&
      name != "JsString"
    ) {
      return -1;
    }
    let elem = compiler.resolver.lookupExpression(expr, compiler.currentFlow, Type.i32, ReportMode.Swallow);
    if (!elem || elem.kind != ElementKind.EnumValue) return -1;
    let internalName = elem.internalName;
    if (internalName == "~lib/shared/objectmodel/ObjectModel.Linear") return ObjectModel.Linear;
    if (internalName == "~lib/shared/objectmodel/ObjectModel.GC") return ObjectModel.GC;
    if (internalName == "~lib/shared/objectmodel/TypedArrayProfile.Default") return TypedArrayProfile.Default;
    if (internalName == "~lib/shared/objectmodel/TypedArrayProfile.Native") return TypedArrayProfile.Native;
    if (internalName == "~lib/shared/objectmodel/BindingProfile.Portable") return BindingProfile.Portable;
    if (internalName == "~lib/shared/objectmodel/BindingProfile.JsString") return BindingProfile.JsString;
  }
  return -1;
}

/** Compile-time folds `ASC_OBJECT_MODEL == ObjectModel.GC` and profile enum checks. */
export function evaluateStaticObjectModelCondition(compiler: Compiler, expr: Expression): ConditionKind {
  if (expr.kind != NodeKind.Binary) return ConditionKind.Unknown;
  let bin = <BinaryExpression>expr;
  let op = bin.operator;
  if (op == Token.Ampersand_Ampersand) {
    let l = evaluateStaticObjectModelCondition(compiler, bin.left);
    if (l == ConditionKind.False) return ConditionKind.False;
    let r = evaluateStaticObjectModelCondition(compiler, bin.right);
    if (r == ConditionKind.False) return ConditionKind.False;
    return l == ConditionKind.True && r == ConditionKind.True ? ConditionKind.True : ConditionKind.Unknown;
  }
  if (op == Token.Bar_Bar) {
    let l = evaluateStaticObjectModelCondition(compiler, bin.left);
    if (l == ConditionKind.True) return ConditionKind.True;
    let r = evaluateStaticObjectModelCondition(compiler, bin.right);
    if (r == ConditionKind.True) return ConditionKind.True;
    return l == ConditionKind.False && r == ConditionKind.False ? ConditionKind.False : ConditionKind.Unknown;
  }
  if (op != Token.Equals_Equals && op != Token.Exclamation_Equals) {
    return ConditionKind.Unknown;
  }
  let lhs = resolveStaticObjectModelInt(compiler, bin.left);
  if (lhs < 0) return ConditionKind.Unknown;
  let rhs = resolveStaticObjectModelInt(compiler, bin.right);
  if (rhs < 0) return ConditionKind.Unknown;
  let eq = lhs == rhs;
  if (op == Token.Exclamation_Equals) eq = !eq;
  return eq ? ConditionKind.True : ConditionKind.False;
}

/** Emits a dynamic WasmGC `instanceof` check (returns 0 for null). */
export function makeGCInstanceOfCheck(
  compiler: Compiler,
  expr: ExpressionRef,
  targetClass: Class
): ExpressionRef {
  let module = compiler.module;
  let gcTypes = compiler.program.gcTypes;
  let kind = gcTypes.classifyClass(targetClass);
  if (
    kind == GCClassKind.String ||
    kind == GCClassKind.ArrayBuffer ||
    kind == GCClassKind.NumericStaticArray
  ) {
    return module.ref_test(expr, gcTypes.getNonNullTypeRef(targetClass.type));
  }
  if (kind == GCClassKind.Object) {
    return module.unary(UnaryOp.EqzI32, module.ref_is_null(expr));
  }
  return module.call(compiler.prepareInstanceOf(targetClass), [ expr ], TypeRef.I32);
}

/**
 * Emits the GC header for `~instanceof|<Target>`.
 * Returns `true` if the function was finalized directly (leaf array or Object).
 */
export function finalizeGCInstanceOfHeader(
  compiler: Compiler,
  instance: Class,
  name: string,
  stmts: ExpressionRef[]
): bool {
  let module = compiler.module;
  let gcTypes = compiler.program.gcTypes;
  let kind = gcTypes.classifyClass(instance);
  if (
    kind == GCClassKind.String ||
    kind == GCClassKind.ArrayBuffer ||
    kind == GCClassKind.NumericStaticArray
  ) {
    let nonNullRef = gcTypes.getNonNullTypeRef(instance.type);
    module.removeFunction(name);
    module.addFunction(name, TypeRef.Eqref, TypeRef.I32, null,
      module.ref_test(module.local_get(0, TypeRef.Eqref), nonNullRef)
    );
    return true;
  }
  if (kind == GCClassKind.Object) {
    module.removeFunction(name);
    module.addFunction(name, TypeRef.Eqref, TypeRef.I32, null,
      module.unary(UnaryOp.EqzI32, module.ref_is_null(module.local_get(0, TypeRef.Eqref)))
    );
    return true;
  }
  let objNonNull = typeFromHeapType(gcTypes.objHeapType, false);
  stmts.push(
    module.if(
      module.unary(UnaryOp.EqzI32, module.ref_test(module.local_get(0, TypeRef.Eqref), objNonNull)),
      module.return(module.i32(0))
    )
  );
  stmts.push(
    module.local_set(1,
      module.struct_get(
        GCObjFields.ClassId,
        module.ref_cast(module.local_get(0, TypeRef.Eqref), gcTypes.objTypeRef),
        TypeRef.I32,
        false
      ),
      false
    )
  );
  return false;
}

/** Emits the GC header for `~anyinstanceof|<Prototype>`. */
export function finalizeGCAnyInstanceOfHeader(
  compiler: Compiler,
  instances: Map<string, Class>,
  stmts: ExpressionRef[]
): void {
  let module = compiler.module;
  let gcTypes = compiler.program.gcTypes;
  for (let _values = Map_values(instances), i = 0, k = _values.length; i < k; ++i) {
    let inst = unchecked(_values[i]);
    let kind = gcTypes.classifyClass(inst);
    if (
      kind == GCClassKind.String ||
      kind == GCClassKind.ArrayBuffer ||
      kind == GCClassKind.NumericStaticArray
    ) {
      let nonNullRef = gcTypes.getNonNullTypeRef(inst.type);
      stmts.push(
        module.if(
          module.ref_test(module.local_get(0, TypeRef.Eqref), nonNullRef),
          module.return(module.i32(1))
        )
      );
    }
  }
  let objNonNull = typeFromHeapType(gcTypes.objHeapType, false);
  stmts.push(
    module.if(
      module.unary(UnaryOp.EqzI32, module.ref_test(module.local_get(0, TypeRef.Eqref), objNonNull)),
      module.return(module.i32(0))
    )
  );
  stmts.push(
    module.local_set(1,
      module.struct_get(
        GCObjFields.ClassId,
        module.ref_cast(module.local_get(0, TypeRef.Eqref), gcTypes.objTypeRef),
        TypeRef.I32,
        false
      ),
      false
    )
  );
}

/** Compiles an untagged template literal in GC mode via `StaticArray<string>#join("")`. */
export function compileGCTemplateLiteral(
  compiler: Compiler,
  expression: TemplateLiteralExpression,
  parts: string[],
  expressions: Expression[]
): ExpressionRef {
  let module = compiler.module;
  let stringType = compiler.program.stringInstance.type;
  let arrayInstance = assert(compiler.resolver.resolveClass(compiler.program.staticArrayPrototype, [ stringType ]));
  let joinInstance = assert(arrayInstance.getMethod("join"));
  let numParts = parts.length;
  let partValues = new Array<ExpressionRef>();
  if (parts[0].length > 0) partValues.push(compiler.ensureStaticString(parts[0]));
  for (let i = 1; i < numParts; ++i) {
    let exprNode = expressions[i - 1];
    partValues.push(
      compiler.makeToString(
        compiler.compileExpression(exprNode, stringType),
        compiler.currentType, exprNode
      )
    );
    if (parts[i].length > 0) partValues.push(compiler.ensureStaticString(parts[i]));
  }
  let gcTypes = compiler.program.gcTypes;
  let wrapperHT = gcTypes.getClassHeapType(arrayInstance);
  let bareHT = gcTypes.getBareArrayHeapType(stringType);
  let saExpr = module.struct_new(wrapperHT, [
    module.i32(<i32>arrayInstance.id),
    module.i32(0),
    module.array_new_fixed(bareHT, partValues)
  ]);
  return compiler.makeCallDirect(joinInstance, [
    saExpr,
    compiler.ensureStaticString("")
  ], expression);
}

const GC_MAX_ARRAY_NEW_FIXED: i32 = 4096;

function makeGCStorageZero(compiler: Compiler, elementType: Type): ExpressionRef {
  if (elementType.isExternalReference) {
    return compiler.module.ref_null(elementType.asNullable().toRef());
  }
  return compiler.makeZero(elementType);
}

/** Compiles an `Array<T>` literal directly to a GC struct + bare array payload. */
export function compileGCArrayLiteral(
  compiler: Compiler,
  arrayInstance: Class,
  elementType: Type,
  expressions: Expression[]
): ExpressionRef {
  let module = compiler.module;
  let length = expressions.length;
  let values = new Array<ExpressionRef>(length);
  for (let i = 0; i < length; ++i) {
    let elem = expressions[i];
    unchecked(values[i] = elem.kind != NodeKind.Omitted
      ? compiler.compileExpression(elem, elementType, Constraints.ConvImplicit)
      : makeGCStorageZero(compiler, elementType));
  }
  let gcTypes = compiler.program.gcTypes;
  let arrHT = gcTypes.getClassHeapType(arrayInstance);
  let bareHT = gcTypes.getBareArrayHeapType(elementType);
  compiler.currentType = arrayInstance.type;
  if (length > GC_MAX_ARRAY_NEW_FIXED) {
    let tmpArr = compiler.currentFlow.getTempLocal(arrayInstance.type);
    let arrRef = arrayInstance.type.toRef();
    let bareRef = typeFromHeapType(bareHT, true);
    let stmts = new Array<ExpressionRef>(length + 2);
    unchecked(stmts[0] = module.local_set(tmpArr.index, module.struct_new(arrHT, [
      module.i32(<i32>arrayInstance.id),
      module.i32(0),
      module.array_new(bareHT, module.i32(length), 0),
      module.i32(length)
    ]), false));
    for (let i = 0; i < length; ++i) {
      unchecked(stmts[i + 1] = module.array_set(
        module.struct_get(GCArrayFields.Data, module.local_get(tmpArr.index, arrRef), bareRef, false),
        module.i32(i),
        unchecked(values[i])
      ));
    }
    unchecked(stmts[length + 1] = module.local_get(tmpArr.index, arrRef));
    return module.block(null, stmts, arrRef);
  }
  let dataExpr = length > 0
    ? module.array_new_fixed(bareHT, values)
    : module.array_new(bareHT, module.i32(0), 0);
  return module.struct_new(arrHT, [
    module.i32(<i32>arrayInstance.id),
    module.i32(0),
    dataExpr,
    module.i32(length)
  ]);
}

/** Compiles a `StaticArray<T>` literal in GC mode (prefixed numeric array or reference wrapper). */
export function compileGCStaticArrayLiteral(
  compiler: Compiler,
  arrayInstance: Class,
  elementType: Type,
  expressions: Expression[]
): ExpressionRef {
  let module = compiler.module;
  let length = expressions.length;
  let values = new Array<ExpressionRef>(length);
  for (let i = 0; i < length; ++i) {
    let elem = expressions[i];
    unchecked(values[i] = elem.kind != NodeKind.Omitted
      ? compiler.compileExpression(elem, elementType, Constraints.ConvImplicit)
      : makeGCStorageZero(compiler, elementType));
  }
  let gcTypes = compiler.program.gcTypes;
  compiler.currentType = arrayInstance.type;
  if (!elementType.isReference) {
    let info = gcTypes.getNumericPrefixInfo(elementType);
    let saHT = gcTypes.getNumericStaticArrayHeapType(elementType);
    let total = info.prefixLen + length;
    if (total > GC_MAX_ARRAY_NEW_FIXED) {
      let tmpSA = compiler.currentFlow.getTempLocal(arrayInstance.type);
      let saRef = arrayInstance.type.toRef();
      let stmts = new Array<ExpressionRef>(length + 2);
      unchecked(stmts[0] = module.local_set(tmpSA.index, module.array_new(saHT, module.i32(total), 0), false));
      for (let i = 0; i < length; ++i) {
        unchecked(stmts[i + 1] = module.array_set(
          module.local_get(tmpSA.index, saRef),
          module.i32(info.prefixLen + i),
          unchecked(values[i])
        ));
      }
      unchecked(stmts[length + 1] = module.local_get(tmpSA.index, saRef));
      return module.block(null, stmts, saRef);
    }
    let allValues = new Array<ExpressionRef>(total);
    for (let p = 0; p < info.prefixLen; ++p) unchecked(allValues[p] = compiler.makeZero(elementType));
    for (let i = 0; i < length; ++i) unchecked(allValues[info.prefixLen + i] = unchecked(values[i]));
    return module.array_new_fixed(saHT, allValues);
  }
  let wrapperHT = gcTypes.getClassHeapType(arrayInstance);
  let bareHT = gcTypes.getBareArrayHeapType(elementType);
  if (length > GC_MAX_ARRAY_NEW_FIXED) {
    let tmpSA = compiler.currentFlow.getTempLocal(arrayInstance.type);
    let saRef = arrayInstance.type.toRef();
    let bareRef = typeFromHeapType(bareHT, true);
    let stmts = new Array<ExpressionRef>(length + 2);
    unchecked(stmts[0] = module.local_set(tmpSA.index, module.struct_new(wrapperHT, [
      module.i32(<i32>arrayInstance.id),
      module.i32(0),
      module.array_new(bareHT, module.i32(length), 0)
    ]), false));
    for (let i = 0; i < length; ++i) {
      unchecked(stmts[i + 1] = module.array_set(
        module.struct_get(GCRefStaticArrayFields.Data, module.local_get(tmpSA.index, saRef), bareRef, false),
        module.i32(i),
        unchecked(values[i])
      ));
    }
    unchecked(stmts[length + 1] = module.local_get(tmpSA.index, saRef));
    return module.block(null, stmts, saRef);
  }
  let dataExpr = length > 0
    ? module.array_new_fixed(bareHT, values)
    : module.array_new(bareHT, module.i32(0), 0);
  return module.struct_new(wrapperHT, [
    module.i32(<i32>arrayInstance.id),
    module.i32(0),
    dataExpr
  ]);
}

/** Allocates a WasmGC managed class struct with its class ID, zero hash, and default field values. */
export function makeGCAllocation(compiler: Compiler, classInstance: Class): ExpressionRef {
  let module = compiler.module;
  let gcTypes = compiler.program.gcTypes;
  let kind = gcTypes.classifyClass(classInstance);
  if (kind == GCClassKind.Object) {
    gcTypes.ensureInitialized();
    return module.struct_new(gcTypes.objHeapType, [
      module.i32(<i32>classInstance.id),
      module.i32(0)
    ]);
  }
  let ht = gcTypes.getClassHeapType(classInstance);
  let fields = gcTypes.getStructFields(classInstance);
  let numFields = fields.length;
  let defaults = new Array<ExpressionRef>(numFields);
  defaults[GCObjFields.ClassId] = module.i32(<i32>classInstance.id);
  defaults[GCObjFields.Hash] = module.i32(0);
  for (let i: i32 = GCObjFields.FirstUserField; i < numFields; ++i) {
    let fd = unchecked(fields[i]);
    let bareKey = fd.bareArrayKey;
    if (bareKey != null) {
      unchecked(defaults[i] = module.ref_null(gcTypes.getBareArrayTypeRefByKey(bareKey)));
    } else if (fd.rawTypeRef != 0) {
      let tr = fd.rawTypeRef;
      if (tr == TypeRef.I32) unchecked(defaults[i] = module.i32(0));
      else if (tr == TypeRef.I64) unchecked(defaults[i] = module.i64(0));
      else if (tr == TypeRef.F32) unchecked(defaults[i] = module.f32(0));
      else if (tr == TypeRef.F64) unchecked(defaults[i] = module.f64(0));
      else if (tr == TypeRef.V128) unchecked(defaults[i] = module.v128(v128_zero));
      else unchecked(defaults[i] = module.ref_null(tr));
    } else {
      unchecked(defaults[i] = compiler.makeZero(assert(fd.fieldType)));
    }
  }
  if (kind == GCClassKind.TypedArray && compiler.options.typedArrays == TypedArrayProfile.Native) {
    let elemType = gcTypes.getTypedArrayElementType(classInstance);
    defaults[GCViewNativeFields.AlignLog2] = module.i32(elemType.alignLog2);
  }
  return module.struct_new(ht, defaults);
}

/** Emits a checked WasmGC runtime downcast with nominal check + physical `ref.cast`. */
export function makeGCRuntimeDowncastCheck(
  compiler: Compiler,
  expr: ExpressionRef,
  type: Type,
  toType: Type,
  tempIndex: i32,
  staticAbortCallExpr: ExpressionRef
): ExpressionRef {
  let module = compiler.module;
  let toRef = toType.toRef();
  let fromRef = type.toRef();
  let targetClass = toType.classReference;
  if (!targetClass) {
    // Managed function signature downcast (`<() => Sub>fn`): physical carrier is `$Fn`.
    let fnNonNull = typeFromHeapType(compiler.program.gcTypes.fnHeapType, false);
    if (!toType.isNullableReference || compiler.currentFlow.isNonnull(expr, type)) {
      expr = module.if(
        module.ref_test(module.local_tee(tempIndex, expr, false, fromRef), fnNonNull),
        module.ref_cast(module.local_get(tempIndex, fromRef), toRef),
        staticAbortCallExpr
      );
    } else {
      expr = module.if(
        module.ref_is_null(module.local_tee(tempIndex, expr, false, fromRef)),
        module.ref_null(toRef),
        module.if(
          module.ref_test(module.local_get(tempIndex, fromRef), fnNonNull),
          module.ref_cast(module.local_get(tempIndex, fromRef), toRef),
          staticAbortCallExpr
        )
      );
    }
    compiler.currentType = toType;
    return expr;
  }
  if (!toType.isNullableReference || compiler.currentFlow.isNonnull(expr, type)) {
    expr = module.if(
      makeGCInstanceOfCheck(
        compiler,
        module.local_tee(tempIndex, expr, false, fromRef),
        targetClass
      ),
      module.ref_cast(module.local_get(tempIndex, fromRef), toRef),
      staticAbortCallExpr
    );
  } else {
    expr = module.if(
      module.ref_is_null(module.local_tee(tempIndex, expr, false, fromRef)),
      module.ref_null(toRef),
      module.if(
        makeGCInstanceOfCheck(
          compiler,
          module.local_get(tempIndex, fromRef),
          targetClass
        ),
        module.ref_cast(module.local_get(tempIndex, fromRef), toRef),
        staticAbortCallExpr
      )
    );
  }
  compiler.currentType = toType;
  return expr;
}

/** Diagnoses `.dataStart` access on managed WasmGC types; returns `0` if allowed. */
export function checkGCDataStartAccess(
  compiler: Compiler,
  propertyInstance: Property,
  reportNode: Node
): ExpressionRef {
  if (compiler.options.isGC && propertyInstance.name == "dataStart") {
    let boundClass = propertyInstance.getBoundClassOrInterface();
    if (boundClass && boundClass.type.isManaged) {
      compiler.error(
        DiagnosticCode.Property_dataStart_is_not_available_on_managed_WasmGC_type_0_Use_logical_storage_operations_or_explicit_linear_buffers_instead,
        reportNode.range,
        boundClass.internalName
      );
      compiler.currentType = propertyInstance.type;
      return compiler.module.unreachable();
    }
  }
  return 0;
}

/** Handles GC-specific property reads (`dataStart` diagnostic, `--typedArrays native` `.buffer`/`.byteLength`/`.byteOffset`). */
export function checkGCPropertyGet(
  compiler: Compiler,
  propertyInstance: Property,
  expression: Node,
  thisExpression: Expression | null
): ExpressionRef {
  let diag = checkGCDataStartAccess(compiler, propertyInstance, expression);
  if (diag) return diag;
  if (compiler.options.isGC && compiler.options.typedArrays == TypedArrayProfile.Native) {
    let boundClass = propertyInstance.getBoundClassOrInterface();
    if (boundClass && compiler.program.gcTypes.classifyClass(boundClass) == GCClassKind.ArrayBufferView) {
      if (propertyInstance.name == "buffer") {
        compiler.error(
          DiagnosticCode.Operation_0_is_not_supported_under_typedArrays_native,
          expression.range,
          "ArrayBufferView.buffer"
        );
        compiler.currentType = propertyInstance.type;
        return compiler.module.unreachable();
      }
      if ((propertyInstance.name == "byteLength" || propertyInstance.name == "byteOffset") && thisExpression != null) {
        let receiverExpr = compiler.compileExpression(thisExpression, Type.auto, Constraints.IsThis);
        let receiverType = compiler.currentType;
        let receiverClass = receiverType.classReference;
        receiverExpr = compiler.convertExpression(receiverExpr, receiverType, boundClass.type, false, thisExpression);
        let fieldIdx = propertyInstance.name == "byteLength"
          ? GCViewNativeFields.Length
          : GCViewNativeFields.ElementOffset;
        let module = compiler.module;
        compiler.currentType = Type.i32;
        if (receiverClass && compiler.program.gcTypes.classifyClass(receiverClass) == GCClassKind.TypedArray) {
          let elemType = compiler.program.gcTypes.getTypedArrayElementType(receiverClass);
          let countExpr = module.struct_get(fieldIdx, receiverExpr, TypeRef.I32, false);
          let shift = elemType.alignLog2;
          return shift > 0
            ? module.binary(BinaryOp.ShlI32, countExpr, module.i32(shift))
            : countExpr;
        }
        // Polymorphic ArrayBufferView receiver: read shared length/elementOffset and alignLog2 fields
        let tmp = compiler.currentFlow.getTempLocal(boundClass.type);
        let viewRef = boundClass.type.toRef();
        return module.block(null, [
          module.local_set(tmp.index, receiverExpr, false),
          module.binary(
            BinaryOp.ShlI32,
            module.struct_get(fieldIdx, module.local_get(tmp.index, viewRef), TypeRef.I32, false),
            module.struct_get(GCViewNativeFields.AlignLog2, module.local_get(tmp.index, viewRef), TypeRef.I32, false)
          )
        ], TypeRef.I32);
      }
    }
  }
  return 0;
}

/** Diagnoses unsupported stdlib calls at the user's call site under WasmGC (`heap.*`, native TypedArray/DataView). */
export function checkGCCallDirect(
  compiler: Compiler,
  instance: Function,
  reportNode: Node
): ExpressionRef {
  let internalName = instance.internalName;
  if (
    internalName == "~lib/memory/heap.alloc" ||
    internalName == "~lib/memory/heap.realloc" ||
    internalName == "~lib/memory/heap.free" ||
    internalName == "~lib/memory/heap.reset"
  ) {
    compiler.error(
      DiagnosticCode.Legacy_runtime_hook_0_is_not_supported_under_objectModel_gc_Use_WasmGC_native_allocation_or_explicit_linear_buffers_instead,
      reportNode.range,
      `heap.${instance.name}`
    );
    compiler.currentType = instance.signature.returnType;
    return compiler.module.unreachable();
  }
  if (compiler.options.typedArrays == TypedArrayProfile.Native) {
    if (internalName == "~lib/dataview/DataView#constructor") {
      compiler.error(
        DiagnosticCode.Operation_0_is_not_supported_under_typedArrays_native,
        reportNode.range,
        "DataView"
      );
      compiler.currentType = instance.signature.returnType;
      return compiler.module.unreachable();
    }
    if (internalName.startsWith("~lib/typedarray/") && instance.name == "wrap") {
      compiler.error(
        DiagnosticCode.Operation_0_is_not_supported_under_typedArrays_native,
        reportNode.range,
        "TypedArray.wrap"
      );
      compiler.currentType = instance.signature.returnType;
      return compiler.module.unreachable();
    }
  }
  return 0;
}
