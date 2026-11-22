import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

/** Task counts for the sidebar dots: cheap enough to ask on a timer, without shipping the boards. */
export const taskCountsRpc = defineRpc({
  name: "project-notes.counts",
  input: z.object({}),
  output: z.object({
    todo: z.number().int().nonnegative(),
    doing: z.number().int().nonnegative(),
    done: z.number().int().nonnegative(),
    total: z.number().int().nonnegative(),
  }),
});
