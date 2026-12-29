import { readFile, realpath } from "node:fs/promises";
import path from "node:path";
import { parse, type DefaultTreeAdapterTypes } from "parse5";
import { artboardKind, type Manifest } from "../../shared/canvas/design";
import type { CheckSource, Finding } from "./check";
import { PathError, resolveInside } from "./paths";

export interface MissingCheckFile {
  artboardId?: string;
  file: string;
  kind: "html" | "css";
  reason: "outside" | "missing";
}

export interface CollectedDesignCheckSources {
  /** Combined sources ready for `checkPages(...)`: HTML pages first, then deduplicated linked stylesheets. */
  sources: CheckSource[];
  /** Number of HTML artboards declared in the manifest. */
  artboardCount: number;
  /** Readable HTML artboard pages. */
  pages: Array<{ file: string; html: string; reflow: boolean }>;
  /** Readable local linked stylesheets referenced by HTML artboards. */
  stylesheets: Array<{ file: string; css: string }>;
  /** Relative paths of readable HTML artboard files. */
  activeHtmlFiles: string[];
  /** Map from artboard relative file path to artboard id. */
  fileToBoardId: Map<string, string>;
  /** Missing or escaped (symlink / traversal) files encountered during collection. */
  missingFiles: MissingCheckFile[];
}

/** Local stylesheet hrefs a page links via `<link rel="stylesheet">`, extracted via `parse5` HTML5 AST. */
export function linkedStylesheets(html: string): string[] {
  const hrefs: string[] = [];
  const doc = parse(html);
  const stack: DefaultTreeAdapterTypes.Node[] = [doc];
  while (stack.length > 0) {
    const node = stack.pop()!;
    if ("tagName" in node && node.tagName.toLowerCase() === "link" && "attrs" in node) {
      let relValue = "";
      let hrefValue: string | undefined;
      for (const attr of node.attrs) {
        const name = attr.name.toLowerCase();
        if (name === "rel") relValue = attr.value;
        else if (name === "href") hrefValue = attr.value;
      }
      if (hrefValue && relValue.toLowerCase().split(/\s+/).includes("stylesheet")) {
        hrefs.push(hrefValue);
      }
    }
    if ("childNodes" in node && Array.isArray(node.childNodes)) {
      for (let i = node.childNodes.length - 1; i >= 0; i -= 1) {
        stack.push(node.childNodes[i]!);
      }
    }
  }
  return hrefs;
}

/**
 * Single source of truth for loading a design's HTML artboards and their local linked stylesheets
 * with strict `resolveInside(dir, ...)` containment checks (blocks symlink escapes & path traversal).
 */
export async function collectDesignCheckSources(dir: string, manifest: Manifest): Promise<CollectedDesignCheckSources> {
  const htmlBoards = manifest.artboards.filter(artboard => artboardKind(artboard) === "html");
  const realDir = await realpath(dir).catch(() => dir);
  const pages: Array<{ file: string; html: string; reflow: boolean }> = [];
  const stylesheets: Array<{ file: string; css: string }> = [];
  const activeHtmlFiles: string[] = [];
  const fileToBoardId = new Map<string, string>();
  const missingFiles: MissingCheckFile[] = [];
  const seenStyles = new Set<string>();

  for (const artboard of htmlBoards) {
    fileToBoardId.set(artboard.file, artboard.id);
    let pagePath: string | null = null;
    let pageReason: "outside" | "missing" = "missing";
    try {
      pagePath = await resolveInside(dir, dir, artboard.file);
    } catch (error) {
      pageReason = error instanceof PathError ? "outside" : "missing";
    }
    if (!pagePath) {
      missingFiles.push({ artboardId: artboard.id, file: artboard.file, kind: "html", reason: pageReason });
      continue;
    }
    const html = await readFile(pagePath, "utf8").catch(() => null);
    if (html === null) {
      missingFiles.push({ artboardId: artboard.id, file: artboard.file, kind: "html", reason: "missing" });
      continue;
    }
    activeHtmlFiles.push(artboard.file);
    pages.push({ file: artboard.file, html, reflow: artboard.height == null });

    for (const href of linkedStylesheets(html)) {
      if (/^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(href)) continue;
      const clean = (href.split(/[?#]/, 1)[0] ?? "").trim();
      if (!clean) continue;
      let abs: string | null = null;
      let cssReason: "outside" | "missing" = "missing";
      try {
        abs = await resolveInside(dir, path.dirname(pagePath), clean);
      } catch (error) {
        cssReason = error instanceof PathError ? "outside" : "missing";
      }
      if (!abs) {
        missingFiles.push({ artboardId: artboard.id, file: clean, kind: "css", reason: cssReason });
        continue;
      }
      if (seenStyles.has(abs)) continue;
      seenStyles.add(abs);
      const rel = path.relative(realDir, abs).split(path.sep).join("/");
      const css = await readFile(abs, "utf8").catch(() => null);
      if (css === null) {
        missingFiles.push({ artboardId: artboard.id, file: rel, kind: "css", reason: "missing" });
        continue;
      }
      stylesheets.push({ file: rel, css });
    }
  }

  return {
    sources: [...pages, ...stylesheets],
    artboardCount: htmlBoards.length,
    pages,
    stylesheets,
    activeHtmlFiles,
    fileToBoardId,
    missingFiles,
  };
}

/** Converts missing HTML artboards and escaped symlink/traversal references into `design_check` error findings. */
export function missingFilesToFindings(missingFiles: readonly MissingCheckFile[]): Finding[] {
  const findings: Finding[] = [];
  for (const missing of missingFiles) {
    if (missing.kind !== "html" && missing.reason !== "outside") continue;
    findings.push({
      file: missing.file,
      line: 1,
      rule: missing.reason === "outside" ? "path-outside-design" : "missing-file",
      level: "error",
      category: missing.kind === "css" ? "css" : "html",
      message: missing.reason === "outside"
        ? `File escapes the design directory: ${missing.file}`
        : `Artboard file not found: ${missing.file}`,
      hint: missing.reason === "outside"
        ? "Keep all referenced HTML and stylesheet assets strictly inside the design folder without symlinks or parent traversal."
        : `Create ${missing.file} inside the design folder or remove its entry from design.json.`,
    });
  }
  return findings;
}
