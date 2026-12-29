import type { QueryClient } from "@tanstack/react-query";
import type { z } from "zod";
import type { BoardItem, BoardSnapshot, WriteBoardInput } from "../shared/board";
import { orchestrateRpc } from "../shared/launch";
import { t as sharedT } from "../shared/text";
import type { LaunchLinks } from "./launch-ui";
import { LIVE_PHASES, launchEntries } from "./launch-status";
import type { ItemCachePatch } from "./mutations/task-mutation-service";
import { invalidateProjectNotesQueries } from "./queries/keys";

type Translate = typeof sharedT;
type Toast = { show(message: string, options?: { variant?: "success" | "warning" | "error" | "info" }): void };
type Orchestrate = (input: z.input<typeof orchestrateRpc.input>) => Promise<z.output<typeof orchestrateRpc.output>>;

export type PerformBoardWrite = (
  projectId: string,
  operation: WriteBoardInput["operation"],
  options?: {
    key?: string | null;
    optimisticPatch?: Omit<ItemCachePatch, "bumpWriteEpoch">;
  },
) => Promise<{ board: BoardSnapshot; itemId?: string; item?: BoardItem | null } | null>;

export interface BoardActionDeps {
  perform: PerformBoardWrite;
  mounted: { readonly current: boolean };
  toast: Toast;
  t: Translate;
  itemKey(item: BoardItem): string;
  closeDetailIfKey(key: string): void;
  closePrimary(): void;
  dropQuick(refs: readonly string[]): void;
  boards: readonly BoardSnapshot[];
  purgeItem: BoardItem | null;
  clearPurge(): void;
  purging: boolean;
  setPurging(value: boolean): void;
  starting: { current: Set<string> };
  launches: LaunchLinks | undefined;
  orchestrate: Orchestrate;
  queryClient: QueryClient;
  hostId: string;
  openAgent?: (agentId: string) => void;
  setOperationError(error: string | null): void;
  setPendingKey(key: string | null): void;
}

/** Write actions that touch the sheet, quick prompts, recycle bin and note launches (queued per-item via TaskMutationService). */
export function createBoardActions(deps: BoardActionDeps) {
  const {
    perform, mounted, toast, t, itemKey, closeDetailIfKey, closePrimary, dropQuick,
    boards, starting, launches, orchestrate, queryClient, hostId, openAgent,
  } = deps;

  const restoreVersion = (item: BoardItem, revision: number) =>
    void perform(
      item.projectId,
      { type: "restoreVersion", id: item.id, expectedRevision: item.revision, revision },
      { key: itemKey(item) },
    ).then(result => {
      if (result && mounted.current) toast.show(t("board.restoredRevision", { revision }), { variant: "success" });
    });

  const repairHistory = async (item: BoardItem, expectedRevision: number) => {
    const result = await perform(
      item.projectId,
      { type: "repairHistory", id: item.id, expectedRevision },
      { key: itemKey(item) },
    );
    if (result && mounted.current) toast.show(t("board.discardedSnapshots"), { variant: "success" });
    return result !== null;
  };

  /** Permanent delete of one trashed note (ArchivePanel confirms its own rows; the detail confirms here). */
  const actionPurge = async (item: BoardItem) => {
    const result = await perform(
      item.projectId,
      { type: "purge", id: item.id, expectedRevision: item.revision },
      { key: itemKey(item), optimisticPatch: { itemId: item.id, projectId: item.projectId, deleted: "purge" } },
    );
    if (!result) return;
    closeDetailIfKey(itemKey(item));
    dropQuick([itemKey(item)]);
    if (mounted.current) toast.show(t("board.deleted"), { variant: "success" });
  };

  const confirmPurge = async () => {
    if (!deps.purgeItem || deps.purging) return;
    deps.setPurging(true);
    try {
      await actionPurge(deps.purgeItem);
      deps.clearPurge();
    } finally {
      deps.setPurging(false);
    }
  };

  /** Empty the recycle bin on every board that has trashed notes (confirmation lives in ArchivePanel). */
  const actionEmptyTrash = async () => {
    let done = 0;
    for (const snapshot of boards.filter(entry => entry.items.some(item => item.deletedAt !== null))) {
      if (!await perform(snapshot.projectId, { type: "emptyTrash", expectedRevision: snapshot.revision })) break;
      dropQuick(snapshot.items.filter(item => item.deletedAt !== null).map(itemKey));
      done++;
    }
    if (done && mounted.current) toast.show(t("board.deleted"), { variant: "success" });
  };

  /** One click starts a note in its configured repository with the remembered Agent 配置; 选择执行 Agent can change it. */
  const startNote = async (item: BoardItem, workflow?: string, profileId?: string) => {
    if (starting.current.has(item.id)) return;
    const entries = launches ? launchEntries(launches.directory, item.id, launches.records(item.id)) : [];
    const active = entries.find(entry => LIVE_PHASES.has(entry.phase) && entry.agentId);
    if (active?.agentId) {
      deps.setOperationError(null);
      closePrimary();
      openAgent?.(active.agentId);
      return;
    }
    starting.current.add(item.id);
    deps.setPendingKey(itemKey(item));
    try {
      closePrimary();
      const result = await orchestrate({
        launchId: `launch-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 11)}`,
        sourceProjectId: item.projectId,
        itemId: item.id,
        projectId: item.projectId,
        ...(item.repoId ? { repoId: item.repoId } : {}),
        ...(workflow ? { workflow } : {}),
        ...(profileId ? { profileId } : {}),
      });
      void invalidateProjectNotesQueries(queryClient, hostId, { itemId: item.id, includeDashboard: false, includeLaunches: true });
      if (!mounted.current) return;
      if (result.error) deps.setOperationError(result.error);
      else {
        toast.show(t(item.kind === "task" ? "board.orchestrated" : "board.started"), { variant: "success" });
        if (result.agentId) openAgent?.(result.agentId);
      }
    } catch (error) {
      if (mounted.current) deps.setOperationError(error instanceof Error ? error.message : t("launchUi.requestFailed"));
    } finally {
      starting.current.delete(item.id);
      if (mounted.current) deps.setPendingKey(null);
    }
  };

  return { restoreVersion, repairHistory, actionPurge, confirmPurge, actionEmptyTrash, startNote };
}
