import { PluginWorkspaceUnavailableError, type PluginClientContext } from "@getpaseo/plugin/client";
import type { LaunchRecord } from "../shared/launch";

/** The design canvas's agent panel, opened on the agent a note's launch created. */
const DESIGN_PANEL_ID = "design-canvas/design";

export type DesignOpenResult = { ok: true } | { ok: false; reason: "unavailable" | "failed"; message?: string };
export type DesignOpener = (workspaceId: string, agentId: string) => DesignOpenResult;

/** Opens the note's design panel in the workspace the agent runs in; never throws. */
export function openDesignPanel(client: PluginClientContext, workspaceId: string, agentId: string): DesignOpenResult {
  try {
    client.workspaceLayout(workspaceId).open({ panelId: DESIGN_PANEL_ID, params: { agentId } });
    return { ok: true };
  } catch (error) {
    if (error instanceof PluginWorkspaceUnavailableError) return { ok: false, reason: "unavailable" };
    return { ok: false, reason: "failed", message: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * Where to open a note's design: the agent of its newest launch that has a workspace, preferring a workspace still
 * around over an archived one.
 */
export function designTarget(records: readonly LaunchRecord[] | undefined): { workspaceId: string; agentId: string } | null {
  const usable = (records ?? []).filter(record => record.workspaceId && record.agentId).sort((a, b) => b.at.localeCompare(a.at));
  const record = usable.find(entry => !entry.archivedAt) ?? usable[0];
  return record ? { workspaceId: record.workspaceId!, agentId: record.agentId! } : null;
}
