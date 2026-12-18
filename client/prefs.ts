/**
 * Safe persistence adapter for small view preferences. Uses Web Storage when available and
 * keeps an in-memory copy as fallback for private mode or environments without storage.
 */
const memory = new Map<string, string>();

function storage(): Pick<Storage, "getItem" | "setItem"> | null {
  try {
    if (typeof window !== "undefined" && window.localStorage) return window.localStorage;
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

/** Returns the stored value, the in-memory copy when storage is unavailable, else `unavailable`. */
export function readPref(key: string, unavailable: string | null = null): string | null {
  const store = storage();
  if (store) {
    try {
      const value = store.getItem(key);
      if (value !== null) {
        memory.set(key, value);
        return value;
      }
    } catch { /* fall back to the in-memory copy */ }
  }
  return memory.get(key) ?? unavailable;
}

export function writePref(key: string, value: string): void {
  memory.set(key, value);
  try { storage()?.setItem(key, value); } catch { /* storage unavailable: memory keeps the value for this session */ }
}
