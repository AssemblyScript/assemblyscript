import {
  BindingProfile,
  CommonFlags
} from "../common";

import {
  ElementKind,
  Enum,
  EnumValue,
  File,
  Function,
  FunctionPrototype,
  Global,
  Program
} from "../program";

import {
  DecoratorKind,
  LiteralExpression,
  LiteralKind,
  NodeKind,
  SourceKind,
  StringLiteralExpression,
  TemplateLiteralExpression,
  findDecorator
} from "../ast";

import {
  Signature,
  Type
} from "../types";

import {
  CharCode,
  escapeString,
  indent,
  isIdentifier
} from "../util";

function isGCStringType(program: Program, type: Type): bool {
  return type.isInternalReference && type.classReference == program.stringInstance;
}

function isUnsignedSmallInt(type: Type): bool {
  return type.isIntegerValue && !type.isSignedIntegerValue && type != Type.bool && type.byteSize <= 4;
}

function isUnsignedLongInt(type: Type): bool {
  return type.isLongIntegerValue && !type.isSignedIntegerValue;
}

function isDottedIdentifier(name: string): bool {
  let len = name.length;
  if (len == 0) return false;
  let start = 0;
  for (let i = 0; i <= len; ++i) {
    if (i == len || name.charCodeAt(i) == CharCode.Dot) {
      if (i == start) return false;
      if (!isIdentifier(name.substring(start, i))) return false;
      start = i + 1;
    }
  }
  return true;
}

function isJSReservedWord(name: string): bool {
  return (
    name == "break" || name == "case" || name == "catch" || name == "class" ||
    name == "const" || name == "continue" || name == "debugger" || name == "default" ||
    name == "delete" || name == "do" || name == "else" || name == "enum" ||
    name == "export" || name == "extends" || name == "false" || name == "finally" ||
    name == "for" || name == "function" || name == "if" || name == "import" ||
    name == "in" || name == "instanceof" || name == "new" || name == "null" ||
    name == "return" || name == "super" || name == "switch" || name == "this" ||
    name == "throw" || name == "true" || name == "try" || name == "typeof" ||
    name == "var" || name == "void" || name == "while" || name == "with" ||
    name == "yield" || name == "let" || name == "static" || name == "await" ||
    name == "arguments" || name == "eval"
  );
}

function getExternalCode(element: Function): string | null {
  let decorator = findDecorator(DecoratorKind.ExternalJs, element.decoratorNodes);
  if (decorator) {
    let args = decorator.args;
    if (args && args.length == 1) {
      let codeArg = unchecked(args[0]);
      if (codeArg.kind == NodeKind.Literal) {
        let literal = <LiteralExpression>codeArg;
        if (literal.literalKind == LiteralKind.String) {
          return (<StringLiteralExpression>literal).value;
        }
        if (literal.literalKind == LiteralKind.Template) {
          let parts = (<TemplateLiteralExpression>literal).parts;
          if (parts.length == 1) {
            return unchecked(parts[0]);
          }
        }
      }
    }
  }
  return null;
}

function indentText(text: string, indentLevel: i32, sb: string[], butFirst: bool = false): void {
  let lineStart = 0;
  let length = text.length;
  let pos = 0;
  while (pos < length) {
    if (text.charCodeAt(pos) == CharCode.LineFeed) {
      if (butFirst) butFirst = false;
      else indent(sb, indentLevel);
      sb.push(text.substring(lineStart, lineStart = pos + 1));
    }
    ++pos;
  }
  if (lineStart < length) {
    if (!butFirst) indent(sb, indentLevel);
    sb.push(text.substring(lineStart));
  }
}

function importToModule(moduleName: string): string {
  if (moduleName == "rtrace") return "#rtrace";
  return moduleName;
}

function needsGCGlobalAdapt(program: Program, type: Type): bool {
  return (
    type.isInternalReference ||
    type == Type.bool ||
    isUnsignedSmallInt(type) ||
    isUnsignedLongInt(type)
  );
}

function needsGCFunctionAdapt(program: Program, sig: Signature, isPortable: bool): bool {
  if (sig.requiredParameters < sig.parameterTypes.length) return true;
  let params = sig.parameterTypes;
  for (let i = 0, k = params.length; i < k; ++i) {
    let pt = unchecked(params[i]);
    if (pt.isInternalReference) return true;
    if (pt == Type.bool || pt.isLongIntegerValue) return true;
  }
  let ret = sig.returnType;
  if (isPortable && isGCStringType(program, ret)) return true;
  if (ret == Type.bool || isUnsignedSmallInt(ret) || isUnsignedLongInt(ret)) return true;
  return false;
}

function needsGCImportFunctionAdapt(
  program: Program,
  sig: Signature,
  impName: string,
  code: string | null,
  isPortable: bool
): bool {
  if (code != null || !isIdentifier(impName)) return true;
  let params = sig.parameterTypes;
  for (let i = 0, k = params.length; i < k; ++i) {
    let pt = unchecked(params[i]);
    if (isPortable && isGCStringType(program, pt)) return true;
    if (pt == Type.bool) return true;
    if (isUnsignedSmallInt(pt) && pt.size == 32) return true;
    if (isUnsignedLongInt(pt)) return true;
  }
  let ret = sig.returnType;
  if (ret.isInternalReference) return true;
  if (ret == Type.bool || ret.isLongIntegerValue) return true;
  return false;
}

class GCBindingsState {
  needsPortableStringHelpers: bool = false;
  needsNotNull: bool = false;
  needsJsStrNullable: bool = false;
}

/** Collects exports from an entry file and all transitive `export *` re-exports without closures. */
function collectFileExports(
  program: Program,
  rootFile: File,
  visitedFiles: Set<File>,
  seenExportNames: Set<string>,
  gcExports: string[],
  gcExportFuncs: Function[],
  gcExportFuncNames: string[],
  gcExportAdaptedGlobals: Global[],
  gcExportAdaptedGlobalNames: string[],
  gcExportEnums: Enum[],
  gcExportEnumNames: string[]
): void {
  let queue = new Array<File>();
  queue.push(rootFile);
  for (let qi = 0; qi < queue.length; ++qi) {
    let file = unchecked(queue[qi]);
    if (visitedFiles.has(file)) continue;
    visitedFiles.add(file);
    let fileExports = file.exports;
    if (fileExports) {
      for (let _keys = Map_keys(fileExports), j = 0, l = _keys.length; j < l; ++j) {
        let exportName = unchecked(_keys[j]);
        if (seenExportNames.has(exportName)) continue;
        let elem = assert(fileExports.get(exportName));
        if (elem.kind == ElementKind.FunctionPrototype) {
          let proto = <FunctionPrototype>elem;
          let instances = proto.instances;
          if (!proto.is(CommonFlags.Generic) && instances) {
            let inst = instances.get("");
            if (inst && inst.is(CommonFlags.Compiled)) elem = inst;
          }
        }
        if (elem.kind == ElementKind.Function) {
          let func = <Function>elem;
          if (func.is(CommonFlags.Compiled)) {
            seenExportNames.add(exportName);
            gcExports.push(exportName);
            gcExportFuncs.push(func);
            gcExportFuncNames.push(exportName);
          }
        } else if (elem.kind == ElementKind.Global) {
          let glb = <Global>elem;
          if (glb.is(CommonFlags.Compiled)) {
            seenExportNames.add(exportName);
            gcExports.push(exportName);
            if (needsGCGlobalAdapt(program, glb.type)) {
              gcExportAdaptedGlobals.push(glb);
              gcExportAdaptedGlobalNames.push(exportName);
            }
          }
        } else if (elem.kind == ElementKind.Enum) {
          let enm = <Enum>elem;
          if (enm.is(CommonFlags.Compiled)) {
            seenExportNames.add(exportName);
            gcExports.push(exportName);
            gcExportEnums.push(enm);
            gcExportEnumNames.push(exportName);
          }
        }
      }
    }
    let exportsStar = file.exportsStar;
    if (exportsStar) {
      for (let j = 0, l = exportsStar.length; j < l; ++j) {
        queue.push(unchecked(exportsStar[j]));
      }
    }
  }
}

/** Emits JS import wrappers (handling `@external.js`, dotted paths, `globalThis` fallback, and GC conversions). */
function emitModuleImportWrappers(
  program: Program,
  isPortable: bool,
  modName: string,
  targetExpr: string,
  out: string[],
  state: GCBindingsState
): bool {
  let moduleImports = program.moduleImports;
  if (!moduleImports.has(modName)) return false;
  let modMap = assert(moduleImports.get(modName));
  let isEnv = modName == "env";
  let emitted = false;
  for (let _keys = Map_keys(modMap), i = 0, k = _keys.length; i < k; ++i) {
    let impName = unchecked(_keys[i]);
    let elem = assert(modMap.get(impName));
    let escImp = escapeString(impName, CharCode.DoubleQuote);
    let key = isIdentifier(impName) && !isJSReservedWord(impName) ? impName : `"${escImp}"`;
    if (elem.kind == ElementKind.Global) {
      if (!isIdentifier(impName) && isDottedIdentifier(impName)) {
        emitted = true;
        if (isEnv) {
          out.push(`      ${key}: "${escImp}" in __gc_env ? __gc_env["${escImp}"] : __gc_env_merged.${impName},\n`);
        } else {
          out.push(`      ${key}: "${escImp}" in ${targetExpr} ? ${targetExpr}["${escImp}"] : ${targetExpr}.${impName},\n`);
        }
      }
      continue;
    }
    if (elem.kind != ElementKind.Function) continue;
    let func = <Function>elem;
    let sig = func.signature;
    let code = getExternalCode(func);
    if (!needsGCImportFunctionAdapt(program, sig, impName, code, isPortable)) continue;
    emitted = true;

    let params = sig.parameterTypes;
    let pNames = new Array<string>(params.length);
    for (let p = 0, pk = params.length; p < pk; ++p) {
      // Only preserve AS parameter names when `@external.js` body references them;
      // otherwise use synthetic names to avoid shadowing & strict-mode `eval`/`arguments` syntax errors.
      if (code != null) {
        let rawName = func.getParameterName(p);
        unchecked(pNames[p] = rawName == "arguments" || rawName == "eval" ? `__p${p}` : rawName);
      } else {
        unchecked(pNames[p] = `__p${p}`);
      }
    }
    out.push(`      ${key}(${pNames.join(", ")}) {\n`);
    for (let p = 0, pk = params.length; p < pk; ++p) {
      let pt = unchecked(params[p]);
      let pn = unchecked(pNames[p]);
      if (isPortable && isGCStringType(program, pt)) {
        state.needsPortableStringHelpers = true;
        out.push(`        ${pn} = __gc_lift_str(${pn});\n`);
      } else if (pt == Type.bool) {
        out.push(`        ${pn} = ${pn} != 0;\n`);
      } else if (isUnsignedSmallInt(pt) && pt.size == 32) {
        out.push(`        ${pn} = ${pn} >>> 0;\n`);
      } else if (isUnsignedLongInt(pt)) {
        out.push(`        ${pn} = BigInt.asUintN(64, ${pn});\n`);
      }
    }

    let argsJoined = pNames.join(", ");
    let callExpr: string;
    if (code != null) {
      let codeParts = new Array<string>();
      codeParts.push("(() => {\n");
      indent(codeParts, 5);
      codeParts.push("// @external.js\n");
      indentText(code, 5, codeParts);
      codeParts.push("\n");
      indent(codeParts, 4);
      codeParts.push("})()");
      let inlineJs = codeParts.join("");
      if (isEnv) {
        callExpr = `(__gc_env !== globalThis && typeof __gc_env["${escImp}"] === "function" ? __gc_env["${escImp}"](${argsJoined}) : ${inlineJs})`;
      } else {
        callExpr = inlineJs;
      }
    } else if (!isIdentifier(impName) && isDottedIdentifier(impName)) {
      if (isEnv) {
        callExpr = `(typeof __gc_env["${escImp}"] === "function" ? __gc_env["${escImp}"](${argsJoined}) : __gc_env_merged.${impName}(${argsJoined}))`;
      } else {
        callExpr = `(typeof ${targetExpr}["${escImp}"] === "function" ? ${targetExpr}["${escImp}"](${argsJoined}) : ${targetExpr}.${impName}(${argsJoined}))`;
      }
    } else {
      callExpr = `${targetExpr}["${escImp}"](${argsJoined})`;
    }

    let ret = sig.returnType;
    if (ret == Type.void) {
      out.push(`        ${callExpr};\n`);
    } else if (isGCStringType(program, ret)) {
      if (isPortable) {
        state.needsPortableStringHelpers = true;
        if (!ret.isNullableReference) {
          state.needsNotNull = true;
          out.push(`        return __gc_lower_str((${callExpr}) ?? __gc_notnull());\n`);
        } else {
          out.push(`        return __gc_lower_str(${callExpr});\n`);
        }
      } else {
        if (!ret.isNullableReference) {
          state.needsNotNull = true;
          out.push(`        return String((${callExpr}) ?? __gc_notnull());\n`);
        } else {
          state.needsJsStrNullable = true;
          out.push(`        return __gc_lower_js_str_n(${callExpr});\n`);
        }
      }
    } else if (ret.isInternalReference) {
      if (!ret.isNullableReference) {
        state.needsNotNull = true;
        out.push(`        return (${callExpr}) ?? __gc_notnull();\n`);
      } else {
        out.push(`        return (${callExpr}) ?? null;\n`);
      }
    } else if (ret == Type.bool) {
      out.push(`        return (${callExpr}) ? 1 : 0;\n`);
    } else if (ret.isLongIntegerValue) {
      out.push(`        return (${callExpr}) || 0n;\n`);
    } else {
      out.push(`        return ${callExpr};\n`);
    }
    out.push("      },\n");
  }
  return emitted;
}

/** Generates WasmGC-aware JavaScript bindings (both ESM and raw, Portable and JsString profiles). */
export function buildGCBindings(program: Program, esm: bool): string {
  let options = program.options;
  let isJsString = options.bindingProfile == BindingProfile.JsString;
  let isPortable = !isJsString;
  let moduleImports = program.moduleImports;
  let sb = new Array<string>();
  let state = new GCBindingsState();
  let gcExports = new Array<string>();
  let gcExportFuncs = new Array<Function>();
  let gcExportFuncNames = new Array<string>();
  let gcExportAdaptedGlobals = new Array<Global>();
  let gcExportAdaptedGlobalNames = new Array<string>();
  let gcExportEnums = new Array<Enum>();
  let gcExportEnumNames = new Array<string>();

  // Reserve slot 0 for top-level ESM `import * as __importN` declarations
  sb.push("");

  // Collect non-env, non-builtin imported modules in deterministic order
  let importModuleNames = new Array<string>();
  for (let _keys = Map_keys(moduleImports), i = 0, k = _keys.length; i < k; ++i) {
    let modName = unchecked(_keys[i]);
    if (modName == "env" || modName == "wasm:js-string") continue;
    importModuleNames.push(modName);
  }

  // Collect top-level module exports including transitive `export *`
  let visitedFiles = new Set<File>();
  let seenExportNames = new Set<string>();
  let filesByName = program.filesByName;
  for (let _values = Map_values(filesByName), i = 0, k = _values.length; i < k; ++i) {
    let file = unchecked(_values[i]);
    if (file.source.sourceKind != SourceKind.UserEntry) continue;
    collectFileExports(
      program, file, visitedFiles, seenExportNames,
      gcExports, gcExportFuncs, gcExportFuncNames,
      gcExportAdaptedGlobals, gcExportAdaptedGlobalNames,
      gcExportEnums, gcExportEnumNames
    );
  }

  if (!esm) sb.push("export ");
  sb.push("async function instantiate(module, imports = {}) {\n");
  sb.push("  let __gc_exports = null;\n");
  sb.push("  const __gc_env = imports.env || {};\n");
  sb.push("  const __gc_env_merged = __gc_env === globalThis ? globalThis : Object.assign(Object.create(globalThis), __gc_env);\n");
  for (let i = 0, k = importModuleNames.length; i < k; ++i) {
    let modName = unchecked(importModuleNames[i]);
    let escMod = escapeString(modName, CharCode.DoubleQuote);
    let access = isIdentifier(modName) ? `.${modName}` : `["${escMod}"]`;
    sb.push(`  const __gc_mod${i} = imports${access} || {};\n`);
  }

  if (isPortable) {
    sb.push("  function __gc_get_mem() {\n");
    sb.push("    return (__gc_exports && __gc_exports.memory) || __gc_env.memory;\n");
    sb.push("  }\n");
    sb.push("  function __gc_decode_u16(mem, ptr, len) {\n");
    sb.push("    const u16 = new Uint16Array(mem.buffer, ptr, len);\n");
    sb.push("    if (len <= 1024) return String.fromCharCode(...u16);\n");
    sb.push("    let s = \"\";\n");
    sb.push("    for (let i = 0; i < len; i += 1024) s += String.fromCharCode(...u16.subarray(i, Math.min(i + 1024, len)));\n");
    sb.push("    return s;\n");
    sb.push("  }\n");
    sb.push("  function __gc_read_u16(ptr, len, present) {\n");
    sb.push("    if (!present) return null;\n");
    sb.push("    const mem = __gc_get_mem();\n");
    sb.push("    if (!mem) return \"<memory unavailable during start>\";\n");
    sb.push("    return __gc_decode_u16(mem, ptr, len);\n");
    sb.push("  }\n");
  }

  // Build adaptedImports with GC reporting ABI and user import wrappers
  sb.push("  const adaptedImports = {\n");
  sb.push("    env: Object.setPrototypeOf({\n");
  if (isJsString) {
    sb.push("      __gc_abort_js_v1(message, fileName, lineNumber, columnNumber) {\n");
    sb.push("        if (__gc_env !== globalThis && typeof __gc_env.abort === \"function\") return __gc_env.abort(message, fileName, lineNumber, columnNumber);\n");
    sb.push("        throw new Error(`abort: ${message} at ${fileName}:${lineNumber}:${columnNumber}`);\n");
    sb.push("      },\n");
    sb.push("      __gc_trace_js_v1(message, n, a0, a1, a2, a3, a4) {\n");
    sb.push("        if (__gc_env !== globalThis && typeof __gc_env.trace === \"function\") return __gc_env.trace(message, n, a0, a1, a2, a3, a4);\n");
    sb.push("        const args = [a0, a1, a2, a3, a4].slice(0, n);\n");
    sb.push("        console.log(`trace: ${message}${n ? \" \" : \"\"}${args.join(\", \")}`);\n");
    sb.push("      },\n");
  } else {
    sb.push("      __gc_abort_v1(msgPtr, msgLen, msgPresent, filePtr, fileLen, filePresent, lineNumber, columnNumber) {\n");
    sb.push("        const message = __gc_read_u16(msgPtr, msgLen, msgPresent);\n");
    sb.push("        const fileName = __gc_read_u16(filePtr, fileLen, filePresent);\n");
    sb.push("        if (__gc_env !== globalThis && typeof __gc_env.abort === \"function\") return __gc_env.abort(message, fileName, lineNumber, columnNumber);\n");
    sb.push("        throw new Error(`abort: ${message} at ${fileName}:${lineNumber}:${columnNumber}`);\n");
    sb.push("      },\n");
    sb.push("      __gc_trace_v1(msgPtr, msgLen, msgPresent, n, a0, a1, a2, a3, a4) {\n");
    sb.push("        const message = __gc_read_u16(msgPtr, msgLen, msgPresent);\n");
    sb.push("        if (__gc_env !== globalThis && typeof __gc_env.trace === \"function\") return __gc_env.trace(message, n, a0, a1, a2, a3, a4);\n");
    sb.push("        const args = [a0, a1, a2, a3, a4].slice(0, n);\n");
    sb.push("        console.log(`trace: ${message}${n ? \" \" : \"\"}${args.join(\", \")}`);\n");
    sb.push("      },\n");
  }
  emitModuleImportWrappers(program, isPortable, "env", "__gc_env_merged", sb, state);
  sb.push("    }, __gc_env_merged),\n");

  // Forward (and wrap if needed) other imported modules
  for (let i = 0, k = importModuleNames.length; i < k; ++i) {
    let modName = unchecked(importModuleNames[i]);
    let escMod = escapeString(modName, CharCode.DoubleQuote);
    let modKey = isIdentifier(modName) && !isJSReservedWord(modName) ? modName : `"${escMod}"`;
    let modVar = `__gc_mod${i}`;
    let modWrappers = new Array<string>();
    if (emitModuleImportWrappers(program, isPortable, modName, modVar, modWrappers, state)) {
      sb.push(`    ${modKey}: Object.setPrototypeOf({\n`);
      for (let j = 0, jl = modWrappers.length; j < jl; ++j) sb.push(unchecked(modWrappers[j]));
      sb.push(`    }, ${modVar}),\n`);
    } else {
      sb.push(`    ${modKey}: ${modVar},\n`);
    }
  }
  sb.push("  };\n");

  sb.push("  const { exports } = await WebAssembly.instantiate(module, adaptedImports);\n");
  sb.push("  __gc_exports = exports;\n");

  // Build adaptedExports for functions, adapted globals, and enums
  let adaptedBody = new Array<string>();
  for (let i = 0, k = gcExportFuncs.length; i < k; ++i) {
    let fn = unchecked(gcExportFuncs[i]);
    let expName = unchecked(gcExportFuncNames[i]);
    let sig = fn.signature;
    if (!needsGCFunctionAdapt(program, sig, isPortable)) continue;

    let params = sig.parameterTypes;
    let pNames = new Array<string>(params.length);
    for (let p = 0, pk = params.length; p < pk; ++p) unchecked(pNames[p] = `a${p}`);
    let escExp = escapeString(expName, CharCode.DoubleQuote);
    let key = isIdentifier(expName) && !isJSReservedWord(expName) ? expName : `"${escExp}"`;
    adaptedBody.push(`    ${key}(${pNames.join(", ")}) {\n`);
    let usesScratch = false;
    for (let p = 0, pk = params.length; p < pk; ++p) {
      if (isPortable && isGCStringType(program, unchecked(params[p]))) {
        usesScratch = true;
        state.needsPortableStringHelpers = true;
      }
    }
    if (isPortable && isGCStringType(program, sig.returnType)) {
      usesScratch = true;
      state.needsPortableStringHelpers = true;
    }
    if (usesScratch) {
      adaptedBody.push("      const __sp = exports.__gc_scratch_get_sp ? exports.__gc_scratch_get_sp() : 0;\n");
      adaptedBody.push("      try {\n");
    }
    let ind = usesScratch ? "        " : "      ";
    for (let p = 0, pk = params.length; p < pk; ++p) {
      let pt = unchecked(params[p]);
      let isOpt = p >= sig.requiredParameters;
      if (isGCStringType(program, pt)) {
        if (isPortable) {
          if (!pt.isNullableReference) {
            state.needsNotNull = true;
            if (isOpt) {
              adaptedBody.push(`${ind}if (arguments.length > ${p}) { if (a${p} == null) __gc_notnull(); a${p} = __gc_lower_str(a${p}); } else a${p} = null;\n`);
            } else {
              adaptedBody.push(`${ind}if (a${p} == null) __gc_notnull();\n`);
              adaptedBody.push(`${ind}a${p} = __gc_lower_str(a${p});\n`);
            }
          } else {
            if (isOpt) {
              adaptedBody.push(`${ind}a${p} = arguments.length > ${p} ? __gc_lower_str(a${p}) : null;\n`);
            } else {
              adaptedBody.push(`${ind}a${p} = __gc_lower_str(a${p});\n`);
            }
          }
        } else {
          if (!pt.isNullableReference) {
            state.needsNotNull = true;
            if (isOpt) {
              adaptedBody.push(`${ind}if (arguments.length > ${p}) { if (a${p} == null) __gc_notnull(); a${p} = String(a${p}); } else a${p} = null;\n`);
            } else {
              adaptedBody.push(`${ind}if (a${p} == null) __gc_notnull();\n`);
              adaptedBody.push(`${ind}a${p} = String(a${p});\n`);
            }
          } else {
            if (isOpt) {
              adaptedBody.push(`${ind}a${p} = arguments.length > ${p} && a${p} != null ? String(a${p}) : null;\n`);
            } else {
              adaptedBody.push(`${ind}a${p} = a${p} == null ? null : String(a${p});\n`);
            }
          }
        }
      } else if (pt.isInternalReference) {
        if (!pt.isNullableReference) {
          state.needsNotNull = true;
          if (isOpt) {
            adaptedBody.push(`${ind}if (arguments.length > ${p}) { if (a${p} == null) __gc_notnull(); } else a${p} = null;\n`);
          } else {
            adaptedBody.push(`${ind}if (a${p} == null) __gc_notnull();\n`);
          }
        } else {
          if (isOpt) {
            adaptedBody.push(`${ind}a${p} = arguments.length > ${p} ? (a${p} ?? null) : null;\n`);
          } else {
            adaptedBody.push(`${ind}a${p} = a${p} ?? null;\n`);
          }
        }
      } else if (pt == Type.bool) {
        adaptedBody.push(`${ind}a${p} = a${p} ? 1 : 0;\n`);
      } else if (pt.isLongIntegerValue) {
        adaptedBody.push(`${ind}a${p} = a${p} || 0n;\n`);
      }
    }
    if (sig.requiredParameters < params.length) {
      adaptedBody.push(`${ind}exports.__setArgumentsLength(arguments.length);\n`);
    }
    let rawCall = `exports["${escExp}"](${pNames.join(", ")})`;
    let ret = sig.returnType;
    if (isPortable && isGCStringType(program, ret)) {
      adaptedBody.push(`${ind}return __gc_lift_str(${rawCall});\n`);
    } else if (ret == Type.bool) {
      adaptedBody.push(`${ind}return ${rawCall} != 0;\n`);
    } else if (isUnsignedSmallInt(ret)) {
      adaptedBody.push(`${ind}return ${rawCall} >>> 0;\n`);
    } else if (isUnsignedLongInt(ret)) {
      adaptedBody.push(`${ind}return BigInt.asUintN(64, ${rawCall});\n`);
    } else if (ret == Type.void) {
      adaptedBody.push(`${ind}${rawCall};\n`);
    } else {
      adaptedBody.push(`${ind}return ${rawCall};\n`);
    }
    if (usesScratch) {
      adaptedBody.push("      } finally {\n");
      adaptedBody.push("        if (exports.__gc_scratch_set_sp) exports.__gc_scratch_set_sp(__sp);\n");
      adaptedBody.push("      }\n");
    }
    adaptedBody.push("    },\n");
  }

  for (let i = 0, k = gcExportAdaptedGlobals.length; i < k; ++i) {
    let glb = unchecked(gcExportAdaptedGlobals[i]);
    let expName = unchecked(gcExportAdaptedGlobalNames[i]);
    let escExp = escapeString(expName, CharCode.DoubleQuote);
    let key = isIdentifier(expName) && !isJSReservedWord(expName) ? expName : `"${escExp}"`;
    let gType = glb.type;
    let isConst = glb.is(CommonFlags.Const);
    adaptedBody.push(`    ${key}: {\n`);
    adaptedBody.push("      valueOf() { return this.value; },\n");
    if (isGCStringType(program, gType)) {
      let liftFn = isPortable ? "__gc_lift_str" : "exports.__gc_str_to_js_ext";
      let lowerFn = isPortable ? "__gc_lower_str" : "exports.__gc_str_from_js_ext";
      if (isPortable) state.needsPortableStringHelpers = true;
      adaptedBody.push(`      get value() { return ${liftFn}(exports["${escExp}"].value); },\n`);
      if (!isConst) {
        if (!gType.isNullableReference) {
          state.needsNotNull = true;
          if (isPortable) {
            adaptedBody.push(`      set value(v) { if (v == null) __gc_notnull(); exports["${escExp}"].value = ${lowerFn}(v); },\n`);
          } else {
            adaptedBody.push(`      set value(v) { if (v == null) __gc_notnull(); exports["${escExp}"].value = ${lowerFn}(String(v)); },\n`);
          }
        } else {
          if (isPortable) {
            adaptedBody.push(`      set value(v) { exports["${escExp}"].value = v == null ? null : ${lowerFn}(v); },\n`);
          } else {
            adaptedBody.push(`      set value(v) { exports["${escExp}"].value = v == null ? null : ${lowerFn}(String(v)); },\n`);
          }
        }
      }
    } else if (gType.isInternalReference) {
      adaptedBody.push(`      get value() { return exports["${escExp}"].value; },\n`);
      if (!isConst) {
        let setterKey = escapeString(`__gc_set_global|${expName}`, CharCode.DoubleQuote);
        if (!gType.isNullableReference) {
          state.needsNotNull = true;
          adaptedBody.push(`      set value(v) { if (v == null) __gc_notnull(); exports["${setterKey}"](v); },\n`);
        } else {
          adaptedBody.push(`      set value(v) { exports["${setterKey}"](v ?? null); },\n`);
        }
      }
    } else if (gType == Type.bool) {
      adaptedBody.push(`      get value() { return exports["${escExp}"].value != 0; },\n`);
      if (!isConst) {
        adaptedBody.push(`      set value(v) { exports["${escExp}"].value = v ? 1 : 0; },\n`);
      }
    } else if (isUnsignedSmallInt(gType)) {
      adaptedBody.push(`      get value() { return exports["${escExp}"].value >>> 0; },\n`);
      if (!isConst) {
        adaptedBody.push(`      set value(v) { exports["${escExp}"].value = v >>> 0; },\n`);
      }
    } else if (isUnsignedLongInt(gType)) {
      adaptedBody.push(`      get value() { return BigInt.asUintN(64, exports["${escExp}"].value); },\n`);
      if (!isConst) {
        adaptedBody.push(`      set value(v) { exports["${escExp}"].value = BigInt.asUintN(64, v || 0n); },\n`);
      }
    }
    adaptedBody.push("    },\n");
  }

  for (let i = 0, k = gcExportEnums.length; i < k; ++i) {
    let enm = unchecked(gcExportEnums[i]);
    let expName = unchecked(gcExportEnumNames[i]);
    let escExp = escapeString(expName, CharCode.DoubleQuote);
    let key = isIdentifier(expName) && !isJSReservedWord(expName) ? expName : `"${escExp}"`;
    adaptedBody.push(`    ${key}: (values => (\n`);
    let members = enm.members;
    if (members) {
      for (let _values = Map_values(members), j = 0, l = _values.length; j < l; ++j) {
        let value = unchecked(_values[j]);
        if (value.kind != ElementKind.EnumValue) continue;
        let escMember = escapeString(value.name, CharCode.DoubleQuote);
        let memberAccess = isIdentifier(value.name) ? `.${value.name}` : `["${escMember}"]`;
        if (value.is(CommonFlags.Inlined)) {
          let intVal = i64_low((<EnumValue>value).constantIntegerValue).toString();
          adaptedBody.push(`      values[values${memberAccess} = ${intVal}] = "${escMember}",\n`);
        } else {
          let expKey = escapeString(`${expName}.${value.name}`, CharCode.DoubleQuote);
          adaptedBody.push(`      values[values${memberAccess} = exports["${expKey}"].valueOf()] = "${escMember}",\n`);
        }
      }
    }
    adaptedBody.push("      values\n");
    adaptedBody.push("    ))({}),\n");
  }

  if (state.needsNotNull) {
    sb.push("  function __gc_notnull() {\n");
    sb.push("    throw TypeError(\"value must not be null\");\n");
    sb.push("  }\n");
  }
  if (state.needsJsStrNullable) {
    sb.push("  function __gc_lower_js_str_n(v) {\n");
    sb.push("    return v == null ? null : String(v);\n");
    sb.push("  }\n");
  }
  if (state.needsPortableStringHelpers) {
    sb.push("  function __gc_require_exports() {\n");
    sb.push("    if (!__gc_exports) throw new Error(\"Portable WasmGC string import called before module instantiation completed (use --exportStart or --bindingProfile js-string)\");\n");
    sb.push("    return __gc_exports;\n");
    sb.push("  }\n");
    sb.push("  function __gc_require_mem() {\n");
    sb.push("    const mem = __gc_get_mem();\n");
    sb.push("    if (!mem) throw new Error(\"Portable WasmGC string bindings require exported or imported linear memory (remove --noExportMemory, supply env.memory, or use --bindingProfile js-string)\");\n");
    sb.push("    return mem;\n");
    sb.push("  }\n");
    sb.push("  function __gc_lift_str(ext) {\n");
    sb.push("    if (ext == null) return null;\n");
    sb.push("    const __exp = __gc_require_exports();\n");
    sb.push("    const len = __exp.__gc_str_len_ext(ext);\n");
    sb.push("    if (len < 0) return null;\n");
    sb.push("    if (len === 0) return \"\";\n");
    sb.push("    if (len <= 16384) {\n");
    sb.push("      const __sp = __exp.__gc_scratch_get_sp();\n");
    sb.push("      try {\n");
    sb.push("        const ptr = __exp.__gc_str_to_scratch(ext);\n");
    sb.push("        return __gc_decode_u16(__gc_require_mem(), ptr, len);\n");
    sb.push("      } finally {\n");
    sb.push("        __exp.__gc_scratch_set_sp(__sp);\n");
    sb.push("      }\n");
    sb.push("    }\n");
    sb.push("    let out = \"\";\n");
    sb.push("    for (let off = 0; off < len; off += 16384) {\n");
    sb.push("      const chunk = Math.min(16384, len - off);\n");
    sb.push("      const __sp = __exp.__gc_scratch_get_sp();\n");
    sb.push("      try {\n");
    sb.push("        const ptr = __exp.__gc_str_slice_to_scratch(ext, off, chunk);\n");
    sb.push("        out += __gc_decode_u16(__gc_require_mem(), ptr, chunk);\n");
    sb.push("      } finally {\n");
    sb.push("        __exp.__gc_scratch_set_sp(__sp);\n");
    sb.push("      }\n");
    sb.push("    }\n");
    sb.push("    return out;\n");
    sb.push("  }\n");
    sb.push("  function __gc_lower_str(str) {\n");
    sb.push("    if (str == null) return null;\n");
    sb.push("    const __exp = __gc_require_exports();\n");
    sb.push("    const s = String(str);\n");
    sb.push("    const len = s.length;\n");
    sb.push("    if (len <= 16384) {\n");
    sb.push("      const __sp = __exp.__gc_scratch_get_sp();\n");
    sb.push("      try {\n");
    sb.push("        const ptr = __exp.__gc_scratch_alloc(len << 1);\n");
    sb.push("        const u16 = new Uint16Array(__gc_require_mem().buffer, ptr, len);\n");
    sb.push("        for (let i = 0; i < len; ++i) u16[i] = s.charCodeAt(i);\n");
    sb.push("        return __exp.__gc_str_from_scratch(ptr, len);\n");
    sb.push("      } finally {\n");
    sb.push("        __exp.__gc_scratch_set_sp(__sp);\n");
    sb.push("      }\n");
    sb.push("    }\n");
    sb.push("    const ext = __exp.__gc_str_new_ext(len);\n");
    sb.push("    for (let off = 0; off < len; off += 16384) {\n");
    sb.push("      const chunk = Math.min(16384, len - off);\n");
    sb.push("      const __sp = __exp.__gc_scratch_get_sp();\n");
    sb.push("      try {\n");
    sb.push("        const ptr = __exp.__gc_scratch_alloc(chunk << 1);\n");
    sb.push("        const u16 = new Uint16Array(__gc_require_mem().buffer, ptr, chunk);\n");
    sb.push("        for (let i = 0; i < chunk; ++i) u16[i] = s.charCodeAt(off + i);\n");
    sb.push("        __exp.__gc_str_copy_from_scratch(ext, off, ptr, chunk);\n");
    sb.push("      } finally {\n");
    sb.push("        __exp.__gc_scratch_set_sp(__sp);\n");
    sb.push("      }\n");
    sb.push("    }\n");
    sb.push("    return ext;\n");
    sb.push("  }\n");
  }

  // Run deferred start BEFORE reading computed enum globals in adaptedExports
  let exportStart = options.exportStart;
  if (exportStart) {
    let escStart = escapeString(exportStart, CharCode.DoubleQuote);
    sb.push(`  exports["${escStart}"]();\n`);
  }

  // Expose user exports while hiding internal `__gc_*` runtime helpers
  sb.push("  const adaptedExports = {};\n");
  sb.push("  for (const __k of Object.keys(exports)) {\n");
  sb.push("    if (!__k.startsWith(\"__gc_\")) adaptedExports[__k] = exports[__k];\n");
  sb.push("  }\n");
  if (adaptedBody.length > 0) {
    sb.push("  Object.assign(adaptedExports, {\n");
    for (let i = 0, k = adaptedBody.length; i < k; ++i) sb.push(unchecked(adaptedBody[i]));
    sb.push("  });\n");
  }

  sb.push("  return adaptedExports;\n}\n");

  if (esm) {
    let importExpr = new Array<string>();
    for (let i = 0, k = importModuleNames.length; i < k; ++i) {
      let modName = unchecked(importModuleNames[i]);
      importExpr.push(`import * as __import${i} from "${escapeString(importToModule(modName), CharCode.DoubleQuote)}";\n`);
    }
    unchecked(sb[0] = importExpr.join(""));

    let hasDefaultExport = false;
    sb.push("const __gc_module_exports = await (async url => instantiate(\n");
    let compileOpts = isJsString ? ", { builtins: [\"js-string\"] }" : "";
    sb.push(`  await (async () => {
    const isNodeOrBun = typeof process != "undefined" && process.versions != null && (process.versions.node != null || process.versions.bun != null);
    if (isNodeOrBun) { return globalThis.WebAssembly.compile(await (await import("node:fs/promises")).readFile(url)${compileOpts}); }
    else { return await globalThis.WebAssembly.compileStreaming(globalThis.fetch(url)${compileOpts}); }
  })(), {
    env: globalThis,
`);
    for (let i = 0, k = importModuleNames.length; i < k; ++i) {
      let modName = unchecked(importModuleNames[i]);
      let escMod = escapeString(modName, CharCode.DoubleQuote);
      let modKey = isIdentifier(modName) && !isJSReservedWord(modName) ? modName : `"${escMod}"`;
      sb.push(`    ${modKey}: __maybeDefault(__import${i}),\n`);
    }
    sb.push(`  }
))(new URL("${escapeString(options.basenameHint, CharCode.DoubleQuote)}.wasm", import.meta.url));
export const {
`);
    if (options.exportMemory) sb.push("  memory,\n");
    if (options.exportTable) sb.push("  table,\n");
    for (let i = 0, k = gcExports.length; i < k; ++i) {
      let expName = unchecked(gcExports[i]);
      if (expName == "default") {
        hasDefaultExport = true;
      } else if (isIdentifier(expName) && !isJSReservedWord(expName)) {
        sb.push("  ");
        sb.push(expName);
        sb.push(",\n");
      }
    }
    sb.push("} = __gc_module_exports;\n");
    if (hasDefaultExport) {
      sb.push("export default __gc_module_exports.default;\n");
    }
    if (importModuleNames.length > 0) {
      sb.push(`function __maybeDefault(module) {
  return typeof module.default === "object" && Object.keys(module).length == 1
    ? module.default
    : module;
}
`);
    }
  }

  return sb.join("");
}
