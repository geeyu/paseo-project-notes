import { stat } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { sanitizeDisplayTitle } from "../shared/display-labels";
import { precheckReportExport, type ReportExportResult, type ReportExportRpcInput } from "../shared/report";
import { t } from "../shared/text";
import { assertSafeSegment, designLibraryRoot, listDesigns } from "./design-library";
import { buildExport, getExportRecord, publishReport, reportRoot } from "./report";

type Paseo = PluginHandlerContext["paseo"];

function designErrorLabel(key: string | undefined, slug: string): string {
  const cleanSlug = sanitizeDisplayTitle(slug, { allowPlaceholder: true });
  const cleanKey = sanitizeDisplayTitle(key, { allowPlaceholder: true });
  if (cleanKey && cleanSlug && cleanKey !== cleanSlug) return `${cleanKey}/${cleanSlug}`;
  if (cleanSlug) return cleanSlug;
  if (cleanKey) return cleanKey;
  return t("designs.cardUntitled");
}

/** Resolves the design directory a report export targets. */
export async function resolveDesignDir(key: string | undefined, slug: string): Promise<string> {
  const root = designLibraryRoot();
  const inside = async (safeKey: string, safeSlug: string) => {
    const dir = path.join(root, safeKey, safeSlug);
    const info = await stat(dir).catch(() => null);
    if (!info?.isDirectory()) throw new Error(t("reportExport.errorDesignNotFound", { design: designErrorLabel(safeKey, safeSlug) }));
    return dir;
  };
  if (key) {
    return inside(
      assertSafeSegment(key, t("serverDesign.segmentLibraryKey")),
      assertSafeSegment(slug, t("serverDesign.segmentDesignSlug")),
    );
  }
  const matches = (await listDesigns()).filter(entry => entry.slug === slug);
  if (!matches.length) throw new Error(t("reportExport.errorDesignNotFound", { design: designErrorLabel(undefined, slug) }));
  if (matches.length > 1) throw new Error(t("reportExport.errorDesignAmbiguous", { design: designErrorLabel(undefined, slug) }));
  return inside(matches[0]!.key, matches[0]!.slug);
}

/** Prechecks the request, then runs a static export or publishes a LAN/remote report. */
export async function runReportExport(input: ReportExportRpcInput, deps: { paseo: Paseo; cliPath(paseo: Paseo): Promise<string | null> }): Promise<ReportExportResult> {
  const precheck = precheckReportExport({
    scope: input.scope,
    ...(input.title ? { title: input.title } : {}),
    ...(input.include ? { include: input.include } : {}),
    confirmed: true,
  });
  if (!precheck.ok) throw new Error(t(precheck.code === "no-content" ? "reportExport.errorNoContent" : "reportExport.errorMissingDesign"));
  let request = precheck.request;
  if (request.scope === "design") {
    const designDir = await resolveDesignDir(request.key, request.slug ?? "");
    request = { ...request, designDir };
  }
  const root = reportRoot();
  const mode = input.mode ?? "lan";
  if (mode === "static") {
    const built = await buildExport(request, { root });
    const record = built.record;
    return {
      id: record.id,
      url: pathToFileURL(path.join(record.dir, "index.html")).href,
      title: record.title,
      dir: record.dir,
      createdAt: record.createdAt,
      snapshotAt: record.snapshotAt,
      shareId: record.shareId,
      host: record.host,
      port: record.port,
      status: record.status,
    };
  }
  if (mode === "remote") throw new Error(t("reportExport.errorRemoteUnavailable"));
  const cliPath = (await deps.cliPath(deps.paseo)) ?? undefined;
  const published = await publishReport({ root, request, ...(cliPath ? { cliPath } : {}), ...(input.local ? { local: true } : {}) });
  const record = await getExportRecord(published.id, { root });
  if (!record?.url) throw new Error(t("reportExport.errorRecordMissing"));
  return {
    id: record.id,
    url: published.url || record.url,
    title: record.title,
    dir: record.dir,
    createdAt: record.createdAt,
    snapshotAt: record.snapshotAt,
    shareId: record.shareId,
    host: record.host,
    port: record.port,
    status: record.status,
  };
}
