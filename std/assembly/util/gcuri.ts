// Zero-linear-memory WasmGC URI encoder/decoder helpers (RFC 2396 / RFC 3986).

import { E_URI_MALFORMED } from "./error";
import { CharCode } from "./string";
import {
  __gc_str_new,
  __gc_str_len,
  __gc_str_get,
  __gc_str_set,
  __gc_str_copy
} from "./gcstorage";

// @ts-ignore: decorator
@inline function isHex(ch: u32): bool {
  return (ch - CharCode._0 < 10) || ((ch | 32) - CharCode.a < 6);
}

// @ts-ignore: decorator
@inline function fromHex(ch: u32): u32 {
  return (ch | 32) % 39 - 9;
}

// @ts-ignore: decorator
@inline function utf8LenFromUpperByte(c0: u32): u32 {
  return c0 - 0xC0 < 56 ? clz(~(c0 << 24)) : 0;
}

// @ts-ignore: decorator
@inline function isUriSafeGC(c: u32, component: bool): bool {
  let d = c - 33;
  if (d < 32) return ((<u32>1 << d) & (component ? 0x01FFB3C1 : 0xD7FFFFED)) != 0;
  return (c - 65) < 26 || (c - 97) < 26 || c == 95 || c == 126;
}

// @ts-ignore: decorator
@inline function isUriReservedGC(ch: u32): bool {
  let d = ch - 33;
  return d < 32 && ((<u32>1 << d) & 0xD6004C2C) != 0;
}

// @ts-ignore: decorator
@inline function hexDigitGC(n: u32): u16 {
  return <u16>(n < 10 ? 0x30 + n : 0x37 + n);
}

// @ts-ignore: decorator
@inline function storeHexGC(dst: string, pos: i32, b: u32): i32 {
  __gc_str_set(dst, pos, <u16>CharCode.PERCENT);
  __gc_str_set(dst, pos + 1, hexDigitGC((b >> 4) & 0x0F));
  __gc_str_set(dst, pos + 2, hexDigitGC(b & 0x0F));
  return pos + 3;
}

// @ts-ignore: decorator
@inline function loadHexGC(src: string, pos: i32): u32 {
  let c0 = <u32>__gc_str_get(src, pos);
  let c1 = <u32>__gc_str_get(src, pos + 1);
  return isHex(c0) && isHex(c1) ? (fromHex(c0) << 4) | fromHex(c1) : <u32>-1;
}

export function encodeGC(str: string, component: bool): string {
  let len = __gc_str_len(str);
  if (!len) return str;
  let i = 0, outPos = 0, outCap = len;
  let dst = __gc_str_new(outCap);
  while (i < len) {
    let org = i;
    let c: u32 = 0;
    do {
      c = <u32>__gc_str_get(str, i);
      if (!isUriSafeGC(c, component)) break;
    } while (++i < len);
    if (i > org) {
      let run = i - org;
      if (outPos + run > outCap) {
        let next = __gc_str_new(outPos + run);
        __gc_str_copy(next, 0, dst, 0, outPos);
        dst = next;
        outCap = outPos + run;
      }
      __gc_str_copy(dst, outPos, str, org, run);
      outPos += run;
      if (i >= len) break;
    }
    if (c >= 0xD800) {
      if (c >= 0xDC00 && c <= 0xDFFF) throw new URIError(E_URI_MALFORMED);
      if (c <= 0xDBFF) {
        if (++i >= len) throw new URIError(E_URI_MALFORMED);
        let c1 = <u32>__gc_str_get(str, i);
        if (c1 < 0xDC00 || c1 > 0xDFFF) throw new URIError(E_URI_MALFORMED);
        c = (((c & 0x3FF) << 10) | (c1 & 0x3FF)) + 0x10000;
      }
    }
    let need = outPos + (c < 0x80 ? 3 : 12);
    if (need > outCap) {
      let newCap = len > 1 ? need << 1 : need;
      let next = __gc_str_new(newCap);
      __gc_str_copy(next, 0, dst, 0, outPos);
      dst = next;
      outCap = newCap;
    }
    if (c < 0x80) {
      outPos = storeHexGC(dst, outPos, c);
    } else {
      if (c < 0x800) {
        outPos = storeHexGC(dst, outPos, (c >> 6) | 0xC0);
      } else {
        if (c < 0x10000) {
          outPos = storeHexGC(dst, outPos, (c >> 12) | 0xE0);
        } else {
          outPos = storeHexGC(dst, outPos, (c >> 18) | 0xF0);
          outPos = storeHexGC(dst, outPos, ((c >> 12) & 0x3F) | 0x80);
        }
        outPos = storeHexGC(dst, outPos, ((c >> 6) & 0x3F) | 0x80);
      }
      outPos = storeHexGC(dst, outPos, (c & 0x3F) | 0x80);
    }
    ++i;
  }
  if (outCap > outPos) {
    let trimmed = __gc_str_new(outPos);
    __gc_str_copy(trimmed, 0, dst, 0, outPos);
    return trimmed;
  }
  return dst;
}

export function decodeGC(str: string, component: bool): string {
  let len = __gc_str_len(str);
  if (!len) return str;
  let i = 0, outPos = 0, ch: u32 = 0;
  let dst = __gc_str_new(len);
  while (i < len) {
    let org = i;
    while (i < len && (ch = <u32>__gc_str_get(str, i)) != CharCode.PERCENT) i++;
    if (i > org) {
      let run = i - org;
      __gc_str_copy(dst, outPos, str, org, run);
      outPos += run;
      if (i >= len) break;
    }
    if (
      i + 2 >= len ||
      ch != CharCode.PERCENT ||
      (ch = loadHexGC(str, i + 1)) == <u32>-1
    ) throw new URIError(E_URI_MALFORMED);
    i += 3;
    if (ch < 0x80) {
      if (!component && isUriReservedGC(ch)) {
        ch = CharCode.PERCENT;
        i -= 2;
      }
    } else {
      let nb = utf8LenFromUpperByte(ch);
      let lo: u32 = 1 << ((17 * nb >> 2) - 1);
      ch &= nb ? (0x80 >> nb) - 1 : 0;
      while (--nb != 0) {
        let c1: u32;
        if (
          i + 2 >= len ||
          __gc_str_get(str, i) != CharCode.PERCENT ||
          (c1 = loadHexGC(str, i + 1)) == <u32>-1
        ) throw new URIError(E_URI_MALFORMED);
        i += 3;
        if ((c1 & 0xC0) != 0x80) { ch = 0; break; }
        ch = (ch << 6) | (c1 & 0x3F);
      }
      if (ch < lo || lo == <u32>-1 || ch > 0x10FFFF || (ch >= 0xD800 && ch < 0xE000)) {
        throw new URIError(E_URI_MALFORMED);
      }
      if (ch >= 0x10000) {
        ch -= 0x10000;
        __gc_str_set(dst, outPos++, <u16>((ch >> 10) | 0xD800));
        __gc_str_set(dst, outPos++, <u16>((ch & 0x03FF) | 0xDC00));
        continue;
      }
    }
    __gc_str_set(dst, outPos++, <u16>ch);
  }
  if (len > outPos) {
    let trimmed = __gc_str_new(outPos);
    __gc_str_copy(trimmed, 0, dst, 0, outPos);
    return trimmed;
  }
  return dst;
}
