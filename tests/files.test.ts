import { afterEach, describe, expect, it } from "vitest";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileLinkMarkdown, filePathFromLink, fileReferences } from "../shared/files";
import { isSensitivePath, readFilePreview } from "../server/files";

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
    const preview = await readFilePreview(file, { allowedRoots: [root] });
    expect(preview).toMatchObject({ kind: "text", name: "验收.md", mime: "text/markdown" });
    if (preview.kind === "text") expect(preview.text).toContain("重试成功");
    await expect(readFilePreview(join(root, "gone.md"), { allowedRoots: [root] })).rejects.toThrow(/文件不存在/);
  });

  it("rejects credential paths, system paths and files outside the allowed roots, including symlink escapes", async () => {
    const root = await mkdtemp(join(tmpdir(), "project-notes-files-allowed-"));
    const outside = await mkdtemp(join(tmpdir(), "project-notes-files-outside-"));
    roots.push(root, outside);
    await writeFile(join(root, ".env"), "SECRET=1\n");
    await writeFile(join(root, ".env.local"), "SECRET=2\n");
    await writeFile(join(root, "key.pem"), "pem");
    await writeFile(join(outside, "notes.md"), "# 外部说明\n");
    await symlink(join(outside, "notes.md"), join(root, "escape.md"));

    for (const sensitive of [
      join(root, ".env"),
      join(root, ".env.local"),
      join(root, "key.pem"),
      join(homedir(), ".paseo", "config.json"),
      join(homedir(), ".ssh", "id_rsa"),
      "/etc/passwd",
      "/private/etc/passwd",
    ]) {
      await expect(readFilePreview(sensitive, { allowedRoots: [root], explicitPaths: [sensitive] })).rejects.toThrow(/敏感/);
    }
    await symlink("/etc/passwd", join(root, "etc-link.txt")).catch(() => undefined);
    await expect(readFilePreview(join(root, "etc-link.txt"), { allowedRoots: [root], explicitPaths: [join(root, "etc-link.txt")] })).rejects.toThrow(/敏感/);
    await expect(readFilePreview(join(outside, "notes.md"), { allowedRoots: [root] })).rejects.toThrow(/允许范围/);
    await expect(readFilePreview(join(root, "escape.md"), { allowedRoots: [root] })).rejects.toThrow(/允许范围/);
    const explicit = await readFilePreview(join(outside, "notes.md"), { allowedRoots: [root], explicitPaths: [join(outside, "notes.md")] });
    expect(explicit.kind).toBe("text");
  });

  it("resolves relative paths strictly inside baseDir and blocks ../ and symlink escapes", async () => {
    const parent = await mkdtemp(join(tmpdir(), "project-notes-files-basedir-"));
    roots.push(parent);
    const projectRoot = join(parent, "repo-a");
    const siblingRoot = join(parent, "repo-b");
    await mkdir(join(projectRoot, "docs"), { recursive: true });
    await mkdir(siblingRoot, { recursive: true });
    await writeFile(join(projectRoot, "docs", "spec.md"), "# 规格说明\n");
    await writeFile(join(projectRoot, ".env"), "SECRET=1\n");
    await writeFile(join(siblingRoot, "other.md"), "# 兄弟仓库机密\n");
    await symlink(join(siblingRoot, "other.md"), join(projectRoot, "docs", "link-out.md"));

    const ok = await readFilePreview("docs/spec.md", { baseDir: projectRoot });
    expect(ok).toMatchObject({ kind: "text", name: "spec.md", path: join(projectRoot, "docs", "spec.md") });
    if (ok.kind === "text") expect(ok.text).toContain("规格说明");

    const okDot = await readFilePreview("./docs/spec.md", { baseDir: projectRoot });
    expect(okDot.kind).toBe("text");

    // Relative `../` escape MUST be rejected even if the target directory is in allowedRoots!
    await expect(
      readFilePreview("../repo-b/other.md", { baseDir: projectRoot, allowedRoots: [projectRoot, siblingRoot] }),
    ).rejects.toThrow(/允许范围/);
    // Symlink inside baseDir pointing outside baseDir MUST also be rejected!
    await expect(
      readFilePreview("docs/link-out.md", { baseDir: projectRoot, allowedRoots: [projectRoot, siblingRoot] }),
    ).rejects.toThrow(/允许范围/);
    // Sensitive file inside baseDir MUST still be rejected!
    await expect(readFilePreview(".env", { baseDir: projectRoot })).rejects.toThrow(/敏感/);
  });

  it("blocks expanded credential paths and sensitive key/vault suffixes (including via symlinks)", async () => {
    const root = await mkdtemp(join(tmpdir(), "project-notes-files-creds-"));
    roots.push(root);

    const sensitiveCases = [
      join(root, ".npmrc"),
      join(root, ".git-credentials"),
      join(root, ".docker", "config.json"),
      join(root, ".config", "gh", "hosts.yml"),
      join(root, ".config", "gcloud", "application_default_credentials.json"),
      join(root, ".pypirc"),
      join(root, ".pgpass"),
      join(root, ".bash_history"),
      join(root, ".zsh_history"),
      join(root, "AuthKey_1234.p8"),
      join(root, "keystore.jks"),
      join(root, "passwords.kdbx"),
    ];

    for (const candidate of sensitiveCases) {
      expect(isSensitivePath(candidate), candidate).toBe(true);
      await expect(
        readFilePreview(candidate, { allowedRoots: [root], explicitPaths: [candidate] }),
        candidate,
      ).rejects.toThrow(/敏感/);
    }

    // Symlink to a newly blacklisted credential path is also rejected after realpath resolution
    await mkdir(join(root, ".config", "gh"), { recursive: true });
    await writeFile(join(root, ".config", "gh", "hosts.yml"), "github.com:\n  oauth_token: secret\n");
    await symlink(join(root, ".config", "gh", "hosts.yml"), join(root, "harmless.md"));
    await expect(
      readFilePreview(join(root, "harmless.md"), { allowedRoots: [root], explicitPaths: [join(root, "harmless.md")] }),
    ).rejects.toThrow(/敏感/);

    // Benign config.json outside .docker/.paseo remains readable
    await mkdir(join(root, "app"), { recursive: true });
    const benign = join(root, "app", "config.json");
    await writeFile(benign, '{"ok":true}');
    expect(isSensitivePath(benign)).toBe(false);
    const preview = await readFilePreview(benign, { allowedRoots: [root] });
    expect(preview.kind).toBe("text");
  });
});
