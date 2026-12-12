// WasmGC String, UTF-8/UTF-16 encoding, parsing, and indexed join helpers.

import { CharCode, isSpace, isAscii, isCased, isCaseIgnorable, toLower8, toUpper8, scientific } from "./string";
import { itoa32, utoa32, itoa64, utoa64, dtoa } from "./number";
import { SPECIALS_UPPER, casemap } from "./casemap";
import { E_INDEXOUTOFRANGE, E_INVALIDLENGTH, E_UNPAIRED_SURROGATE } from "./error";
import { Array } from "../array";
import {
  __gc_is_null,
  __gc_ref_eq,
  __gc_str_new,
  __gc_str_len,
  __gc_str_phys_len,
  __gc_str_phys_get,
  __gc_str_get,
  __gc_str_set,
  __gc_str_copy,
  __gc_ab_new,
  __gc_ab_len,
  __gc_ab_get_u8,
  __gc_ab_set_u8,
  __gc_arr_get
} from "./gcstorage";

// === Physical-range comparison & casing helpers ===

export function gcCompareImpl(str1: string, index1: usize, str2: string, index2: usize, len: usize): i32 {
  let p1 = <i32>index1 + 2;
  let p2 = <i32>index2 + 2;
  let end1 = p1 + <i32>len;
  while (p1 < end1) {
    let a = <i32>__gc_str_phys_get(str1, p1);
    let b = <i32>__gc_str_phys_get(str2, p2);
    if (a != b) return a - b;
    ++p1;
    ++p2;
  }
  return 0;
}

// @ts-ignore: decorator
@inline function codePointBeforeGC(str: string, index: i32): i32 {
  if (index <= 0) return -1;
  let c = <u32>__gc_str_get(str, index - 1);
  if (u32((c & 0xFC00) == 0xDC00) & u32(index - 2 >= 0)) {
    let c1 = <u32>__gc_str_get(str, index - 2);
    if ((c1 & 0xFC00) == 0xD800) {
      return ((c1 & 0x3FF) << 10) + (c & 0x3FF) + 0x10000;
    }
  }
  return (c & 0xF800) == 0xD800 ? 0xFFFD : c;
}

function isFinalSigmaGC(str: string, index: i32, len: i32): bool {
  const lookaheadLimit = 30;
  let found = false;
  let pos = index;
  let minPos = max(0, pos - lookaheadLimit);
  while (pos > minPos) {
    let c = codePointBeforeGC(str, pos);
    if (!isCaseIgnorable(c)) {
      if (isCased(c)) found = true;
      else return false;
    }
    pos -= i32(c >= 0x10000) + 1;
  }
  if (!found) return false;
  pos = index + 1;
  let maxPos = min(pos + lookaheadLimit, len);
  while (pos < maxPos) {
    let c = <u32>__gc_str_get(str, pos);
    if (u32((c & 0xFC00) == 0xD800) & u32(pos + 1 != len)) {
      let c1 = <u32>__gc_str_get(str, pos + 1);
      if ((c1 & 0xFC00) == 0xDC00) c = (c - 0xD800 << 10) + (c1 - 0xDC00) + 0x10000;
    }
    if (!isCaseIgnorable(c)) return !isCased(c);
    pos += i32(c >= 0x10000) + 1;
  }
  return true;
}

// === String parsing (strtol, strtod, strtob) ===

export function gcStrtol<T>(str: string, radix: i32): T {
  let p = 2;
  let end = __gc_str_phys_len(str);
  if (p >= end) {
    // @ts-ignore: cast
    return isFloat<T>() ? <T>NaN : <T>0;
  }
  let code = <u32>__gc_str_phys_get(str, p);
  while (p < end && isSpace(code)) {
    ++p;
    if (p < end) code = <u32>__gc_str_phys_get(str, p);
  }
  if (p >= end) {
    // @ts-ignore: cast
    return isFloat<T>() ? <T>NaN : <T>0;
  }
  // @ts-ignore
  let sign: T = 1;
  if (code == CharCode.MINUS || code == CharCode.PLUS) {
    if (++p >= end) {
      // @ts-ignore: cast
      return isFloat<T>() ? <T>NaN : <T>0;
    }
    // @ts-ignore: type
    if (code == CharCode.MINUS) sign = -1;
    code = <u32>__gc_str_phys_get(str, p);
  }
  let rem = end - p;
  if (radix) {
    if (radix < 2 || radix > 36) {
      // @ts-ignore: cast
      return isFloat<T>() ? <T>NaN : <T>0;
    }
    if (radix == 16 && rem > 2 && code == CharCode._0 && (<u32>__gc_str_phys_get(str, p + 1) | 32) == CharCode.x) {
      p += 2;
    }
  } else {
    if (code == CharCode._0 && rem > 2) {
      switch (<u32>__gc_str_phys_get(str, p + 1) | 32) {
        case CharCode.b: { p += 2; radix = 2; break; }
        case CharCode.o: { p += 2; radix = 8; break; }
        case CharCode.x: { p += 2; radix = 16; break; }
      }
    }
    if (!radix) radix = 10;
  }
  // @ts-ignore: type
  let num: T = 0;
  let startP = p;
  while (p < end) {
    code = <u32>__gc_str_phys_get(str, p);
    if (code - CharCode._0 < 10) code -= CharCode._0;
    else if (code - CharCode.A <= <u32>(CharCode.Z - CharCode.A)) code -= CharCode.A - 10;
    else if (code - CharCode.a <= <u32>(CharCode.z - CharCode.a)) code -= CharCode.a - 10;
    if (code >= <u32>radix) {
      if (p == startP) {
        // @ts-ignore: cast
        return isFloat<T>() ? <T>NaN : <T>0;
      }
      break;
    }
    // @ts-ignore: type
    num = num * radix + code;
    ++p;
  }
  // @ts-ignore: type
  return sign * num;
}

function parseExpGC(str: string, p: i32, end: i32): i32 {
  if (p >= end) return 0;
  let sign = 1, magnitude = 0;
  let code = <u32>__gc_str_phys_get(str, p);
  if ((code | 32) != CharCode.e) return 0;
  if (++p >= end) return 0;
  code = <u32>__gc_str_phys_get(str, p);
  if (code == CharCode.MINUS) {
    if (++p >= end) return 0;
    code = <u32>__gc_str_phys_get(str, p);
    sign = -1;
  } else if (code == CharCode.PLUS) {
    if (++p >= end) return 0;
    code = <u32>__gc_str_phys_get(str, p);
  }
  while (code == CharCode._0) {
    if (++p >= end) return 0;
    code = <u32>__gc_str_phys_get(str, p);
  }
  for (let digit: u32 = code - CharCode._0; p < end && digit < 10; digit = code - CharCode._0) {
    if (magnitude >= 3200) return sign * 3200;
    magnitude = 10 * magnitude + digit;
    ++p;
    if (p < end) code = <u32>__gc_str_phys_get(str, p);
  }
  return sign * magnitude;
}

export function gcStrtod(str: string): f64 {
  let p = 2;
  let end = __gc_str_phys_len(str);
  if (p >= end) return NaN;
  let code = <u32>__gc_str_phys_get(str, p);
  let sign = 1.0;
  while (p < end && isSpace(code)) {
    ++p;
    if (p < end) code = <u32>__gc_str_phys_get(str, p);
  }
  if (p >= end) return NaN;
  if (code == CharCode.MINUS) {
    if (++p >= end) return NaN;
    code = <u32>__gc_str_phys_get(str, p);
    sign = -1;
  } else if (code == CharCode.PLUS) {
    if (++p >= end) return NaN;
    code = <u32>__gc_str_phys_get(str, p);
  }
  if (end - p >= 8 && code == CharCode.I) {
    if (
      __gc_str_phys_get(str, p + 1) == 0x6E &&
      __gc_str_phys_get(str, p + 2) == 0x66 &&
      __gc_str_phys_get(str, p + 3) == 0x69 &&
      __gc_str_phys_get(str, p + 4) == 0x6E &&
      __gc_str_phys_get(str, p + 5) == 0x69 &&
      __gc_str_phys_get(str, p + 6) == 0x74 &&
      __gc_str_phys_get(str, p + 7) == 0x79
    ) return Infinity * sign;
    return NaN;
  }
  if (code != CharCode.DOT && <u32>(code - CharCode._0) >= 10) return NaN;
  let savedP = p;
  while (p < end && code == CharCode._0) {
    ++p;
    if (p < end) code = <u32>__gc_str_phys_get(str, p);
  }
  if (p >= end) return 0.0 * sign;
  const capacity = 19;
  let pointed = false, consumed = 0, position = 0;
  let x: u64 = 0;
  if (code == CharCode.DOT) {
    let noDigits = savedP == p;
    ++p;
    if (p >= end && noDigits) return NaN;
    pointed = true;
    while (p < end && (code = <u32>__gc_str_phys_get(str, p)) == CharCode._0) {
      --position;
      ++p;
    }
    if (p >= end) return 0.0 * sign;
    if (!position && noDigits && code - CharCode._0 >= 10) return NaN;
  }
  for (let digit = code - CharCode._0; digit < 10 || (code == CharCode.DOT && !pointed); digit = code - CharCode._0) {
    if (digit < 10) {
      x = consumed < capacity ? 10 * x + digit : x | u64(!!digit);
      ++consumed;
    } else {
      position = consumed;
      pointed = true;
    }
    if (++p >= end) break;
    code = <u32>__gc_str_phys_get(str, p);
  }
  if (!pointed) position = consumed;
  return copysign<f64>(scientific(x, position - min(capacity, consumed) + parseExpGC(str, p, end)), sign);
}

export function gcStrtob(str: string): bool {
  let p = 2;
  let end = __gc_str_phys_len(str);
  if (end - p > 4) {
    while (end > p && isSpace(<u32>__gc_str_phys_get(str, end - 1))) --end;
    if (end - p > 4) {
      while (p < end && isSpace(<u32>__gc_str_phys_get(str, p))) ++p;
    }
  }
  if (end - p != 4) return false;
  return (
    __gc_str_phys_get(str, p) == 0x74 &&
    __gc_str_phys_get(str, p + 1) == 0x72 &&
    __gc_str_phys_get(str, p + 2) == 0x75 &&
    __gc_str_phys_get(str, p + 3) == 0x65
  );
}

// === String methods ===

export function gcStrFromCharCode(unit: i32, surr: i32): String {
  let hasSur = surr > 0;
  let out = __gc_str_new(1 + i32(hasSur));
  __gc_str_set(out, 0, <u16>unit);
  if (hasSur) __gc_str_set(out, 1, <u16>surr);
  return out;
}

export function gcStrFromCharCodes(units: Array<i32>): String {
  let len = units.length;
  if (!len) return changetype<String>("");
  let out = __gc_str_new(len);
  for (let i = 0; i < len; ++i) __gc_str_set(out, i, <u16>__gc_arr_get<i32>(units, i));
  return out;
}

export function gcStrFromCodePoint(code: i32): String {
  let hasSur = <u32>code > 0xFFFF;
  let out = __gc_str_new(1 + i32(hasSur));
  if (!hasSur) {
    __gc_str_set(out, 0, <u16>code);
  } else {
    assert(<u32>code <= 0x10FFFF);
    code -= 0x10000;
    __gc_str_set(out, 0, <u16>((code >>> 10) | 0xD800));
    __gc_str_set(out, 1, <u16>((code & 0x03FF) | 0xDC00));
  }
  return out;
}

export function gcStrCharAt(s: String, pos: i32): String {
  let out = __gc_str_new(1);
  __gc_str_set(out, 0, __gc_str_get(s, pos));
  return out;
}

export function gcStrCodePointAt(s: String, pos: i32, len: i32): i32 {
  let first = <i32>__gc_str_get(s, pos);
  if ((first & 0xFC00) != 0xD800 || pos + 1 == len) return first;
  let second = <i32>__gc_str_get(s, pos + 1);
  if ((second & 0xFC00) != 0xDC00) return first;
  return (first - 0xD800 << 10) + (second - 0xDC00) + 0x10000;
}

export function gcStrConcat(a: String, b: String): String {
  let aLen = __gc_str_len(a);
  let bLen = __gc_str_len(b);
  let outLen = aLen + bLen;
  if (!outLen) return changetype<String>("");
  let out = __gc_str_new(outLen);
  if (aLen) __gc_str_copy(out, 0, a, 0, aLen);
  if (bLen) __gc_str_copy(out, aLen, b, 0, bLen);
  return out;
}

export function gcStrEq(left: String | null, right: String | null): bool {
  if (__gc_ref_eq(left, right)) return true;
  if (__gc_is_null(left) || __gc_is_null(right)) return false;
  let lLen = __gc_str_len(changetype<string>(left));
  if (lLen != __gc_str_len(changetype<string>(right))) return false;
  return !gcCompareImpl(changetype<string>(left), 0, changetype<string>(right), 0, lLen);
}

export function gcStrSliceCopy(s: String, start: i32, len: i32): String {
  let out = __gc_str_new(len);
  __gc_str_copy(out, 0, s, start, len);
  return out;
}

export function gcStrTrim(s: String): String {
  let physStart = 2;
  let physEnd = __gc_str_phys_len(s);
  let origEnd = physEnd;
  while (physEnd > physStart && isSpace(<u32>__gc_str_phys_get(s, physEnd - 1))) --physEnd;
  while (physStart < physEnd && isSpace(<u32>__gc_str_phys_get(s, physStart))) ++physStart;
  let outLen = physEnd - physStart;
  if (!outLen) return changetype<String>("");
  if (physStart == 2 && physEnd == origEnd) return s;
  return gcStrSliceCopy(s, physStart - 2, outLen);
}

export function gcStrTrimStart(s: String): String {
  let physStart = 2;
  let physEnd = __gc_str_phys_len(s);
  while (physStart < physEnd && isSpace(<u32>__gc_str_phys_get(s, physStart))) ++physStart;
  if (physStart == 2) return s;
  let outLen = physEnd - physStart;
  if (!outLen) return changetype<String>("");
  return gcStrSliceCopy(s, physStart - 2, outLen);
}

export function gcStrTrimEnd(s: String): String {
  let origEnd = __gc_str_phys_len(s);
  let physEnd = origEnd;
  while (physEnd > 2 && isSpace(<u32>__gc_str_phys_get(s, physEnd - 1))) --physEnd;
  let outLen = physEnd - 2;
  if (!outLen) return changetype<String>("");
  if (physEnd == origEnd) return s;
  return gcStrSliceCopy(s, 0, outLen);
}

export function gcStrPadStart(s: String, length: i32, pad: string): String {
  let thisLen = __gc_str_len(s);
  let padLen = __gc_str_len(pad);
  if (length <= thisLen || !padLen) return s;
  let prependLen = length - thisLen;
  let out = __gc_str_new(length);
  let pos = 0;
  while (pos + padLen <= prependLen) {
    __gc_str_copy(out, pos, pad, 0, padLen);
    pos += padLen;
  }
  if (pos < prependLen) __gc_str_copy(out, pos, pad, 0, prependLen - pos);
  __gc_str_copy(out, prependLen, s, 0, thisLen);
  return out;
}

export function gcStrPadEnd(s: String, length: i32, pad: string): String {
  let thisLen = __gc_str_len(s);
  let padLen = __gc_str_len(pad);
  if (length <= thisLen || !padLen) return s;
  let out = __gc_str_new(length);
  __gc_str_copy(out, 0, s, 0, thisLen);
  let pos = thisLen;
  while (pos + padLen <= length) {
    __gc_str_copy(out, pos, pad, 0, padLen);
    pos += padLen;
  }
  if (pos < length) __gc_str_copy(out, pos, pad, 0, length - pos);
  return out;
}

export function gcStrRepeat(s: String, length: i32, count: i32): String {
  let total = length * count;
  let out = __gc_str_new(total);
  __gc_str_copy(out, 0, s, 0, length);
  let written = length;
  while (written < total) {
    let chunk = min(written, total - written);
    __gc_str_copy(out, written, out, 0, chunk);
    written += chunk;
  }
  return out;
}

export function gcStrReplaceAt(s: String, index: i32, slen: i32, replacement: String, rlen: i32, olen: i32, tail: i32): String {
  let out = __gc_str_new(olen);
  if (index) __gc_str_copy(out, 0, s, 0, index);
  if (rlen) __gc_str_copy(out, index, replacement, 0, rlen);
  if (tail) __gc_str_copy(out, index + rlen, s, index + slen, tail);
  return out;
}

export function gcStrReplaceAll(s: String, search: String, replacement: String): String {
  let tLen = __gc_str_len(s);
  let sLen = __gc_str_len(search);
  let rLen = __gc_str_len(replacement);
  if (!sLen) {
    if (!rLen) return s;
    let outLen64: u64 = <u64><u32>tLen + (<u64><u32>tLen + 1) * <u64><u32>rLen;
    if (outLen64 > <u64>(0x3fffffff - 2)) throw new RangeError(E_INVALIDLENGTH);
    let out = __gc_str_new(<i32>outLen64);
    __gc_str_copy(out, 0, replacement, 0, rLen);
    let offset = rLen;
    for (let i = 0; i < tLen; ++i) {
      __gc_str_set(out, offset++, __gc_str_get(s, i));
      __gc_str_copy(out, offset, replacement, 0, rLen);
      offset += rLen;
    }
    return out;
  }
  let prev = 0, next = 0;
  if (sLen == rLen) {
    let out = __gc_str_new(tLen);
    __gc_str_copy(out, 0, s, 0, tLen);
    while (~(next = s.indexOf(search, prev))) {
      if (rLen) __gc_str_copy(out, next, replacement, 0, rLen);
      prev = next + sLen;
    }
    return out;
  }
  let out: String | null = null;
  let offset = 0, outCap = tLen;
  while (~(next = s.indexOf(search, prev))) {
    if (__gc_is_null(out)) out = __gc_str_new(outCap);
    let chunk = next - prev;
    let needed = offset + chunk + rLen;
    if (needed > outCap) {
      let newCap = max(outCap << 1, needed);
      let grown = __gc_str_new(newCap);
      if (offset) __gc_str_copy(grown, 0, changetype<String>(out), 0, offset);
      out = grown;
      outCap = newCap;
    }
    if (chunk) __gc_str_copy(changetype<String>(out), offset, s, prev, chunk);
    offset += chunk;
    if (rLen) __gc_str_copy(changetype<String>(out), offset, replacement, 0, rLen);
    offset += rLen;
    prev = next + sLen;
  }
  if (!__gc_is_null(out)) {
    let rest = tLen - prev;
    let total = offset + rest;
    if (!total) return changetype<String>("");
    if (total != outCap) {
      let trimmed = __gc_str_new(total);
      if (offset) __gc_str_copy(trimmed, 0, changetype<String>(out), 0, offset);
      if (rest) __gc_str_copy(trimmed, offset, s, prev, rest);
      return trimmed;
    }
    if (rest) __gc_str_copy(changetype<String>(out), offset, s, prev, rest);
    return changetype<String>(out);
  }
  return s;
}

export function gcStrSplit(s: String, separator: String | null, limit: i32): String[] {
  if (!limit) return new Array<String>(0);
  if (__gc_is_null(separator)) return [ s ];
  let length = __gc_str_len(s);
  let sep = changetype<string>(separator);
  let sepLen = __gc_str_len(sep);
  if (limit < 0) limit = i32.MAX_VALUE;
  if (!sepLen) {
    if (!length) return new Array<String>(0);
    let count = min(length, limit);
    let result = new Array<String>(count);
    for (let i = 0; i < count; ++i) unchecked(result[i] = gcStrCharAt(s, i));
    return result;
  } else if (!length) {
    let result = new Array<String>(1);
    unchecked(result[0] = changetype<String>(""));
    return result;
  }
  let result = new Array<String>(0);
  let end = 0, start = 0, i = 0;
  while (~(end = s.indexOf(sep, start))) {
    let len = end - start;
    result.push(len > 0 ? gcStrSliceCopy(s, start, len) : changetype<String>(""));
    if (++i == limit) return result;
    start = end + sepLen;
  }
  if (!start) {
    result.push(s);
    return result;
  }
  let len = length - start;
  result.push(len > 0 ? gcStrSliceCopy(s, start, len) : changetype<String>(""));
  return result;
}

export function gcStrToLowerCase(s: String): String {
  let len = __gc_str_len(s);
  if (!len) return s;
  let codes = __gc_str_new(len * 2);
  let j = 0;
  for (let i = 0; i < len; ++i, ++j) {
    let c = <u32>__gc_str_get(s, i);
    if (isAscii(c)) {
      __gc_str_set(codes, j, <u16>toLower8(c));
    } else {
      if ((c - 0xD7FF < 0xDC00 - 0xD7FF) && i < len - 1) {
        let c1 = <u32>__gc_str_get(s, i + 1);
        if (c1 - 0xDBFF < 0xE000 - 0xDBFF) {
          let c0 = c;
          c = (((c & 0x03FF) << 10) | (c1 & 0x03FF)) + 0x10000;
          ++i;
          if (c >= 0x20000) {
            __gc_str_set(codes, j, <u16>c0);
            __gc_str_set(codes, j + 1, <u16>c1);
            ++j;
            continue;
          }
        }
      }
      if (c == 0x0130) {
        __gc_str_set(codes, j, 0x0069);
        __gc_str_set(codes, j + 1, 0x0307);
        ++j;
      } else if (c == 0x03A3) {
        let sigma: u16 = 0x03C3;
        if (len > 1 && isFinalSigmaGC(s, i, len)) sigma = 0x03C2;
        __gc_str_set(codes, j, sigma);
      } else if (c - 0x24B6 <= 0x24CF - 0x24B6) {
        __gc_str_set(codes, j, <u16>(c + 26));
      } else {
        let code = casemap(c, 0) & 0x1FFFFF;
        if (code < 0x10000) {
          __gc_str_set(codes, j, <u16>code);
        } else {
          code -= 0x10000;
          __gc_str_set(codes, j, <u16>((code >>> 10) | 0xD800));
          __gc_str_set(codes, j + 1, <u16>((code & 0x03FF) | 0xDC00));
          ++j;
        }
      }
    }
  }
  return j == len * 2 ? codes : gcStrSliceCopy(codes, 0, j);
}

export function gcStrToUpperCase(s: String): String {
  let len = __gc_str_len(s);
  if (!len) return s;
  let codes = __gc_str_new(len * 3);
  let specialsLen = SPECIALS_UPPER.length;
  let j = 0;
  for (let i = 0; i < len; ++i, ++j) {
    let c = <u32>__gc_str_get(s, i);
    if (isAscii(c)) {
      __gc_str_set(codes, j, <u16>toUpper8(c));
    } else {
      if ((c - 0xD7FF < 0xDC00 - 0xD7FF) && i < len - 1) {
        let c1 = <u32>__gc_str_get(s, i + 1);
        if (c1 - 0xDBFF < 0xE000 - 0xDBFF) {
          let c0 = c;
          c = (((c & 0x03FF) << 10) | (c1 & 0x03FF)) + 0x10000;
          ++i;
          if (c >= 0x20000) {
            __gc_str_set(codes, j, <u16>c0);
            __gc_str_set(codes, j + 1, <u16>c1);
            ++j;
            continue;
          }
        }
      }
      if (c - 0x24D0 <= 0x24E9 - 0x24D0) {
        __gc_str_set(codes, j, <u16>(c - 26));
      } else {
        let index = -1;
        if (c - 0x00DF <= 0xFB17 - 0x00DF) {
          let lo = 0, hi = specialsLen >> 2;
          while (lo < hi) {
            let mid = (lo + hi) >>> 1;
            let key = <u32>unchecked(SPECIALS_UPPER[mid << 2]);
            if (key == c) { index = mid << 2; break; }
            if (key < c) lo = mid + 1;
            else hi = mid;
          }
        }
        if (~index) {
          __gc_str_set(codes, j, unchecked(SPECIALS_UPPER[index + 1]));
          __gc_str_set(codes, j + 1, unchecked(SPECIALS_UPPER[index + 2]));
          let cc = unchecked(SPECIALS_UPPER[index + 3]);
          if (cc != 0) { __gc_str_set(codes, j + 2, cc); j += 2; }
          else j += 1;
        } else {
          let code = casemap(c, 1) & 0x1FFFFF;
          if (code < 0x10000) {
            __gc_str_set(codes, j, <u16>code);
          } else {
            code -= 0x10000;
            __gc_str_set(codes, j, <u16>((code >>> 10) | 0xD800));
            __gc_str_set(codes, j + 1, <u16>((code & 0x03FF) | 0xDC00));
            ++j;
          }
        }
      }
    }
  }
  return j == len * 3 ? codes : gcStrSliceCopy(codes, 0, j);
}

// === UTF-8 / UTF-16 encoding ===

export function gcUtf8ByteLength(str: string, nullTerminated: bool): i32 {
  let p = 2, end = __gc_str_phys_len(str), bufLen = i32(nullTerminated);
  while (p < end) {
    let c1 = <u32>__gc_str_phys_get(str, p);
    if (c1 < 128) {
      if (nullTerminated && !c1) break;
      bufLen += 1;
    } else if (c1 < 2048) {
      bufLen += 2;
    } else {
      if ((c1 & 0xFC00) == 0xD800 && p + 1 < end && (<u32>__gc_str_phys_get(str, p + 1) & 0xFC00) == 0xDC00) {
        bufLen += 4; p += 2; continue;
      }
      bufLen += 3;
    }
    ++p;
  }
  return bufLen;
}

export function gcUtf8Encode(str: string, nullTerminated: bool, errorMode: i32): ArrayBuffer {
  let bLen = gcUtf8ByteLength(str, nullTerminated);
  let buf = __gc_ab_new(bLen);
  let p = 2, end = __gc_str_phys_len(str), off = 0;
  while (p < end) {
    let c1 = <u32>__gc_str_phys_get(str, p);
    if (c1 < 128) {
      __gc_ab_set_u8(buf, off++, <u8>c1);
      if (nullTerminated && !c1) return buf;
    } else if (c1 < 2048) {
      __gc_ab_set_u8(buf, off++, <u8>(c1 >> 6 | 192));
      __gc_ab_set_u8(buf, off++, <u8>(c1 & 63 | 128));
    } else {
      if ((c1 & 0xF800) == 0xD800) {
        if (c1 < 0xDC00 && p + 1 < end) {
          let c2 = <u32>__gc_str_phys_get(str, p + 1);
          if ((c2 & 0xFC00) == 0xDC00) {
            c1 = 0x10000 + ((c1 & 0x03FF) << 10) | (c2 & 0x03FF);
            __gc_ab_set_u8(buf, off++, <u8>(c1 >> 18 | 240));
            __gc_ab_set_u8(buf, off++, <u8>(c1 >> 12 & 63 | 128));
            __gc_ab_set_u8(buf, off++, <u8>(c1 >> 6 & 63 | 128));
            __gc_ab_set_u8(buf, off++, <u8>(c1 & 63 | 128));
            p += 2; continue;
          }
        }
        if (errorMode != 0) {
          if (errorMode == 2) throw new Error(E_UNPAIRED_SURROGATE);
          c1 = 0xFFFD;
        }
      }
      __gc_ab_set_u8(buf, off++, <u8>(c1 >> 12 | 224));
      __gc_ab_set_u8(buf, off++, <u8>(c1 >> 6 & 63 | 128));
      __gc_ab_set_u8(buf, off++, <u8>(c1 & 63 | 128));
    }
    ++p;
  }
  if (nullTerminated) __gc_ab_set_u8(buf, off, 0);
  return buf;
}

export function gcUtf8Decode(buf: ArrayBuffer, nullTerminated: bool): String {
  let len = __gc_ab_len(buf);
  if (!len) return changetype<String>("");
  let tmp = __gc_str_new(len);
  let i = 0, j = 0;
  while (i < len) {
    let u0 = <u32>__gc_ab_get_u8(buf, i++);
    if (!(u0 & 128)) {
      if (nullTerminated && !u0) break;
      __gc_str_set(tmp, j++, <u16>u0);
    } else {
      if (i >= len) break;
      let u1 = <u32>__gc_ab_get_u8(buf, i++) & 63;
      if ((u0 & 224) == 192) {
        __gc_str_set(tmp, j++, <u16>((u0 & 31) << 6 | u1));
      } else {
        if (i >= len) break;
        let u2 = <u32>__gc_ab_get_u8(buf, i++) & 63;
        if ((u0 & 240) == 224) {
          u0 = (u0 & 15) << 12 | u1 << 6 | u2;
        } else {
          if (i >= len) break;
          u0 = (u0 & 7) << 18 | u1 << 12 | u2 << 6 | (<u32>__gc_ab_get_u8(buf, i++) & 63);
        }
        if (u0 < 0x10000) {
          __gc_str_set(tmp, j++, <u16>u0);
        } else {
          u0 -= 0x10000;
          __gc_str_set(tmp, j++, <u16>((u0 >> 10) | 0xD800));
          __gc_str_set(tmp, j++, <u16>((u0 & 0x03FF) | 0xDC00));
        }
      }
    }
  }
  if (!j) return changetype<String>("");
  return j == len ? tmp : gcStrSliceCopy(tmp, 0, j);
}

export function gcUtf16Encode(str: string): ArrayBuffer {
  let len = __gc_str_len(str);
  let buf = __gc_ab_new(len << 1);
  for (let i = 0; i < len; ++i) {
    let cu = __gc_str_get(str, i);
    __gc_ab_set_u8(buf, i << 1, <u8>(cu & 0xFF));
    __gc_ab_set_u8(buf, (i << 1) + 1, <u8>(cu >>> 8));
  }
  return buf;
}

export function gcUtf16Decode(buf: ArrayBuffer): String {
  let len = __gc_ab_len(buf) >> 1;
  if (!len) return changetype<String>("");
  let out = __gc_str_new(len);
  for (let i = 0; i < len; ++i) {
    let lo = <u16>__gc_ab_get_u8(buf, i << 1);
    let hi = <u16>__gc_ab_get_u8(buf, (i << 1) + 1);
    __gc_str_set(out, i, lo | (hi << 8));
  }
  return out;
}

// @ts-ignore: decorator
@unsafe
export function gcUtf8DecodeUnsafe(buf: usize, len: usize, nullTerminated: bool): String {
  let bufEnd = buf + len;
  assert(bufEnd >= buf);
  if (!len) return changetype<String>("");
  if (len > <usize>(0x3fffffff - 2)) throw new RangeError(E_INVALIDLENGTH);
  let tmp = __gc_str_new(<i32>len);
  let off = buf;
  let j = 0;
  while (off < bufEnd) {
    let u0 = <u32>load<u8>(off++);
    if (!(u0 & 128)) {
      if (nullTerminated && !u0) break;
      __gc_str_set(tmp, j++, <u16>u0);
    } else {
      if (off >= bufEnd) break;
      let u1 = <u32>load<u8>(off++) & 63;
      if ((u0 & 224) == 192) {
        __gc_str_set(tmp, j++, <u16>((u0 & 31) << 6 | u1));
      } else {
        if (off >= bufEnd) break;
        let u2 = <u32>load<u8>(off++) & 63;
        if ((u0 & 240) == 224) {
          u0 = (u0 & 15) << 12 | u1 << 6 | u2;
        } else {
          if (off >= bufEnd) break;
          u0 = (u0 & 7) << 18 | u1 << 12 | u2 << 6 | (<u32>load<u8>(off++) & 63);
        }
        if (u0 < 0x10000) {
          __gc_str_set(tmp, j++, <u16>u0);
        } else {
          u0 -= 0x10000;
          __gc_str_set(tmp, j++, <u16>((u0 >> 10) | 0xD800));
          __gc_str_set(tmp, j++, <u16>((u0 & 0x03FF) | 0xDC00));
        }
      }
    }
  }
  if (!j) return changetype<String>("");
  return j == <i32>len ? tmp : gcStrSliceCopy(tmp, 0, j);
}

// @ts-ignore: decorator
@unsafe
export function gcUtf16DecodeUnsafe(buf: usize, len: usize): String {
  let codeUnits = len >>> 1;
  if (!codeUnits) return changetype<String>("");
  if (codeUnits > <usize>(0x3fffffff - 2)) throw new RangeError(E_INVALIDLENGTH);
  let out = __gc_str_new(<i32>codeUnits);
  for (let i: usize = 0; i < codeUnits; ++i) {
    __gc_str_set(out, <i32>i, load<u16>(buf + (i << 1)));
  }
  return out;
}

// === Indexed Join ===

// @ts-ignore: decorator
@inline function gcElemToString<T>(val: T): string {
  if (isBoolean<T>()) return select<string>("true", "false", <bool>val);
  if (isInteger<T>()) {
    if (isSigned<T>()) {
      return sizeof<T>() <= 4 ? changetype<string>(itoa32(<i32>val, 10)) : changetype<string>(itoa64(<i64>val, 10));
    }
    return sizeof<T>() <= 4 ? changetype<string>(utoa32(<u32>val, 10)) : changetype<string>(utoa64(<u64>val, 10));
  }
  if (isFloat<T>()) return changetype<string>(dtoa<T>(val));
  if (isString<T>()) {
    let s = changetype<string>(val);
    return __gc_is_null(s) ? "" : s;
  }
  if (isReference<T>()) {
    // @ts-ignore: reference toString
    return val != null ? val.toString() : "";
  }
  return "";
}

export function joinIndexed<C, T>(arr: C, length: i32, separator: string): string {
  if (length <= 0) return "";
  // @ts-ignore: indexed access
  if (length == 1) return gcElemToString<T>(unchecked(arr[0]));
  let parts = new StaticArray<string>(length);
  let totalLen64: u64 = 0;
  for (let i = 0; i < length; ++i) {
    // @ts-ignore: indexed access
    let part = gcElemToString<T>(unchecked(arr[i]));
    unchecked(parts[i] = part);
    totalLen64 += <u64><u32>part.length;
  }
  let sepLen = separator.length;
  totalLen64 += <u64><u32>sepLen * <u64><u32>(length - 1);
  if (totalLen64 > <u64>(0x3fffffff - 2)) throw new RangeError(E_INVALIDLENGTH);
  let totalLen = <i32>totalLen64;
  if (!totalLen) return "";
  let out = __gc_str_new(totalLen);
  let pos = 0, last = length - 1;
  for (let i = 0; i < last; ++i) {
    let p = unchecked(parts[i]);
    let pLen = p.length;
    if (pLen) { __gc_str_copy(out, pos, p, 0, pLen); pos += pLen; }
    if (sepLen) { __gc_str_copy(out, pos, separator, 0, sepLen); pos += sepLen; }
  }
  let lastPart = unchecked(parts[last]);
  let lastLen = lastPart.length;
  if (lastLen) __gc_str_copy(out, pos, lastPart, 0, lastLen);
  return out;
}
