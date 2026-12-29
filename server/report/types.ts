import path from "node:path";
import { sanitizeDisplayTitle } from "../../shared/display-labels";
import type { ArtboardConnection } from "../../shared/canvas/design";
import type {
  ExportRecord,
  ExportSnapshot,
  ReportArtboard,
  ReportComment,
  ReportExportRequest,
  ReportExportRequestInput,
  ReportLaunch,
  ReportOverview,
  ReportSpacePage,
  ReportStage,
} from "../../shared/report";
import { INBOX_PROJECT_ID } from "../../shared/schema";
import type { DesignLibrary } from "../design-library";
import type { LinkStore } from "../links";
import { pluginDataRoot } from "../store";

/** A design file over this size is left out of an export bundle; a single copy will never bloat a share. */
export const EXPORT_DESIGN_MAX_FILE_BYTES = 16 * 1024 * 1024;
export const EXPORT_DESIGN_MAX_TOTAL_BYTES = 128 * 1024 * 1024;
export const SHARE_ID_RE = /^[a-f0-9]{32}$/;

export function reportRoot(env: Record<string, string | undefined> = process.env): string {
  return pluginDataRoot(env);
}

export function exportsDirectory(root: string): string {
  return path.join(root, "exports");
}

export function exportRecordsFile(root: string): string {
  return path.join(root, "exports.json");
}

export function cleanEntityName(raw: string | null | undefined, maxLength = 200): string | null {
  return sanitizeDisplayTitle(raw, { allowPlaceholder: true, maxLength });
}

export function resolveTaxonomyPoolName(
  poolId: string | null | undefined,
  poolNames: ReadonlyMap<string, string>,
  fallbackNames?: ReadonlyMap<string, string>,
): string | null {
  const id = typeof poolId === "string" ? poolId.trim() : "";
  if (!id || id === INBOX_PROJECT_ID || id === "__none__") return null;
  const direct = cleanEntityName(poolNames.get(id));
  if (direct) return direct;
  if (fallbackNames) {
    const fromFallback = cleanEntityName(fallbackNames.get(id));
    if (fromFallback) return fromFallback;
  }
  return null;
}

/** Data supplied by the board loader; tests and future callers may inject their own. */
export interface ExportBoardData {
  title?: string;
  projects?: Array<{ id: string; name?: string }>;
  boards: import("../../shared/schema").BoardSnapshot[];
  /** Comments keyed by note id. */
  comments?: Record<string, ReportComment[]>;
}

export interface BuildExportDeps {
  root?: string;
  env?: Record<string, string | undefined>;
  now?: () => Date;
  library?: DesignLibrary;
  links?: LinkStore;
  loadBoard?: (request: ReportExportRequest) => Promise<ExportBoardData> | ExportBoardData;
  loadSpacePages?: (root: string) => Promise<ReportSpacePage[]>;
  loadLaunches?: (root: string) => Promise<ReportLaunch[]>;
  host?: string;
  port?: number;
  /** Optional stable 32-char hex shareId to reuse when updating an existing live design share in place. */
  shareId?: string;
}

export interface BuildExportResult {
  record: ExportRecord;
  dir: string;
  snapshot: ExportSnapshot;
  designSnapshot?: { key: string; slug: string; commit: string; previous: string | null; snapshotCreated: true };
}

export interface DesignManifestData {
  title: string;
  kind?: string;
  archetype?: "diagram" | "spec" | "ui";
  description?: string;
  summary?: string;
  overview?: ReportOverview;
  stages?: ReportStage[];
  stageTitles?: string[];
  artboards: ReportArtboard[];
  connections?: ArtboardConnection[];
  storyOrder?: string[];
}

export interface ExportRecordOptions {
  root?: string;
  env?: Record<string, string | undefined>;
}

export interface PublishedDesignReport {
  id: string;
  url: string;
  demoUrl?: string;
  title: string;
  artboards: Array<{ id: string; title: string; file: string; png: string | null }>;
  snapshot?: string;
  snapshotCreated?: boolean;
  previous?: string | null;
}

export interface PublishReportOptions {
  root: string;
  request: ReportExportRequestInput;
  env?: Record<string, string | undefined>;
  now?: () => Date;
  library?: DesignLibrary;
  loadBoard?: BuildExportDeps["loadBoard"];
  loadSpacePages?: BuildExportDeps["loadSpacePages"];
  loadLaunches?: BuildExportDeps["loadLaunches"];
  host?: string;
  local?: boolean;
  port?: number;
  /** Path to the `notes` CLI entry; passed to the hub spawn (plugin host supplies it from Paseo config). */
  cliPath?: string;
  /** Opt-in to listen on 0.0.0.0; defaults to the saved share configuration. */
  allowAllInterfaces?: boolean;
  /** Test seam: start or reuse the LAN hub; defaults to spawning a detached `notes report serve` process. */
  ensureHub?: (options: { root: string; host: string; port?: number; allowAllInterfaces?: boolean; cliPath?: string }) => Promise<{ host: string; bindHost?: string; port: number; reused?: boolean }>;
}

export type { ExportSnapshot };
