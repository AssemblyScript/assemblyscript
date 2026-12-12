// Shared WasmGC scalar byte-assembly / disassembly helpers over prefixed ArrayBuffer.
// Used by DataView and default-profile TypedArray implementations.

import { BLOCK_MAXSIZE } from "../rt/common";
import { TypedArrayProfile } from "shared/objectmodel";
import { E_INDEXOUTOFRANGE, E_INVALIDLENGTH } from "./error";
import { SORT_INDEXED } from "./gcarray";
import {
  __gc_ab_get_u8,
  __gc_ab_get_i8,
  __gc_ab_set_u8,
  __gc_ab_copy,
  __gc_ab_fill,
  __gc_view_init,
  __gc_view_buffer,
  __gc_view_byte_offset,
  __gc_view_byte_length,
  __gc_nview_alloc,
  __gc_nview_subarray,
  __gc_nview_len,
  __gc_nview_get,
  __gc_nview_set,
  __gc_nview_copy,
  __gc_nview_fill,
  __gc_diag_native_typedarray
} from "./gcstorage";

// @ts-ignore: decorator
@inline
export function gcAbReadU16LE(buf: ArrayBuffer, off: i32): u16 {
  let b0 = <u32>__gc_ab_get_u8(buf, off);
  let b1 = <u32>__gc_ab_get_u8(buf, off + 1);
  return <u16>(b0 | (b1 << 8));
}

// @ts-ignore: decorator
@inline
export function gcAbWriteU16LE(buf: ArrayBuffer, off: i32, val: u16): void {
  __gc_ab_set_u8(buf, off, <u8>(val & 0xFF));
  __gc_ab_set_u8(buf, off + 1, <u8>(val >>> 8));
}

// @ts-ignore: decorator
@inline
export function gcAbReadU32LE(buf: ArrayBuffer, off: i32): u32 {
  let b0 = <u32>__gc_ab_get_u8(buf, off);
  let b1 = <u32>__gc_ab_get_u8(buf, off + 1);
  let b2 = <u32>__gc_ab_get_u8(buf, off + 2);
  let b3 = <u32>__gc_ab_get_u8(buf, off + 3);
  return b0 | (b1 << 8) | (b2 << 16) | (b3 << 24);
}

// @ts-ignore: decorator
@inline
export function gcAbWriteU32LE(buf: ArrayBuffer, off: i32, val: u32): void {
  __gc_ab_set_u8(buf, off, <u8>(val & 0xFF));
  __gc_ab_set_u8(buf, off + 1, <u8>((val >>> 8) & 0xFF));
  __gc_ab_set_u8(buf, off + 2, <u8>((val >>> 16) & 0xFF));
  __gc_ab_set_u8(buf, off + 3, <u8>(val >>> 24));
}

// @ts-ignore: decorator
@inline
export function gcAbReadU64LE(buf: ArrayBuffer, off: i32): u64 {
  let lo = <u64>gcAbReadU32LE(buf, off);
  let hi = <u64>gcAbReadU32LE(buf, off + 4);
  return lo | (hi << 32);
}

// @ts-ignore: decorator
@inline
export function gcAbWriteU64LE(buf: ArrayBuffer, off: i32, val: u64): void {
  gcAbWriteU32LE(buf, off, <u32>(val & 0xFFFFFFFF));
  gcAbWriteU32LE(buf, off + 4, <u32>(val >>> 32));
}

// @ts-ignore: decorator
@inline
export function gcAbReadScalar<T extends number>(buf: ArrayBuffer, off: i32): T {
  if (isFloat<T>()) {
    if (sizeof<T>() == 4) {
      // @ts-ignore: generic scalar cast
      return <T>reinterpret<f32>(gcAbReadU32LE(buf, off));
    }
    // @ts-ignore: generic scalar cast
    return <T>reinterpret<f64>(gcAbReadU64LE(buf, off));
  }
  if (sizeof<T>() == 1) {
    // @ts-ignore: generic scalar cast
    return isSigned<T>() ? <T>__gc_ab_get_i8(buf, off) : <T>__gc_ab_get_u8(buf, off);
  }
  if (sizeof<T>() == 2) {
    let raw = gcAbReadU16LE(buf, off);
    // @ts-ignore: generic scalar cast
    return isSigned<T>() ? <T>(<i16>raw) : <T>raw;
  }
  if (sizeof<T>() == 4) {
    let raw = gcAbReadU32LE(buf, off);
    // @ts-ignore: generic scalar cast
    return isSigned<T>() ? <T>(<i32>raw) : <T>raw;
  }
  let raw = gcAbReadU64LE(buf, off);
  // @ts-ignore: generic scalar cast
  return isSigned<T>() ? <T>(<i64>raw) : <T>raw;
}

// @ts-ignore: decorator
@inline
export function gcAbWriteScalar<T extends number>(buf: ArrayBuffer, off: i32, val: T): void {
  if (isFloat<T>()) {
    if (sizeof<T>() == 4) {
      gcAbWriteU32LE(buf, off, reinterpret<u32>(<f32>val));
    } else {
      gcAbWriteU64LE(buf, off, reinterpret<u64>(<f64>val));
    }
    return;
  }
  if (sizeof<T>() == 1) {
    __gc_ab_set_u8(buf, off, <u8>val);
  } else if (sizeof<T>() == 2) {
    gcAbWriteU16LE(buf, off, <u16>val);
  } else if (sizeof<T>() == 4) {
    gcAbWriteU32LE(buf, off, <u32>val);
  } else {
    gcAbWriteU64LE(buf, off, <u64>val);
  }
}

export function gcDVInit(view: DataView, buffer: ArrayBuffer, byteOffset: i32, byteLength: i32): void {
  if (ASC_TYPED_ARRAYS == TypedArrayProfile.Native) {
    __gc_diag_native_typedarray("DataView");
    return;
  }
  let bufLen = buffer.byteLength;
  if (
    byteOffset < 0 ||
    byteLength < 0 ||
    <u32>byteLength > <u32>BLOCK_MAXSIZE ||
    <u32>byteOffset > <u32>bufLen ||
    <u32>byteLength > <u32>(bufLen - byteOffset)
  ) throw new RangeError(E_INVALIDLENGTH);
  __gc_view_init(view, buffer, byteOffset, byteLength);
}

// @ts-ignore: decorator
@inline
export function gcDVGet<T extends number>(view: DataView, byteOffset: i32, littleEndian: bool = false): T {
  let viewLen = __gc_view_byte_length(view);
  if (
    byteOffset < 0 ||
    <u32>byteOffset > <u32>viewLen ||
    <u32>(viewLen - byteOffset) < <u32>sizeof<T>()
  ) throw new RangeError(E_INDEXOUTOFRANGE);
  let buf = __gc_view_buffer(view);
  let off = __gc_view_byte_offset(view) + byteOffset;
  if (sizeof<T>() == 1) {
    // @ts-ignore: generic scalar cast
    return isSigned<T>() ? <T>__gc_ab_get_i8(buf, off) : <T>__gc_ab_get_u8(buf, off);
  }
  if (sizeof<T>() == 2) {
    let raw = gcAbReadU16LE(buf, off);
    let v = littleEndian ? raw : bswap<u16>(raw);
    // @ts-ignore: generic scalar cast
    return isSigned<T>() ? <T>(<i16>v) : <T>v;
  }
  if (sizeof<T>() == 4) {
    let raw = gcAbReadU32LE(buf, off);
    let v = littleEndian ? raw : bswap<u32>(raw);
    // @ts-ignore: generic scalar cast
    if (isFloat<T>()) return <T>reinterpret<f32>(v);
    // @ts-ignore: generic scalar cast
    return isSigned<T>() ? <T>(<i32>v) : <T>v;
  }
  let raw = gcAbReadU64LE(buf, off);
  let v = littleEndian ? raw : bswap<u64>(raw);
  // @ts-ignore: generic scalar cast
  if (isFloat<T>()) return <T>reinterpret<f64>(v);
  // @ts-ignore: generic scalar cast
  return isSigned<T>() ? <T>(<i64>v) : <T>v;
}

// @ts-ignore: decorator
@inline
export function gcDVSet<T extends number>(view: DataView, byteOffset: i32, value: T, littleEndian: bool = false): void {
  let viewLen = __gc_view_byte_length(view);
  if (
    byteOffset < 0 ||
    <u32>byteOffset > <u32>viewLen ||
    <u32>(viewLen - byteOffset) < <u32>sizeof<T>()
  ) throw new RangeError(E_INDEXOUTOFRANGE);
  let buf = __gc_view_buffer(view);
  let off = __gc_view_byte_offset(view) + byteOffset;
  if (sizeof<T>() == 1) {
    __gc_ab_set_u8(buf, off, <u8>value);
  } else if (sizeof<T>() == 2) {
    let raw = <u16>value;
    gcAbWriteU16LE(buf, off, littleEndian ? raw : bswap<u16>(raw));
  } else if (sizeof<T>() == 4) {
    let raw = isFloat<T>() ? reinterpret<u32>(<f32>value) : <u32>value;
    gcAbWriteU32LE(buf, off, littleEndian ? raw : bswap<u32>(raw));
  } else {
    let raw = isFloat<T>() ? reinterpret<u64>(<f64>value) : <u64>value;
    gcAbWriteU64LE(buf, off, littleEndian ? raw : bswap<u64>(raw));
  }
}

// === TypedArray GC Helpers (Default prefixed ArrayBuffer & Native typed GC array profiles) ===

// @ts-ignore: decorator
@inline export function gcTAInitNative<V, T extends number>(view: V, length: i32): void {
  if (<u32>length > <u32>(1 << 28)) throw new RangeError(E_INVALIDLENGTH);
  __gc_nview_alloc<V, T>(view, length);
}

// @ts-ignore: decorator
@inline export function gcTAUGet<V, T extends number>(view: V, index: i32): T {
  if (ASC_TYPED_ARRAYS == TypedArrayProfile.Native) return __gc_nview_get<V, T>(view, index);
  return gcAbReadScalar<T>(__gc_view_buffer(view), __gc_view_byte_offset(view) + (index << alignof<T>()));
}

// @ts-ignore: decorator
@inline export function gcTAUSet<V, T extends number>(view: V, index: i32, value: T): void {
  if (ASC_TYPED_ARRAYS == TypedArrayProfile.Native) { __gc_nview_set<V, T>(view, index, value); return; }
  gcAbWriteScalar<T>(__gc_view_buffer(view), __gc_view_byte_offset(view) + (index << alignof<T>()), value);
}

// @ts-ignore: decorator
@inline export function gcTAGet<V extends ArrayBufferView, T extends number>(view: V, index: i32): T {
  // @ts-ignore: length getter on concrete TypedArray
  if (<u32>index >= <u32>view.length) throw new RangeError(E_INDEXOUTOFRANGE);
  return gcTAUGet<V, T>(view, index);
}

// @ts-ignore: decorator
@inline export function gcTASet<V extends ArrayBufferView, T extends number>(view: V, index: i32, value: T): void {
  // @ts-ignore: length getter on concrete TypedArray
  if (<u32>index >= <u32>view.length) throw new RangeError(E_INDEXOUTOFRANGE);
  gcTAUSet<V, T>(view, index, value);
}

// @ts-ignore: decorator
@inline export function gcTAAt<V extends ArrayBufferView, T extends number>(view: V, index: i32): T {
  // @ts-ignore: length getter on concrete TypedArray
  let len = view.length;
  index += select(0, len, index >= 0);
  if (<u32>index >= <u32>len) throw new RangeError(E_INDEXOUTOFRANGE);
  return gcTAUGet<V, T>(view, index);
}

// @ts-ignore: decorator
@inline export function gcTAFill<V extends ArrayBufferView, T extends number>(view: V, value: T, start: i32, end: i32): V {
  // @ts-ignore: length getter on concrete TypedArray
  let len = view.length;
  start = start < 0 ? max(len + start, 0) : min(start, len);
  end   = end   < 0 ? max(len + end,   0) : min(end,   len);
  let count = end - start;
  if (count <= 0) return view;
  if (ASC_TYPED_ARRAYS == TypedArrayProfile.Native) {
    __gc_nview_fill<V, T>(view, start, value, count);
    return view;
  }
  if (sizeof<T>() == 1) {
    __gc_ab_fill(__gc_view_buffer(view), __gc_view_byte_offset(view) + start, <u8>value, count);
    return view;
  }
  for (let i = start; i < end; ++i) gcTAUSet<V, T>(view, i, value);
  return view;
}

// @ts-ignore: decorator
@inline export function gcTAReverse<V extends ArrayBufferView, T extends number>(view: V): V {
  // @ts-ignore: length getter on concrete TypedArray
  let i = 0, j = view.length - 1;
  while (i < j) {
    let tmp = gcTAUGet<V, T>(view, i);
    gcTAUSet<V, T>(view, i, gcTAUGet<V, T>(view, j));
    gcTAUSet<V, T>(view, j, tmp);
    ++i; --j;
  }
  return view;
}

// @ts-ignore: decorator
@inline export function gcTASort<V extends ArrayBufferView, T extends number>(view: V, comparator: (a: T, b: T) => i32): V {
  // @ts-ignore: length getter on concrete TypedArray
  SORT_INDEXED<V, T>(view, view.length, comparator);
  return view;
}

// @ts-ignore: decorator
@inline export function gcTASlice<V extends ArrayBufferView, T extends number>(slice: V, array: V, start: i32, len: i32): V {
  if (len > 0) {
    if (ASC_TYPED_ARRAYS == TypedArrayProfile.Native) {
      __gc_nview_copy<V, T>(slice, 0, array, start, len);
    } else {
      __gc_ab_copy(
        __gc_view_buffer(slice), __gc_view_byte_offset(slice),
        __gc_view_buffer(array), __gc_view_byte_offset(array) + (start << alignof<T>()),
        len << alignof<T>()
      );
    }
  }
  return slice;
}

// @ts-ignore: decorator
@inline export function gcTASubarray<V extends ArrayBufferView, T extends number>(array: V, begin: i32, end: i32): V {
  let out = instantiate<V>(0);
  if (ASC_TYPED_ARRAYS == TypedArrayProfile.Native) {
    __gc_nview_subarray<V, T>(out, array, begin, end - begin);
  } else {
    __gc_view_init(
      out, __gc_view_buffer(array),
      __gc_view_byte_offset(array) + (begin << alignof<T>()),
      (end - begin) << alignof<T>()
    );
  }
  return out;
}

// @ts-ignore: decorator
@inline export function gcTACopyWithin<V extends ArrayBufferView, T extends number>(array: V, target: i32, start: i32, end: i32): V {
  // @ts-ignore
  let len = array.length;
  end = min<i32>(end, len);
  let to = target < 0 ? max(len + target, 0) : min(target, len);
  let from = start < 0 ? max(len + start, 0) : min(start, len);
  let last = end < 0 ? max(len + end, 0) : min(end, len);
  let count = min(last - from, len - to);
  if (count > 0) {
    if (ASC_TYPED_ARRAYS == TypedArrayProfile.Native) {
      __gc_nview_copy<V, T>(array, to, array, from, count);
    } else {
      let buf = __gc_view_buffer(array);
      let base = __gc_view_byte_offset(array);
      __gc_ab_copy(buf, base + (to << alignof<T>()), buf, base + (from << alignof<T>()), count << alignof<T>());
    }
  }
  return array;
}

// @ts-ignore: decorator
@inline export function gcTAReduce<V extends ArrayBufferView, T extends number, TRet extends number>(
  array: V, fn: (acc: TRet, val: T, idx: i32, arr: V) => TRet, init: TRet
): TRet {
  // @ts-ignore
  for (let i = 0, k = array.length; i < k; i++) init = fn(init, gcTAUGet<V, T>(array, i), i, array);
  return init;
}

// @ts-ignore: decorator
@inline export function gcTAReduceRight<V extends ArrayBufferView, T extends number, TRet extends number>(
  array: V, fn: (acc: TRet, val: T, idx: i32, arr: V) => TRet, init: TRet
): TRet {
  // @ts-ignore
  for (let i = array.length - 1; i >= 0; i--) init = fn(init, gcTAUGet<V, T>(array, i), i, array);
  return init;
}

// @ts-ignore: decorator
@inline export function gcTAMap<V extends ArrayBufferView, T extends number>(
  array: V, fn: (val: T, idx: i32, self: V) => T
): V {
  // @ts-ignore
  let len = array.length;
  let out = instantiate<V>(len);
  for (let i = 0; i < len; i++) gcTAUSet<V, T>(out, i, fn(gcTAUGet<V, T>(array, i), i, array));
  return out;
}

// @ts-ignore: decorator
@inline export function gcTAFilter<V extends ArrayBufferView, T extends number>(
  array: V, fn: (val: T, idx: i32, self: V) => bool
): V {
  // @ts-ignore
  let len = array.length;
  let tmp = new StaticArray<T>(len);
  let j = 0;
  for (let i = 0; i < len; i++) {
    let val = gcTAUGet<V, T>(array, i);
    if (fn(val, i, array)) unchecked(tmp[j++] = val);
  }
  let out = instantiate<V>(j);
  for (let i = 0; i < j; i++) gcTAUSet<V, T>(out, i, unchecked(tmp[i]));
  return out;
}

// @ts-ignore: decorator
@inline export function gcTAFindIndex<V extends ArrayBufferView, T extends number>(
  array: V, fn: (val: T, idx: i32, arr: V) => bool
): i32 {
  // @ts-ignore
  for (let i = 0, k = array.length; i < k; i++) if (fn(gcTAUGet<V, T>(array, i), i, array)) return i;
  return -1;
}

// @ts-ignore: decorator
@inline export function gcTAFindLastIndex<V extends ArrayBufferView, T extends number>(
  array: V, fn: (val: T, idx: i32, arr: V) => bool
): i32 {
  // @ts-ignore
  for (let i = array.length - 1; i >= 0; --i) if (fn(gcTAUGet<V, T>(array, i), i, array)) return i;
  return -1;
}

// @ts-ignore: decorator
@inline export function gcTAIncludesFloat<V extends ArrayBufferView, T extends number>(
  array: V, searchElement: T, index: isize, len: isize
): bool {
  while (index < len) {
    let elem = gcTAUGet<V, T>(array, <i32>index);
    // @ts-ignore
    if (elem == searchElement || isNaN(elem) & isNaN(searchElement)) return true;
    ++index;
  }
  return false;
}

// @ts-ignore: decorator
@inline export function gcTAIndexOf<V extends ArrayBufferView, T extends number>(
  array: V, searchElement: T, index: isize, len: isize
): i32 {
  while (index < len) {
    if (gcTAUGet<V, T>(array, <i32>index) == searchElement) return <i32>index;
    ++index;
  }
  return -1;
}

// @ts-ignore: decorator
@inline export function gcTALastIndexOf<V extends ArrayBufferView, T extends number>(
  array: V, searchElement: T, index: isize
): i32 {
  while (index >= 0) {
    if (gcTAUGet<V, T>(array, <i32>index) == searchElement) return <i32>index;
    --index;
  }
  return -1;
}

// @ts-ignore: decorator
@inline export function gcTASome<V extends ArrayBufferView, T extends number>(
  array: V, fn: (val: T, idx: i32, arr: V) => bool
): bool {
  // @ts-ignore
  for (let i = 0, k = array.length; i < k; i++) if (fn(gcTAUGet<V, T>(array, i), i, array)) return true;
  return false;
}

// @ts-ignore: decorator
@inline export function gcTAEvery<V extends ArrayBufferView, T extends number>(
  array: V, fn: (val: T, idx: i32, arr: V) => bool
): bool {
  // @ts-ignore
  for (let i = 0, k = array.length; i < k; i++) if (!fn(gcTAUGet<V, T>(array, i), i, array)) return false;
  return true;
}

// @ts-ignore: decorator
@inline export function gcTAForEach<V extends ArrayBufferView, T extends number>(
  array: V, fn: (val: T, idx: i32, arr: V) => void
): void {
  // @ts-ignore
  for (let i = 0, k = array.length; i < k; i++) fn(gcTAUGet<V, T>(array, i), i, array);
}

// @ts-ignore: decorator
@inline export function gcTAWrap<V extends ArrayBufferView>(buffer: ArrayBuffer, byteOffset: i32, byteLength: i32): V {
  let out = instantiate<V>(0);
  __gc_view_init(out, buffer, byteOffset, byteLength);
  return out;
}

// @ts-ignore: decorator
@inline export function gcTAWrapChecked<V extends ArrayBufferView, T>(
  buffer: ArrayBuffer,
  byteOffset: i32,
  len: i32
): V {
  if (ASC_TYPED_ARRAYS == TypedArrayProfile.Native) {
    __gc_diag_native_typedarray("TypedArray.wrap");
    return unreachable();
  }
  let bufferByteLength = buffer.byteLength;
  const mask: u32 = sizeof<T>() - 1;
  if (i32(<u32>byteOffset > <u32>bufferByteLength) | (byteOffset & mask)) {
    throw new RangeError(E_INDEXOUTOFRANGE);
  }
  let remaining = bufferByteLength - byteOffset;
  let byteLength: i32;
  if (len < 0) {
    if (len == -1) {
      if (bufferByteLength & mask) {
        throw new RangeError(E_INVALIDLENGTH);
      }
      byteLength = remaining;
    } else {
      throw new RangeError(E_INVALIDLENGTH);
    }
  } else {
    if (<u32>len > <u32>(remaining >>> alignof<T>())) {
      throw new RangeError(E_INVALIDLENGTH);
    }
    byteLength = len << alignof<T>();
  }
  return gcTAWrap<V>(buffer, byteOffset, byteLength);
}

// @ts-ignore: decorator
@inline export function gcTASetFrom<TArray extends ArrayLike<number>, UArray extends ArrayLike<number>>(
  target: TArray, source: UArray, offset: i32, sourceLen: i32
): void {
  // @ts-ignore: length property on ArrayLike
  let targetLen = target.length;
  if (offset < 0 || <u32>offset > <u32>targetLen || <u32>sourceLen > <u32>(targetLen - offset)) {
    throw new RangeError(E_INDEXOUTOFRANGE);
  }
  if (sourceLen == 0) return;
  if (idof<TArray>() == idof<UArray>()) {
    if (ASC_TYPED_ARRAYS == TypedArrayProfile.Native) {
      __gc_nview_copy<TArray, valueof<TArray>>(target, offset, changetype<TArray>(source), 0, sourceLen);
    } else {
      __gc_ab_copy(
        __gc_view_buffer(target),
        __gc_view_byte_offset(target) + (offset << alignof<valueof<TArray>>()),
        __gc_view_buffer(changetype<TArray>(source)),
        __gc_view_byte_offset(changetype<TArray>(source)),
        sourceLen << alignof<valueof<TArray>>()
      );
    }
    return;
  }
  let snap = new StaticArray<valueof<UArray>>(sourceLen);
  for (let i = 0; i < sourceLen; i++) {
    // @ts-ignore: indexed access
    unchecked(snap[i] = unchecked(source[i]));
  }
  for (let i = 0; i < sourceLen; i++) {
    let value = unchecked(snap[i]);
    if (target instanceof Uint8ClampedArray) {
      let clampedVal: valueof<TArray>;
      if (isFloat<valueof<UArray>>()) {
        clampedVal = isFinite<valueof<UArray>>(value)
          ? <valueof<TArray>>max<valueof<UArray>>(0, min<valueof<UArray>>(255, value))
          : <valueof<TArray>>0;
      } else if (!isSigned<valueof<UArray>>()) {
        clampedVal = <valueof<TArray>>min<valueof<UArray>>(255, value);
      } else if (sizeof<valueof<UArray>>() <= 4) {
        clampedVal = <valueof<TArray>>(~(<i32>value >> 31) & (((255 - <i32>value) >> 31) | <i32>value));
      } else {
        clampedVal = <valueof<TArray>>(~(<i64>value >> 63) & (((255 - <i64>value) >> 63) | <i64>value));
      }
      gcTAUSet<TArray, valueof<TArray>>(target, offset + i, clampedVal);
    } else {
      let converted: valueof<TArray> = (isFloat<valueof<UArray>>() && !isFloat<valueof<TArray>>())
        ? (isFinite<valueof<UArray>>(value) ? <valueof<TArray>>value : <valueof<TArray>>0)
        : <valueof<TArray>>value;
      gcTAUSet<TArray, valueof<TArray>>(target, offset + i, converted);
    }
  }
}
