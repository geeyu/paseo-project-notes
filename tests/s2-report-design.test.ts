import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { publishToHub } from "../server/canvas/publish";
import { designDir, designKeyFor } from "../server/canvas/paths";
import { designLibraryRoot, listDesigns, resolveDesignFolder } from "../server/design-library";
import { buildExport, listExportRecords, reportRoot } from "../server/report";
import { writeShareConfig } from "../server/report-server";

const directories: string[] = [];

afterEach(async () => {
  await Promise.all(directories.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});

describe("self-contained design data paths", () => {
  it("stores every design under this plugin's own flat designs/ folder", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "pn-s2-home-"));
    directories.push(home);
    expect(designLibraryRoot({ PASEO_HOME: home })).toBe(path.join(home, "plugin-data", "paseo-project-notes", "designs"));
  });

  it("resolves designs only from the flat library and never from an external design-canvas registry", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "pn-s2-legacy-only-"));
    directories.push(root);
    const home = path.join(root, "home");
    const key = "ws-000000000001";
    const external = path.join(home, "plugin-data", "design-canvas", "registry.json");
    await mkdir(path.dirname(external), { recursive: true });
    await writeFile(external, JSON.stringify({ version: 1, repo: path.join(root, "repo"), entries: { [key]: { designKey: key, workspaceIds: ["wks_1"] } } }), "utf8");
    const env = { PASEO_HOME: home };
    expect(await listDesigns({ env })).toEqual([]);
    expect(await resolveDesignFolder(key, "demo", env)).toBeNull();
  });

  it("never leaks host designs or export records into an isolated env", async () => {
    const base = await mkdtemp(path.join(tmpdir(), "pn-s2-isolation-"));
    directories.push(base);
    const hostHome = path.join(base, "host-home");
    const isoHome = path.join(base, "iso-home");
    const hostKey = "note-00000000-0000-4000-8000-000000000011";
    const isoKey = "note-00000000-0000-4000-8000-000000000012";
    const writeDesign = async (dir: string, title: string) => {
      await mkdir(dir, { recursive: true });
      await writeFile(path.join(dir, "design.json"), JSON.stringify({ version: 1, title, artboards: [] }), "utf8");
    };
    await writeDesign(path.join(designLibraryRoot({ PASEO_HOME: hostHome }), hostKey, "host-demo"), "宿主机设计");
    await writeDesign(path.join(designLibraryRoot({ PASEO_HOME: isoHome }), isoKey, "iso-demo"), "隔离设计");
    const stamp = "2026-03-04T05:06:07.000Z";
    await writeFile(path.join(hostHome, "plugin-data", "paseo-project-notes", "exports.json"), JSON.stringify({
      version: 1,
      exports: [{ id: "exp-host", dir: "exports/exp-host", title: "宿主机导出", scope: "design", createdAt: stamp, snapshotAt: stamp, shareId: "a".repeat(32), host: "127.0.0.1", port: 0, status: "exported" }],
    }), "utf8");

    const saved = { home: process.env.PASEO_HOME };
    process.env.PASEO_HOME = hostHome;
    try {
      const env = { PASEO_HOME: isoHome };
      expect((await listDesigns({ env })).map(entry => `${entry.key}/${entry.slug}`)).toEqual([`${isoKey}/iso-demo`]);
      expect(await resolveDesignFolder(hostKey, "host-demo", env)).toBeNull();
      expect(await listExportRecords({ env })).toEqual([]);

      const result = await buildExport(
        { scope: "pool", include: { notes: false, designs: true, comments: false, spacePages: false, launches: false } },
        { env, root: reportRoot(env), loadBoard: async () => ({ boards: [], projects: [] }) },
      );
      expect(result.snapshot.designs.map(design => `${design.key}/${design.slug}`)).toEqual([`${isoKey}/iso-demo`]);
      expect(JSON.stringify(result.snapshot)).not.toContain("宿主机设计");
    } finally {
      if (saved.home === undefined) delete process.env.PASEO_HOME; else process.env.PASEO_HOME = saved.home;
    }
  });
});

describe("in-process canvas publish", () => {
  it("publishes a canvas design through publishReport without a CLI child process", async () => {
    const base = await mkdtemp(path.join(tmpdir(), "pn-s2-publish-"));
    directories.push(base);
    const home = path.join(base, "home");
    const env = { PASEO_HOME: home };
    const saved = process.env.PASEO_HOME;
    process.env.PASEO_HOME = home;
    try {
      const workspaceRoot = path.join(base, "workspace");
      const design = designDir(workspaceRoot, "login");
      await mkdir(design, { recursive: true });
      await writeFile(path.join(design, "design.json"), JSON.stringify({
        version: 1,
        title: "登录发布",
        kind: "prototype",
        artboards: [{ id: "a1", title: "登录首页", file: "a1.html", width: 1440 }],
      }), "utf8");
      await writeFile(path.join(design, "a1.html"), "<!doctype html><h1>登录</h1>", "utf8");

      const published = await publishToHub(workspaceRoot, "login", "登录发布", undefined, {
        env,
        root: reportRoot(env),
        local: true,
        port: 0,
        ensureHub: async ({ host, port }) => ({ host, port: port ?? 0, reused: false }),
        now: () => new Date("2026-03-04T05:06:07.000Z"),
      });
      expect(published).toMatchObject({
        url: expect.stringMatching(/^http:\/\/127\.0\.0\.1:0\/s\/[a-f0-9]{32}\/$/),
        title: "登录发布",
        artboards: [{ id: "a1", title: "登录首页", file: "a1.html", png: null }],
        snapshotCreated: true,
        previous: null,
      });
      expect(published.snapshot).toMatch(/^[0-9a-f]{12}$/);
      const dataRoot = reportRoot(env);
      const exported = path.join(dataRoot, "exports", published.id, "snapshot.json");
      const snapshot = JSON.parse(await readFile(exported, "utf8"));
      expect(snapshot.designs[0].title).toBe("登录发布");
      const records = await listExportRecords({ root: dataRoot });
      expect(records[0]).toMatchObject({ designKey: designKeyFor(workspaceRoot), designSlug: "login" });

      // Respects saved customOrigin share-config when publishing without an explicit host override.
      await writeShareConfig(dataRoot, { mode: "custom", customOrigin: "100.64.0.10" });
      const custom = await publishToHub(workspaceRoot, "login", "登录发布", undefined, {
        env,
        root: dataRoot,
        key: "note-custom-1",
        port: 18788,
        ensureHub: async ({ host, port }) => ({ host, port: port ?? 18788, reused: false }),
        now: () => new Date("2026-03-04T05:06:08.000Z"),
      });
      expect(custom.url).toMatch(/^http:\/\/100\.64\.0\.10:18788\/s\/[a-f0-9]{32}\/$/);
      const after = await listExportRecords({ root: dataRoot });
      expect(after.find(record => record.id === custom.id)).toMatchObject({ designKey: "note-custom-1", designSlug: "login" });
    } finally {
      if (saved === undefined) delete process.env.PASEO_HOME; else process.env.PASEO_HOME = saved;
    }
  });
});
