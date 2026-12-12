// Explicit linear memory buffers with owned, borrowed, and arena lifetimes.
// GC reachability does NOT automatically reclaim owned linear allocations;
// callers must explicitly call `free()` (or `LinearArena#free()`).

import { ObjectModel } from "shared/objectmodel";
import { E_INVALIDLENGTH, E_INDEXOUTOFRANGE } from "./util/error";
import {
  __gc_ab_new,
  __gc_ab_len,
  __gc_ab_get_u8,
  __gc_ab_set_u8
} from "./util/gcstorage";

// @ts-ignore: decorator
@lazy const E_DETACHED: string = "LinearBuffer is detached";
// @ts-ignore: decorator
@lazy const E_NOTOWNED: string = "LinearBuffer is borrowed and cannot be resized";

// Simple v1 16-byte-aligned linear slab/free-list allocator for GC mode (not general-purpose:
// slabs are obtained via `memory.grow` without splitting or coalescing freed blocks).
// Each block header stores [0]: capacity bytes (usize), [sizeof<usize>()]: next free ptr (usize).
// @ts-ignore: decorator
@inline const HDR_SIZE: usize = 16;

// @ts-ignore: decorator
@lazy let _gcLinearFreeHead: usize = 0;
// @ts-ignore: decorator
@lazy let _gcLinearCursor: usize = 0;
// @ts-ignore: decorator
@lazy let _gcLinearLimit: usize = 0;

function gcLinearAlloc(byteLength: i32): usize {
  let req: usize = byteLength <= 0 ? 16 : ((<usize>byteLength + 15) & ~<usize>15);
  // First-fit scan in free list
  let prev: usize = 0;
  let cur: usize = _gcLinearFreeHead;
  while (cur != 0) {
    let cap = load<usize>(cur);
    let next = load<usize>(cur, sizeof<usize>());
    if (cap >= req) {
      if (prev == 0) _gcLinearFreeHead = next;
      else store<usize>(prev, next, sizeof<usize>());
      let payload = cur + HDR_SIZE;
      memory.fill(payload, 0, req);
      return payload;
    }
    prev = cur;
    cur = next;
  }
  let total = HDR_SIZE + req;
  if (total > _gcLinearLimit - _gcLinearCursor) {
    let pages = <i32>((total + 65535) >>> 16);
    if (pages < 1) pages = 1;
    let prevPages = memory.grow(pages);
    if (prevPages < 0) throw new RangeError(E_INVALIDLENGTH);
    _gcLinearCursor = <usize>prevPages << 16;
    _gcLinearLimit = (<usize>(prevPages + pages)) << 16;
  }
  let hdr = _gcLinearCursor;
  _gcLinearCursor += total;
  store<usize>(hdr, req);
  store<usize>(hdr, 0, sizeof<usize>());
  let payload = hdr + HDR_SIZE;
  memory.fill(payload, 0, req);
  return payload;
}

function gcLinearFree(payload: usize): void {
  if (payload == 0) return;
  let hdr = payload - HDR_SIZE;
  store<usize>(hdr, _gcLinearFreeHead, sizeof<usize>());
  _gcLinearFreeHead = hdr;
}

function allocRaw(byteLength: i32): usize {
  if (ASC_OBJECT_MODEL == ObjectModel.GC) {
    return gcLinearAlloc(byteLength);
  }
  let size: usize = byteLength <= 0 ? 1 : <usize>byteLength;
  let ptr = heap.alloc(size);
  memory.fill(ptr, 0, size);
  return ptr;
}

function freeRaw(ptr: usize): void {
  if (ptr == 0) return;
  if (ASC_OBJECT_MODEL == ObjectModel.GC) {
    gcLinearFree(ptr);
    return;
  }
  heap.free(ptr);
}

/**
 * Explicit linear-memory buffer with owned or borrowed lifetime and deterministic
 * invalidation on `free()` or `resize()`.
 */
export class LinearBuffer {
  private ptr_: usize;
  private byteLength_: i32;
  private owned_: bool;
  private detached_: bool;
  private generation_: u32;

  constructor(byteLength: i32) {
    if (byteLength < 0 || byteLength > (1 << 29)) throw new RangeError(E_INVALIDLENGTH);
    this.ptr_ = allocRaw(byteLength);
    this.byteLength_ = byteLength;
    this.owned_ = true;
    this.detached_ = false;
    this.generation_ = 1;
  }

  /** Creates a non-owning borrowed view over an existing linear address. */
  static borrow(address: usize, byteLength: i32): LinearBuffer {
    if (byteLength < 0 || byteLength > (1 << 29)) throw new RangeError(E_INVALIDLENGTH);
    let buf = new LinearBuffer(0);
    freeRaw(buf.ptr_);
    buf.ptr_ = address;
    buf.byteLength_ = byteLength;
    buf.owned_ = false;
    buf.detached_ = false;
    buf.generation_ = 1;
    return buf;
  }

  /** Allocates an owned LinearBuffer and copies bytes from a managed ArrayBuffer. */
  static fromArrayBuffer(src: ArrayBuffer): LinearBuffer {
    let len = src.byteLength;
    let buf = new LinearBuffer(len);
    if (len > 0) buf.copyFromArrayBuffer(src, 0, 0, len);
    return buf;
  }

  /** Real linear memory address. Throws if detached. */
  get address(): usize {
    if (this.detached_) throw new Error(E_DETACHED);
    return this.ptr_;
  }

  /** Alias for `address`. Throws if detached. */
  get ptr(): usize {
    if (this.detached_) throw new Error(E_DETACHED);
    return this.ptr_;
  }

  get byteLength(): i32 {
    return this.detached_ ? 0 : this.byteLength_;
  }

  get isOwned(): bool {
    return this.owned_;
  }

  get isDetached(): bool {
    return this.detached_;
  }

  /** Monotonic generation counter incremented on `free()` and `resize()`. */
  get generation(): u32 {
    return this.generation_;
  }

  /** Detaches this buffer and reclaims linear memory if owned. Idempotent. */
  free(): void {
    if (this.detached_) return;
    if (this.owned_ && this.ptr_ != 0) {
      freeRaw(this.ptr_);
    }
    this.ptr_ = 0;
    this.byteLength_ = 0;
    this.detached_ = true;
    this.generation_++;
  }

  /** Reallocates an owned buffer, invalidating previous raw addresses and bumping `generation`. */
  resize(newByteLength: i32): void {
    if (this.detached_) throw new Error(E_DETACHED);
    if (!this.owned_) throw new Error(E_NOTOWNED);
    if (newByteLength < 0 || newByteLength > (1 << 29)) throw new RangeError(E_INVALIDLENGTH);
    let newPtr = allocRaw(newByteLength);
    let copyLen = min(this.byteLength_, newByteLength);
    if (copyLen > 0) {
      memory.copy(newPtr, this.ptr_, <usize>copyLen);
    }
    freeRaw(this.ptr_);
    this.ptr_ = newPtr;
    this.byteLength_ = newByteLength;
    this.generation_++;
  }

  /** Loads a scalar value at `byteOffset` with detach and bounds checks. */
  load<T extends number>(byteOffset: i32): T {
    if (this.detached_) throw new Error(E_DETACHED);
    if (
      byteOffset < 0 ||
      <u32>byteOffset > <u32>this.byteLength_ ||
      <u32>(this.byteLength_ - byteOffset) < <u32>sizeof<T>()
    ) {
      throw new RangeError(E_INDEXOUTOFRANGE);
    }
    return load<T>(this.ptr_ + <usize>byteOffset);
  }

  /** Stores a scalar value at `byteOffset` with detach and bounds checks. */
  store<T extends number>(byteOffset: i32, value: T): void {
    if (this.detached_) throw new Error(E_DETACHED);
    if (
      byteOffset < 0 ||
      <u32>byteOffset > <u32>this.byteLength_ ||
      <u32>(this.byteLength_ - byteOffset) < <u32>sizeof<T>()
    ) {
      throw new RangeError(E_INDEXOUTOFRANGE);
    }
    store<T>(this.ptr_ + <usize>byteOffset, value);
  }

  /** Copies bytes from a managed ArrayBuffer into this LinearBuffer. */
  copyFromArrayBuffer(
    src: ArrayBuffer,
    srcByteOffset: i32 = 0,
    dstByteOffset: i32 = 0,
    byteLength: i32 = -1
  ): void {
    if (this.detached_) throw new Error(E_DETACHED);
    let srcTotal = ASC_OBJECT_MODEL == ObjectModel.GC ? __gc_ab_len(src) : src.byteLength;
    let len = byteLength == -1 ? srcTotal - srcByteOffset : byteLength;
    if (
      srcByteOffset < 0 || dstByteOffset < 0 || len < 0 ||
      <u32>srcByteOffset > <u32>srcTotal ||
      <u32>(srcTotal - srcByteOffset) < <u32>len ||
      <u32>dstByteOffset > <u32>this.byteLength_ ||
      <u32>(this.byteLength_ - dstByteOffset) < <u32>len
    ) {
      throw new RangeError(E_INDEXOUTOFRANGE);
    }
    if (len == 0) return;
    let dstPtr = this.ptr_ + <usize>dstByteOffset;
    if (ASC_OBJECT_MODEL == ObjectModel.GC) {
      for (let i = 0; i < len; ++i) {
        store<u8>(dstPtr + <usize>i, __gc_ab_get_u8(src, srcByteOffset + i));
      }
    } else {
      memory.copy(dstPtr, changetype<usize>(src) + <usize>srcByteOffset, <usize>len);
    }
  }

  /** Copies bytes from this LinearBuffer into a managed ArrayBuffer. */
  copyToArrayBuffer(
    dst: ArrayBuffer,
    dstByteOffset: i32 = 0,
    srcByteOffset: i32 = 0,
    byteLength: i32 = -1
  ): void {
    if (this.detached_) throw new Error(E_DETACHED);
    let dstTotal = ASC_OBJECT_MODEL == ObjectModel.GC ? __gc_ab_len(dst) : dst.byteLength;
    let len = byteLength == -1 ? this.byteLength_ - srcByteOffset : byteLength;
    if (
      srcByteOffset < 0 || dstByteOffset < 0 || len < 0 ||
      <u32>srcByteOffset > <u32>this.byteLength_ ||
      <u32>(this.byteLength_ - srcByteOffset) < <u32>len ||
      <u32>dstByteOffset > <u32>dstTotal ||
      <u32>(dstTotal - dstByteOffset) < <u32>len
    ) {
      throw new RangeError(E_INDEXOUTOFRANGE);
    }
    if (len == 0) return;
    let srcPtr = this.ptr_ + <usize>srcByteOffset;
    if (ASC_OBJECT_MODEL == ObjectModel.GC) {
      for (let i = 0; i < len; ++i) {
        __gc_ab_set_u8(dst, dstByteOffset + i, load<u8>(srcPtr + <usize>i));
      }
    } else {
      memory.copy(changetype<usize>(dst) + <usize>dstByteOffset, srcPtr, <usize>len);
    }
  }

  /** Allocates a fresh managed ArrayBuffer containing a copy of this LinearBuffer's bytes. */
  toArrayBuffer(): ArrayBuffer {
    if (this.detached_) throw new Error(E_DETACHED);
    let len = this.byteLength_;
    let out = ASC_OBJECT_MODEL == ObjectModel.GC ? __gc_ab_new(len) : new ArrayBuffer(len);
    if (len > 0) this.copyToArrayBuffer(out, 0, 0, len);
    return out;
  }
}

/**
 * Arena allocator backed by an owned LinearBuffer slab.
 * All borrowed slices allocated from the arena are invalidated on `reset()` or `free()`.
 */
export class LinearArena {
  private slab: LinearBuffer;
  private offset: i32 = 0;
  private borrowed: Array<LinearBuffer> = new Array<LinearBuffer>();

  constructor(capacityBytes: i32) {
    this.slab = new LinearBuffer(capacityBytes);
  }

  get capacity(): i32 {
    return this.slab.byteLength;
  }

  get usedBytes(): i32 {
    return this.offset;
  }

  get isDetached(): bool {
    return this.slab.isDetached;
  }

  /** Allocates a 16-byte-aligned borrowed LinearBuffer from the arena slab. */
  alloc(byteLength: i32): LinearBuffer {
    if (this.slab.isDetached) throw new Error(E_DETACHED);
    if (byteLength < 0) throw new RangeError(E_INVALIDLENGTH);
    let cap = this.slab.byteLength;
    let alignedOff = (this.offset + 15) & ~15;
    if (
      alignedOff < this.offset ||
      <u32>alignedOff > <u32>cap ||
      <u32>(cap - alignedOff) < <u32>byteLength
    ) {
      throw new RangeError(E_INVALIDLENGTH);
    }
    let addr = this.slab.address + <usize>alignedOff;
    if (byteLength > 0) memory.fill(addr, 0, <usize>byteLength);
    this.offset = alignedOff + byteLength;
    let view = LinearBuffer.borrow(addr, byteLength);
    this.borrowed.push(view);
    return view;
  }

  /** Detaches all borrowed slices and resets the bump offset to 0. */
  reset(): void {
    let list = this.borrowed;
    for (let i = 0, n = list.length; i < n; ++i) {
      unchecked(list[i]).free();
    }
    list.length = 0;
    this.offset = 0;
  }

  /** Detaches all borrowed slices and frees the underlying slab. */
  free(): void {
    this.reset();
    this.slab.free();
  }
}
