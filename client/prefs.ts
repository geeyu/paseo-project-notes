/**
 * Safe persistence adapter for small view preferences. Uses Web Storage when it can be read, and keeps an
 * in-memory copy as fallback for private mode or environments without storage. `available` tells callers
 * "Web Storage is blocked" apart from "this key was never set".
 */
export interface PrefRead {
  /** False when Web Storage is missing or throws on access/read. */
  available: boolean;
  /** The stored value, the in-memory copy when storage is unavailable, else null. */
  value: string | null;
}

const memory = new Map<string, string>();

function storage(): Pick<Storage, "getItem" | "setItem"> | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage ?? null;
  } catch {
    return null;
  }
}

export function readPref(key: string): PrefRead {
  const store = storage();
  if (store) {
    try {
      const value = store.getItem(key);
      if (value !== null) {
        memory.set(key, value);
        return { available: true, value };
      }
      memory.delete(key);
      return { available: true, value: null };
    } catch { /* blocked on read: fall through as unavailable */ }
  }
  return { available: false, value: memory.get(key) ?? null };
}

export function writePref(key: string, value: string): void {
  memory.set(key, value);
  try { storage()?.setItem(key, value); } catch { /* storage unavailable: memory keeps the value for this session */ }
}
