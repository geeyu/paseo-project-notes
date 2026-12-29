import { readStorage, removeStorage, writeStorage, type StorageReadResult } from "./platform/storage";

/**
 * Cross-platform persistence adapter for small view preferences.
 * Backed by `client/platform/storage.ts` (Web `localStorage` on web; native bridge + session-persistent memory on RN).
 * `available` tells callers "storage is unavailable/blocked" apart from "this key was never set".
 */
export type PrefRead = StorageReadResult;

export function readPref(key: string): PrefRead {
  return readStorage(key);
}

export function writePref(key: string, value: string): void {
  writeStorage(key, value);
}

export function removePref(key: string): void {
  removeStorage(key);
}
