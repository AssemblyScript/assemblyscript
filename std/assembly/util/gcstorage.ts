// Internal WasmGC storage lowering intrinsics used by the standard library
// when ASC_OBJECT_MODEL == ObjectModel.GC. Centralized so prefix layouts and
// backing array shapes are never duplicated across stdlib files.

// Identity hash, null/ref-eq check & Function metadata
// @ts-ignore: decorator
@builtin export declare function __gc_identity_hash<T>(obj: T): u32;
// @ts-ignore: decorator
@builtin export declare function __gc_is_null<T>(obj: T): bool;
// @ts-ignore: decorator
@builtin export declare function __gc_ref_eq<T>(a: T, b: T): bool;
// @ts-ignore: decorator
@builtin export declare function __gc_fn_index<T>(fn: T): u32;

// String storage (canonical mutable i16 array, logical origin = 2)
// @ts-ignore: decorator
@builtin export declare function __gc_str_new(logicalLen: i32): string;
// @ts-ignore: decorator
@builtin export declare function __gc_str_len(s: string): i32;
// @ts-ignore: decorator
@builtin export declare function __gc_str_phys_len(s: string): i32;
// @ts-ignore: decorator
@builtin export declare function __gc_str_phys_get(s: string, physIdx: i32): u16;
// @ts-ignore: decorator
@builtin export declare function __gc_str_phys_set(s: string, physIdx: i32, codeUnit: u16): void;
// @ts-ignore: decorator
@builtin export declare function __gc_str_get(s: string, logicalIdx: i32): u16;
// @ts-ignore: decorator
@builtin export declare function __gc_str_set(s: string, logicalIdx: i32, codeUnit: u16): void;
// @ts-ignore: decorator
@builtin export declare function __gc_str_copy(dst: string, dstLogical: i32, src: string, srcLogical: i32, len: i32): void;
// @ts-ignore: decorator
@builtin export declare function __gc_str_fill(dst: string, dstLogical: i32, codeUnit: u16, len: i32): void;

// ArrayBuffer storage (branded mutable i8 array, logical origin = 4)
// @ts-ignore: decorator
@builtin export declare function __gc_ab_new(byteLen: i32): ArrayBuffer;
// @ts-ignore: decorator
@builtin export declare function __gc_ab_len(ab: ArrayBuffer): i32;
// @ts-ignore: decorator
@builtin export declare function __gc_ab_get_u8(ab: ArrayBuffer, byteOff: i32): u8;
// @ts-ignore: decorator
@builtin export declare function __gc_ab_get_i8(ab: ArrayBuffer, byteOff: i32): i8;
// @ts-ignore: decorator
@builtin export declare function __gc_ab_set_u8(ab: ArrayBuffer, byteOff: i32, val: u8): void;
// @ts-ignore: decorator
@builtin export declare function __gc_ab_copy(dst: ArrayBuffer, dstOff: i32, src: ArrayBuffer, srcOff: i32, len: i32): void;
// @ts-ignore: decorator
@builtin export declare function __gc_ab_fill(dst: ArrayBuffer, dstOff: i32, val: u8, len: i32): void;

// StaticArray<T> storage (numeric prefixed array OR reference wrapper + bare array)
// @ts-ignore: decorator
@builtin export declare function __gc_sa_new<T>(logicalLen: i32): StaticArray<T>;
// @ts-ignore: decorator
@builtin export declare function __gc_sa_len<T>(sa: StaticArray<T>): i32;
// @ts-ignore: decorator
@builtin export declare function __gc_sa_get<T>(sa: StaticArray<T>, logicalIdx: i32): T;
// @ts-ignore: decorator
@builtin export declare function __gc_sa_set<T>(sa: StaticArray<T>, logicalIdx: i32, val: T): void;
// @ts-ignore: decorator
@builtin export declare function __gc_sa_copy<T>(dst: StaticArray<T>, dstIdx: i32, src: StaticArray<T>, srcIdx: i32, len: i32): void;
// @ts-ignore: decorator
@builtin export declare function __gc_sa_fill<T>(dst: StaticArray<T>, dstIdx: i32, val: T, len: i32): void;

// Array<T> storage (struct <: $Obj with bare array payload + length_)
// @ts-ignore: decorator
@builtin export declare function __gc_arr_alloc<T>(arr: Array<T>, cap: i32, len: i32): void;
// @ts-ignore: decorator
@builtin export declare function __gc_arr_cap<T>(arr: Array<T>): i32;
// @ts-ignore: decorator
@builtin export declare function __gc_arr_len<T>(arr: Array<T>): i32;
// @ts-ignore: decorator
@builtin export declare function __gc_arr_set_len<T>(arr: Array<T>, len: i32): void;
// @ts-ignore: decorator
@builtin export declare function __gc_arr_get<T>(arr: Array<T>, idx: i32): T;
// @ts-ignore: decorator
@builtin export declare function __gc_arr_set<T>(arr: Array<T>, idx: i32, val: T): void;
// @ts-ignore: decorator
@builtin export declare function __gc_arr_clear<T>(arr: Array<T>, start: i32, len: i32): void;
// @ts-ignore: decorator
@builtin export declare function __gc_arr_copy<T>(dst: Array<T>, dstIdx: i32, src: Array<T>, srcIdx: i32, len: i32): void;
// @ts-ignore: decorator
@builtin export declare function __gc_arr_fill<T>(arr: Array<T>, start: i32, val: T, len: i32): void;
// @ts-ignore: decorator
@builtin export declare function __gc_arr_grow<T>(arr: Array<T>, newCap: i32, copyLen: i32): void;

// Map<K, V> parallel-array storage
// @ts-ignore: decorator
@builtin export declare function __gc_map_alloc<K, V>(m: Map<K, V>, bucketCount: i32, entryCap: i32): void;
// @ts-ignore: decorator
@builtin export declare function __gc_map_get_mask<K, V>(m: Map<K, V>): u32;
// @ts-ignore: decorator
@builtin export declare function __gc_map_get_cap<K, V>(m: Map<K, V>): i32;
// @ts-ignore: decorator
@builtin export declare function __gc_map_get_offset<K, V>(m: Map<K, V>): i32;
// @ts-ignore: decorator
@builtin export declare function __gc_map_set_offset<K, V>(m: Map<K, V>, v: i32): void;
// @ts-ignore: decorator
@builtin export declare function __gc_map_get_count<K, V>(m: Map<K, V>): i32;
// @ts-ignore: decorator
@builtin export declare function __gc_map_set_count<K, V>(m: Map<K, V>, v: i32): void;
// @ts-ignore: decorator
@builtin export declare function __gc_map_bucket_get<K, V>(m: Map<K, V>, bIdx: i32): i32;
// @ts-ignore: decorator
@builtin export declare function __gc_map_bucket_set<K, V>(m: Map<K, V>, bIdx: i32, entryIdx: i32): void;
// @ts-ignore: decorator
@builtin export declare function __gc_map_key_get<K, V>(m: Map<K, V>, eIdx: i32): K;
// @ts-ignore: decorator
@builtin export declare function __gc_map_key_set<K, V>(m: Map<K, V>, eIdx: i32, k: K): void;
// @ts-ignore: decorator
@builtin export declare function __gc_map_val_get<K, V>(m: Map<K, V>, eIdx: i32): V;
// @ts-ignore: decorator
@builtin export declare function __gc_map_val_set<K, V>(m: Map<K, V>, eIdx: i32, v: V): void;
// @ts-ignore: decorator
@builtin export declare function __gc_map_hash_get<K, V>(m: Map<K, V>, eIdx: i32): u32;
// @ts-ignore: decorator
@builtin export declare function __gc_map_hash_set<K, V>(m: Map<K, V>, eIdx: i32, h: u32): void;
// @ts-ignore: decorator
@builtin export declare function __gc_map_next_get<K, V>(m: Map<K, V>, eIdx: i32): i32;
// @ts-ignore: decorator
@builtin export declare function __gc_map_next_set<K, V>(m: Map<K, V>, eIdx: i32, nextIdx: i32): void;
// @ts-ignore: decorator
@builtin export declare function __gc_map_state_get<K, V>(m: Map<K, V>, eIdx: i32): u8;
// @ts-ignore: decorator
@builtin export declare function __gc_map_state_set<K, V>(m: Map<K, V>, eIdx: i32, state: u8): void;
// @ts-ignore: decorator
@builtin export declare function __gc_map_clear_slot<K, V>(m: Map<K, V>, eIdx: i32): void;
// @ts-ignore: decorator
@builtin export declare function __gc_map_publish<K, V>(dst: Map<K, V>, src: Map<K, V>): void;

// Set<T> parallel-array storage
// @ts-ignore: decorator
@builtin export declare function __gc_set_alloc<T>(s: Set<T>, bucketCount: i32, entryCap: i32): void;
// @ts-ignore: decorator
@builtin export declare function __gc_set_get_mask<T>(s: Set<T>): u32;
// @ts-ignore: decorator
@builtin export declare function __gc_set_get_cap<T>(s: Set<T>): i32;
// @ts-ignore: decorator
@builtin export declare function __gc_set_get_offset<T>(s: Set<T>): i32;
// @ts-ignore: decorator
@builtin export declare function __gc_set_set_offset<T>(s: Set<T>, v: i32): void;
// @ts-ignore: decorator
@builtin export declare function __gc_set_get_count<T>(s: Set<T>): i32;
// @ts-ignore: decorator
@builtin export declare function __gc_set_set_count<T>(s: Set<T>, v: i32): void;
// @ts-ignore: decorator
@builtin export declare function __gc_set_bucket_get<T>(s: Set<T>, bIdx: i32): i32;
// @ts-ignore: decorator
@builtin export declare function __gc_set_bucket_set<T>(s: Set<T>, bIdx: i32, entryIdx: i32): void;
// @ts-ignore: decorator
@builtin export declare function __gc_set_key_get<T>(s: Set<T>, eIdx: i32): T;
// @ts-ignore: decorator
@builtin export declare function __gc_set_key_set<T>(s: Set<T>, eIdx: i32, k: T): void;
// @ts-ignore: decorator
@builtin export declare function __gc_set_hash_get<T>(s: Set<T>, eIdx: i32): u32;
// @ts-ignore: decorator
@builtin export declare function __gc_set_hash_set<T>(s: Set<T>, eIdx: i32, h: u32): void;
// @ts-ignore: decorator
@builtin export declare function __gc_set_next_get<T>(s: Set<T>, eIdx: i32): i32;
// @ts-ignore: decorator
@builtin export declare function __gc_set_next_set<T>(s: Set<T>, eIdx: i32, nextIdx: i32): void;
// @ts-ignore: decorator
@builtin export declare function __gc_set_state_get<T>(s: Set<T>, eIdx: i32): u8;
// @ts-ignore: decorator
@builtin export declare function __gc_set_state_set<T>(s: Set<T>, eIdx: i32, state: u8): void;
// @ts-ignore: decorator
@builtin export declare function __gc_set_clear_slot<T>(s: Set<T>, eIdx: i32): void;
// @ts-ignore: decorator
@builtin export declare function __gc_set_publish<T>(dst: Set<T>, src: Set<T>): void;

// TypedArray & DataView storage (Default prefixed ArrayBuffer & Native typed GC array profiles)
// @ts-ignore: decorator
@builtin export declare function __gc_view_init<V>(view: V, buf: ArrayBuffer, byteOffset: i32, byteLength: i32): void;
// @ts-ignore: decorator
@builtin export declare function __gc_view_buffer<V>(view: V): ArrayBuffer;
// @ts-ignore: decorator
@builtin export declare function __gc_view_byte_offset<V>(view: V): i32;
// @ts-ignore: decorator
@builtin export declare function __gc_view_byte_length<V>(view: V): i32;
// @ts-ignore: decorator
@builtin export declare function __gc_nview_alloc<V, T>(view: V, len: i32): void;
// @ts-ignore: decorator
@builtin export declare function __gc_nview_subarray<V, T>(dst: V, src: V, offset: i32, len: i32): void;
// @ts-ignore: decorator
@builtin export declare function __gc_nview_len<V>(view: V): i32;
// @ts-ignore: decorator
@builtin export declare function __gc_nview_get<V, T>(view: V, idx: i32): T;
// @ts-ignore: decorator
@builtin export declare function __gc_nview_set<V, T>(view: V, idx: i32, val: T): void;
// @ts-ignore: decorator
@builtin export declare function __gc_nview_copy<V, T>(dst: V, dstIdx: i32, src: V, srcIdx: i32, len: i32): void;
// @ts-ignore: decorator
@builtin export declare function __gc_nview_fill<V, T>(view: V, idx: i32, val: T, len: i32): void;
// @ts-ignore: decorator
@builtin export declare function __gc_diag_native_typedarray(opName: string): void;
