import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { publishToHub } from "../server/canvas/publish";
import { listEntries, registryFile, repoPath } from "../server/canvas/registry";
import { liveDesignRepoRoot } from "../server/design-library";
import { reportRoot } from "../server/report";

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
});
