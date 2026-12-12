// WasmGC Map<K, V>, Set<T>, and String content-hash helpers.

import { HASH } from "./hash";
import { E_KEYNOTFOUND } from "./error";
import {
  __gc_is_null,
  __gc_str_phys_len,
  __gc_str_phys_get,
  __gc_map_alloc,
  __gc_map_get_mask,
  __gc_map_get_cap,
  __gc_map_get_offset,
  __gc_map_set_offset,
  __gc_map_get_count,
  __gc_map_set_count,
  __gc_map_bucket_get,
  __gc_map_bucket_set,
  __gc_map_key_get,
  __gc_map_key_set,
  __gc_map_val_get,
  __gc_map_val_set,
  __gc_map_hash_get,
  __gc_map_hash_set,
  __gc_map_next_get,
  __gc_map_next_set,
  __gc_map_state_get,
  __gc_map_state_set,
  __gc_map_clear_slot,
  __gc_map_publish,
  __gc_set_alloc,
  __gc_set_get_mask,
  __gc_set_get_cap,
  __gc_set_get_offset,
  __gc_set_set_offset,
  __gc_set_get_count,
  __gc_set_set_count,
  __gc_set_bucket_get,
  __gc_set_bucket_set,
  __gc_set_key_get,
  __gc_set_key_set,
  __gc_set_hash_get,
  __gc_set_hash_set,
  __gc_set_next_get,
  __gc_set_next_set,
  __gc_set_state_get,
  __gc_set_state_set,
  __gc_set_clear_slot,
  __gc_set_publish
} from "./gcstorage";

// @ts-ignore: decorator
@inline const GC_STATE_OCCUPIED: u8 = 1;
// @ts-ignore: decorator
@inline const GC_STATE_TOMBSTONE: u8 = 2;
// @ts-ignore: decorator
@inline const INITIAL_CAPACITY = 4;
// @ts-ignore: decorator
@inline const FILL_FACTOR_N = 8;
// @ts-ignore: decorator
@inline const FILL_FACTOR_D = 3;
// @ts-ignore: decorator
@inline const FREE_FACTOR_N = 3;
// @ts-ignore: decorator
@inline const FREE_FACTOR_D = 4;

// @ts-ignore: decorator
@inline const XXH32_P1: u32 = 2654435761;
// @ts-ignore: decorator
@inline const XXH32_P2: u32 = 2246822519;
// @ts-ignore: decorator
@inline const XXH32_P3: u32 = 3266489917;
// @ts-ignore: decorator
@inline const XXH32_P4: u32 = 668265263;
// @ts-ignore: decorator
@inline const XXH32_P5: u32 = 374761393;

// @ts-ignore: decorator
@inline function xxhMix(h: u32, key: u32): u32 {
  return rotl(h + key * XXH32_P2, 13) * XXH32_P1;
}

export function gcHashStr(key: string): u32 {
  if (__gc_is_null(key)) return 0;
  let end = __gc_str_phys_len(key);
  let len: u32 = <u32>(end - 2) << 1;
  let h: u32 = len;
  let p = 2;
  if (len >= 16) {
    let s1 = XXH32_P1 + XXH32_P2;
    let s2 = XXH32_P2;
    let s3: u32 = 0;
    let s4 = 0 - XXH32_P1;
    let limit = end - 8;
    while (p <= limit) {
      let w1 = <u32>__gc_str_phys_get(key, p    ) | (<u32>__gc_str_phys_get(key, p + 1) << 16);
      let w2 = <u32>__gc_str_phys_get(key, p + 2) | (<u32>__gc_str_phys_get(key, p + 3) << 16);
      let w3 = <u32>__gc_str_phys_get(key, p + 4) | (<u32>__gc_str_phys_get(key, p + 5) << 16);
      let w4 = <u32>__gc_str_phys_get(key, p + 6) | (<u32>__gc_str_phys_get(key, p + 7) << 16);
      s1 = xxhMix(s1, w1);
      s2 = xxhMix(s2, w2);
      s3 = xxhMix(s3, w3);
      s4 = xxhMix(s4, w4);
      p += 8;
    }
    h += rotl(s1, 1) + rotl(s2, 7) + rotl(s3, 12) + rotl(s4, 18);
  } else {
    h += XXH32_P5;
  }
  let limit2 = end - 2;
  while (p <= limit2) {
    let w = <u32>__gc_str_phys_get(key, p) | (<u32>__gc_str_phys_get(key, p + 1) << 16);
    h += w * XXH32_P3;
    h = rotl(h, 17) * XXH32_P4;
    p += 2;
  }
  if (p < end) {
    let c = <u32>__gc_str_phys_get(key, p);
    h += (c & 0xff) * XXH32_P5;
    h = rotl(h, 11) * XXH32_P1;
    h += (c >> 8) * XXH32_P5;
    h = rotl(h, 11) * XXH32_P1;
  }
  h ^= h >> 15;
  h *= XXH32_P2;
  h ^= h >> 13;
  h *= XXH32_P3;
  h ^= h >> 16;
  return h;
}

// === Map<K, V> ===

function gcMapFind<K, V>(m: Map<K, V>, key: K, hashCode: u32): i32 {
  let idx = __gc_map_bucket_get<K, V>(m, <i32>(hashCode & __gc_map_get_mask<K, V>(m)));
  while (idx >= 0) {
    if (
      __gc_map_state_get<K, V>(m, idx) == GC_STATE_OCCUPIED &&
      __gc_map_key_get<K, V>(m, idx) == key
    ) {
      return idx;
    }
    idx = __gc_map_next_get<K, V>(m, idx);
  }
  return -1;
}

function gcMapRehash<K, V>(m: Map<K, V>, newBucketsMask: u32): void {
  let newBucketsCap = <i32>(newBucketsMask + 1);
  let newEntriesCap = <i32>((<u64><u32>newBucketsCap * <u64>FILL_FACTOR_N) / <u64>FILL_FACTOR_D);
  let fresh = new Map<K, V>();
  __gc_map_alloc<K, V>(fresh, newBucketsCap, newEntriesCap);
  let oldOffset = __gc_map_get_offset<K, V>(m);
  let newIdx = 0;
  for (let i = 0; i < oldOffset; ++i) {
    if (__gc_map_state_get<K, V>(m, i) == GC_STATE_OCCUPIED) {
      let h = __gc_map_hash_get<K, V>(m, i);
      let bIdx = <i32>(h & newBucketsMask);
      __gc_map_key_set<K, V>(fresh, newIdx, __gc_map_key_get<K, V>(m, i));
      __gc_map_val_set<K, V>(fresh, newIdx, __gc_map_val_get<K, V>(m, i));
      __gc_map_hash_set<K, V>(fresh, newIdx, h);
      __gc_map_next_set<K, V>(fresh, newIdx, __gc_map_bucket_get<K, V>(fresh, bIdx));
      __gc_map_state_set<K, V>(fresh, newIdx, GC_STATE_OCCUPIED);
      __gc_map_bucket_set<K, V>(fresh, bIdx, newIdx);
      ++newIdx;
    }
  }
  __gc_map_set_offset<K, V>(fresh, newIdx);
  __gc_map_set_count<K, V>(fresh, newIdx);
  __gc_map_publish<K, V>(m, fresh);
}

export function gcMapInit<K, V>(m: Map<K, V>): void {
  __gc_map_alloc<K, V>(m, INITIAL_CAPACITY, INITIAL_CAPACITY);
}

export function gcMapHas<K, V>(m: Map<K, V>, key: K): bool {
  return gcMapFind<K, V>(m, key, HASH<K>(key)) >= 0;
}

export function gcMapGet<K, V>(m: Map<K, V>, key: K): V {
  let idx = gcMapFind<K, V>(m, key, HASH<K>(key));
  if (idx < 0) throw new Error(E_KEYNOTFOUND);
  return __gc_map_val_get<K, V>(m, idx);
}

export function gcMapSet<K, V>(m: Map<K, V>, key: K, value: V): Map<K, V> {
  let hashCode = HASH<K>(key);
  let idx = gcMapFind<K, V>(m, key, hashCode);
  if (idx >= 0) {
    __gc_map_val_set<K, V>(m, idx, value);
    return m;
  }
  let offset = __gc_map_get_offset<K, V>(m);
  let cap = __gc_map_get_cap<K, V>(m);
  if (offset == cap) {
    let count = __gc_map_get_count<K, V>(m);
    let mask = __gc_map_get_mask<K, V>(m);
    gcMapRehash<K, V>(m, count < cap * FREE_FACTOR_N / FREE_FACTOR_D ? mask : (mask << 1) | 1);
    offset = __gc_map_get_offset<K, V>(m);
  }
  let bIdx = <i32>(hashCode & __gc_map_get_mask<K, V>(m));
  __gc_map_key_set<K, V>(m, offset, key);
  __gc_map_val_set<K, V>(m, offset, value);
  __gc_map_hash_set<K, V>(m, offset, hashCode);
  __gc_map_next_set<K, V>(m, offset, __gc_map_bucket_get<K, V>(m, bIdx));
  __gc_map_state_set<K, V>(m, offset, GC_STATE_OCCUPIED);
  __gc_map_bucket_set<K, V>(m, bIdx, offset);
  __gc_map_set_offset<K, V>(m, offset + 1);
  __gc_map_set_count<K, V>(m, __gc_map_get_count<K, V>(m) + 1);
  return m;
}

export function gcMapDelete<K, V>(m: Map<K, V>, key: K): bool {
  let idx = gcMapFind<K, V>(m, key, HASH<K>(key));
  if (idx < 0) return false;
  __gc_map_state_set<K, V>(m, idx, GC_STATE_TOMBSTONE);
  __gc_map_clear_slot<K, V>(m, idx);
  let newCount = __gc_map_get_count<K, V>(m) - 1;
  __gc_map_set_count<K, V>(m, newCount);
  let halfMask = __gc_map_get_mask<K, V>(m) >> 1;
  if (
    halfMask + 1 >= max<u32>(INITIAL_CAPACITY, <u32>newCount) &&
    newCount < __gc_map_get_cap<K, V>(m) * FREE_FACTOR_N / FREE_FACTOR_D
  ) {
    gcMapRehash<K, V>(m, halfMask);
  }
  return true;
}

export function gcMapKeys<K, V>(m: Map<K, V>): K[] {
  let size = __gc_map_get_offset<K, V>(m);
  let keys = new Array<K>(__gc_map_get_count<K, V>(m));
  let length = 0;
  for (let i = 0; i < size; ++i) {
    if (__gc_map_state_get<K, V>(m, i) == GC_STATE_OCCUPIED) {
      unchecked(keys[length++] = __gc_map_key_get<K, V>(m, i));
    }
  }
  return keys;
}

export function gcMapValues<K, V>(m: Map<K, V>): V[] {
  let size = __gc_map_get_offset<K, V>(m);
  let values = new Array<V>(__gc_map_get_count<K, V>(m));
  let length = 0;
  for (let i = 0; i < size; ++i) {
    if (__gc_map_state_get<K, V>(m, i) == GC_STATE_OCCUPIED) {
      unchecked(values[length++] = __gc_map_val_get<K, V>(m, i));
    }
  }
  return values;
}

// === Set<T> ===

function gcSetFind<T>(s: Set<T>, key: T, hashCode: u32): i32 {
  let idx = __gc_set_bucket_get<T>(s, <i32>(hashCode & __gc_set_get_mask<T>(s)));
  while (idx >= 0) {
    if (
      __gc_set_state_get<T>(s, idx) == GC_STATE_OCCUPIED &&
      __gc_set_key_get<T>(s, idx) == key
    ) {
      return idx;
    }
    idx = __gc_set_next_get<T>(s, idx);
  }
  return -1;
}

function gcSetRehash<T>(s: Set<T>, newBucketsMask: u32): void {
  let newBucketsCap = <i32>(newBucketsMask + 1);
  let newEntriesCap = <i32>((<u64><u32>newBucketsCap * <u64>FILL_FACTOR_N) / <u64>FILL_FACTOR_D);
  let fresh = new Set<T>();
  __gc_set_alloc<T>(fresh, newBucketsCap, newEntriesCap);
  let oldOffset = __gc_set_get_offset<T>(s);
  let newIdx = 0;
  for (let i = 0; i < oldOffset; ++i) {
    if (__gc_set_state_get<T>(s, i) == GC_STATE_OCCUPIED) {
      let h = __gc_set_hash_get<T>(s, i);
      let bIdx = <i32>(h & newBucketsMask);
      __gc_set_key_set<T>(fresh, newIdx, __gc_set_key_get<T>(s, i));
      __gc_set_hash_set<T>(fresh, newIdx, h);
      __gc_set_next_set<T>(fresh, newIdx, __gc_set_bucket_get<T>(fresh, bIdx));
      __gc_set_state_set<T>(fresh, newIdx, GC_STATE_OCCUPIED);
      __gc_set_bucket_set<T>(fresh, bIdx, newIdx);
      ++newIdx;
    }
  }
  __gc_set_set_offset<T>(fresh, newIdx);
  __gc_set_set_count<T>(fresh, newIdx);
  __gc_set_publish<T>(s, fresh);
}

export function gcSetInit<T>(s: Set<T>): void {
  __gc_set_alloc<T>(s, INITIAL_CAPACITY, INITIAL_CAPACITY);
}

export function gcSetHas<T>(s: Set<T>, key: T): bool {
  return gcSetFind<T>(s, key, HASH<T>(key)) >= 0;
}

export function gcSetAdd<T>(s: Set<T>, key: T): Set<T> {
  let hashCode = HASH<T>(key);
  if (gcSetFind<T>(s, key, hashCode) < 0) {
    let offset = __gc_set_get_offset<T>(s);
    let cap = __gc_set_get_cap<T>(s);
    if (offset == cap) {
      let count = __gc_set_get_count<T>(s);
      let mask = __gc_set_get_mask<T>(s);
      gcSetRehash<T>(s, count < cap * FREE_FACTOR_N / FREE_FACTOR_D ? mask : (mask << 1) | 1);
      offset = __gc_set_get_offset<T>(s);
    }
    let bIdx = <i32>(hashCode & __gc_set_get_mask<T>(s));
    __gc_set_key_set<T>(s, offset, key);
    __gc_set_hash_set<T>(s, offset, hashCode);
    __gc_set_next_set<T>(s, offset, __gc_set_bucket_get<T>(s, bIdx));
    __gc_set_state_set<T>(s, offset, GC_STATE_OCCUPIED);
    __gc_set_bucket_set<T>(s, bIdx, offset);
    __gc_set_set_offset<T>(s, offset + 1);
    __gc_set_set_count<T>(s, __gc_set_get_count<T>(s) + 1);
  }
  return s;
}

export function gcSetDelete<T>(s: Set<T>, key: T): bool {
  let idx = gcSetFind<T>(s, key, HASH<T>(key));
  if (idx < 0) return false;
  __gc_set_state_set<T>(s, idx, GC_STATE_TOMBSTONE);
  __gc_set_clear_slot<T>(s, idx);
  let newCount = __gc_set_get_count<T>(s) - 1;
  __gc_set_set_count<T>(s, newCount);
  let halfMask = __gc_set_get_mask<T>(s) >> 1;
  if (
    halfMask + 1 >= max<u32>(INITIAL_CAPACITY, <u32>newCount) &&
    newCount < __gc_set_get_cap<T>(s) * FREE_FACTOR_N / FREE_FACTOR_D
  ) {
    gcSetRehash<T>(s, halfMask);
  }
  return true;
}

export function gcSetValues<T>(s: Set<T>): T[] {
  let size = __gc_set_get_offset<T>(s);
  let values = new Array<T>(__gc_set_get_count<T>(s));
  let length = 0;
  for (let i = 0; i < size; ++i) {
    if (__gc_set_state_get<T>(s, i) == GC_STATE_OCCUPIED) {
      unchecked(values[length++] = __gc_set_key_get<T>(s, i));
    }
  }
  return values;
}
