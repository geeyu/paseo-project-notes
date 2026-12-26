import type { PluginHostProps, PluginOpenScreenInput } from "@getpaseo/plugin/client";
import { useRpc } from "@getpaseo/plugin/client";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { ActivityIndicator, Animated, Modal as RNModal, PanResponder, Platform, Pressable, SafeAreaView, Text, View, useWindowDimensions } from "react-native";
import { Icon, ScrollView } from "@getpaseo/plugin/client/ui";
import { t } from "../shared/text";
import { isRawInternalId, sanitizeDesignLabel, sanitizeDisplayTitle } from "../shared/display-labels";
import { designLibraryListRpc } from "../shared/report-rpc";
import { readDashboardRpc, readTaskContextRpc, writeBoardRpc, type BoardItem } from "../shared/board";
import { fileReferences } from "../shared/files";
import { ancestorChain } from "../shared/tree";
import { NoteFiles } from "./files";
import { NoteBody } from "./media";
import { DesignCanvasView } from "./design-canvas-view";
import { DesktopDesignModalShell, portal, useEscape } from "./design-modal-shell";
import type { CallRpc } from "./canvas/types";
import { useI18n } from "./i18n-client";
import { Banner, Button, fontSize, hairline, radius, space, toneColor } from "./kit";
import { TaskBreadcrumbs } from "./primitives/task-breadcrumbs";
import { TaskSnapshotCard } from "./primitives/task-snapshot-card";
import { StatusSegmented, type Status } from "./primitives/task-status";
import { queryKeys } from "./queries/keys";
import { shouldConfirmMarkDone } from "./queries/use-task-mutations";
import { readableBody } from "./readable-body";

/** One big dialog for the current Space: composer pill and chat footer ask this dialog to open a design or a task. */
type DialogRequest =
  | { kind: "design" | "task"; itemId: string; agentId?: string; seq: number }
  | { kind: "latest-design"; workspaceId: string; itemId?: string; agentId?: string; seq: number };
let request: DialogRequest | null = null;
let seq = 0;
const listeners = new Set<() => void>();
const emit = () => { for (const listener of listeners) listener(); };
export function hasSpaceDialogHost(): boolean { return listeners.size > 0; }
export function openDesignDialog(itemId: string, agentId?: string) { request = { kind: "design", itemId, ...(agentId ? { agentId } : {}), seq: ++seq }; emit(); }
/** The header button's one-step path: opens the newest design belonging to this Space or its bound task (never another Space's). */
export function openLatestDesignDialog(workspaceId: string, agentId?: string, itemId?: string) {
  request = { kind: "latest-design", workspaceId, ...(itemId ? { itemId } : {}), ...(agentId ? { agentId } : {}), seq: ++seq };
  emit();
}
export function openTaskDialog(itemId: string, agentId?: string) { request = { kind: "task", itemId, ...(agentId ? { agentId } : {}), seq: ++seq }; emit(); }
export function closeDesignDialog() { request = null; emit(); }
export function closeOwnerDialog(agentId: string) { if (request?.agentId === agentId) closeDesignDialog(); }
function subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; }
export function useSpaceDialog(agentId: string, workspaceId?: string | null): DialogRequest | null {
  return useSyncExternalStore(subscribe, () => {
    if (!request) return null;
    if (request.kind === "latest-design") {
      if (request.agentId) return request.agentId === agentId ? request : null;
      return !request.workspaceId || !workspaceId || request.workspaceId === workspaceId ? request : null;
    }
    return !request.agentId || request.agentId === agentId ? request : null;
  }, () => null);
}

type DesignPopoverProps = PluginHostProps & {
  itemId?: string;
  /** `latest` picks the newest design owned by this Space or its bound task; `design` stays strictly task-anchored. Neither crosses Spaces. */
  mode?: "design" | "latest";
  workspaceId?: string;
  /** The conversation currently open in front of the design dialog; takes precedence over a stale library agentId. */
  currentAgentId?: string | null;
  close(): void;
  /** Close handler for the mobile viewer toolbar X when the dialog has no header of its own. */
  onClose?: () => void;
  openScreen?(input: PluginOpenScreenInput): void;
  openAgent?(agentId: string): void;
  fill?: boolean;
  fullscreen?: boolean;
  onToggleFullscreen?(): void;
  /** RPC caller supplied by surfaces outside a contributed plugin surface (e.g. the chat footer). */
  rpc?: CallRpc;
};

/** Shows this task's own design in place, large and without leaving the Space. */
export function DesignPopover(props: DesignPopoverProps) {
  if (props.rpc) return <DesignPopoverBody {...props} callRpc={props.rpc} />;
  return <DesignPopoverWithHostRpc {...props} />;
}

function DesignPopoverWithHostRpc(props: DesignPopoverProps) {
  const load = useRpc(designLibraryListRpc);
  const callRpc = useMemo<CallRpc>(() => ((contract, input) => {
    if (contract.name !== designLibraryListRpc.name) return Promise.reject(new Error(`Unsupported RPC: ${contract.name}`));
    return load(input as never) as Promise<never>;
  }) as CallRpc, [load]);
  return <DesignPopoverBody {...props} callRpc={callRpc} />;
}

function DesignPopoverBody({ theme, host, layout, itemId, mode = "design", workspaceId, currentAgentId, close, openScreen, openAgent, fill = false, fullscreen = false, onToggleFullscreen, onClose, callRpc, rpc }: DesignPopoverProps & { callRpc: CallRpc }) {
  useI18n({ full: true });
  const query = useQuery({
    queryKey: ["project-notes", "design-library", "list", host?.id ?? "", mode, mode === "latest" ? (workspaceId ?? "") : ""],
    queryFn: () => callRpc(designLibraryListRpc, mode === "latest" ? { filter: "designs", ...(workspaceId ? { workspaceId } : {}) } : {}),
    staleTime: 10_000,
    refetchOnWindowFocus: false,
    retry: false,
  });
  const [pickedSlug, setPickedSlug] = useState<string | null>(null);
  const [picking, setPicking] = useState(false);
  useEffect(() => {
    setPickedSlug(null);
    setPicking(false);
  }, [itemId, workspaceId]);
  const all = query.data?.designs ?? [];
  const workspaceDesignKey = query.data?.workspaceDesignKey ?? null;
  const designOnly = all.filter(design => design.kind !== "report" && design.key !== "reports")
    .sort((a, b) => (b.updatedAt ?? b.createdAt ?? "").localeCompare(a.updatedAt ?? a.createdAt ?? ""));
  const matchesTask = (design: (typeof designOnly)[number]) =>
    Boolean(itemId) && (design.noteId === itemId || Boolean(design.taskIds?.includes(itemId!)) || design.key === itemId || design.key === `note-${itemId}`);
  const matchesSpace = (design: (typeof designOnly)[number]) =>
    (Boolean(workspaceId) && (design.workspaceId === workspaceId || Boolean(design.workspaceIds?.includes(workspaceId!))))
    || (Boolean(workspaceDesignKey) && design.key === workspaceDesignKey);
  const linked = mode === "latest"
    ? designOnly.filter(design => matchesTask(design) || matchesSpace(design))
    : designOnly.filter(matchesTask);
  const matched = mode === "latest"
    ? designOnly.find(matchesTask) ?? designOnly.find(matchesSpace)
    : linked[0];
  const picked = pickedSlug ? linked.find(design => `${design.key}/${design.slug}` === pickedSlug) ?? null : null;
  const entry = picked ?? matched ?? null;
  const colors = theme.colors;
  const frame = fill ? { flex: 1, minHeight: 0 } : { height: Math.min(layout.compact ? 420 : 520, 560), flexShrink: 0 };
  const singleLayer = Platform.OS !== "web" || layout.compact === true;
  const closeDialog = onClose ?? close;
  const dismiss = singleLayer ? (
    <Pressable accessibilityRole="button" accessibilityLabel={t("designLibrary.close")} onPress={close} hitSlop={8} style={{ width: 44, height: 44, alignItems: "center", justifyContent: "center" }}>
      <Icon name="X" size={18} color={colors.foreground} />
    </Pressable>
  ) : null;
  const desktopHeader = singleLayer ? null : (
    <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "flex-end", gap: 4, minHeight: 44, paddingHorizontal: 12, borderBottomWidth: hairline, borderBottomColor: colors.border, backgroundColor: colors.surface0 }}>
      {onToggleFullscreen ? <Pressable accessibilityRole="button" accessibilityLabel={fullscreen ? t("spacePanelUi.exitFullscreen") : t("spacePanelUi.fullscreen")} onPress={onToggleFullscreen} hitSlop={8} style={{ width: 32, height: 32, alignItems: "center", justifyContent: "center", borderRadius: radius.md }}>
        <Icon name={fullscreen ? "Minimize2" : "Maximize2"} size={15} color={colors.foregroundMuted} />
      </Pressable> : null}
      <Pressable accessibilityRole="button" accessibilityLabel={t("spacePanelUi.close")} onPress={closeDialog} hitSlop={8} style={{ width: 32, height: 32, alignItems: "center", justifyContent: "center", borderRadius: radius.md }}>
        <Icon name="X" size={16} color={colors.foregroundMuted} />
      </Pressable>
    </View>
  );
  if (query.isPending) return <View style={[frame, { flex: 1 }]}>
    {desktopHeader}
    <View style={{ flex: 1, alignItems: "center", justifyContent: "center" }}><ActivityIndicator color={colors.foregroundMuted} /></View>
  </View>;
  if (query.isError) return <View style={[frame, { flex: 1 }]}>
    {desktopHeader}
    <View style={{ padding: space.md, gap: space.sm }}>
      {dismiss}
      <Banner theme={theme} tone="danger" message={t("designLibrary.loadFailed", { message: query.error instanceof Error ? query.error.message : String(query.error) })} />
    </View>
  </View>;
  if (!entry) return <View style={[frame, { flex: 1 }]}>
    {desktopHeader}
    <View style={{ padding: space.lg, gap: space.md, alignItems: "flex-start" }}>
      {dismiss ? <View style={{ alignSelf: "flex-end" }}>{dismiss}</View> : null}
      <Text style={{ color: colors.foreground, fontSize: fontSize.title, fontWeight: "600" }}>{t(mode === "latest" && !itemId ? "designLibrary.noSpaceDesignTitle" : "designLibrary.noTaskDesignTitle")}</Text>
      <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.small, lineHeight: 19 }}>{t(mode === "latest" && !itemId ? "designLibrary.noSpaceDesignBody" : "designLibrary.noTaskDesignBody")}</Text>
      {openScreen ? <Button theme={theme} label={t("designLibrary.openLibrary")} icon="Library" size="sm" onPress={() => { close(); openScreen({ screenId: "notes", params: mode === "latest" ? { view: "design" } : { view: "design", itemId: itemId ?? "" } }); }} /> : null}
    </View>
  </View>;
  const canSwitch = linked.length > 1;
  if (picking) return <View style={frame}>
    {desktopHeader}
    <ScrollView contentContainerStyle={{ padding: space.md, gap: space.xs }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, marginBottom: space.xs }}>
        <Text style={{ flex: 1, color: colors.foregroundMuted, fontSize: fontSize.meta }}>{t("designLibrary.switchDesign")}</Text>
        {singleLayer ? <Pressable accessibilityRole="button" accessibilityLabel={t("designLibrary.close")} onPress={() => setPicking(false)} hitSlop={8} style={{ width: 44, height: 44, alignItems: "center", justifyContent: "center" }}>
          <Icon name="X" size={16} color={colors.foregroundMuted} />
        </Pressable> : null}
      </View>
      {linked.map(design => {
        const id = `${design.key}/${design.slug}`;
        const active = entry !== null && id === `${entry.key}/${entry.slug}`;
        const title = sanitizeDesignLabel({ title: design.title, slug: design.slug, key: design.key }, t("boot.designLabel"));
        const subtitleLabel = sanitizeDisplayTitle(design.folderTitle) ?? (isRawInternalId(design.key) ? null : design.key);
        return <Pressable key={id} accessibilityRole="button" accessibilityLabel={title} onPress={() => { setPickedSlug(id); setPicking(false); }}
          style={({ pressed }) => ({ minHeight: 44, flexDirection: "row", alignItems: "center", gap: space.sm, paddingHorizontal: space.md, paddingVertical: 10, borderRadius: radius.md, borderWidth: hairline, borderColor: active ? colors.accent : colors.border, backgroundColor: pressed ? colors.surface2 : colors.surface1 })}>
          <Icon name="Palette" size={16} color={toneColor(theme, "accent", "mark")} />
          <View style={{ flex: 1, minWidth: 0 }}>
            <Text numberOfLines={1} style={{ color: colors.foreground, fontSize: fontSize.small, fontWeight: "600" }}>{title}</Text>
            {subtitleLabel ? <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>
              {subtitleLabel}
              {design.artboardRefs?.length ? ` · ${design.artboardRefs.length}` : ""}
            </Text> : null}
          </View>
          {active ? <Icon name="Check" size={16} color={toneColor(theme, "accent", "mark")} /> : null}
        </Pressable>;
      })}
    </ScrollView>
  </View>;
  const switchLabel = t("designLibrary.switchDesign");
  return <View style={frame}>
    {!singleLayer && canSwitch ? <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "flex-end", paddingHorizontal: 10, minHeight: 34, borderBottomWidth: hairline, borderBottomColor: colors.border, backgroundColor: colors.surface0 }}>
      <Pressable accessibilityRole="button" accessibilityLabel={switchLabel} onPress={() => setPicking(true)} hitSlop={8} style={{ minHeight: 40, flexDirection: "row", alignItems: "center", gap: 2, paddingHorizontal: 4 }}>
        <Text style={{ color: toneColor(theme, "accent", "text"), fontSize: fontSize.meta, fontWeight: "600" }}>{switchLabel}</Text>
        <Icon name="ChevronDown" size={15} color={toneColor(theme, "accent", "mark")} />
      </Pressable>
    </View> : null}
    <View style={{ flex: 1, minHeight: 0 }}>
      <DesignCanvasView theme={theme} entry={entry} currentAgentId={currentAgentId} openAgent={openAgent} onEscape={close} compact={singleLayer} onClose={closeDialog} dialog={fill} fullscreen={fullscreen} onToggleFullscreen={onToggleFullscreen} rpc={rpc} onSwitchDesign={canSwitch ? () => setPicking(true) : undefined} />
    </View>
  </View>;
}

/** Single-layer full-screen modal on native/compact; large centered dialog on desktop web. */
export function DesignDialog({ theme, host, layout, itemId, mode = "design", workspaceId, currentAgentId, openAgent, openScreen, rpc }: PluginHostProps & {
  itemId?: string;
  mode?: "design" | "latest";
  workspaceId?: string;
  currentAgentId?: string | null;
  openAgent?(agentId: string): void;
  openScreen?(input: PluginOpenScreenInput): void;
  rpc?: CallRpc;
}) {
  useI18n({ full: true });
  const colors = theme.colors;
  const singleLayer = Platform.OS !== "web" || layout.compact === true;
  useEscape(closeDesignDialog, singleLayer && Platform.OS === "web");
  const [fullscreen, setFullscreen] = useState(false);
  const toggleFullscreen = () => setFullscreen(value => !value);
  const body = <DesignPopover theme={theme} host={host} layout={layout} itemId={itemId} mode={mode} workspaceId={workspaceId} currentAgentId={currentAgentId} close={closeDesignDialog} openScreen={openScreen} openAgent={openAgent} fill fullscreen={fullscreen} onToggleFullscreen={singleLayer ? undefined : toggleFullscreen} onClose={closeDesignDialog} rpc={rpc} />;
  if (singleLayer) {
    if (Platform.OS === "web") {
      return portal(<View {...({ role: "dialog", "aria-modal": "true", "aria-label": t("boot.designTitle") } as object)}
        style={{ position: "fixed" as never, top: 0, right: 0, bottom: 0, left: 0, zIndex: 2147483000, backgroundColor: colors.surface0 }}>
        <SafeAreaView style={{ flex: 1, backgroundColor: colors.surface0 }}>{body}</SafeAreaView>
      </View>);
    }
    return <RNModal visible animationType="slide" onRequestClose={closeDesignDialog} transparent={false}>
      <SafeAreaView style={{ flex: 1, backgroundColor: colors.surface0 }}>{body}</SafeAreaView>
    </RNModal>;
  }
  return <DesktopDesignModalShell theme={theme} title={t("boot.designTitle")} onClose={closeDesignDialog} fullscreen={fullscreen}>{body}</DesktopDesignModalShell>;
}

/** Bottom sheet at 90% of the screen; drag the handle (or tap it) to expand to full height. */
function NativeDesignSheet({ colors, onClose, children, fitContent = false }: { colors: PluginHostProps["theme"]["colors"]; onClose: () => void; children: ReactNode; fitContent?: boolean }) {
  const { height: screenHeight } = useWindowDimensions();
  const screenHeightRef = useRef(screenHeight);
  screenHeightRef.current = screenHeight;
  const fitContentRef = useRef(fitContent);
  fitContentRef.current = fitContent;
  const [contentHeight, setContentHeight] = useState(0);
  const HANDLE_HEIGHT = 28;
  const collapsed = fitContent && contentHeight > 0 ? Math.min(Math.round(screenHeight * 0.9), Math.max(240, Math.round(contentHeight) + HANDLE_HEIGHT)) : Math.round(screenHeight * 0.9);
  const collapsedRef = useRef(collapsed);
  collapsedRef.current = collapsed;
  const [expanded, setExpanded] = useState(false);
  const expandedRef = useRef(false);
  const height = useRef(new Animated.Value(collapsed)).current;
  const currentHeight = useRef(collapsed);
  const dragFrom = useRef(collapsed);
  useEffect(() => {
    const next = expandedRef.current ? screenHeight : collapsed;
    height.setValue(next);
    currentHeight.current = next;
  }, [screenHeight, collapsed, height]);
  const snap = (toExpanded: boolean) => {
    expandedRef.current = toExpanded;
    setExpanded(toExpanded);
    const target = toExpanded ? screenHeightRef.current : collapsedRef.current;
    currentHeight.current = target;
    Animated.spring(height, { toValue: target, useNativeDriver: false, damping: 22, stiffness: 220, mass: 0.8 }).start();
  };
  const pan = useRef(PanResponder.create({
    onStartShouldSetPanResponder: () => true,
    onMoveShouldSetPanResponder: () => true,
    onPanResponderTerminationRequest: () => false,
    onPanResponderGrant: () => { height.stopAnimation(); dragFrom.current = currentHeight.current; },
    onPanResponderMove: (_event, gesture) => {
      const fullHeight = screenHeightRef.current;
      const floor = fitContentRef.current ? Math.min(collapsedRef.current, fullHeight) : fullHeight * 0.35;
      const next = Math.max(floor, Math.min(fullHeight, dragFrom.current - gesture.dy));
      currentHeight.current = next;
      height.setValue(next);
    },
    onPanResponderRelease: (_event, gesture) => {
      if (Math.abs(gesture.dy) < 6 && Math.abs(gesture.dx) < 6) { snap(!expandedRef.current); return; }
      const fullHeight = screenHeightRef.current;
      const floor = fitContentRef.current ? Math.min(collapsedRef.current, fullHeight) : fullHeight * 0.35;
      const next = Math.max(floor, Math.min(fullHeight, currentHeight.current));
      currentHeight.current = next;
      height.setValue(next);
      const isFull = next >= fullHeight - 4;
      expandedRef.current = isFull;
      setExpanded(isFull);
    },
    onPanResponderTerminate: () => {
      const fullHeight = screenHeightRef.current;
      const floor = fitContentRef.current ? Math.min(collapsedRef.current, fullHeight) : fullHeight * 0.35;
      const next = Math.max(floor, Math.min(fullHeight, currentHeight.current));
      currentHeight.current = next;
      height.setValue(next);
      const isFull = next >= fullHeight - 4;
      expandedRef.current = isFull;
      setExpanded(isFull);
    },
  })).current;
  return <RNModal visible transparent animationType="slide" onRequestClose={onClose}>
    <View style={{ flex: 1, justifyContent: "flex-end", backgroundColor: "rgba(0,0,0,0.45)" }}>
      <Pressable accessibilityRole="button" accessibilityLabel={t("spacePanelUi.close")} onPress={onClose} style={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0 }} />
      <Animated.View style={{ height, backgroundColor: colors.surface0, borderTopLeftRadius: expanded ? 0 : 18, borderTopRightRadius: expanded ? 0 : 18, overflow: "hidden" }}>
        {(() => {
          const content = <>
            <View {...pan.panHandlers} accessibilityRole="adjustable" accessibilityLabel={t("spacePanelUi.sheetExpandCollapse")} style={{ height: HANDLE_HEIGHT, flexShrink: 0, alignItems: "center", justifyContent: "center" }}>
              <View style={{ width: 40, height: 4, borderRadius: 2, backgroundColor: colors.border }} />
              <Pressable accessibilityRole="button" accessibilityLabel={t("spacePanelUi.close")} onPress={onClose} hitSlop={10} style={{ position: "absolute", right: 6, top: -2, bottom: -2, width: 36, alignItems: "center", justifyContent: "center" }}>
                <Icon name="X" size={17} color={colors.foregroundMuted} />
              </Pressable>
            </View>
            <View style={fitContent && !expanded ? undefined : { flex: 1, minHeight: 0 }} onLayout={fitContent && !expanded ? event => setContentHeight(event.nativeEvent.layout.height) : undefined}>{children}</View>
          </>;
          return expanded
            ? <SafeAreaView style={{ flex: 1, backgroundColor: colors.surface0 }}>{content}</SafeAreaView>
            : <View style={{ flex: 1, backgroundColor: colors.surface0 }}>{content}</View>;
        })()}
      </Animated.View>
    </View>
  </RNModal>;
}

type TaskDialogProps = PluginHostProps & {
  itemId: string;
  /** The conversation currently hosting the task dialog; preserves multi-Space dialog ownership on retarget. */
  currentAgentId?: string | null;
  openScreen?(input: PluginOpenScreenInput): void;
  /** Notifies the hosting footer immediately when status or priority changes succeed. */
  onTaskUpdated?(item: BoardItem): void;
  /** RPC caller supplied by surfaces outside a contributed plugin surface (e.g. the chat footer). */
  rpc?: CallRpc;
};

type TaskDialogContextData = {
  item: BoardItem | null;
  ancestors: BoardItem[];
  linkedSpaces: Array<{ archived?: boolean; agentStatus?: string | null }>;
  linkedDesigns: Array<{ key: string; slug: string; title: string }>;
  fromFallback: boolean;
};

/** In-place task detail for the current Space: reads focused `readTaskContextRpc` without fetching full boards. */
export function TaskDialog(props: TaskDialogProps) {
  if (props.rpc) return <TaskDialogBody {...props} callRpc={props.rpc} />;
  return <TaskDialogWithHostRpc {...props} />;
}

function TaskDialogWithHostRpc(props: TaskDialogProps) {
  const readContext = useRpc(readTaskContextRpc);
  const readDash = useRpc(readDashboardRpc);
  const write = useRpc(writeBoardRpc);
  const callRpc = useMemo<CallRpc>(() => ((contract, input) => {
    if (contract.name === readTaskContextRpc.name) return readContext(input as never) as Promise<never>;
    if (contract.name === readDashboardRpc.name) return readDash(input as never) as Promise<never>;
    if (contract.name === writeBoardRpc.name) return write(input as never) as Promise<never>;
    return Promise.reject(new Error(`Unsupported RPC: ${contract.name}`));
  }) as CallRpc, [readContext, readDash, write]);
  return <TaskDialogBody {...props} callRpc={callRpc} />;
}

function TaskDialogBody({ theme, host, layout, itemId, currentAgentId, openScreen, onTaskUpdated, callRpc }: TaskDialogProps & { callRpc: CallRpc }) {
  useI18n({ full: true });
  useEscape(closeDesignDialog, Platform.OS === "web");
  const colors = theme.colors;

  const query = useQuery<TaskDialogContextData>({
    queryKey: queryKeys.taskContext(host.id, itemId),
    queryFn: async () => {
      try {
        const ctx = await callRpc(readTaskContextRpc, { itemId });
        return {
          item: ctx.task && ctx.task.deletedAt === null ? ctx.task : null,
          ancestors: ctx.ancestors ?? [],
          linkedSpaces: ctx.linkedSpaces ?? [],
          linkedDesigns: ctx.linkedDesigns ?? [],
          fromFallback: false,
        };
      } catch {
        // Fallback ONLY for legacy hosts / mock tests that do not implement `project-notes.task-context`.
        const dash = await callRpc(readDashboardRpc, {});
        const allItems = dash.unchanged ? [] : dash.boards.flatMap(board => board.items);
        const found = allItems.find(entry => entry.id === itemId && entry.deletedAt === null) ?? null;
        return {
          item: found,
          ancestors: found ? ancestorChain(allItems, found.id) : [],
          linkedSpaces: [],
          linkedDesigns: [],
          fromFallback: true,
        };
      }
    },
    staleTime: 5_000,
    refetchOnWindowFocus: false,
    retry: false,
  });

  const item = query.data?.item ?? null;
  const ancestors = query.data?.ancestors ?? [];
  const linkedSpaces = query.data?.linkedSpaces ?? [];
  const linkedDesigns = query.data?.linkedDesigns ?? [];
  const designTitles = useMemo(() => {
    const map = new Map<string, string>();
    for (const d of linkedDesigns) {
      const label = sanitizeDesignLabel({ title: d.title, slug: d.slug, key: d.key }, "");
      if (!label) continue;
      map.set(`${d.key}/${d.slug}`, label);
      if (d.slug && !map.has(d.slug)) map.set(d.slug, label);
    }
    return map;
  }, [linkedDesigns]);
  const activeSpaceCount = query.data?.fromFallback
    ? 1
    : linkedSpaces.filter(sp => !sp.archived).length;
  const hasRunningAgent = linkedSpaces.some(
    sp => sp.agentStatus === "running" || sp.agentStatus === "initializing" || sp.agentStatus === "waiting",
  );

  const [busy, setBusy] = useState(false);
  const [confirmDone, setConfirmDone] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const mountedRef = useRef(true);
  useEffect(() => { mountedRef.current = true; return () => { mountedRef.current = false; }; }, []);
  useEffect(() => { setConfirmDone(false); setActionError(null); }, [itemId, item?.status]);

  const change = async (patch: { status?: Status; priority?: BoardItem["priority"] }) => {
    if (!item || busy) return;
    setBusy(true);
    setActionError(null);
    try {
      const result = await callRpc(writeBoardRpc, {
        projectId: item.projectId,
        requestId: `dialog-${item.id}-${Date.now()}`,
        operation: { type: "update", id: item.id, expectedRevision: item.revision, fields: patch },
      });
      await query.refetch();
      if (!mountedRef.current) return;
      const updated = result?.board?.items?.find(entry => entry.id === item.id);
      onTaskUpdated?.(updated ?? { ...item, ...patch });
    } catch (failure) {
      if (mountedRef.current) {
        setActionError(failure instanceof Error && failure.message ? failure.message : t("board.operationFailed"));
      }
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  };

  const onPressStatus = (status: Status) => {
    if (!item || busy || status === item.status) return;
    if (status === "done" && shouldConfirmMarkDone({ activeSpaceCount, hasRunningAgent })) {
      setConfirmDone(true);
      return;
    }
    setConfirmDone(false);
    void change({ status });
  };

  const native = Platform.OS !== "web";
  const compactWeb = Boolean(layout.compact && Platform.OS === "web");
  const header = native ? null : (
    <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, paddingHorizontal: space.lg, minHeight: 48, borderBottomWidth: hairline, borderBottomColor: colors.border }}>
      <Icon name="NotebookPen" size={16} color={toneColor(theme, "accent", "mark")} />
      <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, color: colors.foreground, fontSize: fontSize.body, fontWeight: "600" }}>
        {t("board.detail", { kind: t("board.taskNoun") })}
      </Text>
      <Pressable accessibilityRole="button" accessibilityLabel={t("spacePanelUi.close")} onPress={closeDesignDialog} hitSlop={8} style={{ width: compactWeb ? 44 : 32, height: compactWeb ? 44 : 32, alignItems: "center", justifyContent: "center", borderRadius: radius.md }}>
        <Icon name="X" size={16} color={colors.foregroundMuted} />
      </Pressable>
    </View>
  );

  const visibleStatuses: readonly Status[] = item?.status === "inbox"
    ? ["inbox", "todo", "doing", "done"]
    : ["todo", "doing", "done"];

  const body = query.isPending ? (
    <View style={{ height: 160, alignItems: "center", justifyContent: "center" }}>
      <ActivityIndicator color={colors.foregroundMuted} />
    </View>
  ) : !item ? (
    <View style={{ padding: space.lg }}>
      <Text style={{ color: colors.foregroundMuted }}>{t("board.readFailed")}</Text>
    </View>
  ) : (
    <View style={{ paddingBottom: space.lg }}>
      <View style={{ paddingHorizontal: space.lg, paddingTop: native ? space.sm : space.md, paddingBottom: space.md, gap: space.sm, borderBottomWidth: hairline, borderBottomColor: colors.border }}>
        {ancestors.length > 0 ? (
          <View style={{ flexDirection: "row", alignItems: "center" }}>
            <TaskBreadcrumbs
              ancestors={ancestors.map(a => ({ id: a.id, title: a.title, status: a.status }))}
              currentTitle={item.title}
              theme={theme}
              compact={layout.compact}
              onSelect={id => openTaskDialog(id, currentAgentId ?? undefined)}
            />
          </View>
        ) : null}

        <Text selectable style={{ color: colors.foreground, fontSize: 18, lineHeight: 25, fontWeight: "600" }}>
          {item.title}
        </Text>

        <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.xs }}>
          <StatusSegmented
            value={item.status}
            theme={theme}
            disabled={busy}
            compact={layout.compact}
            statuses={visibleStatuses}
            onChange={onPressStatus}
          />
          <Button
            theme={theme}
            label={t("ui.priority")}
            icon="Flag"
            size="sm"
            variant={item.priority === "high" ? "primary" : "secondary"}
            disabled={busy}
            onPress={() => void change({ priority: item.priority === "high" ? "normal" : "high" })}
          />
          {openScreen ? (
            <Button
              theme={theme}
              label={t("boot.backToNotesLabel")}
              icon="ArrowUpRight"
              size="sm"
              onPress={() => { closeDesignDialog(); openScreen({ screenId: "notes", params: { itemId } }); }}
            />
          ) : null}
        </View>

        {actionError ? <Banner theme={theme} tone="danger" message={actionError} onDismiss={() => setActionError(null)} /> : null}

        {confirmDone ? (
          <View testID="task-dialog-confirm-done" style={{ gap: space.sm, paddingTop: space.xs }}>
            <Banner theme={theme} tone="warning" message={t("board.confirmDoneWarning", { title: item.title })} />
            <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: space.sm }}>
              <Button theme={theme} label={t("board.cancel")} size="sm" disabled={busy} onPress={() => setConfirmDone(false)} testID="confirm-done-cancel" />
              <Button
                theme={theme}
                label={t("board.confirmDoneAction")}
                icon="Check"
                size="sm"
                tone="warning"
                variant="secondary"
                busy={busy}
                onPress={() => { setConfirmDone(false); void change({ status: "done" }); }}
                testID="confirm-done-submit"
              />
            </View>
          </View>
        ) : null}
      </View>

      <View style={{ padding: space.lg, gap: space.md }}>
        <TaskSnapshotCard
          snapshot={item.snapshot}
          autoSummary={item.autoSummary}
          designTitles={designTitles}
          theme={theme}
          compact={layout.compact}
        />
        {item.body ? (
          <NoteBody theme={theme} body={readableBody(item.body)} hostId={host.id} />
        ) : (
          <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.body, lineHeight: 22 }}>
            {t("detail.noBody")}
          </Text>
        )}
        {fileReferences(item.body).length ? <NoteFiles theme={theme} body={item.body} hostId={host.id} /> : null}
      </View>
    </View>
  );

  if (Platform.OS === "web") {
    const scrollBody = <ScrollView style={{ flex: 1, minHeight: 0 }} nestedScrollEnabled contentContainerStyle={{ flexGrow: 1 }}>{body}</ScrollView>;
    const panel = (
      <View
        {...({ role: "dialog", "aria-modal": "true", "aria-label": t("board.detail", { kind: t("board.taskNoun") }) } as object)}
        style={compactWeb
          ? { width: "100%", height: "100%", overflow: "hidden", borderRadius: 0, backgroundColor: colors.surface0 }
          : { width: "80vw" as never, maxWidth: 980, height: "88vh" as never, minHeight: 420, overflow: "hidden", borderRadius: radius.lg, borderWidth: hairline, borderColor: colors.border, backgroundColor: colors.surface0 }}
      >
        {header}
        {scrollBody}
      </View>
    );
    return portal(
      <View style={{ position: "fixed" as never, top: 0, right: 0, bottom: 0, left: 0, zIndex: 2147483000, alignItems: "center", justifyContent: "center", padding: compactWeb ? 0 : 12 }}>
        {compactWeb ? null : (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("spacePanelUi.close")}
            onPress={closeDesignDialog}
            style={{ position: "absolute", top: 0, right: 0, bottom: 0, left: 0, backgroundColor: "rgba(0,0,0,0.55)", outlineStyle: "none" as never }}
          />
        )}
        {panel}
      </View>,
    );
  }
  return <NativeDesignSheet colors={colors} onClose={closeDesignDialog}><ScrollView style={{ flex: 1 }} nestedScrollEnabled>{body}</ScrollView></NativeDesignSheet>;
}
