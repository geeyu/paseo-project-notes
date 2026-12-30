import { t } from "../shared/text";
import { currentLanguage, onTextChange } from "../shared/i18n";
import { useI18n } from "./i18n-client";
import type { PluginButtonContentProps, PluginButtonIconProps, PluginButtonRegistration, PluginClientContext } from "@getpaseo/plugin/client";
import { Icon, useToast } from "@getpaseo/plugin/client/ui";
import { createElement, useEffect, useRef, type ComponentType } from "react";
import { Dimensions } from "react-native";
import { writePromptCache } from "./composer-cache";
import { onComposerNotice, showComposerNotice } from "./composer-notice";
import type { AgentDirectory, AgentLite } from "./agent-directory";
import type { QuickStore } from "./quick-store";
import { createQuickPills, DEFAULT_QUICK_PILL_ICONS } from "./quick-pills";
import { composerSearchRpc } from "../shared/composer";
import { composerCapabilitiesRpc } from "../shared/composer-boot";
import { quickRef, type QuickEntry } from "../shared/quick";
import type { QuickActions } from "./quick-send";

/** Cold-start dedup window: initial directory snapshot and quick-store load reuse the startup probe. */
const COLD_START_PROBE_DEDUP_MS = 2_000;

/** The prompt library's non-empty signal, shared by every agent and read once per client until it changes. */
interface PromptProbe {
  count: number;
  state: "idle" | "loading" | "ready";
  lastProbeAt: number;
  listeners: Set<() => void>;
}
const promptProbes = new WeakMap<object, PromptProbe>();
const fallbackClientHostIds = new WeakMap<object, string>();
let fallbackClientSeq = 0;

function resolveClientHostId(client: PluginClientContext, explicitHostId?: string): string {
  if (explicitHostId?.trim()) return explicitHostId.trim();
  const raw = client as unknown as {
    host?: { id?: unknown };
    id?: unknown;
    hostId?: unknown;
    serverId?: unknown;
    paseo?: { hostId?: unknown; serverId?: unknown; host?: { id?: unknown } };
  };
  for (const candidate of [
    raw.host?.id,
    raw.hostId,
    raw.serverId,
    raw.id,
    raw.paseo?.host?.id,
    raw.paseo?.hostId,
    raw.paseo?.serverId,
  ]) {
    if (typeof candidate === "string" && candidate.trim()) return candidate.trim();
  }
  const key = client as unknown as object;
  let fallback = fallbackClientHostIds.get(key);
  if (!fallback) {
    fallback = `client:${++fallbackClientSeq}`;
    fallbackClientHostIds.set(key, fallback);
  }
  return fallback;
}

/**
 * Composer pills: 「指令」 (`note-prompts`) on every agent, then the quick prompts (`quick-*` / `quick-menu`).
 * Uses Paseo-native monochrome icons and folds quick prompts into a single compact menu pill on narrow viewports (< 1024px).
 */
export function contributePromptPills(client: PluginClientContext, PromptPopover: ComponentType<PluginButtonContentProps & { quick?: QuickEntry }>, services: { directory: AgentDirectory; quick: QuickStore }, actions: () => Promise<QuickActions>, hostId?: string) {
  const { directory, quick: store } = services;
  let activeHostId = resolveClientHostId(client, hostId);
  const activeToasts = new Set<(message: string) => void>();
  const pendingNotices: string[] = [];
  const flushPendingNotices = () => {
    const latest = [...activeToasts].at(-1);
    if (!latest || pendingNotices.length === 0) return;
    const queued = pendingNotices.splice(0, pendingNotices.length);
    for (const message of queued) latest(message);
  };
  let stopNotice: (() => void) | null = onComposerNotice(client.paseo, message => {
    const latest = [...activeToasts].at(-1);
    if (latest) {
      latest(message);
      return;
    }
    pendingNotices.push(message);
    if (pendingNotices.length > 8) pendingNotices.shift();
  });
  function useNoticeForwarder() {
    const toast = useToast();
    const showRef = useRef(toast.show);
    showRef.current = toast.show;
    useEffect(() => {
      const forward = (message: string) => showRef.current(message, { variant: "success" });
      activeToasts.add(forward);
      flushPendingNotices();
      return () => {
        activeToasts.delete(forward);
      };
    }, []);
  }
  /** Invisible composer-level bridge so slash-command & timeline notices surface even at 0 prompts. */
  function ComposerNoticeBridge() {
    useNoticeForwarder();
    return null;
  }
  let removeNoticeBridge: (() => void) | null = null;
  if (typeof client.addComposerPillItem === "function") {
    try {
      removeNoticeBridge = client.addComposerPillItem({
        id: "composer-notice",
        title: t("boot.pillTitle"),
        Component: ComposerNoticeBridge,
      });
    } catch {
      removeNoticeBridge = null;
    }
  }
  function PromptIcon({ theme, size, color }: PluginButtonIconProps) {
    useI18n();
    useNoticeForwarder();
    return <Icon name="Terminal" color={color ?? theme.colors.foregroundMuted} size={size} />;
  }
  // One stable fill form per prompt: the prompt picker opened on it.
  const forms = new Map<string, ComponentType<PluginButtonContentProps>>();
  const fill = (entry: QuickEntry) => {
    let form = forms.get(quickRef(entry));
    if (!form) {
      const ref = { ...entry };
      form = (props: PluginButtonContentProps) => createElement(PromptPopover, { ...props, quick: ref });
      forms.set(quickRef(entry), form);
    }
    return form;
  };
  const quick = createQuickPills({
    addComposerPill: contribution => client.addComposerPill(contribution),
    // A chunk that will not load sent nothing (pressing again is safe); a lost answer is the sender's to word.
    send: (request, hooks) => actions().then(loaded => loaded.quickSend(request, hooks), (error: unknown) => { throw new Error(hooks.notSent(error instanceof Error ? error.message.slice(0, 300) : String(error))); }),
    notice: message => showComposerNotice(client.paseo, message),
    openManager: () => client.openScreen({ screenId: "notes", params: { view: "quick" } }),
    fill,
    openFill: (agentId, entry) => client.openScreen({ screenId: "prompts", params: { agentId, projectId: entry.projectId, itemId: entry.itemId } }),
    icons: DEFAULT_QUICK_PILL_ICONS,
  });
  // Paseo's pill row is one line that neither wraps nor scrolls: separate one-tap pills would squeeze every plugin's
  // label to a letter on a phone, and on a window under 1024 px with the sidebar (a 900 px window leaves the composer
  // about 550 px). There they fold into one menu pill, following rotation and resizing. Known before the first pill
  // registers, so nothing unfolds and folds again.
  const narrow = () => { const { width } = Dimensions.get("window"); return width > 0 && width < 1024; };
  quick.setNarrow(narrow());
  const resized = Dimensions.addEventListener?.("change", () => quick.setNarrow(narrow()));
  const library = new Map<string, { workspaceId: string; registration: PluginButtonRegistration }>();
  // Every agent seen, with its workspace, so heads and old pills can be reconciled even while the library pill is hidden.
  const places = new Map<string, string>();
  let stopped = false, capabilities: "none" | "loading" | "loaded" = "none";
  const probeKey = client as unknown as object;
  let cachedProbe = promptProbes.get(probeKey);
  if (!cachedProbe) { cachedProbe = { count: 0, state: "idle", lastProbeAt: 0, listeners: new Set() }; promptProbes.set(probeKey, cachedProbe); }
  const probe = cachedProbe;
  let probeSequence = 0;
  let sawInitialDirectorySnapshot = directory.ready();
  let sawInitialStoreReady = store.ready();
  const isFreshColdStartProbe = () =>
    probe.state === "loading" || (probe.state === "ready" && Date.now() - probe.lastProbeAt < COLD_START_PROBE_DEDUP_MS);
  // Probe the library once (shared across agents); a reconnect or settings change re-reads it.
  const probePrompts = (force = false) => {
    if (stopped || probe.state === "loading" || (probe.state === "ready" && !force)) return;
    probe.state = "loading";
    probe.lastProbeAt = Date.now();
    const sequence = ++probeSequence;
    const language = currentLanguage();
    client.rpc(composerSearchRpc, { query: "", promptsOnly: true }).then(result => {
      if (sequence !== probeSequence) return;
      const items = typeof result === "object" && result !== null && "items" in result && Array.isArray(result.items) ? result.items : [];
      writePromptCache(language, result, activeHostId);
      probe.count = items.length;
      probe.state = "ready";
      probe.lastProbeAt = Date.now();
      for (const listener of [...probe.listeners]) listener();
    }, () => {
      if (sequence !== probeSequence) return;
      probe.count = 0;
      probe.state = "idle";
      for (const listener of [...probe.listeners]) listener();
    });
  };
  /** The board's live prompt count: 0 → 1 registers the pill on every active agent at once, 1 → 0 removes it. */
  function setPromptCount(count: number, nextHostId?: string) {
    if (stopped) return;
    if (nextHostId?.trim()) activeHostId = nextHostId.trim();
    const next = Math.max(0, Math.floor(count));
    if (next === 0) writePromptCache(currentLanguage(), { items: [], truncated: false, unavailable: 0 }, activeHostId);
    if (probe.count === next && probe.state === "ready") return;
    probeSequence++;
    probe.count = next;
    probe.state = "ready";
    reconcileLibrary();
  }
  // Whether a running agent takes a message mid-turn depends on the daemon's provider config: read it once a prompt shows.
  const loadCapabilities = () => {
    if (capabilities !== "none" || !quick.active()) return;
    capabilities = "loading";
    client.rpc(composerCapabilitiesRpc, {}).then(result => { if (stopped) return; capabilities = "loaded"; quick.setSteerable(result.steerableProviders); }, () => { capabilities = "none"; });
  };
  function dropPills(id: string) { library.get(id)?.registration.remove(); library.delete(id); quick.removeAgent(id); }
  function remove(id: string) { dropPills(id); places.delete(id); }
  // The library pill exists only while prompts exist: it appears before the quick pills and leaves when the last prompt goes.
  function reconcileLibrary() {
    if (stopped) return;
    const wanted = probe.count > 0 || store.entries().length > 0;
    const agents = directory.ready() ? directory.list() : [];
    for (const agent of agents) {
      const existing = library.get(agent.id);
      if (wanted && !existing) { dropPills(agent.id); put(agent); }
      else if (!wanted && existing) { existing.registration.remove(); library.delete(agent.id); }
    }
  }
  probe.listeners.add(reconcileLibrary);
  function put(agent: AgentLite) {
    if (stopped) return;
    if (!agent.workspaceId) { remove(agent.id); return; }
    const previousWorkspace = places.get(agent.id);
    if (previousWorkspace && previousWorkspace !== agent.workspaceId) remove(agent.id);
    places.set(agent.id, agent.workspaceId);
    const existingLibrary = library.get(agent.id);
    if (!(probe.count > 0 || store.entries().length > 0)) {
      if (existingLibrary) { existingLibrary.registration.remove(); library.delete(agent.id); }
    } else if (existingLibrary?.workspaceId !== agent.workspaceId) {
      existingLibrary?.registration.remove();
      library.set(agent.id, { workspaceId: agent.workspaceId, registration: client.addComposerPill({ id: "note-prompts", workspaceId: agent.workspaceId, agentId: agent.id, button: { title: t("boot.pillTitle"), label: t("boot.pillLabel"), icon: PromptIcon, behavior: { kind: "popover", Content: PromptPopover } } }) });
    }
    // After the library pill: registration order is display order.
    quick.setAgent(agent);
  }
  const stopDirectory = directory.subscribe(changed => {
    if (changed === null) {
      const isInitialSnapshot = !sawInitialDirectorySnapshot;
      sawInitialDirectorySnapshot = true;
      if (!isInitialSnapshot || !isFreshColdStartProbe()) {
        probePrompts(true);
      }
      const live = new Set<string>();
      for (const agent of directory.list()) { live.add(agent.id); put(agent); }
      for (const id of [...places.keys()]) if (!live.has(id)) remove(id);
      loadCapabilities();
      return;
    }
    changed.forEach(id => { const agent = directory.get(id); if (agent) put(agent); else remove(id); });
  });
  if (directory.ready()) for (const agent of directory.list()) put(agent);
  const showEntries = () => { if (store.ready()) { reconcileLibrary(); quick.setEntries(store.entries()); loadCapabilities(); } };
  const stopStore = store.subscribe(() => {
    const isInitialLoad = !sawInitialStoreReady && store.ready();
    if (store.ready()) sawInitialStoreReady = true;
    showEntries();
    if (!isInitialLoad || !isFreshColdStartProbe()) {
      probePrompts(true);
    }
  });
  showEntries();
  probePrompts();
  const stopText = onTextChange(() => {
    // Presentation only (no behavior): an open library popover stays open.
    for (const pill of library.values()) pill.registration.update({ title: t("boot.pillTitle"), label: t("boot.pillLabel") });
    quick.refreshText();
  });
  return {
    setPromptCount,
    stop: () => {
      stopped = true;
      activeToasts.clear();
      pendingNotices.length = 0;
      stopNotice?.();
      stopNotice = null;
      removeNoticeBridge?.();
      removeNoticeBridge = null;
      probe.listeners.delete(reconcileLibrary);
      stopText(); stopStore(); stopDirectory(); resized?.remove();
      quick.removeAll();
      for (const id of [...library.keys()]) remove(id);
    },
  };
}
