import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { AdminService } from "../server/admin-service";
import { handleMcpMessage, runMcpStdio } from "../server/mcp-stdio";
import { pluginDataRoot } from "../server/store";

describe("Stdio MCP JSON-RPC 2.0 server", () => {
  let home: string;
  let prevHome: string | undefined;
  let service: AdminService;

  beforeEach(async () => {
    prevHome = process.env.PASEO_HOME;
    home = await mkdtemp(path.join(tmpdir(), "project-notes-mcp-"));
    process.env.PASEO_HOME = home;
    const env = { ...process.env, PASEO_HOME: home };
    await mkdir(pluginDataRoot(env), { recursive: true });
    service = new AdminService({ env });
  });

  afterEach(async () => {
    service.boards.close();
    if (prevHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = prevHome;
    await rm(home, { recursive: true, force: true });
  });

  it("handles initialize, ping, tools/list, and tools/call end-to-end", async () => {
    const init = await handleMcpMessage({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05" } }, service);
    expect(init?.result).toMatchObject({ serverInfo: { name: "paseo-project-notes" }, capabilities: { tools: {} } });

    // Notification returns null (no response frame)
    expect(await handleMcpMessage({ jsonrpc: "2.0", method: "notifications/initialized" }, service)).toBeNull();

    const ping = await handleMcpMessage({ jsonrpc: "2.0", id: 2, method: "ping" }, service);
    expect(ping?.result).toEqual({});

    const listed = await handleMcpMessage({ jsonrpc: "2.0", id: 3, method: "tools/list" }, service);
    const tools = (listed?.result as { tools: Array<{ name: string; inputSchema: Record<string, unknown> }> }).tools;
    expect(tools).toHaveLength(12);
    // MCP 2024-11-05 requires top-level type: "object" on every tool inputSchema, and defaulted fields must stay optional
    expect(tools.every(t => t.inputSchema && t.inputSchema.type === "object")).toBe(true);
    const overviewTool = tools.find(t => t.name === "pm_overview")!;
    expect((overviewTool.inputSchema.required as string[] | undefined) ?? []).not.toContain("scope");

    const created = await handleMcpMessage({
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: {
        name: "design_create",
        arguments: { slug: "mcp-diagram", title: "MCP Diagram", archetype: "diagram", artboards: [{ id: "main", title: "Main" }] },
      },
    }, service, { workspaceId: "wks_mcp" });
    const callResult = created?.result as { isError?: boolean; content: Array<{ text: string }> };
    expect(callResult.isError).toBeUndefined();
    const payload = JSON.parse(callResult.content[0]!.text);
    expect(payload.key).toMatch(/^dsn-/);
    expect(payload.links.workspaceIds).toEqual(["wks_mcp"]);

    const unknown = await handleMcpMessage({
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: { name: "nonexistent_tool", arguments: {} },
    }, service);
    expect((unknown?.result as { isError?: boolean }).isError).toBe(true);
  });

  it("rejects id: null and invalid jsonrpc immediately without hanging in handleMcpMessage and runMcpStdio", async () => {
    const nullId = await handleMcpMessage(
      { jsonrpc: "2.0", id: null, method: "tools/list" },
      service,
    );
    expect(nullId).toMatchObject({
      jsonrpc: "2.0",
      id: null,
      error: { code: -32600 },
    });

    const badVersion = await handleMcpMessage(
      { jsonrpc: "1.0", id: 1, method: "ping" },
      service,
    );
    expect(badVersion).toMatchObject({
      jsonrpc: "2.0",
      id: 1,
      error: { code: -32600 },
    });

    const input = new PassThrough();
    const lines: string[] = [];
    const done = runMcpStdio(service, { input, output: (line) => lines.push(line) });
    input.write(`${JSON.stringify({ jsonrpc: "2.0", id: null, method: "tools/list" })}\n`);
    input.write(`${JSON.stringify({ jsonrpc: "1.0", id: 2, method: "ping" })}\n`);
    input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 3, method: "ping" })}\n`);
    input.end();
    await done;

    expect(lines).toHaveLength(3);
    expect(JSON.parse(lines[0]!)).toMatchObject({ jsonrpc: "2.0", id: null, error: { code: -32600 } });
    expect(JSON.parse(lines[1]!)).toMatchObject({ jsonrpc: "2.0", id: 2, error: { code: -32600 } });
    expect(JSON.parse(lines[2]!)).toMatchObject({ jsonrpc: "2.0", id: 3, result: {} });
  });

  it("caps inRemainder and outRemainder frame bytes with -32600 and recovers for subsequent requests", async () => {
    // 1. Oversized stdin frame (both single-chunk and multi-chunk streaming without newline)
    const input = new PassThrough();
    const lines: string[] = [];
    const done = runMcpStdio(service, { input, output: (line) => lines.push(line), maxFrameBytes: 256 });

    // Multi-chunk oversized line without newline until chunk 3
    input.write("{\"jsonrpc\":\"2.0\",\"id\":10,\"method\":\"ping\",\"pad\":\"");
    input.write("A".repeat(260));
    input.write("B".repeat(260) + "\"}\n");
    // Single-chunk oversized line with newline
    input.write(`${"C".repeat(300)}\n`);
    // Valid request after oversized frames must still succeed
    input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 11, method: "ping" })}\n`);
    input.end();
    await done;

    expect(lines).toHaveLength(3);
    expect(JSON.parse(lines[0]!)).toMatchObject({ jsonrpc: "2.0", id: null, error: { code: -32600 } });
    expect(JSON.parse(lines[1]!)).toMatchObject({ jsonrpc: "2.0", id: null, error: { code: -32600 } });
    expect(JSON.parse(lines[2]!)).toMatchObject({ jsonrpc: "2.0", id: 11, result: {} });

    // 2. Oversized stdout frame from tools/list under a tight maxFrameBytes returns -32600 without OOM/hang
    const outInput = new PassThrough();
    const outLines: string[] = [];
    const outDone = runMcpStdio(service, { input: outInput, output: (line) => outLines.push(line), maxFrameBytes: 256 });
    outInput.write(`${JSON.stringify({ jsonrpc: "2.0", id: 20, method: "tools/list" })}\n`);
    outInput.write(`${JSON.stringify({ jsonrpc: "2.0", id: 21, method: "ping" })}\n`);
    outInput.end();
    await outDone;

    expect(outLines).toHaveLength(2);
    expect(JSON.parse(outLines[0]!)).toMatchObject({ jsonrpc: "2.0", id: 20, error: { code: -32600 } });
    expect(JSON.parse(outLines[1]!)).toMatchObject({ jsonrpc: "2.0", id: 21, result: {} });
  });

  it("times out a stalled waitReply safely so the stdio loop never deadlocks permanently", async () => {
    const slowRef: { release: (() => void) | null } = { release: null };
    const slowService = {
      overview: () => new Promise((resolve) => {
        slowRef.release = () => resolve({ ok: true });
      }),
    } as unknown as AdminService;

    const input = new PassThrough();
    const lines: string[] = [];
    const done = runMcpStdio(slowService, { input, output: (line) => lines.push(line), replyTimeoutMs: 60 });
    input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 30, method: "tools/call", params: { name: "pm_overview", arguments: {} } })}\n`);
    input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 31, method: "ping" })}\n`);
    input.end();
    await done;
    slowRef.release?.();

    expect(lines).toHaveLength(2);
    expect(JSON.parse(lines[0]!)).toMatchObject({ jsonrpc: "2.0", id: 30, error: { code: -32603 } });
    expect(JSON.parse(lines[1]!)).toMatchObject({ jsonrpc: "2.0", id: 31, result: {} });
  });
});
