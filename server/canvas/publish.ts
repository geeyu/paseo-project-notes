import { access, stat } from "node:fs/promises";
import path from "node:path";
import { type PublishedReport, publishedReportSchema } from "../../shared/canvas/publish-schema";
import {
  publishReport, reportRoot, type PublishedDesignReport, type PublishReportOptions,
} from "../report";
import { PLUGIN_ID } from "../store";
import { designDir, designKeyFor } from "./paths";

/** Overrides where the paseo-project-notes CLI is found when the LAN hub needs to be spawned. */
export const PROJECT_NOTES_CLI_ENV = "PROJECT_NOTES_CLI";
export const PROJECT_NOTES_PLUGIN = PLUGIN_ID;

export type DaemonPluginConfig = { plugins?: Record<string, { path?: string } | undefined> };
export type ReadDaemonConfig = () => Promise<{ config: DaemonPluginConfig }>;

export interface PublishToHubOptions {
  env?: Record<string, string | undefined>;
  /** Report data root; defaults to `$PASEO_HOME/plugin-data/paseo-project-notes`. */
  root?: string;
  now?: () => Date;
  library?: PublishReportOptions["library"];
  loadBoard?: PublishReportOptions["loadBoard"];
  loadSpacePages?: PublishReportOptions["loadSpacePages"];
  loadLaunches?: PublishReportOptions["loadLaunches"];
  /** Design library key (e.g. `note-<id>` or `ws-<hash>`); defaults to `designKeyFor(root)`. */
  key?: string;
  host?: string;
  local?: boolean;
  port?: number;
  cliPath?: string;
  ensureHub?: PublishReportOptions["ensureHub"];
  /** Test seam: replaces the in-process publish call. */
  publish?: (options: PublishReportOptions) => Promise<PublishedDesignReport>;
}

async function resolveCliPath(readConfig: ReadDaemonConfig | undefined, options: PublishToHubOptions): Promise<string | undefined> {
  if (options.cliPath) return options.cliPath;
  const env = options.env ?? process.env;
  const fromEnv = env[PROJECT_NOTES_CLI_ENV]?.trim();
  if (fromEnv) return fromEnv;
  if (!readConfig) return undefined;
  // A config read failure is reported to the caller; only a missing plugin entry or binary means no CLI path.
  const { config } = await readConfig();
  const pluginDir = config.plugins?.[PROJECT_NOTES_PLUGIN]?.path?.trim();
  if (!pluginDir) return undefined;
  const candidate = path.join(pluginDir, "bin", "notes.mjs");
  try {
    await access(candidate);
  } catch {
    return undefined;
  }
  return candidate;
}

/** Publishes a design through the in-process project-notes report builder. */
export async function publishToHub(
  root: string,
  slug: string,
  title: string | undefined,
  readConfigOrOptions?: ReadDaemonConfig | PublishToHubOptions,
  extraOptions: PublishToHubOptions = {},
): Promise<PublishedReport> {
  const readConfig = typeof readConfigOrOptions === "function" ? readConfigOrOptions : undefined;
  const options = typeof readConfigOrOptions === "function" ? extraOptions : (readConfigOrOptions ?? extraOptions);
  const env = options.env ?? process.env;
  const directory = designDir(root, slug, undefined, env);
  try {
    await stat(directory);
  } catch {
    throw new Error(`There is no design "${slug}" in this workspace`);
  }
  const cliPath = await resolveCliPath(readConfig, options);
  const key = options.key ?? designKeyFor(root) ?? undefined;
  const published = await (options.publish ?? publishReport)({
    root: options.root ?? reportRoot(env),
    request: { scope: "design", designDir: directory, ...(key ? { key } : {}), slug, title: title?.trim() || slug },
    env,
    ...(options.now ? { now: options.now } : {}),
    ...(options.library ? { library: options.library } : {}),
    ...(options.loadBoard ? { loadBoard: options.loadBoard } : {}),
    ...(options.loadSpacePages ? { loadSpacePages: options.loadSpacePages } : {}),
    ...(options.loadLaunches ? { loadLaunches: options.loadLaunches } : {}),
    ...(options.host ? { host: options.host } : {}),
    ...(options.local !== undefined ? { local: options.local } : {}),
    ...(options.port !== undefined ? { port: options.port } : {}),
    ...(cliPath ? { cliPath } : {}),
    ...(options.ensureHub ? { ensureHub: options.ensureHub } : {}),
  });
  const parsed = publishedReportSchema.safeParse(published);
  if (!parsed.success) {
    throw new Error(`project-notes publish returned an unexpected report: ${parsed.error.issues[0]?.message ?? "invalid"}`);
  }
  return parsed.data;
}
