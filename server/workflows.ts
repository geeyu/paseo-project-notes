import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import defaultsJson from "../shared/workflows.defaults.json";
import { t } from "../shared/text";
import {
  expandSkillRoot, mergeWorkflowConfig, validateWorkflowConfig, workflowConfigPatchSchema, workflowsConfigSchema,
  WorkflowError, type SkillMode, type WorkflowConfig, type WorkflowConfigPatch, type WorkflowIssue, type WorkflowStage,
} from "../shared/workflows";
import { pluginDataRoot } from "./store";
import {
  bumpMetaRevision,
  enqueueUnifiedDbWrite,
  getMeta,
  getMetaInt,
  getMetaWithUpdatedAt,
  openUnifiedDb,
  setMetaJson,
  unifiedDbPath,
  withUnifiedTx,
} from "./unified-db";

/** The single source of generic defaults shipped with the plugin; never holds private skills or prompts. */
export const DEFAULT_WORKFLOW_CONFIG: WorkflowConfig = workflowsConfigSchema.parse(defaultsJson);

const WORKFLOW_CONFIG_PATCH_KEY = "workflow_config_patch";
const WORKFLOWS_REVISION_KEY = "workflows_revision";

const storedPatchSchema = workflowConfigPatchSchema.extend({
  revision: z.number().int().nonnegative().optional(),
});

export interface ResolvedSkill { name: string; root: string; path: string; content: string }

export interface WorkflowValidationOptions {
  /** Paseo Agent 配置 ids currently offered by the daemon. */
  availableProfiles?: readonly string[];
  /** Whether to read skill files (default true). */
  checkSkills?: boolean;
  env?: Record<string, string | undefined>;
  home?: string;
}

const missingKey = (error: unknown) => (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";

/** Reads and writes optional user workflow overrides in SQLite `schema_meta('workflow_config_patch')`; falls back cleanly to shipped defaults. */
export class WorkflowStore {
  private cache: { key: string; value: { revision: number; config: WorkflowConfig; defaults: WorkflowConfig } } | null = null;

  constructor(private readonly root = pluginDataRoot()) {}

  private get dbPath(): string {
    return unifiedDbPath(this.root);
  }

  async read(): Promise<{ revision: number; config: WorkflowConfig; defaults: WorkflowConfig }> {
    if (!existsSync(this.dbPath)) {
      this.cache = null;
      return { revision: 0, config: DEFAULT_WORKFLOW_CONFIG, defaults: DEFAULT_WORKFLOW_CONFIG };
    }
    try {
      const db = openUnifiedDb(this.root);
      const revRaw = getMeta(db, WORKFLOWS_REVISION_KEY);
      const patchMeta = getMetaWithUpdatedAt(db, WORKFLOW_CONFIG_PATCH_KEY);
      const cacheKey = `${revRaw ?? "0"}:${patchMeta?.updatedAt ?? "missing"}`;
      if (this.cache?.key === cacheKey) return this.cache.value;

      let patch: WorkflowConfigPatch = {};
      let patchRevision = 0;
      if (patchMeta) {
        try {
          const parsed = storedPatchSchema.safeParse(JSON.parse(patchMeta.value));
          if (parsed.success) {
            const { revision, ...rest } = parsed.data;
            patch = rest;
            patchRevision = revision ?? 0;
          }
        } catch {
          /* fall back safely to shipped defaults on malformed override JSON */
        }
      }
      const revision = revRaw !== null ? getMetaInt(db, WORKFLOWS_REVISION_KEY, patchRevision) : patchRevision;
      const value = {
        revision,
        config: mergeWorkflowConfig(DEFAULT_WORKFLOW_CONFIG, patch),
        defaults: DEFAULT_WORKFLOW_CONFIG,
      };
      this.cache = { key: cacheKey, value };
      return value;
    } catch {
      this.cache = null;
      return { revision: 0, config: DEFAULT_WORKFLOW_CONFIG, defaults: DEFAULT_WORKFLOW_CONFIG };
    }
  }

  /** Persists a validated user workflow config override patch in SQLite `schema_meta` and increments `workflows_revision`. */
  async write(patch: WorkflowConfigPatch): Promise<{ revision: number; config: WorkflowConfig; defaults: WorkflowConfig }> {
    const checked = workflowConfigPatchSchema.parse(patch);
    return enqueueUnifiedDbWrite(this.dbPath, async () => {
      const db = openUnifiedDb(this.root);
      return withUnifiedTx(db, () => {
        const nowIso = new Date().toISOString();
        setMetaJson(db, WORKFLOW_CONFIG_PATCH_KEY, checked, nowIso);
        const revision = bumpMetaRevision(db, WORKFLOWS_REVISION_KEY, nowIso);
        const value = {
          revision,
          config: mergeWorkflowConfig(DEFAULT_WORKFLOW_CONFIG, checked),
          defaults: DEFAULT_WORKFLOW_CONFIG,
        };
        this.cache = { key: `${revision}:${nowIso}`, value };
        return value;
      });
    });
  }

  /** Static validation plus skill-file existence and (when given) Paseo Agent 配置 existence. */
  async validate(config: WorkflowConfig, options: WorkflowValidationOptions = {}): Promise<WorkflowIssue[]> {
    const issues = validateWorkflowConfig(config, options.availableProfiles);
    if (options.checkSkills === false) return issues;
    const seen = new Set<string>();
    const referenced: { name: string; path: string }[] = [];
    for (const [workflowId, workflow] of Object.entries(config.workflows.items)) {
      for (const [index, stage] of workflow.stages.entries()) {
        for (const name of stageSkillNames(stage, config)) {
          const key = `${options.home ?? homedir()}\0${config.skills.roots.join("\0")}\0${name}`;
          if (seen.has(key)) continue;
          seen.add(key);
          referenced.push({ name, path: `workflows.items.${workflowId}.stages.${index}.skills` });
        }
      }
    }
    for (const skill of referenced) {
      try { resolveSkill(skill.name, config, options.env, options.home); }
      catch (error) {
        if (error instanceof WorkflowError) issues.push({ code: error.code, path: skill.path, message: error.message });
        else throw error;
      }
    }
    return issues;
  }
}

/** The skill names a stage injects: its own list, or the configured default when it lists none. */
export function stageSkillNames(stage: WorkflowStage, config: Pick<WorkflowConfig, "skills">): string[] {
  return stage.skills ?? config.skills.default;
}

const SKILL_NAME = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;

/** Find `<root>/<name>/SKILL.md` across `skills.roots`; a missing skill is a clear error, never an empty prompt. */
export function resolveSkill(name: string, config: Pick<WorkflowConfig, "skills">, env: Record<string, string | undefined> = process.env, home = homedir()): ResolvedSkill {
  if (!SKILL_NAME.test(name) || name.includes("..")) throw new WorkflowError("skill.invalid", t("workflows.skillInvalid", { skill: name }));
  for (const root of config.skills.roots) {
    const expanded = expandSkillRoot(root, home, env);
    const file = join(expanded, name, "SKILL.md");
    try {
      const content = readFileSync(file, "utf8");
      return { name, root: expanded, path: file, content };
    } catch (error) {
      if (missingKey(error) || (error as NodeJS.ErrnoException).code === "EISDIR") continue;
      throw error;
    }
  }
  throw new WorkflowError("skill.missing", t("workflows.skillMissing", { name }));
}

export function resolveSkills(names: readonly string[], config: Pick<WorkflowConfig, "skills">, env: Record<string, string | undefined> = process.env, home = homedir()): ResolvedSkill[] {
  return names.map(name => resolveSkill(name, config, env, home));
}

/**
 * Formats resolved skills for prompt injection.
 * - `pointer` (default): progressive disclosure — injects only verified `SKILL.md` paths so the agent reads
 *   relevant skills and `references/` lazily based on change size without bloating the initial prompt.
 * - `inline`: embeds the full `SKILL.md` content directly for environments without filesystem read access.
 */
export function formatSkillGuidance(skills: readonly ResolvedSkill[], mode: SkillMode = "pointer"): string {
  if (!skills.length) return "";
  if (mode === "inline") return skills.map(skill => `\n\n[skill: ${skill.name}]\n${skill.content}`).join("");
  const entries = skills.map(skill => `- ${skill.name}: ${skill.path}`).join("\n");
  return `\n\n【适用技能（按需渐进披露）】\n先按变更规模判断是否需要重流程；命中对应职责时读取下列 SKILL.md 并按路由表按需阅读 references/，不越界、不造第二套口径：\n${entries}`; // i18n-ignore
}

/**
 * Resolves design-stage skills for standalone design launches (best-effort so missing optional skills never block creating a design).
 */
export function resolveDesignStageSkills(
  config: WorkflowConfig,
  env: Record<string, string | undefined> = process.env,
  home = homedir(),
): ResolvedSkill[] {
  const designWorkflow = config.workflows.items["design-first"];
  const designStage = designWorkflow?.stages.find(stage => stage.labels?.["design-canvas/enabled"] === "true" || stage.id === "design");
  const names = designStage ? stageSkillNames(designStage, config) : config.skills.default;
  const resolved: ResolvedSkill[] = [];
  for (const name of names) {
    try { resolved.push(resolveSkill(name, config, env, home)); }
    catch { /* standalone design stays resilient even if a local skill was moved */ }
  }
  return resolved;
}

/**
 * Resolves implementation-stage skills for design handoff (best-effort: missing optional skills are skipped so
 * approving a design never fails on a stale skill path; `WorkflowStore.validate` still surfaces them).
 */
export function resolveHandoffSkills(
  config: WorkflowConfig,
  env: Record<string, string | undefined> = process.env,
  home = homedir(),
): ResolvedSkill[] {
  const designWorkflow = config.workflows.items["design-first"];
  const directWorkflow = config.workflows.items[config.workflows.default] ?? config.workflows.items.direct;
  const implementStage = designWorkflow?.stages.find(stage => stage.id === "implement" || stage.after)
    ?? directWorkflow?.stages[0];
  const names = implementStage ? stageSkillNames(implementStage, config) : config.skills.default;
  const resolved: ResolvedSkill[] = [];
  for (const name of names) {
    try { resolved.push(resolveSkill(name, config, env, home)); }
    catch { /* handoff stays resilient even if a local skill was moved */ }
  }
  return resolved;
}
