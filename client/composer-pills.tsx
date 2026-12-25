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
import { createQuickPills } from "./quick-pills";
import { composerSearchRpc } from "../shared/composer";
import { composerCapabilitiesRpc } from "../shared/composer-boot";
import { quickRef, type QuickEntry } from "../shared/quick";
import type { QuickActions } from "./quick-send";
import { openLatestDesignDialog } from "./design-popover";

/** Pick the light or the dark shade of a mark for the composer's ground, by the same contrast rule as the kit. */
function markColor(surface: string, light: string, dark: string): string {
  const short = /^#([a-f\d])([a-f\d])([a-f\d])$/i.exec(surface);
  const hex = short ? short.slice(1).map(part => part + part).join("") : /^#([a-f\d]{6})(?:[a-f\d]{2})?$/i.exec(surface)?.[1];
  if (!hex) return light;
  const [r, g, b] = [0, 2, 4].map(offset => { const channel = parseInt(hex.slice(offset, offset + 2), 16) / 255; return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4; });
  const luminance = 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
  return 1.05 / (luminance + 0.05) > (luminance + 0.05) / 0.05 ? dark : light;
}
/** The kit's violet (prompts), amber (waits for something) and blue (the notes screen) marks. */
const VIOLET: [string, string] = ["#8B5CF6", "#A78BFA"], AMBER: [string, string] = ["#D97706", "#FBBF24"], GREEN: [string, string] = ["#059669", "#34D399"];
const mark = (name: string, colors: [string, string]) => function PillMark({ theme, size }: PluginButtonIconProps) {
  return <Icon name={name} color={markColor(theme.colors.surface0, colors[0], colors[1])} size={size} />;
};

/** The prompt library's non-empty signal, shared by every agent and read once per client until it changes. */
interface PromptProbe {
  count: number;
  state: "idle" | "loading" | "ready";
  listeners: Set<() => void>;
}
const promptProbes = new WeakMap<object, PromptProbe>();

/**
 * Composer pills: 「提示词」 (`note-prompts`) on every agent, then the quick prompts (`quick-*` / `quick-menu`),
 * plus the Space-level latest design header button (`note-latest-design`).
 * Coexists peacefully with Zero-Burden Flow's `space-checklist` composer pill item and `project-notes-hub` header
 * button registered in `paseo-native-hooks.tsx` (distinct contribution IDs, zero overlapping lifecycle teardown).
 * One shared observation of the agent directory, no timeline reads or per-agent polling; the library and each prompt's
 * text are read only when used, and the send itself (`actions`, the quick chunk) comes with the first press.
 */
export function contributePromptPills(client: PluginClientContext, PromptPopover: ComponentType<PluginButtonContentProps & { quick?: QuickEntry }>, services: { directory: AgentDirectory; quick: QuickStore }, actions: () => Promise<QuickActions>) {
  const { directory, quick: store } = services;
  function DesignIcon({ theme, size }: PluginButtonIconProps) {
    return <Icon name="Palette" color={markColor(theme.colors.surface0, GREEN[0], GREEN[1])} size={size} />;
  }
  const activeToasts = new Set<(message: string) => void>();
  let stopNotice: (() => void) | null = null;
  function PromptIcon({ theme, size }: PluginButtonIconProps) {
    useI18n();
    const toast = useToast();
    const showRef = useRef(toast.show);
    showRef.current = toast.show;
    useEffect(() => {
      const forward = (message: string) => showRef.current(message, { variant: "success" });
      activeToasts.add(forward);
      if (!stopNotice) {
        stopNotice = onComposerNotice(client.paseo, message => {
          const latest = [...activeToasts].at(-1);
          latest?.(message);
        });
      }
      return () => {
        activeToasts.delete(forward);
        if (activeToasts.size === 0 && stopNotice) {
          stopNotice();
          stopNotice = null;
        }
      };
    }, []);
    return <Icon name="Terminal" color={markColor(theme.colors.surface0, VIOLET[0], VIOLET[1])} size={size} />;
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
    icons: { send: mark("Zap", VIOLET), ask: mark("Zap", AMBER), fill: mark("Braces", VIOLET) },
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
  // One header palette per Space: the latest design is one tap away, even before the note is linked. It is a
  // Space-level shortcut (opened by workspaceId), never bound to whichever agent happened to register last.
  const headers = new Map<string, { registration: PluginButtonRegistration }>();
  const ensureHeader = (workspaceId: string) => {
    if (headers.has(workspaceId)) return;
    const registration = client.addHeaderButton({ id: "note-latest-design", workspaceId,
      button: { title: t("boot.latestDesignTitle"), icon: DesignIcon, behavior: { kind: "action", onPress: () => openLatestDesignDialog(workspaceId) } } });
    headers.set(workspaceId, { registration });
  };
  const pruneHeaders = () => {
    for (const [workspaceId, entry] of [...headers]) {
      if (![...places.values()].some(workspace => workspace === workspaceId)) { entry.registration.remove(); headers.delete(workspaceId); }
    }
  };
  let stopped = false, capabilities: "none" | "loading" | "loaded" = "none";
  const probeKey = client as unknown as object;
  let cachedProbe = promptProbes.get(probeKey);
  if (!cachedProbe) { cachedProbe = { count: 0, state: "idle", listeners: new Set() }; promptProbes.set(probeKey, cachedProbe); }
  const probe = cachedProbe;
  let probeSequence = 0;
  // Probe the library once (shared across agents); a reconnect or settings change re-reads it.
  const probePrompts = (force = false) => {
    if (stopped || probe.state === "loading" || (probe.state === "ready" && !force)) return;
    probe.state = "loading";
    const sequence = ++probeSequence;
    const language = currentLanguage();
    client.rpc(composerSearchRpc, { query: "", promptsOnly: true }).then(result => {
      if (sequence !== probeSequence) return;
      const items = typeof result === "object" && result !== null && "items" in result && Array.isArray(result.items) ? result.items : [];
      writePromptCache(language, result);
      probe.count = items.length;
      probe.state = "ready";
      for (const listener of [...probe.listeners]) listener();
    }, () => {
      if (sequence !== probeSequence) return;
      probe.count = 0;
      probe.state = "idle";
      for (const listener of [...probe.listeners]) listener();
    });
  };
  /** The board's live prompt count: 0 → 1 registers the pill on every active agent at once, 1 → 0 removes it. */
  function setPromptCount(count: number) {
    if (stopped) return;
    const next = Math.max(0, Math.floor(count));
    if (next === 0) writePromptCache(currentLanguage(), { items: [], truncated: false, unavailable: 0 });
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
  function remove(id: string) { dropPills(id); places.delete(id); pruneHeaders(); }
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
    ensureHeader(agent.workspaceId);
    // After the library pill: registration order is display order. Task and design live in the chat footer only.
    quick.setAgent(agent);
  }
  const stopDirectory = directory.subscribe(changed => {
    if (changed === null) {
      probePrompts(true);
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
  const stopStore = store.subscribe(() => { showEntries(); probePrompts(true); });
  showEntries();
  probePrompts();
  const stopText = onTextChange(() => {
    // Presentation only (no behavior): an open library popover stays open.
    for (const pill of library.values()) pill.registration.update({ title: t("boot.pillTitle"), label: t("boot.pillLabel") });
    for (const header of headers.values()) header.registration.update({ title: t("boot.latestDesignTitle") });
    quick.refreshText();
  });
  return {
    setPromptCount,
    stop: () => {
      stopped = true;
      activeToasts.clear();
      stopNotice?.();
      stopNotice = null;
      probe.listeners.delete(reconcileLibrary);
      stopText(); stopStore(); stopDirectory(); resized?.remove();
      quick.removeAll();
      for (const id of [...library.keys()]) remove(id);
      for (const entry of headers.values()) entry.registration.remove();
      headers.clear();
    },
  };
}
