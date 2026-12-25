import { bindTranslator, createTranslator } from "../shared/i18n";
import zh from "../shared/locales/zh-CN.json";
import en from "../shared/locales/en.json";
import kitZh from "../shared/locales/kit/zh-CN.json";
import kitEn from "../shared/locales/kit/en.json";
import { t } from "../shared/text";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Text, View } from "react-native";
import { NotesSurface } from "../client/board";
import { SpaceCockpitPanel } from "../client/space-cockpit";
import { createNotesUiStore, defaultNotesFilters, NotesUiProvider } from "../client/store";
import { Icon, setPreviewLocale, Toasts } from "./adapter.jsx";
import { createPreviewServices, previewLang } from "./fixtures.js";
import { paseoDark, paseoLight } from "./themes.js";

// Supported URL query parameters:
//   ?lang=en|zh-CN            (alias: ?language=en|zh-CN; default follows browser locale)
//   ?view=board|prompts|designs (aliases: tasks, ideas, design, quick)
//   ?theme=light|dark         (default: dark)
//   ?viewport=desktop|phone   (alias: ?compact=1|0)
//   ?slug=…&artboardId=…&reportId=…&itemId=…&design=1
//   ?scenario=empty|many|slow|error|stale|launch-hold|launch-reject|copy-error|…
//   ?panel=1 (workspace panel)  ?chrome=0 (hide host title bar)  ?nav=0  ?live=0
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

const panel = params.get("panel") === "1";
const navigation = params.get("nav") === "0" ? undefined : {
  openAgent: input => globalThis.__notesNavigation.push({ type: "agent", ...input }),
  openWorkspace: input => globalThis.__notesNavigation.push({ type: "workspace", ...input }),
};

// ?live=0 drops the resident's live copies (agent directory, one-tap list), like an older plugin stub.
const services = params.get("live") === "0" ? undefined : createPreviewServices();
globalThis.__previewDirectory = services?.directory ?? null;

// Normalize ?view=tree|board|inbox|prompts|designs (plus legacy aliases).
const rawView = (params.get("view") ?? "").trim().toLowerCase();
let initialKind = null;
let normalizedViewParam = null;
if (rawView === "tree" || rawView === "outline") {
  normalizedViewParam = "tree";
} else if (rawView === "board" || rawView === "tasks" || rawView === "task") {
  initialKind = "task";
  normalizedViewParam = "board";
} else if (rawView === "prompts" || rawView === "prompt") {
  initialKind = "prompt";
} else if (rawView === "inbox" || rawView === "ideas" || rawView === "idea") {
  initialKind = "idea";
  normalizedViewParam = "inbox";
} else if (rawView === "designs" || rawView === "design") {
  normalizedViewParam = "design";
} else if (rawView === "quick") {
  normalizedViewParam = "quick";
}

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

const uiStore = initialKind ? createScopedStore(initialKind) : createNotesUiStore();

// Screen params come straight from the URL: ?view=designs, ?design=1&itemId=…, ?slug=…&reportId=…&artboardId=…
const screenParams = Object.fromEntries(
  ["design", "itemId", "slug", "reportId", "artboardId"]
    .filter(key => params.get(key))
    .map(key => [key, params.get(key)]),
);
if (normalizedViewParam) screenParams.view = normalizedViewParam;

const props = {
  theme,
  host: { id: "fixture-host", label: "dev-server-01" },
  layout: { compact, platform: "web" },
  navigation,
  services,
  params: screenParams,
};
const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });

/** The host's own title bar around a plugin surface (not part of the plugin). */
function HostChrome() {
  const { colors } = theme;
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 8, height: 36, paddingHorizontal: 14, borderBottomWidth: 1, borderBottomColor: colors.border, backgroundColor: colors.surface0 }}>
      <Icon name="NotebookPen" size={14} color={colors.foregroundMuted} />
      <Text numberOfLines={1} style={{ flex: 1, color: colors.foreground, fontSize: 14 }}>
        {panel ? t("boot.name") : t("boot.screenTitle")}
      </Text>
      <Icon name="X" size={16} color={colors.foregroundMuted} />
    </View>
  );
}

const framedPhone = viewportMode === "phone" && innerWidth > 460;
const previewTab = { id: "preview-tab", state: null, setTitle() {}, setModified() {}, setState() {} };
const appSurface = (
  <View style={{ flex: 1, minHeight: 0, backgroundColor: theme.colors.surface0 }}>
    {params.get("chrome") !== "0" ? <HostChrome /> : null}
    <View style={{ flex: 1, minHeight: 0 }}>
      {panel ? <SpaceCockpitPanel {...props} workspaceId={params.get("workspaceId") || "wks_agent_7c21e0"} params={{}} revision={1} tab={previewTab} openScreen={() => {}} /> : <NotesSurface {...props} />}
    </View>
  </View>
);

createRoot(document.getElementById("root")).render(
  <QueryClientProvider client={queryClient}>
    <NotesUiProvider store={uiStore}>
      {framedPhone ? (
        <View style={{ flex: 1, minHeight: 0, alignItems: "center", justifyContent: "center", padding: 16, backgroundColor: theme.colors.surface2 }}>
          <View style={{ width: 390, maxWidth: "100%", height: Math.min(844, Math.max(560, innerHeight - 32)), borderRadius: 24, borderWidth: 1, borderColor: theme.colors.border, overflow: "hidden", backgroundColor: theme.colors.surface0, boxShadow: "0 16px 48px rgba(0,0,0,0.28)" }}>
            {appSurface}
          </View>
        </View>
      ) : appSurface}
    </NotesUiProvider>
    <Toasts theme={theme} />
  </QueryClientProvider>,
);
