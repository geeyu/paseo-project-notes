import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { publishToHub } from "../server/canvas/publish";
import { ensureRepo } from "../server/canvas/repo";
import { listEntries, registryFile, repoPath } from "../server/canvas/registry";
import { listActiveDesigns, liveDesignRepoRoot, resolveDesignFolder } from "../server/design-library";
import { buildExport, listExportRecords, reportRoot } from "../server/report";

const directories: string[] = [];

afterEach(async () => {
  await Promise.all(directories.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});

describe("self-contained design data paths", () => {
  it("stores the design repository and registry inside this plugin's data folder", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "pn-s2-home-"));
    directories.push(home);
    const saved = { home: process.env.PASEO_HOME, repo: process.env.PASEO_DESIGN_REPO };
    delete process.env.PASEO_DESIGN_REPO;
    process.env.PASEO_HOME = home;
    try {
      expect(repoPath()).toBe(path.join(home, "plugin-data", "project-notes", "designs-workspace"));
      expect(registryFile()).toBe(path.join(home, "plugin-data", "project-notes", "canvas-registry.json"));
      expect(await liveDesignRepoRoot({ PASEO_HOME: home })).toBeNull();
    } finally {
      if (saved.home === undefined) delete process.env.PASEO_HOME; else process.env.PASEO_HOME = saved.home;
      if (saved.repo === undefined) delete process.env.PASEO_DESIGN_REPO; else process.env.PASEO_DESIGN_REPO = saved.repo;
    }
  });

  it("reads a legacy design-canvas registry when the new file is absent", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "pn-s2-legacy-"));
    directories.push(home);
    const saved = { home: process.env.PASEO_HOME, repo: process.env.PASEO_DESIGN_REPO };
    delete process.env.PASEO_DESIGN_REPO;
    process.env.PASEO_HOME = home;
    try {
      const designKey = "note-00000000-0000-4000-8000-000000000001";
      const legacy = path.join(home, "plugin-data", "design-canvas", "registry.json");
      await mkdir(path.dirname(legacy), { recursive: true });
      await writeFile(legacy, JSON.stringify({
        version: 1,
        entries: { [designKey]: { designKey, kind: "note", noteId: "00000000-0000-4000-8000-000000000001", state: "active" } },
      }), "utf8");
      expect(listEntries().map(entry => entry.designKey)).toEqual([designKey]);
    } finally {
      if (saved.home === undefined) delete process.env.PASEO_HOME; else process.env.PASEO_HOME = saved.home;
      if (saved.repo === undefined) delete process.env.PASEO_DESIGN_REPO; else process.env.PASEO_DESIGN_REPO = saved.repo;
    }
  });

  it("reads the live design repository from this plugin's canvas registry", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "pn-s2-live-"));
    directories.push(root);
    const home = path.join(root, "home");
    const repo = path.join(root, "live-repo");
    await mkdir(path.join(home, "plugin-data", "project-notes"), { recursive: true });
    await writeFile(path.join(home, "plugin-data", "project-notes", "canvas-registry.json"), JSON.stringify({ version: 1, repo, entries: {} }), "utf8");
    expect(await liveDesignRepoRoot({ PASEO_HOME: home })).toBe(repo);
  });

  it("reads entries and repo from the legacy registry only when the primary registry is absent", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "pn-s2-legacy-only-"));
    directories.push(root);
    const home = path.join(root, "home");
    const repo = path.join(root, "live-repo");
    const designKey = "ws-000000000001";
    const designDir = path.join(repo, "designs", designKey, "demo");
    await mkdir(designDir, { recursive: true });
    await writeFile(path.join(designDir, "design.json"), JSON.stringify({ version: 1, title: "旧设计", artboards: [] }), "utf8");
    const legacy = path.join(home, "plugin-data", "design-canvas", "registry.json");
    await mkdir(path.dirname(legacy), { recursive: true });
    await writeFile(legacy, JSON.stringify({
      version: 1, repo,
      entries: { [designKey]: { designKey, dir: `designs/${designKey}`, workspaceIds: ["wks_1"] } },
    }), "utf8");
    const env = { PASEO_HOME: home };
    expect(await liveDesignRepoRoot(env)).toBe(repo);
    expect((await listActiveDesigns(env)).map(entry => `${entry.key}/${entry.slug}`)).toEqual([`${designKey}/demo`]);
  });

  it("does not fall back to the legacy registry when the primary registry is corrupt", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "pn-s2-corrupt-"));
    directories.push(root);
    const home = path.join(root, "home");
    const repo = path.join(root, "live-repo");
    const designKey = "ws-000000000002";
    const designDir = path.join(repo, "designs", designKey, "demo");
    await mkdir(designDir, { recursive: true });
    await writeFile(path.join(designDir, "design.json"), JSON.stringify({ version: 1, title: "旧设计", artboards: [] }), "utf8");
    const legacy = path.join(home, "plugin-data", "design-canvas", "registry.json");
    await mkdir(path.dirname(legacy), { recursive: true });
    await writeFile(legacy, JSON.stringify({
      version: 1, repo,
      entries: { [designKey]: { designKey, dir: `designs/${designKey}`, workspaceIds: ["wks_1"] } },
    }), "utf8");
    const primary = registryFile({ PASEO_HOME: home });
    await mkdir(path.dirname(primary), { recursive: true });
    await writeFile(primary, "{ not json", "utf8");
    const env = { PASEO_HOME: home };
    expect(await liveDesignRepoRoot(env)).toBeNull();
    expect(await listActiveDesigns(env)).toEqual([]);
  });

  it("never leaks host designs or export records into an isolated env", async () => {
    const base = await mkdtemp(path.join(tmpdir(), "pn-s2-isolation-"));
    directories.push(base);
    const hostHome = path.join(base, "host-home");
    const isoHome = path.join(base, "iso-home");
    const hostKey = "note-00000000-0000-4000-8000-000000000011";
    const isoKey = "note-00000000-0000-4000-8000-000000000012";
    const hostRepo = path.join(hostHome, "plugin-data", "project-notes", "designs-workspace");
    const isoRepo = path.join(isoHome, "plugin-data", "project-notes", "designs-workspace");
    const writeDesign = async (dir: string, title: string) => {
      await mkdir(dir, { recursive: true });
      await writeFile(path.join(dir, "design.json"), JSON.stringify({ version: 1, title, artboards: [] }), "utf8");
    };
    // The external host home carries a live design, a snapshot-library design, a legacy registry and an export record.
    await writeDesign(path.join(hostRepo, "designs", hostKey, "host-demo"), "宿主机设计");
    await writeFile(path.join(hostHome, "plugin-data", "project-notes", "canvas-registry.json"), JSON.stringify({
      version: 1, repo: hostRepo, entries: { [hostKey]: { designKey: hostKey, dir: `designs/${hostKey}`, workspaceIds: [] } },
    }), "utf8");
    await writeDesign(path.join(hostHome, "plugin-data", "project-notes", "designs", hostKey, "snap-demo"), "宿主机快照设计");
    const legacy = path.join(hostHome, "plugin-data", "design-canvas", "registry.json");
    await mkdir(path.dirname(legacy), { recursive: true });
    await writeFile(legacy, JSON.stringify({
      version: 1, repo: hostRepo, entries: { [hostKey]: { designKey: hostKey, dir: `designs/${hostKey}`, workspaceIds: [] } },
    }), "utf8");
    const stamp = "2026-03-04T05:06:07.000Z";
    await writeFile(path.join(hostHome, "plugin-data", "project-notes", "exports.json"), JSON.stringify({
      version: 1,
      exports: [{ id: "exp-host", dir: "exports/exp-host", title: "宿主机导出", scope: "design", createdAt: stamp, snapshotAt: stamp, shareId: "a".repeat(32), host: "127.0.0.1", port: 0, status: "exported" }],
    }), "utf8");

    await writeDesign(path.join(isoRepo, "designs", isoKey, "iso-demo"), "隔离设计");
    await writeFile(path.join(isoHome, "plugin-data", "project-notes", "canvas-registry.json"), JSON.stringify({
      version: 1, repo: isoRepo, entries: { [isoKey]: { designKey: isoKey, dir: `designs/${isoKey}`, workspaceIds: [] } },
    }), "utf8");

    const saved = { home: process.env.PASEO_HOME, repo: process.env.PASEO_DESIGN_REPO };
    delete process.env.PASEO_DESIGN_REPO;
    process.env.PASEO_HOME = hostHome;
    try {
      const env = { PASEO_HOME: isoHome };
      expect((await listActiveDesigns(env)).map(entry => `${entry.key}/${entry.slug}`)).toEqual([`${isoKey}/iso-demo`]);
      expect(await resolveDesignFolder(hostKey, "host-demo", env)).toBeNull();
      expect(await resolveDesignFolder(hostKey, "snap-demo", env)).toBeNull();
      expect(await listExportRecords({ env })).toEqual([]);

      const result = await buildExport(
        { scope: "pool", include: { notes: false, designs: true, comments: false, spacePages: false, launches: false } },
        { env, root: reportRoot(env), loadBoard: async () => ({ boards: [], projects: [] }) },
      );
      expect(result.snapshot.designs.map(design => `${design.key}/${design.slug}`)).toEqual([`${isoKey}/iso-demo`]);
      expect(JSON.stringify(result.snapshot)).not.toContain("宿主机设计");
      expect(JSON.stringify(result.snapshot)).not.toContain("宿主机快照设计");
    } finally {
      if (saved.home === undefined) delete process.env.PASEO_HOME; else process.env.PASEO_HOME = saved.home;
      if (saved.repo === undefined) delete process.env.PASEO_DESIGN_REPO; else process.env.PASEO_DESIGN_REPO = saved.repo;
    }
  });

  it("writes a generic design README with the plugin registry path", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "pn-s2-readme-"));
    directories.push(root);
    const saved = { home: process.env.PASEO_HOME, repo: process.env.PASEO_DESIGN_REPO };
    process.env.PASEO_HOME = root;
    process.env.PASEO_DESIGN_REPO = path.join(root, "repo");
    try {
      const repo = await ensureRepo();
      const readme = await readFile(path.join(repo, "README.md"), "utf8");
      expect(readme).toContain("$PASEO_HOME/plugin-data/project-notes/canvas-registry.json");
      expect(readme).toContain("$PASEO_DESIGN_REPO");
      expect(readme).not.toContain("geeyu");
      expect(readme).not.toContain("design-canvas/registry.json");
    } finally {
      if (saved.home === undefined) delete process.env.PASEO_HOME; else process.env.PASEO_HOME = saved.home;
      if (saved.repo === undefined) delete process.env.PASEO_DESIGN_REPO; else process.env.PASEO_DESIGN_REPO = saved.repo;
    }
  });
});

describe("in-process canvas publish", () => {
  it("publishes a canvas design through publishReport without a CLI child process", async () => {
    const base = await mkdtemp(path.join(tmpdir(), "pn-s2-publish-"));
    directories.push(base);
    const env = { PASEO_HOME: path.join(base, "home") };
    const workspaceRoot = path.join(base, "workspace");
    const source = path.join(workspaceRoot, "design", "login");
    await mkdir(source, { recursive: true });
    await writeFile(path.join(source, "design.json"), JSON.stringify({
      version: 1,
      title: "登录发布",
      kind: "prototype",
      artboards: [{ id: "a1", title: "登录首页", file: "a1.html", width: 1440 }],
    }), "utf8");
    await writeFile(path.join(source, "a1.html"), "<!doctype html><h1>登录</h1>", "utf8");

    const published = await publishToHub(workspaceRoot, "login", "登录发布", undefined, {
      env,
      root: reportRoot(env),
      local: true,
      port: 0,
      ensureHub: async ({ host, port }) => ({ host, port, reused: false }),
      now: () => new Date("2026-03-04T05:06:07.000Z"),
    });
    expect(published).toMatchObject({
      url: expect.stringMatching(/^http:\/\/127\.0\.0\.1:0\/s\/[a-f0-9]{32}\/$/),
      title: "登录发布",
      artboards: [{ id: "a1", title: "登录首页", file: "a1.html", png: null }],
      snapshotCreated: true,
      previous: null,
    });
    expect(published.snapshot).toMatch(/^[0-9a-f]{40}$/);
    const dataRoot = reportRoot(env);
    const exported = path.join(dataRoot, "exports", published.id, "snapshot.json");
    const snapshot = JSON.parse(await readFile(exported, "utf8"));
    expect(snapshot.designs[0]).toMatchObject({ key: "login", slug: "login", exportPath: "designs/login" });
    const records = JSON.parse(await readFile(path.join(dataRoot, "exports.json"), "utf8"));
    expect(records.exports[0]).toMatchObject({ id: published.id, status: "serving", host: "127.0.0.1", port: 0 });

    await expect(publishToHub(workspaceRoot, "missing", "不存在", undefined, { env, ensureHub: async () => { throw new Error("unused"); } }))
      .rejects.toThrow(/There is no design "missing"/);
  });

  it("reads the CLI override from options.env and reports daemon config failures", async () => {
    const base = await mkdtemp(path.join(tmpdir(), "pn-s2-cli-"));
    directories.push(base);
    const env = { PASEO_HOME: path.join(base, "home"), PROJECT_NOTES_CLI: "/from/options/notes.mjs" };
    const workspaceRoot = path.join(base, "workspace");
    const source = path.join(workspaceRoot, "design", "login");
    await mkdir(source, { recursive: true });
    await writeFile(path.join(source, "design.json"), JSON.stringify({ version: 1, title: "登录发布", artboards: [] }), "utf8");
    const previous = process.env.PROJECT_NOTES_CLI;
    process.env.PROJECT_NOTES_CLI = "/from/process/notes.mjs";
    try {
      let capturedCli: string | undefined;
      await publishToHub(workspaceRoot, "login", "登录发布", {
        env, root: reportRoot(env), local: true, port: 0,
        ensureHub: async ({ host, port }) => ({ host, port, reused: false }),
        publish: async options => {
          capturedCli = options.cliPath;
          return { id: "exp-test", url: "http://127.0.0.1:0/s/abc/", title: options.request.title ?? "登录发布", artboards: [] };
        },
      });
      expect(capturedCli).toBe("/from/options/notes.mjs");
      await expect(publishToHub(workspaceRoot, "login", "登录发布", async () => { throw new Error("config unavailable"); }, {
        env: { ...env, PROJECT_NOTES_CLI: undefined }, root: reportRoot(env), ensureHub: async () => { throw new Error("unused"); },
      })).rejects.toThrow("config unavailable");
    } finally {
      if (previous === undefined) delete process.env.PROJECT_NOTES_CLI; else process.env.PROJECT_NOTES_CLI = previous;
    }
  });
});
