import { execFile } from "node:child_process";
import type { Stats } from "node:fs";
import { createHash } from "node:crypto";
import { cp, lstat, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import type { PaseoApi } from "@getpaseo/client";
import { CANVAS_FILE, canvasFileSchema, DESIGN_DIR, README_FILE, TRASH_DIR } from "../../shared/canvas/design";
import * as registry from "./registry";

const run = promisify(execFile);

/** The label paseo-project-notes puts on the agents it launches for a note. */
const NOTE_LABEL = "project-notes.item-id";
/** The task-to-key map paseo-project-notes maintains on a workspace shared by several tasks. */
const DESIGN_KEYS_METADATA = "design.keys";
/** The legacy single-task binding on an older Space. */
const DESIGN_KEY_METADATA = "design.key";

export interface EnsureDesignOptions {
  paseo?: PaseoApi;
  workspaceId?: string | null;
  /** The note this design belongs to, when the caller already knows it. */
  noteId?: string | null;
  /** The task item id, when the caller knows it under that name. */
  itemId?: string | null;
  /** Labels of the agent asking for the design (e.g. `project-notes.item-id`). */
  labels?: Readonly<Record<string, string>> | null;
  /** Workspace metadata when the caller already read it; otherwise read through `paseo`. */
  metadata?: Readonly<Record<string, unknown>> | null;
}

export interface EnsuredDesign {
  designKey: string;
  /** The absolute folder holding this workspace's designs. */
  directory: string;
  created: boolean;
  migrated: boolean;
}

// i18n-ignore
const README = `# Paseo designs

设计稿仓库：Paseo Design canvas 插件的全部设计都在这里，一个任务（一条手记）一个目录。

## 目录

\`\`\`
designs/
  note-<手记 id>/       # 归属于某条手记的设计
    canvas.json         # 标记：这个目录是一份设计工作区
    README.md           # 给 agent 的约定
    <slug>/             # 一份设计：design.json、各画板页面、comments.json
    .trash/             # 已删除的设计，不进 git
  ws-<hash>/            # 没有手记归属的 Space
\`\`\`

- 目录名就是 designKey：\`note-<itemId>\` 优先，否则 \`ws-<sha256(workspaceDir)[:12]>\`。
- 索引在 \`$PASEO_HOME/plugin-data/project-notes/canvas-registry.json\`（默认 \`~/.paseo\`）。
  git 目录是真相，索引丢了可以按目录重建。
- 工作区的 \`design/\` 不再是软链：插件按 registry 把 \`designRoot()\` 解析到这里的对应目录。
- 旧 Space 的 \`design/\` 在第一次初始化时被复制进来，原目录保留。

## 手动维护

\`\`\`sh
cd "$PASEO_DESIGN_REPO"     # 未设置时为已配置的设计仓库路径（默认 $PASEO_HOME/plugin-data/project-notes/designs-workspace）
git status --short          # 看未提交的改动
git add -A -- designs/<key> ':!**/.env*' ':!**/*.pem' ':!**/*.key'
git commit -m "design: <slug>"
git push                    # 同步到远端，默认分支 main
\`\`\`

插件在写入设计后会自动提交（5s 静默去抖），push 失败只记待推送，不阻塞设计。
`;

/**
 * The repository's ignore rules, merged line by line so a user's own entries survive. Credentials are
 * ignored as well as filtered at commit time, so they never even appear as untracked changes.
 */
const IGNORE_RULES = ["**/.trash/", "**/.import-*/", "*.tmp", ".env*", "*.pem", "*.key"];

/** Creates the repository once per location: git, README and .gitignore. */
let ensured: { repo: string; task: Promise<string> } | null = null;

export function ensureRepo(): Promise<string> {
  const configured = registry.repoPath();
  if (ensured?.repo !== configured) {
    const task = (async () => {
      const repo = configured;
      await mkdir(path.join(repo, "designs"), { recursive: true });
      const readme = path.join(repo, README_FILE);
      if (!(await exists(readme))) await writeFile(readme, README, "utf8");
      await mergeIgnore(path.join(repo, ".gitignore"));
      if (!(await exists(path.join(repo, ".git")))) await run("git", ["init", "-b", "main"], { cwd: repo });
      return repo;
    })().catch((error: unknown) => {
      if (ensured?.task === task) ensured = null;
      throw error;
    });
    ensured = { repo: configured, task };
  }
  return ensured.task;
}

/** Adds the rules the plugin needs to an existing .gitignore without touching the user's lines. */
async function mergeIgnore(file: string): Promise<void> {
  let current = "";
  try {
    current = await readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const lines = current.split("\n");
  const present = new Set(lines.map((line) => line.trim()));
  const missing = IGNORE_RULES.filter((rule) => !present.has(rule));
  if (missing.length === 0 && current !== "") return;
  const body = [...lines.filter((line, index) => line !== "" || index < lines.length - 1), ...missing];
  await writeFile(file, `${body.join("\n").replace(/\n+$/, "")}\n`, "utf8");
}

async function exists(file: string): Promise<boolean> {
  try {
    await lstat(file);
    return true;
  } catch {
    return false;
  }
}

/** `note-<id>` from an explicit id, which may already carry the `note-` prefix. */
function noteKeyFrom(value: string | null | undefined): string | null {
  const trimmed = typeof value === "string" ? value.trim() : "";
  if (!trimmed) return null;
  const key = trimmed.startsWith("note-") ? trimmed : `note-${trimmed}`;
  return registry.isValidDesignKey(key) ? key : null;
}

/** The design key named by an agent's labels, when it has one. */
export function designKeyFromLabels(labels: Readonly<Record<string, string>> | null | undefined): string | null {
  return noteKeyFrom(labels?.[NOTE_LABEL]);
}

/** The labels of one agent in a workspace, for callers that only hold the agent id. */
export async function agentLabels(
  paseo: PaseoApi | undefined,
  workspaceId: string | null | undefined,
  agentId: string,
): Promise<Record<string, string>> {
  if (!paseo || !workspaceId) return {};
  try {
    const result = await paseo.agents.list({});
    for (const entry of result.entries) {
      if (entry.agent.id !== agentId) continue;
      if (entry.agent.workspaceId && entry.agent.workspaceId !== workspaceId) continue;
      return { ...entry.agent.labels };
    }
  } catch {
    // The agent list is unavailable; fall back to metadata or the folder on disk.
  }
  return {};
}

async function workspaceMetadata(options: EnsureDesignOptions): Promise<Readonly<Record<string, unknown>>> {
  if (options.metadata) return options.metadata;
  if (!options.paseo || !options.workspaceId) return {};
  try {
    const handle = options.paseo.workspaces.ref(options.workspaceId);
    await handle.refresh();
    return (handle.metadata ?? {}) as Readonly<Record<string, unknown>>;
  } catch {
    return {};
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Parses `design.keys`, accepting the JSON string paseo stores and tolerating broken JSON. */
function parseDesignKeys(value: unknown): Record<string, string> | null {
  let raw: unknown = value;
  if (typeof raw === "string") {
    if (!raw.trim()) return null;
    try {
      raw = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  if (!isRecord(raw)) return null;
  const out: Record<string, string> = {};
  for (const [itemId, entry] of Object.entries(raw)) {
    if (typeof entry !== "string") continue;
    const trimmed = entry.trim();
    const key = registry.isValidDesignKey(trimmed) ? trimmed : noteKeyFrom(trimmed);
    if (key && itemId.trim()) out[itemId.trim()] = key;
  }
  return out;
}

/** The legacy single `design.key`, kept for Spaces created before the per-task map. */
function legacyKeyFromMetadata(metadata: Readonly<Record<string, unknown>>): string | null {
  const value = metadata[DESIGN_KEY_METADATA];
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return registry.isValidDesignKey(trimmed) ? trimmed : null;
}

/** `note-<id>` from the labels of the agents in the workspace, only when they all agree. */
async function keyFromAgents(options: EnsureDesignOptions): Promise<string | null> {
  if (!options.paseo || !options.workspaceId) return null;
  try {
    const result = await options.paseo.agents.list({});
    const keys = new Set<string>();
    for (const entry of result.entries) {
      if (entry.agent.workspaceId && entry.agent.workspaceId !== options.workspaceId) continue;
      const key = designKeyFromLabels(entry.agent.labels);
      if (key) keys.add(key);
    }
    return keys.size === 1 ? [...keys][0]! : null;
  } catch {
    return null;
  }
}

/** A design key that does not depend on paseo: the workspace's own path. */
function keyFromDirectory(workspaceRoot: string): string {
  const digest = createHash("sha256").update(path.resolve(workspaceRoot)).digest("hex").slice(0, 12);
  return `ws-${digest}`;
}

/**
 * The folder a workspace's designs live in, created in the repository when missing. The key belongs
 * to a task, not the folder: explicit id -> agent label -> `design.keys` map -> legacy `design.key`
 * -> the single key registered for the folder -> a directory hash for old unbound workspaces.
 * An older `design/` folder with content is copied in and left where it is.
 */
export async function ensureDesign(workspaceRoot: string, options: EnsureDesignOptions = {}): Promise<EnsuredDesign> {
  const root = path.resolve(workspaceRoot);
  const dirEntries = registry.entriesForDir(root);
  const metadata = await workspaceMetadata(options);
  const keyMap = parseDesignKeys(metadata[DESIGN_KEYS_METADATA]);

  let designKey = noteKeyFrom(options.noteId) ?? noteKeyFrom(options.itemId);
  if (!designKey) designKey = designKeyFromLabels(options.labels);
  if (!designKey) designKey = await keyFromAgents(options);

  if (!designKey && keyMap && Object.keys(keyMap).length > 0) {
    const keys = [...new Set(Object.values(keyMap))];
    if (keys.length === 1) {
      designKey = keys[0]!;
    } else {
      throw new Error(
        `Workspace ${options.workspaceId ?? root} is shared by ${keys.length} design tasks; pass itemId or noteId to choose one`,
      );
    }
  }
  if (!designKey) designKey = legacyKeyFromMetadata(metadata);
  if (!designKey) {
    if (dirEntries.length === 1) {
      designKey = dirEntries[0]!.designKey;
    } else if (dirEntries.length > 1) {
      throw new Error(
        `Workspace folder ${root} is shared by ${dirEntries.length} design keys; pass itemId or noteId to choose one`,
      );
    }
  }
  if (!designKey) {
    if (keyMap && Object.keys(keyMap).length > 0) {
      throw new Error(
        `Workspace ${options.workspaceId ?? root} has design.keys but none for this task; refusing to fall back to a directory-hash key`,
      );
    }
    designKey = keyFromDirectory(root);
  }
  const noteId = designKey.startsWith("note-") ? designKey.slice("note-".length) : null;

  const repo = await ensureRepo();
  const known = registry.entryForKey(designKey);
  const dir = known?.dir && registry.isValidDesignDir(known.dir) ? known.dir : registry.designDirFor(designKey);
  const directory = path.join(repo, dir);
  const directoryExisted = await exists(directory);
  await mkdir(directory, { recursive: true });

  const marker = path.join(directory, CANVAS_FILE);
  const created = !(await exists(marker));
  let migrated = false;
  let agents: Record<string, string> = {};
  if (created) {
    await writeFile(marker, `${JSON.stringify({ version: 1, designKey }, null, 2)}\n`, "utf8");
    // The registry has no record of this workspace yet, so its old folder is still the truth.
    if (dirEntries.length === 0) {
      const legacy = path.join(root, DESIGN_DIR);
      let legacyInfo: Stats | null = null;
      try {
        legacyInfo = await lstat(legacy);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
      if (legacyInfo?.isDirectory() && !legacyInfo.isSymbolicLink()) {
        agents = await legacyAgents(legacy);
        try {
          migrated = await copyLegacy(legacy, directory);
        } catch (error) {
          // A half-written migration must not claim the folder: retrying starts from a clean one.
          if (!directoryExisted) await rm(directory, { recursive: true, force: true });
          throw error;
        }
      }
    }
  }

  registry.claimWorkspaceDir(designKey, root);
  registry.upsertEntry({
    designKey,
    kind: noteId ? "note" : "workspace",
    noteId,
    workspaceIds: options.workspaceId ? [options.workspaceId] : [],
    workspaceDirs: [root],
    agents,
    state: "active",
  });
  await registry.flushRegistry();
  return { designKey, directory, created, migrated };
}

/** The agents the old canvas.json remembered, so they survive the move to the registry. */
async function legacyAgents(legacy: string): Promise<Record<string, string>> {
  try {
    const parsed = canvasFileSchema.safeParse(JSON.parse(await readFile(path.join(legacy, CANVAS_FILE), "utf8")));
    return parsed.success ? (parsed.data.agents ?? {}) : {};
  } catch {
    return {};
  }
}

/** Copies an older `design/` folder in, leaving it where it is and skipping what is regenerated. */
async function copyLegacy(legacy: string, directory: string): Promise<boolean> {
  try {
    await cp(legacy, directory, {
      recursive: true,
      force: false,
      errorOnExist: false,
      filter: (source) => {
        const name = path.basename(source);
        return name !== TRASH_DIR && name !== CANVAS_FILE && name !== README_FILE;
      },
    });
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw new Error(`Could not move the old ${DESIGN_DIR}/ into ${directory}: ${error instanceof Error ? error.message : String(error)}`);
  }
}
