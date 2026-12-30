import { beforeEach, describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import { act, create, type ReactTestInstance } from "react-test-renderer";
import type { PluginTheme } from "@getpaseo/plugin";

vi.mock("react-native", () => ({
  View: "View",
  Text: "Text",
  Pressable: "Pressable",
  TextInput: "TextInput",
  Image: "Image",
  ScrollView: "ScrollView",
  ActivityIndicator: "ActivityIndicator",
  SafeAreaView: "SafeAreaView",
  KeyboardAvoidingView: "KeyboardAvoidingView",
  Modal: "Modal",
  Platform: { OS: "web", select: (spec: Record<string, unknown>) => spec.web ?? spec.default },
  StyleSheet: { create: <T,>(styles: T) => styles, hairlineWidth: 1 },
  AppState: { currentState: "active", addEventListener: () => ({ remove() {} }) },
  useWindowDimensions: () => ({ width: 1200, height: 800, scale: 1, fontScale: 1 }),
  Linking: { openURL: vi.fn() },
  Easing: { out: (f: unknown) => f, inOut: (f: unknown) => f, quad: (x: number) => x, sin: (x: number) => x },
  AccessibilityInfo: { addEventListener: () => ({ remove() {} }), isReduceMotionEnabled: async () => false },
  Animated: { View: "AnimatedView", Value: class { constructor(public v: number) {} } },
}));

vi.mock("../client/motion", () => ({
  Ping: () => null,
  Breathe: ({ children }: { children: unknown }) => children,
  Flash: () => null,
  useChangeCount: () => 0,
}));

vi.mock("@getpaseo/plugin/client", () => ({
  openExternalUrl: vi.fn(),
}));

vi.mock("@getpaseo/plugin/client/ui", () => ({
  Icon: "Icon",
  ScrollView: "ScrollView",
  Modal: Object.assign(() => null, { Content: () => null }),
  copyText: vi.fn(),
  useToast: () => ({ show: vi.fn(), error: vi.fn() }),
}));

import {
  classifyAuthorityRef,
  extractDesignAuthorityTarget,
  isDuplicateLinkedDesignRef,
  sanitizeAuthorityRefs,
  sanitizeTaskSnapshot,
} from "../shared/authority-refs";
import { buildMergedSnapshot } from "../server/admin/board-ops/helpers";
import { mergeSnapshot } from "../server/reconciler/types";
import { normalizeFields, taskRowToBoardItem, type TaskRow } from "../server/store/schema";
import { TaskSnapshotCard, hasTaskSnapshotContent, parseAuthorityRefRow } from "../client/primitives/task-snapshot-card";
import { buildSpinoffDraft } from "../client/task-create-sheet";

beforeEach(() => {
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
});

const theme: PluginTheme = {
  colors: {
    surface0: "#ffffff",
    surface1: "#f6f8fa",
    surface2: "#eaeef2",
    border: "#d0d7de",
    foreground: "#1f2328",
    foregroundMuted: "#656d76",
    accent: "#0969da",
    accentForeground: "#ffffff",
    statusSuccess: "#1a7f37",
    statusWarning: "#9a6700",
    statusDanger: "#cf222e",
  },
} as unknown as PluginTheme;

const texts = (root: ReactTestInstance) =>
  root
    .findAll(node => (node.type as unknown) === "Text")
    .flatMap(node => node.children)
    .filter((child): child is string => typeof child === "string");

describe("authorityRefs product boundary (designs vs reference docs vs rejected code/commits)", () => {
  it("classifies designs, reference docs/specs, external/knowledge links, and rejects source code & commit noise", () => {
    // Designs
    expect(classifyAuthorityRef("design:dsn-dcac466a/can-word-admin-design")).toBe("design");
    expect(classifyAuthorityRef("dsn-fe3993fa/can-word-concept-architecture")).toBe("design");
    expect(classifyAuthorityRef("design:solo-spec")).toBe("design");

    // Links & knowledge URIs
    expect(classifyAuthorityRef("https://example.com/docs/arch.html")).toBe("link");
    expect(classifyAuthorityRef("viking://user/geeyu/memories/preferences/owner.md")).toBe("link");
    expect(classifyAuthorityRef("OpenViking:entities/matey-admin.md")).toBe("link");

    // Human-readable docs & API/schema contracts
    expect(classifyAuthorityRef("can-word-admin/00-总览.md")).toBe("doc");
    expect(classifyAuthorityRef("01-产品设计/01-教研后台取舍与路线.md")).toBe("doc");
    expect(classifyAuthorityRef("spec/ir/apis/resource_admin.yaml")).toBe("doc");
    expect(classifyAuthorityRef("spec/ir/apis/resource_admin.yaml:42")).toBe("doc");
    expect(classifyAuthorityRef("openapi.yaml")).toBe("doc");
    expect(classifyAuthorityRef("api/service.proto")).toBe("doc");
    expect(classifyAuthorityRef("docs/schema.graphql")).toBe("doc");
    expect(classifyAuthorityRef("file:///tmp/prd.pdf")).toBe("doc");

    // Rejected: source code, build configs, bare git commit strings
    for (const rejected of [
      "client/platform/overlay-portal.tsx",
      "client/kit.tsx",
      "server/adapters/rpc-board.ts",
      "server/files.ts",
      "app/main.go",
      "scripts/run.py",
      "src/lib.rs",
      "styles/app.css",
      "migrations/001.sql",
      "package.json",
      "tsconfig.json",
      "pnpm-lock.yaml",
      "docker-compose.yml",
      "Makefile",
      "matey-server d06e6c78",
      "matey-test d06e6c78-f3245d37",
      "javascript:alert(1)",
      "",
    ]) {
      expect(classifyAuthorityRef(rejected), `expected ${rejected} to be rejected`).toBe("rejected");
    }
  });

  it("deduplicates linked designs strictly by (key, slug) when both keys exist and by slug otherwise", () => {
    expect(extractDesignAuthorityTarget("design:dsn-dcac466a/can-word-admin-design")).toEqual({
      key: "dsn-dcac466a",
      slug: "can-word-admin-design",
      fullKey: "dsn-dcac466a/can-word-admin-design",
    });
    const linked = [{ key: "dsn-dcac466a", slug: "can-word-admin-design" }];
    expect(isDuplicateLinkedDesignRef("design:dsn-dcac466a/can-word-admin-design", linked)).toBe(true);
    expect(isDuplicateLinkedDesignRef("design:can-word-admin-design", linked)).toBe(true);
    // Different key sharing the same slug must NOT be suppressed.
    expect(isDuplicateLinkedDesignRef("design:dsn-99999999/can-word-admin-design", linked)).toBe(false);
    expect(isDuplicateLinkedDesignRef("design:dsn-dcac466a/other-slug", linked)).toBe(false);
  });

  it("sanitizes authorityRefs in both buildMergedSnapshot (pm_task) and mergeSnapshot (reconciler)", () => {
    const now = "2026-12-30T01:00:00.000Z";

    // pm_task write path strips source code & commits, omitting authorityRefs when empty.
    const codeOnly = buildMergedSnapshot(
      null,
      {
        goal: "修复 iOS 弹窗",
        authorityRefs: ["client/platform/overlay-portal.tsx", "server/files.ts", "matey-server d06e6c78"],
      },
      now,
      "agent",
    );
    expect(codeOnly?.authorityRefs).toBeUndefined();

    // Preserves valid docs/links while stripping code paths and healing legacy garbage.
    const mixed = buildMergedSnapshot(
      { authorityRefs: ["client/kit.tsx", "can-word-admin/00-总览.md"] },
      { authorityRefs: ["client/detail.tsx", "spec/ir/apis/resource_admin.yaml", "https://example.com/prd"] },
      now,
      "agent",
    );
    expect(mixed?.authorityRefs).toEqual(["spec/ir/apis/resource_admin.yaml", "https://example.com/prd"]);

    // Reconciler mergeSnapshot does NOT duplicate designIds into authorityRefs and strips legacy code refs.
    const reconciled = mergeSnapshot(
      { authorityRefs: ["client/board.tsx", "01-产品设计/01-教研后台取舍与路线.md"] },
      { authorityRefs: ["server/files.ts", "OpenViking:entities/matey-admin.md"] },
      { branch: "master", headCommit: "8b56890", changedFiles: 3, changedPaths: ["client/kit.tsx"], repoName: "paseo-project-notes" },
      ["dsn-dcac466a/can-word-admin-design"],
      now,
    );
    expect(reconciled?.authorityRefs).toEqual([
      "01-产品设计/01-教研后台取舍与路线.md",
      "OpenViking:entities/matey-admin.md",
    ]);
    expect(reconciled?.headCommit).toBe("8b56890");
    expect(sanitizeAuthorityRefs(["docs/a.md", "docs/a.md", "src/a.ts"]).dropped).toEqual(["src/a.ts"]);
  });

  it("TaskSnapshotCard hides legacy code/commit refs, suppresses duplicate top designs, and separates extra designs vs reference docs", async () => {
    // Snapshot containing ONLY rejected code files reports hasTaskSnapshotContent=false.
    expect(hasTaskSnapshotContent({ authorityRefs: ["client/kit.tsx", "server/files.ts"] }, "")).toBe(false);
    // Snapshot containing ONLY a duplicate of an already-linked design reports hasTaskSnapshotContent=false.
    expect(
      hasTaskSnapshotContent(
        { authorityRefs: ["design:dsn-dcac466a/can-word-admin-design"] },
        "",
        [{ key: "dsn-dcac466a", slug: "can-word-admin-design" }],
      ),
    ).toBe(false);

    let r!: ReturnType<typeof create>;
    await act(async () => {
      r = create(
        createElement(TaskSnapshotCard, {
          theme,
          autoSummary: "已完成管理后台设计与文档归档",
          linkedDesigns: [{ key: "dsn-dcac466a", slug: "can-word-admin-design" }],
          designTitles: {
            "dsn-dcac466a/can-word-admin-design": "词啃啃管理后台设计",
            "dsn-other123/extra-diagram": "跨任务架构参考图",
          },
          snapshot: {
            updatedAt: "2026-12-30T01:00:00.000Z",
            authorityRefs: [
              "design:dsn-dcac466a/can-word-admin-design",
              "design:dsn-other123/extra-diagram",
              "client/platform/overlay-portal.tsx",
              "matey-server d06e6c78",
              "can-word-admin/00-总览.md",
              "spec/ir/apis/resource_admin.yaml",
            ],
          },
          onOpenRef: () => undefined,
        }),
      );
    });

    const collapsedTexts = texts(r.root);
    // By confirmed decision d-docsplace=folded, reference docs & extra designs stay folded inside execution log on first screen.
    expect(collapsedTexts).not.toContain("词啃啃管理后台设计");
    expect(collapsedTexts).not.toContain("overlay-portal.tsx");
    expect(collapsedTexts).not.toContain("matey-server d06e6c78");
    expect(collapsedTexts).not.toContain("00-总览.md");
    expect(collapsedTexts).not.toContain("resource_admin.yaml");
    expect(collapsedTexts.join(" ")).toContain("参考文档 2");

    // Expand the execution log drawer to inspect filtered reference docs & unlinked extra designs.
    const toggleBtn = r.root.findByProps({ testID: "snapshot-log-toggle" });
    await act(async () => {
      toggleBtn.props.onPress();
    });

    const shown = texts(r.root);
    // Duplicate top design and rejected code/commit entries never appear even when expanded.
    expect(shown).not.toContain("词啃啃管理后台设计");
    expect(shown).not.toContain("overlay-portal.tsx");
    expect(shown).not.toContain("matey-server d06e6c78");
    // Unlinked extra design renders under 关联设计; docs render under 参考文档.
    expect(shown).toContain("跨任务架构参考图");
    expect(shown).toContain("00-总览.md");
    expect(shown).toContain("resource_admin.yaml");

    await act(async () => {
      r.unmount();
    });
  });

  it("enforces store-level write & read sanitization, tight design/spec edges, parseAuthorityRefRow parity, and buildSpinoffDraft dedup", () => {
    // Tightened classifier edge cases
    expect(classifyAuthorityRef("design:foo/bar.ts")).toBe("rejected");
    expect(classifyAuthorityRef("design:foo bar baz")).toBe("rejected");
    expect(classifyAuthorityRef("asyncapi.yaml")).toBe("doc");

    // Storage write choke point (`normalizeFields`) seals BoardStore.write / writeBoardRpc / restoreVersion
    const fields = normalizeFields({
      kind: "task",
      title: "测试写入清洗",
      body: "",
      status: "todo",
      priority: "normal",
      pinned: false,
      snapshot: {
        goal: "验证底层存储守卫",
        authorityRefs: ["client/kit.tsx", "server/files.ts", "docs/spec.md"],
      },
    });
    expect(fields.snapshot?.authorityRefs).toEqual(["docs/spec.md"]);
    expect(sanitizeTaskSnapshot({ authorityRefs: ["client/kit.tsx"] })?.authorityRefs).toBeUndefined();

    // Storage read choke point (`taskRowToBoardItem`) heals legacy dirty SQLite rows on read
    const now = "2026-12-30T01:00:00.000Z";
    const row: TaskRow = {
      id: "11111111-1111-4111-8111-111111111111",
      board_id: "__inbox__",
      position: 0,
      kind: "task",
      title: "存量脏数据任务",
      body: "",
      status: "done",
      work_type: "bug",
      priority: "normal",
      pinned: 0,
      due: null,
      pool_id: null,
      repo_id: null,
      parent_id: null,
      tags_json: "[]",
      locked_fields_json: "[]",
      last_actor: "agent",
      origin: "user",
      auto_summary: null,
      snapshot_json: JSON.stringify({
        updatedAt: now,
        authorityRefs: ["client/board.tsx", "matey-server d06e6c78", "can-word-admin/00-总览.md"],
      }),
      last_auto_transition_json: null,
      reconcile_cursor_json: null,
      source_json: null,
      history_keys_json: "[]",
      history_count: 0,
      revision: 1,
      created_at: now,
      updated_at: now,
      completed_at: now,
      deleted_at: null,
    };
    expect(taskRowToBoardItem(row).snapshot?.authorityRefs).toEqual(["can-word-admin/00-总览.md"]);

    // Reconciler mergeSnapshot heals legacy duplicate design refs already linked to this task
    const healed = mergeSnapshot(
      { authorityRefs: ["design:dsn-dcac466a/can-word-admin-design", "can-word-admin/00-总览.md"] },
      undefined,
      null,
      ["dsn-dcac466a/can-word-admin-design"],
      now,
    );
    expect(healed?.authorityRefs).toEqual(["can-word-admin/00-总览.md"]);

    // parseAuthorityRefRow parity for uppercase DESIGN:, pn:key:, file:///..., and :line anchors
    expect(parseAuthorityRefRow("DESIGN:solo-spec", undefined, "设计")).toMatchObject({ icon: "Palette", tone: "accent" });
    expect(parseAuthorityRefRow("pn:key:solo-spec", undefined, "设计")).toMatchObject({ icon: "Palette", tone: "accent" });
    expect(parseAuthorityRefRow("file:///tmp/prd.pdf", undefined, "设计")).toMatchObject({
      icon: "FileText",
      tone: "info",
      title: "prd.pdf",
      subtitle: "/tmp/",
    });
    expect(parseAuthorityRefRow("can-word-admin/00-总览.md:42", undefined, "设计")).toMatchObject({
      icon: "FileText",
      tone: "info",
      title: "00-总览.md",
      subtitle: "can-word-admin/",
    });

    // buildSpinoffDraft deduplicates task.designRefs out of snapshot.authorityRefs and strips code files
    const draft = buildSpinoffDraft(
      {
        title: "派生测试",
        body: "",
        workType: "requirement",
        priority: "normal",
        poolId: null,
        repoId: null,
        autoSummary: undefined,
        snapshot: {
          authorityRefs: ["design:dsn-dcac466a/can-word-admin-design", "client/kit.tsx", "docs/prd.md"],
        },
        designRefs: ["dsn-dcac466a/can-word-admin-design"],
      },
      null,
      null,
      { "dsn-dcac466a/can-word-admin-design": "词啃啃管理后台设计" },
    );
    const draftBody = draft.body ?? "";
    expect(draftBody).toContain("docs/prd.md");
    expect(draftBody).not.toContain("kit.tsx");
    expect(draftBody.match(/词啃啃管理后台设计/g)).toHaveLength(1);
  });
});
