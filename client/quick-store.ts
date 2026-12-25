import type { PluginClientContext } from "@getpaseo/plugin/client";
import { promptsReadRpc, type PromptItem } from "../shared/prompts";
import { QUICK_SETTINGS_ID, quickEntries, quickSettingsRpc, type QuickEntry } from "../shared/quick";

/** The quick prompt list (一键发送) as one live copy for the pills and the board, paired with the decoupled PromptStore. */
export interface QuickStore {
  /** Every entry, hidden ones included, in pill order. */
  entries(): QuickEntry[];
  /** The setting's revision (for saving), null before the first read. */
  revision(): string | null;
  ready(): boolean;
  /** Latest prompts fetched from the decoupled `promptsReadRpc` store (active + deleted). */
  prompts?(): PromptItem[];
  promptsReady?(): boolean;
  subscribe(listener: () => void): () => void;
  version(): number;
  /** A save answered with these values: use them now (the host's change event re-reads them anyway). */
  adopt(values: unknown, revision: string): void;
  /** Adopts a fresh prompt list after a `promptsWriteRpc` mutation. */
  adoptPrompts?(items: readonly PromptItem[]): void;
  refresh(): Promise<void>;
  refreshPrompts?(): Promise<void>;
  dispose(): void;
}

type Observer = (events: ["status.plugin_settings_changed"], options: { signal: AbortSignal }) => {
  subscribe(observer: { snapshot(): void; update(message: unknown): void; error?(error: unknown): void }): () => void; release(): Promise<void>;
};
const isQuickChange = (message: unknown) => {
  const { type, payload } = (message ?? {}) as { type?: unknown; payload?: { status?: unknown; settingsId?: unknown } | null };
  return type === "status" && payload?.status === "plugin_settings_changed" && payload.settingsId === QUICK_SETTINGS_ID;
};

/**
 * Reads the setting after every (re)connect and whenever any app changes it (the host's settings event), so pills follow
 * an edit on another device at once without polling. Reads that overlap answer in order: only the last one counts.
 * PromptStore reads (`promptsReadRpc`) are strictly on-demand via `refreshPrompts()` / `adoptPrompts()` so plugin boot
 * sends zero extra RPCs.
 */
export function createQuickStore(client: Pick<PluginClientContext, "paseo" | "rpc">): QuickStore {
  let list: QuickEntry[] = [], revision: string | null = null, loaded = false, changes = 0, reads = 0, stopped = false;
  let promptList: PromptItem[] = [], promptsLoaded = false, promptReads = 0;
  const listeners = new Set<() => void>(), lifetime = new AbortController();
  const notify = () => {
    changes++;
    for (const listener of [...listeners]) { try { listener(); } catch { /* One view's failure must not stop the others. */ } }
  };
  const publish = (values: unknown, next: string) => {
    const entries = quickEntries(values);
    if (loaded && next === revision && JSON.stringify(entries) === JSON.stringify(list)) return;
    list = entries; revision = next; loaded = true;
    notify();
  };
  const publishPrompts = (items: readonly PromptItem[]) => {
    const copy = items.slice();
    if (promptsLoaded && JSON.stringify(copy) === JSON.stringify(promptList)) return;
    promptList = copy;
    promptsLoaded = true;
    notify();
  };
  const refreshPrompts = async () => {
    const ticket = ++promptReads;
    try {
      const file = await client.rpc(promptsReadRpc, { includeDeleted: true });
      if (stopped || ticket !== promptReads) return;
      publishPrompts(file.prompts);
    } catch { /* Offline or older host without promptsReadRpc: fall back gracefully. */ }
  };
  const refresh = async () => {
    const ticket = ++reads;
    try {
      const result = await client.rpc(quickSettingsRpc.read, {});
      if (stopped || ticket !== reads) return;
      // An unreadable file counts as an empty list; saving replaces it with a valid one.
      publish(result.status === "ready" ? result.values : {}, result.revision);
    } catch { /* Offline or reloading: the next connect reads again. */ }
  };
  let release = () => {};
  const observe = (client.paseo as { observeEvents?: unknown }).observeEvents;
  if (typeof observe === "function") {
    try {
      const observation = (observe as Observer).call(client.paseo, ["status.plugin_settings_changed"], { signal: lifetime.signal });
      const unsubscribe = observation.subscribe({ snapshot: () => void refresh(), update: message => { if (isQuickChange(message)) void refresh(); }, error: () => undefined });
      release = () => { unsubscribe(); void observation.release().catch(() => undefined); };
    } catch { void refresh(); }
  } else void refresh();
  return {
    entries: () => list,
    revision: () => revision,
    ready: () => loaded,
    prompts: () => promptList,
    promptsReady: () => promptsLoaded,
    subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    version: () => changes,
    adopt(values, next) { reads++; publish(values, next); },
    adoptPrompts(items) { promptReads++; publishPrompts(items); },
    refresh,
    refreshPrompts,
    dispose() { stopped = true; lifetime.abort(); release(); listeners.clear(); },
  };
}
