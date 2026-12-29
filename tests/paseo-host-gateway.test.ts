import { homedir } from "node:os";
import path from "node:path";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { workspaceRoot } from "../server/canvas/workspace";
import { fetchDaemonWorkspace } from "../server/daemon-rpc";
import {
  PaseoHostGateway,
  paseoHostGateway,
  wrapPaseoHost,
} from "../server/paseo-host-gateway";
import {
  clearRuntimeConfigCache,
  createRuntimeConfig,
  DEFAULT_DAEMON_TIMEOUT_MS,
  DEFAULT_GIT_TIMEOUT_MS,
  getRuntimeConfig,
} from "../server/runtime-config";

describe("PaseoHostGateway ACL & wrapPaseoHost", () => {
  it("supports bound wrapPaseoHost(paseo) and unbound paseoHostGateway for setWorkspaceMetadataOrThrow", async () => {
    const patches: Array<{ id: string; patch: Record<string, unknown> }> = [];
    const listMock = vi.fn(async () => ({ entries: [{ id: "wks_1", name: "Alpha" }] }));
    const paseo = {
      workspaces: {
        list: listMock,
        ref: (id: string) => ({
          setMetadata: vi.fn(async (patch: Record<string, unknown>) => {
            patches.push({ id, patch });
          }),
        }),
      },
    };

    const host = wrapPaseoHost(paseo);
    expect(host).toBeInstanceOf(PaseoHostGateway);
    expect(wrapPaseoHost(host)).toBe(host);

    // Prime list cache, then verify setWorkspaceMetadataOrThrow invalidates it.
    await paseoHostGateway.listWorkspaces(paseo);
    expect(listMock).toHaveBeenCalledTimes(1);

    await host.setWorkspaceMetadataOrThrow("wks_1", { foo: "bar" });
    expect(patches).toEqual([{ id: "wks_1", patch: { foo: "bar" } }]);

    await paseoHostGateway.listWorkspaces(paseo);
    expect(listMock).toHaveBeenCalledTimes(2);

    // Unbound 3-arg call also works and falls back to workspaces.setMetadata
    const directSet = vi.fn(async () => undefined);
    await paseoHostGateway.setWorkspaceMetadataOrThrow(
      { workspaces: { setMetadata: directSet } },
      "wks_2",
      { count: 3 },
    );
    expect(directSet).toHaveBeenCalledWith("wks_2", { count: 3 });

    // Propagates both sync ref() errors and async setMetadata() rejections instead of swallowing.
    const failingRef = wrapPaseoHost({
      workspaces: {
        ref: () => {
          throw new Error("ref boom");
        },
      },
    });
    await expect(failingRef.setWorkspaceMetadataOrThrow("wks_1", { a: 1 })).rejects.toThrow("ref boom");

    const failingSet = wrapPaseoHost({
      workspaces: {
        ref: () => ({
          setMetadata: async () => {
            throw new Error("metadata rejected");
          },
        }),
      },
    });
    await expect(failingSet.setWorkspaceMetadataOrThrow("wks_1", { a: 1 })).rejects.toThrow("metadata rejected");

    const failingDirect = wrapPaseoHost({
      workspaces: {
        setMetadata: async () => {
          throw new Error("direct rejected");
        },
      },
    });
    await expect(failingDirect.setWorkspaceMetadataOrThrow("wks_1", { a: 1 })).rejects.toThrow("direct rejected");
  });

  it("resolves workspace cwd & full WorkspaceRecord across cwd/worktreePath/directory/path/projectRootPath", async () => {
    // 1. Fresh ref.refresh() wins over stale ref.current() and exposes branch/worktreePath/metadata
    const hostA = wrapPaseoHost({
      workspaces: {
        ref: (id: string) => ({
          current: () => ({ id, directory: "/stale/dir", title: "Old" }),
          refresh: async () => ({
            id,
            name: "prime-termite",
            title: "Wave 2",
            projectId: "prj_1",
            worktreePath: "/worktrees/prime-termite",
            branch: "feat/wave2",
            archivedAt: null,
            metadata: { owner: "b1" },
          }),
        }),
      },
    });
    expect(await hostA.resolveWorkspaceCwd("wks_a")).toBe("/worktrees/prime-termite");
    expect(await hostA.getWorkspaceRecord("wks_a")).toEqual({
      id: "wks_a",
      name: "prime-termite",
      title: "Wave 2",
      projectId: "prj_1",
      cwd: "/worktrees/prime-termite",
      worktreePath: "/worktrees/prime-termite",
      branch: "feat/wave2",
      archivedAt: null,
      metadata: { owner: "b1" },
    });

    // 2. Direct `path` / `cwd` / `directory` properties on ref or get() or list()
    const hostPath = wrapPaseoHost({
      workspaces: {
        get: async (id: string) => ({ id, path: "/via/get/path" }),
      },
    });
    expect(await hostPath.resolveWorkspaceCwd("wks_b")).toBe("/via/get/path");

    const hostList = wrapPaseoHost({
      workspaces: {
        list: async () => ({
          entries: [{ id: "wks_c", cwd: "/via/list/cwd", projectRootPath: "/repo/root" }],
        }),
      },
    });
    expect(await hostList.resolveWorkspaceCwd("wks_c")).toBe("/via/list/cwd");

    const hostRefDir = wrapPaseoHost({
      workspaces: {
        ref: () => ({ directory: "/via/ref/dir", refresh: async () => null }),
      },
    });
    expect(await hostRefDir.resolveWorkspaceCwd("wks_d")).toBe("/via/ref/dir");

    // 3. Empty handle returning null yields null (not a ghost record)
    const hostMissing = wrapPaseoHost({
      workspaces: {
        ref: () => ({ refresh: async () => null }),
        list: async () => ({ entries: [] }),
      },
    });
    expect(await hostMissing.getWorkspaceRecord("wks_missing", { includeDaemonFallback: false })).toBeNull();
    expect(await hostMissing.resolveWorkspaceCwd("wks_missing", { includeDaemonFallback: false })).toBeNull();
  });

  it("sends agent messages through agents.ref(id).send(...) with turn behavior & messageId and propagates errors", async () => {
    const sendSpy = vi.fn(async () => undefined);
    const paseo = {
      agents: {
        ref: (id: string) => ({ id, send: sendSpy }),
      },
    };
    const host = wrapPaseoHost(paseo);

    await host.sendAgentMessage("agt_1", "Plain message");
    expect(sendSpy).toHaveBeenNthCalledWith(1, "Plain message");

    await host.sendAgentMessage("agt_1", "Queued follow-up", {
      activeTurnBehavior: "queue",
      messageId: "msg-001",
    });
    expect(sendSpy).toHaveBeenNthCalledWith(2, "Queued follow-up", {
      activeTurnBehavior: "queue",
      messageId: "msg-001",
    });

    await paseoHostGateway.sendAgentMessage(paseo, "agt_1", "Steer now", { activeTurnBehavior: "steer" });
    expect(sendSpy).toHaveBeenNthCalledWith(3, "Steer now", { activeTurnBehavior: "steer" });

    // Rejects when send fails or host lacks send capability
    const brokenHost = wrapPaseoHost({
      agents: {
        ref: () => ({
          send: async () => {
            throw new Error("transport closed");
          },
        }),
      },
    });
    await expect(brokenHost.sendAgentMessage("agt_1", "hi")).rejects.toThrow("transport closed");
    await expect(wrapPaseoHost({}).sendAgentMessage("agt_1", "hi")).rejects.toThrow(/does not expose agents API/);
    await expect(host.sendAgentMessage("   ", "hi")).rejects.toThrow(/agentId is required/);
  });

  it("lists agents by workspace and guards against mocks that ignore filter.workspaceId", async () => {
    const paseo = {
      agents: {
        list: vi.fn(async () => ({
          entries: [
            {
              agent: {
                id: "agt_1",
                workspaceId: "wks_target",
                status: "running",
                provider: "antigravity",
                name: "worker-1",
                title: "Implement Wave 2",
                labels: { "paseo.role": "worker" },
                archivedAt: null,
                updatedAt: "2026-12-29T14:00:00.000Z",
              },
            },
            {
              agent: {
                id: "agt_other",
                workspaceId: "wks_other",
                status: "idle",
                provider: "codex",
                title: "Other Space",
                archivedAt: null,
              },
            },
          ],
        })),
      },
    };

    const host = wrapPaseoHost(paseo);
    const list = await host.listAgentsByWorkspace("wks_target");
    expect(list).toEqual([
      {
        id: "agt_1",
        status: "running",
        provider: "antigravity",
        name: "worker-1",
        title: "Implement Wave 2",
        labels: { "paseo.role": "worker" },
        archivedAt: null,
        updatedAt: "2026-12-29T14:00:00.000Z",
      },
    ]);

    const unbound = await paseoHostGateway.listAgentsByWorkspace(paseo, "wks_target");
    expect(unbound.map((a) => a.id)).toEqual(["agt_1"]);
  });

  it("supports refreshWorkspaceDescriptor, refreshAgentByRef, readWorkspaceHandleDirectory, and canvas workspaceRoot", async () => {
    expect(paseoHostGateway.readWorkspaceHandleDirectory({ directory: "/direct/dir" })).toBe("/direct/dir");
    expect(
      paseoHostGateway.readWorkspaceHandleDirectory({ current: () => ({ workspaceDirectory: "/current/dir" }) }),
    ).toBe("/current/dir");
    expect(paseoHostGateway.readWorkspaceHandleDirectory(null)).toBeNull();

    expect(await paseoHostGateway.refreshWorkspaceDescriptor({}, "wks_none")).toEqual({
      supported: false,
      workspace: null,
    });
    expect(
      await paseoHostGateway.refreshWorkspaceDescriptor(
        { workspaces: { ref: () => ({ refresh: async () => ({ id: "wks_ok", status: "active" }) }) } },
        "wks_ok",
      ),
    ).toEqual({
      supported: true,
      workspace: { id: "wks_ok", status: "active" },
    });

    const refreshedAgent = await paseoHostGateway.refreshAgentByRef(
      {
        agents: {
          ref: (id: string) => ({
            refresh: async () => ({ agent: { id, workspaceId: "wks_1", status: "running", archivedAt: null } }),
          }),
        },
      },
      "agt_ref_1",
    );
    expect(refreshedAgent).toMatchObject({ id: "agt_ref_1", workspaceId: "wks_1", status: "running", archivedAt: null });

    const viaGet = await paseoHostGateway.refreshAgentByRef(
      {
        agents: {
          ref: (id: string) => ({
            get: async () => ({ id, workspaceId: "wks_1", status: "idle" }),
          }),
        },
      },
      "agt_get_1",
    );
    expect(viaGet).toMatchObject({ id: "agt_get_1", status: "idle" });

    // canvas workspaceRoot delegates cleanly to paseoHostGateway.resolveWorkspaceCwd
    const canvasHost = {
      workspaces: {
        ref: (id: string) => ({
          refresh: async () => ({ id, workspaceDirectory: "/srv/canvas-ws" }),
        }),
      },
    } as unknown as PluginHandlerContext["paseo"];
    expect(await workspaceRoot(canvasHost, "pn:dsn-1234")).toBe("pn:dsn-1234");
    expect(await workspaceRoot(canvasHost, "wks_canvas_acl_1")).toBe("/srv/canvas-ws");
  });
});

describe("RuntimeConfig (createRuntimeConfig & getRuntimeConfig)", () => {
  const savedHome = process.env.PASEO_HOME;
  const savedListen = process.env.PASEO_LISTEN;
  const savedDaemonTimeout = process.env.PASEO_DAEMON_TIMEOUT_MS;

  afterEach(() => {
    if (savedHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = savedHome;
    if (savedListen === undefined) delete process.env.PASEO_LISTEN;
    else process.env.PASEO_LISTEN = savedListen;
    if (savedDaemonTimeout === undefined) delete process.env.PASEO_DAEMON_TIMEOUT_MS;
    else process.env.PASEO_DAEMON_TIMEOUT_MS = savedDaemonTimeout;
    clearRuntimeConfigCache();
  });

  it("computes frozen defaults, expands ~/, parses daemonUrl and timeouts", () => {
    const cfg = createRuntimeConfig({
      PASEO_HOME: "~/custom-paseo",
      PASEO_LISTEN: "[::1]:6868",
      PASEO_DAEMON_TIMEOUT_MS: "45000",
      PASEO_GIT_TIMEOUT_MS: "3000",
      VITEST: "true",
    });

    expect(Object.isFrozen(cfg)).toBe(true);
    expect(Object.isFrozen(cfg.env)).toBe(true);
    expect(cfg.isTest).toBe(true);
    expect(cfg.paseoHome).toBe(path.resolve(path.join(homedir(), "custom-paseo")));
    expect(cfg.pluginDataRoot).toBe(path.join(cfg.paseoHome, "plugin-data", "paseo-project-notes"));
    expect(cfg.daemonUrl).toBe("ws://[::1]:6868/ws");
    expect(cfg.daemonTimeoutMs).toBe(45_000);
    expect(cfg.gitTimeoutMs).toBe(3_000);

    const defaults = createRuntimeConfig({ PASEO_LISTEN: "unix:/tmp/paseo.sock", PASEO_DAEMON_TIMEOUT_MS: "bad" });
    expect(defaults.isTest).toBe(false);
    expect(defaults.daemonUrl).toBeUndefined();
    expect(defaults.daemonTimeoutMs).toBe(DEFAULT_DAEMON_TIMEOUT_MS);
    expect(defaults.gitTimeoutMs).toBe(DEFAULT_GIT_TIMEOUT_MS);
  });

  it("caches unchanged process.env snapshots and immediately reflects env changes", async () => {
    clearRuntimeConfigCache();
    const first = getRuntimeConfig();
    const second = getRuntimeConfig();
    expect(second).toBe(first);
    expect(first.isTest).toBe(true);
    // daemon-rpc honors RuntimeConfig.isTest
    expect(await fetchDaemonWorkspace("wks_test_isolated")).toBeNull();

    process.env.PASEO_HOME = "/tmp/runtime-cfg-test-home";
    process.env.PASEO_LISTEN = "127.0.0.1:7777";
    process.env.PASEO_DAEMON_TIMEOUT_MS = "9999";

    const updated = getRuntimeConfig();
    expect(updated).not.toBe(first);
    expect(updated.paseoHome).toBe(path.resolve("/tmp/runtime-cfg-test-home"));
    expect(updated.daemonUrl).toBe("ws://127.0.0.1:7777/ws");
    expect(updated.daemonTimeoutMs).toBe(9999);
  });
});
