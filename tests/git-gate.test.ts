import { afterEach, describe, expect, it, vi } from "vitest";
vi.mock("../server/i18n-server", () => ({ createLocaleService: () => ({ dispose() {}, ready: Promise.resolve() }) }));

import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import contribute from "../index.server";
import {
  ActiveAgentsGuard,
  BoundWorkspaceGuard,
  CompositeArchiveGuard,
  DirtyWorktreeGuard,
  PendingReviewDesignGuard,
  UnpushedCommitsGuard,
  checkGitWorkspaceClean,
  checkWorkspaceArchiveSafety,
  type ArchiveGuardContext,
} from "../server/git-gate";
import { createRuntimeConfig } from "../server/runtime-config";
import { pluginDataRoot } from "../server/store";

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];

async function makeTemp(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", args, {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test Bot",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test Bot",
      GIT_COMMITTER_EMAIL: "test@example.com",
      GIT_TERMINAL_PROMPT: "0",
    },
  });
  return stdout.trim();
}

async function initRepoWithOrigin(): Promise<{ origin: string; repo: string }> {
  const base = await makeTemp("pn-git-gate-");
  const origin = path.join(base, "origin.git");
  const repo = path.join(base, "work");
  await mkdir(origin, { recursive: true });
  await mkdir(repo, { recursive: true });
  await git(origin, ["init", "--bare", "--initial-branch=main"]);
  await git(repo, ["init", "--initial-branch=main"]);
  await git(repo, ["config", "user.name", "Test Bot"]);
  await git(repo, ["config", "user.email", "test@example.com"]);
  await writeFile(path.join(repo, "README.md"), "# Demo\n", "utf8");
  await git(repo, ["add", "README.md"]);
  await git(repo, ["commit", "-m", "initial commit"]);
  await git(repo, ["remote", "add", "origin", origin]);
  await git(repo, ["push", "-u", "origin", "main"]);
  return { origin, repo };
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map(dir => rm(dir, { recursive: true, force: true }).catch(() => undefined)));
});

describe("P0-1 Read-only Git Archive Safety Gate (server/git-gate.ts)", () => {
  it("returns clean=true and isGitRepo=false for plain non-git directories and virtual paths", async () => {
    const plainDir = await makeTemp("pn-plain-space-");
    await writeFile(path.join(plainDir, "notes.md"), "planning doc", "utf8");

    const plainRes = await checkGitWorkspaceClean(plainDir);
    expect(plainRes).toMatchObject({
      isGitRepo: false,
      clean: true,
      dirtyFiles: [],
      untrackedFiles: [],
      unpushedCommits: [],
      stashCount: 0,
      reasons: [],
    });

    const virtualRes = await checkGitWorkspaceClean("pn:key:dsn-123");
    expect(virtualRes.isGitRepo).toBe(false);
    expect(virtualRes.clean).toBe(true);

    const missingRes = await checkGitWorkspaceClean(path.join(plainDir, "does-not-exist"));
    expect(missingRes.isGitRepo).toBe(false);
    expect(missingRes.clean).toBe(true);
  });

  it("passes a clean git repo synced with upstream and catches modified + untracked files separately", async () => {
    const { repo } = await initRepoWithOrigin();

    const clean = await checkGitWorkspaceClean(repo);
    expect(clean.isGitRepo).toBe(true);
    expect(clean.clean).toBe(true);
    expect(clean.dirtyFiles).toEqual([]);
    expect(clean.untrackedFiles).toEqual([]);
    expect(clean.unpushedCommits).toEqual([]);
    expect(clean.stashCount).toBe(0);

    // Modify tracked file + add untracked file
    await writeFile(path.join(repo, "README.md"), "# Modified\n", "utf8");
    await writeFile(path.join(repo, "scratch.ts"), "export const x = 1;\n", "utf8");

    const dirty = await checkGitWorkspaceClean(repo);
    expect(dirty.isGitRepo).toBe(true);
    expect(dirty.clean).toBe(false);
    expect(dirty.dirtyFiles).toContain("README.md");
    expect(dirty.untrackedFiles).toContain("scratch.ts");
    expect(dirty.reasons.join(" ")).toContain("uncommitted change");
    expect(dirty.reasons.join(" ")).toContain("untracked file");
  });

  it("blocks unpushed commits against upstream, origin baseline without upstream, local baseline, and sole local commit without remote", async () => {
    // 1. Upstream exists: local commit ahead of @{u}
    const { repo } = await initRepoWithOrigin();
    await writeFile(path.join(repo, "feature.ts"), "export const a = 1;\n", "utf8");
    await git(repo, ["add", "feature.ts"]);
    await git(repo, ["commit", "-m", "feat: add feature"]);

    const aheadUpstream = await checkGitWorkspaceClean(repo);
    expect(aheadUpstream.clean).toBe(false);
    expect(aheadUpstream.unpushedCommits).toHaveLength(1);
    expect(aheadUpstream.unpushedCommits[0]).toContain("feat: add feature");

    // Push to upstream -> clean again
    await git(repo, ["push"]);
    expect((await checkGitWorkspaceClean(repo)).clean).toBe(true);

    // 2. Branch without upstream (e.g. worktree branch-off): clean at origin/main, dirty after new commit
    await git(repo, ["checkout", "-b", "notes/untracked-branch"]);
    expect((await checkGitWorkspaceClean(repo)).clean).toBe(true);

    await writeFile(path.join(repo, "branch-only.ts"), "export const b = 2;\n", "utf8");
    await git(repo, ["add", "branch-only.ts"]);
    await git(repo, ["commit", "-m", "wip: unpushed branch commit"]);

    const aheadOriginMain = await checkGitWorkspaceClean(repo);
    expect(aheadOriginMain.clean).toBe(false);
    expect(aheadOriginMain.unpushedCommits).toHaveLength(1);
    expect(aheadOriginMain.unpushedCommits[0]).toContain("wip: unpushed branch commit");

    // 3. No remote at all: sole local commit on single branch MUST NOT be silently treated as clean!
    const localOnly = await makeTemp("pn-local-only-");
    await git(localOnly, ["init", "--initial-branch=main"]);
    await git(localOnly, ["config", "user.name", "Test Bot"]);
    await git(localOnly, ["config", "user.email", "test@example.com"]);
    await writeFile(path.join(localOnly, "sole.ts"), "export const sole = true;\n", "utf8");
    await git(localOnly, ["add", "sole.ts"]);
    await git(localOnly, ["commit", "-m", "sole local commit"]);

    const soleResult = await checkGitWorkspaceClean(localOnly);
    expect(soleResult.isGitRepo).toBe(true);
    expect(soleResult.clean).toBe(false);
    expect(soleResult.compareRef).toBe("no-upstream-or-baseline");
    expect(soleResult.unpushedCommits).toHaveLength(1);
    expect(soleResult.unpushedCommits[0]).toContain("sole local commit");

    // 4. Local-only repo feature branch compared against local `main`
    await git(localOnly, ["checkout", "-b", "feat/local-branch"]);
    // Freshly branched from main with no unique commits -> clean vs main
    expect((await checkGitWorkspaceClean(localOnly)).clean).toBe(true);
    await writeFile(path.join(localOnly, "feat2.ts"), "export const f = 2;\n", "utf8");
    await git(localOnly, ["add", "feat2.ts"]);
    await git(localOnly, ["commit", "-m", "local unmerged commit"]);
    const unmergedLocal = await checkGitWorkspaceClean(localOnly);
    expect(unmergedLocal.clean).toBe(false);
    expect(unmergedLocal.compareRef).toBe("main");
    expect(unmergedLocal.unpushedCommits[0]).toContain("local unmerged commit");
  });

  it("blocks archive when git stash list is non-empty", async () => {
    const { repo } = await initRepoWithOrigin();
    await writeFile(path.join(repo, "README.md"), "# Stashed\n", "utf8");
    await git(repo, ["stash", "push", "-m", "wip-stash"]);

    const res = await checkGitWorkspaceClean(repo);
    expect(res.isGitRepo).toBe(true);
    expect(res.clean).toBe(false);
    expect(res.stashCount).toBe(1);
    expect(res.stashes[0]).toContain("wip-stash");
    expect(res.reasons.join(" ")).toContain("stash");
  });

  it("enforces bound=true, active turns, and fail-closed agent inspection in checkWorkspaceArchiveSafety", async () => {
    const plainDir = await makeTemp("pn-safety-plain-");

    // 1. bound=true Space is always rejected
    const boundRes = await checkWorkspaceArchiveSafety({
      workspaceId: "ws-bound",
      cwd: plainDir,
      bound: true,
    });
    expect(boundRes.safe).toBe(false);
    expect(boundRes.bound).toBe(true);
    expect(boundRes.reasons.join(" ")).toContain("bound=true");

    // 2. Active running agent turn blocks archive
    const runningPaseo = {
      agents: {
        list: vi.fn(async () => ({
          entries: [{
            agent: { id: "ag-busy", workspaceId: "ws-busy", status: "running", title: "Coding" },
          }],
        })),
      },
    };
    const busyRes = await checkWorkspaceArchiveSafety({
      workspaceId: "ws-busy",
      cwd: plainDir,
      paseo: runningPaseo,
    });
    expect(busyRes.safe).toBe(false);
    expect(busyRes.activeTurnAgents).toHaveLength(1);
    expect(busyRes.activeTurnAgents[0]).toMatchObject({ agentId: "ag-busy", status: "running" });

    // 3. Failing agents.list fails closed
    const brokenPaseo = {
      agents: {
        list: vi.fn(async () => { throw new Error("daemon disconnected"); }),
      },
    };
    const errRes = await checkWorkspaceArchiveSafety({
      workspaceId: "ws-err",
      cwd: plainDir,
      paseo: brokenPaseo,
    });
    expect(errRes.safe).toBe(false);
    expect(errRes.reasons.join(" ")).toContain("daemon disconnected");

    // 4. Clean non-git directory with idle agents and bound=false passes
    const idlePaseo = {
      agents: {
        list: vi.fn(async () => ({
          entries: [{
            agent: { id: "ag-idle", workspaceId: "ws-ok", status: "idle", title: "Done" },
          }],
        })),
      },
    };
    const okRes = await checkWorkspaceArchiveSafety({
      workspaceId: "ws-ok",
      cwd: plainDir,
      paseo: idlePaseo,
    });
    expect(okRes.safe).toBe(true);
    expect(okRes.reasons).toEqual([]);

    // 5. P1-2: Workspace lookup failure / timeout / repo-backed missing cwd MUST fail closed
    const failingLookupPaseo = {
      workspaces: {
        ref: vi.fn(() => ({
          current: () => null,
          refresh: vi.fn(async () => { throw new Error("lookup timed out"); }),
        })),
        list: vi.fn(async () => { throw new Error("list timed out"); }),
      },
      agents: { list: vi.fn(async () => ({ entries: [] })) },
    };
    const lookupFailRes = await checkWorkspaceArchiveSafety({
      workspaceId: "ws-lookup-fail",
      paseo: failingLookupPaseo,
    });
    expect(lookupFailRes.safe).toBe(false);
    expect(lookupFailRes.reasons.join(" ")).toContain("lookup failed");

    const unknownWsPaseo = {
      workspaces: {
        ref: vi.fn(() => ({ current: () => null, refresh: vi.fn(async () => null) })),
        list: vi.fn(async () => ({ entries: [] })),
      },
      agents: { list: vi.fn(async () => ({ entries: [] })) },
    };
    const unknownRes = await checkWorkspaceArchiveSafety({
      workspaceId: "ws-missing",
      paseo: unknownWsPaseo,
    });
    expect(unknownRes.safe).toBe(false);
    expect(unknownRes.reasons.join(" ")).toContain("not found");

    // Confirmed directory-less projectless Space (`found: true, projectId: null, cwd: null`) IS allowed
    const confirmedProjectlessPaseo = {
      workspaces: {
        ref: vi.fn(() => ({
          current: () => ({ projectId: null, workspaceDirectory: null }),
          refresh: vi.fn(async () => ({ projectId: null, workspaceDirectory: null })),
        })),
        list: vi.fn(async () => ({ entries: [{ id: "ws-projless", projectId: null, workspaceDirectory: null }] })),
      },
      agents: { list: vi.fn(async () => ({ entries: [] })) },
    };
    const projlessRes = await checkWorkspaceArchiveSafety({
      workspaceId: "ws-projless",
      paseo: confirmedProjectlessPaseo,
    });
    expect(projlessRes.safe).toBe(true);
  });

  it("handles real git worktree add scenarios accurately (P0-3 stash isolation, P0-4 local-ahead & merged worktree, isolated commit, unborn branch, strict timeout)", async () => {
    const { repo } = await initRepoWithOrigin();

    // 1. Advance local `main` ahead of `origin/main` by 2 unpushed commits AND create an unrelated stash on `main`.
    await writeFile(path.join(repo, "local-1.ts"), "export const l1 = 1;\n", "utf8");
    await git(repo, ["add", "local-1.ts"]);
    await git(repo, ["commit", "-m", "local main commit 1"]);
    await writeFile(path.join(repo, "local-2.ts"), "export const l2 = 2;\n", "utf8");
    await git(repo, ["add", "local-2.ts"]);
    await git(repo, ["commit", "-m", "local main commit 2"]);

    await writeFile(path.join(repo, "README.md"), "# Main repo stash\n", "utf8");
    await git(repo, ["stash", "push", "-m", "main-unrelated-stash"]);

    // Main repo itself has stash + ahead commits -> dirty
    const mainCheck = await checkGitWorkspaceClean(repo);
    expect(mainCheck.isLinkedWorktree).toBe(false);
    expect(mainCheck.clean).toBe(false);
    expect(mainCheck.stashCount).toBe(1);

    // 2. Create a real linked worktree branched off local `main` (which is ahead of `origin/main`).
    const wtDir = path.join(path.dirname(repo), "wt-task-1");
    await git(repo, ["worktree", "add", "-b", "notes/task-1", wtDir, "main"]);

    // Empty worktree whose HEAD is already contained by local `main`, even though main has a stash and is ahead of origin/main:
    // MUST be clean (removing this worktree loses zero commits and never touches main's stash)!
    const wtClean = await checkGitWorkspaceClean(wtDir);
    expect(wtClean.isGitRepo).toBe(true);
    expect(wtClean.isLinkedWorktree).toBe(true);
    expect(wtClean.clean).toBe(true);
    expect(wtClean.unpushedCommits).toEqual([]);
    expect(wtClean.stashCount).toBe(0);

    // 3. Make a truly isolated commit inside the worktree -> MUST block!
    await writeFile(path.join(wtDir, "wt-work.ts"), "export const wt = 1;\n", "utf8");
    await git(wtDir, ["add", "wt-work.ts"]);
    await git(wtDir, ["commit", "-m", "feat: isolated worktree commit"]);

    const wtIsolated = await checkGitWorkspaceClean(wtDir);
    expect(wtIsolated.isLinkedWorktree).toBe(true);
    expect(wtIsolated.clean).toBe(false);
    expect(wtIsolated.unpushedCommits.some(c => c.includes("isolated worktree commit"))).toBe(true);

    // 4. Merge the worktree branch into local `main` (still without pushing to origin) -> HEAD is now safely in `main` -> clean!
    await git(repo, ["merge", "--ff-only", "notes/task-1"]);
    const wtMerged = await checkGitWorkspaceClean(wtDir);
    expect(wtMerged.isLinkedWorktree).toBe(true);
    expect(wtMerged.clean).toBe(true);
    expect(wtMerged.unpushedCommits).toEqual([]);

    // 5. Stash explicitly created ON the worktree's own branch -> flagged!
    await writeFile(path.join(wtDir, "wt-work.ts"), "export const wt = 99;\n", "utf8");
    await git(wtDir, ["stash", "push", "-m", "wt-own-wip"]);
    const wtOwnStash = await checkGitWorkspaceClean(wtDir);
    expect(wtOwnStash.clean).toBe(false);
    expect(wtOwnStash.stashCount).toBe(1);
    expect(wtOwnStash.stashes[0]).toContain("On notes/task-1");

    // 6. Fresh `git init` unborn branch (zero commits)
    const unbornDir = await makeTemp("pn-unborn-");
    await git(unbornDir, ["init", "--initial-branch=main"]);
    const unbornEmpty = await checkGitWorkspaceClean(unbornDir);
    expect(unbornEmpty.isGitRepo).toBe(true);
    expect(unbornEmpty.clean).toBe(true);
    await writeFile(path.join(unbornDir, "draft.ts"), "export {};\n", "utf8");
    const unbornDirty = await checkGitWorkspaceClean(unbornDir);
    expect(unbornDirty.clean).toBe(false);
    expect(unbornDirty.untrackedFiles).toContain("draft.ts");

    // 7. Strict timeout budget fails closed immediately with timedOut=true
    const timedOut = await checkGitWorkspaceClean(repo, { timeoutMs: 0 });
    expect(timedOut.clean).toBe(false);
    expect(timedOut.timedOut).toBe(true);
  });

  it("emits PluginArchiveWarning with code project_notes_dirty_git_workspace in workspace.archive.before hook (Layer 2)", async () => {
    const prevHome = process.env.PASEO_HOME;
    const home = await makeTemp("pn-hook-git-home-");
    process.env.PASEO_HOME = home;
    await mkdir(pluginDataRoot({ PASEO_HOME: home }), { recursive: true });

    const { repo } = await initRepoWithOrigin();
    await writeFile(path.join(repo, "dirty.txt"), "unsaved work\n", "utf8");

    const hooks = new Map<string, Array<(payload: unknown, ctx: unknown) => Promise<unknown>>>();
    const server = {
      handle: () => undefined,
      addHook: (name: string, fn: (payload: unknown, ctx: unknown) => Promise<unknown>) => {
        const list = hooks.get(name) ?? [];
        list.push(fn);
        hooks.set(name, list);
        return () => undefined;
      },
      registerSettings: () => ({
        read: async () => ({ status: "ready", values: { language: "zh-CN", archiveOnDone: true, restoreOnReopen: true } }),
        subscribe: () => () => undefined,
      }),
      registerProvider: () => undefined,
    };
    const cleanup = contribute(server as unknown as PluginServerContext);
    try {
      const archiveHandlers = hooks.get("workspace.archive.before") ?? [];
      expect(archiveHandlers.length).toBeGreaterThan(0);

      const dirtyOut = await archiveHandlers[0]!(
        { workspace: { id: "ws-dirty", projectId: "prj_1", cwd: repo, name: "Dirty WS", archivedAt: null, untrusted: false, metadata: {} } },
        { paseo: {}, signal: new AbortController().signal },
      ) as { warnings?: Array<{ code?: string; message: string }> } | undefined;

      expect(dirtyOut?.warnings).toBeDefined();
      expect(dirtyOut!.warnings).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            code: "project_notes_dirty_git_workspace",
            message: expect.stringContaining("dirty.txt"),
          }),
        ]),
      );

      // Remove untracked file -> clean workspace returns undefined
      await rm(path.join(repo, "dirty.txt"));
      const cleanOut = await archiveHandlers[0]!(
        { workspace: { id: "ws-clean", projectId: "prj_1", cwd: repo, name: "Clean WS", archivedAt: null, untrusted: false, metadata: {} } },
        { paseo: {}, signal: new AbortController().signal },
      );
      expect(cleanOut).toBeUndefined();
    } finally {
      await cleanup();
      if (prevHome === undefined) delete process.env.PASEO_HOME;
      else process.env.PASEO_HOME = prevHome;
    }
  });

  it("composes independently testable ArchiveGuard[] instances with structured warnings and RuntimeConfig", async () => {
    const config = createRuntimeConfig({ ...process.env, PASEO_GIT_TIMEOUT_MS: "4500" });
    expect(config.gitTimeoutMs).toBe(4500);

    const baseCtx: ArchiveGuardContext = {
      workspaceId: "wks_composite",
      bound: false,
      candidateAgentIds: [],
      checkActiveTurns: true,
      checkGit: async cwd => ({
        isGitRepo: true,
        isLinkedWorktree: true,
        clean: false,
        cwd,
        branch: "notes/feature",
        dirtyFiles: ["src/index.ts"],
        untrackedFiles: ["tmp.log"],
        unpushedCommits: ["abc1234 feat: work in progress"],
        compareRef: "origin/main",
        stashCount: 1,
        stashes: ["stash@{0}: WIP on notes/feature: abc1234"],
        reasons: [],
      }),
      config,
      pendingReviewDesigns: [
        { designId: "dsn-1/checkout", title: "Checkout", state: "in_review", openDecisions: 2 },
        { designId: "dsn-2/shipped", title: "Shipped", state: "delivered", openDecisions: 0 },
      ],
      blockOnPendingReviewDesigns: true,
      cwd: "/tmp/repo",
      resolvedCwd: null,
      git: {
        isGitRepo: true,
        isLinkedWorktree: true,
        clean: false,
        cwd: "/tmp/repo",
        branch: "notes/feature",
        dirtyFiles: ["src/index.ts"],
        untrackedFiles: ["tmp.log"],
        unpushedCommits: ["abc1234 feat: work in progress"],
        compareRef: "origin/main",
        stashCount: 1,
        stashes: ["stash@{0}: WIP on notes/feature: abc1234"],
        reasons: [],
      },
      activeTurnAgents: [],
    };

    // Each guard is independently testable and returns structured ArchiveGuardWarning items.
    expect(new BoundWorkspaceGuard().evaluate({ ...baseCtx, bound: true })).toMatchObject({
      allowed: false,
      warnings: [expect.objectContaining({ guard: "bound-workspace", code: "bound_workspace", severity: "block" })],
    });
    expect(new DirtyWorktreeGuard().evaluate(baseCtx).warnings.map(w => w.code)).toEqual([
      "dirty_worktree",
      "untracked_files",
      "git_stash",
    ]);
    expect(new UnpushedCommitsGuard().evaluate(baseCtx)).toMatchObject({
      allowed: false,
      warnings: [expect.objectContaining({ guard: "unpushed-commits", code: "unpushed_commits", severity: "block" })],
    });
    expect(new PendingReviewDesignGuard().evaluate(baseCtx)).toMatchObject({
      allowed: false,
      warnings: [expect.objectContaining({ guard: "pending-review-design", code: "pending_review_design", severity: "block" })],
    });
    expect(new PendingReviewDesignGuard().evaluate({ ...baseCtx, blockOnPendingReviewDesigns: false })).toMatchObject({
      allowed: true,
      warnings: [expect.objectContaining({ code: "pending_review_design", severity: "warn" })],
    });

    const composite = new CompositeArchiveGuard([
      new BoundWorkspaceGuard(),
      new ActiveAgentsGuard(),
      new DirtyWorktreeGuard(),
      new UnpushedCommitsGuard(),
      new PendingReviewDesignGuard(),
    ]);
    const compositeResult = await composite.evaluate(baseCtx);
    expect(compositeResult.allowed).toBe(false);
    expect(compositeResult.warnings.map(w => w.code)).toEqual([
      "dirty_worktree",
      "untracked_files",
      "git_stash",
      "unpushed_commits",
      "pending_review_design",
    ]);

    // checkWorkspaceArchiveSafety surfaces PendingReviewDesignGuard warnings cleanly alongside reasons.
    const plainDir = await makeTemp("pn-design-guard-");
    const safety = await checkWorkspaceArchiveSafety({
      workspaceId: "wks_design_pending",
      cwd: plainDir,
      config,
      pendingReviewDesigns: [{ designId: "dsn-1/spec", title: "Spec", state: "in_review", openDecisions: 1 }],
    });
    expect(safety.safe).toBe(false);
    expect(safety.warnings?.some(w => w.code === "pending_review_design")).toBe(true);
    expect(safety.reasons[0]).toContain("Spec");
  });
});
