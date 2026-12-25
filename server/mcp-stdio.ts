import { createInterface } from "node:readline";
import { ADMIN_TOOL_DESCRIPTIONS, getAdminSchemaManifest, PLUGIN_VERSION, type AdminContext, type AdminService, type AdminToolName } from "./admin-service";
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
): Promise<{ content: Array<{ type: "text"; text: string }>; structuredContent?: unknown; isError?: boolean }> {
  try {
    let result: unknown;
    switch (name) {
      case "pm_overview": result = await service.overview(args as never, ctx); break;
      case "pm_query": result = await service.query(args as never); break;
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
    return {
      content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
      structuredContent: result,
      ...(isError ? { isError: true } : {}),
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { content: [{ type: "text", text: message }], isError: true };
  }
}

/** Handles one JSON-RPC 2.0 MCP message; returns null for notifications that need no reply. */
export async function handleMcpMessage(
  request: JsonRpcRequest,
  service: AdminService,
  ctx: AdminContext = {},
): Promise<Record<string, unknown> | null> {
  const { id, method, params } = request;
  const reply = (result: unknown) => ({ jsonrpc: "2.0", id: id ?? null, result });
  const fail = (code: number, message: string) => ({ jsonrpc: "2.0", id: id ?? null, error: { code, message } });

  if (method === "notifications/initialized" || method === "notifications/cancelled") return null;
  if (method === "ping") return reply({});
  if (method === "initialize") {
    return reply({
      protocolVersion: PROTOCOL_VERSION,
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: PLUGIN_ID, version: PLUGIN_VERSION },
    });
  }
  if (method === "tools/list") {
    const manifest = getAdminSchemaManifest();
    return reply({
      tools: manifest.agentTools.map(tool => ({
        name: tool.name,
        description: ADMIN_TOOL_DESCRIPTIONS[tool.name as AdminToolName] ?? tool.summary,
        inputSchema: tool.inputJsonSchema,
      })),
    });
  }
  if (method === "tools/call") {
    const name = typeof params?.name === "string" ? params.name : "";
    const args = (params?.arguments && typeof params.arguments === "object" && !Array.isArray(params.arguments))
      ? params.arguments as Record<string, unknown>
      : {};
    if (!name) return fail(-32602, "tools/call requires params.name");
    const callResult = await dispatchAdminTool(service, name, args, ctx);
    return reply(callResult);
  }
  if (id === undefined) return null;
  return fail(-32601, `Method not found: ${method}`);
}

/** Runs a newline-delimited JSON-RPC 2.0 MCP server over stdin/stdout (zero external dependencies). */
export async function runMcpStdio(
  service: AdminService,
  options: { input?: NodeJS.ReadableStream; output?: (line: string) => void; ctx?: AdminContext } = {},
): Promise<void> {
  const input = options.input ?? process.stdin;
  const output = options.output ?? (line => process.stdout.write(`${line}\n`));
  const rl = createInterface({ input, crlfDelay: Infinity });
  for await (const rawLine of rl) {
    const line = rawLine.trim();
    if (!line) continue;
    let rawParsed: unknown;
    try {
      rawParsed = JSON.parse(line);
    } catch {
      output(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }));
      continue;
    }
    if (!rawParsed || typeof rawParsed !== "object" || Array.isArray(rawParsed) || typeof (rawParsed as { method?: unknown }).method !== "string") {
      output(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } }));
      continue;
    }
    const response = await handleMcpMessage(rawParsed as JsonRpcRequest, service, options.ctx);
    if (response !== null) output(JSON.stringify(response));
  }
}
