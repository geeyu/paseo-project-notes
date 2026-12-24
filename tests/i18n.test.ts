import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { defineTranslations } from "@getpaseo/plugin/client";
import { auditCatalogs, findMessageIds, findUntranslated, sourceFiles } from "./i18n-audit";
import { bindTranslator, catalogIds, checkCatalog, createTranslator, mergeCatalogs } from "../shared/i18n";
import { loadLocaleFromDisk } from "../server/i18n-server";
import { BUILTIN_CATALOGS } from "../server/locales";
import { BoardStore } from "../server/store";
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
  await Promise.all(homes.splice(0).map(home => rm(home, { recursive: true, force: true })));
  bindTranslator(createTranslator("zh-CN", BUILTIN_CATALOGS["zh-CN"]));
});
const temporary = async () => { const home = await mkdtemp(join(tmpdir(), "notes-i18n-")); homes.push(home); return home; };

describe("message catalogs", () => {
  it("has matching ids and placeholders with no untranslated source literals", () => {
    expect(auditCatalogs({ zh, en })).toEqual([]);
    // Agent-facing prompt templates and design diagnostics live under server/canvas; they are data, not UI copy.
    const files = sourceFiles(root).filter(file => !/(server|shared)\/canvas\/(guide|repo|tools|check|prompts|gate-runner|intent)\.ts$/.test(file));
    expect(findUntranslated(root, files)).toEqual([]);
  });

  it("uses every message and references only existing ids", () => {
    const named = findMessageIds(root, zh), ids = catalogIds(zh);
    const dynamicPrefixes: string[] = [];
    expect(ids.filter(id => !named.has(id) && !dynamicPrefixes.some(prefix => id.startsWith(prefix)))).toEqual([]);
    expect([...named].filter(id => !ids.includes(id))).toEqual([]);
  });

  it("validates boot, full, and canvas resources natively with Paseo 0.22 defineTranslations", () => {
    const { $meta: _e, ...enMain } = en;
    const { $meta: _z, ...zhMain } = zh;
    const { $meta: _ke, ...enKit } = kitEn;
    const { $meta: _kz, ...zhKit } = kitZh;
    const boot = defineTranslations({ resources: { en: { boot: enMain.boot, kitLazy: enKit.kitLazy, kitText: enKit.kitText }, "zh-CN": { boot: zhMain.boot, kitLazy: zhKit.kitLazy, kitText: zhKit.kitText } } });
    const full = defineTranslations({ resources: { en: { ...enMain, ...enKit }, "zh-CN": { ...zhMain, ...zhKit } } });
    const canvas = defineTranslations({ resources: { en: canvasEn, "zh-CN": canvasZh } });
    expect(boot.message("boot.screenTitle")).toBeDefined();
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

  await writeFile(join(base, "i18n-state.json"), JSON.stringify({ setting: "auto", device: "en-US" }));
  expect(await loadLocaleFromDisk({ home })).toBe("en");
  expect(t("boot.screenTitle")).toBe(en.boot.screenTitle);

  await writeFile(join(base, "i18n-state.json"), JSON.stringify({ setting: "zh-CN", device: "en-US" }));
  expect(await loadLocaleFromDisk({ home })).toBe("zh-CN");
  expect(t("boot.screenTitle")).toBe(zh.boot.screenTitle);

  const koRaw = { $meta: { name: "한국어" }, boot: { screenTitle: "프로젝트 노트", name: "{{invalid}}" } };
  const ref = mergeCatalogs([...BUILTIN_CATALOGS.en, ...BUILTIN_CATALOGS["zh-CN"]]);
  const checked = checkCatalog(koRaw, ref);
  expect(checked.translated).toBe(1);
  expect(checked.issues).toHaveLength(1);

  await writeFile(join(folder, "ko.json"), JSON.stringify(koRaw));
  await writeFile(join(base, "i18n-state.json"), JSON.stringify({ setting: "ko", device: "en-US" }));
  expect(await loadLocaleFromDisk({ home })).toBe("ko");
  expect(t("boot.screenTitle")).toBe("프로젝트 노트");
  expect(t("boot.name")).toBe(en.boot.name);
});
