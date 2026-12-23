import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { taxonomyOperationSchema, taxonomySchema } from "./taxonomy-schema";

export {
  poolColorSchema,
  poolSchema,
  savedFilterSchema,
  taxonomyOperationSchema,
  taxonomySchema,
  type Pool,
  type SavedFilter,
  type Taxonomy,
  type TaxonomyOperation,
} from "./taxonomy-schema";

export const readTaxonomyRpc = defineRpc({
  name: "project-notes.taxonomy.read",
  input: z.object({}),
  output: taxonomySchema,
});
export const writeTaxonomyRpc = defineRpc({
  name: "project-notes.taxonomy.write",
  input: z.object({
    expectedRevision: z.number().int().nonnegative(),
    operation: taxonomyOperationSchema,
  }),
  output: taxonomySchema,
});
