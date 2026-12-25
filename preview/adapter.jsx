// Preview stand-ins for `@getpaseo/plugin/client` and `@getpaseo/plugin/client/ui`.
// Provides Lucide icons, adaptive Modal sheet, SidebarRow, postMessage-capable HtmlFrame,
// defineTranslations / useTranslation, useRpc, useSubscription, useWorkspace, useAgent, usePaseo,
// openExternalUrl, copyText, and useToast against the in-memory fixture server. Nothing leaves the page.
import * as Lucide from "lucide-react";
import {
  Children,
  forwardRef,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { createPortal } from "react-dom";
import { FlatList, Pressable, ScrollView, Text, TextInput, View } from "react-native";
import { call, previewLang } from "./fixtures.js";

export { FlatList, ScrollView, TextInput };

// ── Preview Locale & Paseo 0.22 Translation Runtime ─────────────────────────────────────────────────────
let currentPreviewLocale = previewLang;
const localeListeners = new Set();

export function getPreviewLocale() {
  return currentPreviewLocale;
}

export function setPreviewLocale(locale) {
  const next = typeof locale === "string" && locale.toLowerCase().startsWith("zh") ? "zh-CN" : "en";
  if (next === currentPreviewLocale) return;
  currentPreviewLocale = next;
  for (const listener of localeListeners) listener();
}

function subscribeLocale(listener) {
  localeListeners.add(listener);
  return () => localeListeners.delete(listener);
}

function lookupTranslation(resource, key) {
  if (!resource || typeof resource !== "object") return undefined;
  if (typeof resource[key] === "string") return resource[key];
  let current = resource;
  for (const segment of String(key).split(".")) {
    if (!current || typeof current !== "object" || !(segment in current)) return undefined;
    current = current[segment];
  }
  return typeof current === "string" ? current : undefined;
}

function interpolate(template, params) {
  if (!params || !template.includes("{{")) return template;
  return template.replace(/\{\{\s*(\w+)\s*\}\}/g, (_, name) =>
    params[name] === undefined || params[name] === null ? "" : String(params[name]),
  );
}

export function defineTranslations(definition) {
  return { __paseoTranslations: true, resources: definition?.resources ?? {} };
}

export function useTranslation(messages) {
  const locale = useSyncExternalStore(subscribeLocale, getPreviewLocale, getPreviewLocale);
  const t = useMemo(() => {
    const resources = messages?.resources ?? {};
    const primary = resources[locale] ?? (locale.startsWith("zh") ? resources["zh-CN"] : resources.en);
    const fallback = resources.en;
    return (key, params) => {
      const raw = lookupTranslation(primary, key) ?? lookupTranslation(fallback, key);
      if (raw === undefined) return String(key);
      return interpolate(raw, params);
    };
  }, [messages, locale]);
  return { locale, t };
}

// ── HtmlFrame (forwardRef + postMessage bridge) ─────────────────────────────────────────────────────────
export const HtmlFrame = forwardRef(function HtmlFrame(
  { html, height, fill = false, active = true, scrollEnabled = true, onMessage, onLoad, testID },
  ref,
) {
  const iframeRef = useRef(null);
  const loadedRef = useRef(false);
  const queueRef = useRef([]);
  const onMessageRef = useRef(onMessage);
  onMessageRef.current = onMessage;

  useImperativeHandle(ref, () => ({
    postMessage(message) {
      const win = iframeRef.current?.contentWindow;
      if (loadedRef.current && win) {
        win.postMessage(message, "*");
      } else {
        queueRef.current.push(message);
      }
    },
  }), []);

  useEffect(() => {
    loadedRef.current = false;
    queueRef.current = [];
  }, [html]);

  useEffect(() => {
    const handleMessage = event => {
      if (!iframeRef.current || event.source !== iframeRef.current.contentWindow) return;
      onMessageRef.current?.(event.data);
    };
    window.addEventListener("message", handleMessage);
    return () => window.removeEventListener("message", handleMessage);
  }, []);

  if (!html) return null;
  if (!active) {
    return <View testID={testID} style={fill ? { flex: 1 } : { width: "100%", height: height ?? 640 }} />;
  }

  return (
    <iframe
      ref={iframeRef}
      data-testid={testID}
      title="artboard"
      srcDoc={html}
      sandbox="allow-scripts"
      scrolling={scrollEnabled ? "auto" : "no"}
      onLoad={() => {
        loadedRef.current = true;
        const win = iframeRef.current?.contentWindow;
        if (win && queueRef.current.length) {
          for (const pending of queueRef.current.splice(0)) win.postMessage(pending, "*");
        }
        onLoad?.();
      }}
      style={{
        width: "100%",
        height: fill ? "100%" : (height ?? 640),
        flex: fill ? 1 : undefined,
        border: 0,
        display: "block",
        background: "transparent",
      }}
    />
  );
});

export class PluginWorkspaceUnavailableError extends Error {
  constructor(message = "Workspace layout unavailable") {
    super(message);
    this.name = "PluginWorkspaceUnavailableError";
  }
}

// ── Icon & SidebarRow ───────────────────────────────────────────────────────────────────────────────────
export function Icon({ name, icon, size = 16, color = "currentColor" }) {
  const iconName = typeof name === "string"
    ? name
    : typeof icon === "string"
      ? icon
      : icon && typeof icon === "object" && typeof icon.name === "string"
        ? icon.name
        : null;
  if (typeof icon === "function") {
    const Custom = icon;
    return <Custom size={size} color={color} />;
  }
  if (!iconName) return null;
  const Glyph = Lucide[iconName];
  if (!Glyph || iconName === "Icon" || iconName === "createLucideIcon") {
    console.error(`Unknown Lucide icon: ${iconName}`);
    return null;
  }
  return <Glyph size={size} color={color} strokeWidth={2} style={{ flexShrink: 0, display: "block" }} aria-hidden="true" />;
}

export function SidebarRow({ id, icon, label, onPress, active = false, trailing }) {
  const colors = globalThis.__previewTheme?.colors ?? {
    surface1: "#fafafa",
    surface2: "#f4f4f5",
    foreground: "#1a1a1e",
    foregroundMuted: "#71717a",
    accent: "#20744A",
  };
  return (
    <View testID={id ? `sidebar-row-${id}` : undefined} style={{ flexDirection: "row", alignItems: "center", gap: 6, paddingHorizontal: 8, minHeight: 34, borderRadius: 8, backgroundColor: active ? colors.surface2 : "transparent" }}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={label}
        accessibilityState={{ selected: active }}
        onPress={onPress}
        style={{ flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: 8, paddingVertical: 6 }}
      >
        {icon ? <Icon icon={icon} size={15} color={active ? colors.accent : colors.foregroundMuted} /> : null}
        {label ? <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, color: colors.foreground, fontSize: 13, fontWeight: active ? "600" : "500" }}>{label}</Text> : null}
      </Pressable>
      {trailing ?? null}
    </View>
  );
}

// ── Host Hooks (useAgent, usePaseo, useRpc, useSubscription, useWorkspace, useComposers) ────────────────
export function useAgent(ref, selector) {
  const agentId = typeof ref === "string" ? ref : ref?.id;
  const live = agentId ? globalThis.__previewDirectory?.get?.(agentId) : null;
  const snapshot = live ?? { status: "idle" };
  return selector ? selector(snapshot) : snapshot;
}

const paseoApi = {
  agents: {
    ref: id => ({
      send: async (text, options) => {
        globalThis.__previewSentMessages = [...(globalThis.__previewSentMessages ?? []), { agentId: id, text, options }];
      },
      reload: async () => undefined,
    }),
    list: async () => ({ entries: [] }),
  },
  workspaces: {
    ref: id => ({
      refresh: async () => undefined,
      directory: "/workspace/projects/web-app",
      agents: {
        create: async options => {
          const created = { id: `agent_preview_${Date.now().toString(36)}`, workspaceId: id, ...options };
          globalThis.__previewCreatedAgents = [...(globalThis.__previewCreatedAgents ?? []), created];
          return created;
        },
      },
    }),
  },
};

export function usePaseo() {
  return paseoApi;
}

export function useRpc(contract) {
  return useMemo(
    () => async input => contract.output.parse(await call(contract.name, await contract.input.parseAsync(input))),
    [contract],
  );
}

const subscriptionRegistry = new Map();
globalThis.__notesSubscriptions = [];
globalThis.__emitPreviewSubscription = (name, event) => {
  const listeners = subscriptionRegistry.get(name);
  if (!listeners) return;
  for (const listener of listeners) listener(event);
};

export function useSubscription(contract, input, onEvent) {
  const [state, setState] = useState(() => ({ status: "live" }));
  const onEventRef = useRef(onEvent);
  onEventRef.current = onEvent;
  const inputRef = useRef(input);
  inputRef.current = input;
  const inputKey = useMemo(() => {
    try { return JSON.stringify(input ?? null); } catch { return ""; }
  }, [input]);

  useEffect(() => {
    if (!contract?.name) return undefined;
    let active = true;
    const targetWorkspaceId = inputRef.current && typeof inputRef.current === "object" ? inputRef.current.workspaceId : undefined;
    globalThis.__notesSubscriptions.push({ name: contract.name, input: inputRef.current ?? null });
    const handler = rawEvent => {
      if (!active) return;
      if (
        contract.name === "project-notes.watch-workspace-state"
        && targetWorkspaceId
        && targetWorkspaceId !== "*"
        && rawEvent?.workspaceId
        && rawEvent.workspaceId !== "*"
        && rawEvent.workspaceId !== targetWorkspaceId
      ) {
        return;
      }
      try {
        const parsed = contract.event ? contract.event.parse(rawEvent) : rawEvent;
        onEventRef.current?.(parsed);
      } catch (error) {
        if (active) setState({ status: "error", error: error instanceof Error ? error : new Error(String(error)) });
      }
    };
    let set = subscriptionRegistry.get(contract.name);
    if (!set) {
      set = new Set();
      subscriptionRegistry.set(contract.name, set);
    }
    set.add(handler);
    setState({ status: "live" });
    return () => {
      active = false;
      set.delete(handler);
      if (set.size === 0) subscriptionRegistry.delete(contract.name);
    };
  }, [contract, inputKey]);

  return state;
}

const fixtureWorkspace = {
  id: "wks_fixture",
  projectId: "prj_web",
  projectDisplayName: "web-app",
  cwd: "/workspace/projects/web-app",
  directory: "/workspace/projects/web-app",
  name: "web-app",
  title: "web-app",
  status: "running",
  indicator: "running",
  metadata: {},
};

export function useWorkspace(_workspaceId, select) {
  return select ? select(fixtureWorkspace) : fixtureWorkspace;
}

const EMPTY_COMPOSERS = [];
export function useComposers() {
  return EMPTY_COMPOSERS;
}

export async function openExternalUrl(url) {
  globalThis.__openedUrls = [...(globalThis.__openedUrls ?? []), url];
}

// ── Toasts ──────────────────────────────────────────────────────────────────────────────────────────────
const toastListeners = new Set();
let toasts = [];
globalThis.__notesToasts = [];

function pushToast(message, variant) {
  const toast = { id: Math.random().toString(36).slice(2), message, variant };
  globalThis.__notesToasts.push({ message, variant });
  toasts = [...toasts, toast].slice(-3);
  toastListeners.forEach(listener => listener());
  setTimeout(() => {
    toasts = toasts.filter(item => item !== toast);
    toastListeners.forEach(listener => listener());
  }, 2600);
}

const toastApi = {
  show: (message, options) => pushToast(message, options?.variant ?? "default"),
  error: message => pushToast(message, "error"),
};

export function useToast() {
  return toastApi;
}

export function Toasts({ theme }) {
  const list = useSyncExternalStore(
    listener => {
      toastListeners.add(listener);
      return () => toastListeners.delete(listener);
    },
    () => toasts,
  );
  if (!list.length) return null;
  return (
    <View style={{ pointerEvents: "none", position: "fixed", left: 0, right: 0, bottom: 24, alignItems: "center", gap: 8, zIndex: 1000 }}>
      {list.map(toast => {
        const iconName = toast.variant === "error" ? "CircleAlert" : toast.variant === "warning" ? "TriangleAlert" : "CircleCheck";
        const iconColor = toast.variant === "error" ? theme.colors.statusDanger : toast.variant === "warning" ? theme.colors.statusWarning : theme.colors.statusSuccess;
        return (
          <View key={toast.id} accessibilityRole="status" style={{ flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: 14, paddingVertical: 10, borderRadius: 10, backgroundColor: theme.colors.surface2, borderWidth: 1, borderColor: theme.colors.border, boxShadow: "0 6px 24px rgba(0,0,0,0.25)" }}>
            <Icon name={iconName} size={16} color={iconColor} />
            <Text style={{ color: theme.colors.foreground, fontSize: 14 }}>{toast.message}</Text>
          </View>
        );
      })}
    </View>
  );
}

/** Desktop preload bridge stub so the preview exposes the attach button a desktop host offers. */
globalThis.paseoDesktop ??= { webUtils: { getPathForFile: () => "" }, dialog: { open: async () => [] } };
globalThis.__clipboard = null;
globalThis.__notesCopies = [];

export async function copyText(text) {
  if (new URLSearchParams(typeof location !== "undefined" ? location.search : "").get("scenario") === "copy-error") {
    throw new Error(getPreviewLocale() === "en" ? "Clipboard unavailable" : "剪贴板不可用");
  }
  globalThis.__clipboard = text;
  globalThis.__notesCopies.push(text);
}

// ── Modal: mirrors Paseo adaptive-modal-sheet (520 px dialog on desktop, 65 % bottom sheet on phone) ───
const isCompactViewport = () => {
  if (globalThis.__previewViewport === "phone") return true;
  if (globalThis.__previewViewport === "desktop") return false;
  return globalThis.innerWidth < 720;
};

function useCompactViewport() {
  const [compact, setCompact] = useState(isCompactViewport);
  useEffect(() => {
    const resize = () => setCompact(isCompactViewport());
    addEventListener("resize", resize);
    return () => removeEventListener("resize", resize);
  }, []);
  return compact;
}

export function Modal({ title, icon, open, onOpenChange, children }) {
  const compact = useCompactViewport();
  const locale = useSyncExternalStore(subscribeLocale, getPreviewLocale, getPreviewLocale);
  const closeLabel = locale === "en" ? "Close" : "关闭";
  const dismissLabel = locale === "en" ? "Dismiss" : "收起";

  useEffect(() => {
    if (!open) return undefined;
    const key = event => {
      if (event.key === "Escape") onOpenChange(false);
    };
    document.addEventListener("keydown", key);
    return () => document.removeEventListener("keydown", key);
  }, [open, onOpenChange]);

  if (!open) return null;
  const { colors } = globalThis.__previewTheme;
  const bounded = Children.toArray(children).some(child => child?.props?.scrollable === false);

  const header = (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: 24, paddingVertical: 16, borderBottomWidth: 1, borderBottomColor: colors.surface2 }}>
      {icon ? <View style={{ alignItems: "center", justifyContent: "center" }}>{icon}</View> : null}
      <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, color: colors.foreground, fontSize: 14, fontWeight: "500" }}>{title}</Text>
      <Pressable accessibilityRole="button" accessibilityLabel={closeLabel} onPress={() => onOpenChange(false)} style={{ padding: 8, margin: -8, borderRadius: 8 }}>
        <Icon name="X" size={16} color={colors.foregroundMuted} />
      </Pressable>
    </View>
  );

  if (compact) {
    const framedPhone = globalThis.__previewViewport === "phone" && globalThis.innerWidth > 460;
    return createPortal(
      <View style={{ position: "fixed", inset: 0, zIndex: 50, ...(framedPhone ? { alignItems: "center", justifyContent: "flex-end" } : {}) }}>
        <Pressable accessibilityLabel={dismissLabel} onPress={() => onOpenChange(false)} style={{ position: "absolute", inset: 0, backgroundColor: "rgba(0,0,0,0.45)" }} />
        <View role="dialog" aria-label={title} style={{ position: "absolute", left: framedPhone ? "50%" : 0, right: framedPhone ? undefined : 0, bottom: 0, width: framedPhone ? 390 : undefined, transform: framedPhone ? [{ translateX: -195 }] : undefined, height: "65%", backgroundColor: colors.surface0, borderTopLeftRadius: 16, borderTopRightRadius: 16, overflow: "hidden" }}>
          <View style={{ alignItems: "center", paddingTop: 8, paddingBottom: 2 }}>
            <View style={{ width: 32, height: 4, borderRadius: 2, backgroundColor: "#52525b" }} />
          </View>
          {header}
          {children}
        </View>
      </View>,
      document.body,
    );
  }

  return createPortal(
    <View style={{ position: "fixed", inset: 0, zIndex: 50, backgroundColor: "rgba(0,0,0,0.55)", alignItems: "center", justifyContent: "center", padding: 24 }}>
      <Pressable accessibilityLabel={dismissLabel} onPress={() => onOpenChange(false)} style={{ position: "absolute", inset: 0 }} />
      <View role="dialog" aria-label={title} style={{ width: "100%", maxWidth: 520, maxHeight: "85%", ...(bounded ? { height: "85%" } : {}), flexShrink: 1, minHeight: 0, overflow: "hidden", backgroundColor: colors.surface1, borderRadius: 12, borderWidth: 1, borderColor: colors.surface2 }}>
        {header}
        {children}
      </View>
    </View>,
    document.body,
  );
}

Modal.Content = function Content({ children, style, contentContainerStyle, scrollable = true }) {
  const inset = [{ padding: 24, gap: 16, flexGrow: 1 }, contentContainerStyle];
  if (!scrollable) {
    return <View style={[{ flex: 1, minHeight: 0 }, style]}><View style={[inset, { flex: 1, minHeight: 0 }]}>{children}</View></View>;
  }
  return (
    <View style={[{ flexShrink: 1, minHeight: 0 }, style]}>
      <ScrollView keyboardShouldPersistTaps="handled" style={{ flexShrink: 1, minHeight: 0 }} contentContainerStyle={{ flexGrow: 1 }}>
        <View style={inset}>{children}</View>
      </ScrollView>
    </View>
  );
};
