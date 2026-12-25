import { z } from "zod";
import type { DesignArchetype } from "./design";
import type { UiTokenTheme } from "./themes";

/**
 * Granular design intent focus derived from a natural-language brief so agents automatically match
 * both the archetype (`diagram` | `spec` | `ui`) and the right board budget without boilerplate.
 */
export const designIntentFocusSchema = z.enum([
  "diagram",
  "spatial-flow",
  "single-api",
  "single-er",
  "full-spec",
  "motion-lab",
  "app-demo",
  "single-ui",
  "full-ui",
]);
export type DesignIntentFocus = z.infer<typeof designIntentFocusSchema>;

export interface ResolvedDesignIntent {
  archetype: DesignArchetype;
  focus: DesignIntentFocus;
  maxArtboards: number;
  recommendedWorkflow: "design-first" | "tech-design";
  suggestedRepoMode: "auto" | "none";
  /** True when the classifier explicitly detected strong intent signals instead of falling back. */
  confident: boolean;
}

const SPATIAL_FLOW_RE = /连线画板|无限横屏|讲解画板|故事板|分步讲解|渐进引出|思维导图|脑图|流程白板|连线白板|无限画板|多节点连线|spatial\s*flow|story\s*board|mind\s*map|node\s*graph|infinite\s*board/i;
const MOTION_RE = /动效|动画|微交互|转场|缓动|弹簧|物理动效|入场编排|骨架动效|motion\s*lab|animation|micro-?interaction|transition\s+spec|spring\s+motion/i;
const DIAGRAM_RE = /架构图|流程图|时序图|状态机|泳道图|拓扑图|链路图|关系图|结构图|调用图|画图|画个图|画一张|画张|diagram|flowchart|sequence\s*diagram|state\s*machine|topology|swimlane/i;
const FULL_SPEC_RE = /技术方案|系统设计|架构方案|整套方案|完整方案|跨服务|迁移方案|重构方案|全链路方案|系统架构与|四张画板|tech\s*spec|system\s*design|rfc/i;
const API_RE = /\bapi\b|接口设计|接口契约|设计.*接口|写.*接口|rest\b|graphql|webhook|端点|入参|出参|错误码|openapi|swagger/i;
const ER_RE = /建表|表结构|数据库设计|数据模型|er\s*模型|er\s*图|\bddl\b|schema\s*设计|索引设计|分表|迁移脚本/i;
const APP_DEMO_RE = /管理后台|运营后台|后台|控制台|工作台|仪表盘|数据看板|看板|完整\s*demo|连贯\s*demo|可体验|交互原型|全流程原型|系统界面|小程序|移动端\s*app|console|admin|dashboard|workbench|interactive\s*demo|web\s*app/i;
const FULL_UI_RE = /整站|整体改版|全站改版|多端改版|多页面|完整产品|0\s*到\s*1|0->1|0→1|redesign/i;
const SINGLE_UI_RE = /弹窗|抽屉|卡片|登录页|注册页|表单|组件|按钮|空态|加载态|筛选栏|列表页|详情页|设置页|落地页|首页|modal|drawer|card|form|login|landing|component/i;

/** Infers archetype, scope focus and board budget from a natural-language design brief. */
export function inferDesignIntent(
  brief: string,
  overrides: { archetype?: DesignArchetype; focus?: DesignIntentFocus } = {},
): ResolvedDesignIntent {
  const text = brief.trim();

  if (overrides.focus) {
    return buildIntentFromFocus(overrides.focus, overrides.archetype, true);
  }

  let focus: DesignIntentFocus;
  let confident = true;

  if (overrides.archetype === "diagram") {
    focus = SPATIAL_FLOW_RE.test(text) ? "spatial-flow" : "diagram";
  } else if (overrides.archetype === "spec") {
    if (FULL_SPEC_RE.test(text) || (API_RE.test(text) && ER_RE.test(text))) focus = "full-spec";
    else if (ER_RE.test(text)) focus = "single-er";
    else if (API_RE.test(text)) focus = "single-api";
    else focus = "full-spec";
  } else if (overrides.archetype === "ui") {
    if (MOTION_RE.test(text)) focus = "motion-lab";
    else if (SPATIAL_FLOW_RE.test(text)) focus = "spatial-flow";
    else if (APP_DEMO_RE.test(text)) focus = "app-demo";
    else if (FULL_UI_RE.test(text)) focus = "full-ui";
    else if (SINGLE_UI_RE.test(text)) focus = "single-ui";
    else focus = "app-demo";
  } else if (SPATIAL_FLOW_RE.test(text)) {
    focus = "spatial-flow";
  } else if (MOTION_RE.test(text)) {
    focus = "motion-lab";
  } else if (DIAGRAM_RE.test(text) && !FULL_SPEC_RE.test(text) && !APP_DEMO_RE.test(text)) {
    focus = "diagram";
  } else if (FULL_SPEC_RE.test(text) || (API_RE.test(text) && ER_RE.test(text))) {
    focus = "full-spec";
  } else if (API_RE.test(text) && !APP_DEMO_RE.test(text) && !SINGLE_UI_RE.test(text)) {
    focus = "single-api";
  } else if (ER_RE.test(text) && !APP_DEMO_RE.test(text) && !SINGLE_UI_RE.test(text)) {
    focus = "single-er";
  } else if (APP_DEMO_RE.test(text)) {
    focus = "app-demo";
  } else if (FULL_UI_RE.test(text)) {
    focus = "full-ui";
  } else if (SINGLE_UI_RE.test(text)) {
    focus = "single-ui";
  } else {
    focus = "app-demo";
    confident = false;
  }

  return buildIntentFromFocus(focus, overrides.archetype, confident);
}

function buildIntentFromFocus(
  focus: DesignIntentFocus,
  explicitArchetype: DesignArchetype | undefined,
  confident: boolean,
): ResolvedDesignIntent {
  switch (focus) {
    case "diagram":
      return {
        archetype: explicitArchetype ?? "diagram",
        focus,
        maxArtboards: 2,
        recommendedWorkflow: "tech-design",
        suggestedRepoMode: "none",
        confident,
      };
    case "spatial-flow":
      return {
        archetype: explicitArchetype ?? "diagram",
        focus,
        maxArtboards: 8,
        recommendedWorkflow: "tech-design",
        suggestedRepoMode: "none",
        confident,
      };
    case "single-api":
      return {
        archetype: explicitArchetype ?? "spec",
        focus,
        maxArtboards: 1,
        recommendedWorkflow: "tech-design",
        suggestedRepoMode: "auto",
        confident,
      };
    case "single-er":
      return {
        archetype: explicitArchetype ?? "spec",
        focus,
        maxArtboards: 1,
        recommendedWorkflow: "tech-design",
        suggestedRepoMode: "auto",
        confident,
      };
    case "full-spec":
      return {
        archetype: explicitArchetype ?? "spec",
        focus,
        maxArtboards: 4,
        recommendedWorkflow: "tech-design",
        suggestedRepoMode: "auto",
        confident,
      };
    case "motion-lab":
      return {
        archetype: explicitArchetype ?? "ui",
        focus,
        maxArtboards: 2,
        recommendedWorkflow: "design-first",
        suggestedRepoMode: "auto",
        confident,
      };
    case "app-demo":
      return {
        archetype: explicitArchetype ?? "ui",
        focus,
        maxArtboards: 2,
        recommendedWorkflow: "design-first",
        suggestedRepoMode: "auto",
        confident,
      };
    case "single-ui":
      return {
        archetype: explicitArchetype ?? "ui",
        focus,
        maxArtboards: 2,
        recommendedWorkflow: "design-first",
        suggestedRepoMode: "auto",
        confident,
      };
    case "full-ui":
      return {
        archetype: explicitArchetype ?? "ui",
        focus,
        maxArtboards: 6,
        recommendedWorkflow: "design-first",
        suggestedRepoMode: "auto",
        confident,
      };
  }
}

/** Builds the self-contained scope-trimmed launch directive injected into the design agent prompt. */
export function buildDesignLaunchPrompt(brief: string, intent: ResolvedDesignIntent, theme?: UiTokenTheme): string {
  const chosenTheme = theme ?? "minimal-tool";
  const directive = (() => {
    switch (intent.focus) {
      case "diagram":
        // i18n-ignore
        return "【自动判型：架构/流程图 · 轻量 1–2 板】请调用 design_create(archetype=\"diagram\", bindCurrentSpace=true) 产出 1–2 张高可读、可点击高亮节点并联动详情卡的矢量 SVG 纯内容画板（壳体归画布，严禁在顶部自造 01~06 页签导航条与冗余重播/主题按钮；SVG 必带 viewBox，节点间距 ≥48px、带标签通道 ≥80px，连线绕行不穿字压框，按钮必带文案或 aria-label），跑通 design_check 后调用 design_transition(action=\"submit_review\")：";
      case "spatial-flow":
        // i18n-ignore
        return `【自动判型：无限连线讲解画板（Spatial Flow） · 横向分步引出】请调用 design_create(archetype="diagram", theme="${chosenTheme}", bindCurrentSpace=true)，在 design.json 中为每张画板设置清晰的横向空间坐标 (x, y) 与分支连线 connections: [{ id, from, to, label, style, color }]，并填写 storyOrder 讲解顺序，保持纯内容画板（壳体归画布，严禁在顶部自造 01~06 导航条与重播/主题按钮；SVG 节点间距 ≥48px、带标签通道 ≥80px、连线绕行不穿字压框，按钮必带文案或 aria-label），使画布白板模式支持「边讲边引出下一个画框」渐进式平滑镜头聚焦与激光笔标注，跑通 design_check 后调用 design_transition(action="submit_review")：`;
      case "single-api":
        // i18n-ignore
        return "【自动判型：轻量单板 API 契约 · 1 板直出】请先对齐目标仓既有路由/分页/错误码约定，调用 design_create(archetype=\"spec\", bindCurrentSpace=true) 仅产出 1 张交互式 API Explorer 纯内容画板（接口分组、精确入参表、真实 JSON 请求/响应体、业务错误码与幂等/并发边界；禁止硬铺 4 张空板，严禁顶部自造 01~06 导航条与冗余重播/主题按钮，按钮必带文案或 aria-label），有取舍用 design_mutate(op=\"add_decision\") 登记，跑通 design_check 后调用 design_transition(action=\"submit_review\")：";
      case "single-er":
        // i18n-ignore
        return "【自动判型：轻量单板数据建模 / DDL · 1 板直出】请先核对既有表与命名规范，调用 design_create(archetype=\"spec\", bindCurrentSpace=true) 仅产出 1 张交互式 ER 图 + 逐表 DDL/索引/迁移顺序纯内容画板（禁止硬铺无关章节，严禁顶部自造 01~06 导航条与冗余重播/主题按钮；SVG 节点间距 ≥48px、带标签通道 ≥80px、连线绕行不穿字压框，按钮必带文案或 aria-label），关键取舍用 design_mutate(op=\"add_decision\") 登记，跑通 design_check 后调用 design_transition(action=\"submit_review\")：";
      case "full-spec":
        // i18n-ignore
        return "【自动判型：完整技术方案 · 最多 4 张正交画板】请先读目标仓同域实现，调用 design_create(archetype=\"spec\", bindCurrentSpace=true) 按正交纯内容画板（01 业务流程时序 / 02 系统架构与隔离边界 / 03 数据库 ER 与 DDL / 04 接口契约 API Explorer）出稿（壳体归画布，严禁在各画板顶部自造 01~06 页签导航条与冗余重播/主题按钮；SVG 节点间距 ≥48px、带标签通道 ≥80px、连线绕行不穿字压框，按钮必带文案或 aria-label），用 design_mutate(op=\"add_decision\") 登记取舍，跑通 design_check 后调用 design_transition(action=\"submit_review\")：";
      case "motion-lab":
        // i18n-ignore
        return `【自动判型：动效试验场（Motion Lab） · 1–2 板】请调用 design_create(archetype="ui", theme="${chosenTheme}", bindCurrentSpace=true) 产出可交互动效试验场画板（覆盖入场错峰编排、高频按压与图标微交互、朝向触发源且退场更快的弹层/抽屉、ResizeObserver 实测高度展开与状态切换；严禁 transition: all，仅过渡合成层 transform/opacity，时长乘 var(--dc-motion-scale, 1)，监听 dc:replay 重播并遵循 prefers-reduced-motion 降级，所有按钮必带文案或 aria-label），跑通 design_check 后调用 design_transition(action="submit_review")：`;
      case "app-demo":
        // i18n-ignore
        return `【自动判型：连贯可体验 UI Demo · App Shell 模式】请调用 design_create(archetype="ui", theme="${chosenTheme}", bindCurrentSpace=true)，优先以单入口连贯应用原型 app.html 呈现（共用顶栏/侧栏外壳 + 内存路由 + 真实业务数据 + 增删改查/筛选/弹窗/空载错态全通；若拆多画板必须通过 window.__dcState 共享跨页状态与 data-dc-link 连通；所有按钮必带文案或 aria-label），确保一键演示模式与 390px 手机回流无破版，跑通 design_check 后调用 design_transition(action="submit_review")：`;
      case "single-ui":
        // i18n-ignore
        return `【自动判型：轻量单屏/组件 UI · 1–2 板】请调用 design_create(archetype="ui", theme="${chosenTheme}", bindCurrentSpace=true) 产出 1–2 张聚焦高保真画板（内置真实数据与空/加载/错误态切换器，严禁硬造空章节，所有按钮必带文案或 aria-label），跑通 design_check 后调用 design_transition(action="submit_review")：`;
      case "full-ui":
        // i18n-ignore
        return `【自动判型：完整多阶段 UI 原型】请调用 design_create(archetype="ui", theme="${chosenTheme}", bindCurrentSpace=true) 按 stages 分章出稿（关键业务流主画板采用连贯 App Shell 或通过 window.__dcState 保持跨板状态连通，含 390px 手机回流、完整状态矩阵且按钮必带文案或 aria-label），开放决策用 design_mutate(op="add_decision") 登记，跑通 design_check 后调用 design_transition(action="submit_review")：`;
    }
  })();
  return `${directive}\n\n${brief.trim()}`;
}
