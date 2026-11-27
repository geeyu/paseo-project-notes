import { execFile } from "node:child_process";
import { promisify } from "node:util";

const exec = promisify(execFile);
const TIMEOUT_MS = 15_000;
const MAX_OUTPUT = 1 << 20;

/** A copy-on-write checkout opened by ovnfs, named after the launch and restored at the same path. */
export type Checkout = { name: string; path: string };

/** What a launch needs from checkouts; tests replace it and machines without ovnfs fall back to a Git worktree. */
export interface CheckoutPort {
  create(input: { name: string; projectPath: string; branch: string; baseBranch?: string }): Promise<Checkout>;
  snapshot(name: string): Promise<string>;
  remove(name: string): Promise<void>;
  restore(input: { name: string; snapshotId: string }): Promise<string>;
  /** Whether ovnfs still lists this checkout; the mount path can linger after removal, the listing does not. */
  exists(name: string): Promise<boolean>;
}

const binary = () => process.env.OVNFS_BIN?.trim() || "ovnfs";

async function run(args: string[]): Promise<string> {
  const { stdout } = await exec(binary(), args, { timeout: TIMEOUT_MS, maxBuffer: MAX_OUTPUT, env: process.env });
  return stdout.trim();
}

/** ovnfs prints its result last, after any notices. */
const resultLine = (stdout: string) => stdout.split("\n").map(line => line.trim()).filter(Boolean).at(-1) ?? "";

export const systemCheckout: CheckoutPort = {
  async create({ name, projectPath, branch, baseBranch }) {
    const path = resultLine(await run(["new", projectPath, "--name", name, ...(baseBranch ? ["--rev", baseBranch] : [])]));
    if (!path) throw new Error("ovnfs did not report a checkout path");
    // The branch names what the checkout is for; `ovnfs land` puts its commits on the folder's branch.
    try {
      await exec("git", ["-C", path, "checkout", "-q", "-b", branch], { timeout: TIMEOUT_MS, maxBuffer: MAX_OUTPUT, env: process.env });
    } catch (error) {
      await run(["rm", name]).catch(() => undefined);
      throw error;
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
