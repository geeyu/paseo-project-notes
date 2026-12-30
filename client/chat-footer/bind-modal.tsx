import type { PluginTheme } from "@getpaseo/plugin";
import type { PluginClientContext } from "@getpaseo/plugin/client";
import { Icon, ScrollView, useToast } from "@getpaseo/plugin/client/ui";
import { useEffect, useMemo, useRef, useState } from "react";
import { ActivityIndicator, KeyboardAvoidingView, Pressable, Text, View } from "react-native";
import { INBOX_PROJECT_ID, readDashboardRpc, type BoardItem } from "../../shared/board";
import { bindNewNoteRpc, bindWorkspaceRpc, spaceDraftRpc } from "../../shared/launch";
import { workTypeSchema } from "../../shared/schema";
import { readTaxonomyRpc, type Pool } from "../../shared/taxonomy";
import { t } from "../../shared/text";
import { useI18n } from "../i18n-client";
import {
  AdaptiveModal, Badge, Banner, Button, InlineInput, NO_WRAP_LABEL, SearchField,
  control, errorMessage, fontSize, hairline, hoverable, iconSize, radius, relativeTime, space, toneColor,
} from "../kit";
import { isIos } from "../platform/capabilities";
import { useInsideNativeOverlayBoundary } from "../platform/overlay-portal";
import { statusColorToken, statusLabel } from "../primitives/task-status";
import { TYPE_ICON, TYPE_LABEL, TYPE_TONE, type FooterNote } from "./design-pill";

type WorkType = (typeof workTypeSchema.options)[number];
const CANDIDATES = 200;
const AvoidView = (KeyboardAvoidingView ?? View) as typeof KeyboardAvoidingView;

export interface BindPickerProps {
  theme: PluginTheme;
  client: PluginClientContext;
  agentId: string;
  workspaceId: string;
  compact?: boolean;
  spaceDesignCount?: number;
  open: boolean;
  onOpenChange(open: boolean): void;
  onBound(note: FooterNote): void;
}

/**
 * Links this Space to a note: defaults to creating a task directly from the auto-extracted conversation draft
 * with a secondary tab to link an existing task.
 */
export function BindPicker({
  theme, client, agentId, workspaceId, compact = false, spaceDesignCount = 0, open, onOpenChange, onBound,
}: BindPickerProps) {
  useI18n({ full: open });
  const { colors } = theme;
  const toast = useToast();
  const insideNativeOverlayBoundary = useInsideNativeOverlayBoundary();
  const accentText = toneColor(theme, "accent", "text");
  const accentMark = toneColor(theme, "accent", "mark");
  const accentSoft = toneColor(theme, "accent", "soft");
  const accentLine = toneColor(theme, "accent", "line");
  const chipHeight = compact ? control.compactSm : control.sm;
  const chipHitSlop = { top: Math.max(6, Math.ceil((44 - chipHeight) / 2)), bottom: Math.max(6, Math.ceil((44 - chipHeight) / 2)), left: 4, right: 4 };
  const tabHeight = compact ? control.compactMd : control.md;
  const tabHitSlop = { top: Math.max(4, Math.ceil((44 - tabHeight) / 2)), bottom: Math.max(4, Math.ceil((44 - tabHeight) / 2)), left: 4, right: 4 };

  const [tab, setTab] = useState<"new" | "existing">("new");
  const [items, setItems] = useState<BoardItem[] | null>(null);
  const [loadingItems, setLoadingItems] = useState(false);
  const [search, setSearch] = useState("");
  const [pools, setPools] = useState<Pool[]>([]);
  const [poolId, setPoolId] = useState<string | null>(null);
  const [workType, setWorkType] = useState<WorkType>("requirement");
  const [draftTitle, setDraftTitle] = useState("");
  const [draftBody, setDraftBody] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loadingDraft, setLoadingDraft] = useState(false);
  const [refiningDraft, setRefiningDraft] = useState(false);
  const [draftReady, setDraftReady] = useState(false);
  const dirtyRef = useRef({ title: false, body: false, pool: false, type: false });
  const mountedRef = useRef(true);
  const poolsRef = useRef<Pool[]>([]);
  const poolsLoadedRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  useEffect(() => {
    if (open) return;
    setTab("new"); setItems(null); setLoadingItems(false); setSearch(""); setError(null); setLoadingDraft(false); setRefiningDraft(false);
    setDraftReady(false); setDraftTitle(""); setDraftBody(""); setPoolId(null); setWorkType("requirement");
    poolsRef.current = []; poolsLoadedRef.current = false;
    dirtyRef.current = { title: false, body: false, pool: false, type: false };
  }, [open]);

  // Load taxonomy pools on modal open without fetching the full dashboard while the user stays on the default "new" tab.
  useEffect(() => {
    if (!open) return;
    let live = true;
    setError(null);
    client.rpc(readTaxonomyRpc, {}).then(value => {
      if (!live) return;
      poolsRef.current = value.pools; poolsLoadedRef.current = true; setPools(value.pools);
      if (!dirtyRef.current.pool) {
        setPoolId(current => (current && value.pools.some(pool => pool.id === current) ? current : null));
      }
    }, () => undefined);
    return () => { live = false; };
  }, [client, open]);

  // Lazily fetch summary-projected task candidates only when the user actually switches to the "existing" tab.
  useEffect(() => {
    if (!open || tab !== "existing" || items !== null) return;
    let live = true;
    setLoadingItems(true); setError(null);
    client.rpc(readDashboardRpc, { projection: "summary", includeTrash: false }).then(result => {
      if (!live || result.unchanged) return;
      setItems(result.boards
        .flatMap(board => board.items)
        .filter(item => item.kind === "task" && item.deletedAt === null)
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)));
    }, failure => { if (live) setError(errorMessage(failure)); })
      .finally(() => { if (live) setLoadingItems(false); });
    return () => { live = false; };
  }, [client, open, tab, items]);

  useEffect(() => {
    if (!open) return;
    let live = true;
    setLoadingDraft(true); setRefiningDraft(false); setDraftReady(false);
    const applyDraft = (value: { title: string; body: string; workType: WorkType; poolId?: string | null }) => {
      if (!dirtyRef.current.type) setWorkType(value.workType);
      if (!dirtyRef.current.title) setDraftTitle(value.title);
      if (!dirtyRef.current.body) setDraftBody(value.body);
      if (!dirtyRef.current.pool && value.poolId) {
        const validPool = !poolsLoadedRef.current || poolsRef.current.some(pool => pool.id === value.poolId);
        setPoolId(validPool ? value.poolId : null);
      }
    };
    client.rpc(spaceDraftRpc, { agentId, refine: false }).then(fast => {
      if (!live) return;
      applyDraft(fast); setLoadingDraft(false); setDraftReady(true);
      if (!fast.body.trim()) return;
      setRefiningDraft(true);
      return client.rpc(spaceDraftRpc, { agentId, refine: true }).then(refined => {
        if (live) applyDraft(refined);
      }, () => undefined).finally(() => { if (live) setRefiningDraft(false); });
    }, () => { if (live) setLoadingDraft(false); });
    return () => { live = false; };
  }, [client, open, agentId]);

  const poolNames = useMemo(() => new Map(pools.map(pool => [pool.id, pool.name])), [pools]);
  const poolOptions = useMemo(
    () => [{ id: null as string | null, name: t("boot.chatFooterInbox") }, ...pools.map(pool => ({ id: pool.id as string | null, name: pool.name }))],
    [pools],
  );
  const selectedPoolName = poolId ? (poolNames.get(poolId) ?? t("boot.chatFooterInbox")) : t("boot.chatFooterInbox");
  const needle = search.trim().toLowerCase();
  const rows = useMemo(() => (items ?? []).filter(item => {
    if (!needle) return true;
    const pool = item.poolId ? poolNames.get(item.poolId) ?? "" : "";
    return `${item.title} ${pool} ${item.tags?.join(" ") ?? ""}`.toLowerCase().includes(needle);
  }).slice(0, CANDIDATES), [items, needle, poolNames]);

  const bind = async (item: BoardItem) => {
    if (busy) return;
    setBusy(true); setError(null);
    try {
      await client.rpc(bindWorkspaceRpc, {
        itemId: item.id, sourceProjectId: item.projectId, workspaceId,
        ...(agentId ? { agentId } : {}), ...(spaceDesignCount > 0 ? { syncDesigns: true } : {}),
      });
      if (!mountedRef.current) return;
      toast?.show?.(t("launchStatus.bound"), { variant: "success" });
      onBound({ projectId: item.projectId, itemId: item.id, title: item.title, status: item.status, workType: item.workType ?? null });
      onOpenChange(false);
    } catch (failure) {
      if (mountedRef.current) setError(errorMessage(failure));
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  };

  const create = async () => {
    const title = draftTitle.trim();
    if (!title || busy) return;
    setBusy(true); setError(null);
    try {
      const validPoolId = poolId && (!poolsLoadedRef.current || poolsRef.current.some(pool => pool.id === poolId)) ? poolId : null;
      const record = await client.rpc(bindNewNoteRpc, {
        workspaceId, ...(agentId ? { agentId } : {}), title, body: draftBody, workType, poolId: validPoolId,
        ...(spaceDesignCount > 0 ? { syncDesigns: true } : {}),
      });
      if (!mountedRef.current) return;
      if (!record.itemId) throw new Error(t("launchUi.requestFailed"));
      toast?.show?.(t("cockpit.taskCreatedAndBound"), { variant: "success" });
      onBound({ projectId: INBOX_PROJECT_ID, itemId: record.itemId, title, status: "doing", workType });
      onOpenChange(false);
    } catch (failure) {
      if (mountedRef.current) setError(errorMessage(failure));
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  };

  const fieldStyle = {
    paddingHorizontal: space.md, paddingVertical: space.sm + 1, borderRadius: radius.md,
    borderWidth: hairline, borderColor: colors.border, backgroundColor: colors.surface2,
    color: colors.foreground, fontSize: 16, lineHeight: 20,
  };

  return (
    <AdaptiveModal
      theme={theme}
      open={open}
      title={t("boot.chatFooterBindTitle")}
      onOpenChange={next => { if (!next && busy) return; onOpenChange(next); }}
      scrollable={false}
      layer="MODAL"
      dismissible={!busy}
      contentContainerStyle={{ padding: 0, gap: 0 }}
    >
      <AvoidView behavior={isIos() && !insideNativeOverlayBoundary ? "padding" : undefined} style={{ flex: 1, minHeight: 0 }}>
        <View style={{ flexShrink: 0, paddingHorizontal: space.lg, paddingTop: space.md, gap: space.sm }}>
          <View accessibilityRole="tablist" style={{ flexDirection: "row", padding: 3, gap: space.xs, borderRadius: radius.md, backgroundColor: colors.surface2 }}>
            {([
              { id: "new", label: t("boot.chatFooterTabNew"), icon: "Sparkles", count: null },
              { id: "existing", label: t("boot.chatFooterTabExisting"), icon: "Link2", count: items ? items.length : null },
            ] as const).map(option => {
              const active = tab === option.id;
              return (
                <Pressable
                  key={option.id} accessibilityRole="tab" accessibilityLabel={option.label} accessibilityState={{ selected: active }}
                  onPress={() => setTab(option.id)} hitSlop={tabHitSlop}
                  style={state => {
                    const { pressed, hovered } = hoverable(state);
                    return {
                      flex: 1, flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 6,
                      minHeight: tabHeight, paddingHorizontal: space.sm, borderRadius: radius.sm,
                      backgroundColor: active ? colors.surface0 : pressed || hovered ? colors.surface1 : "transparent",
                      borderWidth: active ? hairline : 0, borderColor: colors.border,
                    };
                  }}
                >
                  <Icon name={option.icon} size={iconSize.md} color={active ? accentMark : colors.foregroundMuted} />
                  <Text style={{ ...NO_WRAP_LABEL, fontSize: fontSize.meta, fontWeight: active ? "600" : "500", color: active ? colors.foreground : colors.foregroundMuted }}>
                    {option.count !== null ? `${option.label} (${option.count})` : option.label}
                  </Text>
                </Pressable>
              );
            })}
          </View>

          {error ? <Banner theme={theme} tone="danger" message={error} /> : null}
          {spaceDesignCount > 0 ? (
            <View style={{ flexDirection: "row", alignItems: "center", gap: 6, paddingHorizontal: space.md, paddingVertical: space.xs + 2, borderRadius: radius.md, borderWidth: hairline, borderColor: accentLine, backgroundColor: accentSoft }}>
              <Icon name="Palette" size={iconSize.md} color={accentMark} />
              <Text style={{ color: accentText, fontSize: fontSize.meta, fontWeight: "500", flex: 1, minWidth: 0 }}>{t("boot.chatFooterSyncDesigns", { count: spaceDesignCount })}</Text>
            </View>
          ) : null}
        </View>

        {tab === "new" ? (
          <View style={{ flex: 1, minHeight: 0 }}>
            <ScrollView style={{ flex: 1, minHeight: 0 }} keyboardShouldPersistTaps="handled" contentContainerStyle={{ paddingHorizontal: space.lg, paddingTop: space.md, paddingBottom: space.md, gap: space.md }}>
              {loadingDraft ? (
                <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, paddingHorizontal: space.md, paddingVertical: space.sm, borderRadius: radius.md, backgroundColor: colors.surface2 }}>
                  <ActivityIndicator size="small" color={accentMark} />
                  <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, flex: 1, minWidth: 0 }}>{t("boot.chatFooterNewDrafting")}</Text>
                </View>
              ) : refiningDraft ? (
                <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, paddingHorizontal: space.md, paddingVertical: space.sm, borderRadius: radius.md, borderWidth: hairline, borderColor: accentLine, backgroundColor: accentSoft }}>
                  <ActivityIndicator size="small" color={accentMark} />
                  <Text style={{ color: accentText, fontSize: fontSize.meta, fontWeight: "500", flex: 1, minWidth: 0 }}>{t("boot.chatFooterNewRefining")}</Text>
                </View>
              ) : draftReady ? (
                <View style={{ flexDirection: "row", alignItems: "center", gap: 6, paddingHorizontal: 2 }}>
                  <Icon name="Sparkles" size={iconSize.md} color={accentMark} />
                  <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, flex: 1, minWidth: 0 }}>{t("boot.chatFooterNewHint")}</Text>
                </View>
              ) : null}

              <View style={{ gap: 6 }}>
                <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: "600" }}>{t("editor.title")}</Text>
                <InlineInput theme={theme} value={draftTitle} onChangeText={value => { dirtyRef.current.title = true; setDraftTitle(value); }}
                  accessibilityLabel={t("boot.chatFooterNewPlaceholder")} placeholder={t("boot.chatFooterNewPlaceholder")} minHeight={40} style={fieldStyle} />
              </View>

              <View style={{ gap: 6 }}>
                <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: "600" }}>{t("editor.body")}</Text>
                <InlineInput theme={theme} value={draftBody} onChangeText={value => { dirtyRef.current.body = true; setDraftBody(value); }}
                  accessibilityLabel={t("boot.chatFooterNewBody")} multiline maxHeight={200} minHeight={104}
                  placeholder={t("boot.chatFooterNewBodyPlaceholder")} style={fieldStyle} />
              </View>

              <View style={{ borderRadius: radius.lg, borderWidth: hairline, borderColor: colors.border, backgroundColor: colors.surface1, overflow: "hidden" }}>
                <View style={{ paddingHorizontal: space.md, paddingVertical: space.sm + 2, gap: space.sm }}>
                  <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
                    <Icon name="Folder" size={iconSize.md} color={colors.foregroundMuted} />
                    <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>{t("boot.chatFooterNewPool")}</Text>
                    <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, textAlign: "right", color: colors.foreground, fontSize: fontSize.meta, fontWeight: "600" }}>{selectedPoolName}</Text>
                  </View>
                  <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
                    {poolOptions.map(option => {
                      const selected = poolId === option.id;
                      return (
                        <Pressable
                          key={option.id ?? "__unassigned__"} accessibilityRole="button" accessibilityLabel={option.name} accessibilityState={{ selected }}
                          onPress={() => { dirtyRef.current.pool = true; setPoolId(option.id); }} hitSlop={chipHitSlop}
                          style={state => {
                            const { pressed, hovered } = hoverable(state);
                            return {
                              flexDirection: "row", alignItems: "center", flexShrink: 0, gap: 5,
                              minHeight: chipHeight, paddingHorizontal: 10, borderRadius: radius.md, borderWidth: hairline,
                              borderColor: selected ? accentLine : colors.border,
                              backgroundColor: selected ? accentSoft : pressed || hovered ? colors.surface2 : colors.surface0,
                            };
                          }}
                        >
                          {selected ? <Icon name="Check" size={iconSize.sm} color={accentMark} /> : null}
                          <Text style={{ ...NO_WRAP_LABEL, fontSize: fontSize.meta, fontWeight: selected ? "600" : "400", color: selected ? accentText : colors.foregroundMuted }}>{option.name}</Text>
                        </Pressable>
                      );
                    })}
                  </View>
                </View>

                <View style={{ height: hairline, backgroundColor: colors.border }} />

                <View style={{ paddingHorizontal: space.md, paddingVertical: space.sm + 2, gap: space.sm }}>
                  <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
                    <Icon name="Tag" size={iconSize.md} color={colors.foregroundMuted} />
                    <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>{t("boot.chatFooterNewType")}</Text>
                  </View>
                  <View style={{ flexDirection: "row", gap: 6 }}>
                    {workTypeSchema.options.map(option => {
                      const selected = workType === option;
                      const tone = TYPE_TONE[option];
                      const activeBg = tone === "neutral" ? colors.surface2 : toneColor(theme, tone, "soft");
                      const activeLine = tone === "neutral" ? colors.border : toneColor(theme, tone, "line");
                      const activeFg = tone === "neutral" ? colors.foreground : toneColor(theme, tone, "text");
                      const activeMark = tone === "neutral" ? colors.foreground : toneColor(theme, tone, "mark");
                      return (
                        <Pressable
                          key={option} accessibilityRole="button" accessibilityLabel={t(TYPE_LABEL[option])} accessibilityState={{ selected }}
                          onPress={() => { dirtyRef.current.type = true; setWorkType(option); }} hitSlop={chipHitSlop}
                          style={state => {
                            const { pressed, hovered } = hoverable(state);
                            return {
                              flex: 1, flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 5,
                              minHeight: chipHeight, paddingHorizontal: space.sm, borderRadius: radius.md, borderWidth: hairline,
                              borderColor: selected ? activeLine : colors.border,
                              backgroundColor: selected ? activeBg : pressed || hovered ? colors.surface2 : colors.surface0,
                            };
                          }}
                        >
                          <Icon name={TYPE_ICON[option]} size={iconSize.md} color={selected ? activeMark : colors.foregroundMuted} />
                          <Text style={{ ...NO_WRAP_LABEL, fontSize: fontSize.meta, fontWeight: selected ? "600" : "400", color: selected ? activeFg : colors.foregroundMuted }}>{t(TYPE_LABEL[option])}</Text>
                        </Pressable>
                      );
                    })}
                  </View>
                </View>
              </View>
            </ScrollView>

            <View style={{ flexShrink: 0, flexDirection: "row", paddingHorizontal: space.lg, paddingVertical: space.md, borderTopWidth: hairline, borderTopColor: colors.border, backgroundColor: colors.surface0 }}>
              <Button theme={theme} compact={compact} label={t("boot.chatFooterNewAction")} icon="Link2" variant="primary" size="lg" grow busy={busy} disabled={!draftTitle.trim()} onPress={() => void create()} />
            </View>
          </View>
        ) : (
          <View style={{ flex: 1, minHeight: 0 }}>
            <View style={{ flexShrink: 0, paddingHorizontal: space.lg, paddingTop: space.md, paddingBottom: space.sm }}>
              <SearchField theme={theme} value={search} onChangeText={setSearch} placeholder={t("boot.chatFooterBindSearch")} accessibilityLabel={t("boot.chatFooterBindSearch")} grow={false} />
            </View>
            <ScrollView style={{ flex: 1, minHeight: 0 }} keyboardShouldPersistTaps="handled" contentContainerStyle={{ paddingHorizontal: space.lg, paddingBottom: space.lg, gap: space.sm }}>
              {loadingItems && items === null && !error ? (
                <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "center", gap: space.sm, paddingVertical: space.xl }}>
                  <ActivityIndicator size="small" color={colors.foregroundMuted} />
                  <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>{t("boot.chatFooterBindLoading")}</Text>
                </View>
              ) : null}
              {items !== null && !rows.length ? (
                <View style={{ alignItems: "center", gap: space.md, paddingVertical: space.xl, paddingHorizontal: space.md, borderRadius: radius.lg, borderWidth: hairline, borderColor: colors.border, backgroundColor: colors.surface1 }}>
                  <Icon name="NotebookPen" size={20} color={colors.foregroundMuted} />
                  <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>{t("boot.chatFooterBindEmpty")}</Text>
                  <Button theme={theme} compact={compact} label={t("boot.chatFooterTabNew")} icon="Sparkles" tone="accent" size="sm" onPress={() => setTab("new")} />
                </View>
              ) : null}
              {rows.map(item => {
                const itemType = item.workType ?? "requirement";
                const statusDot = statusColorToken(item.status, theme);
                const poolLabel = item.poolId ? poolNames.get(item.poolId) : null;
                const updated = relativeTime(item.updatedAt);
                return (
                  <Pressable
                    key={item.id} accessibilityRole="button" accessibilityLabel={t("boot.chatFooterBindTo", { title: item.title })} disabled={busy}
                    onPress={() => void bind(item)}
                    style={state => {
                      const { pressed, hovered } = hoverable(state);
                      return {
                        width: "100%", alignSelf: "stretch", flexDirection: "row", alignItems: "center", gap: space.sm + 2,
                        paddingHorizontal: space.md, paddingVertical: space.sm + 2, borderRadius: radius.lg,
                        borderWidth: hairline, borderColor: colors.border,
                        backgroundColor: pressed || hovered ? colors.surface2 : colors.surface1,
                        opacity: busy ? 0.55 : 1,
                      };
                    }}
                  >
                    <View style={{ flex: 1, minWidth: 0, gap: 6 }}>
                      <Text numberOfLines={2} style={{ flexShrink: 1, minWidth: 0, color: colors.foreground, fontSize: fontSize.body, fontWeight: "600", lineHeight: 20 }}>{item.title}</Text>
                      <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                        <Badge theme={theme} label={t(TYPE_LABEL[itemType])} tone={TYPE_TONE[itemType]} />
                        {poolLabel ? <Text numberOfLines={1} style={{ fontSize: fontSize.meta, color: colors.foregroundMuted, flexShrink: 1, minWidth: 0 }}>{poolLabel}</Text> : null}
                        <View style={{ flexDirection: "row", alignItems: "center", flexShrink: 0, gap: 4 }}>
                          <View style={{ width: 6, height: 6, flexShrink: 0, borderRadius: radius.full, backgroundColor: statusDot }} />
                          <Text style={{ ...NO_WRAP_LABEL, fontSize: fontSize.meta, color: colors.foregroundMuted }}>{statusLabel(item.status)}</Text>
                        </View>
                        {updated ? <Text style={{ ...NO_WRAP_LABEL, fontSize: fontSize.meta, color: colors.foregroundMuted }}>{`· ${updated}`}</Text> : null}
                      </View>
                    </View>
                    <Icon name="Link2" size={iconSize.lg} color={accentMark} />
                  </Pressable>
                );
              })}
            </ScrollView>
          </View>
        )}
      </AvoidView>
    </AdaptiveModal>
  );
}
