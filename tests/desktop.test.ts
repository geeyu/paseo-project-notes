import { afterEach, describe, expect, it, vi } from "vitest";
import { canPickFiles, pathOfFile, pickFiles } from "../client/desktop";

const setDesktop = (value: unknown) => { (globalThis as { window?: unknown }).window = { paseoDesktop: value }; };
afterEach(() => { delete (globalThis as { window?: unknown }).window; });

describe("desktop bridge", () => {
  it("asks the preload for the pasted file's path", () => {
    setDesktop({ webUtils: { getPathForFile: (file: File) => `/Users/me/${file.name}` } });
    expect(pathOfFile({ name: "规格.md" } as File)).toBe("/Users/me/规格.md");
  });

  it("falls back to the File's own path, and to nothing in a plain browser", () => {
    setDesktop({});
    expect(pathOfFile({ name: "a.md", path: "/tmp/a.md" } as never)).toBe("/tmp/a.md");
    delete (globalThis as { window?: unknown }).window;
    expect(pathOfFile({ name: "a.md" } as File)).toBe("");
  });

  it("returns the native picker's paths, and nothing when the host cannot open one", async () => {
    setDesktop({ dialog: { open: vi.fn(async () => ({ canceled: false, filePaths: ["/tmp/a.md", ""] })) } });
    expect(await pickFiles()).toEqual(["/tmp/a.md"]);
    setDesktop({});
    expect(await pickFiles()).toEqual([]);
  });

  it("offers the attach button only where a native dialog exists", () => {
    setDesktop({ dialog: { open: async () => ({ canceled: true }) } });
    expect(canPickFiles()).toBe(true);
    setDesktop({});
    expect(canPickFiles()).toBe(false);
    delete (globalThis as { window?: unknown }).window;
    expect(canPickFiles()).toBe(false);
  });
});
