import { execFile } from "node:child_process";
import { access, stat } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { type PublishedReport, publishedReportSchema } from "../../shared/canvas/rpc";
import { designDir } from "./paths";

const run = promisify(execFile);

const PUBLISH_TIMEOUT_MS = 120_000;
const PUBLISH_MAX_BUFFER = 8 * 1024 * 1024;

/** Overrides where the project-notes report CLI is found, for tests and debugging. */
export const PROJECT_NOTES_CLI_ENV = "PROJECT_NOTES_CLI";
export const PROJECT_NOTES_PLUGIN = "project-notes";

export type DaemonPluginConfig = { plugins?: Record<string, { path?: string } | undefined> };
export type ReadDaemonConfig = () => Promise<{ config: DaemonPluginConfig }>;

/** The CLI's own words for a failure, short enough to show in a toast. */
export function oneLine(text: string, max = 300): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/** execFile rejects with the child's stderr and code on the error, which Error does not declare. */
export function failureOf(error: unknown): { code: unknown; killed: boolean; stderr: string; message: string } {
  const message = error instanceof Error ? error.message : String(error);
  if (!(error instanceof Error)) return { code: undefined, killed: false, stderr: "", message };
  const code = "code" in error ? error.code : undefined;
  const killed = "killed" in error && error.killed === true;
  let stderr = "";
  if ("stderr" in error) {
    if (typeof error.stderr === "string") stderr = error.stderr;
    else if (error.stderr instanceof Uint8Array) stderr = Buffer.from(error.stderr).toString("utf8");
  }
  return { code, killed, stderr, message };
}

/**
 * Resolves the project-notes report CLI: the explicit env override first, then the
 * project-notes plugin directory from paseo config (`<plugin>/bin/notes.mjs`).
 */
export async function resolveProjectNotesCli(readConfig: ReadDaemonConfig): Promise<string> {
  const fromEnv = process.env[PROJECT_NOTES_CLI_ENV]?.trim();
  if (fromEnv) return fromEnv;

  let config: DaemonPluginConfig;
  try {
    ({ config } = await readConfig());
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Could not read paseo config to find the ${PROJECT_NOTES_PLUGIN} plugin: ${oneLine(message)}`);
  }

  const pluginDir = config.plugins?.[PROJECT_NOTES_PLUGIN]?.path?.trim();
  if (!pluginDir) {
    throw new Error(
      `No project-notes report CLI is configured: set ${PROJECT_NOTES_CLI_ENV} or add "plugins.${PROJECT_NOTES_PLUGIN}.path" in paseo config`,
    );
  }
  return path.join(pluginDir, "bin", "notes.mjs");
}

/** Publishes a design through project-notes' report CLI, which screenshots it and returns the report. */
export async function publishToHub(
  root: string,
  slug: string,
  title: string | undefined,
  readConfig: ReadDaemonConfig,
): Promise<PublishedReport> {
  const directory = designDir(root, slug);
  try {
    await stat(directory);
  } catch {
    throw new Error(`There is no design "${slug}" in this workspace`);
  }

  const cli = await resolveProjectNotesCli(readConfig);
  try {
    await access(cli);
  } catch {
    throw new Error(`project-notes report CLI was not found at ${cli}`);
  }

  let stdout: string;
  try {
    ({ stdout } = await run(
      process.execPath,
      [cli, "report", "publish", "--dir", directory, "--slug", slug, "--title", title ?? slug, "--json"],
      { timeout: PUBLISH_TIMEOUT_MS, maxBuffer: PUBLISH_MAX_BUFFER },
    ));
  } catch (error) {
    const failure = failureOf(error);
    if (failure.killed) throw new Error("project-notes report publish did not finish within 120s and was stopped");
    if (failure.code === "ENOENT") throw new Error(`project-notes report CLI was not found at ${cli}`);
    throw new Error(`project-notes report publish failed: ${oneLine(failure.stderr || failure.message)}`);
  }

  // The CLI may log while it works; its result is the last non-empty line of stdout.
  const lines = stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const resultLine = lines.at(-1) ?? "";
  if (!resultLine) throw new Error(`project-notes report publish printed no JSON: ${oneLine(stdout || "(nothing)")}`);
  let json: unknown;
  try {
    json = JSON.parse(resultLine);
  } catch {
    throw new Error(`project-notes report publish printed no JSON: ${oneLine(resultLine)}`);
  }

  const parsed = publishedReportSchema.safeParse(json);
  if (!parsed.success) {
    throw new Error(
      `project-notes report publish printed an unexpected report: ${oneLine(parsed.error.issues[0]?.message ?? resultLine)}`,
    );
  }
  return parsed.data;
}
