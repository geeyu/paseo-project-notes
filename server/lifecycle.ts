import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import type { LaunchRecord } from "../shared/launch";
import type { LifecycleSettings } from "../shared/lifecycle";
import { restoreWorkspace, unarchiveAgent } from "./daemon-rpc";
import { systemCheckout, type CheckoutPort } from "./checkout";
import type { LaunchService } from "./launch";

type Paseo = PluginHandlerContext["paseo"];
const defaults: LifecycleSettings = { archiveOnDone: true, restoreOnReopen: true };

/**
 * Finishing a task puts its agents away; undoing that brings them back. Archiving a worktree-backed workspace makes
 * Paseo remove the worktree (after the last workspace using it is archived), which is what frees the disk a finished
 * task no longer needs. Restoring recreates the worktree and reopens the conversation without sending a message.
 *
 * Runs after the board write and never blocks it: the card changes at once, and the launch records gain `archivedAt`
 * when the daemon confirms. Failures are logged and leave the record unarchived, so the next status change retries.
 */
export class TaskLifecycle {
  private queues = new Map<string, Promise<void>>();
  constructor(private readonly launches: LaunchService, private readonly settings: () => Promise<LifecycleSettings>, private readonly checkout: CheckoutPort = systemCheckout) {}

  /** Serial per task: a quick done → doing → done must not interleave archive and restore. */
  schedule(itemId: string, status: "todo" | "doing" | "done", paseo: Paseo): void {
    const previous = this.queues.get(itemId) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(() => this.settle(itemId, status, paseo));
    this.queues.set(itemId, next);
    void next.catch(error => console.error(`[project-notes] lifecycle for ${itemId} failed:`, error)).finally(() => { if (this.queues.get(itemId) === next) this.queues.delete(itemId); });
  }

  /** Finishes scheduled archive/restore work, so a plugin reload or a test teardown leaves no writer behind. */
  async stop(): Promise<void> {
    await Promise.allSettled([...this.queues.values()]);
  }

  private async settle(itemId: string, status: "todo" | "doing" | "done", paseo: Paseo): Promise<void> {
    const settings = await this.settings().catch(() => defaults);
    const archiving = status === "done";
    if (archiving ? !settings.archiveOnDone : !settings.restoreOnReopen) return;
    const { records } = await this.launches.records({ itemId, paseo });
    for (const record of records) {
      if (record.stage !== "started" || record.bound) continue;
      if (archiving) {
        if (record.archivedAt) continue;
        await this.archive(record, paseo);
        await this.launches.markArchived(record.launchId, true);
      } else {
        if (!record.archivedAt) continue;
        await this.restore(record);
        await this.launches.markArchived(record.launchId, false);
      }
    }
  }

  private async archive(record: LaunchRecord, paseo: Paseo): Promise<void> {
    // Prefer archiving the workspace: it archives its agents and lets Paseo remove the worktree. A launch into an
    // existing directory has a workspace too, but no worktree; archiving it just closes the workspace.
    let archived = false, failure: unknown = null;
    if (record.workspaceId) {
      try { const result = await paseo.workspaces.ref(record.workspaceId).archive(); if (result.error) throw new Error(result.error); archived = true; }
      catch (error) { failure = error; }
    }
    if (!archived && record.agentId) {
      try { await paseo.agents.ref(record.agentId).archive(); archived = true; }
      catch (error) { failure ??= error; }
    }
    if (!archived) throw failure ?? new Error("Nothing to archive");
    if (record.checkout) {
      // The snapshot keeps the checkout's files and commits; only then is the checkout itself removed to free disk.
      try {
        const snapshotId = await this.checkout.snapshot(record.checkout.name);
        await this.launches.markArchived(record.launchId, true, snapshotId);
        await this.checkout.remove(record.checkout.name);
      } catch (error) {
        // Keep the checkout when it cannot be snapshotted; restoring then reuses it as it is.
        console.error(`[project-notes] checkout cleanup for ${record.launchId} failed:`, error);
      }
    }
  }

  private async restore(record: LaunchRecord): Promise<void> {
    // The checkout comes back at its original path from the snapshot the archive kept, before the workspace opens.
    if (record.checkout?.snapshotId && !(await this.checkout.exists(record.checkout.name))) {
      await this.checkout.restore({ name: record.checkout.name, snapshotId: record.checkout.snapshotId });
    }
    // Workspace first: restoring recreates the worktree, then the agent's conversation reopens inside it. A workspace
    // that cannot be restored (an older local one, say) must not keep its conversation archived.
    let workspaceBack = false;
    if (record.workspaceId) {
      try { await restoreWorkspace(record.workspaceId); workspaceBack = true; } catch (error) { if (!record.agentId) throw error; }
    }
    if (record.agentId) await unarchiveAgent(record.agentId).catch(error => { if (!workspaceBack) throw error; });
  }
}
