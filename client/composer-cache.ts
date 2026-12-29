import type { ComposerNote } from "../shared/composer";

export interface ComposerPromptSnapshot {
  items: ComposerNote[];
  truncated: boolean;
  unavailable: number;
  fetchedAt: number;
}

const CACHE_KEY = "__paseoComposerPromptsV1";
const globalStore = globalThis as unknown as Record<string, Map<string, ComposerPromptSnapshot> | undefined>;

function store(): Map<string, ComposerPromptSnapshot> {
  return globalStore[CACHE_KEY] ?? (globalStore[CACHE_KEY] = new Map<string, ComposerPromptSnapshot>());
}

function isComposerNote(value: unknown): value is ComposerNote {
  if (!value || typeof value !== "object") return false;
  const note = value as Partial<ComposerNote>;
  return typeof note.id === "string"
    && typeof note.projectId === "string"
    && typeof note.title === "string"
    && typeof note.body === "string"
    && typeof note.projectName === "string";
}

const DEFAULT_HOST_SLOT = "__default__";

function normalizeHostId(hostId?: string): string {
  const trimmed = hostId?.trim();
  return trimmed ? trimmed : DEFAULT_HOST_SLOT;
}

function keyFor(language: string, hostId?: string): string {
  return `${normalizeHostId(hostId)}:${language}`;
}

/**
 * Data-only warm cache for the default prompt list (`query === ""`, `promptsOnly === true`).
 * Strictly isolated per `hostId` (with an independent default slot when `hostId` is omitted/empty, never falling back
 * across hosts via a wildcard `*` slot), so reopening or reconnecting paints immediately without cross-host leakage.
 */
export function writePromptCache(
  language: string,
  payload: unknown,
  hostId?: string,
  now = Date.now(),
): void {
  if (!payload || typeof payload !== "object") return;
  const raw = payload as { items?: unknown; truncated?: unknown; unavailable?: unknown };
  if (!Array.isArray(raw.items)) return;
  if (raw.items.some(item => !isComposerNote(item))) return;
  const snapshot: ComposerPromptSnapshot = {
    items: raw.items.slice(),
    truncated: Boolean(raw.truncated),
    unavailable: typeof raw.unavailable === "number" ? raw.unavailable : 0,
    fetchedAt: now,
  };
  store().set(keyFor(language, hostId), snapshot);
}

/** Reads the warm snapshot strictly for `hostId` and `language` (never falls back to another host). */
export function readPromptCache(hostId: string, language: string): ComposerPromptSnapshot | undefined {
  return store().get(keyFor(language, hostId));
}

/**
 * Local instant filter for non-truncated prompt caches while the server query is in flight.
 * Returns undefined when the cache is truncated so partial results never impersonate a complete search.
 */
export function filterCachedPrompts(snapshot: ComposerPromptSnapshot, query: string): ComposerPromptSnapshot | undefined {
  if (snapshot.truncated) return undefined;
  const needle = query.trim().toLocaleLowerCase();
  if (!needle) return snapshot;
  return {
    items: snapshot.items.filter(item => `${item.title}\n${item.body}\n${item.projectName}`.toLocaleLowerCase().includes(needle)),
    truncated: false,
    unavailable: snapshot.unavailable,
    fetchedAt: snapshot.fetchedAt,
  };
}

/** Test-only helper to clear the process-global prompt cache between isolated test cases. */
export function resetPromptCache(): void {
  globalStore[CACHE_KEY]?.clear();
}
