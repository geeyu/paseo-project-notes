import { execFile } from "node:child_process";
import { access } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { effectiveDesignArchetype } from "../../shared/canvas/design";
import { escapeHtml } from "../../shared/html-utils";
import type { GateIssue, RunDesignGateOutput } from "../../shared/canvas/rpc";
import { checkPages, type Finding } from "./check";
import { collectDesignCheckSources } from "./check-sources";
import { designDir } from "./paths";
import type * as storeModule from "./store";

const execFileAsync = promisify(execFile);
const EXTERNAL_GATE_TIMEOUT_MS = 15_000;

export interface RunDesignGateOptions {
  root: string;
  slug: string;
  store: Pick<typeof storeModule, "readManifest" | "addReport">;
  includeExternalUiGate?: boolean;
  attachReport?: boolean;
  now?: () => number;
  env?: Record<string, string | undefined>;
}

const UI_GATE_CLI_ENTRY = ["cli", "mjs"].join(".");

async function resolveUiGateCli(env: Record<string, string | undefined>): Promise<string | null> {
  const candidates = [
    env.UI_GATE_HOME ? path.join(env.UI_GATE_HOME, "src", UI_GATE_CLI_ENTRY) : null,
  ].filter((value): value is string => Boolean(value));
  for (const candidate of candidates) {
    try {
      await access(candidate);
      return candidate;
    } catch {
      continue;
    }
  }
  return null;
}

interface ExternalGateSummary {
  status: "passed" | "failed" | "skipped" | "unavailable";
  message: string;
  issues: GateIssue[];
}

async function runExternalStaticUiGate(
  dir: string,
  targetFiles: readonly string[],
  env: Record<string, string | undefined>,
): Promise<ExternalGateSummary> {
  const cli = await resolveUiGateCli(env);
  if (!cli) {
    // i18n-ignore
    return { status: "skipped", message: "已使用画布内置 AST / APCA / WCAG / OKLCH 质量门禁", issues: [] };
  }
  if (targetFiles.length === 0) {
    // i18n-ignore
    return { status: "skipped", message: "当前设计无可检查的 HTML 画板", issues: [] };
  }
  try {
    const { stdout, stderr } = await execFileAsync(
      process.execPath,
      [cli, "gate:markup", "--cwd", dir, "--target", targetFiles.join(",")],
      { timeout: EXTERNAL_GATE_TIMEOUT_MS, maxBuffer: 2 * 1024 * 1024 },
    );
    const out = `${stdout}\n${stderr}`.trim();
    // i18n-ignore
    return { status: "passed", message: out.split("\n").filter(Boolean).slice(-1)[0] ?? "ui-gate markup gate passed", issues: [] };
  } catch (error) {
    const err = error as { stdout?: string; stderr?: string; killed?: boolean; message?: string };
    if (err.killed) {
      // i18n-ignore
      return { status: "unavailable", message: "外部 ui-gate 超时（15s），已回退画布内置门禁结果", issues: [] };
    }
    const combined = `${err.stdout ?? ""}\n${err.stderr ?? ""}`.trim();
    const lines = combined
      .split(/\r?\n/)
      .map(line => line.trim())
      .filter(line => line.length > 0 && !line.startsWith("[") && !line.startsWith("npm"));
    const issues: GateIssue[] = lines.slice(0, 12).map(line => ({
      severity: "warning",
      source: "ui-gate",
      code: "ui-gate-markup",
      message: line.slice(0, 320),
    }));
    return {
      status: "failed",
      // i18n-ignore
      message: issues[0]?.message ?? (err.message?.slice(0, 200) || "ui-gate 检查发现告警"),
      issues,
    };
  }
}

function mapFindings(findings: readonly Finding[], fileToBoardId: ReadonlyMap<string, string>): GateIssue[] {
  return findings.map(finding => {
    const artboardId = fileToBoardId.get(finding.file);
    const rawMsg = finding.line > 0 ? `L${finding.line}: ${finding.message}` : finding.message;
    return {
      severity: finding.level === "error" ? "error" : "warning",
      source: "design-check",
      code: finding.rule,
      category: finding.category,
      message: rawMsg.slice(0, 500),
      ...(finding.hint ? { hint: finding.hint.slice(0, 400) } : {}),
      ...(artboardId ? { artboardId } : {}),
      file: finding.file,
    };
  });
}

function summarizeIssuesByCategory(issues: readonly GateIssue[]): Record<string, number> {
  const counts: Record<string, number> = {
    html: 0,
    css: 0,
    color: 0,
    svg: 0,
    a11y: 0,
  };
  for (const issue of issues) {
    if (issue.category && issue.category in counts) {
      counts[issue.category] = (counts[issue.category] ?? 0) + 1;
    }
  }
  return counts;
}

/** Builds a clean, self-contained HTML verification report attached to the design's `delivery` chapter. */
export function renderGateReportHtml(title: string, output: RunDesignGateOutput): string {
  const badgeColor = output.passed ? "#15803d" : "#b91c1c";
  const badgeBg = output.passed ? "#dcfce7" : "#fee2e2";
  // i18n-ignore
  const badgeText = output.passed ? "通过" : "未通过";
  const rows = output.issues.length === 0
    // i18n-ignore
    ? `<tr><td colspan="4" class="ok">全部硬门禁检查项 0 错 0 告警通过。</td></tr>`
    : output.issues.map(issue => {
        const sev = issue.severity === "error" ? "ERR" : "WARN";
        const sevClass = issue.severity === "error" ? "sev-err" : "sev-warn";
        const where = [issue.artboardId, issue.file, issue.selector].filter(Boolean).join(" · ") || "manifest";
        const ruleCol = [issue.category, issue.source, issue.code].filter(Boolean).join(" / ");
        const hintHtml = issue.hint ? `<div class="hint">${escapeHtml(issue.hint)}</div>` : "";
        return `<tr>
          <td><span class="sev ${sevClass}">${sev}</span></td>
          <td class="mono">${escapeHtml(ruleCol)}</td>
          <td class="mono">${escapeHtml(where)}</td>
          <td>${escapeHtml(issue.message)}${hintHtml}</td>
        </tr>`;
      }).join("\n");

  // i18n-ignore
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)} · 质量门禁报告</title>
<style>
  :root { --bg: #f6f7f9; --surface: #ffffff; --ink: #111827; --muted: #4b5563; --line: #d8dee6; }
  * { box-sizing: border-box; }
  body { margin: 0; padding: 20px; background: var(--bg); color: var(--ink); font: 14px/1.6 system-ui, -apple-system, sans-serif; }
  .card { max-width: 980px; margin: 0 auto; background: var(--surface); border: 1px solid var(--line); border-radius: 12px; padding: 20px; }
  .head { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; justify-content: space-between; margin-bottom: 14px; }
  h1 { margin: 0; font-size: 18px; }
  .badge { display: inline-flex; align-items: center; padding: 3px 10px; border-radius: 999px; font-weight: 600; font-size: 12px; color: ${badgeColor}; background: ${badgeBg}; }
  .stats { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 10px; margin-bottom: 16px; }
  .stat { padding: 10px 12px; border-radius: 8px; border: 1px solid var(--line); background: var(--bg); }
  .stat-k { font-size: 12px; color: var(--muted); }
  .stat-v { font-size: 20px; font-weight: 700; font-variant-numeric: tabular-nums; margin-top: 2px; }
  .meta { color: var(--muted); font-size: 12px; margin-bottom: 14px; }
  .table-wrap { overflow-x: auto; }
  table { width: 100%; border-collapse: collapse; font-size: 13px; }
  th, td { text-align: left; padding: 8px 10px; border-bottom: 1px solid var(--line); vertical-align: top; }
  th { font-size: 12px; color: var(--muted); background: var(--bg); }
  .mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; word-break: break-word; }
  .sev { display: inline-block; padding: 1px 6px; border-radius: 5px; font-size: 11px; font-weight: 700; }
  .sev-err { background: #fee2e2; color: #b91c1c; }
  .sev-warn { background: #fef3c7; color: #b45309; }
  .hint { margin-top: 4px; font-size: 12px; color: var(--muted); }
  .ok { color: #15803d; font-weight: 600; text-align: center; padding: 18px; }
  @media (max-width: 720px) { body { padding: 12px; } .stats { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
</style>
</head>
<body>
  <main class="card">
    <header class="head">
      <h1>${escapeHtml(title)} · 质量门禁报告</h1>
      <span class="badge">${badgeText}</span>
    </header>
    <section class="stats">
      <div class="stat"><div class="stat-k">阻断 Error</div><div class="stat-v">${output.errors}</div></div>
      <div class="stat"><div class="stat-k">告警 Warning</div><div class="stat-v">${output.warnings}</div></div>
      <div class="stat"><div class="stat-k">检查画板数</div><div class="stat-v">${output.artboardCount}</div></div>
      <div class="stat"><div class="stat-k">扩展门禁</div><div class="stat-v" style="font-size:14px;padding-top:4px">${escapeHtml(output.externalUiGate.status === "skipped" ? "内置模式" : output.externalUiGate.status)}</div></div>
    </section>
    <div class="meta">检查时间：${escapeHtml(output.checkedAt)} · ${escapeHtml(output.externalUiGate.message)}</div>
    <div class="table-wrap">
      <table>
        <thead><tr><th>级别</th><th>规则</th><th>位置</th><th>说明</th></tr></thead>
        <tbody>${rows}</tbody>
      </table>
    </div>
  </main>
</body>
</html>
`;
}

export async function runDesignQualityGate(options: RunDesignGateOptions): Promise<RunDesignGateOutput> {
  const { root, slug, store, includeExternalUiGate = true, attachReport = false, now = () => Date.now(), env = process.env } = options;
  const checkedAt = new Date(now()).toISOString();
  const read = await store.readManifest(root, slug);
  const title = read.manifest?.title ?? slug;
  const dir = designDir(root, slug);

  const issues: GateIssue[] = [];
  let artboardCount = 0;
  const activeHtmlFiles: string[] = [];

  if (!read.manifest) {
    issues.push({
      severity: "error",
      source: "design-check",
      code: "manifest",
      category: "html",
      // i18n-ignore
      message: read.error || "无法读取 design.json",
      file: "design.json",
    });
  } else {
    const collected = await collectDesignCheckSources(dir, read.manifest);
    artboardCount = collected.artboardCount;
    activeHtmlFiles.push(...collected.activeHtmlFiles);
    for (const missing of collected.missingFiles) {
      if (missing.reason === "outside") {
        issues.push({
          severity: "error",
          source: "design-check",
          code: "path-outside-design",
          category: missing.kind === "css" ? "css" : "html",
          // i18n-ignore
          message: `文件越界（禁止符号链接或目录穿越）：${missing.file}`,
          hint: "Keep all referenced HTML and stylesheet assets strictly inside the design folder without symlinks or parent traversal.",
          ...(missing.artboardId ? { artboardId: missing.artboardId } : {}),
          file: missing.file,
        });
        continue;
      }
      if (missing.kind !== "html") continue;
      issues.push({
        severity: "error",
        source: "design-check",
        code: "missing-file",
        category: "html",
        // i18n-ignore
        message: `找不到画板文件：${missing.file}`,
        hint: `Create ${missing.file} inside the design folder or remove its entry from design.json.`,
        ...(missing.artboardId ? { artboardId: missing.artboardId } : {}),
        file: missing.file,
      });
    }
    const findings = checkPages(collected.sources, {
      archetype: effectiveDesignArchetype(read.manifest),
      artboardCount: collected.artboardCount,
      artboardTargets: collected.activeHtmlFiles,
    });
    issues.push(...mapFindings(findings, collected.fileToBoardId));
  }

  const external: ExternalGateSummary = includeExternalUiGate
    ? await runExternalStaticUiGate(dir, activeHtmlFiles, env)
    // i18n-ignore
    : { status: "skipped", message: "仅运行画布内置 AST / APCA / OKLCH / SVG 门禁", issues: [] };

  const allIssues = [...issues, ...external.issues];
  const errors = allIssues.filter(issue => issue.severity === "error").length;
  const warnings = allIssues.filter(issue => issue.severity === "warning").length;
  const byCategory = summarizeIssuesByCategory(allIssues);
  const passed = errors === 0;
  // i18n-ignore
  const summary = passed
    ? (warnings === 0
      // i18n-ignore
      ? `质检通过：${artboardCount} 张画板 0 错 0 告警`
      // i18n-ignore
      : `质检通过（含 ${warnings} 条建议告警，0 阻断）`)
    // i18n-ignore
    : `质检未通过：${errors} 个阻断错误，${warnings} 条告警`;

  const output: RunDesignGateOutput = {
    passed,
    errors,
    warnings,
    artboardCount,
    summary,
    checkedAt,
    byCategory,
    externalUiGate: { status: external.status, message: external.message },
    issues: allIssues,
  };

  if (attachReport) {
    const html = renderGateReportHtml(title, output);
    const attached = await store.addReport(
      root,
      slug,
      {
        id: "r-quality-gate",
        // i18n-ignore
        title: passed ? "质量门禁报告（通过）" : `质量门禁报告（${errors} 阻断）`,
        kind: "verify",
        format: "html",
        summary,
        content: html,
        createdBy: "user",
      },
      checkedAt,
    );
    output.reportId = attached.id;
  }

  return output;
}
