import { createHash, createHmac, randomBytes } from "node:crypto";
import { t } from "../shared/text";
import type { ProjexWorkItem } from "../shared/projex";
import type { BoardItem, NoteFields } from "../shared/schema";

/**
 * 云效 Projex over its OpenAPI (2021-06-25, ROA). Credentials come from the daemon environment, never from disk:
 * `PROJEX_ACCESS_KEY_ID` / `PROJEX_ACCESS_KEY_SECRET` fall back to the Alibaba Cloud pair, and the organisation and
 * project are read from `PROJEX_ORGANIZATION_ID` / `PROJEX_PROJECT_ID`. Reading needs the AccessKey to be a member of
 * the project; without that the gateway answers 403 and the plugin says so instead of failing mysteriously.
 */
const ENDPOINT = "devops.cn-hangzhou.aliyuncs.com";
const VERSION = "2021-06-25";
const TIMEOUT_MS = 15_000;

export interface ProjexConfig {
  accessKeyId: string;
  accessKeySecret: string;
  organizationId: string;
  projectId: string;
}

export function readConfig(env: Record<string, string | undefined> = process.env): ProjexConfig | null {
  const accessKeyId = env.PROJEX_ACCESS_KEY_ID?.trim() || env.ALIYUN_ACCESS_KEY_ID?.trim();
  const accessKeySecret = env.PROJEX_ACCESS_KEY_SECRET?.trim() || env.ALIYUN_ACCESS_KEY_SECRET?.trim();
  const organizationId = env.PROJEX_ORGANIZATION_ID?.trim();
  const projectId = env.PROJEX_PROJECT_ID?.trim();
  if (!accessKeyId || !accessKeySecret || !organizationId || !projectId) return null;
  return { accessKeyId, accessKeySecret, organizationId, projectId };
}

/** Everything the gateway needs besides the query: a signature over the exact headers that are sent. */
function signed(config: ProjexConfig, path: string, query: Record<string, string>): { url: string; headers: Record<string, string> } {
  const canonicalQuery = Object.keys(query).sort().map(key => `${encodeURIComponent(key)}=${encodeURIComponent(query[key]!)}`).join("&");
  const date = new Date().toUTCString();
  const headers: Record<string, string> = {
    "x-acs-version": VERSION,
    "x-acs-signature-nonce": randomBytes(8).toString("hex"),
    "x-acs-signature-method": "HMAC-SHA1",
    "x-acs-date": date,
    "x-acs-content-sha256": createHash("sha256").update("").digest("hex"),
  };
  const canonicalHeaders = Object.keys(headers).sort().map(name => `${name}:${headers[name]}\n`).join("");
  const resource = path + (canonicalQuery ? `?${canonicalQuery}` : "");
  const stringToSign = `GET\napplication/json\n\n\n${date}\n${canonicalHeaders}${resource}`;
  const signature = createHmac("sha1", `${config.accessKeySecret}&`).update(stringToSign).digest("base64");
  return { url: `https://${ENDPOINT}${resource}`, headers: { ...headers, Accept: "application/json", Date: date, Authorization: `acs ${config.accessKeyId}:${signature}` } };
}

export class ProjexError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}

async function call(config: ProjexConfig, path: string, query: Record<string, string>): Promise<unknown> {
  const { url, headers } = signed(config, path, query);
  const response = await fetch(url, { headers, signal: AbortSignal.timeout(TIMEOUT_MS) }).catch(error => {
    throw new ProjexError(t("projex.network", { error: error instanceof Error ? error.message : String(error) }), 0);
  });
  const text = await response.text();
  let body: unknown = null;
  try { body = text ? JSON.parse(text) : null; } catch { body = null; }
  if (!response.ok) {
    const detail = body && typeof body === "object" ? String((body as { Message?: unknown }).Message ?? "") : "";
    if (response.status === 401) throw new ProjexError(t("projex.credentials"), response.status);
    if (response.status === 403) throw new ProjexError(t("projex.forbidden"), response.status);
    throw new ProjexError(t("projex.http", { status: response.status, detail: detail || text.slice(0, 120) }), response.status);
  }
  return body;
}

/** Field shapes vary between Projex templates, so unknown keys are carried defensively. */
type Row = Record<string, unknown>;
const str = (value: unknown): string | undefined => (typeof value === "string" && value.trim() ? value.trim() : typeof value === "number" ? String(value) : undefined);

function toWorkItem(row: Row, config: ProjexConfig, url: string | undefined): ProjexWorkItem | null {
  const workitemId = str(row.identifier) ?? str(row.workitemId) ?? str(row.id);
  const title = str(row.subject) ?? str(row.title) ?? str(row.name);
  if (!workitemId || !title) return null;
  const identifier = str(row.serialNumber) ?? str(row.code);
  return {
    workitemId,
    ...(identifier ? { identifier } : {}),
    title: title.slice(0, 400),
    ...(str(row.description) ? { description: str(row.description)!.slice(0, 20000) } : {}),
    ...(str(row.status) ?? str(row.state) ? { state: (str(row.status) ?? str(row.state)!) } : {}),
    ...(url ? { url } : {}),
    ...(str(row.gmtModified) ?? str(row.updatedAt) ? { updatedAt: (str(row.gmtModified) ?? str(row.updatedAt)!) } : {}),
    source: {
      system: "projex",
      organizationId: config.organizationId,
      projectId: config.projectId,
      workitemId,
      ...(identifier ? { identifier } : {}),
      ...(url ? { url } : {}),
      syncedAt: new Date().toISOString(),
    },
  };
}

/** Work items of the configured project, newest first. Throws a localised ProjexError. */
export async function listWorkitems(config: ProjexConfig, limit = 100): Promise<ProjexWorkItem[]> {
  const body = await call(config, `/organization/${encodeURIComponent(config.organizationId)}/listWorkitems`, {
    category: "Task", spaceType: "Project", spaceIdentifier: config.projectId, maxResults: String(Math.min(limit, 200)),
  });
  const rows = (body && typeof body === "object" ? (body as { workitems?: unknown; items?: unknown }).workitems ?? (body as { items?: unknown }).items : null) ?? [];
  const base = `https://devops.aliyun.com/projex/project/${config.projectId}/task`;
  return (Array.isArray(rows) ? rows as Row[] : []).map(row => toWorkItem(row, config, base)).filter((item): item is ProjexWorkItem => item !== null);
}

/** The status the UI shows before a sync: what is configured, and why it cannot be used when it cannot. */
export interface ProjexStatus { configured: boolean; organizationId?: string | null; projectId?: string | null; message?: string }

export function statusOf(env: Record<string, string | undefined> = process.env): ProjexStatus {
  const config = readConfig(env);
  if (!config) return { configured: false, message: t("projex.setup") };
  return { configured: true, organizationId: config.organizationId, projectId: config.projectId };
}

/** The local note for a work item, matched by the external id kept in `source`. */
export function mappedItem(items: readonly BoardItem[], workitemId: string): BoardItem | undefined {
  return items.find(item => item.source?.workitemId === workitemId);
}

/** New fields for a work item that has no local note yet. */
export function fieldsFor(item: ProjexWorkItem): NoteFields {
  const due = item.updatedAt ? undefined : undefined;
  return {
    kind: "task",
    title: item.title.slice(0, 160),
    body: item.description ?? item.url ?? "",
    status: item.state && /done|完成|已关闭/i.test(item.state) ? "done" : "todo",
    priority: "normal",
    pinned: false,
    due: due ?? null,
    tags: [t("projex.tag")],
    source: item.source,
  };
}

/**
 * Fields a sync may change: title and body only, and only while the note was not edited after the last sync. Status,
 * priority, tags and the deadline belong to the person using the board.
 */
export function syncedFields(existing: BoardItem, item: ProjexWorkItem): Partial<NoteFields> | null {
  const locallyEdited = existing.source?.localEditedAt;
  const syncedAt = existing.source?.syncedAt;
  if (locallyEdited && (!syncedAt || locallyEdited > syncedAt)) return null;
  const fields: Partial<NoteFields> = { source: item.source };
  if (item.description && item.description !== existing.body) fields.body = item.description.slice(0, 32000);
  return fields;
}
