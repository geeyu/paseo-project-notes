import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import {
  entityActivityEventSchema,
  entityBacklinksResponseSchema,
  entityGraphSnapshotSchema,
  entityNodeKindSchema,
  entityNodeSchema,
  portfolioRollupOutputSchema,
  savedViewFiltersSchema,
  savedViewLayoutSchema,
  savedViewQueryOutputSchema,
  savedViewSchema,
  taskForkDesignBranchInputSchema,
  taskForkDesignBranchOutputSchema,
} from "./entity-graph-schema";

export * from "./entity-graph-schema";

export const entitySearchRpc = defineRpc({
  name: "project-notes.entity.search",
  input: z.object({
    query: z.string().max(400).default(""),
    kinds: z.array(entityNodeKindSchema).max(5).optional(),
    poolId: z.string().nullable().optional(),
    limit: z.number().int().min(1).max(100).default(40),
  }),
  output: z.object({
    query: z.string(),
    tookMs: z.number().nonnegative(),
    total: z.number().int().nonnegative(),
    items: z.array(entityNodeSchema),
  }),
});

export const entityBacklinksRpc = defineRpc({
  name: "project-notes.entity.backlinks",
  input: z.object({
    uid: z.string().min(3).max(320),
  }),
  output: entityBacklinksResponseSchema,
});

export const entityGraphRpc = defineRpc({
  name: "project-notes.entity.graph",
  input: z.object({
    focusUid: z.string().min(3).max(320).nullable().optional(),
    poolId: z.string().nullable().optional(),
    includeArchived: z.boolean().optional(),
    maxNodes: z.number().int().min(10).max(400).optional(),
  }),
  output: entityGraphSnapshotSchema,
});

export const entityTimelineRpc = defineRpc({
  name: "project-notes.entity.timeline",
  input: z.object({
    uid: z.string().min(3).max(320).nullable().optional(),
    poolId: z.string().nullable().optional(),
    limit: z.number().int().min(1).max(120).default(40),
  }),
  output: z.object({
    items: z.array(entityActivityEventSchema),
  }),
});

export const entityLinkMutateRpc = defineRpc({
  name: "project-notes.entity.link",
  input: z.object({
    action: z.enum(["link", "unlink"]),
    relation: z.enum(["design_task", "design_space", "space_task"]),
    fromId: z.string().min(1).max(260),
    toId: z.string().min(1).max(260),
    role: z.enum(["primary", "reference"]).optional(),
  }),
  output: z.object({
    ok: z.literal(true),
  }),
});

export const entityPortfolioRpc = defineRpc({
  name: "project-notes.entity.portfolio",
  input: z.object({
    includeUnassigned: z.boolean().optional(),
  }),
  output: portfolioRollupOutputSchema,
});

export const entityListViewsRpc = defineRpc({
  name: "project-notes.entity.views.list",
  input: z.object({}),
  output: z.object({
    views: z.array(savedViewSchema),
  }),
});

export const entitySaveViewRpc = defineRpc({
  name: "project-notes.entity.views.save",
  input: z.object({
    id: z.string().min(1).max(80).optional(),
    name: z.string().trim().min(1).max(80),
    layout: savedViewLayoutSchema,
    filters: savedViewFiltersSchema.default({}),
    pinned: z.boolean().optional(),
    sortOrder: z.number().int().optional(),
  }),
  output: z.object({
    view: savedViewSchema,
  }),
});

export const entityDeleteViewRpc = defineRpc({
  name: "project-notes.entity.views.delete",
  input: z.object({
    id: z.string().min(1).max(80),
  }),
  output: z.object({
    ok: z.literal(true),
    deleted: z.boolean(),
  }),
});

export const entityQueryViewRpc = defineRpc({
  name: "project-notes.entity.views.query",
  input: z.object({
    viewId: z.string().min(1).max(80).optional(),
    layout: savedViewLayoutSchema.optional(),
    filters: savedViewFiltersSchema.optional(),
    limit: z.number().int().min(1).max(200).default(120),
  }),
  output: savedViewQueryOutputSchema,
});

export const taskForkDesignBranchRpc = defineRpc({
  name: "project-notes.task.fork_design_branch",
  input: taskForkDesignBranchInputSchema,
  output: taskForkDesignBranchOutputSchema,
});
