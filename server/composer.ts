import Fuse, { type Expression } from "fuse.js";
import { t } from "../shared/text";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { INBOX_PROJECT_ID } from "../shared/board";
import type { PromptItem } from "../shared/prompts-schema";
import type { BoardStore } from "./store";
import type { PromptStore } from "./prompt-store";
import { boardProjects, type ProjectDirectory } from "./dashboard";
import { noteContext, templateVariables, type ComposerNote } from "../shared/composer";

const LIMIT = 40;

function promptToComposerNote(prompt: PromptItem): ComposerNote {
  return {
    id: prompt.id,
    projectId: INBOX_PROJECT_ID,
    kind: "prompt",
    title: prompt.title,
    body: prompt.body,
    status: "todo",
    priority: "normal",
    pinned: prompt.pinned,
    due: null,
    tags: prompt.tags,
    source: null,
    parentId: null,
    poolId: null,
    completedAt: null,
    revision: prompt.revision,
    createdAt: prompt.createdAt,
    updatedAt: prompt.updatedAt,
    deletedAt: prompt.deletedAt,
    projectName: t("composer.libraryTitle"),
  };
}

function searchPromptItems(prompts: readonly PromptItem[], query: string): ComposerNote[] {
  const decorated = prompts.map(promptToComposerNote);
  const needle = query.trim().toLocaleLowerCase();
  const terms = needle ? needle.split(/\s+/).filter(Boolean) : [];

  if (terms.length === 0) {
    return decorated.sort(
      (a, b) =>
        Number(b.pinned) - Number(a.pinned)
        || b.updatedAt.localeCompare(a.updatedAt)
        || a.id.localeCompare(b.id),
    );
  }

  const exact: Array<{ item: ComposerNote; rank: number }> = [];
  for (const item of decorated) {
    const titleLower = item.title.toLocaleLowerCase();
    const bodyLower = item.body.toLocaleLowerCase();
    const tagsLower = (item.tags ?? []).join(" ").toLocaleLowerCase();
    const projectLower = item.projectName.toLocaleLowerCase();
    let score = 0;
    let matchedAll = true;
    for (const term of terms) {
      if (titleLower.includes(term)) score -= 3;
      else if (tagsLower.includes(term)) score -= 2;
      else if (bodyLower.includes(term)) score -= 1.5;
      else if (projectLower.includes(term)) score -= 0.5;
      else {
        matchedAll = false;
        break;
      }
    }
    if (matchedAll) exact.push({ item, rank: score });
  }

  if (exact.length > 0) {
    exact.sort(
      (a, b) =>
        Number(b.item.pinned) - Number(a.item.pinned)
        || a.rank - b.rank
        || b.item.updatedAt.localeCompare(a.item.updatedAt)
        || a.item.id.localeCompare(b.item.id),
    );
    return exact.map(entry => entry.item);
  }

  if (needle.length >= 3 && decorated.length > 0) {
    const candidates = decorated.map(item => ({
      item,
      search: `${item.title}\n${item.body}\n${(item.tags ?? []).join(" ")}\n${item.projectName}`.toLocaleLowerCase(),
    }));
    const fuse = new Fuse(candidates, {
      keys: [
        { name: "item.title", weight: 3 },
        { name: "item.projectName", weight: 2 },
        { name: "item.body", weight: 1.5 },
        { name: "search", weight: 1 },
      ],
      threshold: 0.35,
      ignoreLocation: true,
      minMatchCharLength: 2,
    });
    const results = terms.length === 1
      ? fuse.search(terms[0]!)
      : fuse.search({
        $and: terms.map<Expression>(term => ({
          $or: ["item.title", "item.projectName", "item.body", "search"].map<Expression>(key => ({ [key]: term })),
        })),
      });
    return results.map(result => result.item.item);
  }

  return [];
}

/**
 * Full-text prompt & note search for the chat composer.
 * Reads decoupled global prompts from `PromptStore` when wired (with automatic legacy migration)
 * and searches WorkNodes via SQLite FTS5 (`trigram` + `bm25`) in `BoardStore` with Fuse.js typo fallback.
 */
export class ComposerLibrary {
  constructor(
    private readonly store: BoardStore,
    private readonly projects: ProjectDirectory,
    private readonly prompts?: PromptStore,
  ) {}

  private async searchBoardNotes(
    paseo: PluginHandlerContext["paseo"],
    query: string,
    promptsOnly: boolean,
    excludePrompts: boolean,
  ): Promise<{ items: ComposerNote[]; unavailable: number }> {
    const scope = await this.store.prepareSearchScope(INBOX_PROJECT_ID, promptsOnly);
    // Only wait on daemon project names when a non-inbox board actually has candidate items; otherwise return immediately
    // from cached project names (and warm the directory in the background).
    const projects = scope.hasNonInboxCandidates
      ? await this.projects.listStaleWhileRevalidate(paseo)
      : (this.projects.peek() ?? []);
    const names = new Map(boardProjects(projects).map(project => [project.id, project.name]));
    const fallbackProjectName = t("serverComposer.historicalProject");

    const { matches, allActive } = await this.store.searchItems({
      query,
      eligibleProjectIds: scope.eligibleProjectIds,
      promptsOnly,
      projectNames: names,
      fallbackProjectName,
    });

    const filteredMatches = excludePrompts ? matches.filter(entry => entry.item.kind !== "prompt") : matches;
    const filteredActive = allActive ? (excludePrompts ? allActive.filter(item => item.kind !== "prompt") : allActive) : null;

    const decorate = (item: (typeof matches)[number]["item"]): ComposerNote => ({
      ...item,
      projectName: names.get(item.projectId) ?? fallbackProjectName,
    });

    let found: ComposerNote[];
    if (filteredMatches.length > 0) {
      filteredMatches.sort(
        (a, b) =>
          Number(b.item.pinned) - Number(a.item.pinned)
          || a.rank - b.rank
          || b.item.updatedAt.localeCompare(a.item.updatedAt)
          || a.item.id.localeCompare(b.item.id),
      );
      found = filteredMatches.map(entry => decorate(entry.item));
    } else if (filteredActive && filteredActive.length > 0) {
      const needle = query.trim().toLocaleLowerCase();
      const terms = needle.split(/\s+/).filter(Boolean);
      const candidates = filteredActive.map(item => {
        const decorated = decorate(item);
        return { item: decorated, search: `${item.title}\n${item.body}\n${decorated.projectName}`.toLocaleLowerCase() };
      });
      const fuse = new Fuse(candidates, {
        keys: [
          { name: "item.title", weight: 3 },
          { name: "item.projectName", weight: 2 },
          { name: "item.body", weight: 1.5 },
          { name: "search", weight: 1 },
        ],
        threshold: 0.35,
        ignoreLocation: true,
        minMatchCharLength: 2,
      });
      const results = terms.length === 1
        ? fuse.search(terms[0]!)
        : fuse.search({
          $and: terms.map<Expression>(term => ({
            $or: ["item.title", "item.projectName", "item.body", "search"].map<Expression>(key => ({ [key]: term })),
          })),
        });
      found = results.map(result => result.item.item);
    } else {
      found = [];
    }

    return { items: found, unavailable: scope.unavailableCount };
  }

  async search(paseo: PluginHandlerContext["paseo"], query: string, promptsOnly: boolean) {
    if (this.prompts && promptsOnly) {
      const file = await this.prompts.read({ includeDeleted: false });
      const found = searchPromptItems(file.prompts, query);
      return { items: found.slice(0, LIMIT), truncated: found.length > LIMIT, unavailable: 0 };
    }

    if (this.prompts) {
      const [promptFile, boardResult] = await Promise.all([
        this.prompts.read({ includeDeleted: false }),
        this.searchBoardNotes(paseo, query, false, true),
      ]);
      const promptItems = searchPromptItems(promptFile.prompts, query);
      const seen = new Set<string>();
      const combined: ComposerNote[] = [];
      for (const item of [...promptItems, ...boardResult.items]) {
        if (seen.has(item.id)) continue;
        seen.add(item.id);
        combined.push(item);
      }
      combined.sort(
        (a, b) =>
          Number(b.pinned) - Number(a.pinned)
          || b.updatedAt.localeCompare(a.updatedAt)
          || a.id.localeCompare(b.id),
      );
      return {
        items: combined.slice(0, LIMIT),
        truncated: combined.length > LIMIT,
        unavailable: boardResult.unavailable,
      };
    }

    const boardResult = await this.searchBoardNotes(paseo, query, promptsOnly, false);
    return {
      items: boardResult.items.slice(0, LIMIT),
      truncated: boardResult.items.length > LIMIT,
      unavailable: boardResult.unavailable,
    };
  }

  async attachments(paseo: PluginHandlerContext["paseo"], query: string) {
    const result = await this.search(paseo, query, false);
    const kindLabels = {
      task: t("serverComposer.task"),
      prompt: t("serverComposer.prompt"),
      idea: t("serverComposer.idea"),
    };
    return {
      items: result.items.map(item => ({
        id: `${item.projectId}:${item.id}`,
        identifier: t("serverComposer.identifier", { id: item.id.slice(0, 8) }),
        title: item.title,
        subtitle: t(templateVariables(item.body).length ? "serverComposer.subtitleTemplate" : "serverComposer.subtitle", {
          project: item.projectName,
          kind: item.kind === "task" && item.status === "inbox" ? kindLabels.idea : kindLabels[item.kind],
        }),
        url: `paseo-notes://note/${encodeURIComponent(item.projectId)}/${item.id}`,
        text: noteContext(item),
        resourceType: t("serverComposer.resourceType"),
      })),
    };
  }
}
