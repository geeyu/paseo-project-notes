import { constants } from "node:fs";
import { access, readdir } from "node:fs/promises";
import { execFile } from "node:child_process";
import { homedir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);
const TIMEOUT_MS = 15_000;
const MAX_OUTPUT = 1 << 20;

/** A copy-on-write checkout opened by ovnfs, named after the launch and restored at the same path. */
export type Checkout = { name: string; path: string };

/** What a launch needs from checkouts; tests replace it and machines without ovnfs fall back to a Git worktree. */
export interface CheckoutPort {
  create(input: { name: string; projectPath: string; baseBranch?: string }): Promise<Checkout>;
  snapshot(name: string): Promise<string>;
  remove(name: string): Promise<void>;
  restore(input: { name: string; snapshotId: string }): Promise<string>;
  /** Whether ovnfs still lists this checkout; the mount path can linger after removal, the listing does not. */
  exists(name: string): Promise<boolean>;
}

/**
 * The daemon often starts from the desktop session, whose PATH lacks the Tern/omp bin directory. Resolve the binary
 * from the explicit override, PATH, then the installs omp and Homebrew use, so a worktree really opens a checkout
 * instead of silently falling back to a slow Git worktree.
 */
async function ovnfsBinary(): Promise<string> {
  const candidates = [
    process.env.OVNFS_BIN?.trim(),
    ...(process.env.PATH ?? "").split(path.delimiter).filter(Boolean).map(directory => path.join(directory, "ovnfs")),
    path.join(homedir(), ".local", "bin", "ovnfs"),
    path.join(homedir(), ".omp", "bin", "ovnfs"),
    path.join(homedir(), "Library", "Application Support", "Tern", "omp", "bin", "ovnfs"),
    "/opt/homebrew/bin/ovnfs",
    "/usr/local/bin/ovnfs",
  ].filter((value): value is string => !!value);
  for (const candidate of new Set(candidates)) {
    try { await access(candidate, constants.X_OK); return candidate; } catch { /* try the next install */ }
  }
  throw Object.assign(new Error("ovnfs not found"), { code: "ENOENT" });
}

async function run(args: string[]): Promise<string> {
  const { stdout } = await exec(await ovnfsBinary(), args, { timeout: TIMEOUT_MS, maxBuffer: MAX_OUTPUT, env: process.env });
  return stdout.trim();
}

/** ovnfs prints its result last, after any notices. */
const resultLine = (stdout: string) => stdout.split("\n").map(line => line.trim()).filter(Boolean).at(-1) ?? "";

export const systemCheckout: CheckoutPort = {
  async create({ name, projectPath, baseBranch }) {
    const path = resultLine(await run(["new", projectPath, "--name", name, ...(baseBranch ? ["--rev", baseBranch] : [])]));
    if (!path) throw new Error("ovnfs did not report a checkout path");
    // The checkout keeps the source branch; `ovnfs land` puts its commits on the folder's branch. Creating a branch
    // here needs git to enter the fresh NFS mount, which can race the mount and fail; nothing downstream needs it.
    // Paseo's helpers can be denied the NFS mount entirely (macOS), so prove the directory is readable before an agent
    // is pointed at it; an unreadable checkout must fall back to a Git worktree instead of failing the agent later.
    try { await readdir(path); }
    catch (error) {
      await run(["rm", name, "--sticky-snapshots", "--force"]).catch(() => undefined);
      throw Object.assign(new Error("ovnfs checkout is not readable by Paseo"), { code: "EACCES", cause: error });
    }
    return { name, path };
  },
  async snapshot(name) {
    const snapshotId = resultLine(await run(["snap", name]));
    if (!snapshotId) throw new Error("ovnfs did not report a snapshot id");
    return snapshotId;
  },
  async remove(name) {
    // The snapshot keeps the work; --force is what lets the checkout go while its folder's branches lack the commits.
    await run(["rm", name, "--sticky-snapshots", "--force"]);
  },
  async restore({ name, snapshotId }) {
    const path = resultLine(await run(["new", "--from", snapshotId, "--name", name]));
    if (!path) throw new Error("ovnfs did not report a checkout path");
    return path;
  },
  async exists(name) {
    const output = await run(["ls", "--json"]);
    try {
      const start = output.indexOf("{");
      const listed = JSON.parse(start >= 0 ? output.slice(start) : output) as { checkouts?: { name?: string }[] };
      return Boolean(listed.checkouts?.some(entry => entry.name === name));
    } catch { return false; }
  },
};
