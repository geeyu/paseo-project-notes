type WorkspaceLayoutLike = {
  open?: (
    target: { panelId: string; params?: Record<string, unknown> },
    options?: { placement?: { type: "beside" | "focused" }; intent?: "reveal" | "background" },
  ) => void;
  close?: (tabId: string) => void;
  get?: () => { panes?: readonly unknown[]; tabs?: readonly { id: string; panelId: string }[] } | null;
};

type HostLike = {
  id?: unknown;
  hostId?: unknown;
  serverId?: unknown;
  host?: { id?: unknown };
  openPanel?: (input: { panelId: string; params?: Record<string, unknown> }) => void;
  openScreen?: (input: { screenId: string; params?: Record<string, string> }) => void;
  openTaskDialog?: (itemId: string, agentId?: string) => boolean;
  openCockpit?: (workspaceId: string, tab?: "space" | "global") => void;
  openDesignDialog?: (itemId: string, agentId?: string) => boolean;
  openLatestDesignDialog?: (workspaceId: string, agentId?: string, itemId?: string) => boolean;
  openWorkspace?: (workspaceId: string) => void;
  wsLayout?: WorkspaceLayoutLike | null;
  workspaceLayout?: WorkspaceLayoutLike | ((workspaceId: string) => WorkspaceLayoutLike | null) | null;
  navigation?: {
    openAgent?: (input: { agentId: string }) => void;
    openWorkspace?: (input: unknown) => void;
  };
  services?: {
    openTaskDialog?: (itemId: string, agentId?: string) => boolean;
    openCockpit?: (workspaceId: string, tab?: "space" | "global") => void;
    openDesignDialog?: (itemId: string, agentId?: string) => boolean;
    openLatestDesignDialog?: (workspaceId: string, agentId?: string, itemId?: string) => boolean;
    openWorkspace?: (workspaceId: string) => void;
  };
};

function asHost(host: unknown): HostLike | null {
  return host && typeof host === "object" ? (host as HostLike) : null;
}

function resolveLayout(host: HostLike, workspaceId?: string | null): WorkspaceLayoutLike | null {
  if (host.wsLayout && typeof host.wsLayout.open === "function") return host.wsLayout;
  const raw = host.workspaceLayout;
  if (!raw) return null;
  if (typeof raw === "function") {
    if (!workspaceId) return null;
    try {
      const resolved = raw(workspaceId);
      return resolved && typeof resolved.open === "function" ? resolved : null;
    } catch {
      return null;
    }
  }
  return typeof raw.open === "function" ? raw : null;
}

/** Resolves a stable host identifier string from any Paseo host/client/panel props object. */
export function resolveHostId(host: unknown): string {
  if (typeof host === "string" && host.trim()) return host.trim();
  const obj = asHost(host);
  if (!obj) return "default";
  for (const candidate of [obj.host?.id, obj.id, obj.hostId, obj.serverId]) {
    if (typeof candidate === "string" && candidate.trim()) return candidate.trim();
  }
  return "default";
}

/**
 * Opens a task in the centered modal (`TaskDialog`) in the active conversation when available,
 * falling back cleanly to opening the task detail centered in the full-screen workbench.
 */
export function openTaskPeek(
  host: unknown,
  itemId: string,
  opts?: {
    agentId?: string | null;
    workspaceId?: string | null;
    poolId?: string | null;
    projectId?: string | null;
    fallbackToScreen?: boolean;
  },
): void {
  const target = asHost(host);
  if (!target || !itemId) return;

  const openDialog = target.services?.openTaskDialog ?? target.openTaskDialog;
  if (typeof openDialog === "function") {
    try {
      if (openDialog(itemId, opts?.agentId ?? undefined)) return;
    } catch {
      // Fall through to full-screen workbench fallback.
    }
  }

  if (opts?.fallbackToScreen !== false && typeof target.openScreen === "function") {
    target.openScreen({
      screenId: "notes",
      params: {
        itemId,
        ...(opts?.poolId ? { pool: opts.poolId } : {}),
      },
    });
  }
}

export const openTaskModal = openTaskPeek;

/**
 * Opens the Global Workbench (`view: "spaces"`) when `tab === "global"`,
 * or the right-split Current Space panel (`project-notes`) otherwise.
 */
export function openSpaceCockpit(
  host: unknown,
  opts?: { tab?: "space" | "global"; workspaceId?: string | null; poolId?: string | null },
): void {
  const target = asHost(host);
  if (!target) return;

  if (opts?.tab === "global") {
    if (typeof target.openScreen === "function") {
      target.openScreen({
        screenId: "notes",
        params: {
          view: "spaces",
          ...(opts?.poolId ? { pool: opts.poolId } : {}),
        },
      });
      return;
    }
  }

  if (opts?.workspaceId) {
    const serviceCockpit = target.services?.openCockpit ?? target.openCockpit;
    if (typeof serviceCockpit === "function") {
      try {
        serviceCockpit(opts.workspaceId, opts.tab);
        return;
      } catch {
        // Fall through to workspaceLayout / screen fallback.
      }
    }
  }

  const layout = resolveLayout(target, opts?.workspaceId);
  if (layout?.open) {
    try {
      layout.open({ panelId: "project-notes" }, { placement: { type: "beside" } });
      return;
    } catch {
      // Fall through to openPanel / screen fallback.
    }
  }

  if (typeof target.openPanel === "function") {
    try {
      target.openPanel({
        panelId: "project-notes",
        params: {
          ...(opts?.workspaceId ? { workspaceId: opts.workspaceId } : {}),
          ...(opts?.poolId ? { poolId: opts.poolId } : {}),
        },
      });
      return;
    } catch {
      // Fall through to screen fallback.
    }
  }

  if (typeof target.openScreen === "function") {
    target.openScreen({
      screenId: "notes",
      ...(opts?.poolId ? { params: { pool: opts.poolId } } : {}),
    });
  }
}

/** Opens an interactive design canvas in-place when unambiguous, or targets the exact design in full screen. */
export function openDesignCanvas(
  host: unknown,
  designId: string,
  opts?: {
    workspaceId?: string | null;
    taskId?: string | null;
    agentId?: string | null;
    slug?: string | null;
    exact?: boolean;
  },
): void {
  const target = asHost(host);
  if (!target || !designId) return;

  const slug = opts?.slug ?? (designId.includes("/") ? designId.split("/", 2)[1] ?? "" : designId);

  if (!opts?.exact) {
    const openLatest = target.services?.openLatestDesignDialog ?? target.openLatestDesignDialog;
    if (opts?.workspaceId && typeof openLatest === "function") {
      try {
        const opened = opts.taskId !== undefined
          ? openLatest(opts.workspaceId, opts.agentId ?? undefined, opts.taskId ?? undefined)
          : opts.agentId !== undefined
            ? openLatest(opts.workspaceId, opts.agentId ?? undefined)
            : openLatest(opts.workspaceId);
        if (opened) return;
      } catch {
        // Fall through.
      }
    }
    const openByTask = target.services?.openDesignDialog ?? target.openDesignDialog;
    if (opts?.taskId && typeof openByTask === "function") {
      try {
        const opened = opts.agentId ? openByTask(opts.taskId, opts.agentId) : openByTask(opts.taskId);
        if (opened) return;
      } catch {
        // Fall through.
      }
    }
  }

  if (typeof target.openScreen === "function") {
    target.openScreen({
      screenId: "notes",
      params: {
        view: "design",
        design: designId,
        ...(slug ? { slug } : {}),
        ...(opts?.taskId ? { itemId: opts.taskId } : {}),
      },
    });
  }
}

/** Opens the standalone Prompt Library screen. */
export function openPromptScreen(
  host: unknown,
  opts?: { agentId?: string | null; query?: string | null },
): void {
  const target = asHost(host);
  if (!target || typeof target.openScreen !== "function") return;
  const params: Record<string, string> = {};
  if (opts?.agentId) params.agentId = opts.agentId;
  if (opts?.query) params.query = opts.query;
  target.openScreen({
    screenId: "prompts",
    ...(Object.keys(params).length > 0 ? { params } : {}),
  });
}

/** Navigates to a Paseo workspace (or its active agent) using capability-checked navigation APIs. */
export function openSpaceWorkspace(
  host: unknown,
  workspaceId: string,
  opts?: { agentId?: string | null; workspaceRef?: unknown },
): void {
  const target = asHost(host);
  if (!target || !workspaceId) return;

  if (opts?.agentId && typeof target.navigation?.openAgent === "function") {
    target.navigation.openAgent({ agentId: opts.agentId });
    return;
  }
  if (typeof target.navigation?.openWorkspace === "function") {
    target.navigation.openWorkspace(opts?.workspaceRef ?? { workspaceId });
    return;
  }
  const serviceWorkspace = target.services?.openWorkspace ?? target.openWorkspace;
  if (typeof serviceWorkspace === "function") {
    serviceWorkspace(workspaceId);
    return;
  }
  if (typeof target.openScreen === "function") {
    target.openScreen({ screenId: "notes" });
  }
}

/** Opens Paseo's built-in commit diff panel beside the current pane when supported. */
export function openCommitDiffPanel(host: unknown, sha: string, workspaceId?: string | null): boolean {
  const target = asHost(host);
  if (!target || !sha) return false;
  const layout = resolveLayout(target, workspaceId);
  if (!layout?.open) return false;
  try {
    layout.open({ panelId: "paseo/commit-diff", params: { sha } }, { placement: { type: "beside" } });
    return true;
  } catch {
    return false;
  }
}

/** Opens Paseo's built-in file viewer panel beside the current pane when supported. */
export function openFilePanel(host: unknown, path: string, workspaceId?: string | null): boolean {
  const target = asHost(host);
  if (!target || !path) return false;
  const layout = resolveLayout(target, workspaceId);
  if (!layout?.open) return false;
  try {
    layout.open({ panelId: "paseo/file", params: { path } }, { placement: { type: "beside" } });
    return true;
  } catch {
    return false;
  }
}
