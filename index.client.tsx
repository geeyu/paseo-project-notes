import { createClientI18n, useI18n } from "./client/i18n-client";
import { boot as bootEn } from "./shared/locales/en.json";
import { boot as bootZh } from "./shared/locales/zh-CN.json";
import { t } from "./shared/text";
import type { PluginClientContext, PluginCommandCapabilities, PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { SidebarRow } from "@getpaseo/plugin/client/ui";
import { createChunkLoader, lazySurfaces } from "./client/lazy-chunk";
import { getClientChunk } from "./shared/ui-chunk";
import { QUICK_CHUNK } from "./shared/generated/quick-chunk-manifest";
import { UI_CHUNK } from "./shared/generated/ui-chunk-manifest";
import { contributePromptPills } from "./client/composer-pills";
import { notesAttachmentSource } from "./shared/composer-boot";
import { showComposerNotice } from "./client/composer-notice";
import { createAgentDirectory } from "./client/agent-directory";
import { ChatNoteFooter, type ChatFooterProps } from "./client/chat-footer";
import { createQuickStore } from "./client/quick-store";
import type { QuickActions } from "./client/quick-send";
import { createElement, useEffect, useRef, useSyncExternalStore, type ComponentType } from "react";
import { Animated, Easing, Platform, Text, View } from "react-native";
import type { AgentDirectory } from "./client/agent-directory";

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
    <Text style={{ fontSize: 11, color: "#8A8F98", fontVariant: ["tabular-nums"] }}>{count}</Text>
  </View>;
}

/** Sidebar row with the work that is moving and the work that is done, so the tab reports without opening it. */
function NotesSidebar({ currentScreen, openScreen, directory }: PluginSidebarItemProps & { directory: AgentDirectory }) {
  useI18n();
  // Same three states Better Paseo's Tasks row counts, read from the live agent directory: no board polling, and the
  // spinner exists only while an agent is actually running.
  useSyncExternalStore(listener => directory.subscribe(listener), () => directory.version(), () => directory.version());
  const agents = directory.ready() ? directory.list() : [];
  const count = (match: (agent: (typeof agents)[number]) => boolean) => new Set(agents.filter(agent => agent.itemId && match(agent)).map(agent => agent.itemId)).size;
  const running = count(agent => agent.status === "running" || agent.status === "initializing");
  const needs = count(agent => agent.pending.length > 0 || agent.attention === "permission");
  const review = count(agent => agent.attention !== null && agent.attention !== "permission");
  const trailing = running || needs || review ? <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
    {needs ? <Dot color="#F59E0B" count={needs} label={t("boot.dotNeeds", { count: needs })} /> : null}
    {running ? <Dot color="#3B82F6" ring spin count={running} label={t("boot.dotRunning", { count: running })} /> : null}
    {review ? <Dot color="#22C55E" count={review} label={t("boot.dotReview", { count: review })} /> : null}
  </View> : undefined;
  return <SidebarRow label={t("boot.screenTitle")} icon="NotebookPen" active={currentScreen?.screenId === "notes"} trailing={trailing} onPress={() => openScreen({ screenId: "notes" })} />;
}
function openNotes(host: PluginCommandCapabilities) {
  if (typeof host.openScreen === "function") host.openScreen({ screenId: "notes" }); else host.openSurface("notes");
}
/** The standalone designs entry sits right under 「项目」: one tap opens the design library without the board. */
function DesignsSidebar({ currentScreen, openScreen }: PluginSidebarItemProps) {
  useI18n();
  return <SidebarRow label={t("boot.designsScreenTitle")} icon="Palette" active={currentScreen?.screenId === "designs"} onPress={() => openScreen({ screenId: "designs" })} />;
}
export default function contribute(client: PluginClientContext) {
  // Only views opened later need the full catalog; the resident stub draws boot text.
  const i18n = createClientI18n(client, { pluginId: "project-notes", boot: { "zh-CN": { boot: bootZh }, en: { boot: bootEn } }, load: "lazy" });
  const lazy = lazySurfaces(client, { rpc: getClientChunk, manifest: UI_CHUNK, label: () => t("boot.name"), text: i18n });
  // The one-tap send and the /notes capture: a small chunk fetched with the first use, in the stub's boot text (it
  // does not wait for the full catalog, which only the views need).
  const quickChunk = createChunkLoader(client, { rpc: getClientChunk, manifest: QUICK_CHUNK, label: () => t("boot.name"),
    text: { ready: () => Promise.resolve(), translator: () => i18n.translator(), subscribe: listener => i18n.subscribe(listener) } });
  const actions = () => quickChunk.load() as unknown as Promise<QuickActions>;
  // One live copy of the agent directory and of the quick prompt list, shared by the pills and the board (task-card
  // status, the quick prompt manager), which get them as a prop.
  const openSettings = () => {
    try { if (typeof client.openSettings === "function") client.openSettings("language"); } catch { /* older hosts have no settings screen */ }
  };
  const services = { directory: createAgentDirectory(client.paseo), quick: createQuickStore(client), openSettings };
  const withServices = (Lazy: ComponentType<any>) => function NotesView(props: object) {
    return createElement(Lazy, { ...props, services });
  };
  // The notes surface carries the one-time first-run guide inside the UI chunk; the boot stub stays dependency-light.
  const NotesSurface = withServices(lazy("notes"));
  const PromptScreen = lazy("prompts"), NotesWorkspacePanel = withServices(lazy("project-notes"));
  const DesignsScreen = lazy("designs");
  const removers: (() => void)[] = [];
  const own = (remove: () => void) => { removers.push(remove); };
  if (typeof client.addScreen === "function") {
    own(client.addScreen({ id: "notes", title: () => t("boot.screenTitle"), Component: NotesSurface }));
    own(client.addScreen({ id: "prompts", title: () => t("boot.promptsTitle"), Component: PromptScreen }));
    own(client.addScreen({ id: "designs", title: () => t("boot.designsScreenTitle"), Component: DesignsScreen }));
  } else {
    own(client.addSurface("notes", NotesSurface));
    own(client.addSurface("prompts", props => <PromptScreen {...props} params={{}} />));
    own(client.addSurface("designs", DesignsScreen));
  }
  const Sidebar = (props: PluginSidebarItemProps) => <NotesSidebar {...props} directory={services.directory} />;
  if (typeof client.addSidebarHeaderItem === "function") {
    own(client.addSidebarHeaderItem({ id: "notes", title: t("boot.screenTitle"), Component: Sidebar }));
    own(client.addSidebarHeaderItem({ id: "designs", title: t("boot.designsScreenTitle"), Component: DesignsSidebar }));
  } else {
    own(client.addSidebarItem({ id: "notes", title: t("boot.screenTitle"), icon: "NotebookPen", surface: "notes" }));
    own(client.addSidebarItem({ id: "designs", title: t("boot.designsScreenTitle"), icon: "Palette", surface: "designs" }));
  }
  // Paseo 0.21 draws plugin footers under a chat's timeline: the note this conversation started from, one tap away.
  // Declared structurally: 0.20 hosts have no such contribution and simply never call it.
  const footers = client as PluginClientContext & { addChatFooterItem?: (contribution: { id: string; Component: ComponentType<ChatFooterProps> }) => () => void };
  if (typeof footers.addChatFooterItem === "function") own(footers.addChatFooterItem({ id: "note", Component: props => <ChatNoteFooter {...props} client={client} directory={services.directory} /> }));
  // The Explorer only on web: Paseo 0.13 phones host Explorer tabs too, but a closed Explorer stays mounted there, so the board
  // would keep polling out of sight.
  own(client.addWorkspacePanel({ id: "project-notes", title: t("boot.name"), icon: "NotebookPen", context: "workspace", locations: Platform.OS === "web" ? ["workspace", "explorer"] : ["workspace"], Component: NotesWorkspacePanel }));
  own(i18n.localized(() => client.addCommandCenterItem({ id: "open-notes", title: t("boot.openNotes"), icon: "NotebookPen", context: "global", keywords: ["notes", "tasks", "prompts", "ideas", t("boot.keywordBrand"), t("boot.keywordNotes")], onSelect: openNotes })));
  own(i18n.localized(() => client.addCommandCenterItem({ id: "open-project-notes", title: t("boot.openProjects"), icon: "NotebookPen", context: "workspace", keywords: ["notes", t("boot.keywordProjects"), t("boot.keywordTasks")], onSelect({ openPanel }) { openPanel("project-notes"); } })));
  own(i18n.localized(() => client.addSlashCommand({ name: "notes", description: t("boot.notesDescription"), argumentHint: t("boot.notesArgument"), context: "workspace", async onSubmit(context) {
    if (!context.args.trim()) { context.openPanel("project-notes"); return; }
    await (await actions()).captureNote(context.args);
    showComposerNotice(context.paseo, t("boot.noteSaved"));
  } })));
  own(i18n.localized(() => client.addSlashCommand({ name: "prompt", description: t("boot.promptDescription"), argumentHint: t("boot.promptArgument"), context: "agent", onSubmit(context) {
    if (typeof context.openScreen === "function") context.openScreen({ screenId: "prompts", params: { agentId: context.agent.id, query: context.args.trim().slice(0, 300) } });
    else context.openSurface("prompts");
  } })));
  if (typeof client.addAttachmentSource === "function") own(i18n.localized(() => client.addAttachmentSource(notesAttachmentSource())));
  if (typeof client.addSettingsScreen === "function") own(client.addSettingsScreen({ id: "language", title: t("boot.settingsTitle"), icon: "Settings2", Component: lazy("language") }));
  const stopPills = contributePromptPills(client, lazy("prompt-popover"), services, actions);
  let stopped = false;
  return () => {
    if (stopped) return;
    stopped = true;
    const failures: unknown[] = [];
    for (const remove of [stopPills, ...removers.reverse(), () => services.directory.dispose(), () => services.quick.dispose(), () => i18n.dispose()]) {
      try { remove(); } catch (error) { failures.push(error); }
    }
    if (failures.length) throw new AggregateError(failures, t("boot.unloadFailed"));
  };
}
