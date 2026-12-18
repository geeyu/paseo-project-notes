import type { PluginTheme } from "@getpaseo/plugin";
import { useAgent, usePaseo, useRpc, type PluginClientContext } from "@getpaseo/plugin/client";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef } from "react";
import { Platform, View } from "react-native";
import { mountCanvas, type CanvasApi, type CanvasHandle } from "./canvas/canvas";
import { pickZip } from "./canvas/files";
import en from "./canvas/locales/en.json";
import zhCN from "./canvas/locales/zh-CN.json";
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
} from "../shared/canvas/rpc";
import type { DesignLibraryEntryView } from "../shared/report";
import { currentLanguage } from "../shared/i18n";
import { MobileCanvasPanel } from "./canvas/mobile";

const MESSAGES: Record<string, string> = zhCN as Record<string, string>;
const MESSAGES_EN: Record<string, string> = en as Record<string, string>;

/** The canvas's own vocabulary, interpolating `{{name}}` the way its translations expect. */
function translate(key: string, values?: Record<string, string>): string {
  const catalog = currentLanguage().toLowerCase().startsWith("en") ? MESSAGES_EN : MESSAGES;
  const raw = catalog[key] ?? MESSAGES[key] ?? key;
  if (!values) return raw;
  return raw.replace(/\{\{\s*(\w+)\s*\}\}/g, (_, name: string) => values[name] ?? "");
}

/** An RPC caller bound to a contract, matching the one the host puts in a contributed surface. */
export type CallRpc = PluginClientContext["rpc"];

/** The synthetic workspace id the canvas server resolves to this design's folder (live repository or snapshot library). */
export function canvasWorkspaceId(entry: Pick<DesignLibraryEntryView, "key" | "live">): string {
  return `${entry.live ? "pn:key" : "pn:snap"}:${entry.key}`;
}

/**
 * The design canvas embedded in the project plugin's design page: same renderer, comments, run mode and
 * review stream as the design canvas plugin, mounted over the RPCs that live in this plugin now.
 */
/** New implementation agents get the setup of the agent the user started last (same rule as design-canvas). */
async function defaultAgentConfig(paseo: ReturnType<typeof usePaseo>): Promise<{ provider: string; modeId?: string }> {
  const { entries } = await paseo.agents.list({ sort: [{ key: "created_at", direction: "desc" }], page: { limit: 20 } });
  const agent = entries.map(entry => entry.agent).find(candidate => !candidate.internal);
  if (!agent) return { provider: "claude" };
  return { provider: agent.model ? `${agent.provider}/${agent.model}` : agent.provider, ...(agent.currentModeId ? { modeId: agent.currentModeId } : {}) };
}

export interface DesignCanvasViewProps {
  theme: PluginTheme;
  entry: DesignLibraryEntryView;
  /** Narrow phone layout: use the mobile viewer (artboard tabs and controls sized for touch). */
  compact?: boolean;
  /** Close button shown in the mobile viewer toolbar when embedding as a dialog. */
  onClose?(): void;
  /** Rendered inside a dialog (native Modal already provides a header). */
  dialog?: boolean;
  /** Opens the chat of a newly started implementation agent. */
  openAgent?(agentId: string): void;
  onConnectionError?(message: string | null): void;
  /** Escape with nothing left for the canvas itself to cancel (e.g. closes the design dialog). */
  onEscape?(): void;
  /** RPC caller supplied by surfaces outside a contributed plugin surface (e.g. the chat footer). */
  rpc?: CallRpc;
}

export function DesignCanvasView(props: DesignCanvasViewProps) {
  if (props.rpc) return <DesignCanvasViewBody {...props} callRpc={props.rpc} />;
  return <DesignCanvasViewWithHostRpc {...props} />;
}

function DesignCanvasViewWithHostRpc(props: DesignCanvasViewProps) {
  const callList = useRpc(listDesigns), callGet = useRpc(getDesign), callVersion = useRpc(getDesignVersion);
  const callAddComment = useRpc(addComment), callUpdateComment = useRpc(updateComment), callDeleteComment = useRpc(deleteComment);
  const callMarkSent = useRpc(markCommentsSent), callMoveElement = useRpc(moveElement), callEditText = useRpc(editText);
  const callSaveTweaks = useRpc(saveTweaks), callMoveArtboard = useRpc(moveArtboard), callRename = useRpc(renameDesign);
  const callDelete = useRpc(deleteDesign), callExport = useRpc(exportDesign), callImport = useRpc(importDesign);
  const callPublish = useRpc(publishDesign), callHandoff = useRpc(handoffDesign);
  const callRpc = useMemo<CallRpc>(() => {
    const calls = new Map<unknown, (input: never) => Promise<unknown>>([
      [listDesigns, callList], [getDesign, callGet], [getDesignVersion, callVersion],
      [addComment, callAddComment], [updateComment, callUpdateComment], [deleteComment, callDeleteComment],
      [markCommentsSent, callMarkSent], [moveElement, callMoveElement], [editText, callEditText],
      [saveTweaks, callSaveTweaks], [moveArtboard, callMoveArtboard], [renameDesign, callRename],
      [deleteDesign, callDelete], [exportDesign, callExport], [importDesign, callImport],
      [publishDesign, callPublish], [handoffDesign, callHandoff],
    ]);
    return ((contract: { name: string }, input: unknown) => {
      const handler = calls.get(contract);
      if (!handler) return Promise.reject(new Error(`Unsupported RPC: ${contract.name}`));
      return handler(input as never);
    }) as CallRpc;
  }, [callList, callGet, callVersion, callAddComment, callUpdateComment, callDeleteComment, callMarkSent, callMoveElement, callEditText, callSaveTweaks, callMoveArtboard, callRename, callDelete, callExport, callImport, callPublish, callHandoff]);
  return <DesignCanvasViewBody {...props} callRpc={callRpc} />;
}

function DesignCanvasViewBody({ theme, entry, openAgent, onConnectionError, onEscape, compact = false, onClose, dialog = false, callRpc }: DesignCanvasViewProps & { callRpc: CallRpc }) {
  const workspaceId = canvasWorkspaceId(entry);
  const paseo = usePaseo();
  const agentStatus = useAgent(entry.agentId ?? "", agent => ({ status: agent.status }))?.status ?? null;
  const queryClient = useQueryClient();
  const hostRef = useRef<View>(null);
  const handleRef = useRef<CanvasHandle | null>(null);
  const latest = useRef({ onEscape, callRpc, paseo, agentId: entry.agentId ?? null, workspaceId: entry.workspaceId ?? null, live: entry.live === true, openAgent, onConnectionError });
  latest.current = { onEscape, callRpc, paseo, agentId: entry.agentId ?? null, workspaceId: entry.workspaceId ?? null, live: entry.live === true, openAgent, onConnectionError };

  const api = useMemo<CanvasApi>(() => ({
    listDesigns: () => latest.current.callRpc(listDesigns, { workspaceId }),
    getDesign: (slug) => latest.current.callRpc(getDesign, { workspaceId, slug }),
    getDesignVersion: async (slug) => (await latest.current.callRpc(getDesignVersion, { workspaceId, slug })).version,
    addComment: async (slug, body, anchor) => (await latest.current.callRpc(addComment, { workspaceId, slug, body, anchor })).comment,
    updateComment: async (slug, id, patch) => (await latest.current.callRpc(updateComment, { workspaceId, slug, id, ...patch })).comment,
    deleteComment: async (slug, id) => { await latest.current.callRpc(deleteComment, { workspaceId, slug, id }); },
    markSent: async (slug, ids) => { await latest.current.callRpc(markCommentsSent, { workspaceId, slug, ids }); },
    moveElement: (slug, artboardId, dcId, style, expected) => latest.current.callRpc(moveElement, { workspaceId, slug, artboardId, dcId, style, expected }),
    editText: (slug, artboardId, target, before, after, expected) => latest.current.callRpc(editText, { workspaceId, slug, artboardId, target, before, after, expected }),
    saveTweaks: (slug, values) => latest.current.callRpc(saveTweaks, { workspaceId, slug, values }),
    moveArtboard: async (slug, artboardId, position) => { await latest.current.callRpc(moveArtboard, { workspaceId, slug, artboardId, position }); },
    renameDesign: async (slug, title) => { await latest.current.callRpc(renameDesign, { workspaceId, slug, title }); },
    deleteDesign: async (slug) => {
      const result = await latest.current.callRpc(deleteDesign, { workspaceId, slug });
      void queryClient.invalidateQueries({ queryKey: ["project-notes", "design-library", "list"] });
      return result.trashedTo;
    },
    exportDesign: (slug) => latest.current.callRpc(exportDesign, { workspaceId, slug }),
    importDesign: async (base64) => {
      const result = await latest.current.callRpc(importDesign, { workspaceId, base64 });
      void queryClient.invalidateQueries({ queryKey: ["project-notes", "design-library", "list"] });
      return result;
    },
    pickZip,
    publishDesign: (slug, title) => latest.current.callRpc(publishDesign, { workspaceId, slug, ...(title ? { title } : {}) }),
    handoffDesign: async (slug, reportUrl) => (await latest.current.callRpc(handoffDesign, { workspaceId, slug, ...(reportUrl ? { reportUrl } : {}) })).prompt,
    sendToAgent: async (text) => {
      const { agentId, live } = latest.current;
      if (!agentId) throw new Error(translate(live ? "noAgent" : "snapshotNoAgent"));
      await latest.current.paseo.agents.ref(agentId).send(text);
    },
    startDesign: async () => {
      throw new Error(translate("startDesignNeedsTask"));
    },
    startImplementation: async ({ title, prompt }) => {
      const { workspaceId, agentId, paseo: current } = latest.current;
      // Same Space as the design task: a separate implementation page opens, the design stays here to look back at.
      if (workspaceId) {
        try {
          const config = await defaultAgentConfig(current);
          const agent = await current.workspaces.ref(workspaceId).agents.create({
            config,
            title: translate("implementationTitle", { title }),
            // The label attaches the design tools, so the implementation agent can read the design and its comments.
            labels: { "design-canvas/enabled": "true" },
            prompt,
          });
          latest.current.openAgent?.(agent.id);
          void queryClient.invalidateQueries({ queryKey: ["project-notes", "design-library", "list"] });
          return "agent";
        } catch {
          // No separate agent could be started: keep the prompt useful in the note's chat when one exists.
          if (!agentId) throw new Error(translate(latest.current.live ? "noAgent" : "snapshotNoAgent"));
        }
      }
      if (!agentId) throw new Error(translate(latest.current.live ? "noAgent" : "snapshotNoAgent"));
      await current.agents.ref(agentId).send(prompt);
      void queryClient.invalidateQueries({ queryKey: ["project-notes", "design-library", "list"] });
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
      sendDisabledReason: entry.agentId ? null : translate(entry.live ? "noAgent" : "snapshotNoAgent"),
      ...(onEscape ? { onEscape: () => latest.current.onEscape?.() } : {}),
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
  // The review stream queues a send while the agent is working.
  useEffect(() => { handleRef.current?.setAgentStatus(agentStatus as never); }, [agentStatus, api]);

  if (Platform.OS !== "web" || compact) {
    return <MobileCanvasPanel theme={theme} workspaceId={workspaceId} initialSlug={entry.slug}
      agentId={entry.agentId ?? null}
      sendDisabledReason={entry.agentId ? null : translate(entry.live ? "noAgent" : "snapshotNoAgent")}
      openAgent={openAgent} onClose={onClose} hideTopBar={dialog && Platform.OS !== "web"} t={translate} />;
  }
  return <View ref={hostRef} style={{ flex: 1, minHeight: 0, position: "relative", overflow: "hidden" }} />;
}
