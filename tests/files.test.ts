import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileLinkMarkdown, filePathFromLink, fileReferences } from "../shared/files";
import { readFilePreview } from "../server/files";

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))); });

describe("file references", () => {
  it("reads absolute paths, <bracketed> paths and file URLs; ignores links and media", () => {
    const body = [
      "[规格.md](/Users/me/spec.md)",
      "[带空格的文件](/Users/me/a b/需求 文档.md)",
      "[括号](</Users/me/release (final).md>)",
      "[URL](file:///Users/me/from-url.md)",
      "[网页](https://example.com/x.md)",
      "![](media/abc123.png)",
      "[重复](/Users/me/spec.md)",
    ].join("\n");
    expect(fileReferences(body)).toEqual([
      { label: "规格.md", path: "/Users/me/spec.md" },
      { label: "带空格的文件", path: "/Users/me/a b/需求 文档.md" },
      { label: "括号", path: "/Users/me/release (final).md" },
      { label: "URL", path: "/Users/me/from-url.md" },
    ]);
  });

  it("inserts a bracketed Markdown link a person can edit", () => {
    expect(fileLinkMarkdown("需求 文档.md", "/Users/me/a b/需求 文档.md")).toBe("[需求 文档.md](</Users/me/a b/需求 文档.md>)");
    expect(filePathFromLink("file:///Users/me/x.md")).toBe("/Users/me/x.md");
    expect(filePathFromLink("relative/x.md")).toBeNull();
  });

  it("previews Markdown as text and refuses a missing file", async () => {
    const root = await mkdtemp(join(tmpdir(), "project-notes-files-"));
    roots.push(root);
    const file = join(root, "验收.md");
    await writeFile(file, "# 验收\n\n- 重试成功\n");
    const preview = await readFilePreview(file);
    expect(preview).toMatchObject({ kind: "text", name: "验收.md", mime: "text/markdown" });
    if (preview.kind === "text") expect(preview.text).toContain("重试成功");
    await expect(readFilePreview(join(root, "gone.md"))).rejects.toThrow(/文件不存在/);
  });
});
