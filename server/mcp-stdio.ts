import { PassThrough, Writable, type Readable } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import {
  CallToolRequestSchema,
  ErrorCode,
  ListToolsRequestSchema,
  McpError,
  type JSONRPCMessage,
} from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import {
  ADMIN_TOOL_DESCRIPTIONS,
  getAdminSchemaManifest,
  PLUGIN_VERSION,
  type AdminContext,
  type AdminService,
  type AdminToolName,
} from "./admin-service";
import { PLUGIN_ID } from "./store";

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

const PROTOCOL_VERSION = "2024-11-05";

/** Maximum NDJSON frame size accepted on stdin or buffered from stdout (16 MiB). */
export const MCP_MAX_FRAME_BYTES = 16 * 1024 * 1024;
/** Maximum wait time for a single JSON-RPC request reply before failing safe (60s). */
export const MCP_REPLY_TIMEOUT_MS = 60_000;

function formatToolError(error: unknown): string {
  if (error instanceof z.ZodError) {
    const detail = error.issues
      .map(issue => {
        const issuePath = issue.path.length > 0 ? issue.path.join(".") : "input";
        const msg = issue.message.replace(/\s+/g, " ").trim();
        return `${issuePath}: ${msg}`;
      })
      .join("; ");
    return `VALIDATION_ERROR: ${detail || "Invalid input"}`;
  }
  return error instanceof Error ? error.message : String(error);
}

const requestIdKey = (id: string | number): string => `${typeof id}:${String(id)}`;

function decodeStreamChunk(decoder: StringDecoder, chunk: unknown): string {
  if (Buffer.isBuffer(chunk)) return decoder.write(chunk);
  if (chunk instanceof Uint8Array) {
    return decoder.write(Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength));
  }
  return String(chunk);
}

/** Executes one management tool by name against AdminService. Shared by MCP Stdio and tests. */
export async function dispatchAdminTool(
  service: AdminService,
  name: string,
  args: Record<string, unknown>,
  ctx: AdminContext = {},
): Promise<{ content: Array<{ type: "text"; text: string }>; structuredContent?: Record<string, unknown>; isError?: boolean }> {
  try {
    let result: unknown;
    switch (name) {
      case "pm_overview": result = await service.overview(args as never, ctx); break;
      case "pm_query": result = await service.query(args as never, ctx); break;
      case "pm_get": result = await service.get(args as never, ctx); break;
      case "pm_project": result = await service.mutateProject(args as never, ctx); break;
      case "pm_task": result = await service.mutateTask(args as never, ctx); break;
      case "pm_idea_prompt": result = await service.mutateIdeaPrompt(args as never, ctx); break;
      case "pm_link": result = await service.mutateLink(args as never, ctx); break;
      case "design_create": result = await service.createDesign(args as never, ctx); break;
      case "design_mutate": result = await service.mutateDesign(args as never, ctx); break;
      case "design_check": result = await service.checkDesign(args as never, ctx); break;
      case "design_transition": result = await service.transitionDesign(args as never, ctx); break;
      case "design_share": result = await service.shareDesign(args as never, ctx); break;
      default:
        return { content: [{ type: "text", text: `Unknown tool: ${name}` }], isError: true };
    }
    const isError = name === "design_check" && typeof result === "object" && result !== null && (result as { errors?: number }).errors! > 0;
    const structuredContent =
      result !== null && typeof result === "object" && !Array.isArray(result)
        ? (result as Record<string, unknown>)
        : undefined;
    return {
      content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
      ...(structuredContent ? { structuredContent } : {}),
      ...(isError ? { isError: true } : {}),
    };
  } catch (error) {
    return { content: [{ type: "text", text: formatToolError(error) }], isError: true };
  }
}

/** Creates an official `@modelcontextprotocol/sdk` MCP Server wired to AdminService and its 12 tools. */
export function createMcpServer(service: AdminService, ctx: AdminContext = {}): Server {
  const server = new Server(
    { name: PLUGIN_ID, version: PLUGIN_VERSION },
    { capabilities: { tools: { listChanged: false } } },
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => {
    const manifest = getAdminSchemaManifest();
    return {
      tools: manifest.agentTools.map(tool => ({
        name: tool.name,
        description: ADMIN_TOOL_DESCRIPTIONS[tool.name as AdminToolName] ?? tool.summary,
        inputSchema: tool.inputJsonSchema as { type: "object"; [key: string]: unknown },
      })),
    };
  });

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const name = typeof request.params?.name === "string" ? request.params.name : "";
    if (!name) {
      throw new McpError(ErrorCode.InvalidParams, "tools/call requires params.name");
    }
    const rawArgs = request.params?.arguments;
    const args =
      rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs)
        ? (rawArgs as Record<string, unknown>)
        : {};
    return dispatchAdminTool(service, name, args, ctx);
  });

  return server;
}

/** Normalizes minimal legacy `initialize` requests so SDK schema validation remains backwards-compatible. */
function normalizeIncomingMessage(request: JsonRpcRequest): JSONRPCMessage {
  const normalized: Record<string, unknown> = {
    ...request,
    jsonrpc: request.jsonrpc ?? "2.0",
  };
  if (request.method === "initialize") {
    const params =
      request.params && typeof request.params === "object" && !Array.isArray(request.params)
        ? request.params
        : {};
    normalized.params = {
      protocolVersion: typeof params.protocolVersion === "string" ? params.protocolVersion : PROTOCOL_VERSION,
      capabilities: params.capabilities && typeof params.capabilities === "object" ? params.capabilities : {},
      clientInfo:
        params.clientInfo && typeof params.clientInfo === "object"
          ? params.clientInfo
          : { name: "mcp-client", version: "0.0.0" },
    };
  }
  return normalized as unknown as JSONRPCMessage;
}

/** Handles one JSON-RPC 2.0 MCP message via the official MCP SDK `Server`; returns null for notifications. */
export async function handleMcpMessage(
  request: JsonRpcRequest,
  service: AdminService,
  ctx: AdminContext = {},
  options: { replyTimeoutMs?: number } = {},
): Promise<Record<string, unknown> | null> {
  if (request.method === "tools/call" && (typeof request.params?.name !== "string" || !request.params.name)) {
    return {
      jsonrpc: "2.0",
      id: request.id ?? null,
      error: { code: ErrorCode.InvalidParams, message: "tools/call requires params.name" },
    };
  }

  const server = createMcpServer(service, ctx);
  const expectsReply = request.id !== undefined;
  const rawJsonRpc = (request as { jsonrpc?: unknown }).jsonrpc;
  const rawId = (request as { id?: unknown }).id;
  if (
    (rawJsonRpc !== undefined && rawJsonRpc !== "2.0") ||
    (rawId !== undefined && typeof rawId !== "string" && typeof rawId !== "number")
  ) {
    return {
      jsonrpc: "2.0",
      id: typeof rawId === "string" || typeof rawId === "number" ? rawId : null,
      error: { code: ErrorCode.InvalidRequest, message: "Invalid Request" },
    };
  }

  const replyTimeoutMs = options.replyTimeoutMs ?? MCP_REPLY_TIMEOUT_MS;
  let resolveReply: ((message: Record<string, unknown>) => void) | null = null;
  let timeoutHandle: ReturnType<typeof setTimeout> | null = null;
  const replyPromise = expectsReply
    ? new Promise<Record<string, unknown>>((resolve) => {
        resolveReply = (message) => {
          if (timeoutHandle) {
            clearTimeout(timeoutHandle);
            timeoutHandle = null;
          }
          resolve(message);
        };
        timeoutHandle = setTimeout(() => {
          timeoutHandle = null;
          resolve({
            jsonrpc: "2.0",
            id: typeof rawId === "string" || typeof rawId === "number" ? rawId : null,
            error: { code: ErrorCode.InternalError, message: `Request timed out after ${replyTimeoutMs}ms` },
          });
        }, replyTimeoutMs);
        (timeoutHandle as unknown as { unref?: () => void }).unref?.();
      })
    : null;

  const transport: Transport = {
    async start() {},
    async send(message: JSONRPCMessage) {
      resolveReply?.(message as unknown as Record<string, unknown>);
    },
    async close() {},
  };

  await server.connect(transport);
  const onTransportError = (error: Error) => {
    resolveReply?.({
      jsonrpc: "2.0",
      id: typeof rawId === "string" || typeof rawId === "number" ? rawId : null,
      error: { code: ErrorCode.InvalidRequest, message: error.message || "Invalid Request" },
    });
  };
  transport.onerror = onTransportError;
  server.onerror = onTransportError;
  try {
    transport.onmessage?.(normalizeIncomingMessage(request));
    if (!replyPromise) {
      await Promise.resolve();
      return null;
    }
    return await replyPromise;
  } finally {
    if (timeoutHandle) {
      clearTimeout(timeoutHandle);
      timeoutHandle = null;
    }
    await server.close();
  }
}

export interface RunMcpStdioOptions {
  input?: NodeJS.ReadableStream;
  output?: (line: string) => void;
  stdout?: Writable;
  ctx?: AdminContext;
  /** Maximum buffered NDJSON frame size in bytes (defaults to 16 MiB). */
  maxFrameBytes?: number;
  /** Safety timeout in milliseconds per JSON-RPC request reply (defaults to 60s). */
  replyTimeoutMs?: number;
}

/** Runs an official `@modelcontextprotocol/sdk` Stdio MCP server over NDJSON stdin/stdout. */
export async function runMcpStdio(
  service: AdminService,
  options: RunMcpStdioOptions = {},
): Promise<void> {
  const input = (options.input ?? process.stdin) as Readable;
  const maxFrameBytes = options.maxFrameBytes ?? MCP_MAX_FRAME_BYTES;
  const replyTimeoutMs = options.replyTimeoutMs ?? MCP_REPLY_TIMEOUT_MS;
  const server = createMcpServer(service, options.ctx);

  const protocolIn = new PassThrough();
  const pendingReplies = new Map<string, () => void>();
  const timedOutKeys = new Set<string>();
  let activePendingKey: string | null = null;
  let activePendingId: string | number | null = null;
  let outRemainder = "";
  let outRemainderBytes = 0;
  let outDroppingOverflow = false;

  const emitLine = (line: string) => {
    if (options.output) {
      options.output(line);
    } else {
      const target = options.stdout ?? process.stdout;
      target.write(`${line}\n`);
    }
  };

  const failActivePending = (message: string, code: ErrorCode = ErrorCode.InvalidRequest) => {
    if (activePendingKey !== null) {
      const key = activePendingKey;
      const id = activePendingId;
      activePendingKey = null;
      activePendingId = null;
      const done = pendingReplies.get(key);
      if (done) {
        pendingReplies.delete(key);
        emitLine(JSON.stringify({
          jsonrpc: "2.0",
          id: id ?? null,
          error: { code, message },
        }));
        done();
      }
      return;
    }
    emitLine(JSON.stringify({
      jsonrpc: "2.0",
      id: null,
      error: { code, message },
    }));
  };

  const handleProtocolOutLine = (rawLine: string) => {
    const line = rawLine.replace(/\r$/, "");
    if (line.length === 0) return;
    let parsedId: string | number | null | undefined;
    try {
      const parsed = JSON.parse(line) as { id?: string | number | null };
      if (parsed && parsed.id !== undefined) parsedId = parsed.id;
    } catch {
      // Non-JSON line should not occur from StdioServerTransport; emit as-is.
    }
    if (typeof parsedId === "string" || typeof parsedId === "number") {
      const key = requestIdKey(parsedId);
      if (timedOutKeys.delete(key)) {
        // Suppress stale reply for a request that already timed out.
        return;
      }
      emitLine(line);
      const done = pendingReplies.get(key);
      if (done) {
        pendingReplies.delete(key);
        done();
      }
      return;
    }
    emitLine(line);
  };

  const outDecoder = new StringDecoder("utf8");
  const feedProtocolOutText = (initialText: string) => {
    let text = initialText;
    while (text.length > 0) {
      const nl = text.indexOf("\n");
      if (outDroppingOverflow) {
        if (nl === -1) break;
        outDroppingOverflow = false;
        text = text.slice(nl + 1);
        continue;
      }
      if (nl === -1) {
        const chunkBytes = Buffer.byteLength(text, "utf8");
        if (outRemainderBytes + chunkBytes > maxFrameBytes) {
          outRemainder = "";
          outRemainderBytes = 0;
          outDroppingOverflow = true;
          failActivePending(`Response frame exceeds ${maxFrameBytes} byte limit`, ErrorCode.InvalidRequest);
          break;
        }
        outRemainder += text;
        outRemainderBytes += chunkBytes;
        break;
      }
      const segment = text.slice(0, nl);
      text = text.slice(nl + 1);
      const segBytes = Buffer.byteLength(segment, "utf8");
      if (outRemainderBytes + segBytes > maxFrameBytes) {
        outRemainder = "";
        outRemainderBytes = 0;
        failActivePending(`Response frame exceeds ${maxFrameBytes} byte limit`, ErrorCode.InvalidRequest);
        continue;
      }
      const line = outRemainder + segment;
      outRemainder = "";
      outRemainderBytes = 0;
      handleProtocolOutLine(line);
    }
  };

  const protocolOut = new Writable({
    write(chunk, _encoding, callback) {
      const text = decodeStreamChunk(outDecoder, chunk);
      if (text.length > 0) feedProtocolOutText(text);
      callback();
    },
    final(callback) {
      const flushed = outDecoder.end();
      if (flushed.length > 0) feedProtocolOutText(flushed);
      if (!outDroppingOverflow && outRemainder.length > 0) {
        const tail = outRemainder;
        outRemainder = "";
        outRemainderBytes = 0;
        handleProtocolOutLine(tail);
      } else {
        outRemainder = "";
        outRemainderBytes = 0;
        outDroppingOverflow = false;
      }
      callback();
    },
  });

  const transport = new StdioServerTransport(protocolIn, protocolOut);
  await server.connect(transport);
  const releaseOnTransportError = (error: Error) => {
    if (activePendingKey !== null) {
      failActivePending(error.message || "Invalid Request", ErrorCode.InvalidRequest);
      return;
    }
    if (pendingReplies.size > 0) {
      for (const [key, done] of [...pendingReplies.entries()]) {
        pendingReplies.delete(key);
        done();
      }
    }
  };
  transport.onerror = releaseOnTransportError;
  server.onerror = releaseOnTransportError;

  const processLine = async (rawLine: string): Promise<void> => {
    const line = rawLine.trim();
    if (!line) return;
    let rawParsed: unknown;
    try {
      rawParsed = JSON.parse(line);
    } catch {
      emitLine(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: ErrorCode.ParseError, message: "Parse error" } }));
      return;
    }
    const rec = rawParsed && typeof rawParsed === "object" && !Array.isArray(rawParsed)
      ? (rawParsed as { jsonrpc?: unknown; id?: unknown; method?: unknown })
      : null;
    if (
      !rec ||
      typeof rec.method !== "string" ||
      (rec.jsonrpc !== undefined && rec.jsonrpc !== "2.0") ||
      (rec.id !== undefined && typeof rec.id !== "string" && typeof rec.id !== "number")
    ) {
      emitLine(JSON.stringify({
        jsonrpc: "2.0",
        id: rec && (typeof rec.id === "string" || typeof rec.id === "number") ? rec.id : null,
        error: { code: ErrorCode.InvalidRequest, message: "Invalid Request" },
      }));
      return;
    }

    const req = rawParsed as JsonRpcRequest;
    if (req.method === "tools/call" && (typeof req.params?.name !== "string" || !req.params.name)) {
      emitLine(
        JSON.stringify({
          jsonrpc: "2.0",
          id: req.id ?? null,
          error: { code: ErrorCode.InvalidParams, message: "tools/call requires params.name" },
        }),
      );
      return;
    }

    const normalized = normalizeIncomingMessage(req);
    if (typeof req.id === "string" || typeof req.id === "number") {
      const key = requestIdKey(req.id);
      const reqId = req.id;
      timedOutKeys.delete(key);
      let timer: ReturnType<typeof setTimeout> | null = null;
      const waitReply = new Promise<void>((resolve) => {
        const finish = () => {
          if (timer) {
            clearTimeout(timer);
            timer = null;
          }
          resolve();
        };
        pendingReplies.set(key, finish);
        timer = setTimeout(() => {
          timer = null;
          if (pendingReplies.delete(key)) {
            if (activePendingKey === key) {
              activePendingKey = null;
              activePendingId = null;
            }
            if (timedOutKeys.size >= 1024) timedOutKeys.clear();
            timedOutKeys.add(key);
            emitLine(
              JSON.stringify({
                jsonrpc: "2.0",
                id: reqId,
                error: { code: ErrorCode.InternalError, message: `Request timed out after ${replyTimeoutMs}ms` },
              }),
            );
            resolve();
          }
        }, replyTimeoutMs);
        (timer as unknown as { unref?: () => void }).unref?.();
      });
      activePendingKey = key;
      activePendingId = reqId;
      protocolIn.write(`${JSON.stringify(normalized)}\n`);
      await waitReply;
      if (activePendingKey === key) {
        activePendingKey = null;
        activePendingId = null;
      }
    } else {
      protocolIn.write(`${JSON.stringify(normalized)}\n`);
      await Promise.resolve();
    }
  };

  const inDecoder = new StringDecoder("utf8");
  let inRemainder = "";
  let inRemainderBytes = 0;
  let inDroppingOverflow = false;
  let chain = Promise.resolve();

  const enqueueFrameTooLarge = () => {
    chain = chain.then(() => {
      emitLine(
        JSON.stringify({
          jsonrpc: "2.0",
          id: null,
          error: { code: ErrorCode.InvalidRequest, message: `Request frame exceeds ${maxFrameBytes} byte limit` },
        }),
      );
    });
  };

  const feedInputText = (initialText: string) => {
    let text = initialText;
    while (text.length > 0) {
      const nl = text.indexOf("\n");
      if (inDroppingOverflow) {
        if (nl === -1) return;
        inDroppingOverflow = false;
        text = text.slice(nl + 1);
        continue;
      }
      if (nl === -1) {
        const chunkBytes = Buffer.byteLength(text, "utf8");
        if (inRemainderBytes + chunkBytes > maxFrameBytes) {
          inRemainder = "";
          inRemainderBytes = 0;
          inDroppingOverflow = true;
          enqueueFrameTooLarge();
          return;
        }
        inRemainder += text;
        inRemainderBytes += chunkBytes;
        return;
      }
      const segment = text.slice(0, nl);
      text = text.slice(nl + 1);
      const segBytes = Buffer.byteLength(segment, "utf8");
      if (inRemainderBytes + segBytes > maxFrameBytes) {
        inRemainder = "";
        inRemainderBytes = 0;
        enqueueFrameTooLarge();
        continue;
      }
      const line = inRemainder + segment;
      inRemainder = "";
      inRemainderBytes = 0;
      chain = chain.then(() => processLine(line));
    }
  };

  try {
    await new Promise<void>((resolve, reject) => {
      const onData = (chunk: Buffer | Uint8Array | string) => {
        const text = decodeStreamChunk(inDecoder, chunk);
        if (text.length > 0) feedInputText(text);
      };
      const onEnd = () => {
        const flushed = inDecoder.end();
        if (flushed.length > 0) feedInputText(flushed);
        if (!inDroppingOverflow && inRemainder.length > 0) {
          const tail = inRemainder;
          inRemainder = "";
          inRemainderBytes = 0;
          chain = chain.then(() => processLine(tail));
        } else {
          inRemainder = "";
          inRemainderBytes = 0;
          inDroppingOverflow = false;
        }
        chain.then(resolve, reject);
      };
      const onError = (err: Error) => {
        reject(err);
      };
      input.on("data", onData);
      input.once("end", onEnd);
      input.once("error", onError);
    });
  } finally {
    for (const [key, done] of [...pendingReplies.entries()]) {
      pendingReplies.delete(key);
      done();
    }
    activePendingKey = null;
    activePendingId = null;
    protocolIn.end();
    await server.close();
  }
}

export const serveMcpStdio = runMcpStdio;
