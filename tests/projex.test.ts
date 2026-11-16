import { describe, expect, it } from "vitest";
import { fieldsFor, mappedItem, readConfig, statusOf, syncedFields } from "../server/projex";
import type { ProjexWorkItem } from "../shared/projex";
import { itemSchema, fieldsSchema } from "../shared/schema";

const env = {
  PROJEX_ACCESS_KEY_ID: "LTAI-test",
  PROJEX_ACCESS_KEY_SECRET: "secret",
  PROJEX_ORGANIZATION_ID: "61e54b0e0bb300d827e1ae27",
  PROJEX_PROJECT_ID: "de4865094e6b26446a8add1b84",
};

const workitem: ProjexWorkItem = {
  workitemId: "wi-1",
  identifier: "NSCM-579",
  title: "redis 大 key 排查",
  description: "线上问题，需要定位大 key 来源",
  state: "待处理",
  url: "https://devops.aliyun.com/projex/project/p/task/wi-1",
  source: {
    system: "projex",
    organizationId: env.PROJEX_ORGANIZATION_ID,
    projectId: env.PROJEX_PROJECT_ID,
    workitemId: "wi-1",
    identifier: "NSCM-579",
    syncedAt: "2026-11-16T10:00:00.000Z",
  },
};

function note(overrides: Record<string, unknown> = {}) {
  return itemSchema.parse({
    id: "3f1c2f7e-6f7a-4f1e-9b1c-2a1b3c4d5e6f", projectId: "prj", kind: "task", title: workitem.title,
    body: workitem.description, status: "todo", priority: "normal", pinned: false,
    revision: 3, createdAt: "2026-11-01T00:00:00.000Z", updatedAt: "2026-11-01T00:00:00.000Z", deletedAt: null,
    due: null, tags: [], source: workitem.source, ...overrides,
  });
}

describe("projex configuration", () => {
  it("reads its own keys and falls back to the Alibaba Cloud pair", () => {
    expect(readConfig(env)?.organizationId).toBe(env.PROJEX_ORGANIZATION_ID);
    const fallback = readConfig({ ALIYUN_ACCESS_KEY_ID: "LTAI-x", ALIYUN_ACCESS_KEY_SECRET: "s", PROJEX_ORGANIZATION_ID: "o", PROJEX_PROJECT_ID: "p" });
    expect(fallback?.accessKeyId).toBe("LTAI-x");
    expect(readConfig({ ALIYUN_ACCESS_KEY_ID: "LTAI-x", ALIYUN_ACCESS_KEY_SECRET: "s" })).toBeNull();
    expect(statusOf({}).configured).toBe(false);
    expect(statusOf({}).message).toContain("PROJEX_ORGANIZATION_ID");
    expect(statusOf(env)).toMatchObject({ configured: true, projectId: env.PROJEX_PROJECT_ID });
  });
});

describe("merging work items into notes", () => {
  it("creates task fields with the external source kept", () => {
    const fields = fieldsSchema.parse(fieldsFor(workitem));
    expect(fields).toMatchObject({ kind: "task", title: workitem.title, status: "todo", due: null, source: { workitemId: "wi-1" } });
    expect(fields.tags).toEqual(["云效"]);
    expect(fieldsFor({ ...workitem, state: "已完成" }).status).toBe("done");
  });

  it("matches an existing note by its work item id", () => {
    expect(mappedItem([note()], "wi-1")?.id).toBe(note().id);
    expect(mappedItem([note()], "wi-2")).toBeUndefined();
  });

  it("refreshes untouched notes and keeps locally edited ones", () => {
    expect(syncedFields(note(), workitem)).toMatchObject({ source: { workitemId: "wi-1" } });
    const edited = note({ source: { ...workitem.source, localEditedAt: "2026-11-16T12:00:00.000Z" } });
    expect(syncedFields(edited, workitem)).toBeNull();
    // A later sync (after the local edit) may refresh again.
    const editedThenSynced = note({ source: { ...workitem.source, localEditedAt: "2026-11-16T09:00:00.000Z" } });
    expect(syncedFields(editedThenSynced, workitem)).not.toBeNull();
  });

  it("leaves an unchanged body out of the update", () => {
    const fields = syncedFields(note({ body: workitem.description }), workitem);
    expect(fields && Object.keys(fields)).toEqual(["source"]);
  });
});
