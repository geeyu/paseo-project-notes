import * as paseoClient from "@getpaseo/plugin/client";
import type { PluginClientContext, PluginNewWorkspace } from "@getpaseo/plugin/client";
import * as paseoUi from "@getpaseo/plugin/client/ui";
import { normalizeCoreDesignState } from "../../shared/canvas/design";
import { t } from "../../shared/text";
import type { NotesServices } from "../board-controller";
import { openSpaceCockpit as openCockpitBridge } from "../primitives/host-bridge";

export type ExtendedHookServices = NotesServices & {
  openTaskDialog?: (itemId: string, agentId?: string) => boolean;
  openCockpit?: (workspaceId: string, tab?: "space" | "global") => void;
};

export function safeClientExport<K extends keyof typeof paseoClient>(name: K): (typeof paseoClient)[K] | undefined {
  try {
    return paseoClient[name];
  } catch {
    return undefined;
  }
}

export function safeUiExport<K extends keyof typeof paseoUi>(name: K): (typeof paseoUi)[K] | undefined {
  try {
    return paseoUi[name];
  } catch {
    return undefined;
  }
}

const rawUseWorkspace = safeClientExport("useWorkspace");
const rawUseNewWorkspace = safeClientExport("useNewWorkspace");

export const useWorkspaceMetadata: (workspaceId: string) => Readonly<Record<string, unknown>> | null =
  typeof rawUseWorkspace === "function"
    ? workspaceId => {
        const meta = rawUseWorkspace(workspaceId, w => w.metadata);
        return meta && typeof meta === "object" ? (meta as Readonly<Record<string, unknown>>) : null;
      }
    : () => null;

export const useSafeNewWorkspace: () => PluginNewWorkspace | null =
  typeof rawUseNewWorkspace === "function" ? () => rawUseNewWorkspace() : () => null;

export function readTaskStats(raw: unknown): { active: number; doing: number; done: number; inbox: number; designs: number } | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  const num = (key: string) => {
    const value = obj[key];
    return typeof value === "number" && Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 0;
  };
  if (typeof obj.active !== "number" && typeof obj.doing !== "number" && typeof obj.designs !== "number") return null;
  return {
    active: num("active"),
    doing: num("doing"),
    done: num("done"),
    inbox: num("inbox"),
    designs: num("designs"),
  };
}

export function readNeedsYouMeta(raw: unknown): { count: number; reason: string } | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  const count = typeof obj.count === "number" && Number.isFinite(obj.count) ? Math.max(0, Math.floor(obj.count)) : 0;
  if (count <= 0) return null;
  const reason = typeof obj.reason === "string" ? obj.reason : "decision";
  return { count, reason };
}

export function openSpaceCockpit(
  client: PluginClientContext,
  services: ExtendedHookServices,
  workspaceId?: string | null,
  tab?: "space" | "global",
): void {
  openCockpitBridge(
    { services, workspaceLayout: client.workspaceLayout, openScreen: client.openScreen },
    { workspaceId, tab },
  );
}

/**
 * Unconditionally closes the right-split `project-notes` panel when it is already open
 * (even while blockers exist), otherwise opens the Current Space panel.
 */
export function toggleSpaceCockpit(
  client: PluginClientContext,
  services: ExtendedHookServices,
  workspaceId: string,
): void {
  if (workspaceId && typeof client.workspaceLayout === "function") {
    try {
      const layout = client.workspaceLayout(workspaceId);
      const state = typeof layout.get === "function" ? layout.get() : null;
      const existing = state?.tabs.find(
        tab => tab.panelId === "project-notes" || tab.panelId.endsWith("/project-notes"),
      );
      if (existing && typeof layout.close === "function") {
        layout.close(existing.id);
        return;
      }
    } catch {
      // Fall through to open when layout inspection is unavailable.
    }
  }
  openSpaceCockpit(client, services, workspaceId, "space");
}

function stripDesignPrefix(pill: string): string {
  const prefix = `${t("boot.designLabel")} · `;
  return (pill.startsWith(prefix) ? pill.slice(prefix.length) : pill).trim();
}

const KNOWN_DESIGN_STATES = new Set([
  "drafting",
  "in_review",
  "approved",
  "revising",
  "implementing",
  "delivered",
  "needs_sync",
]);

export function designLifecycleLabel(state: string): string {
  const raw = state.trim().toLowerCase();
  if (!KNOWN_DESIGN_STATES.has(raw)) return state;
  const coreState = normalizeCoreDesignState(raw === "needs_sync" ? "approved" : raw);
  switch (coreState) {
    case "in_review":
      return stripDesignPrefix(t("boot.designPillInReview"));
    case "approved":
      return t("boot.designStatusApproved");
    case "drafting":
    default:
      return stripDesignPrefix(t("boot.designPillDraft"));
  }
}
