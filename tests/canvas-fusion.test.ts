import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  addComment, getDesign, getDesignVersion, listDesigns,
} from "../shared/canvas/rpc";
import { registerHandlers } from "../server/canvas/handlers";

/**
 * The fused plugin opens designs from the project plugin's own page through synthetic workspace ids
 * (`pn:key:` live repository folders, `pn:snap:` snapshot folders). These tests drive the real
 * handlers against real folders, not the preview fixture.
 */
const LIVE_KEY = "note-00000000-0000-4000-8000-000000000001";
const SNAPSHOT_KEY = "note-00000000-0000-4000-8000-000000000002";

const PAGE = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>结果页</title></head><body><main data-dc-id="result"><h1 data-dc-id="title">诊断结果</h1></main></body></html>`;
const MANIFEST = {
  version: 1,
  title: "拍照诊断结果页改版",
  kind: "prototype",
  artboards: [{ id: "default", title: "结果页 · 默认", file: "default.html", width: 1440 }],
};

const anchor = {
  artboardId: "default",
  dcId: "title",
  path: "body > main:nth-of-type(1) > h1:nth-of-type(1)",
  tag: "h1",
  text: "诊断结果",
  html: '<h1 data-dc-id="title">诊断结果</h1>',
  rect: { x: 24, y: 24, width: 120, height: 32 },
};

type Handler = (input: unknown, ctx: unknown) => Promise<unknown>;
type RpcDef = { name: string; input: { parse(value: unknown): unknown }; output: { parse(value: unknown): unknown } };

function harness() {
  const handlers = new Map<string, Handler>();
  registerHandlers({ handle: (rpc: RpcDef, fn: Handler) => { handlers.set(rpc.name, fn); } } as never, () => 1_700_000_000_000);
  const paseo = { workspaces: { ref: () => { throw new Error("synthetic workspace ids must not reach the daemon"); } } } as never;
  return async <T>(rpc: RpcDef, input: unknown): Promise<T> => {
    const handler = handlers.get(rpc.name);
    if (!handler) throw new Error(`No handler for ${rpc.name}`);
    return rpc.output.parse(await handler(rpc.input.parse(input), { paseo })) as T;
  };
}

async function writeDesign(root: string, slug: string, manifest: typeof MANIFEST) {
  await mkdir(path.join(root, slug), { recursive: true });
  await writeFile(path.join(root, "canvas.json"), `${JSON.stringify({ version: 1 })}\n`);
  await writeFile(path.join(root, slug, "design.json"), `${JSON.stringify(manifest)}\n`);
  await writeFile(path.join(root, slug, "default.html"), PAGE);
}

let home = "";
let repo = "";
let saved: Record<string, string | undefined> = {};
const call = harness();

beforeAll(async () => {
  saved = { home: process.env.PASEO_HOME, repo: process.env.PASEO_DESIGN_REPO };
  const base = await mkdtemp(path.join(tmpdir(), "pn-canvas-fusion-"));
  home = path.join(base, "home");
  repo = path.join(base, "designs-repo");
  process.env.PASEO_HOME = home;
  process.env.PASEO_DESIGN_REPO = repo;
  await writeDesign(path.join(repo, "designs", LIVE_KEY), "result-page", MANIFEST);
  await writeDesign(path.join(home, "plugin-data", "project-notes", "designs", SNAPSHOT_KEY), "login", { ...MANIFEST, title: "统一登录失败提示" });
});

afterAll(async () => {
  if (saved.home === undefined) delete process.env.PASEO_HOME; else process.env.PASEO_HOME = saved.home;
  if (saved.repo === undefined) delete process.env.PASEO_DESIGN_REPO; else process.env.PASEO_DESIGN_REPO = saved.repo;
  await rm(path.dirname(home), { recursive: true, force: true });
});

describe("fused canvas server paths", () => {
  it("opens a live design in the design repository by pn:key", async () => {
    const listed = await call<{ initialized: boolean; designs: Array<{ slug: string; title: string; artboards: number }>; version: string }>(listDesigns, { workspaceId: `pn:key:${LIVE_KEY}` });
    expect(listed.initialized).toBe(true);
    expect(listed.designs).toMatchObject([{ slug: "result-page", title: "拍照诊断结果页改版", artboards: 1 }]);
    expect(listed.version).toBeTruthy();

    const design = await call<{ directory: string; manifest: { title: string }; artboards: Array<{ id: string; html: string | null }>; comments: unknown[] }>(getDesign, { workspaceId: `pn:key:${LIVE_KEY}`, slug: "result-page" });
    expect(design.directory).toBe(path.join(repo, "designs", LIVE_KEY));
    expect(design.manifest.title).toBe("拍照诊断结果页改版");
    expect(design.artboards[0]).toMatchObject({ id: "default" });
    expect(design.artboards[0]!.html).toContain('data-dc-id="title"');

    const version = await call<{ version: string }>(getDesignVersion, { workspaceId: `pn:key:${LIVE_KEY}`, slug: "result-page" });
    expect(version.version).toBeTruthy();
  });

  it("writes comments to disk for both live and snapshot folders", async () => {
    const live = await call<{ comment: { id: string; number: number; body: string; status: string } }>(addComment, { workspaceId: `pn:key:${LIVE_KEY}`, slug: "result-page", body: "按钮点击后应回到结果页", anchor });
    expect(live.comment).toMatchObject({ number: 1, body: "按钮点击后应回到结果页", status: "pending" });
    const liveFile = JSON.parse(await readFile(path.join(repo, "designs", LIVE_KEY, "result-page", "comments.json"), "utf8")) as { comments: Array<{ body: string }> };
    expect(liveFile.comments.map(comment => comment.body)).toEqual(["按钮点击后应回到结果页"]);

    const snapList = await call<{ designs: Array<{ slug: string; title: string }> }>(listDesigns, { workspaceId: `pn:snap:${SNAPSHOT_KEY}` });
    expect(snapList.designs).toMatchObject([{ slug: "login", title: "统一登录失败提示" }]);
    const snap = await call<{ comment: { number: number } }>(addComment, { workspaceId: `pn:snap:${SNAPSHOT_KEY}`, slug: "login", body: "归档后仍可评论", anchor });
    expect(snap.comment.number).toBe(1);
    const snapFile = JSON.parse(await readFile(path.join(home, "plugin-data", "project-notes", "designs", SNAPSHOT_KEY, "login", "comments.json"), "utf8")) as { comments: Array<{ body: string }> };
    expect(snapFile.comments.map(comment => comment.body)).toEqual(["归档后仍可评论"]);

    const reread = await call<{ comments: Array<{ body: string }> }>(getDesign, { workspaceId: `pn:key:${LIVE_KEY}`, slug: "result-page" });
    expect(reread.comments.map(comment => comment.body)).toEqual(["按钮点击后应回到结果页"]);
  });

  it("rejects synthetic ids that try to escape their folders", async () => {
    await expect(call(listDesigns, { workspaceId: "pn:key:../escape" })).rejects.toThrow();
    await expect(call(listDesigns, { workspaceId: "pn:snap:../escape" })).rejects.toThrow();
    await expect(call(listDesigns, { workspaceId: "pn:snap:.hidden" })).rejects.toThrow();
  });
});
