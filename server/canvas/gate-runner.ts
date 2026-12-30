import { execFile } from "node:child_process";
import { access } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { effectiveDesignArchetype } from "../../shared/canvas/design";
import { escapeHtml } from "../../shared/html-utils";
import type { GateIssue, RunDesignGateOutput } from "../../shared/canvas/rpc";
import { currentLanguage } from "../../shared/i18n";
import { t } from "../../shared/text";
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
    return { status: "skipped", message: t("serverCanvas.gateExternalSkippedBuiltin"), issues: [] };
  }
  if (targetFiles.length === 0) {
    return { status: "skipped", message: t("serverCanvas.gateExternalNoHtml"), issues: [] };
  }
  try {
    const { stdout, stderr } = await execFileAsync(
      process.execPath,
      [cli, "gate:markup", "--cwd", dir, "--target", targetFiles.join(",")],
      { timeout: EXTERNAL_GATE_TIMEOUT_MS, maxBuffer: 2 * 1024 * 1024 },
    );
    const out = `${stdout}\n${stderr}`.trim();
    return { status: "passed", message: out.split("\n").filter(Boolean).slice(-1)[0] ?? t("serverCanvas.gateExternalPassed"), issues: [] };
  } catch (error) {
    const err = error as { stdout?: string; stderr?: string; killed?: boolean; message?: string };
    if (err.killed) {
      return { status: "unavailable", message: t("serverCanvas.gateExternalTimeout"), issues: [] };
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
      message: issues[0]?.message ?? (err.message?.slice(0, 200) || t("serverCanvas.gateExternalFailedFallback")),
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
  const htmlLang = currentLanguage().toLowerCase().startsWith("en") ? "en" : "zh-CN";
  const badgeColor = output.passed ? "#15803d" : "#b91c1c";
  const badgeBg = output.passed ? "#dcfce7" : "#fee2e2";
  const badgeText = output.passed ? t("serverCanvas.gateBadgePassed") : t("serverCanvas.gateBadgeFailed");
  const reportHeading = t("serverCanvas.gateReportHeading", { title });
  const externalStatusLabel = output.externalUiGate.status === "skipped"
    ? t("serverCanvas.gateReportExternalBuiltin")
    : output.externalUiGate.status;
  const metaLine = t("serverCanvas.gateReportMeta", {
    checkedAt: output.checkedAt,
    message: output.externalUiGate.message,
  });
  const rows = output.issues.length === 0
    ? `<tr><td colspan="4" class="ok">${escapeHtml(t("serverCanvas.gateReportAllClear"))}</td></tr>`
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

  return `<!doctype html>
<html lang="${escapeHtml(htmlLang)}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(reportHeading)}</title>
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
      <h1>${escapeHtml(reportHeading)}</h1>
      <span class="badge">${escapeHtml(badgeText)}</span>
    </header>
    <section class="stats">
      <div class="stat"><div class="stat-k">${escapeHtml(t("serverCanvas.gateReportStatErrors"))}</div><div class="stat-v">${output.errors}</div></div>
      <div class="stat"><div class="stat-k">${escapeHtml(t("serverCanvas.gateReportStatWarnings"))}</div><div class="stat-v">${output.warnings}</div></div>
      <div class="stat"><div class="stat-k">${escapeHtml(t("serverCanvas.gateReportStatArtboards"))}</div><div class="stat-v">${output.artboardCount}</div></div>
      <div class="stat"><div class="stat-k">${escapeHtml(t("serverCanvas.gateReportStatExternal"))}</div><div class="stat-v" style="font-size:14px;padding-top:4px">${escapeHtml(externalStatusLabel)}</div></div>
    </section>
    <div class="meta">${escapeHtml(metaLine)}</div>
    <div class="table-wrap">
      <table>
        <thead><tr><th>${escapeHtml(t("serverCanvas.gateReportColSeverity"))}</th><th>${escapeHtml(t("serverCanvas.gateReportColRule"))}</th><th>${escapeHtml(t("serverCanvas.gateReportColLocation"))}</th><th>${escapeHtml(t("serverCanvas.gateReportColMessage"))}</th></tr></thead>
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
  const pathEnv = env.PASEO_HOME !== undefined || env.HOME !== undefined ? env : process.env;
  const checkedAt = new Date(now()).toISOString();
  const read = await store.readManifest(root, slug, undefined, pathEnv);
  const title = read.manifest?.title ?? slug;
  const dir = designDir(root, slug, undefined, pathEnv);

  const issues: GateIssue[] = [];
  let artboardCount = 0;
  const activeHtmlFiles: string[] = [];

  if (!read.manifest) {
    issues.push({
      severity: "error",
      source: "design-check",
      code: "manifest",
      category: "html",
      message: read.error || t("serverCanvas.gateManifestReadFailed"),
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
          message: t("serverCanvas.gatePathOutsideDesign", { file: missing.file }),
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
        message: t("serverCanvas.gateMissingArtboardFile", { file: missing.file }),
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
    : { status: "skipped", message: t("serverCanvas.gateBuiltinOnly"), issues: [] };

  const allIssues = [...issues, ...external.issues];
  const errors = allIssues.filter(issue => issue.severity === "error").length;
  const warnings = allIssues.filter(issue => issue.severity === "warning").length;
  const byCategory = summarizeIssuesByCategory(allIssues);
  const passed = errors === 0;
  const summary = passed
    ? (warnings === 0
      ? t("serverCanvas.gateSummaryPassedClean", { count: artboardCount })
      : t("serverCanvas.gateSummaryPassedWithWarnings", { count: warnings }))
    : t("serverCanvas.gateSummaryFailed", {
        errors: t("serverCanvas.gateCountErrors", { count: errors }),
        warnings: t("serverCanvas.gateCountWarnings", { count: warnings }),
      });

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
        title: passed
          ? t("serverCanvas.gateReportTitlePassed")
          : t("serverCanvas.gateReportTitleFailed", { count: errors }),
        kind: "verify",
        format: "html",
        summary,
        content: html,
        createdBy: "user",
      },
      checkedAt,
      undefined,
      pathEnv,
    );
    output.reportId = attached.id;
  }

  return output;
}
