import Fuse, { type Expression } from "fuse.js";
import { t } from "../shared/text";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { INBOX_PROJECT_ID } from "../shared/board";
import type { BoardStore } from "./store";
import { boardProjects, type ProjectDirectory } from "./dashboard";
import { noteContext, templateVariables, type ComposerNote } from "../shared/composer";

const LIMIT = 40;
/** The store caches JSON; normalized search text is rebuilt only for boards whose content token changed. */
export class ComposerLibrary {
  private indexes = new Map<string, { token: string; items: { item: ComposerNote; search: string }[]; name: string }>();
  constructor(private readonly store: BoardStore, private readonly projects: ProjectDirectory) {}
  async search(paseo: PluginHandlerContext["paseo"], query: string, promptsOnly: boolean) {
    const { entries, unavailable } = await this.store.readEntries();
    // Only wait on daemon project names when a non-inbox board actually has candidate items; otherwise return immediately
    // from cached project names (and warm the directory in the background).
    const needsProjects = entries.some(entry => entry.snapshot.projectId !== INBOX_PROJECT_ID
      && entry.snapshot.items.some(item => !item.deletedAt && (!promptsOnly || item.kind === "prompt")));
    const projects = needsProjects
      ? await this.projects.listStaleWhileRevalidate(paseo)
      : (this.projects.peek() ?? []);
    const names = new Map(boardProjects(projects).map(project => [project.id, project.name]));
    const live = new Set(entries.map(entry => entry.snapshot.projectId));
    for (const id of this.indexes.keys()) if (!live.has(id)) this.indexes.delete(id);
    const needle = query.trim().toLocaleLowerCase();
    const terms = needle ? needle.split(/\s+/).filter(Boolean) : [];
    const candidates: { item: ComposerNote; search: string }[] = [];
    for (const entry of entries) {
      const id = entry.snapshot.projectId, name = names.get(id) ?? t("serverComposer.historicalProject");
      let index = this.indexes.get(id);
      if (!index || index.token !== entry.token || index.name !== name) {
        index = { token: entry.token, name, items: entry.snapshot.items.filter(item => !item.deletedAt).map(item => ({ item: { ...item, projectName: name }, search: `${item.title}\n${item.body}\n${name}`.toLocaleLowerCase() })) };
        this.indexes.set(id, index);
      }
      for (const candidate of index.items) if (!promptsOnly || candidate.item.kind === "prompt") candidates.push(candidate);
    }
    let found: ComposerNote[];
    if (terms.length === 0) {
      found = candidates.map(entry => entry.item);
      found.sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id));
    } else {
      const exact = candidates.filter(entry => terms.every(term => entry.search.includes(term))).map(entry => entry.item);
      if (exact.length > 0) {
        found = exact;
        found.sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id));
      } else if (needle.length >= 3 && candidates.length > 0) {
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
    }
    return { items: found.slice(0, LIMIT), truncated: found.length > LIMIT, unavailable: unavailable.length };
  }
  async attachments(paseo: PluginHandlerContext["paseo"], query: string) {
    const result = await this.search(paseo, query, false);
    return { items: result.items.map(item => ({
      id: `${item.projectId}:${item.id}`, identifier: t("serverComposer.identifier", { id: item.id.slice(0, 8) }), title: item.title,
      subtitle: t(templateVariables(item.body).length ? "serverComposer.subtitleTemplate" : "serverComposer.subtitle", { project: item.projectName, kind: { task: t("serverComposer.task"), prompt: t("serverComposer.prompt"), idea: t("serverComposer.idea") }[item.kind] }),
      url: `paseo-notes://note/${encodeURIComponent(item.projectId)}/${item.id}`,
      text: noteContext(item), resourceType: t("serverComposer.resourceType"),
    })) };
  }
}
