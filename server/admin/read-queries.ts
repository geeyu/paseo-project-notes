import { pmGetInputSchema, type PmGetInput } from "../../shared/admin-contract";
import type { DesignArchetype, Manifest } from "../../shared/canvas/design";
import { designAuthoringGuide } from "../canvas/guide";
import { get as getBase } from "./read-queries/get-detail";
import type { AdminContext, AdminRuntime } from "./read-queries/helpers";

export {
  AdminError,
  allItems,
  assertWritableActor,
  designsRoot,
  isFullUuid,
  isInboxIdeaNode,
  isShortUuidPrefix,
  listEnrichedDesigns,
  resolveDesign,
  resolvePromptId,
  resolveTaskId,
  triggerTaskStatsSync,
  type AdminContext,
  type AdminRuntime,
  type EnrichedDesignRecord,
  type TaskTransitionEvent,
} from "./read-queries/helpers";

export { overview } from "./read-queries/overview";
export { query } from "./read-queries/query";

export async function get(runtime: AdminRuntime, raw: PmGetInput, ctx: AdminContext = {}) {
  const parsed = pmGetInputSchema.parse(raw);
  const wantsGuide = parsed.entity === "design" && Boolean(parsed.include?.includes("guide"));
  if (!wantsGuide) {
    return getBase(runtime, raw, ctx);
  }
  const omitManifestAfter = parsed.include !== undefined && !parsed.include.includes("manifest");
  const forwarded: PmGetInput = omitManifestAfter
    ? { ...raw, include: [...parsed.include!, "manifest"] }
    : raw;
  const detail = await getBase(runtime, forwarded, ctx) as {
    designId: string;
    key: string;
    slug: string;
    directory: string;
    archetype: DesignArchetype;
    manifest?: Manifest | null;
    [key: string]: unknown;
  };
  const artboards = detail.manifest?.artboards.map((a) => ({
    id: a.id,
    title: a.title,
    file: a.file,
  }));
  const authoringGuide = designAuthoringGuide({
    archetype: detail.archetype,
    designId: detail.designId,
    directory: detail.directory,
    ...(artboards?.length ? { artboards } : {}),
  });
  if (omitManifestAfter) {
    const { manifest: _omitted, ...rest } = detail;
    return { ...rest, authoringGuide };
  }
  return { ...detail, authoringGuide };
}
