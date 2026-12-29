import type { PluginHostProps, PluginOpenScreenInput, PluginWorkspaceLayout } from "@getpaseo/plugin/client";
import { useRpc } from "@getpaseo/plugin/client";
import { useQuery } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { ActivityIndicator, Image, Platform, Pressable, Text, View } from "react-native";
import { Icon, Modal, ScrollView, useToast } from "@getpaseo/plugin/client/ui";
import { t } from "../shared/text";
import { isRawInternalId, sanitizeDesignLabel, sanitizeDisplayTitle } from "../shared/display-labels";
import { designLibraryListRpc } from "../shared/report-rpc";
import { readDashboardRpc, readTaskContextRpc, writeBoardRpc, type BoardItem } from "../shared/board";
import { basename, fileReferences, readFileRpc, type FileReference } from "../shared/files";
import { ancestorChain } from "../shared/tree";
import { FilePreviewDialog, NoteFiles, fileSize } from "./files";
import { NoteBody } from "./media";
import { DesignCanvasView } from "./design-canvas-view";
import { OverlayModalShell } from "./design-modal-shell";
import type { CallRpc } from "./canvas/types";
import { useI18n } from "./i18n-client";
import { Banner, Button, IconButton, Spacer, control, errorMessage, fontSize, hairline, hoverable, iconSize, radius, space, toneColor } from "./kit";
import { TaskBreadcrumbs } from "./primitives/task-breadcrumbs";
import { TaskSnapshotCard, hasTaskSnapshotContent } from "./primitives/task-snapshot-card";
import { StatusSegmented, type Status } from "./primitives/task-status";
import { queryKeys } from "./queries/keys";
import { openTaskAuthorityRef, openTaskCommitDiff, resolveHostId } from "./primitives/host-bridge";
import { shouldConfirmMarkDone } from "./queries/use-task-mutations";
import { readableBody } from "./readable-body";

/** Optional design target hint forwarded when opening a specific design canvas in place. */
export interface OpenDesignDialogTarget {
  slug?: string | null;
  key?: string | null;
}

/** One big dialog for the current Space: composer pill, chat footer, and cockpit ask this dialog to open a design or a task. */
type DialogRequest =
  | { kind: "design"; itemId: string; agentId?: string; slug?: string; designKey?: string; seq: number }
  | { kind: "task"; itemId: string; agentId?: string; seq: number }
  | { kind: "latest-design"; workspaceId: string; itemId?: string; agentId?: string; slug?: string; designKey?: string; seq: number };
type DialogHostRegistration = { agentId: string; workspaceId: string | null };
type DialogTarget = { kind?: "design" | "task" | "latest-design"; agentId?: string; workspaceId?: string };
let request: DialogRequest | null = null;
let seq = 0;
const listeners = new Map<() => void, DialogHostRegistration>();
const emit = () => { for (const listener of [...listeners.keys()]) listener(); };

function matchesDialogHost(host: DialogHostRegistration, target: DialogTarget): boolean {
  if (target.kind === "latest-design") {
    if (target.agentId) return target.agentId === host.agentId;
    return !target.workspaceId || !host.workspaceId || target.workspaceId === host.workspaceId;
  }
  return !target.agentId || target.agentId === host.agentId;
}

export function hasSpaceDialogHost(target?: DialogTarget): boolean {
  if (listeners.size === 0) return false;
  if (!target) return true;
  for (const reg of listeners.values()) {
    if (matchesDialogHost(reg, target)) return true;
  }
  return false;
}
export function openDesignDialog(itemId: string, agentId?: string, target?: OpenDesignDialogTarget) {
  const slug = target?.slug?.trim() || undefined;
  const designKey = target?.key?.trim() || undefined;
  request = {
    kind: "design",
    itemId,
    ...(agentId ? { agentId } : {}),
    ...(slug ? { slug } : {}),
    ...(designKey ? { designKey } : {}),
    seq: ++seq,
  };
  emit();
}
/** The header button's one-step path: opens the newest design belonging to this Space or its bound task (never another Space's). */
export function openLatestDesignDialog(workspaceId: string, agentId?: string, itemId?: string) {
  request = { kind: "latest-design", workspaceId, ...(itemId ? { itemId } : {}), ...(agentId ? { agentId } : {}), seq: ++seq };
  emit();
}
export function openTaskDialog(itemId: string, agentId?: string) { request = { kind: "task", itemId, ...(agentId ? { agentId } : {}), seq: ++seq }; emit(); }
export function closeDesignDialog() { request = null; emit(); }
export function closeOwnerDialog(agentId: string) { if (request?.agentId === agentId) closeDesignDialog(); }
export function useSpaceDialog(agentId: string, workspaceId?: string | null): DialogRequest | null {
  const normalizedWorkspaceId = workspaceId ?? null;
  const subscribe = useCallback((listener: () => void) => {
    listeners.set(listener, { agentId, workspaceId: normalizedWorkspaceId });
    return () => { listeners.delete(listener); };
  }, [agentId, normalizedWorkspaceId]);
  return useSyncExternalStore(subscribe, () => {
    if (!request) return null;
    return matchesDialogHost({ agentId, workspaceId: normalizedWorkspaceId }, request) ? request : null;
  }, () => null);
}

type DesignPopoverProps = PluginHostProps & {
  itemId?: string;
  /** Optional target design slug to focus immediately when a task/Space owns multiple designs. */
  slug?: string;
  /** Optional target design directory key paired with `slug` when disambiguating referenced designs. */
  designKey?: string;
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

function DesignPopoverBody({ theme, host, layout, itemId, slug, designKey, mode = "design", workspaceId, currentAgentId, close, openScreen, openAgent, fill = false, fullscreen = false, onToggleFullscreen, onClose, callRpc, rpc }: DesignPopoverProps & { callRpc: CallRpc }) {
  useI18n({ full: true });
  const hostId = resolveHostId(host);
  const query = useQuery({
    queryKey: queryKeys.designLibrary(hostId, `${mode}:${mode === "latest" ? (workspaceId ?? "") : (itemId ?? "")}`),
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
  }, [itemId, workspaceId, slug, designKey]);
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
  const targetSlug = slug?.trim() || null;
  const targetKey = designKey?.trim() || null;
  const explicitMatch = targetSlug
    ? (targetKey
        ? (linked.find(design => design.key === targetKey && design.slug === targetSlug)
          ?? designOnly.find(design => design.key === targetKey && design.slug === targetSlug))
        : (linked.find(design => design.slug === targetSlug)
          ?? designOnly.find(design => design.slug === targetSlug)))
    : null;
  const selectableDesigns = explicitMatch && !linked.some(design => design.key === explicitMatch.key && design.slug === explicitMatch.slug)
    ? [explicitMatch, ...linked]
    : linked;
  const matched = explicitMatch
    ?? (mode === "latest"
      ? designOnly.find(matchesTask) ?? designOnly.find(matchesSpace)
      : linked[0]);
  const picked = pickedSlug ? selectableDesigns.find(design => `${design.key}/${design.slug}` === pickedSlug) ?? null : null;
  const entry = picked ?? matched ?? null;
  const colors = theme.colors;
  const frame = fill ? { flex: 1, minHeight: 0 } : { height: Math.min(layout.compact ? 420 : 520, 560), flexShrink: 0 };
  const singleLayer = Platform.OS !== "web" || layout.compact === true;
  const closeDialog = onClose ?? close;

  // Always render a safe dismissible bar for loading/error/empty/picker views — especially on singleLayer where the outer modal shell is bare.
  const renderSafeBar = (options?: { title?: string; onBack?: () => void }) => (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: space.xs,
        minHeight: 44,
        paddingHorizontal: space.md,
        borderBottomWidth: hairline,
        borderBottomColor: colors.border,
        backgroundColor: colors.surface0,
      }}
    >
      {options?.onBack ? (
        <IconButton
          theme={theme}
          icon="ArrowLeft"
          compact={singleLayer}
          size="sm"
          label={t("designLibrary.close")}
          onPress={options.onBack}
        />
      ) : null}
      {options?.title ? (
        <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, color: colors.foreground, fontSize: fontSize.small, fontWeight: "600" }}>
          {options.title}
        </Text>
      ) : (
        <Spacer />
      )}
      {!singleLayer && onToggleFullscreen ? (
        <IconButton
          theme={theme}
          icon={fullscreen ? "Minimize2" : "Maximize2"}
          size="sm"
          label={fullscreen ? t("spacePanelUi.exitFullscreen") : t("spacePanelUi.fullscreen")}
          onPress={onToggleFullscreen}
        />
      ) : null}
      <IconButton
        theme={theme}
        icon="X"
        compact={singleLayer}
        size="sm"
        label={t("spacePanelUi.close")}
        onPress={closeDialog}
      />
    </View>
  );

  if (query.isPending) {
    return (
      <View style={[frame, { flex: 1 }]}>
        {renderSafeBar()}
        <View style={{ flex: 1, alignItems: "center", justifyContent: "center" }}>
          <ActivityIndicator color={colors.foregroundMuted} />
        </View>
      </View>
    );
  }
  if (query.isError) {
    return (
      <View style={[frame, { flex: 1 }]}>
        {renderSafeBar()}
        <View style={{ padding: space.md, gap: space.sm }}>
          <Banner theme={theme} tone="danger" message={t("designLibrary.loadFailed", { message: errorMessage(query.error) })} />
        </View>
      </View>
    );
  }
  if (!entry) {
    return (
      <View style={[frame, { flex: 1 }]}>
        {renderSafeBar()}
        <View style={{ padding: space.lg, gap: space.md, alignItems: "flex-start" }}>
          <Text style={{ color: colors.foreground, fontSize: fontSize.title, fontWeight: "600" }}>
            {t(mode === "latest" && !itemId ? "designLibrary.noSpaceDesignTitle" : "designLibrary.noTaskDesignTitle")}
          </Text>
          <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.small, lineHeight: 19 }}>
            {t(mode === "latest" && !itemId ? "designLibrary.noSpaceDesignBody" : "designLibrary.noTaskDesignBody")}
          </Text>
          {openScreen ? (
            <Button
              theme={theme}
              compact={singleLayer}
              label={t("designLibrary.openLibrary")}
              icon="Library"
              size="sm"
              onPress={() => {
                closeDialog();
                openScreen({ screenId: "notes", params: mode === "latest" ? { view: "design" } : { view: "design", itemId: itemId ?? "" } });
              }}
            />
          ) : null}
        </View>
      </View>
    );
  }
  const canSwitch = selectableDesigns.length > 1;
  if (picking) {
    return (
      <View style={frame}>
        {renderSafeBar({ title: t("designLibrary.switchDesign"), onBack: () => setPicking(false) })}
        <ScrollView contentContainerStyle={{ padding: space.md, gap: space.xs }}>
          {selectableDesigns.map(design => {
            const id = `${design.key}/${design.slug}`;
            const active = entry !== null && id === `${entry.key}/${entry.slug}`;
            const title = sanitizeDesignLabel({ title: design.title, slug: design.slug, key: design.key }, t("boot.designLabel"));
            const subtitleLabel = sanitizeDisplayTitle(design.folderTitle) ?? (isRawInternalId(design.key) ? null : design.key);
            return (
              <Pressable
                key={id}
                accessibilityRole="button"
                accessibilityLabel={title}
                onPress={() => { setPickedSlug(id); setPicking(false); }}
                hitSlop={singleLayer ? { top: 4, bottom: 4 } : undefined}
                style={state => {
                  const { pressed, hovered } = hoverable(state);
                  return {
                    minHeight: singleLayer ? control.compactMd : control.md,
                    flexDirection: "row",
                    alignItems: "center",
                    gap: space.sm,
                    paddingHorizontal: space.md,
                    paddingVertical: space.sm,
                    borderRadius: radius.md,
                    borderWidth: hairline,
                    borderColor: active ? colors.accent : colors.border,
                    backgroundColor: pressed || hovered ? colors.surface2 : colors.surface1,
                  };
                }}
              >
                <Icon name="Palette" size={iconSize.lg} color={toneColor(theme, "accent", "mark")} />
                <View style={{ flex: 1, minWidth: 0 }}>
                  <Text numberOfLines={1} style={{ color: colors.foreground, fontSize: fontSize.small, fontWeight: "600" }}>{title}</Text>
                  {subtitleLabel ? (
                    <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>
                      {subtitleLabel}
                      {design.artboardRefs?.length ? ` · ${design.artboardRefs.length}` : ""}
                    </Text>
                  ) : null}
                </View>
                {active ? <Icon name="Check" size={iconSize.lg} color={toneColor(theme, "accent", "mark")} /> : null}
              </Pressable>
            );
          })}
        </ScrollView>
      </View>
    );
  }
  const switchLabel = t("designLibrary.switchDesign");
  return (
    <View style={frame}>
      {!singleLayer && canSwitch ? (
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "flex-end", paddingHorizontal: space.sm + 2, minHeight: 36, borderBottomWidth: hairline, borderBottomColor: colors.border, backgroundColor: colors.surface0 }}>
          <Button
            theme={theme}
            size="sm"
            variant="ghost"
            tone="accent"
            icon="ChevronDown"
            label={switchLabel}
            onPress={() => setPicking(true)}
          />
        </View>
      ) : null}
      <View style={{ flex: 1, minHeight: 0 }}>
        <DesignCanvasView
          theme={theme}
          hostId={hostId}
          entry={entry}
          currentAgentId={currentAgentId}
          openAgent={openAgent}
          onEscape={closeDialog}
          compact={singleLayer}
          onClose={closeDialog}
          dialog={fill}
          fullscreen={fullscreen}
          onToggleFullscreen={onToggleFullscreen}
          rpc={rpc}
          onSwitchDesign={canSwitch ? () => setPicking(true) : undefined}
        />
      </View>
    </View>
  );
}

/** Single-layer full-screen modal on native/compact; large centered canvas modal on desktop web via OverlayModalShell. */
export function DesignDialog({ theme, host, layout, itemId, slug, designKey, mode = "design", workspaceId, currentAgentId, openAgent, openScreen, rpc }: PluginHostProps & {
  itemId?: string;
  slug?: string;
  designKey?: string;
  mode?: "design" | "latest";
  workspaceId?: string;
  currentAgentId?: string | null;
  openAgent?(agentId: string): void;
  openScreen?(input: PluginOpenScreenInput): void;
  rpc?: CallRpc;
}) {
  useI18n({ full: true });
  const singleLayer = Platform.OS !== "web" || layout.compact === true;
  const [fullscreen, setFullscreen] = useState(false);
  const toggleFullscreen = () => setFullscreen(value => !value);
  return (
    <OverlayModalShell
      theme={theme}
      title={t("boot.designTitle")}
      size="canvas"
      bare
      compact={singleLayer}
      fullscreen={fullscreen}
      open
      onClose={closeDesignDialog}
    >
      <DesignPopover
        theme={theme}
        host={host}
        layout={layout}
        itemId={itemId}
        slug={slug}
        designKey={designKey}
        mode={mode}
        workspaceId={workspaceId}
        currentAgentId={currentAgentId}
        close={closeDesignDialog}
        openScreen={openScreen}
        openAgent={openAgent}
        fill
        fullscreen={fullscreen}
        onToggleFullscreen={singleLayer ? undefined : toggleFullscreen}
        onClose={closeDesignDialog}
        rpc={rpc}
      />
    </OverlayModalShell>
  );
}

export type TaskDialogProps = PluginHostProps & {
  itemId: string;
  /** The conversation currently hosting the task dialog; preserves multi-Space dialog ownership on retarget. */
  currentAgentId?: string | null;
  openScreen?(input: PluginOpenScreenInput): void;
  /** Notifies the hosting surface immediately when status or priority changes succeed. */
  onTaskUpdated?(item: BoardItem): void;
  /** Optional custom close handler (defaults to `closeDesignDialog` for resident host usage). */
  onClose?(): void;
  /** Optional custom breadcrumb navigation handler (defaults to `openTaskDialog`). */
  onSelectTask?(itemId: string): void;
  /** Optional custom design opener when clicking a linked design (defaults to `openDesignDialog`). */
  onOpenDesign?(design: { key: string; slug: string; title: string }): void;
  /** Optional Paseo workspace layout for opening native file/commit diff panels beside the current pane. */
  wsLayout?: PluginWorkspaceLayout | null;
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

/** In-place centered task detail dialog backed by `OverlayModalShell` and focused `readTaskContextRpc`. */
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

function TaskRpcFilePreviewModal({
  theme,
  hostId,
  file,
  projectId,
  callRpc,
  onClose,
}: {
  theme: TaskDialogProps["theme"];
  hostId: string;
  file: FileReference;
  projectId?: string | null;
  callRpc: CallRpc;
  onClose: () => void;
}) {
  const { colors } = theme;
  const resolvedProjectId = projectId?.trim() || undefined;
  const query = useQuery({
    queryKey: ["project-notes", "file", hostId, file.path, resolvedProjectId ?? ""],
    queryFn: () => {
      const input: { path: string; projectId?: string } = {
        path: file.path,
        ...(resolvedProjectId ? { projectId: resolvedProjectId } : {}),
      };
      return callRpc(readFileRpc, input);
    },
    retry: false,
    staleTime: 30_000,
    refetchOnWindowFocus: false,
  });
  const data = query.data;
  return (
    <Modal title={file.label || t("files.preview")} open onOpenChange={open => { if (!open) onClose(); }}>
      <Modal.Content contentContainerStyle={{ padding: space.xl, gap: space.md }}>
        <Text selectable numberOfLines={2} style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, lineHeight: 17 }}>
          {file.path}
        </Text>
        {query.isPending ? <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.body }}>{t("files.loading")}</Text> : null}
        {query.isError ? <Text style={{ color: colors.statusDanger, fontSize: fontSize.body }}>{query.error instanceof Error ? query.error.message : t("files.failed")}</Text> : null}
        {data ? (
          <View style={{ gap: space.sm }}>
            <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>{data.mime} · {fileSize(data.size)}</Text>
            {data.kind === "text" ? (
              <>
                <ScrollView
                  style={{ maxHeight: 460, borderWidth: hairline, borderColor: colors.border, borderRadius: radius.md, backgroundColor: colors.surface2 }}
                  contentContainerStyle={{ padding: space.md }}
                >
                  <Text
                    selectable
                    style={{
                      color: colors.foreground,
                      fontSize: fontSize.meta,
                      lineHeight: 19,
                      fontFamily: typeof Platform?.select === "function"
                        ? Platform.select({ ios: "Menlo", android: "monospace", default: "Menlo, monospace" })
                        : "Menlo, monospace",
                    }}
                  >
                    {data.text}
                  </Text>
                </ScrollView>
                {data.truncated ? <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>{t("files.truncated")}</Text> : null}
              </>
            ) : null}
            {data.kind === "image" ? <Image source={{ uri: data.dataUrl }} resizeMode="contain" style={{ width: "100%", height: 380, borderRadius: radius.md, backgroundColor: colors.surface2 }} /> : null}
            {data.kind === "binary" ? <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.body, lineHeight: 21 }}>{t("files.binary")}</Text> : null}
            <Button theme={theme} label={t("files.close")} onPress={onClose} />
          </View>
        ) : null}
      </Modal.Content>
    </Modal>
  );
}

function TaskDialogBody({
  theme,
  host,
  layout,
  itemId,
  currentAgentId,
  openScreen,
  onTaskUpdated,
  onClose,
  onSelectTask,
  onOpenDesign,
  wsLayout = null,
  rpc,
  callRpc,
}: TaskDialogProps & { callRpc: CallRpc }) {
  useI18n({ full: true });
  const colors = theme.colors;
  const toast = useToast();
  const closeDialog = onClose ?? closeDesignDialog;
  const singleLayer = Platform.OS !== "web" || layout.compact === true;
  const hostId = resolveHostId(host);

  const query = useQuery<TaskDialogContextData>({
    queryKey: queryKeys.taskContext(hostId, itemId),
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
  const [filePreview, setFilePreview] = useState<FileReference | null>(null);
  const mountedRef = useRef(true);
  useEffect(() => { mountedRef.current = true; return () => { mountedRef.current = false; }; }, []);
  useEffect(() => { setConfirmDone(false); setActionError(null); setFilePreview(null); }, [itemId, item?.status]);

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
        setActionError(errorMessage(failure, t("board.operationFailed")));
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

  const visibleStatuses: readonly Status[] = item?.status === "inbox"
    ? ["inbox", "todo", "doing", "done"]
    : ["todo", "doing", "done"];

  const headerActions = openScreen ? (
    <Button
      theme={theme}
      label={t("boot.backToNotesLabel")}
      icon="ArrowUpRight"
      size="sm"
      variant="ghost"
      compact={singleLayer}
      onPress={() => {
        closeDialog();
        openScreen({ screenId: "notes", params: { itemId } });
      }}
    />
  ) : undefined;

  return (
    <OverlayModalShell
      theme={theme}
      size="md"
      compact={singleLayer}
      open
      onClose={closeDialog}
      icon="ListTodo"
      title={(singleLayer && item ? sanitizeDisplayTitle(item.title) : null) ?? t("board.detail", { kind: t("board.taskNoun") })}
      headerActions={headerActions}
    >
      {query.isPending ? (
        <View style={{ height: 160, alignItems: "center", justifyContent: "center" }}>
          <ActivityIndicator color={colors.foregroundMuted} />
        </View>
      ) : !item ? (
        <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.body }}>{t("board.readFailed")}</Text>
      ) : (
        <View style={{ gap: space.md }}>
          <View style={{ gap: space.sm, paddingBottom: space.md, borderBottomWidth: hairline, borderBottomColor: colors.border }}>
            {ancestors.length > 0 ? (
              <View style={{ flexDirection: "row", alignItems: "center" }}>
                <TaskBreadcrumbs
                  ancestors={ancestors.map(a => ({ id: a.id, title: a.title, status: a.status }))}
                  currentTitle={item.title}
                  theme={theme}
                  compact={singleLayer}
                  onSelect={id => {
                    if (onSelectTask) onSelectTask(id);
                    else openTaskDialog(id, currentAgentId ?? undefined);
                  }}
                />
              </View>
            ) : null}

            <Text selectable style={{ color: colors.foreground, fontSize: fontSize.heading, lineHeight: 25, fontWeight: "600" }}>
              {item.title}
            </Text>

            <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.xs + 2 }}>
              <StatusSegmented
                value={item.status}
                theme={theme}
                disabled={busy}
                compact={singleLayer}
                statuses={visibleStatuses}
                onChange={onPressStatus}
              />
              <Button
                theme={theme}
                label={t("ui.priority")}
                icon="Flag"
                size="sm"
                compact={singleLayer}
                variant={item.priority === "high" ? "primary" : "secondary"}
                disabled={busy}
                onPress={() => void change({ priority: item.priority === "high" ? "normal" : "high" })}
              />
            </View>

            {actionError ? <Banner theme={theme} tone="danger" message={actionError} onDismiss={() => setActionError(null)} /> : null}

            {confirmDone ? (
              <View testID="task-dialog-confirm-done" style={{ gap: space.sm, paddingTop: space.xs }}>
                <Banner theme={theme} tone="warning" message={t("board.confirmDoneWarning", { title: item.title })} />
                <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: space.sm }}>
                  <Button theme={theme} label={t("board.cancel")} size="sm" compact={singleLayer} disabled={busy} onPress={() => setConfirmDone(false)} testID="confirm-done-cancel" />
                  <Button
                    theme={theme}
                    label={t("board.confirmDoneAction")}
                    icon="Check"
                    size="sm"
                    compact={singleLayer}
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

          <TaskSnapshotCard
            snapshot={item.snapshot}
            autoSummary={item.autoSummary}
            designTitles={designTitles}
            theme={theme}
            compact={singleLayer}
            onOpenRef={ref => {
              openTaskAuthorityRef(ref, {
                designs: linkedDesigns,
                onOpenDesign: target => {
                  if (onOpenDesign) {
                    onOpenDesign({
                      key: target.key ?? target.matched?.key ?? "",
                      slug: target.slug,
                      title: target.matched?.title ?? target.slug,
                    });
                  } else {
                    openDesignDialog(item.id, currentAgentId ?? undefined, {
                      slug: target.slug,
                      key: target.key ?? target.matched?.key ?? undefined,
                    });
                  }
                },
                wsLayout,
                onPreviewFile: filePath => setFilePreview({ label: basename(filePath), path: filePath }),
                toast,
                copiedMessage: t("board.copied"),
              });
            }}
            onOpenCommit={sha => {
              openTaskCommitDiff(sha, {
                wsLayout,
                toast,
                copiedMessage: short => `${t("board.copied")} ${short}`,
              });
            }}
          />

          {linkedDesigns.length > 0 ? (
            <View style={{ gap: space.xs + 2 }}>
              <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                <Icon name="Palette" size={iconSize.md} color={colors.foregroundMuted} />
                <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: "600" }}>
                  {t("boot.designTitle")}
                </Text>
              </View>
              <View style={{ gap: space.xs }}>
                {linkedDesigns.map(design => {
                  const label = sanitizeDesignLabel({ title: design.title, slug: design.slug, key: design.key }, t("boot.designLabel"));
                  return (
                    <Pressable
                      key={`${design.key}/${design.slug}`}
                      accessibilityRole="button"
                      accessibilityLabel={label}
                      hitSlop={singleLayer ? { top: 6, bottom: 6 } : 4}
                      onPress={() => {
                        if (onOpenDesign) onOpenDesign(design);
                        else openDesignDialog(item.id, currentAgentId ?? undefined, { slug: design.slug, key: design.key });
                      }}
                      style={state => {
                        const { pressed, hovered } = hoverable(state);
                        return {
                          flexDirection: "row",
                          alignItems: "center",
                          gap: space.sm,
                          minHeight: singleLayer ? control.compactSm : control.md,
                          paddingHorizontal: space.md,
                          paddingVertical: space.xs + 2,
                          borderRadius: radius.md,
                          borderWidth: hairline,
                          borderColor: colors.border,
                          backgroundColor: pressed || hovered ? colors.surface2 : colors.surface1,
                        };
                      }}
                    >
                      <Icon name="Palette" size={iconSize.md} color={toneColor(theme, "accent", "mark")} />
                      <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, color: colors.foreground, fontSize: fontSize.small, fontWeight: "500" }}>
                        {label}
                      </Text>
                      <Icon name="ArrowUpRight" size={iconSize.sm} color={colors.foregroundMuted} />
                    </Pressable>
                  );
                })}
              </View>
            </View>
          ) : null}

          {item.body?.trim() ? (
            <NoteBody theme={theme} body={readableBody(item.body)} hostId={host.id} />
          ) : !hasTaskSnapshotContent(item.snapshot, item.autoSummary) && linkedDesigns.length === 0 ? (
            <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.body, lineHeight: 22 }}>
              {t("detail.noBody")}
            </Text>
          ) : null}

          {item.body?.trim() && fileReferences(item.body).length ? <NoteFiles theme={theme} body={item.body} hostId={host.id} projectId={item.repoId ?? item.projectId} /> : null}
          {filePreview ? (
            rpc
              ? <TaskRpcFilePreviewModal theme={theme} hostId={hostId} file={filePreview} projectId={item.repoId ?? item.projectId} callRpc={callRpc} onClose={() => setFilePreview(null)} />
              : <FilePreviewDialog theme={theme} hostId={hostId} file={filePreview} projectId={item.repoId ?? item.projectId} onClose={() => setFilePreview(null)} />
          ) : null}
        </View>
      )}
    </OverlayModalShell>
  );
}
