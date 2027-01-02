import { isRawInternalId, shortEntityTag } from "../shared/display-labels";
import { t } from "../shared/text";
import {
  readReportServerState,
  readShareConfig,
  selectReportHost,
} from "./report-server/config";
import {
  ensureHubServer,
  resolveHubBuildHash,
  stopHubProcess,
  verifyReportServer,
  withHubLock,
} from "./report-server/hub-process";
import {
  listExportRecords,
  recordRoot,
  updateExportRecord,
} from "./report/export-store";
import type { ExportRecordOptions, PublishReportOptions } from "./report/types";

export {
  EXPORT_DESIGN_MAX_FILE_BYTES,
  EXPORT_DESIGN_MAX_TOTAL_BYTES,
  exportRecordsFile,
  exportsDirectory,
  reportRoot,
  type BuildExportDeps,
  type BuildExportResult,
  type DesignManifestData,
  type ExportBoardData,
  type ExportRecordOptions,
  type ExportSnapshot,
  type PublishedDesignReport,
  type PublishReportOptions,
} from "./report/types";

export { readDesignComments, readDesignManifest } from "./report/manifest";

export {
  getExportRecord,
  isSameDesignShare,
  listExportRecords,
  updateExportRecord,
  upsertExportRecord,
} from "./report/export-store";

export { buildExport, publishReport } from "./report/publisher";

/** Ensures the detached share hub is alive whenever exports.json still has active `serving` records. */
export async function reviveServingHub(options: { root?: string; cliPath?: string; ensureHub?: PublishReportOptions["ensureHub"] } = {}): Promise<boolean> {
  if (!options.cliPath && !options.ensureHub) return false;
  const root = recordRoot(options);
  const serving = (await listExportRecords({ root })).filter(record => record.status === "serving");
  if (serving.length === 0) return false;
  const existing = await readReportServerState(root);
  const existingBind = existing ? existing.bindHost ?? (existing.host === "127.0.0.1" ? "127.0.0.1" : "0.0.0.0") : null;
  const expectedBuildHash = resolveHubBuildHash(options.cliPath);
  if (
    existing
    && existingBind
    && await verifyReportServer(existing.host, existing.port, 500, {
      bindHost: existingBind,
      expectedPid: existing.pid,
      expectedBuildHash,
    }).catch(() => false)
  ) {
    return true;
  }
  const savedConfig = await readShareConfig(root);
  const local = savedConfig.mode === "local";
  let host: string;
  try {
    host = selectReportHost({ local });
  } catch {
    host = "127.0.0.1";
  }
  const preferredPort = serving.find(record => typeof record.port === "number" && record.port > 0)?.port;
  const allowAllInterfaces = savedConfig.allowAllInterfaces === true || savedConfig.mode === "custom";
  await (options.ensureHub ?? ensureHubServer)({
    root,
    host,
    ...(preferredPort ? { port: preferredPort } : {}),
    ...(allowAllInterfaces ? { allowAllInterfaces: true } : {}),
    ...(options.cliPath ? { cliPath: options.cliPath } : {}),
  });
  return true;
}

function formatMissingExportId(id: string): string {
  const trimmed = id.trim();
  if (!trimmed) return "";
  if (/^exp-/i.test(trimmed)) {
    const tail = trimmed.replace(/^exp-/i, "");
    return shortEntityTag(tail.length > 8 ? tail.slice(-8) : tail);
  }
  if (isRawInternalId(trimmed)) return shortEntityTag(trimmed);
  return trimmed;
}

/** Marks an export stopped; when it was the last serving export the hub process is stopped too. */
export async function stopExport(id: string, options: ExportRecordOptions & { stopHub?: (root: string) => Promise<void> } = {}): Promise<{ id: string; status: "stopped"; serverStopped: boolean }> {
  const root = recordRoot(options);
  const stopped = await updateExportRecord(id, { status: "stopped" }, { root });
  if (!stopped) throw new Error(t("serverReport.exportRecordNotFound", { id: formatMissingExportId(id) }));
  const serverStopped = await withHubLock(root, async () => {
    const remaining = (await listExportRecords({ root })).filter(record => record.status === "serving");
    if (remaining.length > 0) return false;
    try {
      await (options.stopHub ?? stopHubProcess)(root);
      return true;
    } catch {
      return false;
    }
  });
  return { id, status: "stopped", serverStopped };
}
