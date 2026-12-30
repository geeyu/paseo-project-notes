import * as paseoClient from "@getpaseo/plugin/client";
import type { PluginTranslations } from "@getpaseo/plugin/client";
import {
  boot as bootEn,
  schema as schemaEn,
  vNext as vNextEn,
} from "../shared/locales/en.json";
import {
  boot as bootZh,
  schema as schemaZh,
  vNext as vNextZh,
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
      confirmPurge: "Confirm permanent deletion",
      copied: "Copied",
      deleted: "Deleted permanently",
      detail: "{{kind}} details",
      operationFailed: "The operation did not finish. Try again.",
      purgeWarning: "\"{{title}}\" and all its revision snapshots will be deleted permanently. This cannot be undone.",
      readFailed: "Records are temporarily unavailable",
      restoredKind: "Restored to \"{{kind}}\"",
      taskNoun: "task",
      trashDetail: "Trash · {{kind}} details",
    },
    boot: bootEn,
    cockpit: {
      snapshotGoal: "Goal",
      taskCreated: "Task created",
      undoAutoSuccess: "Reverted automatic transition and locked status",
    },
    composer: {
      noteContext: "Source: note #{{id}}\n{{title}}{{body}}",
    },
    designGallery: {
      startedToast: "Design session started; follow it in the chat",
    },
    designLibrary: {
      close: "Close",
      loadFailed: "Could not load the design library: {{message}}",
      nameRequired: "Design name is required",
      noSpaceDesignBody: "Ask an agent in this session to create a design canvas, or link a task first; designs from other sessions are never mixed in.",
      noSpaceDesignTitle: "No design in this session yet",
      noTaskDesignBody: "Once the design agent draws artboards in this task's session, they open here directly; other tasks' designs are never mixed in.",
      noTaskDesignTitle: "No design for this task yet",
      openLibrary: "Open design library",
      renameDesign: "Rename",
      renamed: "Design renamed",
      renameFailed: "Could not rename",
      save: "Save",
      switchDesign: "Switch design",
    },
    designs: {
      cardActiveBaseline: "Official: {{version}}",
      cardArtboards_one: "{{count}} artboard",
      cardArtboards_other: "{{count}} artboards",
      cardDecisions: "{{count}} open decisions",
      cardWorkingVersion: "Working {{version}}",
      pillApproved: "Design confirmed {{version}}",
      pillDelivered: "Delivered",
      pillDrafting: "Design draft",
      pillImplementing: "Implementing",
      pillInReview: "Design to confirm",
      pillInReviewDecisions: "Design to confirm · {{count}} decisions",
      pillNeedsSync: "To sync {{version}}",
      pillRevising: "Revising {{version}}",
      viewCanvas: "View canvas",
    },
    detail: {
      breadcrumbsLabel: "Task hierarchy breadcrumbs",
      cancel: "Cancel",
      changeStatus: "Change status: {{status}}",
      designsTitle: "Linked designs · {{count}}",
      move: "Move to project",
      newDesign: "New design",
      noBody: "No body",
      noSubtasks: "No sub-items yet. Break work down into nested steps anytime.",
      purge: "Delete permanently",
      restore: "Restore",
      snapshotCompleted: "Done",
      snapshotNext: "Next",
      snapshotRefs: "Reference docs",
      snapshotSummaryLess: "Show less",
      snapshotVerified: "Verified",
      subtaskDoingBadge: "Doing",
      subtaskInlinePlaceholder: "Enter subtask title and press Enter…",
      subtaskInlineSubmit: "Add",
      subtaskTitle: "Subtask details",
      subtasksCollapseDone: "Hide completed subtasks",
      subtasksExpandDone: "Show {{count}} more completed",
      subtasksProgressSummary: "{{done}}/{{total}} done ({{pct}}%)",
      subtasksTitle: "Sub-items",
      trashedReadonlyHint: "This task is in the trash (read-only). Restore it to continue editing.",
    },
    detailUi: {
      copyCommit: "Copy commit {{sha}}",
      openInBoard: "Open in Board",
      openSession: "Open session",
    },
    editor: {
      body: "Body",
      title: "Title",
    },
    launchStatus: {
      sessionArchived: "Archived",
      sessionFallback: "Session",
      sessionRunning: "Running",
      sessionWaiting: "Waiting for reply",
    },
    launchUi: {
      requestFailed: "The request did not complete. Try again.",
    },
    library: {
      moveHint: "Pick a project; the tasks move under it.",
    },
    peek: {
      commitOpenDiff: "View commit {{sha}} diff",
      editTaskTitle: "Edit task",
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
      metaSeparator: "·",
      priority: "Important",
    },
    vNext: vNextEn,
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
      confirmPurge: "确认彻底删除", // i18n-ignore
      copied: "已复制", // i18n-ignore
      deleted: "已彻底删除", // i18n-ignore
      detail: "{{kind}}详情", // i18n-ignore
      operationFailed: "操作没有完成，请重试。", // i18n-ignore
      purgeWarning: "将彻底删除「{{title}}」及其全部修改快照，无法恢复。", // i18n-ignore
      readFailed: "暂时无法读取记录", // i18n-ignore
      restoredKind: "已恢复到「{{kind}}」", // i18n-ignore
      taskNoun: "任务", // i18n-ignore
      trashDetail: "回收站 · {{kind}}详情", // i18n-ignore
    },
    boot: bootZh,
    cockpit: {
      snapshotGoal: "目标", // i18n-ignore
      taskCreated: "任务已创建", // i18n-ignore
      undoAutoSuccess: "已撤回自动流转并锁定状态", // i18n-ignore
    },
    composer: {
      noteContext: "来源：记录 #{{id}}\n{{title}}{{body}}", // i18n-ignore
    },
    designGallery: {
      startedToast: "已启动设计会话，进度看这条会话", // i18n-ignore
    },
    designLibrary: {
      close: "关闭", // i18n-ignore
      loadFailed: "加载设计库失败：{{message}}", // i18n-ignore
      nameRequired: "设计名称不能为空", // i18n-ignore
      noSpaceDesignBody: "在当前会话里让 Agent 创建设计画板，或先绑定已有任务，设计稿会直接在这里打开；不会混入其他会话的设计。", // i18n-ignore
      noSpaceDesignTitle: "当前会话还没有设计", // i18n-ignore
      noTaskDesignBody: "在设计会话里让 Agent 画出画板后，会直接在这里打开；不会显示其他任务的设计。", // i18n-ignore
      noTaskDesignTitle: "这个任务还没有设计", // i18n-ignore
      openLibrary: "打开设计库", // i18n-ignore
      renameDesign: "重命名", // i18n-ignore
      renamed: "设计已重命名", // i18n-ignore
      renameFailed: "重命名失败", // i18n-ignore
      save: "保存", // i18n-ignore
      switchDesign: "切换设计", // i18n-ignore
    },
    designs: {
      cardActiveBaseline: "正式版：{{version}}", // i18n-ignore
      cardArtboards: "{{count}} 张画板", // i18n-ignore
      cardDecisions: "{{count}} 项待拍板", // i18n-ignore
      cardWorkingVersion: "工作版 {{version}}", // i18n-ignore
      pillApproved: "设计已确认 {{version}}", // i18n-ignore
      pillDelivered: "已落地", // i18n-ignore
      pillDrafting: "设计草稿", // i18n-ignore
      pillImplementing: "施工中", // i18n-ignore
      pillInReview: "设计待确认", // i18n-ignore
      pillInReviewDecisions: "设计待确认 · {{count}} 待拍板", // i18n-ignore
      pillNeedsSync: "待同步 {{version}}", // i18n-ignore
      pillRevising: "修订中 {{version}}", // i18n-ignore
      viewCanvas: "查看画布", // i18n-ignore
    },
    detail: {
      breadcrumbsLabel: "任务层级路径", // i18n-ignore
      cancel: "取消", // i18n-ignore
      changeStatus: "切换状态：{{status}}", // i18n-ignore
      designsTitle: "关联设计 · {{count}}", // i18n-ignore
      move: "移动到项目", // i18n-ignore
      newDesign: "新建设计", // i18n-ignore
      noBody: "没有正文", // i18n-ignore
      noSubtasks: "还没有子任务，可随时向下拆分执行步骤。", // i18n-ignore
      purge: "彻底删除", // i18n-ignore
      restore: "恢复", // i18n-ignore
      snapshotCompleted: "已完成", // i18n-ignore
      snapshotNext: "下一步", // i18n-ignore
      snapshotRefs: "参考文档", // i18n-ignore
      snapshotSummaryLess: "收起", // i18n-ignore
      snapshotVerified: "验证结论", // i18n-ignore
      subtaskDoingBadge: "进行中", // i18n-ignore
      subtaskInlinePlaceholder: "输入子任务标题后回车或点添加…", // i18n-ignore
      subtaskInlineSubmit: "添加", // i18n-ignore
      subtaskTitle: "子任务详情", // i18n-ignore
      subtasksCollapseDone: "收起已完成子任务", // i18n-ignore
      subtasksExpandDone: "展开其余 {{count}} 项已完成子任务", // i18n-ignore
      subtasksProgressSummary: "{{done}}/{{total}} 已完成（{{pct}}%）", // i18n-ignore
      subtasksTitle: "子任务", // i18n-ignore
      trashedReadonlyHint: "该任务在回收站中（只读），恢复后可继续编辑。", // i18n-ignore
    },
    detailUi: {
      copyCommit: "复制提交 {{sha}}", // i18n-ignore
      openInBoard: "在看板中打开", // i18n-ignore
      openSession: "进入会话", // i18n-ignore
    },
    editor: {
      body: "正文", // i18n-ignore
      title: "标题", // i18n-ignore
    },
    launchStatus: {
      sessionArchived: "已归档", // i18n-ignore
      sessionFallback: "会话", // i18n-ignore
      sessionRunning: "运行中", // i18n-ignore
      sessionWaiting: "等待回复", // i18n-ignore
    },
    launchUi: {
      requestFailed: "请求未完成，请重试。", // i18n-ignore
    },
    library: {
      moveHint: "选一个项目；移动后任务归到该项目。", // i18n-ignore
    },
    peek: {
      commitOpenDiff: "查看提交 {{sha}} 变更", // i18n-ignore
      editTaskTitle: "编辑任务", // i18n-ignore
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
      metaSeparator: "·", // i18n-ignore
      priority: "重点", // i18n-ignore
    },
    vNext: vNextZh,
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
