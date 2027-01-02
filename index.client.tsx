import { createClientI18n, useI18n } from "./client/i18n-client";
import { t } from "./shared/text";
import type { PluginClientContext, PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { SidebarRow } from "@getpaseo/plugin/client/ui";
import { LazyDialogLoadingFallback, createChunkLoader, lazySurfaces } from "./client/lazy-chunk";
import { clearCachedChunkTexts } from "./client/chunk-runtime";
import { resetPromptCache } from "./client/composer-cache";
import { getClientChunk } from "./shared/ui-chunk";
import { BOARD_TOOLS_CHUNK } from "./shared/generated/board-tools-chunk-manifest";
import { COCKPIT_CHUNK } from "./shared/generated/cockpit-chunk-manifest";
import { DIALOGS_CHUNK } from "./shared/generated/dialogs-chunk-manifest";
import { ENTITY_GRAPH_CHUNK } from "./shared/generated/entity-graph-chunk-manifest";
import { GALLERY_CHUNK } from "./shared/generated/gallery-chunk-manifest";
import { PROMPT_CHUNK } from "./shared/generated/prompt-chunk-manifest";
import { QUICK_CHUNK } from "./shared/generated/quick-chunk-manifest";
import { SPACES_CHUNK } from "./shared/generated/spaces-chunk-manifest";
import { UI_CHUNK } from "./shared/generated/ui-chunk-manifest";
import { registerPnCoreModules } from "./client/pn-core";
import type { BoardLazyChunks } from "./client/board-chunks";
import { contributePromptPills } from "./client/composer-pills";
import { contributeNativeHooks } from "./client/paseo-native-hooks";
import { notesAttachmentSource } from "./shared/composer-boot";
import { INBOX_PROJECT_ID, readTaskContextRpc, writeBoardRpc } from "./shared/board";
import { bindWorkspaceRpc, workspaceNoteRpc } from "./shared/launch";
import { showComposerNotice } from "./client/composer-notice";
import { createAgentDirectory } from "./client/agent-directory";
import { ChatNoteFooterBase, disposeDialogQueryClient, type ChatFooterDialogs } from "./client/chat-footer-base";
import {
  closeDesignDialog,
  hasSpaceDialogHost,
  openDesignDialog as openBootDesignDialog,
  openLatestDesignDialog as openBootLatestDesignDialog,
  openTaskDialog as openBootTaskDialog,
  registerEntityGraphFallbackOpener,
} from "./client/design-popover-bus";
import { disposeRuntimeSlots } from "./client/runtime-slots";
import { createQuickStore } from "./client/quick-store";
import type { QuickActions } from "./client/quick-send";
import type { SpaceCockpitDialogs } from "./client/space-cockpit-base";
import { createElement, useCallback, useEffect, useRef, useSyncExternalStore, type ComponentType } from "react";
import { toneColor } from "./client/tone";
import { fontSize } from "./client/tokens";
import { Animated, Easing, Platform, Text, View } from "react-native";
import type { AgentDirectory } from "./client/agent-directory";
import type { NotesServices } from "./client/board-controller";

type ResidentServices = Omit<NotesServices, "openLatestDesignDialog"> & {
  openTaskDialog?: (itemId: string, agentId?: string, workspaceId?: string) => boolean;
  openCockpit?: (workspaceId: string, tab?: "space" | "global") => void;
  openLatestDesignDialog?: (
    workspaceId: string,
    agentId?: string,
    itemId?: string,
    designKey?: string,
    slug?: string,
  ) => boolean;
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
  const subscribeDirectory = useCallback((listener: () => void) => directory.subscribe(listener), [directory]);
  const getDirectoryVersion = useCallback(() => directory.version(), [directory]);
  useSyncExternalStore(subscribeDirectory, getDirectoryVersion, getDirectoryVersion);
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
  registerPnCoreModules();
  const i18n = createClientI18n(client);
  const lazy = lazySurfaces(client, { rpc: getClientChunk, manifest: UI_CHUNK, label: () => t("boot.name"), text: i18n });
  const lazyGallery = lazySurfaces(client, {
    rpc: getClientChunk,
    manifest: GALLERY_CHUNK,
    label: () => t("boot.name"),
    text: i18n,
    portalError: id => id !== "DesignGallery",
    fallback: (id, props) => {
      if (id === "DesignGallery") return undefined;
      return (
        <LazyDialogLoadingFallback
          portal
          theme={props?.theme}
          label={t("boot.name")}
          open={props?.open}
          onClose={props?.onClose}
          onOpenChange={props?.onOpenChange}
        />
      );
    },
  });
  const lazySpaces = lazySurfaces(client, { rpc: getClientChunk, manifest: SPACES_CHUNK, label: () => t("boot.name"), text: i18n });
  const lazyBoardTools = lazySurfaces(client, {
    rpc: getClientChunk,
    manifest: BOARD_TOOLS_CHUNK,
    label: () => t("boot.name"),
    text: i18n,
    portalError: true,
    fallback: (id, props) => {
      if (id === "OnboardingGuide" && !props?.manualOpen) return null;
      return (
        <LazyDialogLoadingFallback
          portal
          theme={props?.theme}
          label={t("boot.name")}
          open={id === "OnboardingGuide" ? props?.manualOpen : props?.open}
          onClose={id === "OnboardingGuide" ? props?.onManualClose : props?.onClose}
          onOpenChange={props?.onOpenChange}
        />
      );
    },
  });
  const lazyEntityGraph = lazySurfaces(client, {
    rpc: getClientChunk,
    manifest: ENTITY_GRAPH_CHUNK,
    label: () => t("boot.name"),
    text: i18n,
    portalError: id => id !== "EntityBacklinksPanel",
    fallback: (id, props) => {
      if (id === "EntityBacklinksPanel") return null;
      return (
        <LazyDialogLoadingFallback
          portal
          theme={props?.theme}
          label={t("boot.name")}
          open={props?.open}
          onClose={props?.onClose}
          onOpenChange={props?.onOpenChange}
        />
      );
    },
  });
  const lazyCockpit = lazySurfaces(client, { rpc: getClientChunk, manifest: COCKPIT_CHUNK, label: () => t("boot.name"), text: i18n });
  const lazyDialogs = lazySurfaces(client, {
    rpc: getClientChunk,
    manifest: DIALOGS_CHUNK,
    label: () => t("boot.name"),
    text: i18n,
    portalError: id => id !== "NoteDetail" && id !== "EditorForm" && id !== "DetailMarkButtons",
    fallback: (id, props) => {
      if (id === "DetailMarkButtons") return null;
      if (id === "NoteDetail" || id === "EditorForm") return undefined;
      return (
        <LazyDialogLoadingFallback
          portal
          theme={props?.theme}
          label={t("boot.name")}
          open={props?.open}
          onClose={props?.onClose}
          onOpenChange={props?.onOpenChange}
        />
      );
    },
  });
  const lazyPrompt = lazySurfaces(client, { rpc: getClientChunk, manifest: PROMPT_CHUNK, label: () => t("boot.promptsTitle"), text: i18n });
  const quickChunk = createChunkLoader(client, { rpc: getClientChunk, manifest: QUICK_CHUNK, label: () => t("boot.name"), text: i18n });
  const actions = () => quickChunk.load() as unknown as Promise<QuickActions>;

  const openCockpit = (workspaceId: string, tab?: "space" | "global"): void => {
    if (tab === "global") {
      client.openScreen({ screenId: "notes", params: { view: "spaces" } });
      return;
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
      if (!hasSpaceDialogHost({ kind: "design", agentId })) return false;
      openBootDesignDialog(itemId, agentId);
      return true;
    },
    openLatestDesignDialog: (
      workspaceId: string,
      agentId?: string,
      itemId?: string,
      designKey?: string,
      slug?: string,
    ) => {
      if (!hasSpaceDialogHost({ kind: "latest-design", workspaceId, agentId })) return false;
      if (designKey !== undefined || slug !== undefined) {
        const openLatest: (
          workspaceId: string,
          agentId?: string,
          itemId?: string,
          designKey?: string,
          slug?: string,
        ) => void = openBootLatestDesignDialog;
        openLatest(workspaceId, agentId, itemId, designKey, slug);
      } else {
        openBootLatestDesignDialog(workspaceId, agentId, itemId);
      }
      return true;
    },
    openTaskDialog: (itemId: string, agentId?: string, workspaceId?: string) => {
      if (!hasSpaceDialogHost({ kind: "task", agentId, ...(workspaceId ? { workspaceId } : {}) })) return false;
      openBootTaskDialog(itemId, agentId, workspaceId);
      return true;
    },
    openCockpit,
  };

  const withServices = (Lazy: ComponentType<any>) => function NotesView(props: object) {
    return createElement(Lazy, { ...props, services });
  };

  const boardChunks: BoardLazyChunks = {
    DesignGallery: lazyGallery("DesignGallery"),
    DesignCanvasOverlayHost: lazyGallery("DesignCanvasOverlayHost"),
    DesignCardMenu: lazyGallery("DesignCardMenu"),
    NewDesignDialog: lazyGallery("NewDesignDialog"),
    SpacesGlobalView: lazySpaces("SpacesGlobalView"),
    ArchivePanel: lazyBoardTools("ArchivePanel"),
    TaxonomyManager: lazyBoardTools("TaxonomyManager"),
    LaunchDialog: lazyBoardTools("LaunchDialog"),
    ExportPanel: lazyBoardTools("ExportPanel"),
    OnboardingGuide: lazyBoardTools("OnboardingGuide"),
    NoteDetail: lazyDialogs("NoteDetail"),
    DetailMarkButtons: lazyDialogs("DetailMarkButtons"),
    EditorForm: lazyDialogs("EditorForm"),
    WorkspaceBinder: lazyDialogs("WorkspaceBinder"),
    ReparentPicker: lazyDialogs("ReparentPicker"),
    QuickManager: lazyDialogs("QuickManager"),
    GlobalEntitySearchModal: lazyEntityGraph("GlobalEntitySearchModal"),
    CrossTreeGraphModal: lazyEntityGraph("CrossTreeGraphModal"),
    EntityBacklinksPanel: lazyEntityGraph("EntityBacklinksPanel"),
    PortfolioViewsModal: lazyEntityGraph("PortfolioViewsModal"),
  };
  const LazyNotesSurface = lazy("notes");
  const NotesSurface = function NotesView(props: object) {
    return createElement(LazyNotesSurface, { ...props, services, chunks: boardChunks });
  };
  const LazyPromptScreen = lazyPrompt("prompts");
  const PromptScreen = withServices(function ConnectedPromptScreen(props: Record<string, unknown> & { services?: ResidentServices; host?: { id?: string } }) {
    const svc = props.services ?? services;
    const hostId = props.host?.id;
    const onPromptCountChange = useCallback((count: number) => {
      svc.setPromptCount?.(count, hostId);
    }, [svc, hostId]);
    return createElement(LazyPromptScreen, {
      ...props,
      quickStore: svc.quick,
      onPromptCountChange,
    });
  });
  const footerDialogs: ChatFooterDialogs = {
    DesignDialog: lazyDialogs("DesignDialog"),
    TaskDialog: lazyDialogs("TaskDialog"),
    BindPicker: lazyDialogs("BindPicker"),
  };
  const cockpitDialogs: SpaceCockpitDialogs = {
    DesignDialog: footerDialogs.DesignDialog,
    TaskDialog: footerDialogs.TaskDialog,
    TaskCreateSheet: lazyDialogs("TaskCreateSheet"),
    DesignLinkPickerModal: lazyDialogs("DesignLinkPickerModal"),
    TaskNewDesignModal: lazyDialogs("TaskNewDesignModal"),
  };
  const LazyCockpitPanel = lazyCockpit("project-notes");
  const NotesWorkspacePanel = function NotesWorkspacePanelView(props: object) {
    return createElement(LazyCockpitPanel, { ...props, services, dialogs: cockpitDialogs });
  };
  const ProjectTreeSidebar = lazyCockpit("project-tree");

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
      Component: props => <ProjectTreeSidebar {...props} client={client} directory={services.directory} services={services} />,
    })));
  }

  own(client.addChatFooterItem({
    id: "note",
    Component: props => <ChatNoteFooterBase {...props} client={client} directory={services.directory} services={services} dialogs={footerDialogs} />,
  }));

  // Right-split Current Space panel.
  own(client.addWorkspacePanel({
    id: "project-notes",
    title: t("boot.name"),
    icon: "ListChecks",
    minWidth: 360,
    locations: Platform.OS === "web" ? ["workspace", "explorer"] : ["workspace"],
    Component: NotesWorkspacePanel,
  }));

  // Paseo 0.22 native actions: exposed in Settings → Shortcuts and bound directly to Command Center items.
  own(registerEntityGraphFallbackOpener(focusUid => {
    client.openScreen({
      screenId: "notes",
      params: { overlay: "graph", ...(focusUid ? { focusUid } : {}) },
    });
  }));
  own(i18n.localized(() => [
    client.addAction({ id: "open-notes", title: t("boot.openNotes"), icon: "NotebookPen", context: "global", run({ openScreen }) { openScreen({ screenId: "notes" }); } }),
    client.addCommandCenterItem({ id: "open-notes", action: "open-notes", keywords: ["notes", "tasks", "prompts", "ideas", t("boot.keywordBrand"), t("boot.keywordNotes")] }),
    client.addAction({ id: "open-project-notes", title: t("boot.openProjects"), icon: "ListChecks", context: "workspace", run({ workspaceLayout }) { workspaceLayout.open({ panelId: "project-notes" }, { placement: { type: "beside" } }); } }),
    client.addCommandCenterItem({ id: "open-project-notes", action: "open-project-notes", keywords: ["notes", t("boot.keywordProjects"), t("boot.keywordTasks")] }),
    client.addAction({ id: "open-prompts", title: t("boot.promptsTitle"), icon: "Terminal", context: "agent", run({ agent, openScreen }) { openScreen({ screenId: "prompts", params: { agentId: agent.id } }); } }),
    client.addCommandCenterItem({ id: "open-prompts", action: "open-prompts", keywords: ["prompt", "prompts", t("boot.promptsTitle")] }),
    client.addAction({ id: "open-entity-search", title: t("boot.openEntitySearch"), icon: "Search", context: "global", run({ openScreen }) { openScreen({ screenId: "notes", params: { overlay: "search" } }); } }),
    client.addCommandCenterItem({ id: "open-entity-search", action: "open-entity-search", keywords: ["search", "find", "cmd+k", "entity", t("boot.openEntitySearch")] }),
    client.addAction({ id: "open-entity-graph", title: t("boot.openEntityGraph"), icon: "Network", context: "global", run({ openScreen }) { openScreen({ screenId: "notes", params: { overlay: "graph" } }); } }),
    client.addCommandCenterItem({ id: "open-entity-graph", action: "open-entity-graph", keywords: ["graph", "tree", "backlinks", t("boot.openEntityGraph")] }),
    client.addAction({ id: "open-portfolio-views", title: t("boot.openPortfolioViews"), icon: "LayoutDashboard", context: "global", run({ openScreen }) { openScreen({ screenId: "notes", params: { overlay: "portfolio" } }); } }),
    client.addCommandCenterItem({ id: "open-portfolio-views", action: "open-portfolio-views", keywords: ["portfolio", "rollup", "views", "dashboard", t("boot.openPortfolioViews")] }),
  ]));
  own(i18n.localized(() => client.addSlashCommand({ name: "notes", description: t("boot.notesDescription"), argumentHint: t("boot.notesArgument"), context: "workspace", async onSubmit(context) {
    if (!context.args.trim()) { context.workspaceLayout.open({ panelId: "project-notes" }); return; }
    await (await actions()).captureNote(context.args);
    showComposerNotice(context.paseo, t("boot.noteSaved"));
  } })));
  own(i18n.localized(() => client.addSlashCommand({ name: "subtask", description: t("boot.subtaskCommandDescription"), argumentHint: t("boot.subtaskCommandArgument"), context: "workspace", async onSubmit(context) {
    const title = context.args.trim().slice(0, 160);
    if (!title) { context.workspaceLayout.open({ panelId: "project-notes" }); return; }
    try {
      const workspaceId = context.workspace.id;
      const current = await context.rpc(workspaceNoteRpc, { workspaceId }).catch(() => null);
      const primary = current?.note ?? current?.notes?.[0] ?? null;
      const projectId = primary?.projectId || INBOX_PROJECT_ID;
      const parentId = primary?.itemId ?? null;
      let poolId: string | null = projectId !== INBOX_PROJECT_ID ? projectId : null;
      let repoId: string | null | undefined;
      if (primary) {
        const taskCtx = await context.rpc(readTaskContextRpc, { itemId: primary.itemId }).catch(() => null);
        if (taskCtx?.task) {
          poolId = taskCtx.task.poolId ?? (taskCtx.task.projectId !== INBOX_PROJECT_ID ? taskCtx.task.projectId : null);
          repoId = taskCtx.task.repoId ?? null;
        }
      }
      const created = await context.rpc(writeBoardRpc, {
        projectId,
        requestId: `slash-subtask-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`,
        compactResponse: true,
        operation: {
          type: "create",
          fields: {
            kind: "task",
            title,
            body: "",
            status: "doing",
            workType: "requirement",
            priority: "normal",
            pinned: false,
            ...(parentId ? { parentId } : {}),
            poolId,
            ...(repoId !== undefined ? { repoId } : {}),
          },
        },
      });
      const targetProjectId = created.item?.projectId ?? projectId;
      await context.rpc(bindWorkspaceRpc, {
        itemId: created.itemId,
        sourceProjectId: targetProjectId,
        workspaceId,
      });
      showComposerNotice(
        context.paseo,
        parentId
          ? t("boot.subtaskCreatedNotice", { title })
          : t("boot.subtaskCreatedRoot", { title }),
      );
    } catch (error) {
      const message = error instanceof Error && error.message.trim()
        ? error.message.trim()
        : t("board.operationFailed");
      showComposerNotice(context.paseo, t("boot.subtaskCreateFailed", { error: message }));
    }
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
    const failures: unknown[] = [];
    for (const remove of [
      pills.stop,
      stopNativeHooks,
      ...removers.reverse(),
      () => (lazy as { dispose?: () => void }).dispose?.(),
      () => (lazyGallery as { dispose?: () => void }).dispose?.(),
      () => (lazySpaces as { dispose?: () => void }).dispose?.(),
      () => (lazyBoardTools as { dispose?: () => void }).dispose?.(),
      () => (lazyEntityGraph as { dispose?: () => void }).dispose?.(),
      () => (lazyCockpit as { dispose?: () => void }).dispose?.(),
      () => (lazyDialogs as { dispose?: () => void }).dispose?.(),
      () => (lazyPrompt as { dispose?: () => void }).dispose?.(),
      () => quickChunk.dispose?.(),
      () => closeDesignDialog?.(),
      () => clearCachedChunkTexts(),
      () => resetPromptCache(),
      () => disposeDialogQueryClient(),
      () => disposeRuntimeSlots(),
      () => services.directory.dispose(),
      () => services.quick.dispose(),
      () => i18n.dispose(),
    ]) {
      try { remove(); } catch (error) { failures.push(error); }
    }
    if (failures.length) throw new AggregateError(failures, t("boot.unloadFailed"));
  };
}
