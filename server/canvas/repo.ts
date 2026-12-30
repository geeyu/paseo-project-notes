import { mkdir, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import type { PaseoApi } from "@getpaseo/client";
import { CANVAS_FILE } from "../../shared/canvas/design";
import { designLibraryRoot } from "../design-library/paths";
import { paseoHostGateway } from "../paseo-host-gateway";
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
  /** Optional isolated environment for resolving the design library root. */
  env?: Record<string, string | undefined>;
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
  if (!cleanAgentId) return {};

  // Prefer direct `agents.ref(agentId).refresh()` via PaseoHostGateway so projectless agents omitted from plugin `agents.list()` still resolve labels.
  const direct = await paseoHostGateway.inspectAgent(paseo, cleanAgentId, {
    timeoutMs: 1_500,
    fallbackToList: false,
  });
  if (direct && (!workspaceId || !direct.workspaceId || direct.workspaceId === workspaceId) && direct.labels) {
    return { ...direct.labels };
  }

  if (!workspaceId) return {};
  const listed = await paseoHostGateway.listAgents(paseo, {
    includeArchived: true,
    timeoutMs: 1_500,
  });
  const match = listed.agents.find(
    entry => entry.id === cleanAgentId && (!entry.workspaceId || entry.workspaceId === workspaceId),
  );
  return match?.labels ? { ...match.labels } : {};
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
  const root = workspaceRoot.startsWith("pn:") ? workspaceRoot : path.resolve(workspaceRoot);
  let designKey = noteKeyFrom(options.noteId) ?? noteKeyFrom(options.itemId) ?? designKeyFromLabels(options.labels);
  if (!designKey) designKey = await keyFromAgents(options);
  if (!designKey) designKey = designKeyFor(root);
  if (!designKey) throw new Error(`Unable to resolve a design key for ${root}`);

  const directory = path.join(designLibraryRoot(options.env), designKey);
  await mkdir(directory, { recursive: true });
  const marker = path.join(directory, CANVAS_FILE);
  const created = !(await exists(marker));
  if (created) await writeFile(marker, `${JSON.stringify({ version: 1, designKey }, null, 2)}\n`, "utf8");
  return { designKey, directory, created, migrated: false };
}
