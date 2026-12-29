import { PassThrough, Writable, type Readable } from "node:stream";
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
    const message = error instanceof Error ? error.message : String(error);
    return { content: [{ type: "text", text: message }], isError: true };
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

  let resolveReply: ((message: Record<string, unknown>) => void) | null = null;
  const replyPromise = expectsReply
    ? new Promise<Record<string, unknown>>((resolve) => {
        resolveReply = resolve;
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
    await server.close();
  }
}

export interface RunMcpStdioOptions {
  input?: NodeJS.ReadableStream;
  output?: (line: string) => void;
  stdout?: Writable;
  ctx?: AdminContext;
}

/** Runs an official `@modelcontextprotocol/sdk` Stdio MCP server over NDJSON stdin/stdout. */
export async function runMcpStdio(
  service: AdminService,
  options: RunMcpStdioOptions = {},
): Promise<void> {
  const input = (options.input ?? process.stdin) as Readable;
  const server = createMcpServer(service, options.ctx);

  const protocolIn = new PassThrough();
  const pendingReplies = new Map<string, () => void>();
  let outRemainder = "";

  const emitLine = (line: string) => {
    if (options.output) {
      options.output(line);
    } else {
      const target = options.stdout ?? process.stdout;
      target.write(`${line}\n`);
    }
  };

  const protocolOut = new Writable({
    write(chunk, _encoding, callback) {
      outRemainder += Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk);
      let nl = outRemainder.indexOf("\n");
      while (nl !== -1) {
        const line = outRemainder.slice(0, nl).replace(/\r$/, "");
        outRemainder = outRemainder.slice(nl + 1);
        if (line.length > 0) {
          emitLine(line);
          try {
            const parsed = JSON.parse(line) as { id?: string | number | null };
            if (parsed && parsed.id !== undefined) {
              const key = String(parsed.id);
              const done = pendingReplies.get(key);
              if (done) {
                pendingReplies.delete(key);
                done();
              }
            }
          } catch {
            // Non-JSON line should not occur from StdioServerTransport; ignore.
          }
        }
        nl = outRemainder.indexOf("\n");
      }
      callback();
    },
  });

  const transport = new StdioServerTransport(protocolIn, protocolOut);
  await server.connect(transport);
  let activePendingKey: string | null = null;
  const releaseOnTransportError = (error: Error) => {
    if (activePendingKey !== null) {
      const key = activePendingKey;
      activePendingKey = null;
      const done = pendingReplies.get(key);
      if (done) {
        pendingReplies.delete(key);
        emitLine(JSON.stringify({
          jsonrpc: "2.0",
          id: null,
          error: { code: ErrorCode.InvalidRequest, message: error.message || "Invalid Request" },
        }));
        done();
      }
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
    if (req.id !== undefined) {
      const key = String(req.id);
      const waitReply = new Promise<void>((resolve) => {
        pendingReplies.set(key, resolve);
      });
      activePendingKey = key;
      protocolIn.write(`${JSON.stringify(normalized)}\n`);
      await waitReply;
      if (activePendingKey === key) activePendingKey = null;
    } else {
      protocolIn.write(`${JSON.stringify(normalized)}\n`);
      await Promise.resolve();
    }
  };

  let inRemainder = "";
  let chain = Promise.resolve();

  try {
    await new Promise<void>((resolve, reject) => {
      const onData = (chunk: Buffer | string) => {
        inRemainder += Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk);
        let nl = inRemainder.indexOf("\n");
        while (nl !== -1) {
          const line = inRemainder.slice(0, nl);
          inRemainder = inRemainder.slice(nl + 1);
          chain = chain.then(() => processLine(line));
          nl = inRemainder.indexOf("\n");
        }
      };
      const onEnd = () => {
        if (inRemainder.length > 0) {
          const tail = inRemainder;
          inRemainder = "";
          chain = chain.then(() => processLine(tail));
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
    protocolIn.end();
    await server.close();
  }
}

export const serveMcpStdio = runMcpStdio;
