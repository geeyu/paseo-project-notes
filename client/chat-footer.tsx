import type { PluginTheme } from "@getpaseo/plugin";
import type { PluginClientContext, PluginHostProps, PluginOpenScreenInput } from "@getpaseo/plugin/client";
import { Icon, Modal, ScrollView } from "@getpaseo/plugin/client/react-native";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import * as ReactNative from "react-native";
import { ActivityIndicator, KeyboardAvoidingView, Platform, Pressable, Text, View } from "react-native";
import { INBOX_PROJECT_ID, readDashboardRpc, type BoardItem } from "../shared/board";
import { bindNewNoteRpc, bindWorkspaceRpc, designStatusRpc, spaceDraftRpc, workspaceNoteRpc, type ChatNote, type DesignStatus } from "../shared/launch";
import { readTaxonomyRpc, type Pool } from "../shared/taxonomy";
import { workTypeSchema } from "../shared/schema";
import { t } from "../shared/text";
import type { AgentDirectory } from "./agent-directory";
import { useI18n } from "./i18n-client";
import { InlineInput, toneColor } from "./kit";
import type { CallRpc } from "./canvas/types";
import { DesignDialog, TaskDialog, closeOwnerDialog, openDesignDialog, openTaskDialog, useSpaceDialog } from "./design-popover";

/**
 * Paseo 0.21's chat footer props: the same host props every surface gets, plus the agent and navigation. Declared here
 * so the plugin keeps loading on hosts that predate the surface (they never call it).
 */
export interface ChatFooterProps extends PluginHostProps {
  agentId: string;
  openScreen(input: PluginOpenScreenInput): void;
}
/** The footer's type words; 0.21 scales interface text through `theme.fontSize`, older hosts omit it. */
type SizedTheme = PluginTheme & { fontSize?: { readonly sm: number; readonly base: number } };
type WorkType = (typeof workTypeSchema.options)[number];

const TYPE_LABEL = { requirement: "boot.chatFooterRequirement", bug: "boot.chatFooterBug", chore: "boot.chatFooterChore" } as const;
const STATUS_LABEL = { todo: "boot.chatFooterTodo", doing: "boot.chatFooterDoing", done: "boot.chatFooterDone" } as const;
const CANDIDATES = 200;
const AvoidView = (KeyboardAvoidingView ?? View) as typeof KeyboardAvoidingView;

/** A board item narrowed to what the footer shows; the active item is always kept, not just the latest launch. */
function chatNote(item: BoardItem): ChatNote {
  return { projectId: item.projectId, itemId: item.id, title: item.title, status: item.status, workType: item.workType ?? null };
}

/**
 * Paseo 0.21's chat footer, under every conversation: the note this Space belongs to. A Space the note started shows
 * the note and opens it on tap; any other Space offers to bind one, so a Space created first can be attached later.
 */
export function ChatNoteFooter({ agentId, openScreen, theme, host, layout, client, directory }: ChatFooterProps & { client: PluginClientContext; directory: AgentDirectory }) {
  useI18n();
  useSyncExternalStore(listener => directory.subscribe(listener), () => directory.version(), () => directory.version());
  const agent = directory.ready() ? directory.get(agentId) : undefined;
  const workspaceId = agent?.workspaceId ?? null;
  const itemId = agent?.itemId ?? null;
  const agentStatus = agent?.status ?? null;
  const [note, setNote] = useState<ChatNote | null>(null), [picker, setPicker] = useState(false);
  const [designStatus, setDesignStatus] = useState<DesignStatus | null>(null);
  const [designRefresh, setDesignRefresh] = useState(0);
  const dialog = useSpaceDialog(agentId, workspaceId);
  const dialogWasOpen = useRef(false);
  useEffect(() => {
    if (dialogWasOpen.current && !dialog) setDesignRefresh(value => value + 1);
    dialogWasOpen.current = Boolean(dialog);
  }, [dialog]);
  const callRpc = useCallback<CallRpc>((contract, input) => client.rpc(contract, input), [client]);
  const [queryClient] = useState(() => new QueryClient());
  useEffect(() => () => { queryClient.clear(); }, [queryClient]);
  useEffect(() => () => closeOwnerDialog(agentId), [agentId]);
  useEffect(() => {
    if (!workspaceId) { setNote(null); return; }
    let live = true;
    // A reused Space holds several agents, each labelled with its own note: anchor on that label first, so a
    // conversation never adopts the note of the newest launch in the same Space. workspace-note only serves
    // unlabelled Spaces.
    const readWorkspaceNote = () => client.rpc(workspaceNoteRpc, { workspaceId }).then(result => { if (live) setNote(result.note); }, () => { if (live) setNote(null); });
    if (itemId) {
      client.rpc(readDashboardRpc, {}).then(result => {
        if (!live) return;
        const item = result.unchanged ? undefined : result.boards.flatMap(board => board.items).find(candidate => candidate.id === itemId && candidate.deletedAt === null);
        // The label pointed at a task that was since deleted: fall back to the Space's current binding.
        if (item) setNote(chatNote(item));
        else void readWorkspaceNote();
      }, () => { if (live) setNote(null); });
    } else {
      void readWorkspaceNote();
    }
    return () => { live = false; };
  }, [client, workspaceId, itemId]);

  useEffect(() => {
    const bump = () => setDesignRefresh(value => value + 1);
    let appState: unknown;
    try { appState = ReactNative.AppState; } catch { /* hosts and test doubles may omit AppState */ }
    const subscription = appState && typeof appState === "object" && "addEventListener" in appState && typeof appState.addEventListener === "function"
      ? appState.addEventListener("change", (state: unknown) => { if (state === "active") bump(); })
      : undefined;
    const onFocus = () => bump();
    const onVisibility = () => { if (typeof document !== "undefined" && document.visibilityState === "visible") bump(); };
    if (typeof window !== "undefined" && typeof window.addEventListener === "function") window.addEventListener("focus", onFocus);
    if (typeof document !== "undefined" && typeof document.addEventListener === "function") document.addEventListener("visibilitychange", onVisibility);
    return () => {
      if (subscription && typeof subscription === "object" && "remove" in subscription && typeof subscription.remove === "function") subscription.remove();
      if (typeof window !== "undefined" && typeof window.removeEventListener === "function") window.removeEventListener("focus", onFocus);
      if (typeof document !== "undefined" && typeof document.removeEventListener === "function") document.removeEventListener("visibilitychange", onVisibility);
    };
  }, []);
  useEffect(() => {
    const noteId = note?.itemId;
    if (!noteId) { setDesignStatus(null); return; }
    let live = true;
    let inFlight = false;
    const refresh = () => {
      if (!live || inFlight) return;
      inFlight = true;
      client.rpc(designStatusRpc, { itemIds: [noteId] }).then(
        result => { if (live) setDesignStatus(result[noteId] ?? null); },
        () => { if (live) setDesignStatus(null); },
      ).finally(() => { inFlight = false; });
    };
    refresh();
    const timer = setInterval(refresh, agentStatus === "running" ? 5000 : 15000);
    return () => { live = false; clearInterval(timer); };
  }, [client, note?.itemId, agentStatus, designRefresh]);

  const { colors } = theme;
  const accentText = toneColor(theme, "accent", "text");
  const accentMark = toneColor(theme, "accent", "mark");
  const fontSize = (theme as SizedTheme).fontSize;
  const small = Math.max(12, fontSize?.sm ?? 12), base = Math.max(13, fontSize?.base ?? 13);
  if (!workspaceId) return null;
  const row = { flexDirection: "row" as const, alignItems: "center" as const, gap: 7, minHeight: 30, paddingHorizontal: 9, borderRadius: 8, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface1 };
  const shell = { paddingHorizontal: 12, paddingBottom: 6 };
  // The dialog renders for both bound and unbound Spaces: the header design button works before a task is linked.
  const dialogView = dialog ? <QueryClientProvider client={queryClient}>
    {dialog.kind === "design" ? <DesignDialog theme={theme} host={host} layout={layout} itemId={dialog.itemId} currentAgentId={agentId} openScreen={openScreen} rpc={callRpc} /> : null}
    {dialog.kind === "latest-design" ? <DesignDialog theme={theme} host={host} layout={layout} itemId={dialog.itemId} mode="latest" workspaceId={dialog.workspaceId} currentAgentId={agentId} openScreen={openScreen} rpc={callRpc} /> : null}
    {dialog.kind === "task" ? <TaskDialog theme={theme} host={host} layout={layout} itemId={dialog.itemId} openScreen={openScreen} rpc={callRpc} /> : null}
  </QueryClientProvider> : null;
  if (!note) return <>
    <View style={shell}>
      <View style={row}>
        <Icon name="NotebookPen" size={13} color={colors.foregroundMuted} />
        <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, fontSize: base, color: colors.foregroundMuted }}>{t("boot.chatFooterUnbound")}</Text>
        <Pressable accessibilityRole="button" accessibilityLabel={t("boot.chatFooterBind")} onPress={() => setPicker(true)}
          style={state => ({ paddingHorizontal: 8, paddingVertical: 3, borderRadius: 6, backgroundColor: colors.surface2, opacity: state.pressed ? 0.7 : 1 })}>
          <Text style={{ fontSize: small, fontWeight: "600", color: accentText }}>{t("boot.chatFooterBind")}</Text>
        </Pressable>
      </View>
    </View>
    <BindPicker theme={theme} client={client} agentId={agentId} workspaceId={workspaceId} open={picker} onOpenChange={setPicker} onBound={setNote} />
    {dialogView}
  </>;
  const type = note.workType ?? "requirement";
  const typeColor = type === "bug" ? colors.statusWarning : type === "chore" ? colors.foregroundMuted : accentText;
  const status = note.status === "done" ? colors.statusSuccess : note.status === "doing" ? accentMark : colors.foregroundMuted;
  const designPill = !designStatus
    ? null
    : designStatus.needsDevSync
      ? t("boot.designPillNeedsSync")
      : designStatus.lifecycleState === "revising"
        ? t("boot.designPillRevising", { version: designStatus.workingVersion ?? "" })
        : designStatus.lifecycleState === "in_review"
          ? t("boot.designPillInReview")
          : designStatus.lifecycleState === "approved"
            ? t("boot.designPillApproved", { version: designStatus.activeBaseline ?? designStatus.workingVersion ?? "" })
            : designStatus.lifecycleState === "drafting"
              ? t("boot.designPillDraft")
              : t("boot.designLabel");
  return <View style={shell}>
    <Pressable accessibilityRole="button" accessibilityLabel={t("boot.chatFooterOpen", { title: note.title })}
      onPress={() => openTaskDialog(note.itemId, agentId)}
      style={state => ({ ...row, opacity: state.pressed ? 0.7 : 1 })}>
      <Icon name="NotebookPen" size={13} color={colors.foregroundMuted} />
      <Text style={{ fontSize: small, fontWeight: "600", color: typeColor }}>{t(TYPE_LABEL[type])}</Text>
      <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, fontSize: base, color: colors.foreground }}>{note.title}</Text>
      {designPill ? <Pressable accessibilityRole="button" accessibilityLabel={designPill}
        onPress={event => { event?.stopPropagation?.(); openDesignDialog(note.itemId, agentId); }}
        style={state => ({ flexDirection: "row", alignItems: "center", gap: 4, paddingHorizontal: 7, paddingVertical: 2, borderRadius: 6, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface2, opacity: state.pressed ? 0.7 : 1 })}>
        <Icon name="Palette" size={11} color={accentMark} />
        <Text style={{ fontSize: small, fontWeight: "600", color: accentText }}>{designPill}</Text>
      </Pressable> : null}
      <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: status }} />
      <Text style={{ fontSize: small, color: colors.foregroundMuted }}>{t(STATUS_LABEL[note.status])}</Text>
    </Pressable>
    {dialogView}
  </View>;
}

/**
 * Links this Space to a note: pick an existing task (always freshly loaded on open) or create one from
 * the conversation draft. Separating the two modes keeps mobile uncluttered and prevents dashboard loads
 * from cancelling the slower AI draft request.
 */
function BindPicker({ theme, client, agentId, workspaceId, open, onOpenChange, onBound }: {
  theme: PluginTheme; client: PluginClientContext; agentId: string; workspaceId: string; open: boolean;
  onOpenChange(open: boolean): void; onBound(note: ChatNote): void;
}) {
  useI18n({ full: open });
  const { colors } = theme;
  const fontSize = (theme as SizedTheme).fontSize;
  const small = Math.max(12, fontSize?.sm ?? 12), base = Math.max(13, fontSize?.base ?? 13);
  const accentText = toneColor(theme, "accent", "text");
  const accentSoft = toneColor(theme, "accent", "soft");
  const accentLine = toneColor(theme, "accent", "line");
  const [tab, setTab] = useState<"existing" | "new">("existing");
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
  const [drafting, setDrafting] = useState(false);
  const [draftReady, setDraftReady] = useState(false);
  const dirtyRef = useRef({ title: false, body: false, pool: false, type: false });

  // Reset transient inputs when the dialog closes so reopening starts clean.
  useEffect(() => {
    if (open) return;
    setTab("existing");
    setSearch("");
    setError(null);
    setDrafting(false);
    setDraftReady(false);
    setDraftTitle("");
    setDraftBody("");
    setPoolId(null);
    setWorkType("requirement");
    dirtyRef.current = { title: false, body: false, pool: false, type: false };
  }, [open]);

  // Always refresh tasks and projects on every open so newly created tasks show up immediately.
  useEffect(() => {
    if (!open) return;
    let live = true;
    setLoadingItems(true);
    setError(null);
    client.rpc(readDashboardRpc, {}).then(result => {
      if (!live || result.unchanged) return;
      setItems(result.boards
        .flatMap(board => board.items)
        .filter(item => item.kind === "task" && item.deletedAt === null)
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)));
    }, failure => {
      if (live) setError(failure instanceof Error ? failure.message : String(failure));
    }).finally(() => {
      if (live) setLoadingItems(false);
    });
    client.rpc(readTaxonomyRpc, {}).then(value => { if (live) setPools(value.pools); }, () => undefined);
    return () => { live = false; };
  }, [client, open]);

  // Independent draft extraction effect: never cancelled when the faster dashboard query finishes.
  useEffect(() => {
    if (!open) return;
    let live = true;
    setDrafting(true);
    setDraftReady(false);
    client.rpc(spaceDraftRpc, { agentId }).then(value => {
      if (!live) return;
      if (!dirtyRef.current.type) setWorkType(value.workType);
      if (!dirtyRef.current.title) setDraftTitle(value.title);
      if (!dirtyRef.current.body) setDraftBody(value.body);
      if (!dirtyRef.current.pool) setPoolId(value.poolId ?? null);
      setDraftReady(true);
    }, () => undefined).finally(() => {
      if (live) setDrafting(false);
    });
    return () => { live = false; };
  }, [client, open, agentId]);

  const poolNames = useMemo(() => new Map(pools.map(pool => [pool.id, pool.name])), [pools]);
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
      await client.rpc(bindWorkspaceRpc, { itemId: item.id, sourceProjectId: item.projectId, workspaceId });
      onBound({ projectId: item.projectId, itemId: item.id, title: item.title, status: item.status, workType: item.workType ?? null });
      onOpenChange(false);
    } catch (failure) { setError(failure instanceof Error ? failure.message : String(failure)); }
    finally { setBusy(false); }
  };

  const create = async () => {
    const title = draftTitle.trim();
    if (!title || busy) return;
    setBusy(true); setError(null);
    try {
      const record = await client.rpc(bindNewNoteRpc, {
        workspaceId, title, body: draftBody, workType,
        poolId: poolId ?? undefined,
      });
      if (!record.itemId) throw new Error(t("launchUi.requestFailed"));
      onBound({ projectId: INBOX_PROJECT_ID, itemId: record.itemId, title, status: "todo", workType });
      onOpenChange(false);
    } catch (failure) { setError(failure instanceof Error ? failure.message : String(failure)); }
    finally { setBusy(false); }
  };

  const input = {
    paddingHorizontal: 11,
    paddingVertical: 8,
    borderRadius: 8,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.surface1,
    color: colors.foreground,
    fontSize: base,
  };
  const chip = (selected: boolean) => (state: { pressed: boolean }) => ({
    paddingHorizontal: 11,
    paddingVertical: 6,
    borderRadius: 8,
    borderWidth: 1,
    borderColor: selected ? accentLine : colors.border,
    backgroundColor: selected ? accentSoft : colors.surface1,
    opacity: state.pressed ? 0.75 : 1,
  });

  return <Modal open={open} title={t("boot.chatFooterBindTitle")} onOpenChange={onOpenChange}>
    <Modal.Content>
      <AvoidView behavior={Platform?.OS === "ios" ? "padding" : undefined} style={{ gap: 12, paddingBottom: 8 }}>
        <View accessibilityRole="tablist" style={{ flexDirection: "row", padding: 3, gap: 4, borderRadius: 10, backgroundColor: colors.surface2 }}>
          {([
            { id: "existing", label: t("boot.chatFooterTabExisting") },
            { id: "new", label: t("boot.chatFooterTabNew") },
          ] as const).map(option => {
            const active = tab === option.id;
            return <Pressable key={option.id} accessibilityRole="tab" accessibilityLabel={option.label} accessibilityState={{ selected: active }}
              onPress={() => setTab(option.id)}
              style={({ pressed }) => ({
                flex: 1, minHeight: 34, alignItems: "center", justifyContent: "center", borderRadius: 8,
                backgroundColor: active ? colors.surface0 : pressed ? colors.surface1 : "transparent",
                borderWidth: active ? 1 : 0, borderColor: colors.border,
              })}>
              <Text style={{ fontSize: small, fontWeight: active ? "600" : "500", color: active ? colors.foreground : colors.foregroundMuted }}>{option.label}</Text>
            </Pressable>;
          })}
        </View>

        {error ? <View style={{ paddingHorizontal: 10, paddingVertical: 8, borderRadius: 8, backgroundColor: toneColor(theme, "danger", "soft"), borderWidth: 1, borderColor: toneColor(theme, "danger", "line") }}>
          <Text style={{ color: toneColor(theme, "danger", "text"), fontSize: small }}>{error}</Text>
        </View> : null}

        {tab === "existing" ? <View style={{ gap: 10 }}>
          <InlineInput theme={theme} value={search} onChangeText={setSearch} placeholder={t("boot.chatFooterBindSearch")} accessibilityLabel={t("boot.chatFooterBindSearch")} style={input} />
          <ScrollView style={{ maxHeight: 380 }} keyboardShouldPersistTaps="handled" contentContainerStyle={{ gap: 8, paddingBottom: 4 }}>
            {loadingItems && items === null && !error ? <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 8, paddingVertical: 20 }}>
              <ActivityIndicator size="small" color={colors.foregroundMuted} />
              <Text style={{ color: colors.foregroundMuted, fontSize: small }}>{t("boot.chatFooterBindLoading")}</Text>
            </View> : null}
            {items !== null && !rows.length ? <View style={{ alignItems: "center", gap: 10, paddingVertical: 20 }}>
              <Text style={{ color: colors.foregroundMuted, fontSize: small }}>{t("boot.chatFooterBindEmpty")}</Text>
              <Pressable accessibilityRole="button" accessibilityLabel={t("boot.chatFooterTabNew")} onPress={() => setTab("new")}
                style={state => ({ paddingHorizontal: 12, paddingVertical: 7, borderRadius: 8, borderWidth: 1, borderColor: accentLine, backgroundColor: accentSoft, opacity: state.pressed ? 0.75 : 1 })}>
                <Text style={{ fontSize: small, fontWeight: "600", color: accentText }}>{t("boot.chatFooterTabNew")}</Text>
              </Pressable>
            </View> : null}
            {rows.map(item => {
              const itemType = item.workType ?? "requirement";
              const itemTypeColor = itemType === "bug" ? colors.statusWarning : itemType === "chore" ? colors.foregroundMuted : accentText;
              const statusDot = item.status === "done" ? colors.statusSuccess : item.status === "doing" ? accentMarkFor(theme) : colors.foregroundMuted;
              const poolLabel = item.poolId ? poolNames.get(item.poolId) : null;
              return <Pressable key={item.id} accessibilityRole="button" accessibilityLabel={t("boot.chatFooterBindTo", { title: item.title })} disabled={busy}
                onPress={() => void bind(item)}
                style={state => ({
                  gap: 5, paddingHorizontal: 12, paddingVertical: 10, borderRadius: 10, borderWidth: 1,
                  borderColor: colors.border, backgroundColor: state.pressed ? colors.surface2 : colors.surface1, opacity: busy ? 0.6 : 1,
                })}>
                <Text numberOfLines={2} style={{ color: colors.foreground, fontSize: base, fontWeight: "500", lineHeight: 20 }}>{item.title}</Text>
                <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                  <Text style={{ fontSize: small, fontWeight: "600", color: itemTypeColor }}>{t(TYPE_LABEL[itemType])}</Text>
                  {poolLabel ? <>
                    <Text style={{ fontSize: small, color: colors.foregroundMuted }}>·</Text>
                    <Text numberOfLines={1} style={{ fontSize: small, color: colors.foregroundMuted, flexShrink: 1 }}>{poolLabel}</Text>
                  </> : null}
                  <Text style={{ fontSize: small, color: colors.foregroundMuted }}>·</Text>
                  <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: statusDot }} />
                  <Text style={{ fontSize: small, color: colors.foregroundMuted }}>{t(STATUS_LABEL[item.status])}</Text>
                </View>
              </Pressable>;
            })}
          </ScrollView>
        </View> : <View style={{ gap: 12 }}>
          {drafting ? <View style={{ flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: 10, paddingVertical: 8, borderRadius: 8, backgroundColor: colors.surface2 }}>
            <ActivityIndicator size="small" color={accentText} />
            <Text style={{ color: colors.foregroundMuted, fontSize: small, flex: 1 }}>{t("boot.chatFooterNewDrafting")}</Text>
          </View> : draftReady ? <Text style={{ color: colors.foregroundMuted, fontSize: small, lineHeight: 18 }}>{t("boot.chatFooterNewHint")}</Text> : null}

          <View style={{ gap: 6 }}>
            <Text style={{ color: colors.foregroundMuted, fontSize: small, fontWeight: "600" }}>{t("editor.title")}</Text>
            <InlineInput theme={theme} value={draftTitle} onChangeText={value => { dirtyRef.current.title = true; setDraftTitle(value); }}
              accessibilityLabel={t("boot.chatFooterNewPlaceholder")} placeholder={t("boot.chatFooterNewPlaceholder")} style={input} />
          </View>

          <View style={{ gap: 6 }}>
            <Text style={{ color: colors.foregroundMuted, fontSize: small, fontWeight: "600" }}>{t("editor.body")}</Text>
            <InlineInput theme={theme} value={draftBody} onChangeText={value => { dirtyRef.current.body = true; setDraftBody(value); }}
              accessibilityLabel={t("boot.chatFooterNewBody")} multiline maxHeight={180} minHeight={96}
              placeholder={t("boot.chatFooterNewBodyPlaceholder")} style={input} />
          </View>

          <View style={{ gap: 6 }}>
            <Text style={{ color: colors.foregroundMuted, fontSize: small, fontWeight: "600" }}>{t("boot.chatFooterNewPool")}</Text>
            <ScrollView horizontal showsHorizontalScrollIndicator={false} style={{ flexGrow: 0 }} contentContainerStyle={{ flexDirection: "row", gap: 6 }}>
              <Pressable accessibilityRole="button" accessibilityLabel={t("boot.chatFooterInbox")} onPress={() => { dirtyRef.current.pool = true; setPoolId(null); }} style={chip(poolId === null)}>
                <Text style={{ fontSize: small, fontWeight: poolId === null ? "600" : "400", color: poolId === null ? accentText : colors.foregroundMuted }}>{t("boot.chatFooterInbox")}</Text>
              </Pressable>
              {pools.map(pool => <Pressable key={pool.id} accessibilityRole="button" accessibilityLabel={pool.name} onPress={() => { dirtyRef.current.pool = true; setPoolId(pool.id); }} style={chip(poolId === pool.id)}>
                <Text style={{ fontSize: small, fontWeight: poolId === pool.id ? "600" : "400", color: poolId === pool.id ? accentText : colors.foregroundMuted }}>{pool.name}</Text>
              </Pressable>)}
            </ScrollView>
          </View>

          <View style={{ gap: 6 }}>
            <Text style={{ color: colors.foregroundMuted, fontSize: small, fontWeight: "600" }}>{t("boot.chatFooterNewType")}</Text>
            <View style={{ flexDirection: "row", gap: 8 }}>
              {workTypeSchema.options.map(option => <Pressable key={option} accessibilityRole="button" accessibilityLabel={t(TYPE_LABEL[option])} onPress={() => { dirtyRef.current.type = true; setWorkType(option); }} style={chip(workType === option)}>
                <Text style={{ fontSize: small, fontWeight: workType === option ? "600" : "400", color: workType === option ? accentText : colors.foregroundMuted }}>{t(TYPE_LABEL[option])}</Text>
              </Pressable>)}
            </View>
          </View>

          <Pressable accessibilityRole="button" accessibilityLabel={t("boot.chatFooterNewAction")} disabled={busy || !draftTitle.trim()} onPress={() => void create()}
            style={state => ({ alignItems: "center", justifyContent: "center", minHeight: 42, borderRadius: 10, marginTop: 2, backgroundColor: colors.accent, opacity: busy || !draftTitle.trim() ? 0.5 : state.pressed ? 0.8 : 1 })}>
            <Text style={{ color: colors.accentForeground, fontSize: base, fontWeight: "600" }}>{t("boot.chatFooterNewAction")}</Text>
          </Pressable>
        </View>}
      </AvoidView>
    </Modal.Content>
  </Modal>;
}

function accentMarkFor(theme: PluginTheme): string {
  return toneColor(theme, "accent", "mark");
}
