import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement, type ReactNode } from "react";
import { create } from "react-test-renderer";
import { QueryClient, QueryClientProvider, environmentManager, notifyManager } from "@tanstack/react-query";
import type { PluginRpcContract } from "@getpaseo/plugin";
import { listDesigns } from "../shared/canvas/rpc";
import type { CallRpc } from "../client/design-canvas-view";

const probe = vi.hoisted(() => ({
  views: [] as Array<{ rpc?: CallRpc; entry?: { key: string; slug: string } }>,
  hostRpcContracts: [] as string[],
}));

vi.mock("react-native", () => ({
  View: "View", Text: "Text", Pressable: "Pressable", ActivityIndicator: "ActivityIndicator", Platform: { OS: "web" },
  StyleSheet: { hairlineWidth: 1 }, useWindowDimensions: () => ({ width: 1200, height: 800 }),
}));
vi.mock("@getpaseo/plugin/client/react-native", () => {
  const Modal = Object.assign(({ open, children }: { open: boolean; children: ReactNode }) => open ? children as never : null,
    { Content: ({ children }: { children: ReactNode }) => children as never });
  return { Icon: "Icon", Modal };
});
vi.mock("@getpaseo/plugin/client", () => ({
  useRpc: (contract: PluginRpcContract) => {
    probe.hostRpcContracts.push(contract.name);
    return async (input: unknown) => {
      await contract.input.parseAsync(input);
      if (contract.name === "project-notes.design-library.list") {
        return { designs: [{ key: "note-task-1", slug: "home", title: "首页", kind: "design", live: true, archived: false, artboards: [], artboardRefs: [] }] };
      }
      throw new Error(`unexpected ${contract.name}`);
    };
  },
}));
vi.mock("../client/design-canvas-view", () => ({
  DesignCanvasView: (props: { rpc?: CallRpc; entry?: { key: string; slug: string } }) => {
    probe.views.push(props);
    return createElement("CanvasView");
  },
}));

const { DesignPopover } = await import("../client/design-popover");
const theme = { colors: Object.fromEntries(["surface0", "surface1", "surface2", "border", "foreground", "foregroundMuted", "accent", "accentForeground"].map(key => [key, "#000000"])) } as never;
const props = { theme, host: { id: "host", label: "Paseo" }, layout: { compact: false, platform: "web" as const }, itemId: "task-1", close: () => undefined };

environmentManager.setIsServer(() => false);
notifyManager.setScheduler(queueMicrotask);
beforeEach(() => {
  probe.views.length = 0;
  probe.hostRpcContracts.length = 0;
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
});
async function mount(element: ReactNode) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const renderer = await act(async () => create(createElement(QueryClientProvider, { client }, element)));
  for (let i = 0; i < 20 && probe.views.length === 0; i += 1) {
    await act(async () => { await Promise.resolve(); });
  }
  return renderer;
}

describe("DesignPopover RPC routing", () => {
  it("leaves the canvas RPC to DesignCanvasView on the host path", async () => {
    await mount(createElement(DesignPopover, props));
    expect(probe.views).toHaveLength(1);
    expect(probe.views[0]!.entry?.slug).toBe("home");
    expect(probe.views[0]!.rpc).toBeUndefined();
    expect(probe.hostRpcContracts).toContain("project-notes.design-library.list");
  });

  it("forwards an externally supplied RPC caller to DesignCanvasView for canvas calls", async () => {
    const external = vi.fn(async (contract: PluginRpcContract, input: unknown) => {
      if (contract.name === "project-notes.design-library.list") {
        return { designs: [{ key: "note-task-1", slug: "home", title: "首页", kind: "design", live: true, archived: false, artboards: [], artboardRefs: [] }] };
      }
      if (contract.name === listDesigns.name) {
        await contract.input.parseAsync(input);
        return { initialized: true, version: "v1", designs: [] };
      }
      throw new Error(`unexpected ${contract.name}`);
    });
    await mount(createElement(DesignPopover, { ...props, rpc: external as unknown as CallRpc }));
    expect(probe.hostRpcContracts).toEqual([]);
    expect(probe.views).toHaveLength(1);
    expect(probe.views[0]!.rpc).toBe(external);
    const result = await probe.views[0]!.rpc!(listDesigns, { workspaceId: "pn:key:note-task-1" });
    expect(result.version).toBe("v1");
    expect(external).toHaveBeenCalledWith(listDesigns, { workspaceId: "pn:key:note-task-1" });
  });
});
