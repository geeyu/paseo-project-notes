import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import contribute from "../index.server";
import { INBOX_PROJECT_ID, readTaskContextRpc, writeBoardRpc } from "../shared/board";
import { bindWorkspaceRpc } from "../shared/launch";
import {
  formatAuthorityRefDisplay,
  isRawInternalId,
  resolvePoolDisplayName,
  resolveSpaceDisplayTitle,
  sanitizeDesignLabel,
  sanitizeDisplayTitle,
} from "../shared/display-labels";
import { clearDaemonWorkspaceCache, fetchDaemonWorkspace, fetchDaemonWorkspacesByIds } from "../server/daemon-rpc";
import { getDefaultWorkspaceTitleCache, WorkspaceTitleCache } from "../server/workspace-titles";
import type { PluginRpcContract, RpcOutput } from "@getpaseo/plugin";
import type { input as ZodInput } from "zod";
import type { PluginServerContext } from "@getpaseo/plugin/server";

let root = "";
let prevHome: string | undefined;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "notes-display-labels-"));
  prevHome = process.env.PASEO_HOME;
  process.env.PASEO_HOME = root;
  clearDaemonWorkspaceCache();
});

afterEach(async () => {
  clearDaemonWorkspaceCache();
  if (prevHome === undefined) delete process.env.PASEO_HOME;
  else process.env.PASEO_HOME = prevHome;
  await rm(root, { recursive: true, force: true });
});

describe("shared/display-labels zero raw-ID leakage", () => {
  it("detects opaque internal IDs without false-positiving normal titles", () => {
    expect(isRawInternalId("wks_fca26b16c441465b")).toBe(true);
    expect(isRawInternalId("pool:ccd25414-4def-4f4b-8f95-7882578733a6")).toBe(true);
    expect(isRawInternalId("pool_abc12345")).toBe(true);
    expect(isRawInternalId("prj_6652ac8cbeb9cfbb")).toBe(true);
    expect(isRawInternalId("ag_0123456789")).toBe(true);
    expect(isRawInternalId("agent_remotion_01")).toBe(true);
    expect(isRawInternalId("__inbox__")).toBe(true);
    expect(isRawInternalId("__none__")).toBe(true);
    expect(isRawInternalId("note-550e8400-e29b-41d4-a716-446655440000/checkout")).toBe(true);
    expect(isRawInternalId("dsn-90a7908b/zero-burden")).toBe(true);
    expect(isRawInternalId("ws-9f8e7d6c")).toBe(true);
    expect(isRawInternalId("550e8400-e29b-41d4-a716-446655440000")).toBe(true);
    expect(isRawInternalId("launch-01234567")).toBe(true);
    expect(isRawInternalId("exp-12345678abcd")).toBe(true);
    expect(isRawInternalId("srv_prhWEKXRxu0g")).toBe(true);
    expect(isRawInternalId("turn_01928374")).toBe(true);
    expect(isRawInternalId("task_a1b2c3d4")).toBe(true);
    expect(isRawInternalId("ws_1234abcd")).toBe(true);
    expect(isRawInternalId("filter:550e8400-e29b-41d4-a716-446655440000")).toBe(true);
    expect(isRawInternalId("link-a1b2c3d4e5f67890")).toBe(true);
    expect(isRawInternalId("r-a1b2c3d4")).toBe(true);
    expect(isRawInternalId("d-a1b2c3d4")).toBe(true);
    expect(isRawInternalId("c-a1b2c3d4e5f6")).toBe(true);

    // Legitimate user-facing titles and repo/package names must NOT be flagged (zero false positives).
    expect(isRawInternalId("调研微信项目并评估在 paseo 中的应用优势")).toBe(false);
    expect(isRawInternalId("design-system")).toBe(false);
    expect(isRawInternalId("design-system-2026")).toBe(false);
    expect(isRawInternalId("fix-login")).toBe(false);
    expect(isRawInternalId("pool_party")).toBe(false);
    expect(isRawInternalId("pool_manager")).toBe(false);
    expect(isRawInternalId("prj_demo")).toBe(false);
    expect(isRawInternalId("agent-sdk")).toBe(false);
    expect(isRawInternalId("agent-runtime")).toBe(false);
    expect(isRawInternalId("agent_tools")).toBe(false);
    expect(isRawInternalId("launch-presets")).toBe(false);
    expect(isRawInternalId("bind-workspace")).toBe(false);
    expect(isRawInternalId("exp-checkout")).toBe(false);
    expect(isRawInternalId("Space")).toBe(false);
    expect(isRawInternalId("AI伴学")).toBe(false);
  });

  it("resolves Space titles with strict priority and never falls back to raw wks_*", () => {
    // Unnamed managed Space where ws.name is literally wks_fca26b16c441465b must skip ws.name and use agentTitle!
    expect(resolveSpaceDisplayTitle({
      wsTitle: "",
      wsName: "wks_fca26b16c441465b",
      agentTitle: "调研微信项目并评估在 paseo 与 omp agy 中的应用优势",
      taskTitles: ["调研文章项目"],
      untitledFallback: "未命名会话",
    })).toBe("调研微信项目并评估在 paseo 与 omp agy 中的应用优势");

    // Multi-task Space without workspace/agent title uses multi-task format instead of wks_*
    expect(resolveSpaceDisplayTitle({
      wsTitle: null,
      wsName: "wks_fca26b16c441465b",
      taskTitles: ["任务 A", "任务 B"],
      formatMultiTask: (first, count) => `「${first}」等 ${count} 项任务`,
      untitledFallback: "未命名会话",
    })).toBe("「任务 A」等 2 项任务");

    // Archived Space with nothing left falls back cleanly to archivedFallback, never wks_*
    expect(resolveSpaceDisplayTitle({
      wsTitle: "wks_fca26b16c441465b",
      wsName: "wks_fca26b16c441465b",
      archived: true,
      untitledFallback: "未命名会话",
      archivedFallback: "已归档会话",
    })).toBe("已归档会话");

    // Generic placeholder "新对话" yields to concrete task title
    expect(resolveSpaceDisplayTitle({
      wsTitle: "新对话",
      taskTitles: ["修复手机端布局"],
      untitledFallback: "未命名会话",
    })).toBe("修复手机端布局");
  });

  it("sanitizes pool names, design labels, and authorityRefs cleanly", () => {
    const pools = new Map([["pool:123", "个人项目"]]);
    expect(resolvePoolDisplayName("pool:123", { lookup: pools })).toBe("个人项目");
    expect(resolvePoolDisplayName("pool:deleted-999", { lookup: pools, fallback: null })).toBeNull();
    expect(resolvePoolDisplayName("__inbox__", { lookup: pools, fallback: "未分类" })).toBe("未分类");
    expect(sanitizeDisplayTitle("pool:deleted-999")).toBeNull();

    expect(sanitizeDesignLabel({ title: null, key: "note-550e8400-e29b-41d4-a716-446655440000", ref: "note-550e8400-e29b-41d4-a716-446655440000/checkout" })).toBe("checkout");
    expect(sanitizeDesignLabel({ title: null, key: "dsn-90a7908b" }, "设计稿")).toBe("设计稿");

    const designTitles = new Map([["note-550e8400-e29b-41d4-a716-446655440000/checkout", "结算页交互稿"]]);
    expect(formatAuthorityRefDisplay("design:note-550e8400-e29b-41d4-a716-446655440000/checkout", { designTitles, designPrefix: "设计" })).toBe("设计: 结算页交互稿");
    expect(formatAuthorityRefDisplay("design:dsn-90a7908b/flow-v2", { designPrefix: "设计" })).toBe("设计: flow-v2");
    expect(formatAuthorityRefDisplay("commit:abc1234")).toBe("commit:abc1234");
    expect(formatAuthorityRefDisplay("file:src/app.ts")).toBe("src/app.ts");
  });
});

describe("WorkspaceTitleCache & readTaskContextRpc projectless hydration", () => {
  it("persists real workspace titles and ignores raw IDs / placeholders", async () => {
    const cache = new WorkspaceTitleCache({ root: join(root, "cache-test") });
    cache.remember("wks_fca26b16c441465b", "wks_fca26b16c441465b", "新对话");
    expect(await cache.get("wks_fca26b16c441465b")).toBeNull();

    cache.remember("wks_fca26b16c441465b", "wks_fca26b16c441465b", "调研微信项目并评估在 paseo 中的应用优势");
    await cache.flush();
    cache.dispose();

    const reloaded = new WorkspaceTitleCache({ root: join(root, "cache-test") });
    expect(await reloaded.get("wks_fca26b16c441465b")).toBe("调研微信项目并评估在 paseo 中的应用优势");
    reloaded.dispose();

    // Hot-reload safety: disposing the default singleton must evict it so a subsequent reload gets a live instance.
    const firstSingleton = getDefaultWorkspaceTitleCache({ PASEO_HOME: root });
    firstSingleton.remember("wks_reload_test_01", "热重载前标题");
    await firstSingleton.flush();
    firstSingleton.dispose();

    const secondSingleton = getDefaultWorkspaceTitleCache({ PASEO_HOME: root });
    expect(secondSingleton).not.toBe(firstSingleton);
    expect(secondSingleton.isDisposed()).toBe(false);
    secondSingleton.remember("wks_reload_test_02", "热重载后新标题");
    await secondSingleton.flush();
    expect(await secondSingleton.get("wks_reload_test_01")).toBe("热重载前标题");
    expect(await secondSingleton.get("wks_reload_test_02")).toBe("热重载后新标题");
    secondSingleton.dispose();
  });

  it("never exposes raw wks_* in readTaskContextRpc even when workspaces.list() and workspaces.ref().refresh() return null", async () => {
    const wsId = "wks_fca26b16c441465b";
    const agentId = "ag_wechat_eval_01";
    const handlers = new Map<string, (input: unknown, context: { paseo: unknown }) => Promise<unknown>>();
    const server = {
      handle: (contract: { name: string }, handler: (input: unknown, context: { paseo: unknown }) => Promise<unknown>) => {
        handlers.set(contract.name, handler);
      },
      addHook: () => () => undefined,
      registerSettings: () => ({ read: async () => ({ status: "ready", values: { archiveOnDone: false, restoreOnReopen: true } }) }),
    } as unknown as PluginServerContext;

    const cleanup = contribute(server);
    let archived = false;
    const paseo = {
      workspaces: {
        list: async () => ({ entries: [] }),
        ref: () => ({
          // Simulates real Paseo 0.22.4 plugin client where findWorkspace() returns null for projectless & archived Spaces!
          refresh: async () => null,
          setMetadata: async () => undefined,
        }),
      },
      agents: {
        list: async () => ({ entries: [] }),
        subscribe: () => () => undefined,
        ref: (id: string) => ({
          refresh: async () => id === agentId ? {
            agent: {
              id: agentId,
              workspaceId: wsId,
              title: "调研微信项目并评估在 paseo 与 omp agy 中的应用优势",
              status: "idle",
              archivedAt: archived ? "2026-12-26T04:50:00.000Z" : null,
            },
            project: null,
          } : null,
        }),
      },
      projects: { list: async () => ({ projects: [] }), subscribe: () => () => undefined },
    };

    const call = async <I extends import("zod").ZodType, O extends import("zod").ZodType>(
      contract: PluginRpcContract<I, O>,
      input: ZodInput<I>,
    ): Promise<RpcOutput<PluginRpcContract<I, O>>> => {
      const fn = handlers.get(contract.name);
      if (!fn) throw new Error(`Missing handler: ${contract.name}`);
      return contract.output.parse(await fn(contract.input.parse(input), { paseo })) as RpcOutput<PluginRpcContract<I, O>>;
    };

    try {
      const created = await call(writeBoardRpc, {
        projectId: INBOX_PROJECT_ID,
        requestId: "task-wechat-1",
        operation: {
          type: "create",
          fields: {
            kind: "task",
            title: "调研文章项目及在 Paseo/OMP/AGY 下的应用分析",
            body: "",
            status: "doing",
            priority: "normal",
            pinned: false,
            poolId: "pool:deleted-ghost-pool",
          },
        },
      });
      // Bind directly via agentId on a projectless Space whose workspaces.ref().refresh() returns null.
      await call(bindWorkspaceRpc, {
        itemId: created.itemId,
        sourceProjectId: INBOX_PROJECT_ID,
        workspaceId: wsId,
        agentId,
      });

      // Active projectless Space: title comes from hydrated agent.title, NEVER wks_fca26b16c441465b!
      const ctxActive = await call(readTaskContextRpc, { itemId: created.itemId });
      expect(ctxActive.linkedSpaces).toHaveLength(1);
      expect(ctxActive.linkedSpaces[0]?.title).toBe("调研微信项目并评估在 paseo 与 omp agy 中的应用优势");
      expect(ctxActive.linkedSpaces[0]?.title).not.toContain("wks_");
      expect(ctxActive.linkedSpaces[0]?.poolName).toBeNull();

      // Archived projectless Space: STILL preserves friendly title from archived agent / cache!
      archived = true;
      const ctxArchived = await call(readTaskContextRpc, { itemId: created.itemId });
      expect(ctxArchived.linkedSpaces[0]?.title).toBe("调研微信项目并评估在 paseo 与 omp agy 中的应用优势");
      expect(ctxArchived.linkedSpaces[0]?.title).not.toContain("wks_");
    } finally {
      if (typeof cleanup === "function") await cleanup();
    }
  });

  it("isolates fetchDaemonWorkspace under VITEST by default", async () => {
    await writeFile(join(root, "config.json"), JSON.stringify({ daemon: { listen: "127.0.0.1:65530" } }));
    expect(await fetchDaemonWorkspace("wks_fca26b16c441465b")).toBeNull();
    expect((await fetchDaemonWorkspacesByIds(["wks_fca26b16c441465b"])).size).toBe(0);
  });
});
