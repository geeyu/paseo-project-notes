import { afterEach, describe, expect, it, vi } from "vitest";
import { act, createElement } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { Editor } from "../client/editor";

const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

const host = vi.hoisted(() => ({ probe: vi.fn() }));
vi.mock("@getpaseo/plugin/client", () => ({ useRpc: () => host.probe }));
vi.mock("@getpaseo/plugin/client/ui", () => ({ ScrollView: "ScrollView", Icon: "Icon" }));
vi.mock("react-native", () => ({ View: "View", Text: "Text", SafeAreaView: "SafeAreaView", KeyboardAvoidingView: "KeyboardAvoidingView", Platform: { OS: "web" } }));
vi.mock("../client/kit", () => ({
  Banner: "Banner", Button: "Button", Chip: "Chip", IconButton: "IconButton", Segmented: "Segmented", Spacer: "Spacer",
  dcProps: () => ({}),
  hairline: 1,
  radius: { sm: 6, md: 8, lg: 12, full: 999 },
  fontSize: { meta: 12, small: 13, body: 14, content: 15, title: 16, heading: 18 },
  iconSize: { sm: 12, md: 14, lg: 16 },
  control: { sm: 28, md: 32, lg: 38, compactSm: 32, compactMd: 36, compactLg: 42 },
  space: { xxs: 2, xs: 4, sm: 8, md: 12, lg: 16, xl: 24, xxl: 32 },
  toneColor: () => "#20744A",
  hoverable: (state: unknown) => state,
  errorMessage: (error: unknown, fallback = "") => error instanceof Error ? error.message : fallback,
}));
vi.mock("../client/primitives/form-fields", () => ({
  FieldLabel: "FieldLabel",
  FormField: "FormField",
  MARK_HUES: {},
  WORK_TYPES: ["requirement", "bug", "chore"],
  WORK_TYPE_LABELS: { requirement: "需求", bug: "缺陷", chore: "杂项" },
  WORK_TYPE_TONES: { requirement: "accent", bug: "danger", chore: "muted" },
}));
vi.mock("../client/ui", () => ({ FieldLabel: "FieldLabel", FormField: "FormField", PickerButton: "PickerButton", ScopeMark: "ScopeMark", StatusSegmented: "StatusSegmented", KINDS: ["prompt"], KIND_LABELS: { prompt: "提示词" }, KIND_ICONS: {}, KIND_TONES: {}, MARK_HUES: {}, WORK_TYPES: ["requirement", "bug", "chore"], WORK_TYPE_LABELS: { requirement: "需求", bug: "缺陷", chore: "杂项" }, WORK_TYPE_TONES: { requirement: "accent", bug: "danger", chore: "muted" } }));
const { EditorForm } = await import("../client/editor");
let renderer: ReactTestRenderer | undefined;
afterEach(async () => { if (renderer) await act(async () => renderer!.unmount()); renderer = undefined; vi.resetAllMocks(); });
const draft: Editor = { original: null, projectId: "project", fields: { kind: "prompt", title: "检查项目", body: "已有草稿", status: "todo", pinned: false, priority: "normal" } };
function props(editor = draft) {
  return { theme: { colors: {} }, editor, projects: [{ id: "project", name: "项目", path: "/example" }], projectName: "项目", busy: false, compact: false, error: null, changedElsewhere: false, onProject: vi.fn(), onCancel: vi.fn(), onSave: vi.fn(), onCopyDraft: vi.fn(), onLoadLatest: vi.fn() } as unknown as Parameters<typeof EditorForm>[0];
}
async function mount(value: Parameters<typeof EditorForm>[0]) { await act(async () => { renderer = create(createElement(QueryClientProvider, { client: queryClient }, createElement(EditorForm, value))); }); }
const button = () => renderer!.root.find(node => (node.type as unknown) === "Button" && node.props.label === "生成四段模板");
const body = () => renderer!.root.find(node => (node.type as unknown) === "FormField" && node.props.label === "正文");
describe("prompt template editing", () => {
  it("fills the template from the selected project without saving it automatically", async () => {
    host.probe.mockResolvedValue({ languages: ["TypeScript"], testCommands: ["npm run test"], notices: [] });
    const value = props(); await mount(value); await act(async () => { button().props.onPress(); });
    expect(host.probe).toHaveBeenCalledWith({ projectId: "project" });
    expect(body().props.value).toContain("npm run test");
    expect(value.onSave).not.toHaveBeenCalled();
  });
  it("preserves a newer draft when an earlier probe arrives late", async () => {
    let finish!: (value: unknown) => void; host.probe.mockReturnValue(new Promise(resolve => { finish = resolve; }));
    const value = props(); await mount(value); await act(async () => { button().props.onPress(); });
    await act(async () => { body().props.onChangeText("刚刚输入"); });
    await act(async () => { finish({ languages: [], testCommands: [], notices: [] }); });
    expect(body().props.value).toBe("刚刚输入");
    expect(renderer!.root.findAll(node => (node.type as unknown) === "Banner")[0]!.props.message).toContain("草稿已变化");
  });
  it("keeps drafts after a probe error", async () => {
    host.probe.mockRejectedValue(new Error("读取项目失败")); const value = props(); await mount(value);
    await act(async () => { button().props.onPress(); });
    expect(renderer!.root.findAll(node => (node.type as unknown) === "Banner")[0]!.props.message).toBe("读取项目失败");
    expect(renderer!.root.findAll(node => node.props.label === "生成四段模板")).toHaveLength(1);
  });
});
