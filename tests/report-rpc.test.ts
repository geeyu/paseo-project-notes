import { describe, expect, it } from "vitest";
import {
  defaultReportInclude, designLibraryEntrySchema, formatShareUrl, normalizeReportInclude, precheckReportExport,
  reportExportRpcInputSchema, reportExportRpcOutputSchema, shareHostConfigSchema, toReportExportRpcInput,
} from "../shared/report";
import { designLibraryCleanRpc, designLibraryListRpc, reportExportRpc, reportListRpc, reportShareConfigRpc, reportStopRpc } from "../shared/report-rpc";

describe("report export precheck", () => {
  it("requires the confirmation checkbox before anything can be exported", () => {
    const result = precheckReportExport({ scope: { kind: "board" }, include: { notes: true }, confirmed: false });
    expect(result).toEqual({ ok: false, code: "unconfirmed" });
  });

  it("needs at least one content section for board and pool exports", () => {
    const off = { notes: false, designs: false, comments: false, spacePages: false, launches: false };
    expect(precheckReportExport({ scope: { kind: "board" }, include: off, confirmed: true })).toEqual({ ok: false, code: "no-content" });
    expect(precheckReportExport({ scope: { kind: "pool" }, include: off, confirmed: true })).toEqual({ ok: false, code: "no-content" });
    const single = precheckReportExport({ scope: { kind: "pool" }, include: { ...off, launches: true }, confirmed: true });
    expect(single.ok).toBe(true);
    if (single.ok) {
      expect(single.request).toMatchObject({ scope: "pool", include: { ...off, launches: true } });
    }
  });

  it("requires a design slug for design exports and always keeps the design itself", () => {
    expect(precheckReportExport({ scope: { kind: "design", key: "note-1" }, confirmed: true })).toEqual({ ok: false, code: "missing-design" });
    const result = precheckReportExport({
      scope: { kind: "design", key: "note-1", slug: " login " },
      title: "  登录设计  ",
      include: { notes: true, designs: false, comments: false, spacePages: true, launches: true },
      confirmed: true,
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.request).toMatchObject({
        scope: "design",
        key: "note-1",
        slug: "login",
        title: "登录设计",
        include: { notes: false, designs: true, comments: false, spacePages: false, launches: false },
      });
    }
  });

  it("normalises omitted include flags to the export defaults", () => {
    expect(defaultReportInclude()).toEqual({ notes: true, designs: true, comments: true, spacePages: false, launches: false });
    expect(normalizeReportInclude({ comments: false })).toEqual({ notes: true, designs: true, comments: false, spacePages: false, launches: false });
    const result = precheckReportExport({ scope: { kind: "board", boardPath: " prj_web " }, include: { comments: false }, confirmed: true });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.request).toMatchObject({ scope: "board", boardPath: "prj_web", include: { notes: true, designs: true, comments: false } });
  });
});

describe("report export wire input", () => {
  it("maps the panel draft scope object to the RPC input and normalises include", () => {
    expect(toReportExportRpcInput({ scope: { kind: "board", boardPath: " prj_web " }, title: " 看板 ", include: { launches: true } }))
      .toEqual({ scope: { kind: "board", boardPath: "prj_web" }, title: "看板", include: { notes: true, designs: true, comments: true, spacePages: false, launches: true } });
    expect(toReportExportRpcInput({ scope: { kind: "design", key: " note-1 ", slug: " login " } }))
      .toEqual({ scope: { kind: "design", key: "note-1", slug: "login" }, include: defaultReportInclude() });
    expect(toReportExportRpcInput({ scope: { kind: "pool", boardPath: "ignored" } })).toEqual({ scope: { kind: "pool" }, include: defaultReportInclude() });
  });

  it("validates RPC contracts and rejects malformed inputs/outputs", () => {
    expect(reportExportRpc.name).toBe("project-notes.report.export");
    expect(reportListRpc.name).toBe("project-notes.report.list");
    expect(reportStopRpc.name).toBe("project-notes.report.stop");
    expect(reportShareConfigRpc.name).toBe("project-notes.report.share-config");
    expect(reportShareConfigRpc.input.parse({ mode: "custom", customOrigin: " https://share.example.com " })).toEqual({ mode: "custom", customOrigin: "https://share.example.com" });
    expect(reportShareConfigRpc.input.parse({ mode: "lan", allowAllInterfaces: true })).toEqual({ mode: "lan", allowAllInterfaces: true });
    expect(reportListRpc.output.parse({ exports: [], shareConfig: { mode: "lan" }, hostCandidates: [], hubBindHost: null }).hubBindHost).toBeNull();
    expect(reportListRpc.output.parse({ exports: [], shareConfig: { mode: "lan" }, hostCandidates: [], hubBindHost: "192.168.1.2" }).hubBindHost).toBe("192.168.1.2");
    expect(() => shareHostConfigSchema.parse({ mode: "custom", customOrigin: "bad origin" })).toThrow();
    expect(designLibraryListRpc.name).toBe("project-notes.design-library.list");
    expect(designLibraryCleanRpc.name).toBe("project-notes.design-library.clean");

    expect(() => reportExportRpcInputSchema.parse({ scope: { kind: "everything" } })).toThrow();
    expect(reportExportRpcInputSchema.parse({ scope: { kind: "design", slug: "login" }, include: { comments: false } }))
      .toEqual({ scope: { kind: "design", slug: "login" }, include: { comments: false } });
    expect(() => designLibraryCleanRpc.input.parse({ key: "note-1", confirm: false })).toThrow();
    expect(designLibraryCleanRpc.input.parse({ key: "note-1", slug: "login", confirm: true })).toEqual({ key: "note-1", slug: "login", confirm: true });
    expect(() => reportExportRpcOutputSchema.parse({
      id: "exp-1", url: "", title: "t", dir: "/tmp/x", createdAt: "2026-01-01T00:00:00.000Z", snapshotAt: "2026-01-01T00:00:00.000Z",
      shareId: "not-a-share", host: "192.168.1.2", port: 18788, status: "serving",
    })).toThrow();
    expect(reportExportRpcOutputSchema.parse({
      id: "exp-1", url: "http://192.168.1.2:18788/s/0123456789abcdef0123456789abcdef/", title: "t", dir: "/tmp/x",
      createdAt: "2026-01-01T00:00:00.000Z", snapshotAt: "2026-01-01T00:00:00.000Z",
      shareId: "0123456789abcdef0123456789abcdef", host: "192.168.1.2", port: 18788, status: "serving",
    }).status).toBe("serving");
  });

  it("validates design library entries from the list RPC", () => {
    const entry = designLibraryEntrySchema.parse({
      key: "note-item-1", slug: "login", title: "登录设计", commit: "a".repeat(40),
      createdAt: "2026-01-02T03:04:05.000Z", archived: true, noteTitle: "登录改造", taskStatus: "done", artboards: ["首页", "注册页"],
    });
    expect(entry.archived).toBe(true);
    expect(entry.artboards).toHaveLength(2);
    expect(() => designLibraryEntrySchema.parse({ key: "k", slug: "s", title: "t", commit: "", createdAt: "", archived: false, artboards: [] })).not.toThrow();
  });
});

describe("formatShareUrl", () => {
  const shareId = "a".repeat(32);
  const raw = `http://192.168.1.2:18788/s/${shareId}/`;
  const candidates = [
    { address: "192.168.1.10", kind: "lan" as const, label: "局域网 en0" },
    { address: "100.64.0.10", kind: "virtual" as const, label: "虚拟网卡 utun4" },
    { address: "127.0.0.1", kind: "local" as const, label: "本机" },
  ];

  it("switches between LAN, loopback and custom origins without ever producing an internal host", () => {
    expect(formatShareUrl(raw, { mode: "lan" }, candidates)).toBe(`http://192.168.1.10:18788/s/${shareId}/`);
    expect(formatShareUrl(raw, { mode: "local" }, candidates)).toBe(`http://127.0.0.1:18788/s/${shareId}/`);
    expect(formatShareUrl(raw, { mode: "custom", customOrigin: "100.64.0.10" }, candidates)).toBe(`http://100.64.0.10:18788/s/${shareId}/`);
    expect(formatShareUrl(raw, { mode: "custom", customOrigin: "100.64.0.10:19000" }, candidates)).toBe(`http://100.64.0.10:19000/s/${shareId}/`);
    expect(formatShareUrl(raw, { mode: "custom", customOrigin: "http://100.64.0.10" }, candidates)).toBe(`http://100.64.0.10:18788/s/${shareId}/`);
    expect(formatShareUrl(raw, { mode: "custom", customOrigin: "https://share.example.com" }, candidates)).toBe(`https://share.example.com/s/${shareId}/`);
    expect(formatShareUrl(raw, { mode: "custom", customOrigin: "https://share.example.com/design/" }, candidates)).toBe(`https://share.example.com/design/s/${shareId}/`);
    expect(formatShareUrl(`https://share.example.com/design/s/${shareId}/`, { mode: "custom", customOrigin: "https://share.example.com/design/" }, candidates)).toBe(`https://share.example.com/design/s/${shareId}/`);
    expect(formatShareUrl(`http://app:18788/s/${shareId}/`, { mode: "lan" }, candidates)).toBe(`http://192.168.1.10:18788/s/${shareId}/`);
    expect(formatShareUrl(`http://app:18788/s/${shareId}/`, { mode: "custom", customOrigin: "app" }, candidates)).toBe(`http://192.168.1.10:18788/s/${shareId}/`);
    expect(formatShareUrl("file:///tmp/export/index.html", { mode: "lan" }, candidates)).toBe("file:///tmp/export/index.html");
  });

  it("falls back to a usable raw host when no candidates are supplied", () => {
    expect(formatShareUrl(raw, { mode: "lan" }, [])).toBe(raw);
    expect(formatShareUrl(`http://100.64.0.10:18788/s/${shareId}/`, { mode: "lan" }, [])).toBe(`http://100.64.0.10:18788/s/${shareId}/`);
  });
});
