import * as paseoClient from "@getpaseo/plugin/client";
import * as paseoUi from "@getpaseo/plugin/client/ui";
import * as ReactNative from "react-native";
import { stripFileLineSuffix } from "../../shared/files";
import { tryOpenWebUrlSync } from "../platform/capabilities";

export { stripFileLineSuffix };

export type WorkspaceLayoutLike = {
  open?: (
    target: { panelId: string; params?: Readonly<Record<string, string | number | undefined>> },
    options?: { placement?: { type: "beside" | "focused" }; intent?: "reveal" | "background" },
  ) => unknown;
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
  openTaskDialog?: (itemId: string, agentId?: string, workspaceId?: string) => boolean;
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
    openTaskDialog?: (itemId: string, agentId?: string, workspaceId?: string) => boolean;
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

export interface RpcContractLike {
  readonly name: string;
}

export type RpcHandlerEntry = readonly [
  contract: RpcContractLike,
  handler: (input: never) => Promise<unknown>,
];

/** Builds a unified RPC dispatcher matching contracts by object reference or name, eliminating ad-hoc `as never` casts. */
export function createRpcDispatcher<
  Caller extends (...args: never[]) => Promise<unknown> = <I, O>(
    contract: RpcContractLike,
    input: I,
  ) => Promise<O>,
>(entries: readonly RpcHandlerEntry[]): Caller {
  const byContract = new Map<RpcContractLike, (input: never) => Promise<unknown>>();
  const byName = new Map<string, (input: never) => Promise<unknown>>();
  for (const [contract, handler] of entries) {
    byContract.set(contract, handler);
    byName.set(contract.name, handler);
  }
  const dispatch = (contract: RpcContractLike, input: unknown): Promise<unknown> => {
    const handler = byContract.get(contract) ?? byName.get(contract.name);
    if (!handler) return Promise.reject(new Error(`Unsupported RPC: ${contract.name}`));
    return handler(input as never);
  };
  return dispatch as unknown as Caller;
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
      const opened = opts?.workspaceId
        ? openDialog(itemId, opts?.agentId ?? undefined, opts.workspaceId)
        : openDialog(itemId, opts?.agentId ?? undefined);
      if (opened) return;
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

const DESIGN_REF_PATH_RE = /^(?:design:|pn:(?:key|snap):)?(?:note-[0-9a-f-]{8,}|(?:dsn|ws)-[0-9a-f]{6,})\/[^\s]+$/i;
const URI_SCHEME_RE = /^[a-z][a-z0-9+.-]*:/i;
const WINDOWS_DRIVE_RE = /^[a-z]:[\\/]/i;

/** Returns true when a snapshot authorityRef looks like a repository or local filesystem path. */
export function isLocalPathRef(ref: string): boolean {
  const trimmed = ref.trim();
  if (!trimmed) return false;
  if (/^file:/i.test(trimmed)) {
    const rest = stripFileLineSuffix(trimmed.replace(/^file:(?:\/\/(?:localhost)?)?/i, "").trim());
    return Boolean(rest);
  }
  const withoutLine = stripFileLineSuffix(trimmed);
  if (URI_SCHEME_RE.test(withoutLine) && !WINDOWS_DRIVE_RE.test(withoutLine)) {
    return false;
  }
  return withoutLine.includes("/") || withoutLine.includes("\\") || /\.[a-z0-9]{1,8}$/i.test(withoutLine);
}

function safeOpenExternalUrl(): ((url: string) => Promise<unknown> | void) | null {
  try {
    const fn = (paseoClient as { openExternalUrl?: (url: string) => Promise<unknown> | void }).openExternalUrl;
    return typeof fn === "function" ? fn : null;
  } catch {
    return null;
  }
}

function safeNativeOpenUrl(): ((url: string) => Promise<unknown>) | null {
  try {
    const linking = (ReactNative as { Linking?: { openURL?: (url: string) => Promise<unknown> } }).Linking;
    return typeof linking?.openURL === "function" ? url => linking.openURL!(url) : null;
  } catch {
    return null;
  }
}

function safeCopyText(): ((value: string) => Promise<unknown> | void) | null {
  try {
    const fn = (paseoUi as { copyText?: (value: string) => Promise<unknown> | void }).copyText;
    return typeof fn === "function" ? fn : null;
  } catch {
    return null;
  }
}

export interface AuthorityDesignCandidate {
  key?: string | null;
  slug?: string | null;
  title?: string | null;
  taskIds?: readonly string[];
  workspaceId?: string | null;
}

export interface ResolvedDesignAuthorityRef {
  key: string | null;
  slug: string;
  raw: string;
  matched?: AuthorityDesignCandidate;
}

export interface ToastLike {
  show?: (message: string, options?: { variant?: "info" | "success" | "warning" | "error" }) => void;
}

export interface TaskAuthorityRefHandlers {
  designs?: readonly AuthorityDesignCandidate[];
  onOpenDesign?: (target: ResolvedDesignAuthorityRef) => void;
  wsLayout?: WorkspaceLayoutLike | null;
  host?: unknown;
  workspaceId?: string | null;
  onPreviewFile?: (path: string) => void;
  openExternalUrl?: (url: string) => Promise<unknown> | void;
  copyText?: (value: string) => Promise<unknown> | void;
  toast?: ToastLike | null;
  copiedMessage?: string | ((value: string) => string);
  onCopied?: (value: string) => void;
  onCopyError?: (error: unknown, value: string) => void;
}

export type AuthorityRefOpenResult = "design" | "external" | "file-panel" | "file-preview" | "copied" | "noop";

function resolveDesignAuthorityRef(
  trimmed: string,
  designs: readonly AuthorityDesignCandidate[] | undefined,
): ResolvedDesignAuthorityRef | null {
  const candidates = designs ?? [];
  const explicitDesign = /^design:/i.test(trimmed) || /^pn:(?:key|snap):/i.test(trimmed) || DESIGN_REF_PATH_RE.test(trimmed);
  if (explicitDesign) {
    const rawTarget = trimmed.replace(/^design:/i, "").replace(/^pn:(?:key|snap):/i, "").trim();
    if (!rawTarget) return null;
    const slashIdx = rawTarget.indexOf("/");
    const key = slashIdx >= 0 ? rawTarget.slice(0, slashIdx).trim() || null : null;
    const slug = (slashIdx >= 0 ? rawTarget.slice(slashIdx + 1) : rawTarget).replace(/\/+$/, "").trim();
    if (!slug) return null;
    const matched = candidates.find(entry => {
      if (key && entry.key === key && entry.slug === slug) return true;
      if (!key && entry.slug === slug) return true;
      return Boolean(entry.key && entry.slug && `${entry.key}/${entry.slug}` === rawTarget);
    }) ?? candidates.find(entry => entry.slug === slug);
    return {
      key: matched?.key ?? key,
      slug: matched?.slug ?? slug,
      raw: trimmed,
      ...(matched ? { matched } : {}),
    };
  }
  if (candidates.length > 0) {
    const matched = candidates.find(entry =>
      (entry.key && entry.slug && `${entry.key}/${entry.slug}` === trimmed)
      || (entry.slug && entry.slug === trimmed),
    );
    if (matched && matched.slug) {
      return {
        key: matched.key ?? null,
        slug: matched.slug,
        raw: trimmed,
        matched,
      };
    }
  }
  return null;
}

function normalizeLocalFileRef(trimmed: string): string | null {
  if (/^file:\/\//i.test(trimmed)) {
    const raw = trimmed.replace(/^file:\/\/(?:localhost)?/i, "");
    try {
      const decoded = stripFileLineSuffix(decodeURIComponent(raw));
      return decoded || null;
    } catch {
      const cleaned = stripFileLineSuffix(raw);
      return cleaned || null;
    }
  }
  if (/^file:/i.test(trimmed)) {
    const stripped = stripFileLineSuffix(trimmed.slice("file:".length));
    return stripped || null;
  }
  return isLocalPathRef(trimmed) ? stripFileLineSuffix(trimmed) : null;
}

function fallbackCopy(
  value: string,
  opts: {
    copyText?: (value: string) => Promise<unknown> | void;
    toast?: ToastLike | null;
    copiedMessage?: string | ((value: string) => string);
    onCopied?: (value: string) => void;
    onCopyError?: (error: unknown, value: string) => void;
  },
): "copied" | "noop" {
  const copyFn = opts.copyText ?? safeCopyText();
  if (typeof copyFn !== "function") return "noop";
  void Promise.resolve(copyFn(value)).then(() => {
    opts.onCopied?.(value);
    const msg = typeof opts.copiedMessage === "function"
      ? opts.copiedMessage(value)
      : (opts.copiedMessage ?? value);
    opts.toast?.show?.(msg, { variant: "info" });
  }, error => {
    opts.onCopyError?.(error, value);
  });
  return "copied";
}

/**
 * Unified router for clicking a task snapshot's `authorityRefs` entry:
 * 1. Design ref (`design:<key>/<slug>`, `design:<slug>`, or matching `designs` entry) -> opens design canvas directly.
 * 2. `https://` / `http://` external link -> opens via `openExternalUrl`, guarded `window.open`, or native `Linking.openURL`.
 * 3. Local file path -> opens Paseo `paseo/file` panel when `wsLayout` is present, else triggers built-in read-only `onPreviewFile`.
 * 4. Fallback -> copies text to clipboard and notifies via Toast.
 */
export function openTaskAuthorityRef(ref: string, handlers: TaskAuthorityRefHandlers = {}): AuthorityRefOpenResult {
  const trimmed = ref.trim();
  if (!trimmed) return "noop";

  const designRef = resolveDesignAuthorityRef(trimmed, handlers.designs);
  if (designRef && typeof handlers.onOpenDesign === "function") {
    handlers.onOpenDesign(designRef);
    return "design";
  }

  if (/^https?:\/\//i.test(trimmed)) {
    const openExternal = handlers.openExternalUrl ?? safeOpenExternalUrl();
    if (typeof openExternal === "function") {
      void Promise.resolve(openExternal(trimmed)).catch(() => undefined);
      return "external";
    }
    if (tryOpenWebUrlSync(trimmed)) {
      return "external";
    }
    const nativeOpen = safeNativeOpenUrl();
    if (nativeOpen) {
      void Promise.resolve(nativeOpen(trimmed)).catch(() => {
        fallbackCopy(trimmed, handlers);
      });
      return "external";
    }
    return fallbackCopy(trimmed, handlers);
  }

  const localPath = normalizeLocalFileRef(trimmed);
  if (localPath) {
    const layoutHost = handlers.wsLayout ? { wsLayout: handlers.wsLayout } : handlers.host;
    if (layoutHost && openFilePanel(layoutHost, localPath, handlers.workspaceId)) {
      return "file-panel";
    }
    if (typeof handlers.onPreviewFile === "function") {
      handlers.onPreviewFile(localPath);
      return "file-preview";
    }
  }

  return fallbackCopy(trimmed, handlers);
}

export interface TaskCommitDiffHandlers {
  wsLayout?: WorkspaceLayoutLike | null;
  host?: unknown;
  workspaceId?: string | null;
  copyText?: (value: string) => Promise<unknown> | void;
  toast?: ToastLike | null;
  copiedMessage?: string | ((shortSha: string, fullSha: string) => string);
  onCopied?: (shortSha: string, fullSha: string) => void;
}

export type CommitDiffOpenResult = "commit-panel" | "copied" | "noop";

/**
 * Unified router for clicking a task snapshot's commit hash:
 * opens Paseo's `paseo/commit-diff` panel when `wsLayout` is available,
 * otherwise copies the short 7-char SHA and notifies via Toast.
 */
export function openTaskCommitDiff(sha: string, handlers: TaskCommitDiffHandlers = {}): CommitDiffOpenResult {
  const trimmed = sha.trim();
  if (!trimmed) return "noop";
  const layoutHost = handlers.wsLayout ? { wsLayout: handlers.wsLayout } : handlers.host;
  if (layoutHost && openCommitDiffPanel(layoutHost, trimmed, handlers.workspaceId)) {
    return "commit-panel";
  }
  const shortSha = trimmed.slice(0, 7);
  const copyFn = handlers.copyText ?? safeCopyText();
  if (typeof copyFn !== "function") return "noop";
  void Promise.resolve(copyFn(shortSha)).then(() => {
    handlers.onCopied?.(shortSha, trimmed);
    const msg = typeof handlers.copiedMessage === "function"
      ? handlers.copiedMessage(shortSha, trimmed)
      : (handlers.copiedMessage ?? shortSha);
    handlers.toast?.show?.(msg, { variant: "info" });
  }, () => undefined);
  return "copied";
}
