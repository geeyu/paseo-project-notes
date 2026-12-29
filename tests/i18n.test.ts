import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { defineTranslations } from "@getpaseo/plugin/client";
import { auditCatalogs, findMessageIds, findUntranslated, sourceFiles } from "./i18n-audit";
import { bindTranslator, catalogIds, checkCatalog, createTranslator, lookup, mergeCatalogs, placeholdersOf } from "../shared/i18n";
import { BOOT_RESOURCES } from "../client/boot-translations";
import { FULL_RESOURCES } from "../client/full-translations";
// @ts-expect-error - plain ESM build script, no type declarations.
import { SERVER_ONLY_LOCALE_NAMESPACES, collectChunkLocaleUsage, pruneLocaleCatalogForChunk } from "../scripts/build-client-chunks.mjs";
import { loadLocaleFromDisk } from "../server/i18n-server";
import { BUILTIN_CATALOGS } from "../server/locales";
import { BoardStore } from "../server/store";
import { closeUnifiedDb, openUnifiedDb, setMetaJson } from "../server/unified-db";
import { runCli } from "../server/cli";
import { t } from "../shared/text";
import zh from "../shared/locales/zh-CN.json";
import en from "../shared/locales/en.json";
import kitZh from "../shared/locales/kit/zh-CN.json";
import kitEn from "../shared/locales/kit/en.json";
import canvasEn from "../client/canvas/locales/en.json";
import canvasZh from "../client/canvas/locales/zh-CN.json";

const root = resolve(import.meta.dirname, "..");
const homes: string[] = [];
afterEach(async () => {
  for (const home of homes) {
    closeUnifiedDb(join(home, "plugin-data", "paseo-project-notes"));
  }
  await Promise.all(homes.splice(0).map(home => rm(home, { recursive: true, force: true })));
  bindTranslator(createTranslator("zh-CN", BUILTIN_CATALOGS["zh-CN"]));
});
const temporary = async () => { const home = await mkdtemp(join(tmpdir(), "notes-i18n-")); homes.push(home); return home; };

describe("message catalogs", () => {
  it("has matching ids and placeholders with no untranslated source literals", () => {
    expect(auditCatalogs({ zh, en })).toEqual([]);
    expect(auditCatalogs({ zh: kitZh, en: kitEn })).toEqual([]);
    // client/canvas/locales uses flat i18next tables where both en and zh-CN carry explicit _one/_other keys.
    const canvasEnKeys = Object.keys(canvasEn).sort();
    const canvasZhKeys = Object.keys(canvasZh).sort();
    expect(canvasEnKeys).toEqual(canvasZhKeys);
    const canvasProblems: string[] = [];
    for (const key of canvasEnKeys) {
      const enVal = (canvasEn as Record<string, string>)[key]!;
      const zhVal = (canvasZh as Record<string, string>)[key]!;
      if (!enVal.trim()) canvasProblems.push(`canvas en ${key} is empty`);
      if (!zhVal.trim()) canvasProblems.push(`canvas zh-CN ${key} is empty`);
      if (/[一-鿿]/.test(enVal)) canvasProblems.push(`canvas en ${key} contains CJK`);
      if (placeholdersOf(enVal).join() !== placeholdersOf(zhVal).join()) {
        canvasProblems.push(`canvas ${key}: placeholders differ`);
      }
    }
    expect(canvasProblems).toEqual([]);
    // Agent-facing prompt templates and design diagnostics live under server/canvas; they are data, not UI copy.
    const files = sourceFiles(root).filter(file => !/(server|shared)\/canvas\/(guide|repo|tools|check|prompts|gate-runner|intent)\.ts$/.test(file));
    expect(findUntranslated(root, files)).toEqual([]);
  }, 20_000);

  it("uses every message and references only existing ids", () => {
    const named = findMessageIds(root, zh), ids = catalogIds(zh);
    const dynamicPrefixes: string[] = [];
    // Non-i18n identifiers (Paseo SDK events, keyboard command ids, legacy filename strings) that share a locale namespace prefix.
    const nonI18nLiterals = new Set([
      "status.plugin_settings_changed",
      "board.focusSearch",
      "board.createPrimary",
      "board.toggleFilterBar",
      "spaces.json",
    ]);
    expect(ids.filter(id => !named.has(id) && !dynamicPrefixes.some(prefix => id.startsWith(prefix)))).toEqual([]);
    expect([...named].filter(id => !ids.includes(id) && !nonI18nLiterals.has(id))).toEqual([]);
    // Client-side kit sections (including kitTime) must stay free of unused keys; server/send error tables use dynamic keys.
    const kitNamed = findMessageIds(root, kitZh), kitIds = catalogIds(kitZh);
    const dynamicKitPrefixes = ["kitDeferredServer.", "kitSend."];
    expect(kitIds.filter(id => !kitNamed.has(id) && !dynamicKitPrefixes.some(prefix => id.startsWith(prefix)))).toEqual([]);
    expect([...kitNamed].filter(id => !kitIds.includes(id))).toEqual([]);
  }, 20_000);

  it("covers every message id used by the resident client stub inside BOOT_RESOURCES", () => {
    const residentFiles = [
      "index.client.tsx",
      "client/chat-footer.tsx",
      "client/design-popover.tsx",
      "client/files.tsx",
      "client/kit.tsx",
      "client/design-modal-shell.tsx",
      "client/design-canvas-view.tsx",
      "client/lazy-chunk.tsx",
      "client/composer-pills.tsx",
      "client/paseo-native-hooks.tsx",
      "client/quick-pills.ts",
      "client/media.tsx",
      "client/readable-body.ts",
      "client/sidebar-view.tsx",
      "shared/board.ts",
      "shared/composer.ts",
      "shared/files.ts",
      "shared/launch.ts",
      "shared/media.ts",
      "shared/schema.ts",
      "shared/taxonomy.ts",
    ].map(rel => join(root, rel));
    const fullZh = mergeCatalogs([zh, kitZh]);
    const usedIds = findMessageIds(root, fullZh, residentFiles);
    expect(usedIds.size).toBeGreaterThan(50);
    const missingZh = [...usedIds].filter(id => lookup(BOOT_RESOURCES["zh-CN"], id) === undefined);
    const missingEn = [...usedIds].filter(id => lookup(BOOT_RESOURCES.en, id) === undefined);
    expect(missingZh).toEqual([]);
    expect(missingEn).toEqual([]);
  });

  it("excludes all server/CLI-only namespaces from FULL_RESOURCES while keeping every client namespace intact", () => {
    const enSections = new Set(Object.keys(FULL_RESOURCES.en));
    const zhSections = new Set(Object.keys(FULL_RESOURCES["zh-CN"]));
    expect([...enSections].sort()).toEqual([...zhSections].sort());
    for (const serverNs of SERVER_ONLY_LOCALE_NAMESPACES as Set<string>) {
      expect(enSections.has(serverNs), `FULL_RESOURCES.en must not bundle server-only namespace "${serverNs}"`).toBe(false);
      expect(zhSections.has(serverNs), `FULL_RESOURCES["zh-CN"] must not bundle server-only namespace "${serverNs}"`).toBe(false);
    }
    expect(enSections.has("board")).toBe(true);
    expect(enSections.has("composer")).toBe(true);
    expect(enSections.has("designGallery")).toBe(true);
  });

  it("retains whole client locale namespaces referenced via template expressions in collectChunkLocaleUsage", async () => {
    const dir = await temporary();
    await writeFile(
      join(dir, "sample.ts"),
      [
        "export function label(k: string, t: (id: string) => string) {",
        "  return `${t(`status.${k}`)}:${t('board.cancel')}`;",
        "}",
      ].join("\n"),
    );
    const known = new Set(Object.keys(en).filter(key => key !== "$meta"));
    const { usedIds, usedSections, dynamicSections } = await collectChunkLocaleUsage(dir, ["sample.ts"], known);
    expect(usedSections.has("status")).toBe(true);
    expect(dynamicSections.has("status")).toBe(true);
    expect(usedIds.has("board.cancel")).toBe(true);
    const pruned = pruneLocaleCatalogForChunk(en, usedIds, usedSections, dynamicSections) as Record<string, Record<string, string>>;
    expect(pruned.status).toEqual(en.status);
    expect(pruned.board).toEqual({ cancel: en.board.cancel });
  });

  it("validates boot, full, and canvas resources natively with Paseo 0.22 defineTranslations", () => {
    const { $meta: _e, ...enMain } = en;
    const { $meta: _z, ...zhMain } = zh;
    const { $meta: _ke, ...enKit } = kitEn;
    const { $meta: _kz, ...zhKit } = kitZh;
    const boot = defineTranslations({ resources: BOOT_RESOURCES });
    const full = defineTranslations({ resources: { en: { ...enMain, ...enKit }, "zh-CN": { ...zhMain, ...zhKit } } });
    const canvas = defineTranslations({ resources: { en: canvasEn, "zh-CN": canvasZh } });
    expect(boot.message("boot.screenTitle")).toBeDefined();
    expect(boot.message("kitUi.dismiss")).toBeDefined();
    expect(full.message("detail.historySummary", { count: 2 })).toBeDefined();
    expect(canvas.message("panelTitle")).toBeDefined();
  });

  it("renders English registration, settings and server/CLI output via i18next", async () => {
    bindTranslator(createTranslator("en", BUILTIN_CATALOGS.en));
    expect(t("boot.screenTitle")).toBe("Project Notes");
    expect(t("boot.designTitle")).toBe("Designs");
    expect(t("composer.projectVariables", { project: "Demo", count: 1 })).toBe("Demo · 1 variable");
    expect(t("composer.projectVariables", { project: "Demo", count: 3 })).toBe("Demo · 3 variables");
    const output: string[] = [];
    await runCli(["--help"], { store: new BoardStore(await temporary()), loadProjects: async () => [], stdout: value => output.push(value), readStdin: async () => "", cwd: "/", env: {} });
    expect(output.join("")).toContain("--project");
    expect(output.join("")).not.toMatch(/[一-鿿]/);
  });
});

it("loads saved/device/custom languages on server & CLI via i18next with English fallback", async () => {
  const home = await temporary();
  const base = join(home, "plugin-data", "paseo-project-notes");
  const folder = join(base, "locales");
  await mkdir(folder, { recursive: true });

  setMetaJson(openUnifiedDb(base), "i18n_state", { setting: "auto", device: "en-US" });
  expect(await loadLocaleFromDisk({ home })).toBe("en");
  expect(t("boot.screenTitle")).toBe(en.boot.screenTitle);

  setMetaJson(openUnifiedDb(base), "i18n_state", { setting: "zh-CN", device: "en-US" });
  expect(await loadLocaleFromDisk({ home })).toBe("zh-CN");
  expect(t("boot.screenTitle")).toBe(zh.boot.screenTitle);

  const koRaw = { $meta: { name: "한국어" }, boot: { screenTitle: "프로젝트 노트", name: "{{invalid}}" } };
  const ref = mergeCatalogs([...BUILTIN_CATALOGS.en, ...BUILTIN_CATALOGS["zh-CN"]]);
  const checked = checkCatalog(koRaw, ref);
  expect(checked.translated).toBe(1);
  expect(checked.issues).toHaveLength(1);

  await writeFile(join(folder, "ko.json"), JSON.stringify(koRaw));
  setMetaJson(openUnifiedDb(base), "i18n_state", { setting: "ko", device: "en-US" });
  expect(await loadLocaleFromDisk({ home })).toBe("ko");
  expect(t("boot.screenTitle")).toBe("프로젝트 노트");
  expect(t("boot.name")).toBe(en.boot.name);
});
