import type { PluginTheme } from "@getpaseo/plugin";
import { usePaseo, useRpc } from "@getpaseo/plugin/client";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef } from "react";
import { Platform, Text, View } from "react-native";
import { mountCanvas, type CanvasApi, type CanvasHandle } from "../canvas/client/canvas";
import { pickZip } from "../canvas/client/files";
import en from "../canvas/client/locales/en.json";
import zhCN from "../canvas/client/locales/zh-CN.json";
import {
  addComment,
  deleteComment,
  deleteDesign,
  editText,
  exportDesign,
  getDesign,
  getDesignVersion,
  handoffDesign,
  importDesign,
  listDesigns,
  markCommentsSent,
  moveArtboard,
  moveElement,
  publishDesign,
  renameDesign,
  saveTweaks,
  updateComment,
} from "../canvas/shared/rpc";
import type { DesignLibraryEntryView } from "../shared/report";
import { currentLanguage } from "../shared/i18n";
import { fontSize, space } from "./kit";
import { t } from "../shared/text";

const MESSAGES: Record<string, string> = zhCN as Record<string, string>;
const MESSAGES_EN: Record<string, string> = en as Record<string, string>;

/** The canvas's own vocabulary, interpolating `{{name}}` the way its translations expect. */
function translate(key: string, values?: Record<string, string>): string {
  const catalog = currentLanguage().toLowerCase().startsWith("en") ? MESSAGES_EN : MESSAGES;
  const raw = catalog[key] ?? MESSAGES[key] ?? key;
  if (!values) return raw;
  return raw.replace(/\{\{\s*(\w+)\s*\}\}/g, (_, name: string) => values[name] ?? "");
}

/** The synthetic workspace id the canvas server resolves to this design's folder (live repository or snapshot library). */
export function canvasWorkspaceId(entry: Pick<DesignLibraryEntryView, "key" | "live">): string {
  return `${entry.live ? "pn:key" : "pn:snap"}:${entry.key}`;
}

/**
 * The design canvas embedded in the project plugin's design page: same renderer, comments, run mode and
 * review stream as the design canvas plugin, mounted over the RPCs that live in this plugin now.
 */
export function DesignCanvasView({ theme, entry, onConnectionError }: {
  theme: PluginTheme;
  entry: DesignLibraryEntryView;
  onConnectionError?(message: string | null): void;
}) {
  const workspaceId = canvasWorkspaceId(entry);
  const paseo = usePaseo();
  const queryClient = useQueryClient();
  const hostRef = useRef<View>(null);
  const handleRef = useRef<CanvasHandle | null>(null);
  const callList = useRpc(listDesigns), callGet = useRpc(getDesign), callVersion = useRpc(getDesignVersion);
  const callAddComment = useRpc(addComment), callUpdateComment = useRpc(updateComment), callDeleteComment = useRpc(deleteComment);
  const callMarkSent = useRpc(markCommentsSent), callMoveElement = useRpc(moveElement), callEditText = useRpc(editText);
  const callSaveTweaks = useRpc(saveTweaks), callMoveArtboard = useRpc(moveArtboard), callRename = useRpc(renameDesign);
  const callDelete = useRpc(deleteDesign), callExport = useRpc(exportDesign), callImport = useRpc(importDesign);
  const callPublish = useRpc(publishDesign), callHandoff = useRpc(handoffDesign);
  const latest = useRef({ callList, callGet, callVersion, callAddComment, callUpdateComment, callDeleteComment, callMarkSent, callMoveElement, callEditText, callSaveTweaks, callMoveArtboard, callRename, callDelete, callExport, callImport, callPublish, callHandoff, paseo, agentId: entry.agentId ?? null, onConnectionError });
  latest.current = { callList, callGet, callVersion, callAddComment, callUpdateComment, callDeleteComment, callMarkSent, callMoveElement, callEditText, callSaveTweaks, callMoveArtboard, callRename, callDelete, callExport, callImport, callPublish, callHandoff, paseo, agentId: entry.agentId ?? null, onConnectionError };

  const api = useMemo<CanvasApi>(() => ({
    listDesigns: () => latest.current.callList({ workspaceId }),
    getDesign: (slug) => latest.current.callGet({ workspaceId, slug }),
    getDesignVersion: async (slug) => (await latest.current.callVersion({ workspaceId, slug })).version,
    addComment: async (slug, body, anchor) => (await latest.current.callAddComment({ workspaceId, slug, body, anchor })).comment,
    updateComment: async (slug, id, patch) => (await latest.current.callUpdateComment({ workspaceId, slug, id, ...patch })).comment,
    deleteComment: async (slug, id) => { await latest.current.callDeleteComment({ workspaceId, slug, id }); },
    markSent: async (slug, ids) => { await latest.current.callMarkSent({ workspaceId, slug, ids }); },
    moveElement: (slug, artboardId, dcId, style, expected) => latest.current.callMoveElement({ workspaceId, slug, artboardId, dcId, style, expected }),
    editText: (slug, artboardId, target, before, after, expected) => latest.current.callEditText({ workspaceId, slug, artboardId, target, before, after, expected }),
    saveTweaks: (slug, values) => latest.current.callSaveTweaks({ workspaceId, slug, values }),
    moveArtboard: async (slug, artboardId, position) => { await latest.current.callMoveArtboard({ workspaceId, slug, artboardId, position }); },
    renameDesign: async (slug, title) => { await latest.current.callRename({ workspaceId, slug, title }); },
    deleteDesign: async (slug) => {
      const result = await latest.current.callDelete({ workspaceId, slug });
      void queryClient.invalidateQueries({ queryKey: ["project-notes", "design-library", "list"] });
      return result.trashedTo;
    },
    exportDesign: (slug) => latest.current.callExport({ workspaceId, slug }),
    importDesign: async (base64) => {
      const result = await latest.current.callImport({ workspaceId, base64 });
      void queryClient.invalidateQueries({ queryKey: ["project-notes", "design-library", "list"] });
      return result;
    },
    pickZip,
    publishDesign: (slug, title) => latest.current.callPublish({ workspaceId, slug, ...(title ? { title } : {}) }),
    handoffDesign: async (slug, reportUrl) => (await latest.current.callHandoff({ workspaceId, slug, ...(reportUrl ? { reportUrl } : {}) })).prompt,
    sendToAgent: async (text) => {
      const agentId = latest.current.agentId;
      if (!agentId) throw new Error(translate("noAgent"));
      await latest.current.paseo.agents.ref(agentId).send(text);
    },
    startDesign: async () => {
      throw new Error(translate("startDesignNeedsTask"));
    },
    startImplementation: async ({ prompt }) => {
      const agentId = latest.current.agentId;
      if (!agentId) throw new Error(translate("noAgent"));
      await latest.current.paseo.agents.ref(agentId).send(prompt);
      queryClient.invalidateQueries({ queryKey: ["project-notes", "design-library", "list"] }).catch(() => undefined);
      return "chat";
    },
  }), [workspaceId, queryClient]);

  useEffect(() => {
    if (Platform.OS !== "web") return;
    const host = hostRef.current as unknown as HTMLElement | null;
    if (!host) return;
    const handle = mountCanvas({
      host,
      t: translate,
      api,
      theme: theme.colors as never,
      fontSizes: undefined,
      initialSlug: entry.slug,
      onSlugChange: () => undefined,
    });
    handleRef.current = handle;
    return () => {
      handle.destroy();
      handleRef.current = null;
    };
    // Remount when another design or language is shown; theme changes are pushed below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api, entry.key, entry.slug, currentLanguage()]);

  useEffect(() => { handleRef.current?.setTheme(theme.colors as never, undefined); }, [theme]);

  if (Platform.OS !== "web") {
    return <View style={{ flex: 1, padding: space.lg, gap: space.sm }}>
      <Text style={{ color: theme.colors.foreground, fontSize: fontSize.body, fontWeight: "600" }}>{entry.title}</Text>
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: fontSize.small }}>
        {t("designLibrary.mobileReadonly", { count: entry.artboards.length, kind: t(entry.live ? "designLibrary.liveShort" : "designLibrary.snapshotShort") })}
      </Text>
    </View>;
  }
  return <View ref={hostRef} style={{ flex: 1, minHeight: 0, position: "relative", overflow: "hidden" }} />;
}
