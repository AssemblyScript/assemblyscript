// This file is shared with the compiler and must remain portable

/** Managed object memory model. */
export const enum ObjectModel {
  /** Linear memory objects managed by AssemblyScript runtime (default). */
  Linear = 0,
  /** WebAssembly GC managed objects (structs and arrays). */
  GC = 1,
}

/** TypedArray backing storage profile for WasmGC mode. */
export const enum TypedArrayProfile {
  /** Shared prefixed ArrayBuffer backing storage (default). */
  Default = 0,
  /** Native typed GC array backing storage with element offset and length. */
  Native = 1,
}

/** Host reporting and string interop profile for WasmGC mode. */
export const enum BindingProfile {
  /** Portable UTF-16LE linear scratch span ABI (baseline). */
  Portable = 0,
  /** WebAssembly JS string builtins ABI (wasm:js-string). */
  JsString = 1,
}
