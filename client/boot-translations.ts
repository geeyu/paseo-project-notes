import * as paseoClient from "@getpaseo/plugin/client";
import type { PluginTranslations } from "@getpaseo/plugin/client";
import {
  boot as bootEn,
  files as filesEn,
  schema as schemaEn,
} from "../shared/locales/en.json";
import {
  boot as bootZh,
  files as filesZh,
  schema as schemaZh,
} from "../shared/locales/zh-CN.json";
import {
  kitDeferred as kitDeferredEn,
  kitLazy as kitLazyEn,
  kitText as kitTextEn,
  kitTime as kitTimeEn,
  kitUi as kitUiEn,
} from "../shared/locales/kit/en.json";
import {
  kitDeferred as kitDeferredZh,
  kitLazy as kitLazyZh,
  kitText as kitTextZh,
  kitTime as kitTimeZh,
  kitUi as kitUiZh,
} from "../shared/locales/kit/zh-CN.json";

/**
 * Compact resident translation bundle for `index.client.tsx`:
 * - Small namespaces used almost completely at boot (`boot`, `files`, `schema`, `kit*`) are imported directly.
 * - Large view namespaces (`board`, `composer`, `designLibrary`, `detail`, `editor`, `launchUi`, `spacePanelUi`, `ui`)
 *   carry ONLY the exact keys referenced by the resident stub, keeping ~30 KB of board/editor copy out of boot.
 * - Parity against `shared/locales/{en,zh-CN}.json` is enforced by `tests/client-chunks.test.ts`.
 */
export const BOOT_RESOURCES = {
  en: {
    board: {
      cancel: "Cancel",
      confirmDoneAction: "Mark as done",
      confirmDoneWarning: "Mark \"{{title}}\" as done? The workflow will automatically close and archive its linked session (you can reopen it from Completed).",
      copied: "Copied",
      detail: "{{kind}} details",
      operationFailed: "The operation did not finish. Try again.",
      readFailed: "Records are temporarily unavailable",
      taskNoun: "task",
    },
    boot: bootEn,
    cockpit: {
      snapshotGoal: "Goal",
    },
    composer: {
      noteContext: "Source: note #{{id}}\n{{title}}{{body}}",
    },
    designLibrary: {
      close: "Close",
      loadFailed: "Could not load the design library: {{message}}",
      noSpaceDesignBody: "Ask an agent in this session to create a design canvas, or link a task first; designs from other sessions are never mixed in.",
      noSpaceDesignTitle: "No design in this session yet",
      noTaskDesignBody: "Once the design agent draws artboards in this task's session, they open here directly; other tasks' designs are never mixed in.",
      noTaskDesignTitle: "No design for this task yet",
      openLibrary: "Open design library",
      switchDesign: "Switch design",
    },
    detail: {
      breadcrumbsLabel: "Task hierarchy breadcrumbs",
      noBody: "No body",
      snapshotCompleted: "Done",
      snapshotCompletedCount: "{{count}} completed",
      snapshotLogHide: "Hide execution log",
      snapshotLogShow: "Show execution log",
      snapshotLogTitle: "Execution log",
      snapshotNext: "Next",
      snapshotNextMore: "+{{count}} more",
      snapshotPitfalls: "Risks & notes",
      snapshotRefs: "Linked artifacts",
      snapshotSummaryLess: "Show less",
      snapshotSummaryMore: "Show more",
      snapshotVerified: "Verified",
      snapshotVerifiedBadge: "Verified",
    },
    editor: {
      body: "Body",
      title: "Title",
    },
    files: filesEn,
    launchUi: {
      requestFailed: "The request did not complete. Try again.",
    },
    peek: {
      commitOpenDiff: "View commit {{sha}} diff",
      openFileRef: "Open file {{path}}",
      telemetryTitle: "Progress summary",
    },
    schema: schemaEn,
    status: {
      doing: "Doing",
      done: "Done",
      inbox: "Inbox",
      todo: "To do",
    },
    spacePanelUi: {
      close: "Close",
      exitFullscreen: "Exit fullscreen",
      fullscreen: "Fullscreen",
    },
    ui: {
      priority: "Important",
    },
    kitDeferred: kitDeferredEn,
    kitLazy: kitLazyEn,
    kitText: kitTextEn,
    kitTime: kitTimeEn,
    kitUi: kitUiEn,
  },
  "zh-CN": {
    board: {
      cancel: "取消", // i18n-ignore
      confirmDoneAction: "确认完成", // i18n-ignore
      confirmDoneWarning: "将「{{title}}」标记为已完成？按流程会自动结束并归档关联会话（可在「已完成」中重新打开）。", // i18n-ignore
      copied: "已复制", // i18n-ignore
      detail: "{{kind}}详情", // i18n-ignore
      operationFailed: "操作没有完成，请重试。", // i18n-ignore
      readFailed: "暂时无法读取记录", // i18n-ignore
      taskNoun: "任务", // i18n-ignore
    },
    boot: bootZh,
    cockpit: {
      snapshotGoal: "目标", // i18n-ignore
    },
    composer: {
      noteContext: "来源：记录 #{{id}}\n{{title}}{{body}}", // i18n-ignore
    },
    designLibrary: {
      close: "关闭", // i18n-ignore
      loadFailed: "加载设计库失败：{{message}}", // i18n-ignore
      noSpaceDesignBody: "在当前会话里让 Agent 创建设计画板，或先绑定已有任务，设计稿会直接在这里打开；不会混入其他会话的设计。", // i18n-ignore
      noSpaceDesignTitle: "当前会话还没有设计", // i18n-ignore
      noTaskDesignBody: "在设计会话里让 Agent 画出画板后，会直接在这里打开；不会显示其他任务的设计。", // i18n-ignore
      noTaskDesignTitle: "这个任务还没有设计", // i18n-ignore
      openLibrary: "打开设计库", // i18n-ignore
      switchDesign: "切换设计", // i18n-ignore
    },
    detail: {
      breadcrumbsLabel: "任务层级路径", // i18n-ignore
      noBody: "没有正文", // i18n-ignore
      snapshotCompleted: "已完成", // i18n-ignore
      snapshotCompletedCount: "已完成 {{count}} 项", // i18n-ignore
      snapshotLogHide: "收起执行记录", // i18n-ignore
      snapshotLogShow: "展开执行记录", // i18n-ignore
      snapshotLogTitle: "执行记录", // i18n-ignore
      snapshotNext: "下一步", // i18n-ignore
      snapshotNextMore: "+{{count}} 项后续", // i18n-ignore
      snapshotPitfalls: "风险提醒", // i18n-ignore
      snapshotRefs: "关联产物", // i18n-ignore
      snapshotSummaryLess: "收起", // i18n-ignore
      snapshotSummaryMore: "展开全文", // i18n-ignore
      snapshotVerified: "验证结论", // i18n-ignore
      snapshotVerifiedBadge: "已通过验收", // i18n-ignore
    },
    editor: {
      body: "正文", // i18n-ignore
      title: "标题", // i18n-ignore
    },
    files: filesZh,
    launchUi: {
      requestFailed: "请求未完成，请重试。", // i18n-ignore
    },
    peek: {
      commitOpenDiff: "查看提交 {{sha}} 变更", // i18n-ignore
      openFileRef: "打开文件 {{path}}", // i18n-ignore
      telemetryTitle: "进展摘要", // i18n-ignore
    },
    schema: schemaZh,
    status: {
      doing: "进行中", // i18n-ignore
      done: "已完成", // i18n-ignore
      inbox: "收集箱", // i18n-ignore
      todo: "待办", // i18n-ignore
    },
    spacePanelUi: {
      close: "关闭", // i18n-ignore
      exitFullscreen: "退出全屏", // i18n-ignore
      fullscreen: "全屏", // i18n-ignore
    },
    ui: {
      priority: "重点", // i18n-ignore
    },
    kitDeferred: kitDeferredZh,
    kitLazy: kitLazyZh,
    kitText: kitTextZh,
    kitTime: kitTimeZh,
    kitUi: kitUiZh,
  },
} as const;

export type BootResource = (typeof BOOT_RESOURCES)["en"];

/** Safe accessor for optional `@getpaseo/plugin/client` exports when unit tests partially mock the module. */
export function sdkExport<K extends keyof typeof paseoClient>(name: K): (typeof paseoClient)[K] | undefined {
  try {
    return paseoClient[name];
  } catch {
    return undefined;
  }
}

function createBootTranslations(): PluginTranslations<BootResource> | null {
  const defineSdkTranslations = sdkExport("defineTranslations");
  return typeof defineSdkTranslations === "function"
    ? defineSdkTranslations({ resources: BOOT_RESOURCES })
    : null;
}

/** Paseo 0.22 native translations for the resident stub (boot, chat footer, dialogs, kit UI/time, and lazy-loader copy). */
export const bootTranslations: PluginTranslations<BootResource> | null = /* @__PURE__ */ createBootTranslations();
