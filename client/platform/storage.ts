export interface StorageReadResult {
  /** False when persistent storage is missing or throws on access/read. */
  available: boolean;
  /** The stored value, the in-memory copy when persistent storage is unavailable, else null. */
  value: string | null;
}

export interface SyncKeyValueBackend {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem?(key: string): void;
}

export interface AsyncKeyValueBackend {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
  removeItem?(key: string): Promise<void>;
}

const GLOBAL_MEMORY_SLOT = "__paseoProjectNotesMemoryStorageV1";
const GLOBAL_NATIVE_BRIDGE_SLOT = "__paseoProjectNotesStorageBridgeV1";

type GlobalStorageSlots = typeof globalThis & {
  [GLOBAL_MEMORY_SLOT]?: Map<string, string>;
  [GLOBAL_NATIVE_BRIDGE_SLOT]?: SyncKeyValueBackend | AsyncKeyValueBackend | null;
  __paseoPluginStorage?: SyncKeyValueBackend | AsyncKeyValueBackend;
  __PASEO_ASYNC_STORAGE__?: AsyncKeyValueBackend;
};

let localMemory = new Map<string, string>();
let registeredNativeBackend: SyncKeyValueBackend | AsyncKeyValueBackend | null = null;
let platformOsGetter: (() => string | undefined) | null = null;

/** Registers the React Native `Platform.OS` getter (called by `capabilities.ts`) without coupling pure-TS storage to RN. */
export function registerStoragePlatformGetter(getter: (() => string | undefined) | null): void {
  platformOsGetter = getter;
}

function currentPlatformOs(): string | undefined {
  if (platformOsGetter) {
    try {
      return platformOsGetter();
    } catch {
      return undefined;
    }
  }
  if (typeof navigator !== "undefined" && (navigator as { product?: string }).product === "ReactNative") {
    return "native";
  }
  return undefined;
}

function isWebPlatform(): boolean {
  const os = currentPlatformOs();
  if (os === "web") return true;
  if (os === undefined && typeof window !== "undefined") return true;
  return false;
}

function isNativePlatform(): boolean {
  const os = currentPlatformOs();
  return os !== undefined && os !== "web";
}

function getMemoryMap(): Map<string, string> {
  // On native RN, share in-memory cache across remounts/chunks via globalThis so prefs survive screen lifecycles.
  if (isNativePlatform()) {
    const g = globalThis as GlobalStorageSlots;
    if (!g[GLOBAL_MEMORY_SLOT]) {
      g[GLOBAL_MEMORY_SLOT] = new Map<string, string>();
    }
    return g[GLOBAL_MEMORY_SLOT]!;
  }
  return localMemory;
}

function webLocalStorage(): SyncKeyValueBackend | null {
  if (!isWebPlatform()) return null;
  try {
    return typeof window === "undefined" ? null : window.localStorage ?? null;
  } catch {
    return null;
  }
}

function resolveNativeBridge(): SyncKeyValueBackend | AsyncKeyValueBackend | null {
  if (registeredNativeBackend) return registeredNativeBackend;
  const g = globalThis as GlobalStorageSlots;
  return g[GLOBAL_NATIVE_BRIDGE_SLOT] ?? g.__paseoPluginStorage ?? g.__PASEO_ASYNC_STORAGE__ ?? null;
}

function isPromiseLike(value: unknown): value is Promise<unknown> {
  return value !== null && (typeof value === "object" || typeof value === "function")
    && typeof (value as { then?: unknown }).then === "function";
}

/** Registers an optional native key-value bridge (synchronous MMKV-style or async AsyncStorage-style). */
export function registerNativeStorageBridge(bridge: SyncKeyValueBackend | AsyncKeyValueBackend | null): void {
  registeredNativeBackend = bridge;
  (globalThis as GlobalStorageSlots)[GLOBAL_NATIVE_BRIDGE_SLOT] = bridge;
}

/**
 * Hydrates the in-memory native cache from an async native bridge (e.g. AsyncStorage) if present.
 * Safe no-op on web or when no async bridge is configured.
 */
export async function hydrateStorageKeys(keys: readonly string[]): Promise<void> {
  if (!isNativePlatform() || keys.length === 0) return;
  const bridge = resolveNativeBridge();
  if (!bridge) return;
  const mem = getMemoryMap();
  await Promise.all(
    keys.map(async key => {
      try {
        const raw = bridge.getItem(key);
        const value = isPromiseLike(raw) ? await raw : raw;
        if (typeof value === "string") {
          mem.set(key, value);
        }
      } catch {
        // Ignore bridge read failures; in-memory fallback remains intact.
      }
    }),
  );
}

/** Reads a persisted key across web (`localStorage`) and native (bridge + session-persistent memory). */
export function readStorage(key: string): StorageReadResult {
  const mem = getMemoryMap();
  const webStore = webLocalStorage();
  if (webStore) {
    try {
      const value = webStore.getItem(key);
      if (value !== null) {
        mem.set(key, value);
        return { available: true, value };
      }
      mem.delete(key);
      return { available: true, value: null };
    } catch {
      return { available: false, value: mem.get(key) ?? null };
    }
  }

  if (isNativePlatform()) {
    const bridge = resolveNativeBridge();
    if (bridge) {
      try {
        const raw = bridge.getItem(key);
        if (!isPromiseLike(raw)) {
          if (raw !== null) {
            mem.set(key, raw);
            return { available: true, value: raw };
          }
          mem.delete(key);
          return { available: true, value: null };
        }
        // Async bridge: warm cache in background and return current in-memory value immediately.
        void raw.then(resolved => {
          if (typeof resolved === "string") mem.set(key, resolved);
        }, () => undefined);
        return { available: true, value: mem.get(key) ?? null };
      } catch {
        return { available: false, value: mem.get(key) ?? null };
      }
    }
    // Native without external bridge still persists in global session memory across screen mounts.
    return { available: true, value: mem.get(key) ?? null };
  }

  return { available: false, value: mem.get(key) ?? null };
}

/** Writes a key across web (`localStorage`) and native (bridge + session-persistent memory). */
export function writeStorage(key: string, value: string): void {
  const mem = getMemoryMap();
  mem.set(key, value);
  const webStore = webLocalStorage();
  if (webStore) {
    try {
      webStore.setItem(key, value);
    } catch {
      // Storage unavailable/full: memory keeps the value for this session.
    }
    return;
  }
  if (isNativePlatform()) {
    const bridge = resolveNativeBridge();
    if (bridge) {
      try {
        const res = bridge.setItem(key, value);
        if (isPromiseLike(res)) {
          void res.catch(() => undefined);
        }
      } catch {
        // Ignore bridge write errors; session memory retains the value.
      }
    }
  }
}

/** Removes a persisted key across web and native storage layers. */
export function removeStorage(key: string): void {
  const mem = getMemoryMap();
  mem.delete(key);
  const webStore = webLocalStorage();
  if (webStore) {
    try {
      if (typeof webStore.removeItem === "function") webStore.removeItem(key);
      else webStore.setItem(key, "");
    } catch {
      // Ignore storage removal errors.
    }
    return;
  }
  if (isNativePlatform()) {
    const bridge = resolveNativeBridge();
    if (bridge) {
      try {
        const res = typeof bridge.removeItem === "function"
          ? bridge.removeItem(key)
          : bridge.setItem(key, "");
        if (isPromiseLike(res)) {
          void res.catch(() => undefined);
        }
      } catch {
        // Ignore bridge removal errors.
      }
    }
  }
}

/** Subscribes to web `pagehide`/`beforeunload` flushes without pulling in React Native; no-op on native/Node. */
export function subscribeStorageUnload(listener: () => void): () => void {
  if (!isWebPlatform()) return () => undefined;
  if (typeof window === "undefined" || typeof window.addEventListener !== "function") {
    return () => undefined;
  }
  window.addEventListener("pagehide", listener);
  window.addEventListener("beforeunload", listener);
  return () => {
    if (typeof window !== "undefined" && typeof window.removeEventListener === "function") {
      window.removeEventListener("pagehide", listener);
      window.removeEventListener("beforeunload", listener);
    }
  };
}

/** Clears in-memory storage (primarily for test isolation). */
export function clearMemoryStorage(): void {
  localMemory = new Map<string, string>();
  const g = globalThis as GlobalStorageSlots;
  g[GLOBAL_MEMORY_SLOT]?.clear();
}
