import { mkdir, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import type { PaseoApi } from "@getpaseo/client";
import { CANVAS_FILE } from "../../shared/canvas/design";
import { designLibraryRoot } from "../design-library";
import { withTimeout } from "../timeout";
import { designKeyFor, isValidDesignKey } from "./paths";

/** The label paseo-project-notes puts on the agents it launches for a note. */
const NOTE_LABEL = "project-notes.item-id";

export interface EnsureDesignOptions {
  paseo?: PaseoApi;
  workspaceId?: string | null;
  /** The note this design belongs to, when the caller already knows it. */
  noteId?: string | null;
  /** The task item id, when the caller knows it under that name. */
  itemId?: string | null;
  /** Labels of the agent asking for the design (e.g. `project-notes.item-id`). */
  labels?: Readonly<Record<string, string>> | null;
}

export interface EnsuredDesign {
  designKey: string;
  /** The absolute folder holding this workspace's designs. */
  directory: string;
  created: boolean;
  migrated: boolean;
}

/** `note-<id>` from an explicit id, which may already carry the `note-` prefix. */
function noteKeyFrom(value: string | null | undefined): string | null {
  const trimmed = typeof value === "string" ? value.trim() : "";
  if (!trimmed) return null;
  const key = trimmed.startsWith("note-") ? trimmed : `note-${trimmed}`;
  return isValidDesignKey(key) ? key : null;
}

/** The design key named by an agent's labels, when it has one. */
export function designKeyFromLabels(labels: Readonly<Record<string, string>> | null | undefined): string | null {
  return noteKeyFrom(labels?.[NOTE_LABEL]);
}

/** The labels of one agent in a workspace, for callers that only hold the agent id. */
export async function agentLabels(
  paseo: PaseoApi | undefined,
  workspaceId: string | null | undefined,
  agentId: string,
): Promise<Record<string, string>> {
  if (!paseo) return {};
  const cleanAgentId = typeof agentId === "string" ? agentId.trim() : "";
  const agents = (paseo as unknown as {
    agents?: {
      ref?: (id: string) => {
        refresh?: () => Promise<unknown> | unknown;
        get?: () => Promise<unknown> | unknown;
        current?: () => unknown;
      } | null | undefined;
      list?: (options: unknown) => Promise<{
        entries?: Array<{ agent: { id: string; workspaceId?: string | null; labels?: Record<string, string> | null } }>;
      }>;
    };
  }).agents;

  // Prefer direct `agents.ref(agentId).refresh()` so projectless agents omitted from plugin `agents.list()` still resolve labels.
  if (cleanAgentId && typeof agents?.ref === "function") {
    try {
      const handle = agents.ref(cleanAgentId);
      const read = typeof handle?.refresh === "function"
        ? handle.refresh
        : typeof handle?.get === "function"
          ? handle.get
          : null;
      const res = read
        ? await withTimeout(Promise.resolve(read.call(handle)), 1_500).catch(() => null)
        : (typeof handle?.current === "function" ? handle.current() : null);
      if (res && typeof res === "object") {
        const record = res as Record<string, unknown>;
        const agent = (record.agent && typeof record.agent === "object" ? record.agent : record) as {
          workspaceId?: string | null;
          labels?: Record<string, unknown> | null;
        };
        if (!workspaceId || !agent.workspaceId || agent.workspaceId === workspaceId) {
          if (agent.labels && typeof agent.labels === "object") {
            const labels: Record<string, string> = {};
            for (const [k, v] of Object.entries(agent.labels)) {
              if (typeof v === "string") labels[k] = v;
            }
            return labels;
          }
        }
      }
    } catch {
      // Direct refresh failed; fall back to agents.list({}) below.
    }
  }

  if (!workspaceId || typeof agents?.list !== "function") return {};
  try {
    const result = await agents.list({});
    for (const entry of result.entries ?? []) {
      if (entry.agent.id !== cleanAgentId) continue;
      if (entry.agent.workspaceId && entry.agent.workspaceId !== workspaceId) continue;
      return { ...(entry.agent.labels ?? {}) };
    }
  } catch {
    // The agent list is unavailable; fall back to the folder key.
  }
  return {};
}

/** `note-<id>` from the labels of the agents in the workspace, only when they all agree. */
async function keyFromAgents(options: EnsureDesignOptions): Promise<string | null> {
  if (!options.paseo || !options.workspaceId) return null;
  try {
    const result = await options.paseo.agents.list({});
    const keys = new Set<string>();
    for (const entry of result.entries) {
      if (entry.agent.workspaceId && entry.agent.workspaceId !== options.workspaceId) continue;
      const key = designKeyFromLabels(entry.agent.labels);
      if (key) keys.add(key);
    }
    return keys.size === 1 ? [...keys][0]! : null;
  } catch {
    return null;
  }
}

async function exists(file: string): Promise<boolean> {
  try { await stat(file); return true; } catch { return false; }
}

/**
 * The folder a workspace's designs live in under the flat library, created when missing.
 * The key belongs to a task, not the folder: explicit id -> agent label -> `ws-<hash(cwd)>`.
 */
export async function ensureDesign(workspaceRoot: string, options: EnsureDesignOptions = {}): Promise<EnsuredDesign> {
  const root = path.resolve(workspaceRoot);
  let designKey = noteKeyFrom(options.noteId) ?? noteKeyFrom(options.itemId) ?? designKeyFromLabels(options.labels);
  if (!designKey) designKey = await keyFromAgents(options);
  if (!designKey) designKey = designKeyFor(root);
  if (!designKey) throw new Error(`Unable to resolve a design key for ${root}`);

  const directory = path.join(designLibraryRoot(), designKey);
  await mkdir(directory, { recursive: true });
  const marker = path.join(directory, CANVAS_FILE);
  const created = !(await exists(marker));
  if (created) await writeFile(marker, `${JSON.stringify({ version: 1, designKey }, null, 2)}\n`, "utf8");
  return { designKey, directory, created, migrated: false };
}
