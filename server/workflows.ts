import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import defaultsJson from "../shared/workflows.defaults.json";
import { t } from "../shared/text";
import {
  diffWorkflowConfig, expandSkillRoot, mergeWorkflowConfig, validateWorkflowConfig, workflowConfigPatchSchema, workflowsConfigSchema,
  WorkflowError, type WorkflowConfig, type WorkflowConfigPatch, type WorkflowIssue, type WorkflowStage,
} from "../shared/workflows";
import { paseoHome } from "./store";

/** The single source of generic defaults shipped with the plugin; never holds private skills or prompts. */
export const DEFAULT_WORKFLOW_CONFIG: WorkflowConfig = workflowsConfigSchema.parse(defaultsJson);

const fileSchema = workflowConfigPatchSchema.extend({
  revision: z.number().int().nonnegative().default(0),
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
const JSON_EXT = ".json";

/** Reads and writes `plugin-data/project-notes/workflows.json`; the merged view falls back to the shipped defaults. */
export class WorkflowStore {
  private queue: Promise<unknown> = Promise.resolve();
  constructor(private readonly root = join(paseoHome(), "plugin-data", "project-notes")) {}

  get file() { return join(this.root, "workflows" + JSON_EXT); }

  private async load(): Promise<{ patch: WorkflowConfigPatch; revision: number }> {
    const raw = await readFile(this.file, "utf8").catch(error => { if (missingKey(error)) return null; throw error; });
    if (raw === null) return { patch: {}, revision: 0 };
    try {
      const parsed = fileSchema.parse(JSON.parse(raw));
      const { revision, ...patch } = parsed;
      return { patch, revision };
    } catch {
      // A hand-edited broken file is kept aside; the defaults still let the person start work.
      await rename(this.file, `${this.file}.broken-${Date.now()}`).catch(() => undefined);
      return { patch: {}, revision: 0 };
    }
  }

  async read(): Promise<{ revision: number; config: WorkflowConfig; defaults: WorkflowConfig }> {
    const { patch, revision } = await this.load();
    return { revision, config: mergeWorkflowConfig(DEFAULT_WORKFLOW_CONFIG, patch), defaults: DEFAULT_WORKFLOW_CONFIG };
  }

  write(expectedRevision: number, config: WorkflowConfigPatch): Promise<{ revision: number; config: WorkflowConfig; defaults: WorkflowConfig }> {
    const run = this.queue.catch(() => undefined).then(async () => {
      const { revision } = await this.load();
      if (revision !== expectedRevision) throw new Error(t("workflows.revision"));
      const merged = mergeWorkflowConfig(DEFAULT_WORKFLOW_CONFIG, workflowConfigPatchSchema.parse(config));
      const patch = diffWorkflowConfig(DEFAULT_WORKFLOW_CONFIG, merged);
      const next = revision + 1;
      await mkdir(this.root, { recursive: true });
      const temp = `${this.file}.${randomUUID()}.tmp`;
      await writeFile(temp, `${JSON.stringify({ revision: next, ...patch }, null, 2)}\n`, "utf8");
      await rename(temp, this.file);
      return { revision: next, config: merged, defaults: DEFAULT_WORKFLOW_CONFIG };
    });
    this.queue = run;
    return run;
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

/** Synchronous best-effort read of the merged config, for pure helpers that cannot await. */
export function readWorkflowConfigSync(root = join(paseoHome(), "plugin-data", "project-notes")): WorkflowConfig {
  try {
    const raw = readFileSync(join(root, "workflows" + JSON_EXT), "utf8");
    const parsed = fileSchema.parse(JSON.parse(raw));
    const { revision: _revision, ...patch } = parsed;
    return mergeWorkflowConfig(DEFAULT_WORKFLOW_CONFIG, patch);
  } catch {
    return DEFAULT_WORKFLOW_CONFIG;
  }
}
