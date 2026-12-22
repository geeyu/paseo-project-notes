import Fuse, { type Expression } from "fuse.js";
import { t } from "../shared/text";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { INBOX_PROJECT_ID } from "../shared/board";
import type { BoardStore } from "./store";
import { boardProjects, type ProjectDirectory } from "./dashboard";
import { noteContext, templateVariables, type ComposerNote } from "../shared/composer";

const LIMIT = 40;

/**
 * Full-text prompt & note search for the chat composer, backed by SQLite FTS5 (`trigram` + `bm25`)
 * in `BoardStore` with Fuse.js typo-tolerant fallback on zero exact hits.
 */
export class ComposerLibrary {
  constructor(private readonly store: BoardStore, private readonly projects: ProjectDirectory) {}

  async search(paseo: PluginHandlerContext["paseo"], query: string, promptsOnly: boolean) {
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

    const decorate = (item: (typeof matches)[number]["item"]): ComposerNote => ({
      ...item,
      projectName: names.get(item.projectId) ?? fallbackProjectName,
    });

    let found: ComposerNote[];
    if (matches.length > 0) {
      matches.sort(
        (a, b) =>
          Number(b.item.pinned) - Number(a.item.pinned)
          || a.rank - b.rank
          || b.item.updatedAt.localeCompare(a.item.updatedAt)
          || a.item.id.localeCompare(b.item.id),
      );
      found = matches.map(entry => decorate(entry.item));
    } else if (allActive && allActive.length > 0) {
      const needle = query.trim().toLocaleLowerCase();
      const terms = needle.split(/\s+/).filter(Boolean);
      const candidates = allActive.map(item => {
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

    return { items: found.slice(0, LIMIT), truncated: found.length > LIMIT, unavailable: scope.unavailableCount };
  }

  async attachments(paseo: PluginHandlerContext["paseo"], query: string) {
    const result = await this.search(paseo, query, false);
    return {
      items: result.items.map(item => ({
        id: `${item.projectId}:${item.id}`,
        identifier: t("serverComposer.identifier", { id: item.id.slice(0, 8) }),
        title: item.title,
        subtitle: t(templateVariables(item.body).length ? "serverComposer.subtitleTemplate" : "serverComposer.subtitle", {
          project: item.projectName,
          kind: { task: t("serverComposer.task"), prompt: t("serverComposer.prompt"), idea: t("serverComposer.idea") }[item.kind],
        }),
        url: `paseo-notes://note/${encodeURIComponent(item.projectId)}/${item.id}`,
        text: noteContext(item),
        resourceType: t("serverComposer.resourceType"),
      })),
    };
  }
}
