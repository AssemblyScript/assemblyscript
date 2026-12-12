import { ObjectModel } from "shared/objectmodel";
import { encode, decode, URI_UNSAFE, URL_UNSAFE } from "./util/uri";
import { encodeGC, decodeGC } from "./util/gcuri";

export function encodeURI(str: string): string {
  if (ASC_OBJECT_MODEL == ObjectModel.GC) return encodeGC(str, false);
  return changetype<string>(encode(changetype<usize>(str), str.length, URI_UNSAFE));
}

export function decodeURI(str: string): string {
  if (ASC_OBJECT_MODEL == ObjectModel.GC) return decodeGC(str, false);
  return changetype<string>(decode(changetype<usize>(str), str.length, false));
}

export function encodeURIComponent(str: string): string {
  if (ASC_OBJECT_MODEL == ObjectModel.GC) return encodeGC(str, true);
  return changetype<string>(encode(changetype<usize>(str), str.length, URL_UNSAFE));
}

export function decodeURIComponent(str: string): string {
  if (ASC_OBJECT_MODEL == ObjectModel.GC) return decodeGC(str, true);
  return changetype<string>(decode(changetype<usize>(str), str.length, true));
}
