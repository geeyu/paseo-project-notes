import { t } from "../shared/text";
import { currentLanguage } from "../shared/i18n";
import { useRpc } from "@getpaseo/plugin/client";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { PluginTheme } from "@getpaseo/plugin";
import { cloneElement, useEffect, useState, type ReactElement } from "react";
import { Modal, Icon } from "@getpaseo/plugin/client/react-native";
import { Pressable, Text, View } from "react-native";
import { INBOX_PROJECT_ID, readHistoryRpc, type BoardItem, type BoardProject } from "../shared/board";
import { Banner, Button, Chip, Divider, IconButton, Spacer, fontSize, hairline, radius, space, toneColor } from "./kit";
import { DueBadge, MARK_HUES, NoteMeta, SpaceSection, StatusGlyph, StatusSegmented, TagChips, TaskPages, WORK_TYPES, WORK_TYPE_LABELS, WORK_TYPE_TONES, WorkTypeBadge, workTypeOf, shortDay, type NoteActions, type SpaceSectionInfo } from "./ui";
import { LaunchHistory, type LaunchLinks } from "./launch-ui";
import { DesignLine } from "./design";
import { defaultWorkflowStartsDesign, issueLevel } from "./workflow-form";
import { workflowsReadRpc } from "../shared/workflows";
import { cancelQueuedRpc, type DesignStatus } from "../shared/launch";
import type { SpacePage } from "../shared/spaces";
import { MediaPicture, NoteBody, type MediaImage } from "./media";
import { NoteFiles } from "./files";
import { launchEntries, primaryLaunch } from "./launch-status";
import { pagePhase, pageRole } from "./space-panel";

export interface QuickToggle { on: boolean; template: boolean; toggle(): void }

const IDLE_PHASES = new Set(["idle", "unread", "needs", "ended"]);
const FAILED_PHASES = new Set(["failed", "rejected", "check"]);

/**
 * Full text and every action of one note: the detail sheet on the board and phones, the right pane of list views.
 * Order follows the board design: title/meta → state-driven actions → this task's pages → its Space → body → the rest
 * (filing, children, deadline, tags, pin/priority/delete, snapshots) → launch records last.
 */
export function NoteDetail({ theme, item, project, actions, busy, compact, hostId, onPurge, onRestoreVersion, onRepairHistory, quick, launches, design, onOpenDesign, poolName, moduleName, pools, modules, onFiling, hideStart = false, hideEdit = false, parentChain = [], parentMissing = false, parentMore = false, children = [], onOpenItem, onCreateChild, onBindWorkspace, onUnbindWorkspace, onChooseAgent, onOpenSession, onOpenSettings, spaceInfo = null, spacePages, concurrent, onOpenSpace, primaryFooter = false }: {
  theme: PluginTheme; item: BoardItem; project: Pick<BoardProject, "id" | "name" | "path" | "retired">; actions: NoteActions; busy: boolean; compact: boolean; hostId: string;
  onPurge?: () => void; onRestoreVersion?: (revision: number) => void; onRepairHistory?: (revision: number) => Promise<boolean>;
  quick?: QuickToggle; launches?: LaunchLinks; design?: DesignStatus | null; onOpenDesign?: () => void;
  /** Where the task is filed, and the tree to move it in. */
  poolName?: string; moduleName?: string | null; pools?: readonly { id: string; name: string }[]; modules?: readonly { id: string; poolId: string; name: string }[]; onFiling?: (poolId: string, moduleId: string | null) => void;
  /** The phone layout has its own sticky action bar and header pencil, so inline copies would be duplicates. */
  hideStart?: boolean; hideEdit?: boolean;
  /** Ancestors nearest-first (a trashed parent ends the walk); a parentId that resolves to nothing reads as missing. */
  parentChain?: readonly BoardItem[]; parentMissing?: boolean; parentMore?: boolean;
  /** Direct children, unfinished first; opening one pushes a new detail onto the trail. */
  children?: readonly BoardItem[]; onOpenItem?: (item: BoardItem) => void; onCreateChild?: () => void;
  /** Links an existing Paseo workspace to this note, and unlinks one that was linked. */
  onBindWorkspace?: () => void; onUnbindWorkspace?: (launchId: string) => void;
  /** Opens 启动设置 to pick the Agent 配置 (and workspace options) by hand before starting. */
  onChooseAgent?: () => void;
  /** Opens a page's conversation; defaults to the launch link's own navigation. */
  onOpenSession?: (agentId: string) => void;
  /** Opens 项目设置 from a blocked start (missing role / skills). */
  onOpenSettings?: () => void;
  /** The Space this task belongs to and the pages the Space panel knows of it. */
  spaceInfo?: SpaceSectionInfo | null; spacePages?: readonly SpacePage[]; concurrent?: number; onOpenSpace?: (workspaceId?: string) => void;
  /** Phone detail renders outside the board modal and keeps its own pinned primary bar; desktop renders inline. */
  primaryFooter?: boolean;
}) {
  const { colors } = theme, trashed = item.deletedAt !== null, grow = compact, high = item.priority === "high";
  const [historyOpen, setHistoryOpen] = useState(false);
  const [previewRevision, setPreviewRevision] = useState<number | null>(null);
  const [repairRevision, setRepairRevision] = useState<number | null>(null);
  const [imagePreview, setImagePreview] = useState<MediaImage | null>(null);
  const [filingOpen, setFilingOpen] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [cancelling, setCancelling] = useState(false);
  useEffect(() => { setRepairRevision(null); setActionError(null); }, [item.id, item.revision]);
  const loadHistory = useRpc(readHistoryRpc), cancelQueuedRpcCall = useRpc(cancelQueuedRpc), queryClient = useQueryClient();
  const readWorkflows = useRpc(workflowsReadRpc);
  const workflows = useQuery({ queryKey: ["project-notes", "workflows", currentLanguage()],
    queryFn: () => readWorkflows({}), enabled: item.kind === "task" && !trashed,
    retry: false, staleTime: 30_000, refetchOnWindowFocus: false });
  const startDesign = workflows.data ? defaultWorkflowStartsDesign(workflows.data.config) : false;
  const blockers = (workflows.data?.issues ?? []).filter(issue => issueLevel(issue) === "error");
  const history = useQuery({ queryKey: ["project-notes", "history", hostId, item.projectId, item.id, item.revision],
    queryFn: () => loadHistory({ projectId: item.projectId, itemId: item.id }), enabled: historyOpen,
    retry: false, staleTime: 30_000, refetchOnWindowFocus: false });
  const versions = history.data?.versions ?? [];
  const preview = versions.find(version => version.revision === previewRevision);

  const pages = spacePages ?? [];
  const entries = launches ? launchEntries(launches.directory, item.id, launches.records(item.id)) : [];
  const primary = primaryLaunch(entries);
  const phase = primary?.phase ?? null;
  const queuedPages = pages.filter(page => pagePhase(page) === "queued").sort((a, b) => a.at.localeCompare(b.at));
  const queuedPage = queuedPages.find(page => page.launchId === primary?.launchId) ?? queuedPages[0];
  const queuedPosition = queuedPage ? queuedPages.indexOf(queuedPage) + 1 : undefined;
  const queuedLaunchId = queuedPage?.launchId ?? (phase === "queued" ? primary?.launchId ?? null : null);
  const isQueued = phase === "queued" || queuedPages.length > 0 && phase !== "running" && phase !== "starting" && phase !== "launching";
  const isRunning = phase === "running" || phase === "starting" || phase === "launching" || pages.some(page => pagePhase(page) === "running");
  const designDone = pages.some(page => pageRole(page) === "design" && ["idle", "archived", "ended"].includes(pagePhase(page)));
  const hasImplementPage = pages.some(page => pageRole(page) === "implement");
  const needImplement = designDone && !hasImplementPage && pages.some(page => pageRole(page) === "design");
  const waiting = phase === "needs" || phase === "unread";
  const failed = phase !== null && FAILED_PHASES.has(phase);
  const openSessionId = primary?.agentId ?? null;
  const openSession = openSessionId ? () => { const open = onOpenSession ?? launches?.open; if (open) open(openSessionId); } : undefined;

  const cancelQueued = async () => {
    if (!queuedLaunchId || cancelling) return;
    setCancelling(true); setActionError(null);
    try {
      await cancelQueuedRpcCall({ launchId: queuedLaunchId });
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["project-notes", "launches", hostId] }),
        queryClient.invalidateQueries({ queryKey: ["project-notes", "launches", hostId, "item", item.id] }),
        queryClient.invalidateQueries({ queryKey: ["project-notes", "space-panel"] }),
      ]);
    } catch (failure) { setActionError(failure instanceof Error ? failure.message : t("board.operationFailed")); }
    finally { setCancelling(false); }
  };

  const startLabel = item.kind === "task" && item.projectId !== INBOX_PROJECT_ID
    ? (needImplement ? t("detailUi.implementDesign") : startDesign ? t("detail.startDesign") : t("detail.orchestrate"))
    : (needImplement ? t("detailUi.implementDesign") : t("detail.start"));
  const startBlocked = busy || blockers.length > 0;
  const start = <Button key="start" theme={theme} label={startLabel} icon="Play" variant={item.kind === "prompt" ? "secondary" : "primary"} tone={item.kind === "prompt" ? "info" : undefined} grow={grow} busy={busy} disabled={startBlocked} onPress={() => actions.start(item)} />;
  const copy = <Button key="copy" theme={theme} label={t("detail.copy")} icon="Copy" variant={item.kind === "prompt" && !trashed ? "primary" : "secondary"} grow={grow} onPress={() => actions.copy(item)} />;
  const edit = <Button key="edit" theme={theme} label={t("detail.edit")} icon="Pencil" grow={grow} disabled={busy} onPress={() => actions.edit(item)} />;
  const choose = onChooseAgent ? <Button key="choose" theme={theme} label={t("detail.chooseAgent")} icon="Settings2" grow={grow} disabled={busy} onPress={onChooseAgent} /> : null;
  const session = openSession ? <Button key="session" theme={theme} label={t("detailUi.openSession")} icon="ArrowUpRight" variant="primary" grow={grow} onPress={openSession} /> : null;
  const wake = <Button key="wake" theme={theme} label={t("detailUi.wake")} icon="RotateCcw" variant={session ? "secondary" : "primary"} grow={grow} busy={busy} disabled={startBlocked} onPress={() => actions.start(item)} />;
  const reopen = <Button key="reopen" theme={theme} label={t("detailUi.reopen")} icon="RotateCcw" variant="primary" grow={grow} busy={busy} onPress={() => actions.status(item, "todo")} />;
  const remove = <Button key="remove" theme={theme} label={t("detail.delete")} icon="Trash2" tone="danger" grow={grow} disabled={busy} onPress={() => actions.remove(item)} />;
  const queuedButton = <Button key="queued" theme={theme} label={queuedPosition ? t("detailUi.queuedPosition", { position: queuedPosition }) : t("detailUi.queued")} icon="Clock" variant="primary" grow={grow} disabled onPress={() => undefined} />;
  const cancelButton = queuedLaunchId ? <Button key="cancel-queued" theme={theme} label={t("detailUi.cancelQueued")} icon="X" grow={grow} busy={cancelling} disabled={busy} onPress={() => void cancelQueued()} /> : null;

  let primaryRow: (ReactElement | null)[];
  if (trashed) primaryRow = [<Button key="restore" theme={theme} label={t("detail.restore")} icon="RotateCcw" variant="primary" grow={grow} busy={busy} onPress={() => actions.restore(item)} />, copy];
  else if (item.kind !== "task") primaryRow = [copy, choose, start, edit];
  else if (item.status === "done") primaryRow = [reopen, session, copy, edit];
  else if (isQueued) primaryRow = [queuedButton, cancelButton, edit];
  else if (isRunning) primaryRow = [session ?? wake, edit, copy];
  else if (needImplement) primaryRow = [start, session, edit, copy];
  else if (waiting) primaryRow = [session ?? wake, edit, copy];
  else if (failed) primaryRow = [wake, session, edit, copy];
  else if (phase) primaryRow = [session ?? wake, copy, edit];
  else primaryRow = [start, choose, edit, copy];
  primaryRow = primaryRow.filter(button =>
    button !== null && !(hideStart && (button.key === "start" || button.key === "choose" || button.key === "wake" || button.key === "queued" || button.key === "cancel-queued" || button.key === "reopen")) && !(hideEdit && button.key === "edit"));
  // The phone has its own sticky primary bar and header pencil; an inline row would only leave copy and push the body down.
  const inlineActions = !(compact && hideStart && hideEdit && !trashed);

  const card: object = { gap: space.md, padding: space.md, borderRadius: radius.md, borderWidth: hairline, borderColor: colors.border, backgroundColor: colors.surface1 };
  const [primaryButton, ...secondaryButtons] = primaryRow.filter((button): button is ReactElement => button !== null);

  return <View style={{ gap: space.lg }}>
    <View style={{ gap: space.sm }}>
      <View style={{ gap: space.xs }}>
        <Text selectable style={{ color: colors.foreground, fontSize: fontSize.heading, lineHeight: 25, fontWeight: "600" }}>{item.title}</Text>
        <NoteMeta theme={theme} item={item} project={project} />
        {parentChain.length || parentMissing ? <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.xs }}>
          {parentMore ? <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.small }}>…</Text> : null}
          {[...parentChain].reverse().map((parent, index) => <View key={parent.id} style={{ flexDirection: "row", alignItems: "center", gap: space.xs }}>
            {index > 0 ? <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.small }}>›</Text> : null}
            {parent.deletedAt !== null ? <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.small }}>{t("detail.parentTrash")}</Text>
              : <Pressable accessibilityRole="button" accessibilityLabel={t("detail.parentTask", { title: parent.title })} onPress={() => onOpenItem?.(parent)}>
                <Text numberOfLines={1} style={{ color: colors.accent, fontSize: fontSize.small }}>{parent.title}</Text>
              </Pressable>}
          </View>)}
          {parentMissing ? <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.small }}>{t("detail.parentTrash")}</Text> : null}
        </View> : null}
        {!trashed ? <DesignLine theme={theme} status={design} onOpen={onOpenDesign} /> : null}
      </View>
      {item.kind === "task" && !trashed ? <StatusSegmented theme={theme} value={item.status} onChange={status => { if (status !== item.status && !busy) actions.status(item, status); }} /> : null}
      {!trashed && item.kind === "task" && waiting ? <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs }}>
        <Chip theme={theme} label={t("detailUi.waitingConfirm")} tone="warning" selected onPress={() => undefined} />
        <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>{t("detailUi.waitingHint")}</Text>
      </View> : null}
      {!trashed && failed && primary?.error ? <Banner theme={theme} tone="danger" message={primary.error} /> : null}
      {blockers.length ? <Banner theme={theme} tone="warning" message={blockers[0]!.message}
        action={onOpenSettings ? { label: t("detailUi.goSettings"), onPress: onOpenSettings } : undefined} /> : null}
      {actionError ? <Banner theme={theme} tone="danger" message={actionError} onDismiss={() => setActionError(null)} /> : null}
      {inlineActions && !primaryFooter ? <View style={{ gap: space.sm }}>
        {primaryButton ? <View style={{ flexDirection: "row" }}>{cloneElement(primaryButton as ReactElement<{ grow?: boolean; variant?: string }>, { grow: true })}</View> : null}
        {secondaryButtons.length ? <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.xs + 2 }}>
          {secondaryButtons.map(button => cloneElement(button as ReactElement<{ size?: "sm"; grow?: boolean; variant?: string }>, { size: "sm", grow: false, variant: "secondary" }))}
        </View> : null}
      </View> : null}
    </View>
    <View style={{ gap: space.sm }}>
      {item.body ? <NoteBody theme={theme} body={item.body} hostId={hostId} onOpenImage={setImagePreview} />
        : <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.small }}>{t("detail.noBody")}</Text>}
      <NoteFiles theme={theme} body={item.body} hostId={hostId} />
    </View>
    {item.kind === "task" && !trashed ? <View style={card}>
      <TaskPages theme={theme} hostId={hostId} item={item} launches={launches} design={design} onOpenDesign={onOpenDesign ? () => onOpenDesign() : undefined}
        onOpenSession={onOpenSession ?? launches?.open} pages={spacePages} config={workflows.data?.config} />
      <Divider theme={theme} />
      <SpaceSection theme={theme} space={spaceInfo} concurrent={concurrent} onOpenSpace={onOpenSpace} />
    </View> : null}
    {!trashed ? <View testID="detail-properties" style={card}>
      {item.kind === "task" ? <>
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, flexWrap: "wrap" }}>
          <Icon name="FolderTree" size={14} color={colors.foregroundMuted} />
          <Text numberOfLines={1} style={{ flexGrow: 1, flexShrink: 1, minWidth: 0, color: colors.foreground, fontSize: fontSize.small }}>
            {poolName ?? t("board.unnamedProject")}{" / "}{moduleName ?? t("checklist.ungrouped")}
          </Text>
          {onFiling ? <Button theme={theme} label={t("detail.move")} icon="FolderInput" size="sm" variant="ghost" disabled={busy} onPress={() => setFilingOpen(value => !value)} /> : null}
        </View>
        {filingOpen && onFiling ? <View style={{ gap: 2, padding: space.xs, borderRadius: radius.sm, borderWidth: hairline, borderColor: colors.border, backgroundColor: colors.surface0 }}>
          {pools?.map(pool => <View key={pool.id} style={{ gap: 1 }}>
            <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: "600", paddingHorizontal: space.sm, paddingTop: space.xs }}>{pool.name}</Text>
            <Pressable accessibilityRole="button" accessibilityLabel={`${pool.name} · ${t("checklist.ungrouped")}`} onPress={() => { onFiling(pool.id, null); setFilingOpen(false); }}
              style={{ paddingVertical: space.xs + 2, paddingHorizontal: space.sm, borderRadius: radius.sm, backgroundColor: !moduleName && item.poolId === pool.id ? toneColor(theme, "info", "soft") : "transparent" }}>
              <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.small }}>{t("checklist.ungrouped")}</Text>
            </Pressable>
            {modules?.filter(module => module.poolId === pool.id).map(module => <Pressable key={module.id} accessibilityRole="button" accessibilityLabel={`${pool.name} · ${module.name}`} onPress={() => { onFiling(pool.id, module.id); setFilingOpen(false); }}
              style={{ paddingVertical: space.xs + 2, paddingHorizontal: space.sm, borderRadius: radius.sm, backgroundColor: module.id === item.moduleId ? toneColor(theme, "info", "soft") : "transparent" }}>
              <Text style={{ color: colors.foreground, fontSize: fontSize.small }}>{module.name}</Text>
            </Pressable>)}
          </View>)}
        </View> : null}
        <View style={{ gap: space.xs }}>
          <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: "500" }}>{t("detailUi.workType")}</Text>
          <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.xs + 2 }}>
            {WORK_TYPES.map(type => <Chip key={type} theme={theme} label={WORK_TYPE_LABELS[type]} selected={workTypeOf(item) === type}
              tone={WORK_TYPE_TONES[type]} onPress={() => { if (!busy && workTypeOf(item) !== type) actions.update(item, { workType: type }); }} />)}
          </View>
        </View>
      </> : null}
      <View style={{ flexDirection: "row", flexWrap: "wrap", columnGap: space.xl, rowGap: space.sm }}>
        <View style={{ gap: space.xs }}>
          <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: "500" }}>{t("detail.due")}</Text>
          {item.due ? <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs + 2 }}>
            <DueBadge theme={theme} item={item} />
            <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.small, fontVariant: ["tabular-nums"] }}>{shortDay(item.due)}</Text>
          </View> : <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.small }}>{t("detail.dueNone")}</Text>}
        </View>
        <View style={{ gap: space.xs, flexShrink: 1, minWidth: 0 }}>
          <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: "500" }}>{t("detail.tags")}</Text>
          {item.tags?.length ? <TagChips theme={theme} tags={item.tags} max={12} /> : <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.small }}>{t("detail.tagsNone")}</Text>}
        </View>
      </View>
      {item.kind === "task" && onCreateChild ? <View style={{ gap: space.sm }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
          <Icon name="Layers" size={14} color={colors.foregroundMuted} />
          <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: "500" }}>{t("detail.children")}{children.length ? ` ${children.length}` : ""}</Text>
          <Spacer />
          <Button theme={theme} label={t("detail.newChild")} icon="Plus" size="sm" variant="ghost" disabled={busy} onPress={onCreateChild} />
        </View>
        {children.some(child => child.status !== "done") ? <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.small }}>
          {t("detail.childPending", { count: children.filter(child => child.status !== "done").length })}
        </Text> : null}
        {children.map(child => <Pressable key={child.id} accessibilityRole="button" accessibilityLabel={t("editor.childOf", { title: child.title })} onPress={() => onOpenItem?.(child)}
          style={{ flexDirection: "row", alignItems: "center", gap: space.sm, minHeight: 32, paddingHorizontal: space.sm, borderRadius: radius.sm, backgroundColor: colors.surface2 }}>
          <StatusGlyph theme={theme} status={child.status} size={12} />
          <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, color: child.status === "done" ? colors.foregroundMuted : colors.foreground, fontSize: fontSize.small }}>{child.title}</Text>
        </Pressable>)}
      </View> : null}
      <Divider theme={theme} />
      <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.xs + 2 }}>
        {compact && hideStart && hideEdit ? <Chip theme={theme} icon="Copy" label={t("detail.copy")} onPress={() => actions.copy(item)} /> : null}
        <Chip theme={theme} icon="Pin" label={item.pinned ? t("detail.pinned") : t("detail.pin")} selected={item.pinned} tone={item.pinned ? MARK_HUES.pinned : undefined} onPress={() => { if (!busy) actions.update(item, { pinned: !item.pinned }); }} />
        <Chip theme={theme} icon="Flag" label={high ? t("detail.priority") : t("detail.markPriority")} selected={high} tone={high ? MARK_HUES.high : undefined} onPress={() => { if (!busy) actions.update(item, { priority: high ? "normal" : "high" }); }} />
        {quick && item.kind === "prompt" ? <Chip theme={theme} icon="Zap" label={quick.on ? t("detail.quickOn") : t("detail.quickOff")} selected={quick.on} tone={quick.on ? "violet" : undefined} onPress={() => { if (!busy) quick.toggle(); }} /> : null}
        <Spacer />
        <IconButton theme={theme} icon="Trash2" label={t("detail.delete")} tone="danger" disabled={busy} onPress={() => actions.remove(item)} />
      </View>
    </View> : null}
    {quick?.on && item.kind === "prompt" && !trashed ? <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, lineHeight: 17 }}>{quick.template ? t("detail.quickTemplateHint") : t("detail.quickHint")}</Text> : null}
    {trashed && onPurge ? <Button theme={theme} label={t("detail.purge")} icon="Trash2" tone="danger" disabled={busy} onPress={onPurge} /> : null}
    {item.historyCount ? <View style={{ gap: space.sm }}>
      <Button theme={theme} label={historyOpen ? t("detail.collapseHistory") : t("detail.historySummary", { count: item.historyCount })} icon="History" onPress={() => setHistoryOpen(value => !value)} />
      {historyOpen ? <>
        {history.isPending ? <Text style={{ color: colors.foregroundMuted }}>{t("detail.loadingHistory")}</Text> : null}
        {history.isError ? <Banner theme={theme} tone="danger" message={history.error.message} action={{ label: t("detail.retry"), onPress: () => void history.refetch() }} /> : null}
        {history.data?.missing ? <View style={{ gap: space.sm }}>
          <Banner theme={theme} tone="warning" message={t("detail.missingHistory", { count: history.data.missingCount })} />
          {onRepairHistory ? repairRevision === null ? <Button theme={theme} label={t("detail.discardMissing")} icon="History" tone="warning" disabled={busy} onPress={() => setRepairRevision(history.data!.itemRevision)} />
            : <View style={{ gap: space.sm }}>
              <Banner theme={theme} tone="warning" message={t("detail.discardWarning")} />
              <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.sm }}>
                <Button theme={theme} label={t("detail.cancelDiscard")} disabled={busy} onPress={() => setRepairRevision(null)} />
                <Button theme={theme} label={t("detail.confirmDiscard")} tone="warning" busy={busy} onPress={() => { void onRepairHistory(repairRevision).then(done => { if (done) setRepairRevision(null); }); }} />
              </View>
            </View> : null}
        </View> : null}
        <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.small }}>{t("detail.restoreHint")}</Text>
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.sm }}>{[...versions].reverse().map(version => <Chip key={version.revision} theme={theme} tone="violet" selected={previewRevision === version.revision}
          label={t("detail.revision", { revision: version.revision })} onPress={() => setPreviewRevision(version.revision)} />)}</View>
        {preview ? <View style={{ padding: space.md, gap: space.sm, borderWidth: 1, borderColor: toneColor(theme, "violet", "line"), borderRadius: 12 }}>
          <Text style={{ color: colors.foreground, fontSize: fontSize.body, fontWeight: "600" }}>{preview.title}</Text>
          <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.small }}>{new Date(preview.updatedAt).toLocaleString(currentLanguage())}</Text>
          <Text selectable style={{ color: colors.foreground, fontSize: fontSize.content }}>{preview.body || t("detail.noBody")}</Text>
          {!trashed && onRestoreVersion ? <Button theme={theme} label={t("detail.restoreRevision", { revision: preview.revision })} icon="RotateCcw" tone="success" busy={busy} disabled={history.data?.missing} onPress={() => onRestoreVersion(preview.revision)} /> : null}
        </View> : null}
      </> : null}
    </View> : null}
    {/* 启动记录: kept for older bound workspaces and retries; the primary surface is 本任务的页面 above. */}
    {launches ? <LaunchHistory theme={theme} links={launches} itemId={item.id} hostId={hostId} onNewSession={() => actions.start(item)} onBind={trashed ? undefined : onBindWorkspace} onUnbind={trashed ? undefined : onUnbindWorkspace} /> : null}
    <Modal title={imagePreview ? t("detail.imageOpen") : ""} open={imagePreview !== null} onOpenChange={open => { if (!open) setImagePreview(null); }}>
      <Modal.Content contentContainerStyle={{ padding: space.md, gap: space.md }}>
        {imagePreview ? <MediaPicture image={imagePreview} /> : null}
        <Button theme={theme} label={t("detail.imageClose")} onPress={() => setImagePreview(null)} />
      </Modal.Content>
    </Modal>
  </View>;
}
