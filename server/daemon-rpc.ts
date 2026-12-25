import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { paseoHome } from "./store";

const DEFAULT_PORT = 6767;
const REQUEST_TIMEOUT_MS = 120_000;
const FrameSchema = z.object({ type: z.literal("session"), message: z.object({ type: z.string(), payload: z.unknown() }) });
const ReplySchema = z.object({ requestId: z.string().optional(), accepted: z.boolean().optional(), status: z.string().optional(), error: z.unknown().optional() });
const ConfigSchema = z.object({ daemon: z.object({ listen: z.string().optional() }).optional() });

/**
 * Unarchive a workspace and recreate its worktree, the request the app's History → Restore button sends. Paseo's
 * plugin API has no restore call, so this opens a short-lived loopback session (the daemon's own protocol).
 */
export function restoreWorkspace(workspaceId: string): Promise<void> {
  return request(
    requestId => ({ type: "workspace.recovery.restore.request", workspaceId, requestId }),
    (type, reply) => {
      if (type !== "workspace.recovery.restore.response") return undefined;
      return reply.accepted ? null : errorText(reply.error, "The daemon rejected the restore");
    },
  );
}

/** Unarchive an agent and reload its conversation from disk without sending it a message. */
export function unarchiveAgent(agentId: string): Promise<void> {
  return request(
    requestId => ({ type: "refresh_agent_request", agentId, requestId }),
    (type, reply) => {
      if (type === "status" && reply.status === "agent_refreshed") return null;
      if (type === "rpc_error") return errorText(reply.error, "The daemon could not unarchive the agent");
      return undefined;
    },
  );
}

async function request(build: (requestId: string) => Record<string, unknown>, settle: (type: string, reply: z.infer<typeof ReplySchema>) => string | null | undefined): Promise<void> {
  // Read the endpoint and password before opening the socket: handlers attach in the same synchronous block, so the
  // dial can never complete (and fire `open`) while this function is still awaiting the password file.
  const url = await daemonWebSocketUrl();
  const password = (await readFile(join(paseoHome(), "cli-password"), "utf8").catch(() => "")).trim();
  const requestId = randomUUID();
  const socket = new WebSocket(url);
  let settleOutcome: (error: Error | null) => void = () => undefined;
  const promise = new Promise<void>((resolve, reject) => { settleOutcome = error => { if (error) reject(error); else resolve(); }; });
  const timer = setTimeout(() => settleOutcome(new Error("Timed out waiting for the daemon")), REQUEST_TIMEOUT_MS);
  const finish = (error: string | null) => { clearTimeout(timer); settleOutcome(error ? new Error(error) : null); };
  // The local daemon asks its clients for the CLI password; the plugin subprocess runs on the same machine.
  socket.onopen = () => socket.send(JSON.stringify({ type: "hello", clientId: `paseo-project-notes-${requestId}`, clientType: "cli", protocolVersion: 1, ...(password ? { auth: { kind: "password", password } } : {}) }));
  socket.onerror = () => finish(`Cannot reach the daemon at ${url}`);
  socket.onclose = event => finish(`The daemon closed the connection (${event.code})`);
  socket.onmessage = event => {
    let parsed: unknown;
    try { parsed = JSON.parse(String(event.data)); } catch { return; }
    const frame = FrameSchema.safeParse(parsed);
    if (!frame.success) return;
    const { type, payload } = frame.data.message;
    const reply = ReplySchema.safeParse(payload);
    if (!reply.success) return;
    if (type === "status" && reply.data.status === "server_info") {
      socket.send(JSON.stringify({ type: "session", message: build(requestId) }));
      return;
    }
    if (reply.data.requestId !== requestId) return;
    const outcome = settle(type, reply.data);
    if (outcome !== undefined) finish(outcome);
  };
  try {
    await promise;
  } finally {
    clearTimeout(timer);
    socket.onclose = null;
    socket.close();
  }
}

function errorText(error: unknown, fallback: string): string {
  if (typeof error === "string" && error) return error;
  if (error && typeof error === "object" && "message" in error) return String(error.message);
  return fallback;
}

/** The local daemon's WebSocket endpoint: its configured listen address, else the default port. */
async function daemonWebSocketUrl(): Promise<string> {
  const raw = await readFile(join(paseoHome(), "config.json"), "utf8").catch(() => "{}");
  let listen = process.env.PASEO_LISTEN;
  if (!listen) {
    try { listen = ConfigSchema.parse(JSON.parse(raw)).daemon?.listen; } catch { listen = undefined; }
  }
  listen ??= `127.0.0.1:${process.env.PORT ?? DEFAULT_PORT}`;
  if (listen.startsWith("/") || listen.startsWith("unix:")) throw new Error(`The daemon listens on a Unix socket (${listen}), which this plugin does not support`);
  const separator = listen.lastIndexOf(":");
  const host = listen.slice(0, separator).replace(/^\[|\]$/g, "");
  const port = listen.slice(separator + 1);
  const loopback = host === "" || host === "0.0.0.0" || host === "::" ? "127.0.0.1" : host;
  return `ws://${loopback.includes(":") ? `[${loopback}]` : loopback}:${port}/ws`;
}
