import type { PluginTheme } from "@getpaseo/plugin";
import { Icon, useToast } from "@getpaseo/plugin/client/ui";
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { Pressable, Text, TextInput, View } from "react-native";
import type { BoardItem } from "../../shared/board";
import type { ArtboardLayout } from "../../shared/canvas/design";
import { backdropColor, elevationStyle, fontSize, radius, SingleLineText, space, toneColor } from "../kit";
import { isWeb } from "../platform/capabilities";
import { KEY_SCOPE_PRIORITY, useKeyScope } from "../platform/key-scope";
import { queryKeys, usePluginQueryClient } from "../queries/keys";
import { canvasReadDashboardRpc, canvasReadPoolsRpc, canvasUpdateDesignMetaRpc, invalidateCanvasMetaQueries } from "./desktop-meta-rpc";
import { WEB_SCROLL_Y } from "./shared-views";
import { describeError, type CallRpc } from "./types";
import type { WorkflowTranslate } from "./use-design-workflow";

type PoolLite = { id: string; name: string };

function DesktopModalFrame({
  theme,
  t,
  testID,
  backdropTestID,
  submitTestID,
  width,
  maxHeight,
  icon,
  title,
  error,
  busy,
  submitDisabled,
  submitLabel,
  onClose,
  onSubmit,
  children,
}: {
  theme: PluginTheme;
  t: WorkflowTranslate;
  testID: string;
  backdropTestID: string;
  submitTestID: string;
  width: number;
  maxHeight?: "82%";
  icon: string;
  title: string;
  error: string | null;
  busy: boolean;
  submitDisabled: boolean;
  submitLabel: string;
  onClose(): void;
  onSubmit(): void;
  children: ReactNode;
}) {
  const { colors } = theme;
  const muted = colors.foregroundMuted;
  const accentText = toneColor(theme, "accent", "text");
  const danger = colors.statusDanger ?? accentText;
  const btn = { minHeight: 34, paddingHorizontal: space.md, justifyContent: "center" as const, borderRadius: radius.md };
  useKeyScope(KEY_SCOPE_PRIORITY.CONFIRM, (event) => {
    if (event.key !== "Escape") return false;
    event.preventDefault();
    event.stopPropagation();
    if (!busy) onClose();
    return true;
  }, true);
  return (
    <View
      testID={testID}
      style={{
        position: (isWeb() ? "fixed" : "absolute") as never,
        top: 0, right: 0, bottom: 0, left: 0, zIndex: 135,
        alignItems: "center", justifyContent: "center", padding: space.lg,
        backgroundColor: backdropColor(theme),
      }}
    >
      <Pressable testID={backdropTestID} accessibilityRole="button" accessibilityLabel={t("close")}
        onPress={() => { if (!busy) onClose(); }}
        style={{ position: "absolute" as never, top: 0, right: 0, bottom: 0, left: 0 }}
      />
      <View
        style={[
          {
            width, maxWidth: "94%", ...(maxHeight ? { maxHeight } : {}),
            padding: space.lg, gap: space.md, borderRadius: radius.lg,
            borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface1,
          },
          elevationStyle("lg", theme),
        ]}
      >
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: space.sm }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
            <Icon name={icon} size={16} color={accentText} />
            <Text style={{ color: colors.foreground, fontSize: fontSize.title, fontWeight: "600" }}>{title}</Text>
          </View>
          <Pressable accessibilityRole="button" accessibilityLabel={t("close")} disabled={busy} onPress={onClose}
            style={{ width: 28, height: 28, alignItems: "center", justifyContent: "center", borderRadius: radius.sm }}>
            <Icon name="X" size={15} color={muted} />
          </Pressable>
        </View>
        {error ? <Text style={{ color: danger, fontSize: fontSize.meta }}>{error}</Text> : null}
        {children}
        <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: space.sm, paddingTop: space.xs }}>
          <Pressable accessibilityRole="button" accessibilityLabel={t("cancel")} disabled={busy} onPress={onClose}
            style={{ ...btn, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface0 }}>
            <SingleLineText style={{ color: colors.foreground, fontSize: fontSize.small, fontWeight: "500" }}>{t("cancel")}</SingleLineText>
          </Pressable>
          <Pressable testID={submitTestID} accessibilityRole="button" accessibilityLabel={submitLabel} disabled={busy || submitDisabled} onPress={onSubmit}
            style={{ ...btn, paddingHorizontal: space.md + 2, backgroundColor: colors.accent, opacity: busy || submitDisabled ? 0.5 : 1 }}>
            <SingleLineText style={{ color: colors.accentForeground, fontSize: fontSize.small, fontWeight: "600" }}>
              {busy ? t("loading") : submitLabel}
            </SingleLineText>
          </Pressable>
        </View>
      </View>
    </View>
  );
}

export interface DesktopAddArtboardModalProps {
  theme: PluginTheme;
  t: WorkflowTranslate;
  open: boolean;
  busy: boolean;
  onClose(): void;
  onSubmit(input: { title: string; layout: ArtboardLayout }): Promise<void>;
}

/** Lightweight modal for manually appending an editable HTML artboard without AI. */
export function DesktopAddArtboardModal({ theme, t, open, busy, onClose, onSubmit }: DesktopAddArtboardModalProps) {
  const [title, setTitle] = useState("");
  const [layout, setLayout] = useState<ArtboardLayout>("flow");
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setTitle("");
    setLayout("flow");
    setError(null);
  }, [open]);

  if (!open) return null;

  const { colors } = theme;
  const muted = colors.foregroundMuted;
  const accentText = toneColor(theme, "accent", "text");
  const accentSoft = toneColor(theme, "accent", "soft");
  const accentLine = toneColor(theme, "accent", "line");

  const layoutOptions: Array<{ id: ArtboardLayout; label: string }> = [
    { id: "flow", label: `${t("demoDesktop")} · ${t("viewportDesktop")}` },
    { id: "diagram", label: `${t("modeBoardShort")} · 1200` },
    { id: "fixed", label: t("demoMobile") },
  ];

  const handleSubmit = () => {
    const clean = title.trim();
    if (!clean || busy) return;
    setError(null);
    void onSubmit({ title: clean, layout }).catch((failure) => setError(describeError(failure)));
  };

  return (
    <DesktopModalFrame
      theme={theme}
      t={t}
      testID="desktop-add-artboard-modal"
      backdropTestID="add-artboard-backdrop"
      submitTestID="add-artboard-submit"
      width={420}
      icon="PlusSquare"
      title={t("addArtboardAction")}
      error={error}
      busy={busy}
      submitDisabled={!title.trim()}
      submitLabel={t("addArtboardAction")}
      onClose={onClose}
      onSubmit={handleSubmit}
    >
      <TextInput
        testID="add-artboard-title-input"
        accessibilityLabel={t("addArtboardTitlePlaceholder")}
        placeholder={t("addArtboardTitlePlaceholder")}
        placeholderTextColor={muted}
        value={title}
        editable={!busy}
        autoFocus
        onChangeText={setTitle}
        onSubmitEditing={handleSubmit}
        style={{ minHeight: 38, paddingHorizontal: space.md, borderRadius: radius.md, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface0, color: colors.foreground, fontSize: fontSize.body }}
      />
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.xs }}>
        {layoutOptions.map((opt) => {
          const selected = layout === opt.id;
          return (
            <Pressable key={opt.id} testID={`add-artboard-layout-${opt.id}`} accessibilityRole="button" accessibilityLabel={opt.label}
              accessibilityState={{ selected }} disabled={busy} onPress={() => setLayout(opt.id)}
              style={{ flexShrink: 0, minHeight: 30, paddingHorizontal: space.sm + 2, justifyContent: "center", borderRadius: radius.full, borderWidth: 1, borderColor: selected ? accentLine : colors.border, backgroundColor: selected ? accentSoft : colors.surface0 }}>
              <SingleLineText style={{ color: selected ? accentText : colors.foreground, fontSize: fontSize.meta, fontWeight: selected ? "600" : "500" }}>{opt.label}</SingleLineText>
            </Pressable>
          );
        })}
      </View>
    </DesktopModalFrame>
  );
}

export interface DesktopMetaLinksSavedPayload {
  poolId: string | null;
  poolName: string | null;
  taskIds: string[];
  taskLabels: string[];
}

export interface DesktopMetaLinksModalProps {
  theme: PluginTheme;
  t: WorkflowTranslate;
  hostId: string;
  designKey: string;
  slug: string;
  open: boolean;
  currentPoolId: string | null;
  currentTaskIds: readonly string[];
  callRpc: CallRpc;
  onClose(): void;
  onSaved(payload: DesktopMetaLinksSavedPayload): void;
}

function extractActiveTasks(dashboard: unknown): BoardItem[] {
  if (!dashboard || typeof dashboard !== "object" || !("boards" in dashboard) || !Array.isArray(dashboard.boards)) return [];
  const list: BoardItem[] = [];
  for (const board of dashboard.boards) {
    if (!board || typeof board !== "object" || !("items" in board) || !Array.isArray(board.items)) continue;
    for (const raw of board.items) {
      if (!raw || typeof raw !== "object") continue;
      const item = raw as Partial<BoardItem>;
      if (typeof item.id !== "string" || typeof item.title !== "string" || item.deletedAt != null || item.kind === "prompt") continue;
      list.push(item as BoardItem);
    }
  }
  return list.sort((a, b) => (b.updatedAt ?? "").localeCompare(a.updatedAt ?? ""));
}

/** Modal inside the design canvas for managing project ownership (`poolId`) and M:N linked tasks (`taskIds[]`). */
export function DesktopMetaLinksModal({
  theme, t, hostId, designKey, slug, open, currentPoolId, currentTaskIds, callRpc, onClose, onSaved,
}: DesktopMetaLinksModalProps) {
  const queryClient = usePluginQueryClient();
  const toast = useToast();
  const [pools, setPools] = useState<PoolLite[]>([]);
  const [tasks, setTasks] = useState<BoardItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [draftPoolId, setDraftPoolId] = useState<string | null>(currentPoolId);
  const [draftTaskIds, setDraftTaskIds] = useState<string[]>([...currentTaskIds]);
  const [taskQuery, setTaskQuery] = useState("");

  useEffect(() => {
    if (!open) return;
    setDraftPoolId(currentPoolId);
    setDraftTaskIds([...currentTaskIds]);
    setTaskQuery("");
    setError(null);
    let alive = true;
    setLoading(true);
    const cachedTax = queryClient.getQueryData<{ pools?: PoolLite[] }>(queryKeys.taxonomy(hostId));
    const cachedTasks = extractActiveTasks(queryClient.getQueryData<unknown>(queryKeys.dashboard(hostId)));
    if (cachedTax?.pools) setPools(cachedTax.pools);
    if (cachedTasks.length > 0) setTasks(cachedTasks);
    Promise.all([
      callRpc(canvasReadPoolsRpc, {}).catch(() => null),
      callRpc(canvasReadDashboardRpc, {}).catch(() => null),
    ]).then(([taxRes, dashRes]) => {
      if (!alive) return;
      if (taxRes && typeof taxRes === "object" && "pools" in taxRes && Array.isArray((taxRes as { pools?: PoolLite[] }).pools)) {
        setPools((taxRes as { pools: PoolLite[] }).pools);
      }
      const nextTasks = extractActiveTasks(dashRes);
      if (nextTasks.length > 0 || !cachedTasks.length) setTasks(nextTasks);
    }).finally(() => {
      if (alive) setLoading(false);
    });
    return () => { alive = false; };
  }, [callRpc, currentPoolId, currentTaskIds, hostId, open, queryClient]);

  const filteredTasks = useMemo(() => {
    const q = taskQuery.trim().toLowerCase();
    return q ? tasks.filter((item) => item.title.toLowerCase().includes(q)) : tasks;
  }, [taskQuery, tasks]);

  if (!open) return null;

  const { colors } = theme;
  const muted = colors.foregroundMuted;
  const accentText = toneColor(theme, "accent", "text");
  const accentMark = toneColor(theme, "accent", "mark");
  const accentSoft = toneColor(theme, "accent", "soft");
  const accentLine = toneColor(theme, "accent", "line");

  const toggleTask = (id: string) =>
    setDraftTaskIds((prev) => (prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id]));

  const handleSave = () => {
    if (saving) return;
    setSaving(true);
    setError(null);
    void callRpc(canvasUpdateDesignMetaRpc, {
      key: designKey,
      slug,
      poolId: draftPoolId,
      taskIds: draftTaskIds,
      noteId: draftTaskIds[0] ?? null,
    })
      .then(() => invalidateCanvasMetaQueries(queryClient, hostId, true))
      .then(() => {
        const poolName = draftPoolId ? (pools.find((p) => p.id === draftPoolId)?.name ?? null) : null;
        const taskTitleById = new Map(tasks.map((item) => [item.id, item.title]));
        toast?.show(t("metaLinksSaved"), { variant: "success" });
        onSaved({ poolId: draftPoolId, poolName, taskIds: draftTaskIds, taskLabels: draftTaskIds.map((id) => taskTitleById.get(id) ?? id) });
        onClose();
      })
      .catch((failure) => setError(t("actionFailed", { error: describeError(failure) })))
      .finally(() => setSaving(false));
  };

  const poolItems: Array<{ id: string | null; label: string; testID: string }> = [
    { id: null, label: t("metaUnassigned"), testID: "meta-links-pool-none" },
    ...pools.map((p) => ({ id: p.id, label: p.name, testID: `meta-links-pool-${p.id}` })),
  ];
  const taskRows: Array<{ id: string | null; label: string; testID: string; picked: boolean }> = [
    { id: null, label: t("metaNoTasks"), testID: "meta-links-task-none", picked: draftTaskIds.length === 0 },
    ...filteredTasks.map((item) => ({ id: item.id, label: item.title, testID: `meta-links-task-${item.id}`, picked: draftTaskIds.includes(item.id) })),
  ];

  return (
    <DesktopModalFrame
      theme={theme}
      t={t}
      testID="desktop-meta-links-modal"
      backdropTestID="meta-links-backdrop"
      submitTestID="meta-links-save-btn"
      width={500}
      maxHeight="82%"
      icon="Link"
      title={t("metaLinksTitle")}
      error={error}
      busy={saving}
      submitDisabled={false}
      submitLabel={t("save")}
      onClose={onClose}
      onSubmit={handleSave}
    >
      <View style={{ flexShrink: 1, minHeight: 0, gap: space.md, ...WEB_SCROLL_Y }}>
        <View style={{ gap: space.xs }}>
          <Text style={{ color: muted, fontSize: fontSize.meta, fontWeight: "600" }}>{t("metaProjectLabel")}</Text>
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.xs }}>
            {poolItems.map((item) => {
              const selected = draftPoolId === item.id;
              return (
                <Pressable key={item.testID} testID={item.testID} accessibilityRole="button" accessibilityLabel={item.label}
                  accessibilityState={{ selected }} disabled={saving} onPress={() => setDraftPoolId(item.id)}
                  style={{ minHeight: 30, paddingHorizontal: space.sm + 2, justifyContent: "center", borderRadius: radius.full, borderWidth: 1, borderColor: selected ? accentLine : colors.border, backgroundColor: selected ? accentSoft : colors.surface0 }}>
                  <SingleLineText style={{ color: selected ? accentText : colors.foreground, fontSize: fontSize.meta, fontWeight: selected ? "600" : "500" }}>{item.label}</SingleLineText>
                </Pressable>
              );
            })}
          </View>
        </View>
        <View style={{ gap: space.xs }}>
          <Text style={{ color: muted, fontSize: fontSize.meta, fontWeight: "600" }}>{t("metaTasksLabel")}</Text>
          {tasks.length > 5 ? (
            <TextInput testID="meta-links-task-search" accessibilityLabel={t("sidebarSearchPlaceholder")}
              placeholder={t("sidebarSearchPlaceholder")} placeholderTextColor={muted} value={taskQuery} onChangeText={setTaskQuery}
              style={{ minHeight: 34, paddingHorizontal: space.sm + 2, borderRadius: radius.md, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface0, color: colors.foreground, fontSize: fontSize.small }}
            />
          ) : null}
          {loading && tasks.length === 0 ? <Text style={{ color: muted, fontSize: fontSize.meta }}>{t("loading")}</Text> : null}
          {taskRows.map((row) => (
            <Pressable key={row.testID} testID={row.testID} accessibilityRole="button" accessibilityLabel={row.label}
              accessibilityState={{ selected: row.picked }} disabled={saving}
              onPress={() => (row.id === null ? setDraftTaskIds([]) : toggleTask(row.id))}
              style={{ flexDirection: "row", alignItems: "center", gap: space.sm, minHeight: 36, paddingHorizontal: space.sm + 2, borderRadius: radius.md, borderWidth: 1, borderColor: row.picked ? accentLine : colors.border, backgroundColor: row.picked ? accentSoft : colors.surface0 }}>
              <Icon name={row.picked ? "CheckSquare" : "Square"} size={14} color={row.picked ? accentMark : muted} />
              <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, color: colors.foreground, fontSize: fontSize.small }}>{row.label}</Text>
            </Pressable>
          ))}
        </View>
      </View>
    </DesktopModalFrame>
  );
}
