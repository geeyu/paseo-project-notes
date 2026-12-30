import { describe, expect, it } from "vitest";
import { join } from "node:path";
import { fileLinkMarkdown, filePathFromLink, fileReferences } from "../shared/files";
import { isSensitivePath } from "../server/sensitive-path";

describe("file references & sensitive path guard", () => {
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

  it("blocks expanded credential paths and sensitive key/vault suffixes", () => {
    const root = "/tmp/project-notes-creds";
    const sensitiveCases = [
      join(root, ".env"),
      join(root, ".env.local"),
      join(root, "key.pem"),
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
    }
    expect(isSensitivePath(join(root, "app", "config.json"))).toBe(false);
  });
});
