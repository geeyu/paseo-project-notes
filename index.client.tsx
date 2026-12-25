import { createClientI18n, useI18n } from "./client/i18n-client";
import { t } from "./shared/text";
import type { PluginClientContext, PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { SidebarRow } from "@getpaseo/plugin/client/ui";
import { createChunkLoader, lazySurfaces } from "./client/lazy-chunk";
import { clearCachedChunkTexts } from "./client/chunk-runtime";
import { resetPromptCache } from "./client/composer-cache";
import { getClientChunk } from "./shared/ui-chunk";
import { PROMPT_CHUNK } from "./shared/generated/prompt-chunk-manifest";
import { QUICK_CHUNK } from "./shared/generated/quick-chunk-manifest";
import { UI_CHUNK } from "./shared/generated/ui-chunk-manifest";
import { pagePeekParamsSchema, type PagePeekParams } from "./shared/space-checklist";
import { contributePromptPills } from "./client/composer-pills";
import { contributeNativeHooks } from "./client/paseo-native-hooks";
import { notesAttachmentSource } from "./shared/composer-boot";
import { showComposerNotice } from "./client/composer-notice";
import { createAgentDirectory } from "./client/agent-directory";
import { ChatNoteFooter, disposeDialogQueryClient } from "./client/chat-footer";
import { ProjectTreeSidebarView } from "./client/sidebar-view";
import { hasSpaceDialogHost, openDesignDialog as openBootDesignDialog, openLatestDesignDialog as openBootLatestDesignDialog } from "./client/design-popover";
import { createQuickStore } from "./client/quick-store";
import type { QuickActions } from "./client/quick-send";
import { createElement, useEffect, useRef, useSyncExternalStore, type ComponentType } from "react";
import { fontSize, toneColor } from "./client/kit";
import { Animated, Easing, Platform, Text, View } from "react-native";
import type { AgentDirectory } from "./client/agent-directory";
import type { NotesServices } from "./client/board-controller";

type ResidentServices = NotesServices & {
  openPagePeek?: (workspaceId: string, params: PagePeekParams) => boolean;
  openCockpit?: (workspaceId: string, tab?: "space" | "global") => void;
  getCockpitTabHint?: (workspaceId: string) => { tab: "space" | "global"; seq: number; at?: number } | null;
  consumeCockpitTabHint?: (workspaceId: string) => { tab: "space" | "global"; seq: number; at?: number } | null;
  subscribeCockpitTab?: (listener: () => void) => () => void;
};

/** A spinner for work that is moving: an arc turning around the state's dot. */
function SpinningDot({ color }: { color: string }) {
  const turn = useRef(new Animated.Value(0)).current;
  useEffect(() => {
    const loop = Animated.loop(Animated.timing(turn, { toValue: 1, duration: 1100, easing: Easing.linear, useNativeDriver: Platform.OS !== "web" }));
    loop.start();
    return () => loop.stop();
  }, [turn]);
  const rotate = turn.interpolate({ inputRange: [0, 1], outputRange: ["0deg", "360deg"] });
  return <View style={{ width: 12, height: 12, alignItems: "center", justifyContent: "center" }}>
    <Animated.View style={{ position: "absolute", width: 12, height: 12, borderRadius: 6, borderWidth: 2, borderColor: "transparent", borderTopColor: color, borderRightColor: color, transform: [{ rotate }] }} />
    <View style={{ width: 4, height: 4, borderRadius: 2, backgroundColor: color }} />
  </View>;
}

/** A count with its state dot; the ring reads as "in progress", a filled dot as a settled state. */
function Dot({ color, ring, spin, count, label }: { color: string; ring?: boolean; spin?: boolean; count: number; label: string }) {
  return <View accessibilityLabel={label} style={{ flexDirection: "row", alignItems: "center", gap: 3 }}>
    {spin ? <SpinningDot color={color} /> : <View style={{ width: 8, height: 8, borderRadius: 4, borderWidth: ring ? 2 : 0, borderColor: color, backgroundColor: ring ? "transparent" : color }} />}
    <Text style={{ fontSize: fontSize.meta, color: color, fontVariant: ["tabular-nums"] }}>{count}</Text>
  </View>;
}

/** Sidebar row with the work that is moving and the work that is done, so the tab reports without opening it. */
function NotesSidebar({ currentScreen, openScreen, directory, theme }: PluginSidebarItemProps & { directory: AgentDirectory }) {
  useI18n();
  useSyncExternalStore(listener => directory.subscribe(listener), () => directory.version(), () => directory.version());
  const agents = directory.ready() ? directory.list() : [];
  const count = (match: (agent: (typeof agents)[number]) => boolean) => new Set(agents.filter(agent => agent.itemId && match(agent)).map(agent => agent.itemId)).size;
  const running = count(agent => agent.status === "running" || agent.status === "initializing" || agent.status === "waiting");
  const needs = count(agent => agent.pending.length > 0 || agent.attention === "permission");
  const review = count(agent => agent.attention !== null && agent.attention !== "permission");
  const trailing = running || needs || review ? <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
    {needs ? <Dot color={toneColor(theme, "warning", "mark")} count={needs} label={t("boot.dotNeeds", { count: needs })} /> : null}
    {running ? <Dot color={toneColor(theme, "info", "mark")} ring spin count={running} label={t("boot.dotRunning", { count: running })} /> : null}
    {review ? <Dot color={toneColor(theme, "success", "mark")} count={review} label={t("boot.dotReview", { count: review })} /> : null}
  </View> : undefined;
  return <SidebarRow label={t("boot.screenTitle")} icon="NotebookPen" active={currentScreen?.screenId === "notes"} trailing={trailing} onPress={() => openScreen({ screenId: "notes" })} />;
}

export default function contribute(client: PluginClientContext) {
  const i18n = createClientI18n(client);
  const lazy = lazySurfaces(client, { rpc: getClientChunk, manifest: UI_CHUNK, label: () => t("boot.name"), text: i18n });
  const lazyPrompt = lazySurfaces(client, { rpc: getClientChunk, manifest: PROMPT_CHUNK, label: () => t("boot.promptsTitle"), text: i18n });
  const quickChunk = createChunkLoader(client, { rpc: getClientChunk, manifest: QUICK_CHUNK, label: () => t("boot.name"),
    text: { ready: () => Promise.resolve(), translator: () => i18n.translator(), subscribe: listener => i18n.subscribe(listener) } });
  const actions = () => quickChunk.load() as unknown as Promise<QuickActions>;

  // Lightweight cross-chunk tab routing bridge for `services.openCockpit(workspaceId, tab)`.
  const COCKPIT_HINT_TTL_MS = 15_000;
  let cockpitHintSeq = 0;
  const cockpitHints = new Map<string, { tab: "space" | "global"; seq: number; at: number }>();
  const cockpitListeners = new Set<() => void>();

  const readFreshCockpitHint = (workspaceId: string, consume: boolean): { tab: "space" | "global"; seq: number; at: number } | null => {
    const entry = cockpitHints.get(workspaceId);
    if (!entry) return null;
    if (Date.now() - entry.at > COCKPIT_HINT_TTL_MS) {
      cockpitHints.delete(workspaceId);
      return null;
    }
    if (consume) cockpitHints.delete(workspaceId);
    return entry;
  };

  const openPagePeek = (workspaceId: string, params: PagePeekParams): boolean => {
    if (!workspaceId || typeof client.workspaceLayout !== "function") return false;
    try {
      const layout = client.workspaceLayout(workspaceId);
      const state = typeof layout.get === "function" ? layout.get() : null;
      const hasSidePane = (state?.panes?.length ?? 0) >= 2 || Boolean(
        state?.tabs?.some(
          tab =>
            tab.panelId === "page-peek"
            || tab.panelId.endsWith("/page-peek")
            || tab.panelId === "project-notes"
            || tab.panelId.endsWith("/project-notes"),
        ),
      );
      layout.open(
        { panelId: "page-peek", params },
        { placement: { type: hasSidePane ? "focused" : "beside" }, intent: "reveal" },
      );
      return true;
    } catch {
      return false;
    }
  };

  const openCockpit = (workspaceId: string, tab?: "space" | "global"): void => {
    if (workspaceId && tab) {
      cockpitHints.set(workspaceId, { tab, seq: ++cockpitHintSeq, at: Date.now() });
      for (const listener of [...cockpitListeners]) listener();
    }
    try {
      if (workspaceId && typeof client.workspaceLayout === "function") {
        client.workspaceLayout(workspaceId).open({ panelId: "project-notes" }, { placement: { type: "beside" } });
        return;
      }
    } catch {
      // Fallback to full screen when workspace layout is unavailable.
    }
    client.openScreen({ screenId: "notes" });
  };

  const services: ResidentServices = {
    directory: createAgentDirectory(client.paseo),
    quick: createQuickStore(client),
    openDesignDialog: (itemId: string, agentId?: string) => {
      if (!hasSpaceDialogHost()) return false;
      openBootDesignDialog(itemId, agentId);
      return true;
    },
    openLatestDesignDialog: (workspaceId: string, agentId?: string, itemId?: string) => {
      if (!hasSpaceDialogHost()) return false;
      openBootLatestDesignDialog(workspaceId, agentId, itemId);
      return true;
    },
    openPagePeek,
    openCockpit,
    getCockpitTabHint: (workspaceId: string) => readFreshCockpitHint(workspaceId, false),
    consumeCockpitTabHint: (workspaceId: string) => readFreshCockpitHint(workspaceId, true),
    subscribeCockpitTab: (listener: () => void) => {
      cockpitListeners.add(listener);
      return () => { cockpitListeners.delete(listener); };
    },
  };

  const withServices = (Lazy: ComponentType<any>) => function NotesView(props: object) {
    return createElement(Lazy, { ...props, services });
  };

  const NotesSurface = withServices(lazy("notes"));
  const PromptScreen = lazyPrompt("prompts");
  const NotesWorkspacePanel = withServices(lazy("project-notes"));
  const PagePeekWorkspacePanel = withServices(lazy("page-peek"));

  const removers: (() => void)[] = [];
  const own = (remove: () => void) => { removers.push(remove); };
  const safeOwn = (label: string, register: () => () => void) => {
    try {
      own(register());
    } catch (error) {
      console.error(`[paseo-project-notes] ${label} registration skipped:`, error);
    }
  };

  own(client.addScreen({ id: "notes", title: () => t("boot.screenTitle"), Component: NotesSurface }));
  own(client.addScreen({ id: "prompts", title: () => t("boot.promptsTitle"), Component: PromptScreen }));

  const Sidebar = (props: PluginSidebarItemProps) => <NotesSidebar {...props} directory={services.directory} />;
  own(client.addSidebarHeaderItem({ id: "notes", title: t("boot.screenTitle"), Component: Sidebar }));

  if (typeof client.addSidebarView === "function") {
    safeOwn("sidebar-view", () => i18n.localized(() => client.addSidebarView({
      id: "project-tree",
      title: t("boot.sidebarTreeTitle"),
      description: t("boot.sidebarTreeDescription"),
      Component: props => <ProjectTreeSidebarView {...props} client={client} directory={services.directory} />,
    })));
  }

  own(client.addChatFooterItem({
    id: "note",
    Component: props => <ChatNoteFooter {...props} client={client} directory={services.directory} services={services} />,
  }));

  // Right-split Space Cockpit workspace panel.
  own(client.addWorkspacePanel({
    id: "project-notes",
    title: t("boot.name"),
    icon: "NotebookPen",
    minWidth: 360,
    locations: Platform.OS === "web" ? ["workspace", "explorer"] : ["workspace"],
    Component: NotesWorkspacePanel,
  }));

  // Paseo 0.22 native single-slot Side Peek workspace panel (omits `identity` for in-place tab reuse).
  safeOwn("page-peek-panel", () => client.addWorkspacePanel({
    id: "page-peek",
    title: t("boot.pagePeekTitle"),
    icon: "FileText",
    minWidth: 360,
    locations: Platform.OS === "web" ? ["workspace", "explorer"] : ["workspace"],
    params: pagePeekParamsSchema,
    Component: PagePeekWorkspacePanel,
  }));

  // Paseo 0.22 native actions: exposed in Settings → Shortcuts and bound directly to Command Center items.
  own(i18n.localized(() => [
    client.addAction({ id: "open-notes", title: t("boot.openNotes"), icon: "NotebookPen", context: "global", run({ openScreen }) { openScreen({ screenId: "notes" }); } }),
    client.addCommandCenterItem({ id: "open-notes", action: "open-notes", keywords: ["notes", "tasks", "prompts", "ideas", t("boot.keywordBrand"), t("boot.keywordNotes")] }),
    client.addAction({ id: "open-project-notes", title: t("boot.openProjects"), icon: "NotebookPen", context: "workspace", run({ workspaceLayout }) { workspaceLayout.open({ panelId: "project-notes" }, { placement: { type: "beside" } }); } }),
    client.addCommandCenterItem({ id: "open-project-notes", action: "open-project-notes", keywords: ["notes", t("boot.keywordProjects"), t("boot.keywordTasks")] }),
    client.addAction({ id: "open-prompts", title: t("boot.promptsTitle"), icon: "Terminal", context: "agent", run({ agent, openScreen }) { openScreen({ screenId: "prompts", params: { agentId: agent.id } }); } }),
    client.addCommandCenterItem({ id: "open-prompts", action: "open-prompts", keywords: ["prompt", "prompts", t("boot.promptsTitle")] }),
  ]));
  own(i18n.localized(() => client.addSlashCommand({ name: "notes", description: t("boot.notesDescription"), argumentHint: t("boot.notesArgument"), context: "workspace", async onSubmit(context) {
    if (!context.args.trim()) { context.workspaceLayout.open({ panelId: "project-notes" }); return; }
    await (await actions()).captureNote(context.args);
    showComposerNotice(context.paseo, t("boot.noteSaved"));
  } })));
  own(i18n.localized(() => client.addSlashCommand({ name: "prompt", description: t("boot.promptDescription"), argumentHint: t("boot.promptArgument"), context: "agent", onSubmit(context) {
    context.openScreen({ screenId: "prompts", params: { agentId: context.agent.id, query: context.args.trim().slice(0, 300) } });
  } })));
  own(i18n.localized(() => client.addAttachmentSource(notesAttachmentSource())));
  const pills = contributePromptPills(client, lazyPrompt("prompt-popover"), services, actions);
  services.setPromptCount = pills.setPromptCount;
  const stopNativeHooks = contributeNativeHooks(client, { services, localized: i18n.localized });
  let stopped = false;
  return () => {
    if (stopped) return;
    stopped = true;
    cockpitHints.clear();
    cockpitListeners.clear();
    const failures: unknown[] = [];
    for (const remove of [
      pills.stop,
      stopNativeHooks,
      ...removers.reverse(),
      () => (lazy as { dispose?: () => void }).dispose?.(),
      () => (lazyPrompt as { dispose?: () => void }).dispose?.(),
      () => quickChunk.dispose?.(),
      () => clearCachedChunkTexts(),
      () => resetPromptCache(),
      () => disposeDialogQueryClient(),
      () => services.directory.dispose(),
      () => services.quick.dispose(),
      () => i18n.dispose(),
    ]) {
      try { remove(); } catch (error) { failures.push(error); }
    }
    if (failures.length) throw new AggregateError(failures, t("boot.unloadFailed"));
  };
}
