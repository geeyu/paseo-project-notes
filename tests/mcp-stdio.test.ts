import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { AdminService } from "../server/admin-service";
import { createAdminTools } from "../server/admin-tools";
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

  it("formats ZodError as concise single-line VALIDATION_ERROR across MCP stdio and Admin tools, and isolates numeric vs string JSON-RPC IDs", async () => {
    // 1. MCP tools/call formats ZodError into single-line `VALIDATION_ERROR: <path>: <msg>` (no raw JSON array dump)
    const badMcp = await handleMcpMessage({
      jsonrpc: "2.0",
      id: 40,
      method: "tools/call",
      params: {
        name: "pm_task",
        arguments: { action: "create", title: "" },
      },
    }, service);
    const badMcpRes = badMcp?.result as { isError?: boolean; content: Array<{ text: string }> };
    expect(badMcpRes.isError).toBe(true);
    const mcpErrText = badMcpRes.content[0]!.text;
    expect(mcpErrText).toMatch(/^VALIDATION_ERROR: /);
    expect(mcpErrText).not.toContain("\n");
    expect(mcpErrText).not.toMatch(/^\s*\[/);

    // 2. Admin tools fail() formats ZodError identically into concise single-line `VALIDATION_ERROR: ...`
    const tools = createAdminTools({ boards: service.boards, taxonomy: service.taxonomy, links: service.links });
    const pmTaskTool = tools.find(t => t.name === "pm_task")!;
    const badToolRes = await pmTaskTool.execute(
      { action: "create", title: "" } as never,
      { agent: { id: "ag-1", workspaceId: "wks_1", cwd: home }, paseo: {} } as never,
    );
    expect(badToolRes.isError).toBe(true);
    expect(badToolRes.text).toMatch(/^VALIDATION_ERROR: /);
    expect(badToolRes.text).not.toContain("\n");
    expect(badToolRes.text).not.toMatch(/^\s*\[/);

    // 3. Numeric `id: 1` timeout must NOT collide with string `id: "1"` in pendingReplies/timedOutKeys
    let releaseStalled!: () => void;
    let callCount = 0;
    const mixedIdService = {
      overview: () => {
        callCount += 1;
        if (callCount === 1) {
          return new Promise(resolve => {
            releaseStalled = () => resolve({ stalled: true });
          });
        }
        return Promise.resolve({ ok: true, idType: "string" });
      },
    } as unknown as AdminService;

    const input = new PassThrough();
    const lines: string[] = [];
    const done = runMcpStdio(mixedIdService, { input, output: line => lines.push(line), replyTimeoutMs: 50 });
    input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "pm_overview", arguments: {} } })}\n`);
    input.write(`${JSON.stringify({ jsonrpc: "2.0", id: "1", method: "tools/call", params: { name: "pm_overview", arguments: {} } })}\n`);
    input.end();
    await done;
    releaseStalled?.();

    expect(lines).toHaveLength(2);
    expect(JSON.parse(lines[0]!)).toMatchObject({ jsonrpc: "2.0", id: 1, error: { code: -32603 } });
    const second = JSON.parse(lines[1]!);
    expect(second.id).toBe("1");
    expect(second.error).toBeUndefined();
    expect(JSON.parse(second.result.content[0].text)).toEqual({ ok: true, idType: "string" });
  });

  it("[Wave 3 P1 #6] decodes multi-byte UTF-8 Chinese characters split across Buffer chunks without U+FFFD corruption", async () => {
    const title = "中文多字节分片校验：设计稿与任务同步";
    const body = "跨 Buffer 边界切分三字节汉字与全角标点，绝不产生乱码。";
    const frame = Buffer.from(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: 50,
        method: "tools/call",
        params: {
          name: "pm_task",
          arguments: { action: "create", title, body },
        },
      })}\n`,
      "utf8",
    );
    // Second frame without trailing newline to also exercise `inDecoder.end()` flush on EOF.
    const tailTitle = "尾帧中文无换行校验";
    const tailFrame = Buffer.from(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 51,
        method: "tools/call",
        params: {
          name: "pm_task",
          arguments: { action: "create", title: tailTitle },
        },
      }),
      "utf8",
    );

    const input = new PassThrough();
    const lines: string[] = [];
    const done = runMcpStdio(service, { input, output: line => lines.push(line) });

    // Slice into 2-byte Buffer chunks so every 3-byte Chinese UTF-8 sequence is split across chunk boundaries.
    const combined = Buffer.concat([frame, tailFrame]);
    for (let offset = 0; offset < combined.length; offset += 2) {
      input.write(combined.subarray(offset, Math.min(offset + 2, combined.length)));
    }
    input.end();
    await done;

    expect(lines).toHaveLength(2);
    for (const line of lines) {
      expect(line).not.toContain("\uFFFD");
    }
    const firstResp = JSON.parse(lines[0]!) as { id: number; error?: unknown; result: { isError?: boolean; content: Array<{ text: string }> } };
    expect(firstResp.id).toBe(50);
    expect(firstResp.error).toBeUndefined();
    expect(firstResp.result.isError).toBeUndefined();
    const created1 = JSON.parse(firstResp.result.content[0]!.text) as { task: { title: string; body: string } };
    expect(created1.task.title).toBe(title);
    expect(created1.task.body).toBe(body);

    const secondResp = JSON.parse(lines[1]!) as { id: number; error?: unknown; result: { isError?: boolean; content: Array<{ text: string }> } };
    expect(secondResp.id).toBe(51);
    expect(secondResp.error).toBeUndefined();
    expect(secondResp.result.isError).toBeUndefined();
    const created2 = JSON.parse(secondResp.result.content[0]!.text) as { task: { title: string } };
    expect(created2.task.title).toBe(tailTitle);
  });
});
