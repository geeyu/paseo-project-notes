import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { CliError, runCli, type CliDeps } from "../server/cli";
import { listExportRecords } from "../server/report";
import { BoardStore } from "../server/store";
import { closeUnifiedDb } from "../server/unified-db";

const directories: string[] = [];
const stores: BoardStore[] = [];

afterEach(async () => {
  for (const s of stores.splice(0)) s.close();
  closeUnifiedDb();
  await Promise.all(directories.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});

/** Mirror of design-canvas shared/rpc.ts publishedReportSchema. */
const reportUrlSchema = z.string().max(2000).refine(value => /^https?:\/\/[^\s]+$/i.test(value), "must be an http(s) URL");
const publishedReportSchema = z.object({
  id: z.string(),
  url: reportUrlSchema,
  title: z.string(),
  artboards: z.array(z.object({ id: z.string(), title: z.string(), file: z.string(), png: z.string().nullable() })),
  snapshot: z.string().optional(),
  snapshotCreated: z.boolean().optional(),
  previous: z.string().nullable().optional(),
  compareUrl: reportUrlSchema.nullable().optional(),
  versions: z.number().int().min(0).optional(),
  pdfUrl: reportUrlSchema.nullable().optional(),
});

async function harness() {
  const root = await mkdtemp(path.join(tmpdir(), "pn-report-cli-"));
  directories.push(root);
  const dataRoot = path.join(root, "plugin-data", "paseo-project-notes");
  await mkdir(dataRoot, { recursive: true });
  const output: string[] = [];
  let hubCalls = 0;
  let stopCalls = 0;
  const store = new BoardStore(path.join(root, "boards"));
  stores.push(store);
  const deps: CliDeps = {
    store,
    loadProjects: async () => [],
    stdout: text => { output.push(text); },
    readStdin: async () => "",
    cwd: root,
    env: { PASEO_HOME: root },
    report: {
      root: dataRoot,
      ensureHub: async ({ host, port }) => {
        hubCalls += 1;
        return { host, port: port ?? 0, reused: false };
      },
      stopHub: async () => { stopCalls += 1; },
    },
  };
  const run = async (...argv: string[]) => {
    output.length = 0;
    const code = await runCli(argv, deps);
    return { code, text: output.join("") };
  };
  return { root, dataRoot, deps, run, hubCalls: () => hubCalls, stopCalls: () => stopCalls };
}

async function designFixture(root: string) {
  const source = path.join(root, "workspace", "design", "login-redesign");
  await mkdir(source, { recursive: true });
  await writeFile(path.join(source, "design.json"), JSON.stringify({
    version: 1,
    title: "登录改造",
    kind: "wireframe",
    artboards: [
      { id: "a1", title: "登录首页", file: "a1.html", width: 1440 },
      { id: "a2", title: "注册页", file: "a2.html", width: 390, height: 844 },
    ],
  }), "utf8");
  await writeFile(path.join(source, "a1.html"), "<!doctype html><h1>登录</h1>", "utf8");
  await writeFile(path.join(source, "a2.html"), "<!doctype html><h1>注册</h1>", "utf8");
  return source;
}

describe("report CLI", () => {
  it("publish --json returns a publishedReportSchema payload, snapshots the design and serves the bundle", async () => {
    const { root, dataRoot, run, hubCalls } = await harness();
    const source = await designFixture(root);
    const result = await run("report", "publish", "--dir", source, "--slug", "login", "--key", "note-abc", "--title", "登录发布", "--local", "--port", "0", "--json");
    expect(result.code).toBe(0);
    const raw = JSON.parse(result.text);
    const parsed = publishedReportSchema.parse(raw);
    expect(parsed.id).toMatch(/^exp-/);
    expect(parsed.url).toMatch(/^http:\/\/127\.0\.0\.1:0\/s\/[a-f0-9]{32}\/$/);
    expect(parsed.title).toBe("登录发布");
    expect(parsed.artboards).toEqual([
      { id: "a1", title: "登录首页", file: "a1.html", png: null },
      { id: "a2", title: "注册页", file: "a2.html", png: null },
    ]);
    expect(parsed.snapshot).toMatch(/^[0-9a-f]{12}$/);
    expect(parsed.snapshotCreated).toBe(true);
    expect(parsed.previous).toBeNull();
    expect(hubCalls()).toBe(1);

    expect(await readFile(path.join(dataRoot, "designs", "note-abc", "login", "design.json"), "utf8")).toContain("登录改造");
    const snapshotText = await readFile(path.join(dataRoot, "exports", parsed.id, "snapshot.json"), "utf8");
    expect(JSON.parse(snapshotText).designs[0]).toMatchObject({ key: "note-abc", slug: "login", exportPath: "designs/login" });

    const records = await listExportRecords({ root: dataRoot });
    expect(records[0]).toMatchObject({ id: parsed.id, status: "serving", url: parsed.url, host: "127.0.0.1", port: 0, scope: "design" });

    const listed = await run("report", "list", "--json");
    expect(listed.code).toBe(0);
    const listJson = JSON.parse(listed.text);
    expect(listJson.exports).toHaveLength(1);
    expect(listJson.exports[0]).toMatchObject({ id: parsed.id, status: "serving", url: parsed.url });

    const human = await run("report", "list");
    expect(human.text).toContain(parsed.id);
    expect(human.text).toContain("serving");

    const stopped = await run("report", "stop", "--id", parsed.id, "--json");
    expect(stopped.code).toBe(0);
    expect(JSON.parse(stopped.text)).toEqual({ id: parsed.id, status: "stopped", serverStopped: true });
    expect((await run("report", "list", "--json")).text).toContain('"status": "stopped"');
  });

  it("reports clear CLI errors for missing or unknown report arguments", async () => {
    const { run } = await harness();
    await expect(run("report", "publish")).rejects.toThrow(CliError);
    await expect(run("report", "publish")).rejects.toThrow(/--dir/);
    await expect(run("report", "stop", "--id", "missing-id")).rejects.toThrow(/找不到导出记录/);
    await expect(run("report", "list", "--json")).resolves.toMatchObject({ code: 0 });
    await expect(run("report", "nope")).rejects.toThrow(/未知的 report 子命令/);
    await expect(run("report", "stop")).rejects.toThrow(/--id/);
    const help = await run("report", "help");
    expect(help.text).toContain("用法：notes report");
  });
});
