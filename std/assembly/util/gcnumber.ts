// WasmGC integer/float-to-String helpers (zero linear-memory allocation for integers).

import { CharCode } from "./string";
import { __gc_str_new, __gc_str_set, __gc_str_get } from "./gcstorage";

// @ts-ignore: decorator
@lazy const GC_ANY_DIGITS: string = "0123456789abcdefghijklmnopqrstuvwxyz";

function gcCountDigits(value: u64, radix: i32): i32 {
  let base = <u64>radix;
  let count = 0;
  let v = value;
  do {
    v /= base;
    ++count;
  } while (v);
  return count;
}

export function gcFormatUint(value: u64, sign: i32, radix: i32): String {
  let digits = gcCountDigits(value, radix);
  let offset = digits + sign;
  let out = __gc_str_new(offset);
  if (radix == 10) {
    do {
      let q = value / 10;
      --offset;
      __gc_str_set(out, offset, <u16>(CharCode._0 + <u32>(value - q * 10)));
      value = q;
    } while (value);
  } else if (radix == 16) {
    do {
      let d = <u32>(value & 0x0F) | CharCode._0;
      d += select<u32>(0x27, 0, d > <u32>CharCode._9);
      --offset;
      __gc_str_set(out, offset, <u16>d);
      value >>= 4;
    } while (value);
  } else {
    let base = <u64>radix;
    do {
      let q = value / base;
      --offset;
      __gc_str_set(out, offset, __gc_str_get(GC_ANY_DIGITS, <i32>(value - q * base)));
      value = q;
    } while (value);
  }
  if (sign) __gc_str_set(out, 0, <u16>CharCode.MINUS);
  return out;
}

export function gcDtoaCopy(buf: usize, len: i32): String {
  let result = __gc_str_new(len);
  for (let i = 0; i < len; ++i) {
    __gc_str_set(result, i, load<u16>(buf + (<usize>i << 1)));
  }
  return result;
}
