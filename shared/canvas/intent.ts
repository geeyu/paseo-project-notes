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

/** Builds a concise, goal-first creative launch prompt while delegating mechanics to `authoringGuide` and `design_check`. */
export function buildDesignLaunchPrompt(brief: string, intent: ResolvedDesignIntent, theme?: UiTokenTheme): string {
  const chosenTheme = theme ?? "minimal-tool";
  const useTheme = intent.archetype === "ui" || intent.focus === "spatial-flow";
  const createCall = useTheme
    ? `design_create(archetype="${intent.archetype}", theme="${chosenTheme}", bindCurrentSpace=true)`
    : `design_create(archetype="${intent.archetype}", bindCurrentSpace=true)`;

  const goal = (() => {
    switch (intent.focus) {
      case "diagram":
        // i18n-ignore
        return "请围绕下方需求画出清晰、可交互的矢量图（内联 SVG + 点击高亮与联动详情卡），按表达需要自主决定画板数量与版式，不套固定模板。";
      case "spatial-flow":
        // i18n-ignore
        return "请围绕下方需求制作支持横向分步讲解的连线白板，在 design.json 中排布画板坐标 (x, y)、connections 连线与 storyOrder 讲解顺序，页数与分支按内容自然组织。";
      case "single-api":
        // i18n-ignore
        return "请先核对目标仓既有路由与错误码约定，聚焦产出 1 张高信息密度的交互式 API Explorer 画板（真实请求/响应、错误码与边界），不硬凑多余章节。";
      case "single-er":
        // i18n-ignore
        return "请先核对目标仓既有表结构与命名规范，聚焦产出 1 张交互式 ER 关系图与 DDL/索引迁移画板，不硬凑多余章节。";
      case "full-spec":
        // i18n-ignore
        return "请先阅读目标仓真实代码与同域约定，按问题复杂度自然拆分正交的纯内容技术方案画板（不套固定模板、不硬凑 4 板，画板保持纯内容、壳体交给画布）。";
      case "motion-lab":
        // i18n-ignore
        return "请围绕下方需求制作可交互动效试验场（仅过渡 transform/opacity，时长乘 var(--dc-motion-scale, 1)，监听 dc:replay 重播并遵循 prefers-reduced-motion），按内容自然组织画板。";
      case "app-demo":
        // i18n-ignore
        return "请围绕下方需求制作连贯可体验的交互原型，优先单入口应用（app.html）呈现（拆多画板时用 data-dc-link + window.__dcState 共享状态），使用真实业务数据并覆盖核心交互态。";
      case "single-ui":
        // i18n-ignore
        return "请围绕下方需求聚焦设计 1–2 张高保真可交互画板（使用真实业务数据并覆盖关键交互态），不硬凑无关页面。";
      case "full-ui":
        // i18n-ignore
        return "请围绕下方需求按业务脉络自然组织多阶段可交互 UI 原型（核心流程优先连贯 App Shell 或通过 window.__dcState 连通跨板状态），覆盖关键交互态与双端适配。";
    }
  })();

  // i18n-ignore
  const workflow = `先调用 ${createCall} 并按返回的 authoringGuide 编写；需要人拍板的取舍用 design_mutate(op="add_decision") 登记，完成后跑通 design_check（0 错）再调用 design_transition(action="submit_review")。`;

  return `${goal}\n${workflow}\n\n${brief.trim()}`;
}
