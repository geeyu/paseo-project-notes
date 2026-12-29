import { bindTranslator, createTranslator } from "../shared/i18n";
import zh from "../shared/locales/zh-CN.json";
import en from "../shared/locales/en.json";
import kitZh from "../shared/locales/kit/zh-CN.json";
import kitEn from "../shared/locales/kit/en.json";
import { t } from "../shared/text";
import { useState } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Text, View } from "react-native";
import { NotesSurface } from "../client/board";
import { PromptScreen } from "../client/composer";
import { SpaceCockpitPanel } from "../client/space-cockpit";
import { createNotesUiStore, defaultNotesFilters, NotesUiProvider } from "../client/store";
import { createWorkbenchStore, normalizeWorkbenchView, WorkbenchStateProvider } from "../client/workbench-state";
import { Icon, setPreviewLocale, Toasts } from "./adapter.jsx";
import { createPreviewServices, previewLang } from "./fixtures.js";
import { paseoDark, paseoLight } from "./themes.js";

// Supported URL query parameters:
//   ?lang=en|zh-CN                   (alias: ?language=en|zh-CN; default follows browser locale)
//   ?surface=board|cockpit|prompts   (legacy alias: ?panel=1 for cockpit)
//   ?view=tree|board|inbox|designs|spaces (aliases: outline, tasks, ideas, design, global, cockpit, prompts)
//   ?theme=light|dark                (default: dark)
//   ?viewport=desktop|phone          (alias: ?compact=1|0)
//   ?workspaceId=wks_agent_7c21e0&tab=space|global (when surface=cockpit or panel=1)
//   ?slug=…&artboardId=…&reportId=…&itemId=…&design=1
//   ?scenario=empty|many|slow|error|stale|launch-hold|launch-reject|copy-error|…
//   ?chrome=0 (hide host title bar)  ?nav=0  ?live=0
const params = new URLSearchParams(location.search);
const language = previewLang;
setPreviewLocale(language);
bindTranslator(createTranslator(language, language === "en" ? [en, kitEn] : [zh, kitZh]));

document.documentElement.lang = language;
document.title = language === "en" ? "Project Notes · Preview" : "项目（Project Notes）· 预览";

const light = params.get("theme") === "light";
const theme = light ? paseoLight : paseoDark;
globalThis.__previewTheme = theme;
globalThis.__notesNavigation = [];
document.documentElement.style.colorScheme = light ? "light" : "dark";
document.body.style.background = theme.colors.surface0;

const rawViewport = (params.get("viewport") ?? "").trim().toLowerCase();
const viewportMode = rawViewport === "phone" || rawViewport === "desktop" ? rawViewport : null;
globalThis.__previewViewport = viewportMode;
const compact = params.has("compact")
  ? params.get("compact") === "1"
  : viewportMode === "phone"
    ? true
    : viewportMode === "desktop"
      ? false
      : innerWidth < 720;

const rawSurface = (params.get("surface") ?? "").trim().toLowerCase();
const rawView = (params.get("view") ?? "").trim().toLowerCase();

const initialSurface = rawSurface === "cockpit" || params.get("panel") === "1"
  ? "cockpit"
  : rawSurface === "prompts" || rawView === "prompts" || rawView === "prompt"
    ? "prompts"
    : "board";

const navigation = params.get("nav") === "0" ? undefined : {
  openAgent: input => globalThis.__notesNavigation.push({ type: "agent", ...input }),
  openWorkspace: input => globalThis.__notesNavigation.push({ type: "workspace", ...input }),
};

// ?live=0 drops the resident's live copies (agent directory, one-tap list), like an older plugin stub.
const services = params.get("live") === "0" ? undefined : createPreviewServices();
globalThis.__previewDirectory = services?.directory ?? null;

// Normalize ?view=tree|board|inbox|designs|spaces (plus legacy aliases).
function resolveInitialView(raw) {
  if (!raw) return null;
  if (raw === "outline") return "tree";
  if (raw === "tasks") return "board";
  if (raw === "ideas") return "inbox";
  return normalizeWorkbenchView(raw);
}

const normalizedViewParam = resolveInitialView(rawView);

function createScopedStore(kind) {
  let state = { filters: { ...defaultNotesFilters(), kind }, search: "" };
  const listeners = new Set();
  const emit = next => {
    state = next;
    for (const listener of listeners) listener();
  };
  return {
    getState: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    setFilters(patch) { emit({ ...state, filters: { ...state.filters, ...patch } }); },
    clearFilters() { emit({ ...state, filters: defaultNotesFilters() }); },
    setSearch(value) { emit({ ...state, search: value }); },
  };
}

const uiStore = rawView === "tasks" || rawView === "task" ? createScopedStore("task") : createNotesUiStore();
const workbenchStore = createWorkbenchStore(
  "fixture-host",
  normalizedViewParam ? { view: normalizedViewParam } : undefined,
);

// Screen params come straight from the URL: ?view=spaces, ?view=designs, ?itemId=…, ?slug=…&reportId=…&artboardId=…
const initialScreenParams = Object.fromEntries(
  ["design", "itemId", "slug", "reportId", "artboardId", "query", "agentId", "projectId"]
    .filter(key => params.get(key))
    .map(key => [key, params.get(key)]),
);
if (normalizedViewParam) initialScreenParams.view = normalizedViewParam;

const cockpitParams = Object.fromEntries(
  ["tab", "poolId", "workspaceId"]
    .filter(key => params.get(key))
    .map(key => [key, params.get(key)]),
);

const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
const previewTab = { id: "preview-tab", state: null, setTitle() {}, setModified() {}, setState() {} };

/** The host's own title bar around a plugin surface (not part of the plugin). */
function HostChrome({ surface }) {
  const { colors } = theme;
  const label = surface === "prompts"
    ? t("boot.promptsTitle")
    : surface === "cockpit"
      ? t("boot.name")
      : t("boot.screenTitle");
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 8, height: 36, paddingHorizontal: 14, borderBottomWidth: 1, borderBottomColor: colors.border, backgroundColor: colors.surface0 }}>
      <Icon name="NotebookPen" size={14} color={colors.foregroundMuted} />
      <Text numberOfLines={1} style={{ flex: 1, color: colors.foreground, fontSize: 14 }}>
        {label}
      </Text>
      <Icon name="X" size={16} color={colors.foregroundMuted} />
    </View>
  );
}

function PreviewApp() {
  const [surface, setSurface] = useState(initialSurface);
  const [screenParams, setScreenParams] = useState(initialScreenParams);

  const openScreen = input => {
    globalThis.__notesNavigation.push({ type: "screen", ...input });
    if (!input) return;
    if (input.screenId === "prompts") {
      setScreenParams(input.params ?? {});
      setSurface("prompts");
      return;
    }
    if (input.screenId === "notes") {
      const nextParams = input.params ?? {};
      const nextView = resolveInitialView(nextParams.view ?? "");
      if (nextView) workbenchStore.switchView(nextView);
      setScreenParams(nextParams);
      setSurface("board");
    }
  };

  const baseProps = {
    theme,
    host: { id: "fixture-host", label: "dev-server-01" },
    layout: { compact, platform: "web" },
    navigation,
    services,
    params: screenParams,
    openScreen,
  };

  const appSurface = (
    <View style={{ flex: 1, minHeight: 0, backgroundColor: theme.colors.surface0 }}>
      {params.get("chrome") !== "0" ? <HostChrome surface={surface} /> : null}
      <View style={{ flex: 1, minHeight: 0 }}>
        {surface === "cockpit" ? (
          <SpaceCockpitPanel
            {...baseProps}
            workspaceId={params.get("workspaceId") || "wks_agent_7c21e0"}
            params={cockpitParams}
            revision={1}
            tab={previewTab}
            openScreen={openScreen}
          />
        ) : surface === "prompts" ? (
          <PromptScreen {...baseProps} />
        ) : (
          <NotesSurface {...baseProps} />
        )}
      </View>
    </View>
  );

  const framedPhone = viewportMode === "phone" && innerWidth > 460;
  return framedPhone ? (
    <View style={{ flex: 1, minHeight: 0, alignItems: "center", justifyContent: "center", padding: 16, backgroundColor: theme.colors.surface2 }}>
      <View style={{ width: 390, maxWidth: "100%", height: Math.min(844, Math.max(560, innerHeight - 32)), borderRadius: 24, borderWidth: 1, borderColor: theme.colors.border, overflow: "hidden", backgroundColor: theme.colors.surface0, boxShadow: "0 16px 48px rgba(0,0,0,0.28)" }}>
        {appSurface}
      </View>
    </View>
  ) : appSurface;
}

createRoot(document.getElementById("root")).render(
  <QueryClientProvider client={queryClient}>
    <WorkbenchStateProvider store={workbenchStore}>
      <NotesUiProvider store={uiStore}>
        <PreviewApp />
      </NotesUiProvider>
    </WorkbenchStateProvider>
    <Toasts theme={theme} />
  </QueryClientProvider>,
);
