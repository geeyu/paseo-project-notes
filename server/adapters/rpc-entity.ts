import { existsSync } from "node:fs";
import path from "node:path";
import { MANIFEST_FILE } from "../../shared/canvas/design";
import {
  entityBacklinksRpc,
  entityDeleteViewRpc,
  entityGraphRpc,
  entityLinkMutateRpc,
  entityListViewsRpc,
  entityPortfolioRpc,
  entityQueryViewRpc,
  entitySaveViewRpc,
  entitySearchRpc,
  entityTimelineRpc,
  taskForkDesignBranchRpc,
} from "../../shared/entity-graph";
import { designRef, parseDesignRef } from "../../shared/links";
import { designLibraryRoot } from "../design-library";
import { forkDesignBranchForTask } from "../services/task-design-synergy";
import { pluginDataRoot } from "../store";
import { openUnifiedDb } from "../unified-db";
import type { PluginContainer } from "./container";

function assertTaskExists(taskId: string): void {
  const db = openUnifiedDb(pluginDataRoot());
  const row = db
    .prepare("SELECT 1 FROM tasks WHERE id = ? AND deleted_at IS NULL")
    .get(taskId);
  if (!row) {
    throw new Error(`Task "${taskId}" does not exist or is deleted`);
  }
}

function assertDesignExists(key: string, slug: string): void {
  const designsRoot = path.resolve(designLibraryRoot());
  const dir = path.resolve(designsRoot, key, slug);
  const rel = path.relative(designsRoot, dir);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel) || !existsSync(path.join(dir, MANIFEST_FILE))) {
    throw new Error(`Design "${designRef(key, slug)}" does not exist`);
  }
}

/**
 * Registers v0.26 Unified EntityNode Projection, Global FTS5 Search, Bidirectional Backlinks,
 * Cross-Tree Relationship Graph, Live Relationship Editing, and Unified Node Activity Timeline RPCs.
 */
export function registerEntityRpcs(container: PluginContainer): void {
  const { handle, entityNodeProjection, portfolioViews, links, stateBus, syncSpaceTaskStats } = container;

  handle(entitySearchRpc, input => entityNodeProjection.search(input));
  handle(entityBacklinksRpc, ({ uid }) => entityNodeProjection.getBacklinks(uid));
  handle(entityGraphRpc, input => entityNodeProjection.getGraph(input));
  handle(entityTimelineRpc, input => entityNodeProjection.getTimeline(input));
  handle(entityPortfolioRpc, input => portfolioViews.buildPortfolioRollup(input));
  handle(entityListViewsRpc, () => ({ views: portfolioViews.listViews() }));
  handle(entitySaveViewRpc, async input => ({ view: await portfolioViews.saveView(input) }));
  handle(entityDeleteViewRpc, async ({ id }) => ({ ok: true as const, deleted: await portfolioViews.deleteView(id) }));
  handle(entityQueryViewRpc, input => portfolioViews.queryView(input));
  handle(taskForkDesignBranchRpc, input =>
    forkDesignBranchForTask(
      { links, stateBus, onEntityDirty: () => entityNodeProjection.markDirty() },
      input,
      "user",
    ),
  );

  handle(entityLinkMutateRpc, async (input, { paseo }) => {
    const { action, relation, role } = input;
    const rawFromId = input.fromId.trim();
    const cleanToId = input.toId.trim();
    if (!rawFromId || !cleanToId) {
      throw new Error("fromId and toId must be non-empty");
    }

    if (relation === "design_task") {
      const ref = parseDesignRef(rawFromId);
      if (!ref) {
        throw new Error(`Invalid design reference "${rawFromId}" (expected "<key>/<slug>")`);
      }
      const canonicalFromId = designRef(ref.key, ref.slug);
      if (action === "link") {
        assertDesignExists(ref.key, ref.slug);
        assertTaskExists(cleanToId);
        await links.link({
          relation: "design_task",
          fromType: "design",
          fromId: canonicalFromId,
          toType: "task",
          toId: cleanToId,
          role: role ?? "reference",
        });
      } else {
        await links.unlink({ relation: "design_task", fromId: canonicalFromId, toId: cleanToId });
      }
      entityNodeProjection.markDirty();
      stateBus.emit("*", "link");
      stateBus.emit("*", "design");
      return { ok: true as const };
    }
    if (relation === "design_space") {
      const ref = parseDesignRef(rawFromId);
      if (!ref) {
        throw new Error(`Invalid design reference "${rawFromId}" (expected "<key>/<slug>")`);
      }
      const canonicalFromId = designRef(ref.key, ref.slug);
      if (action === "link") {
        assertDesignExists(ref.key, ref.slug);
        await links.bindDesignToSpace(canonicalFromId, cleanToId);
      } else {
        await links.unlink({ relation: "design_space", fromId: canonicalFromId, toId: cleanToId });
      }
      entityNodeProjection.markDirty();
      stateBus.emit([cleanToId, "*"], "link");
      stateBus.emit([cleanToId, "*"], "design");
      if (paseo) syncSpaceTaskStats(paseo, cleanToId);
      return { ok: true as const };
    }
    if (action === "link") {
      assertTaskExists(cleanToId);
      await links.link({
        relation: "space_task",
        fromType: "space",
        fromId: rawFromId,
        toType: "task",
        toId: cleanToId,
      });
    } else {
      await links.unlink({ relation: "space_task", fromId: rawFromId, toId: cleanToId });
    }
    entityNodeProjection.markDirty();
    stateBus.emit([rawFromId, "*"], "link");
    if (paseo) syncSpaceTaskStats(paseo, rawFromId);
    return { ok: true as const };
  });
}
