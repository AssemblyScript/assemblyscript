// WasmGC Array<T> and StaticArray<T> storage & algorithm helpers.

import { E_INDEXOUTOFRANGE, E_INVALIDLENGTH, E_EMPTYARRAY, E_HOLEYARRAY } from "./error";
import {
  __gc_is_null,
  __gc_sa_new,
  __gc_sa_len,
  __gc_sa_get,
  __gc_sa_set,
  __gc_sa_copy,
  __gc_sa_fill,
  __gc_arr_alloc,
  __gc_arr_cap,
  __gc_arr_len,
  __gc_arr_set_len,
  __gc_arr_get,
  __gc_arr_set,
  __gc_arr_clear,
  __gc_arr_copy,
  __gc_arr_fill,
  __gc_arr_grow
} from "./gcstorage";

// @ts-ignore: decorator
@inline const GC_ARR_MIN_SIZE: i32 = 8;
// @ts-ignore: decorator
@inline const GC_ARR_MAX_LEN: i32 = 1 << 28;

function gcArrEnsureCap<T>(arr: Array<T>, newSize: i32, canGrow: bool = true): void {
  let oldCap = __gc_arr_cap<T>(arr);
  if (<u32>newSize > <u32>oldCap) {
    if (<u32>newSize > <u32>GC_ARR_MAX_LEN) throw new RangeError(E_INVALIDLENGTH);
    let newCap = max(newSize, GC_ARR_MIN_SIZE);
    if (canGrow) newCap = max(min(oldCap << 1, GC_ARR_MAX_LEN), newCap);
    __gc_arr_grow<T>(arr, newCap, __gc_arr_len<T>(arr));
  }
}

// === Array<T> ===

export function gcArrInit<T>(arr: Array<T>, length: i32): void {
  if (<u32>length > <u32>GC_ARR_MAX_LEN) throw new RangeError(E_INVALIDLENGTH);
  __gc_arr_alloc<T>(arr, max(length, GC_ARR_MIN_SIZE), length);
}

export function gcArrSetLen<T>(arr: Array<T>, newLength: i32): void {
  if (<u32>newLength > <u32>GC_ARR_MAX_LEN) throw new RangeError(E_INVALIDLENGTH);
  let oldLen = __gc_arr_len<T>(arr);
  if (newLength > oldLen) {
    gcArrEnsureCap<T>(arr, newLength, false);
  } else if (newLength < oldLen && isReference<T>()) {
    __gc_arr_clear<T>(arr, newLength, oldLen - newLength);
  }
  __gc_arr_set_len<T>(arr, newLength);
}

export function gcArrGet<T>(arr: Array<T>, index: i32): T {
  if (<u32>index >= <u32>__gc_arr_len<T>(arr)) throw new RangeError(E_INDEXOUTOFRANGE);
  let value = __gc_arr_get<T>(arr, index);
  if (isReference<T>() && !isNullable<T>() && __gc_is_null<T>(value)) throw new Error(E_HOLEYARRAY);
  return value;
}

export function gcArrSet<T>(arr: Array<T>, index: i32, value: T): void {
  let len = __gc_arr_len<T>(arr);
  if (<u32>index >= <u32>len) {
    if (index < 0) throw new RangeError(E_INDEXOUTOFRANGE);
    if (<u32>index >= <u32>GC_ARR_MAX_LEN) throw new RangeError(E_INVALIDLENGTH);
    gcArrEnsureCap<T>(arr, index + 1);
    __gc_arr_set_len<T>(arr, index + 1);
  }
  __gc_arr_set<T>(arr, index, value);
}

export function gcArrAt<T>(arr: Array<T>, index: i32): T {
  let len = __gc_arr_len<T>(arr);
  index += select(0, len, index >= 0);
  if (<u32>index >= <u32>len) throw new RangeError(E_INDEXOUTOFRANGE);
  let value = __gc_arr_get<T>(arr, index);
  if (isReference<T>() && !isNullable<T>() && __gc_is_null<T>(value)) throw new Error(E_HOLEYARRAY);
  return value;
}

export function gcArrFill<T>(arr: Array<T>, value: T, start: i32, end: i32): Array<T> {
  let len = __gc_arr_len<T>(arr);
  start = start < 0 ? max(len + start, 0) : min(start, len);
  end   = end   < 0 ? max(len + end,   0) : min(end,   len);
  if (end > start) __gc_arr_fill<T>(arr, start, value, end - start);
  return arr;
}

export function gcArrIncludes<T>(arr: Array<T>, value: T, fromIndex: i32): bool {
  if (!isFloat<T>()) return gcArrIndexOf<T>(arr, value, fromIndex) >= 0;
  let len = __gc_arr_len<T>(arr);
  if (len == 0 || fromIndex >= len) return false;
  if (fromIndex < 0) fromIndex = max(len + fromIndex, 0);
  while (fromIndex < len) {
    let elem = __gc_arr_get<T>(arr, fromIndex);
    // @ts-ignore
    if (elem == value || isNaN(elem) & isNaN(value)) return true;
    ++fromIndex;
  }
  return false;
}

export function gcArrIndexOf<T>(arr: Array<T>, value: T, fromIndex: i32): i32 {
  let len = __gc_arr_len<T>(arr);
  if (len == 0 || fromIndex >= len) return -1;
  if (fromIndex < 0) fromIndex = max(len + fromIndex, 0);
  while (fromIndex < len) {
    if (__gc_arr_get<T>(arr, fromIndex) == value) return fromIndex;
    ++fromIndex;
  }
  return -1;
}

export function gcArrLastIndexOf<T>(arr: Array<T>, value: T, fromIndex: i32): i32 {
  let len = __gc_arr_len<T>(arr);
  if (len == 0) return -1;
  if (fromIndex < 0) fromIndex = len + fromIndex;
  else if (fromIndex >= len) fromIndex = len - 1;
  while (fromIndex >= 0) {
    if (__gc_arr_get<T>(arr, fromIndex) == value) return fromIndex;
    --fromIndex;
  }
  return -1;
}

export function gcArrPush<T>(arr: Array<T>, value: T): i32 {
  let oldLen = __gc_arr_len<T>(arr);
  let len = oldLen + 1;
  gcArrEnsureCap<T>(arr, len);
  __gc_arr_set<T>(arr, oldLen, value);
  __gc_arr_set_len<T>(arr, len);
  return len;
}

export function gcArrConcat<T>(arr: Array<T>, other: Array<T>): Array<T> {
  let thisLen = __gc_arr_len<T>(arr);
  let otherLen = __gc_arr_len<T>(other);
  let outLen = thisLen + otherLen;
  if (<u32>outLen > <u32>GC_ARR_MAX_LEN) throw new Error(E_INVALIDLENGTH);
  let out = new Array<T>(outLen);
  if (thisLen > 0) __gc_arr_copy<T>(out, 0, arr, 0, thisLen);
  if (otherLen > 0) __gc_arr_copy<T>(out, thisLen, other, 0, otherLen);
  return out;
}

export function gcArrCopyWithin<T>(arr: Array<T>, target: i32, start: i32, end: i32): Array<T> {
  let len = __gc_arr_len<T>(arr);
  end = min<i32>(end, len);
  let to = target < 0 ? max(len + target, 0) : min(target, len);
  let from = start < 0 ? max(len + start, 0) : min(start, len);
  let last = end < 0 ? max(len + end, 0) : min(end, len);
  let count = min(last - from, len - to);
  if (count > 0) __gc_arr_copy<T>(arr, to, arr, from, count);
  return arr;
}

export function gcArrPop<T>(arr: Array<T>): T {
  let len = __gc_arr_len<T>(arr);
  if (len < 1) throw new RangeError(E_EMPTYARRAY);
  --len;
  let val = __gc_arr_get<T>(arr, len);
  if (isReference<T>()) __gc_arr_clear<T>(arr, len, 1);
  __gc_arr_set_len<T>(arr, len);
  return val;
}

export function gcArrShift<T>(arr: Array<T>): T {
  let len = __gc_arr_len<T>(arr);
  if (len < 1) throw new RangeError(E_EMPTYARRAY);
  let elem = __gc_arr_get<T>(arr, 0);
  let lastIndex = len - 1;
  if (lastIndex > 0) __gc_arr_copy<T>(arr, 0, arr, 1, lastIndex);
  __gc_arr_clear<T>(arr, lastIndex, 1);
  __gc_arr_set_len<T>(arr, lastIndex);
  return elem;
}

export function gcArrUnshift<T>(arr: Array<T>, value: T): i32 {
  let oldLen = __gc_arr_len<T>(arr);
  let len = oldLen + 1;
  gcArrEnsureCap<T>(arr, len);
  if (oldLen > 0) __gc_arr_copy<T>(arr, 1, arr, 0, oldLen);
  __gc_arr_set<T>(arr, 0, value);
  __gc_arr_set_len<T>(arr, len);
  return len;
}

export function gcArrSlice<T>(arr: Array<T>, start: i32, end: i32): Array<T> {
  let len = __gc_arr_len<T>(arr);
  start = start < 0 ? max(start + len, 0) : min(start, len);
  end   = end   < 0 ? max(end   + len, 0) : min(end  , len);
  len = max(end - start, 0);
  let slice = new Array<T>(len);
  if (len > 0) __gc_arr_copy<T>(slice, 0, arr, start, len);
  return slice;
}

export function gcArrSplice<T>(arr: Array<T>, start: i32, deleteCount: i32): Array<T> {
  let len = __gc_arr_len<T>(arr);
  start = start < 0 ? max<i32>(len + start, 0) : min<i32>(start, len);
  deleteCount = max<i32>(min<i32>(deleteCount, len - start), 0);
  let result = new Array<T>(deleteCount);
  if (deleteCount > 0) __gc_arr_copy<T>(result, 0, arr, start, deleteCount);
  let offset = start + deleteCount;
  let tail = len - offset;
  if (tail > 0) __gc_arr_copy<T>(arr, start, arr, offset, tail);
  let newLen = len - deleteCount;
  if (deleteCount > 0 && isReference<T>()) __gc_arr_clear<T>(arr, newLen, deleteCount);
  __gc_arr_set_len<T>(arr, newLen);
  return result;
}

export function gcArrReverse<T>(arr: Array<T>): Array<T> {
  let i = 0, j = __gc_arr_len<T>(arr) - 1;
  while (i < j) {
    let tmp = __gc_arr_get<T>(arr, i);
    __gc_arr_set<T>(arr, i, __gc_arr_get<T>(arr, j));
    __gc_arr_set<T>(arr, j, tmp);
    ++i; --j;
  }
  return arr;
}

export function gcArrSort<T>(arr: Array<T>, comparator: (a: T, b: T) => i32): Array<T> {
  SORT_INDEXED<Array<T>, T>(arr, __gc_arr_len<T>(arr), comparator);
  return arr;
}

export function gcArrEvery<T>(arr: Array<T>, fn: (v: T, i: i32, a: Array<T>) => bool): bool {
  for (let i = 0, len = __gc_arr_len<T>(arr); i < min(len, __gc_arr_len<T>(arr)); ++i) {
    if (!fn(__gc_arr_get<T>(arr, i), i, arr)) return false;
  }
  return true;
}

export function gcArrSome<T>(arr: Array<T>, fn: (v: T, i: i32, a: Array<T>) => bool): bool {
  for (let i = 0, len = __gc_arr_len<T>(arr); i < min(len, __gc_arr_len<T>(arr)); ++i) {
    if (fn(__gc_arr_get<T>(arr, i), i, arr)) return true;
  }
  return false;
}

export function gcArrFindIndex<T>(arr: Array<T>, fn: (v: T, i: i32, a: Array<T>) => bool): i32 {
  for (let i = 0, len = __gc_arr_len<T>(arr); i < min(len, __gc_arr_len<T>(arr)); ++i) {
    if (fn(__gc_arr_get<T>(arr, i), i, arr)) return i;
  }
  return -1;
}

export function gcArrFindLastIndex<T>(arr: Array<T>, fn: (v: T, i: i32, a: Array<T>) => bool): i32 {
  for (let i = __gc_arr_len<T>(arr) - 1; i >= 0; --i) {
    let curLen = __gc_arr_len<T>(arr);
    if (i >= curLen) {
      i = curLen - 1;
      if (i < 0) break;
    }
    if (fn(__gc_arr_get<T>(arr, i), i, arr)) return i;
  }
  return -1;
}

export function gcArrForEach<T>(arr: Array<T>, fn: (v: T, i: i32, a: Array<T>) => void): void {
  for (let i = 0, len = __gc_arr_len<T>(arr); i < min(len, __gc_arr_len<T>(arr)); ++i) {
    fn(__gc_arr_get<T>(arr, i), i, arr);
  }
}

export function gcArrMap<T, U>(arr: Array<T>, fn: (v: T, i: i32, a: Array<T>) => U): Array<U> {
  let len = __gc_arr_len<T>(arr);
  let out = new Array<U>(len);
  for (let i = 0; i < min(len, __gc_arr_len<T>(arr)); ++i) {
    __gc_arr_set<U>(out, i, fn(__gc_arr_get<T>(arr, i), i, arr));
  }
  return out;
}

export function gcArrFilter<T>(arr: Array<T>, fn: (v: T, i: i32, a: Array<T>) => bool): Array<T> {
  let result = new Array<T>(0);
  for (let i = 0, len = __gc_arr_len<T>(arr); i < min(len, __gc_arr_len<T>(arr)); ++i) {
    let val = __gc_arr_get<T>(arr, i);
    if (fn(val, i, arr)) result.push(val);
  }
  return result;
}

export function gcArrReduce<T, U>(arr: Array<T>, fn: (acc: U, v: T, i: i32, a: Array<T>) => U, acc: U): U {
  for (let i = 0, len = __gc_arr_len<T>(arr); i < min(len, __gc_arr_len<T>(arr)); ++i) {
    acc = fn(acc, __gc_arr_get<T>(arr, i), i, arr);
  }
  return acc;
}

export function gcArrReduceRight<T, U>(arr: Array<T>, fn: (acc: U, v: T, i: i32, a: Array<T>) => U, acc: U): U {
  for (let i = __gc_arr_len<T>(arr) - 1; i >= 0; --i) {
    let curLen = __gc_arr_len<T>(arr);
    if (i >= curLen) {
      i = curLen - 1;
      if (i < 0) break;
    }
    acc = fn(acc, __gc_arr_get<T>(arr, i), i, arr);
  }
  return acc;
}

export function gcArrFlat<T>(arr: Array<T>): T {
  let len = __gc_arr_len<T>(arr);
  let size64: u64 = 0;
  for (let i = 0; i < len; ++i) {
    let child = __gc_arr_get<T>(arr, i);
    if (!__gc_is_null<T>(child)) {
      size64 += <u64><u32>__gc_arr_len<valueof<T>>(changetype<Array<valueof<T>>>(child));
      if (size64 > <u64>GC_ARR_MAX_LEN) throw new RangeError(E_INVALIDLENGTH);
    }
  }
  let out = new Array<valueof<T>>(<i32>size64);
  let pos = 0;
  for (let i = 0; i < len; ++i) {
    let child = __gc_arr_get<T>(arr, i);
    if (__gc_is_null<T>(child)) continue;
    let childArr = changetype<Array<valueof<T>>>(child);
    let childLen = __gc_arr_len<valueof<T>>(childArr);
    if (childLen > 0) {
      __gc_arr_copy<valueof<T>>(out, pos, childArr, 0, childLen);
      pos += childLen;
    }
  }
  return changetype<T>(out);
}

// === StaticArray<T> ===

export function gcSAFromArray<T>(source: Array<T>): StaticArray<T> {
  let len = source.length;
  let out = __gc_sa_new<T>(len);
  for (let i = 0; i < len; ++i) __gc_sa_set<T>(out, i, __gc_arr_get<T>(source, i));
  return out;
}

export function gcSANew<T>(length: i32): StaticArray<T> {
  if (<u32>length > <u32>GC_ARR_MAX_LEN) throw new RangeError(E_INVALIDLENGTH);
  return __gc_sa_new<T>(length);
}

export function gcSAGetChecked<T>(sa: StaticArray<T>, index: i32): T {
  let value = __gc_sa_get<T>(sa, index);
  if (isReference<T>() && !isNullable<T>() && __gc_is_null<T>(value)) throw new Error(E_HOLEYARRAY);
  return value;
}

export function gcSAFill<T>(sa: StaticArray<T>, value: T, start: i32, end: i32): StaticArray<T> {
  let len = __gc_sa_len<T>(sa);
  start = start < 0 ? max(len + start, 0) : min(start, len);
  end   = end   < 0 ? max(len + end,   0) : min(end,   len);
  if (end > start) __gc_sa_fill<T>(sa, start, value, end - start);
  return sa;
}

export function gcSACopyWithin<T>(sa: StaticArray<T>, target: i32, start: i32, end: i32): StaticArray<T> {
  let len = __gc_sa_len<T>(sa);
  end = min<i32>(end, len);
  let to = target < 0 ? max(len + target, 0) : min(target, len);
  let from = start < 0 ? max(len + start, 0) : min(start, len);
  let last = end < 0 ? max(len + end, 0) : min(end, len);
  let count = min(last - from, len - to);
  if (count > 0) __gc_sa_copy<T>(sa, to, sa, from, count);
  return sa;
}

export function gcSAIncludes<T>(sa: StaticArray<T>, value: T, fromIndex: i32): bool {
  if (!isFloat<T>()) return gcSAIndexOf<T>(sa, value, fromIndex) >= 0;
  let len = __gc_sa_len<T>(sa);
  if (len == 0 || fromIndex >= len) return false;
  if (fromIndex < 0) fromIndex = max(len + fromIndex, 0);
  while (fromIndex < len) {
    let elem = __gc_sa_get<T>(sa, fromIndex);
    // @ts-ignore
    if (elem == value || isNaN(elem) & isNaN(value)) return true;
    ++fromIndex;
  }
  return false;
}

export function gcSAIndexOf<T>(sa: StaticArray<T>, value: T, fromIndex: i32): i32 {
  let len = __gc_sa_len<T>(sa);
  if (len == 0 || fromIndex >= len) return -1;
  if (fromIndex < 0) fromIndex = max(len + fromIndex, 0);
  while (fromIndex < len) {
    if (__gc_sa_get<T>(sa, fromIndex) == value) return fromIndex;
    ++fromIndex;
  }
  return -1;
}

export function gcSALastIndexOf<T>(sa: StaticArray<T>, value: T, fromIndex: i32): i32 {
  let len = __gc_sa_len<T>(sa);
  if (len == 0) return -1;
  if (fromIndex < 0) fromIndex = len + fromIndex;
  else if (fromIndex >= len) fromIndex = len - 1;
  while (fromIndex >= 0) {
    if (__gc_sa_get<T>(sa, fromIndex) == value) return fromIndex;
    --fromIndex;
  }
  return -1;
}

export function gcSAConcat<T, U extends ArrayLike<T>>(sa: StaticArray<T>, other: U): U {
  let sourceLen = __gc_sa_len<T>(sa);
  let otherLen = other.length;
  let outLen = sourceLen + otherLen;
  if (<u32>outLen > <u32>GC_ARR_MAX_LEN) throw new Error(E_INVALIDLENGTH);
  if (isArray<U>()) {
    let out = new Array<T>(outLen);
    let otherArr = changetype<Array<T>>(other);
    for (let i = 0; i < sourceLen; ++i) __gc_arr_set<T>(out, i, __gc_sa_get<T>(sa, i));
    for (let i = 0; i < otherLen; ++i) __gc_arr_set<T>(out, sourceLen + i, __gc_arr_get<T>(otherArr, i));
    return changetype<U>(out);
  } else if (idof<U>() == idof<StaticArray<T>>()) {
    let out = __gc_sa_new<T>(outLen);
    if (sourceLen > 0) __gc_sa_copy<T>(out, 0, sa, 0, sourceLen);
    if (otherLen > 0) __gc_sa_copy<T>(out, sourceLen, changetype<StaticArray<T>>(other), 0, otherLen);
    return changetype<U>(out);
  }
  ERROR("Only Array<T> and StaticArray<T> accept for 'U' parameter");
  return changetype<U>(unreachable());
}

export function gcSASlice<T, U extends ArrayLike<T>>(sa: StaticArray<T>, start: i32, length: i32): U {
  if (isArray<U>()) {
    let out = new Array<T>(length);
    for (let i = 0; i < length; ++i) __gc_arr_set<T>(out, i, __gc_sa_get<T>(sa, start + i));
    return changetype<U>(out);
  } else if (idof<U>() == idof<StaticArray<T>>()) {
    let out = __gc_sa_new<T>(length);
    if (length > 0) __gc_sa_copy<T>(out, 0, sa, start, length);
    return changetype<U>(out);
  }
  ERROR("Only Array<T> and StaticArray<T> accept for 'U' parameter");
  return changetype<U>(unreachable());
}

export function gcSAFindIndex<T>(sa: StaticArray<T>, fn: (v: T, i: i32, a: StaticArray<T>) => bool): i32 {
  for (let i = 0, len = __gc_sa_len<T>(sa); i < len; ++i) if (fn(__gc_sa_get<T>(sa, i), i, sa)) return i;
  return -1;
}

export function gcSAFindLastIndex<T>(sa: StaticArray<T>, fn: (v: T, i: i32, a: StaticArray<T>) => bool): i32 {
  for (let i = __gc_sa_len<T>(sa) - 1; i >= 0; --i) if (fn(__gc_sa_get<T>(sa, i), i, sa)) return i;
  return -1;
}

export function gcSAForEach<T>(sa: StaticArray<T>, fn: (v: T, i: i32, a: StaticArray<T>) => void): void {
  for (let i = 0, len = __gc_sa_len<T>(sa); i < len; ++i) fn(__gc_sa_get<T>(sa, i), i, sa);
}

export function gcSAMap<T, U>(sa: StaticArray<T>, fn: (v: T, i: i32, a: StaticArray<T>) => U): Array<U> {
  let len = __gc_sa_len<T>(sa);
  let out = new Array<U>(len);
  for (let i = 0; i < len; ++i) __gc_arr_set<U>(out, i, fn(__gc_sa_get<T>(sa, i), i, sa));
  return out;
}

export function gcSAFilter<T>(sa: StaticArray<T>, fn: (v: T, i: i32, a: StaticArray<T>) => bool): Array<T> {
  let result = new Array<T>(0);
  for (let i = 0, len = __gc_sa_len<T>(sa); i < len; ++i) {
    let val = __gc_sa_get<T>(sa, i);
    if (fn(val, i, sa)) result.push(val);
  }
  return result;
}

export function gcSAReduce<T, U>(sa: StaticArray<T>, fn: (acc: U, v: T, i: i32, a: StaticArray<T>) => U, acc: U): U {
  for (let i = 0, len = __gc_sa_len<T>(sa); i < len; ++i) acc = fn(acc, __gc_sa_get<T>(sa, i), i, sa);
  return acc;
}

export function gcSAReduceRight<T, U>(sa: StaticArray<T>, fn: (acc: U, v: T, i: i32, a: StaticArray<T>) => U, acc: U): U {
  for (let i = __gc_sa_len<T>(sa) - 1; i >= 0; --i) acc = fn(acc, __gc_sa_get<T>(sa, i), i, sa);
  return acc;
}

export function gcSAEvery<T>(sa: StaticArray<T>, fn: (v: T, i: i32, a: StaticArray<T>) => bool): bool {
  for (let i = 0, len = __gc_sa_len<T>(sa); i < len; ++i) if (!fn(__gc_sa_get<T>(sa, i), i, sa)) return false;
  return true;
}

export function gcSASome<T>(sa: StaticArray<T>, fn: (v: T, i: i32, a: StaticArray<T>) => bool): bool {
  for (let i = 0, len = __gc_sa_len<T>(sa); i < len; ++i) if (fn(__gc_sa_get<T>(sa, i), i, sa)) return true;
  return false;
}

export function gcSASort<T>(sa: StaticArray<T>, comparator: (a: T, b: T) => i32): StaticArray<T> {
  SORT_INDEXED<StaticArray<T>, T>(sa, __gc_sa_len<T>(sa), comparator);
  return sa;
}

export function gcSAReverse<T>(sa: StaticArray<T>): StaticArray<T> {
  let i = 0, j = __gc_sa_len<T>(sa) - 1;
  while (i < j) {
    let tmp = __gc_sa_get<T>(sa, i);
    __gc_sa_set<T>(sa, i, __gc_sa_get<T>(sa, j));
    __gc_sa_set<T>(sa, j, tmp);
    ++i; --j;
  }
  return sa;
}

/** Stable indexed sort for WasmGC containers (Array, StaticArray, TypedArray). */
export function SORT_INDEXED<C, T>(arr: C, len: i32, comparator: (a: T, b: T) => i32): void {
  if (len <= 1) return;
  const RUN: i32 = 32;
  for (let start = 0; start < len; start += RUN) {
    let end = min(start + RUN, len);
    for (let i = start + 1; i < end; ++i) {
      // @ts-ignore: indexed access
      let cur: T = unchecked(arr[i]);
      let j = i - 1;
      while (j >= start) {
        // @ts-ignore: indexed access
        let prev: T = unchecked(arr[j]);
        if (comparator(cur, prev) < 0) {
          // @ts-ignore: indexed access
          unchecked(arr[j + 1] = prev);
          --j;
        } else break;
      }
      // @ts-ignore: indexed access
      unchecked(arr[j + 1] = cur);
    }
  }
  if (len <= RUN) return;
  let buf = new StaticArray<T>(len);
  for (let width = RUN; width < len; width <<= 1) {
    for (let left = 0; left < len; left += width << 1) {
      let mid = min(left + width, len);
      let right = min(left + (width << 1), len);
      if (mid >= right) continue;
      // @ts-ignore: indexed access
      if (comparator(unchecked(arr[mid - 1]), unchecked(arr[mid])) <= 0) continue;
      let i = left, j = mid, k = left;
      while (i < mid && j < right) {
        // @ts-ignore: indexed access
        let a: T = unchecked(arr[i]);
        // @ts-ignore: indexed access
        let b: T = unchecked(arr[j]);
        if (comparator(a, b) <= 0) { unchecked(buf[k++] = a); ++i; }
        else { unchecked(buf[k++] = b); ++j; }
      }
      // @ts-ignore: indexed access
      while (i < mid) unchecked(buf[k++] = unchecked(arr[i++]));
      // @ts-ignore: indexed access
      while (j < right) unchecked(buf[k++] = unchecked(arr[j++]));
      // @ts-ignore: indexed access
      for (let p = left; p < right; ++p) unchecked(arr[p] = unchecked(buf[p]));
    }
  }
}
