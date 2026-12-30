import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { queryKeys } from "../queries/keys";

const s = z.string();
const idS = s.min(1).max(128);
const optNullable = (max: number) => s.max(max).nullable().optional();

export const canvasUpdateDesignMetaRpc = defineRpc({
  name: "project-notes.design-library.update-meta",
  input: z.object({
    key: idS,
    slug: idS,
    poolId: optNullable(512),
    noteId: optNullable(160),
    taskIds: z.array(s.max(160)).max(50).optional(),
    archived: z.boolean().nullable().optional(),
  }),
  output: z.looseObject({ key: s, slug: s }),
});

export const canvasReadPoolsRpc = defineRpc({
  name: "project-notes.taxonomy.read",
  input: z.object({}),
  output: z.looseObject({ pools: z.array(z.looseObject({ id: s, name: s })) }),
});

export const canvasReadDashboardRpc = defineRpc({
  name: "project-notes.dashboard",
  input: z.object({}),
  output: z.looseObject({ boards: z.array(z.looseObject({ items: z.array(z.unknown()) })) }),
});

export function invalidateCanvasMetaQueries(
  qc: { invalidateQueries(opts: { queryKey: readonly unknown[] }): Promise<unknown> },
  hostId: string,
  includeDashboard = false,
) {
  const keys: (readonly unknown[])[] = [
    ["project-notes", "designs", hostId],
    ["project-notes", "design", hostId],
    ["project-notes", "canvas-design", hostId],
    ["project-notes", "task-context", hostId],
    ["project-notes", "space-inbox", hostId],
  ];
  if (includeDashboard) keys.push(queryKeys.dashboard(hostId));
  return Promise.all(keys.map((queryKey) => qc.invalidateQueries({ queryKey })));
}
