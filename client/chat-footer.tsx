import type { PluginTheme } from "@getpaseo/plugin";
import type { PluginClientContext, PluginHostProps, PluginOpenScreenInput } from "@getpaseo/plugin/client";
import { Icon, Modal, ScrollView } from "@getpaseo/plugin/client/react-native";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import * as ReactNative from "react-native";
import { KeyboardAvoidingView, Platform, Pressable, Text, View } from "react-native";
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
 * Links this Space to a note: pick one that exists, or let the conversation draft a new one. The draft is only a
 * starting point — title, body, 需求池 and 类型 are the person's to edit before it is written and linked.
 */
function BindPicker({ theme, client, agentId, workspaceId, open, onOpenChange, onBound }: {
  theme: PluginTheme; client: PluginClientContext; agentId: string; workspaceId: string; open: boolean;
  onOpenChange(open: boolean): void; onBound(note: ChatNote): void;
}) {
  useI18n({ full: open });
  const { colors } = theme;
  const fontSize = (theme as SizedTheme).fontSize;
  const small = Math.max(12, fontSize?.sm ?? 12), base = Math.max(13, fontSize?.base ?? 13);
  const [items, setItems] = useState<BoardItem[] | null>(null), [search, setSearch] = useState("");
  const [pools, setPools] = useState<Pool[]>([]);
  const [poolId, setPoolId] = useState<string | null>(null), [workType, setWorkType] = useState<WorkType>("requirement");
  const [busy, setBusy] = useState(false), [error, setError] = useState<string | null>(null);
  const [drafting, setDrafting] = useState(false);
  useEffect(() => {
    if (!open || items) return;
    let live = true;
    client.rpc(readDashboardRpc, {}).then(result => {
      if (!live || result.unchanged) return;
      setItems(result.boards.flatMap(board => board.items).filter(item => item.kind === "task" && item.deletedAt === null).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)));
    }, failure => { if (live) setError(failure instanceof Error ? failure.message : String(failure)); });
    client.rpc(readTaxonomyRpc, {}).then(value => { if (live) setPools(value.pools); }, () => undefined);
    setDrafting(true);
    client.rpc(spaceDraftRpc, { agentId }).then(value => {
      if (!live) return;
      setWorkType(value.workType);
      setDraftTitle(value.title); setDraftBody(value.body);
      setPoolId(value.poolId ?? null);
    }, () => undefined).finally(() => { if (live) setDrafting(false); });
    return () => { live = false; };
  }, [client, open, items, agentId]);
  const [draftTitle, setDraftTitle] = useState(""), [draftBody, setDraftBody] = useState("");
  const needle = search.trim().toLowerCase();
  const rows = useMemo(() => (items ?? []).filter(item => !needle || `${item.title} ${item.tags?.join(" ") ?? ""}`.toLowerCase().includes(needle)).slice(0, CANDIDATES), [items, needle]);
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
  const input = { paddingHorizontal: 10, paddingVertical: 7, borderRadius: 8, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface1, color: colors.foreground, fontSize: base };
  const chip = (selected: boolean) => (state: { pressed: boolean }) => ({ paddingHorizontal: 9, paddingVertical: 4, borderRadius: 7, borderWidth: 1,
    borderColor: selected ? colors.accent : colors.border, backgroundColor: selected ? colors.surface2 : colors.surface1, opacity: state.pressed ? 0.7 : 1 });
  return <Modal open={open} title={t("boot.chatFooterBindTitle")} onOpenChange={onOpenChange}>
    <Modal.Content>
      <AvoidView behavior={Platform?.OS === "ios" ? "padding" : undefined} style={Platform?.OS === "web" ? undefined : { flex: 1 }}>
      <Text style={{ color: colors.foregroundMuted, fontSize: small, lineHeight: 16 }}>{t("boot.chatFooterNewHint")}</Text>
      {drafting ? <Text style={{ color: colors.foregroundMuted, fontSize: small }}>{t("boot.chatFooterNewDrafting")}</Text> : null}
      <Text style={{ color: colors.foregroundMuted, fontSize: small, fontWeight: "600" }}>{t("editor.title")}</Text>
      <InlineInput theme={theme} value={draftTitle} onChangeText={setDraftTitle} accessibilityLabel={t("boot.chatFooterNewPlaceholder")} placeholder={t("boot.chatFooterNewPlaceholder")} style={input} />
      <Text style={{ color: colors.foregroundMuted, fontSize: small, fontWeight: "600" }}>{t("editor.body")}</Text>
      <InlineInput theme={theme} value={draftBody} onChangeText={setDraftBody} accessibilityLabel={t("boot.chatFooterNewBody")} multiline maxHeight={200} minHeight={96}
        placeholder={t("boot.chatFooterNewPlaceholder")} style={input} />
      <Text style={{ color: colors.foregroundMuted, fontSize: small, fontWeight: "600" }}>{t("editor.filing")}</Text>
      <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ flexDirection: "row", gap: 6 }}>
        <Pressable accessibilityRole="button" accessibilityLabel={t("boot.chatFooterInbox")} onPress={() => setPoolId(null)} style={chip(poolId === null)}>
          <Text style={{ fontSize: small, color: poolId === null ? colors.foreground : colors.foregroundMuted }}>{t("boot.chatFooterInbox")}</Text>
        </Pressable>
        {pools.map(pool => <Pressable key={pool.id} accessibilityRole="button" accessibilityLabel={pool.name} onPress={() => setPoolId(pool.id)} style={chip(poolId === pool.id)}>
          <Text style={{ fontSize: small, color: poolId === pool.id ? colors.foreground : colors.foregroundMuted }}>{pool.name}</Text>
        </Pressable>)}
      </ScrollView>
      <View style={{ flexDirection: "row", gap: 6 }}>
        {workTypeSchema.options.map(option => <Pressable key={option} accessibilityRole="button" accessibilityLabel={t(TYPE_LABEL[option])} onPress={() => setWorkType(option)} style={chip(workType === option)}>
          <Text style={{ fontSize: small, color: workType === option ? colors.foreground : colors.foregroundMuted }}>{t(TYPE_LABEL[option])}</Text>
        </Pressable>)}
      </View>
      <Pressable accessibilityRole="button" accessibilityLabel={t("boot.chatFooterNewAction")} disabled={busy || !draftTitle.trim()} onPress={() => void create()}
        style={state => ({ alignItems: "center", paddingVertical: 9, borderRadius: 8, backgroundColor: colors.accent, opacity: busy || !draftTitle.trim() ? 0.5 : state.pressed ? 0.8 : 1 })}>
        <Text style={{ color: colors.accentForeground, fontSize: base, fontWeight: "600" }}>{t("boot.chatFooterNewAction")}</Text>
      </Pressable>
      {error ? <Text style={{ color: colors.statusDanger, fontSize: small }}>{error}</Text> : null}
      <View style={{ height: 1, backgroundColor: colors.border, marginVertical: 4 }} />
      <InlineInput theme={theme} value={search} onChangeText={setSearch} placeholder={t("boot.chatFooterBindSearch")} accessibilityLabel={t("boot.chatFooterBindSearch")} style={input} />
      <ScrollView style={{ maxHeight: 300 }}>
        {items === null && !error ? <Text style={{ color: colors.foregroundMuted, fontSize: small }}>{t("boot.chatFooterBindLoading")}</Text> : null}
        {items !== null && !rows.length ? <Text style={{ color: colors.foregroundMuted, fontSize: small }}>{t("boot.chatFooterBindEmpty")}</Text> : null}
        {rows.map(item => <Pressable key={item.id} accessibilityRole="button" accessibilityLabel={t("boot.chatFooterBindTo", { title: item.title })} disabled={busy}
          onPress={() => void bind(item)}
          style={state => ({ marginTop: 6, paddingHorizontal: 10, paddingVertical: 8, borderRadius: 8, borderWidth: 1, borderColor: colors.border, backgroundColor: state.pressed ? colors.surface2 : colors.surface1, opacity: busy ? 0.6 : 1 })}>
          <Text numberOfLines={1} style={{ color: colors.foreground, fontSize: base }}>{item.title}</Text>
        </Pressable>)}
      </ScrollView>
      </AvoidView>
    </Modal.Content>
  </Modal>;
}
