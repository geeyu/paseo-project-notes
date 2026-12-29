import { artboardKind, type Comment, type DesignKind, type DesignWorkflowFile, type Manifest } from "./design";
import { cssValue, effectiveValue, prune, TWEAKS_CSS, type TweakValues } from "./tweaks";

/** The agent label that gives an agent the design tools even before its workspace uses the canvas. */
export const ENABLED_LABEL = "design-canvas/enabled";

function oneLine(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/** One comment as the agent reads it: where it points, then what the user asked. */
export function formatComment(comment: Comment, manifest: Manifest | null): string {
  const { anchor } = comment;
  const artboard = manifest?.artboards.find((candidate) => candidate.id === anchor.artboardId);
  const where = artboard ? `${artboard.title} (${artboard.file})` : anchor.artboardId;
  const element = anchor.dcId ? `[data-dc-id="${anchor.dcId}"]` : anchor.path;
  const lines = [
    `#${comment.number} on ${where}`,
    `  Element: <${anchor.tag}> ${element}`,
  ];
  if (anchor.text) lines.push(`  Text: "${oneLine(anchor.text, 120)}"`);
  lines.push(`  Comment: ${comment.body.replace(/\n/g, "\n    ")}`);
  if (comment.status === "resolved" && comment.resolution) lines.push(`  Resolved: ${oneLine(comment.resolution, 200)}`);
  return lines.join("\n");
}

function formatDesignLocation(directory: string, slug: string): string {
  const dir = directory.trim().replace(/\/+$/, "");
  return dir ? `（目录：${dir}/${slug}/）` : `（slug：${slug}）`;
}

/** The message the canvas sends when the user hands over a batch of comments. */
export function commentsPrompt(slug: string, manifest: Manifest | null, comments: readonly Comment[], directory: string): string {
  const title = manifest ? `「${manifest.title}」` : `「${slug}」`;
  const location = formatDesignLocation(directory, slug);
  return [
    `请根据 Design Canvas 上的以下 ${comments.length} 条批注修订设计稿${title}${location}：`,
    "",
    comments.map((comment) => formatComment(comment, manifest)).join("\n\n"),
    "",
    `修订要求：保留既有 data-dc-id 以及所有可点击控件的 data-dc-id；沙箱禁用 localStorage 与网络请求，跨板状态统一用 window.__dcState；无固定 height 的画板保持 390px 手机单列回流且零横向溢出。完成后调用 design_mutate(op="resolve_comments") 为 "${slug}" 逐条记录简洁处理说明，并运行 design_check 清零全部错误后再回复。`,
  ].join("\n");
}

const KIND_NAMES: Record<DesignKind, string> = {
  prototype: "高保真可交互原型",
  wireframe: "低保真线框图",
  "one-pager": "单页图解或技术方案",
  slides: "演示幻灯片（一页一画板）",
  other: "设计稿",
  report: "方案报告",
};

/** The message that starts a new design; `directory` may be empty when triggered from a view without a resolved path. */
export function newDesignPrompt(brief: string, directory: string, kind?: DesignKind): string {
  const dir = directory.trim().replace(/\/+$/, "");
  const lines = [
    "请在 Paseo Design Canvas 上根据下方需求新建一份设计稿：",
    "",
    brief.trim(),
  ];
  if (kind) {
    lines.push("", `建议类型：${KIND_NAMES[kind]}（在 design_create 中设置 kind="${kind}"）。`);
  }
  if (dir) {
    lines.push("", `工作区设计根目录参考：${dir}（实际落点以 design_create 返回的 directory 为准）。`);
  }
  lines.push(
    "",
    `请先调用 design_create（根据需求选择 archetype="diagram" | "spec" | "ui"，并严格按返回的 authoringGuide 编写）。按问题本质自主决定最清晰的画板数量、版式与叙事顺序，不要套固定模板或硬凑空章节；默认产出 1 个推荐方向，仅在明确要求多方案对比时再在同一 group 下增加备选变体。`,
    "",
    `每个画板保持离线自包含与真实可交互：关键区块和可交互控件加稳定 data-dc-id、按钮必带可见文案或 aria-label；跨画板状态统一通过 window.__dcState 共享（沙箱禁用 localStorage 与网络请求）；无固定 height 的页面补齐 viewport meta 与窄屏媒体查询以支持 390px 手机单列回流（无横向溢出）。`,
    "",
    `需要人拍板的取舍用 design_mutate(op="add_decision") 登记，核验/对比报告可用 design_mutate(op="add_report") 挂载；完成后运行 design_check 清零全部错误，再调用 design_transition(action="submit_review") 提交评审。`,
  );
  return lines.join("\n");
}

/** The block appended to a launch prompt when 新建设计 supplied a requirement; empty for a blank brief. */
export function designBriefBlock(brief: string): string {
  const text = brief.trim();
  return text ? `\n\n【设计要求】\n${text}` : "";
}

/** The message that asks a task's conversation to create a fresh design from a requirement typed in the detail. */
export function taskDesignPrompt(brief: string): string {
  return [
    "请为本任务在 Design canvas 上新建一份独立设计稿并绘制，完成后提交评审。",
    "",
    `设计要求：\n${brief.trim()}`,
    "",
    "调用 pm_query(entity=\"designs\") / design_create 等设计画布工具创建并编写画板，给可批注元素加 data-dc-id；关键未决项用 design_mutate(op=\"add_decision\") 登记，完成后跑通 design_check 再调用 design_transition(action=\"submit_review\") 提交评审。",
  ].join("\n");
}

/** How one of a design's pages links onward: the pages or artboards it leads to. */
export interface HandoffLink {
  file: string;
  targets: string[];
}

export interface HandoffDesign {
  slug: string;
  /** The absolute folder holding this workspace's designs. */
  directory: string;
  manifest: Manifest | null;
  /** Why design.json could not be read; null when it is fine. */
  manifestError: string | null;
  links: readonly HandoffLink[];
  comments: readonly Comment[];
  /** The report the design was published to, when it was. */
  reportUrl?: string;
  /** The design's lifecycle file, for the confirmed baseline and settled decisions. */
  workflow?: DesignWorkflowFile | null;
  /** Optional formatted implementation-stage skill guidance resolved from workflows.json. */
  skillGuidance?: string;
}

function isTechnicalSpecDesign(manifest: Manifest | null): boolean {
  if (!manifest) return false;
  if (manifest.stages && manifest.stages.length > 0) {
    const hasScreens = manifest.stages.some((stage) => stage.kind === "screens");
    const hasTech = manifest.stages.some(
      (stage) => stage.kind === "structure" || stage.kind === "concept" || stage.kind === "flow",
    );
    if (!hasScreens && hasTech) return true;
  }
  return manifest.kind === "one-pager" || manifest.kind === "report";
}

/** The message that hands a confirmed design to the conversation implementing it in the app. */
export function handoffPrompt(input: HandoffDesign): string {
  const { slug, manifest, directory, workflow } = input;
  const title = manifest ? `"${manifest.title}"` : `"${slug}"`;
  const dir = directory.trim().replace(/\/+$/, "");
  const locationLine = dir ? `设计目录：${dir}/${slug}/` : `设计标识：${slug}`;
  const lines = [`设计稿 ${title} 已确认，请按确认稿进入开发实施。`, "", locationLine];
  if (workflow?.activeBaseline) lines.push(`确认基线：${workflow.activeBaseline}`);
  const resolved = (workflow?.decisions ?? []).filter((decision) => decision.status === "resolved");
  if (resolved.length > 0) {
    lines.push("", "已拍板决策：");
    for (const decision of resolved) {
      const option = decision.options.find((candidate) => candidate.id === decision.chosenOptionId);
      const note = decision.resolutionNote ? `（${oneLine(decision.resolutionNote, 160)}）` : "";
      lines.push(`- ${decision.title}：${option?.label ?? decision.chosenOptionId ?? "已确认"}${note}`);
    }
  }
  lines.push("", "画板：");
  if (manifest) {
    for (const artboard of manifest.artboards) {
      if (artboardKind(artboard) !== "html") continue;
      const size = artboard.height ? `${artboard.width}x${artboard.height}` : `${artboard.width} 宽，页高自适应`;
      lines.push(`- ${artboard.title}（${artboard.file}，画板 "${artboard.id}"）：${size}`);
    }
  } else lines.push(`- design.json 读取失败：${input.manifestError ?? "unknown error"}`);
  const linked = input.links.filter((link) => link.targets.length > 0);
  if (linked.length > 0) {
    lines.push("", "交互路径：");
    for (const link of linked) lines.push(`- ${link.file} → ${link.targets.join(", ")}`);
  }
  const open = input.comments.filter((comment) => comment.status !== "resolved");
  if (open.length > 0) {
    lines.push("", `待处理评论（${open.length}）：`, "", open.map((comment) => formatComment(comment, manifest)).join("\n\n"));
  }
  if (input.reportUrl) lines.push("", `设计报告（含截图）：${input.reportUrl}`);
  if (isTechnicalSpecDesign(manifest)) {
    lines.push(
      "",
      "要求（技术方案设计稿）：",
      "- 以上确认基线、已拍板决策与画板即为已签字的技术设计事实源（不再重复追问已拍板项）；按变更规模进入实施。",
      "- 严格逐字对齐画板中的接口路径、入参/出参结构、错误码、签名分隔符、时间戳单位、DDL/索引与隔离边界；不自造平行概念或未约定字段。",
      "- 落齐鉴权兜底、并发/事务不变量与跨仓真实源码边界；完成独立只读复核并跑通真实请求回归（技术方案稿无需 UI 像素还原与画板截图回贴）。",
    );
  } else {
    lines.push(
      "",
      "要求：",
      "- 以上确认基线、已拍板决策与画板即为已签字的设计事实源（不再重复追问已拍板项）；按变更规模补齐必要技术契约后进入实施。",
      "- 用代码库自己的组件、样式和数据流实现，按设计的布局、间距、字体和颜色还原。",
      "- 保留每个 data-dc-id 作为元素稳定标识，并接通交互路径；覆盖默认、悬停、聚焦、禁用、空、加载、错误、部分失败、无权限和极端内容等状态。",
      `- 每个画板实现后在对应视口截图，并调用 design_mutate（op="add_reference"，兼容旧名 design_add_reference；designId "${slug}"，source 为截图绝对路径，pairWith 为画板 id）；完成后回复改动文件、各画板实现说明和待处理评论处理说明。`,
    );
  }
  const guidance = input.skillGuidance?.trim();
  if (guidance) lines.push("", guidance);
  return lines.join("\n");
}

/** The tweaks with their current values, one per line, for the agent. */
export function formatTweaks(manifest: Manifest, values: TweakValues): string {
  const tweaks = manifest.tweaks ?? [];
  if (tweaks.length === 0) return "No tweaks declared.";
  return tweaks
    .map((tweak) => {
      const value = effectiveValue(tweak, values);
      const changed = tweak.id in values ? ` (default ${cssValue(tweak, tweak.default)})` : "";
      return `- ${tweak.id} "${tweak.label}": ${tweak.var} = ${cssValue(tweak, value)}${changed}`;
    })
    .join("\n");
}

/** Asks the agent to make the values set on the canvas the design's own, so it keeps its look without them. */
export function applyTweaksPrompt(slug: string, manifest: Manifest, values: TweakValues, directory: string): string {
  const tweaks = manifest.tweaks ?? [];
  const changed = prune(tweaks, values);
  const lines = tweaks
    .filter((tweak) => tweak.id in changed)
    .map((tweak) => `- ${tweak.id}「${tweak.label}」：${tweak.var} = ${cssValue(tweak, changed[tweak.id]!)}（原默认值 ${cssValue(tweak, tweak.default)}）`);
  const location = formatDesignLocation(directory, slug);
  return [
    `请把画布中调整好的以下参数固化到设计稿「${manifest.title}」${location}：`,
    "",
    lines.join("\n"),
    "",
    `将页面 CSS 中的对应变量更新为上述新值，并通过 design_mutate(op="set_tweaks") 同步更新各参数的默认值，使页面不依赖 ${TWEAKS_CSS} 也保持完全一致的外观，不要改动其他无关部分；完成后运行 design_check 确认无错误。`,
  ].join("\n");
}

/** Asks the agent to pick what is worth tuning in a design and expose it as tweaks. */
export function tweaksPrompt(slug: string, manifest: Manifest | null, directory: string): string {
  const title = manifest ? `「${manifest.title}」` : `「${slug}」`;
  const location = formatDesignLocation(directory, slug);
  const existing = manifest?.tweaks?.length ? `当前已有 ${manifest.tweaks.map((tweak) => tweak.id).join("、")}，请保留它们并补齐其余值得手调的参数。` : "";
  return [
    `请为设计稿${title}${location}补充 3–6 个最值得实时手调的参数（例如主强调色、间距、圆角、字号比例或布局密度）。${existing}`,
    "",
    `将对应样式抽成 :root CSS 自定义变量，调用 design_mutate(op="set_tweaks") 声明参数并保持默认值与页面 CSS 一致，同时在每个画板的 <head> 末尾引入 <link rel="stylesheet" href="${TWEAKS_CSS}">；不要改变默认状态下的视觉效果，完成后运行 design_check 确认无错误。`,
  ].join("\n");
}
