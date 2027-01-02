import type { PluginTheme } from "@getpaseo/plugin";
import { Icon, useToast } from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ActivityIndicator, Pressable, Text, TextInput, View } from "react-native";
import type { BoardItem } from "../../shared/board";
import type { ArtboardLayout } from "../../shared/canvas/design";
import type { ArtboardView } from "../../shared/canvas/rpc";
import { backdropColor, elevationStyle, fontSize, radius, SingleLineText, space, toneColor } from "../kit";
import { isWeb } from "../platform/capabilities";
import { KEY_SCOPE_PRIORITY, useKeyScope } from "../platform/key-scope";
import { queryKeys, usePluginQueryClient } from "../queries/keys";
import { canvasReadDashboardRpc, canvasReadPoolsRpc, canvasUpdateDesignMetaRpc, invalidateCanvasMetaQueries, readCachedDashboard } from "./desktop-meta-rpc";
import { WEB_SCROLL_Y } from "./shared-views";
import { describeError, type CallRpc } from "./types";
import type { WorkflowTranslate } from "./use-design-workflow";

type PoolLite = { id: string; name: string };

export function DesktopModalFrame({
  theme,
  t,
  frameTestID,
  backdropTestID,
  submitTestID,
  width,
  maxHeight,
  zIndex = 135,
  icon,
  title,
  error,
  busy,
  submitDisabled,
  submitLabel,
  submitTone = "accent",
  footerLeft,
  onClose,
  onSubmit,
  children,
}: {
  theme: PluginTheme;
  t: WorkflowTranslate;
  frameTestID: string;
  backdropTestID: string;
  submitTestID: string;
  width: number;
  maxHeight?: "82%";
  zIndex?: number;
  icon: string;
  title: string;
  error: string | null;
  busy: boolean;
  submitDisabled: boolean;
  submitLabel: string;
  submitTone?: "accent" | "danger";
  footerLeft?: ReactNode;
  onClose(): void;
  onSubmit(): void;
  children: ReactNode;
}) {
  const { colors } = theme;
  const muted = colors.foregroundMuted;
  const accentText = toneColor(theme, "accent", "text");
  const danger = colors.statusDanger ?? toneColor(theme, "danger", "mark");
  const isDanger = submitTone === "danger";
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
      testID={frameTestID}
      style={{
        position: (isWeb() ? "fixed" : "absolute") as never,
        top: 0, right: 0, bottom: 0, left: 0, zIndex,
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
            <Icon name={icon} size={16} color={isDanger ? danger : accentText} />
            <Text style={{ color: colors.foreground, fontSize: fontSize.title, fontWeight: "600" }}>{title}</Text>
          </View>
          <Pressable accessibilityRole="button" accessibilityLabel={t("close")} disabled={busy} onPress={onClose}
            style={{ width: 28, height: 28, alignItems: "center", justifyContent: "center", borderRadius: radius.sm }}>
            <Icon name="X" size={15} color={muted} />
          </Pressable>
        </View>
        {error ? <Text style={{ color: danger, fontSize: fontSize.meta }}>{error}</Text> : null}
        {children}
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "flex-end", gap: space.sm, paddingTop: space.xs }}>
          {footerLeft ? <View style={{ marginRight: "auto" as never }}>{footerLeft}</View> : null}
          <Pressable accessibilityRole="button" accessibilityLabel={t("cancel")} disabled={busy} onPress={onClose}
            style={{ ...btn, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface0 }}>
            <SingleLineText style={{ color: colors.foreground, fontSize: fontSize.small, fontWeight: "500" }}>{t("cancel")}</SingleLineText>
          </Pressable>
          <Pressable testID={submitTestID} accessibilityRole="button" accessibilityLabel={submitLabel} disabled={busy || submitDisabled} onPress={onSubmit}
            style={{ ...btn, paddingHorizontal: space.md + 2, backgroundColor: isDanger ? danger : colors.accent, opacity: busy || submitDisabled ? 0.5 : 1 }}>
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
      frameTestID="desktop-add-artboard-modal"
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
  onBusyChange?: (busy: boolean) => void;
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
  theme, t, hostId, designKey, slug, open, currentPoolId, currentTaskIds, callRpc, onBusyChange, onClose, onSaved,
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
    onBusyChange?.(open && saving);
    return () => { onBusyChange?.(false); };
  }, [open, saving, onBusyChange]);

  const wasOpenRef = useRef(false);
  const latestInitialRef = useRef({ currentPoolId, currentTaskIds });
  latestInitialRef.current = { currentPoolId, currentTaskIds };

  useEffect(() => {
    if (!open) {
      wasOpenRef.current = false;
      return;
    }
    const opening = !wasOpenRef.current;
    wasOpenRef.current = true;
    if (!opening) return;
    setDraftPoolId(latestInitialRef.current.currentPoolId);
    setDraftTaskIds([...latestInitialRef.current.currentTaskIds]);
    setTaskQuery("");
    setError(null);
    let alive = true;
    setLoading(true);
    const cachedTax = queryClient.getQueryData<{ pools?: PoolLite[] }>(queryKeys.taxonomy(hostId));
    const cachedTasks = extractActiveTasks(readCachedDashboard(queryClient, hostId));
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
  }, [callRpc, hostId, open, queryClient]);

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
      frameTestID="desktop-meta-links-modal"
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

export interface EditableContentBlock {
  heading: string;
  body: string;
}

export interface ArtboardSourceResult {
  rawHtml: string;
  source: string;
  isBlocksTemplate: boolean;
}

export interface SaveArtboardContentPayload {
  artboardId: string;
  mode: "blocks" | "html";
  title?: string;
  subtitle?: string;
  blocks?: EditableContentBlock[];
  html?: string;
  expectedSource?: string;
  allowDestructiveOverwrite?: boolean;
}

function isUnimplementedSourceRpcError(error: unknown): boolean {
  const msg = describeError(error);
  return /^unexpected\s+project-notes\.canvas\./i.test(msg) || /unsupported rpc/i.test(msg);
}

function isArtboardConflictError(error: unknown): boolean {
  if (error && typeof error === "object") {
    const rec = error as { name?: unknown; code?: unknown; status?: unknown; statusCode?: unknown };
    if (rec.name === "ConflictError") return true;
    if (rec.status === 409 || rec.statusCode === 409 || rec.code === 409) return true;
    if (typeof rec.code === "string" && /conflict/i.test(rec.code)) return true;
  }
  const msg = describeError(error);
  return /\b409\b|conflict|changed on disk|out of date|stale source|已被修改|发生冲突|版本冲突/i.test(msg);
}

function detectFallbackBlocksTemplate(html: string | null | undefined): boolean {
  const raw = (html ?? "").trim();
  if (!raw) return true;
  const hasBlocksMarkers =
    /data-dc-id=["']board-blocks["']/i.test(raw)
    || /class=["'][^"']*\bblock-card\b[^"']*["']/i.test(raw)
    || /data-dc-id=["']board-header["']/i.test(raw);
  if (hasBlocksMarkers && !/<(?:script|svg|canvas|iframe|form|table)\b/i.test(raw)) {
    return true;
  }
  if (/<(?:script|style|svg|canvas|iframe|form|table|input|select|textarea|button|nav|video|audio)\b/i.test(raw)) {
    return false;
  }
  if (/\sstyle\s*=/i.test(raw) || /\son[a-z]+\s*=/i.test(raw)) {
    return false;
  }
  return true;
}

function decodeHtmlText(raw: string): string {
  return raw
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(?:p|div|li|h[1-6]|tr)>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
}

function extractEditableArtboardContent(
  fallbackTitle: string,
  html: string | null | undefined,
): { title: string; subtitle: string; blocks: EditableContentBlock[] } {
  const cleaned = (html ?? "")
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, "");
  const h1Match = /<h1\b[^>]*>([\s\S]*?)<\/h1>/i.exec(cleaned);
  const title = fallbackTitle.trim() || (h1Match ? decodeHtmlText(h1Match[1]!) : "");
  const subMatch =
    /<[^>]*data-dc-id=["'](?:board-subtitle|board-description|subtitle)["'][^>]*>([\s\S]*?)<\/[a-z0-9]+>/i.exec(cleaned)
    ?? /<h1\b[^>]*>[\s\S]*?<\/h1>\s*<p\b[^>]*>([\s\S]*?)<\/p>/i.exec(cleaned);
  const subtitle = subMatch ? decodeHtmlText(subMatch[1]!) : "";

  const blocks: EditableContentBlock[] = [];
  const sectionRe = /<(?:section|article)\b[^>]*>([\s\S]*?)<\/(?:section|article)>/gi;
  let match: RegExpExecArray | null;
  while ((match = sectionRe.exec(cleaned)) !== null && blocks.length < 16) {
    const inner = match[1]!;
    const headMatch = /<h[2-4]\b[^>]*>([\s\S]*?)<\/h[2-4]>/i.exec(inner);
    const heading = headMatch ? decodeHtmlText(headMatch[1]!) : "";
    const rest = headMatch ? inner.slice(headMatch.index + headMatch[0].length) : inner;
    const body = decodeHtmlText(rest);
    if (heading || body) blocks.push({ heading, body });
  }
  if (blocks.length === 0) {
    const headingRe = /<h[2-4]\b[^>]*>([\s\S]*?)<\/h[2-4]>([\s\S]*?)(?=<h[2-4]\b|$)/gi;
    while ((match = headingRe.exec(cleaned)) !== null && blocks.length < 16) {
      const heading = decodeHtmlText(match[1]!);
      const body = decodeHtmlText(match[2]!);
      if (heading || body) blocks.push({ heading, body });
    }
  }
  if (blocks.length === 0) {
    const bodyMatch = /<body\b[^>]*>([\s\S]*?)<\/body>/i.exec(cleaned);
    const rawText = decodeHtmlText(bodyMatch ? bodyMatch[1]! : cleaned)
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line && line !== title && line !== subtitle)
      .join("\n");
    blocks.push({ heading: "", body: rawText });
  }
  return { title, subtitle, blocks };
}

export interface DesktopEditContentModalProps {
  theme: PluginTheme;
  t: WorkflowTranslate;
  open: boolean;
  busy: boolean;
  actionBusy?: string | null;
  artboard: (Pick<ArtboardView, "id" | "title" | "html"> & { source?: string }) | null;
  loadSource?(artboardId: string): Promise<ArtboardSourceResult | null>;
  onClose(): void;
  onSubmit(input: SaveArtboardContentPayload): Promise<void>;
}

/** Lightweight modal for editing an artboard's structured blocks or raw HTML source without Figma bloat. */
export function DesktopEditContentModal({
  theme, t, open, busy, actionBusy = null, artboard, loadSource, onClose, onSubmit,
}: DesktopEditContentModalProps) {
  const [mode, setMode] = useState<"blocks" | "html">("blocks");
  const [title, setTitle] = useState("");
  const [subtitle, setSubtitle] = useState("");
  const [blocks, setBlocks] = useState<EditableContentBlock[]>([{ heading: "", body: "" }]);
  const [htmlDraft, setHtmlDraft] = useState("");
  const [expectedSource, setExpectedSource] = useState<string | null>(null);
  const [isBlocksTemplate, setIsBlocksTemplate] = useState(true);
  const [loadingSource, setLoadingSource] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [destructiveConfirmed, setDestructiveConfirmed] = useState(false);
  const [conflictError, setConflictError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const initializedBoardIdRef = useRef<string | null>(null);
  const loadSeqRef = useRef(0);
  const mountedRef = useRef(true);
  const loadSourceRef = useRef(loadSource);
  loadSourceRef.current = loadSource;

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  const applySourceSnapshot = useCallback((
    fallbackTitle: string,
    rawHtml: string,
    sourceHash: string | null,
    blocksTemplate: boolean,
  ) => {
    const extracted = extractEditableArtboardContent(fallbackTitle, rawHtml);
    setTitle(extracted.title);
    setSubtitle(extracted.subtitle);
    setBlocks(extracted.blocks);
    setHtmlDraft(rawHtml);
    setExpectedSource(sourceHash);
    setIsBlocksTemplate(blocksTemplate);
    setMode(blocksTemplate ? "blocks" : "html");
    setDestructiveConfirmed(false);
    setLoadError(null);
    setConflictError(null);
    setError(null);
  }, []);

  const fetchSource = useCallback((target: Pick<ArtboardView, "id" | "title" | "html"> & { source?: string }) => {
    const seq = ++loadSeqRef.current;
    setLoadError(null);
    setConflictError(null);
    setError(null);
    setDestructiveConfirmed(false);
    const loader = loadSourceRef.current;
    if (!loader) {
      setLoadingSource(false);
      applySourceSnapshot(target.title, target.html ?? "", target.source ?? null, detectFallbackBlocksTemplate(target.html));
      return;
    }
    setLoadingSource(true);
    let pending: Promise<ArtboardSourceResult | null>;
    try {
      pending = Promise.resolve(loader(target.id));
    } catch (syncFailure) {
      pending = Promise.reject(syncFailure);
    }
    void pending
      .then((res) => {
        if (!mountedRef.current || loadSeqRef.current !== seq) return;
        if (res) {
          applySourceSnapshot(target.title, res.rawHtml, res.source, res.isBlocksTemplate);
        } else {
          applySourceSnapshot(target.title, target.html ?? "", target.source ?? null, detectFallbackBlocksTemplate(target.html));
        }
        setLoadingSource(false);
      })
      .catch((failure) => {
        if (!mountedRef.current || loadSeqRef.current !== seq) return;
        if (isUnimplementedSourceRpcError(failure)) {
          applySourceSnapshot(target.title, target.html ?? "", target.source ?? null, detectFallbackBlocksTemplate(target.html));
        } else {
          setLoadError(t("editContentLoadFailed", { error: describeError(failure) }));
        }
        setLoadingSource(false);
      });
  }, [applySourceSnapshot, t]);

  useEffect(() => {
    if (!open || !artboard) {
      initializedBoardIdRef.current = null;
      loadSeqRef.current += 1;
      setLoadingSource(false);
      setLoadError(null);
      setConflictError(null);
      setError(null);
      setDestructiveConfirmed(false);
      return;
    }
    if (initializedBoardIdRef.current === artboard.id) return;
    initializedBoardIdRef.current = artboard.id;
    fetchSource(artboard);
  }, [open, artboard, fetchSource]);

  if (!open || !artboard) return null;

  const { colors } = theme;
  const muted = colors.foregroundMuted;
  const accentText = toneColor(theme, "accent", "text");
  const accentSoft = toneColor(theme, "accent", "soft");
  const accentLine = toneColor(theme, "accent", "line");
  const danger = colors.statusDanger ?? toneColor(theme, "danger", "mark");
  const dangerSoft = toneColor(theme, "danger", "soft");
  const dangerLine = toneColor(theme, "danger", "line");
  const dangerText = toneColor(theme, "danger", "text");
  const dangerMark = toneColor(theme, "danger", "mark");
  const warnSoft = toneColor(theme, "warning", "soft");
  const warnLine = toneColor(theme, "warning", "line");
  const warnText = toneColor(theme, "warning", "text");
  const warnMark = toneColor(theme, "warning", "mark");
  const inp = {
    minHeight: 34,
    paddingHorizontal: space.sm + 2,
    borderRadius: radius.md,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.surface0,
    color: colors.foreground,
    fontSize: fontSize.small,
  };
  const labelStyle = { color: muted, fontSize: fontSize.meta, fontWeight: "600" as const };
  const otherActionBusy = Boolean(actionBusy && actionBusy !== "save-artboard-content");
  const isDestructiveBlocksMode = !loadingSource && !loadError && !isBlocksTemplate && mode === "blocks";
  const formDisabled = busy || loadingSource || Boolean(loadError);
  const canSubmit =
    !loadingSource
    && !loadError
    && !otherActionBusy
    && !conflictError
    && (!isDestructiveBlocksMode || destructiveConfirmed)
    && (mode === "html" ? Boolean(htmlDraft.trim()) : Boolean(title.trim()));

  const switchMode = (next: "blocks" | "html") => {
    setMode(next);
    setDestructiveConfirmed(false);
    setError(null);
  };

  const handleSubmit = () => {
    if (!canSubmit || busy) return;
    setError(null);
    setConflictError(null);
    const cleanTitle = title.trim();
    const cleanSubtitle = subtitle.trim();
    const payload: SaveArtboardContentPayload = mode === "html"
      ? {
          artboardId: artboard.id,
          mode: "html",
          ...(cleanTitle ? { title: cleanTitle } : {}),
          html: htmlDraft,
          ...(expectedSource ? { expectedSource } : {}),
        }
      : {
          artboardId: artboard.id,
          mode: "blocks",
          title: cleanTitle,
          ...(cleanSubtitle ? { subtitle: cleanSubtitle } : {}),
          blocks: blocks.map((b) => ({ heading: b.heading.trim(), body: b.body.trim() })).filter((b) => b.heading || b.body),
          ...(expectedSource ? { expectedSource } : {}),
          ...(isDestructiveBlocksMode && destructiveConfirmed ? { allowDestructiveOverwrite: true } : {}),
        };
    void onSubmit(payload).catch((failure) => {
      if (!mountedRef.current) return;
      if (isArtboardConflictError(failure)) {
        setConflictError(t("editContentConflictMessage"));
        setError(null);
      } else {
        setError(describeError(failure));
      }
    });
  };

  return (
    <DesktopModalFrame
      theme={theme}
      t={t}
      frameTestID="desktop-edit-content-modal"
      backdropTestID="edit-content-backdrop"
      submitTestID="edit-content-submit"
      width={620}
      maxHeight="82%"
      icon="FileText"
      title={t("editArtboardContent")}
      error={conflictError ? null : (error ?? (otherActionBusy ? t("actionBusyHint") : null))}
      busy={busy}
      submitDisabled={!canSubmit}
      submitLabel={t("save")}
      submitTone={isDestructiveBlocksMode ? "danger" : "accent"}
      onClose={onClose}
      onSubmit={handleSubmit}
    >
      <View style={{ flexDirection: "row", gap: space.xs }}>
        {([
          ["blocks", "edit-content-tab-blocks", t("editContentTabBlocks")],
          ["html", "edit-content-tab-html", t("editContentTabHtml")],
        ] as const).map(([id, testID, label]) => {
          const active = mode === id;
          return (
            <Pressable
              key={id}
              testID={testID}
              accessibilityRole="tab"
              accessibilityLabel={label}
              accessibilityState={{ selected: active }}
              disabled={formDisabled}
              onPress={() => switchMode(id)}
              style={{
                minHeight: 30,
                paddingHorizontal: space.md,
                justifyContent: "center",
                borderRadius: radius.md,
                borderWidth: 1,
                borderColor: active ? accentLine : colors.border,
                backgroundColor: active ? accentSoft : colors.surface0,
                opacity: formDisabled ? 0.55 : 1,
              }}
            >
              <SingleLineText style={{ color: active ? accentText : colors.foreground, fontSize: fontSize.meta, fontWeight: active ? "600" : "500" }}>
                {label}
              </SingleLineText>
            </Pressable>
          );
        })}
      </View>

      {conflictError ? (
        <View
          testID="edit-content-conflict-banner"
          style={{
            gap: space.xs,
            padding: space.sm + 2,
            borderRadius: radius.md,
            borderWidth: 1,
            borderColor: warnLine,
            backgroundColor: warnSoft,
          }}
        >
          <View style={{ flexDirection: "row", alignItems: "flex-start", gap: space.xs }}>
            <Icon name="AlertTriangle" size={15} color={warnMark} />
            <Text style={{ flex: 1, minWidth: 0, color: warnText, fontSize: fontSize.meta, fontWeight: "600", lineHeight: 18 }}>
              {conflictError}
            </Text>
          </View>
          <View style={{ flexDirection: "row", justifyContent: "flex-end" }}>
            <Pressable
              testID="edit-content-reload-source"
              accessibilityRole="button"
              accessibilityLabel={t("editContentReloadSource")}
              disabled={formDisabled}
              onPress={() => fetchSource(artboard)}
              style={{
                flexDirection: "row",
                alignItems: "center",
                gap: 5,
                minHeight: 30,
                paddingHorizontal: space.sm + 2,
                borderRadius: radius.sm,
                borderWidth: 1,
                borderColor: warnLine,
                backgroundColor: colors.surface0,
              }}
            >
              <Icon name="RefreshCw" size={12} color={warnText} />
              <SingleLineText style={{ color: warnText, fontSize: fontSize.meta, fontWeight: "600" }}>
                {t("editContentReloadSource")}
              </SingleLineText>
            </Pressable>
          </View>
        </View>
      ) : null}

      {loadingSource ? (
        <View
          testID="edit-content-loading"
          style={{
            minHeight: 180,
            alignItems: "center",
            justifyContent: "center",
            gap: space.sm,
            paddingVertical: space.xl,
          }}
        >
          <ActivityIndicator size="small" color={accentText} />
          <Text style={{ color: muted, fontSize: fontSize.small }}>{t("editContentLoadingSource")}</Text>
        </View>
      ) : loadError ? (
        <View
          testID="edit-content-load-error"
          style={{
            minHeight: 140,
            alignItems: "center",
            justifyContent: "center",
            gap: space.sm,
            padding: space.md,
            borderRadius: radius.md,
            borderWidth: 1,
            borderColor: dangerLine,
            backgroundColor: dangerSoft,
          }}
        >
          <Text style={{ color: dangerText, fontSize: fontSize.small, textAlign: "center" }}>{loadError}</Text>
          <Pressable
            testID="edit-content-reload-source"
            accessibilityRole="button"
            accessibilityLabel={t("editContentReloadSource")}
            disabled={busy}
            onPress={() => fetchSource(artboard)}
            style={{
              flexDirection: "row",
              alignItems: "center",
              gap: 5,
              minHeight: 32,
              paddingHorizontal: space.md,
              borderRadius: radius.sm,
              borderWidth: 1,
              borderColor: dangerLine,
              backgroundColor: colors.surface0,
            }}
          >
            <Icon name="RefreshCw" size={13} color={dangerText} />
            <SingleLineText style={{ color: dangerText, fontSize: fontSize.meta, fontWeight: "600" }}>
              {t("editContentReloadSource")}
            </SingleLineText>
          </Pressable>
        </View>
      ) : (
        <View style={{ flexShrink: 1, minHeight: 0, gap: space.sm, ...WEB_SCROLL_Y }}>
          {!isBlocksTemplate && mode === "html" ? (
            <View
              testID="edit-content-complex-hint"
              style={{
                flexDirection: "row",
                alignItems: "flex-start",
                gap: space.xs,
                paddingHorizontal: space.sm + 2,
                paddingVertical: space.xs + 2,
                borderRadius: radius.md,
                borderWidth: 1,
                borderColor: accentLine,
                backgroundColor: accentSoft,
              }}
            >
              <Icon name="Info" size={14} color={accentText} />
              <Text style={{ flex: 1, minWidth: 0, color: accentText, fontSize: fontSize.meta, lineHeight: 18 }}>
                {t("editContentComplexHtmlHint")}
              </Text>
            </View>
          ) : null}

          {isDestructiveBlocksMode ? (
            <View
              testID="edit-content-destructive-warning"
              style={{
                gap: space.xs + 2,
                padding: space.sm + 2,
                borderRadius: radius.md,
                borderWidth: 1,
                borderColor: dangerLine,
                backgroundColor: dangerSoft,
              }}
            >
              <View style={{ flexDirection: "row", alignItems: "flex-start", gap: space.xs }}>
                <Icon name="AlertTriangle" size={15} color={dangerMark} />
                <Text style={{ flex: 1, minWidth: 0, color: dangerText, fontSize: fontSize.meta, fontWeight: "600", lineHeight: 18 }}>
                  {t("editContentDestructiveWarning")}
                </Text>
              </View>
              <Pressable
                testID="edit-content-destructive-confirm"
                accessibilityRole="checkbox"
                accessibilityLabel={t("editContentDestructiveConfirm")}
                accessibilityState={{ checked: destructiveConfirmed }}
                disabled={formDisabled}
                onPress={() => setDestructiveConfirmed((v) => !v)}
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  gap: space.xs + 2,
                  minHeight: 32,
                  paddingHorizontal: space.xs + 2,
                  borderRadius: radius.sm,
                  borderWidth: 1,
                  borderColor: destructiveConfirmed ? dangerMark : dangerLine,
                  backgroundColor: colors.surface0,
                }}
              >
                <Icon name={destructiveConfirmed ? "CheckSquare" : "Square"} size={14} color={destructiveConfirmed ? dangerMark : dangerText} />
                <Text style={{ flex: 1, minWidth: 0, color: colors.foreground, fontSize: fontSize.meta, fontWeight: "600" }}>
                  {t("editContentDestructiveConfirm")}
                </Text>
              </Pressable>
            </View>
          ) : null}

          <View style={{ gap: space.xxs }}>
            <Text style={labelStyle}>{t("editContentTitleLabel")}</Text>
            <TextInput
              testID="edit-content-title-input"
              accessibilityLabel={t("editContentTitleLabel")}
              placeholder={t("addArtboardTitlePlaceholder")}
              placeholderTextColor={muted}
              value={title}
              editable={!formDisabled}
              onChangeText={setTitle}
              style={{ ...inp, minHeight: 36, fontSize: fontSize.body }}
            />
          </View>

          {mode === "blocks" ? (
            <>
              <View style={{ gap: space.xxs }}>
                <Text style={labelStyle}>{t("editContentSubtitleLabel")}</Text>
                <TextInput
                  testID="edit-content-subtitle-input"
                  accessibilityLabel={t("editContentSubtitleLabel")}
                  placeholder={t("editContentSubtitlePlaceholder")}
                  placeholderTextColor={muted}
                  value={subtitle}
                  editable={!formDisabled}
                  onChangeText={setSubtitle}
                  style={inp}
                />
              </View>
              <View style={{ gap: space.xs }}>
                <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}>
                  <Text style={labelStyle}>{t("editContentBlocksLabel")}</Text>
                  <Pressable
                    testID="edit-content-add-block"
                    accessibilityRole="button"
                    accessibilityLabel={t("editContentAddBlock")}
                    disabled={formDisabled}
                    onPress={() => setBlocks((prev) => [...prev, { heading: "", body: "" }])}
                    style={{ flexDirection: "row", alignItems: "center", gap: 4, minHeight: 26, paddingHorizontal: space.sm, borderRadius: radius.sm, borderWidth: 1, borderColor: accentLine, backgroundColor: accentSoft }}
                  >
                    <Icon name="Plus" size={12} color={accentText} />
                    <SingleLineText style={{ color: accentText, fontSize: fontSize.meta, fontWeight: "600" }}>{t("editContentAddBlock")}</SingleLineText>
                  </Pressable>
                </View>
                {blocks.map((block, index) => (
                  <View key={index} style={{ padding: space.sm, gap: space.xs, borderRadius: radius.md, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface0 }}>
                    <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs }}>
                      <TextInput
                        testID={`edit-content-block-heading-${index}`}
                        accessibilityLabel={`${t("editContentBlockHeadingPlaceholder")} ${index + 1}`}
                        placeholder={t("editContentBlockHeadingPlaceholder")}
                        placeholderTextColor={muted}
                        value={block.heading}
                        editable={!formDisabled}
                        onChangeText={(heading) => setBlocks((prev) => prev.map((item, i) => (i === index ? { ...item, heading } : item)))}
                        style={{ ...inp, flex: 1, minWidth: 0, backgroundColor: colors.surface1 }}
                      />
                      {blocks.length > 1 ? (
                        <Pressable
                          testID={`edit-content-block-remove-${index}`}
                          accessibilityRole="button"
                          accessibilityLabel={t("editContentRemoveBlock")}
                          disabled={formDisabled}
                          onPress={() => setBlocks((prev) => prev.filter((_, i) => i !== index))}
                          style={{ width: 30, height: 30, alignItems: "center", justifyContent: "center", borderRadius: radius.sm, borderWidth: 1, borderColor: colors.border }}
                        >
                          <Icon name="Trash2" size={13} color={danger} />
                        </Pressable>
                      ) : null}
                    </View>
                    <TextInput
                      testID={`edit-content-block-body-${index}`}
                      accessibilityLabel={`${t("editContentBlockBodyPlaceholder")} ${index + 1}`}
                      placeholder={t("editContentBlockBodyPlaceholder")}
                      placeholderTextColor={muted}
                      value={block.body}
                      editable={!formDisabled}
                      multiline
                      onChangeText={(body) => setBlocks((prev) => prev.map((item, i) => (i === index ? { ...item, body } : item)))}
                      style={{ ...inp, minHeight: 68, paddingVertical: space.xs + 2, textAlignVertical: "top", backgroundColor: colors.surface1 }}
                    />
                  </View>
                ))}
              </View>
            </>
          ) : (
            <View style={{ gap: space.xxs }}>
              <Text style={labelStyle}>{t("editContentHtmlLabel")}</Text>
              <TextInput
                testID="edit-content-html-input"
                accessibilityLabel={t("editContentHtmlLabel")}
                placeholder={t("editContentHtmlPlaceholder")}
                placeholderTextColor={muted}
                value={htmlDraft}
                editable={!formDisabled}
                multiline
                onChangeText={setHtmlDraft}
                style={{ ...inp, minHeight: 240, paddingVertical: space.sm, textAlignVertical: "top", fontFamily: "monospace" as never }}
              />
            </View>
          )}
        </View>
      )}
    </DesktopModalFrame>
  );
}
