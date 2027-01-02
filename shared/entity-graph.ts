import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import {
  entityActivityEventSchema,
  entityBacklinksResponseSchema,
  entityGraphSnapshotSchema,
  entityNodeKindSchema,
  entityNodeSchema,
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
