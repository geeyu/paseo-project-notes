import { useRpc } from "@getpaseo/plugin/client";
import { useCallback, useSyncExternalStore } from "react";
import { INBOX_PROJECT_ID, type BoardItem, type BoardSnapshot } from "../shared/board";
import { templateVariables } from "../shared/composer";
import type { PromptItem } from "../shared/prompts";
import { QUICK_LIMIT, quickEntries, quickRef, quickSettingsRpc, type QuickEntry } from "../shared/quick";
import { t } from "../shared/text";
import type { QuickStore } from "./quick-store";

/** Whether a prompt needs its {{variables}} filled before it can go out (the picker's own test). */
export const isTemplate = (item: Pick<BoardItem | PromptItem, "title" | "body">) => templateVariables(item.body || item.title).length > 0;

/** A note's place in the list, as `quickRef` names an entry. */
const noteRef = (item: Pick<BoardItem, "projectId" | "id">) => `${item.projectId}:${item.id}`;

/** A decoupled PromptStore item as a quick prompt entry (retaining its UUID so quickNoteRpc stays compatible). */
export function promptEntryFor(prompt: PromptItem, projectId = INBOX_PROJECT_ID): QuickEntry {
  return {
    projectId,
    itemId: prompt.id,
    label: prompt.title,
    template: isTemplate(prompt),
    hidden: prompt.deletedAt !== null,
    revision: prompt.revision,
  };
}

/** A note as a quick prompt entry, from the board's copy of it. */
export function entryFor(item: BoardItem): QuickEntry {
  return { projectId: item.projectId, itemId: item.id, label: item.title, template: isTemplate(item), hidden: item.deletedAt !== null || item.kind !== "prompt", revision: item.revision };
}

/**
 * Syncs quick prompt entries against the decoupled `PromptStore` (matching by preserved prompt UUID),
 * keeping titles, {{variables}} status and soft-delete visibility in lockstep without scanning boards.
 */
export function quickCorrectionsFromPrompts(entries: readonly QuickEntry[], prompts: readonly PromptItem[]): QuickEntry[] | null {
  const byId = new Map<string, PromptItem>();
  for (const prompt of prompts) byId.set(prompt.id, prompt);
  let changed = false;
  const next = entries.map(entry => {
    const prompt = byId.get(entry.itemId);
    if (!prompt || prompt.revision <= entry.revision) return entry;
    const fresh = promptEntryFor(prompt, entry.projectId);
    if (fresh.label === entry.label && fresh.template === entry.template && fresh.hidden === entry.hidden) return entry;
    changed = true;
    return fresh;
  });
  return changed ? next : null;
}

/**
 * Entries brought in line with the board: title, {{variables}}, trash or kind. Only from a copy of the note newer than
 * the entry, so an app whose board is a few seconds old never undoes what another app just saved. A note missing from
 * a board is left alone (that copy may predate it); deleting it for good removes its entry where that happens.
 */
export function quickCorrections(entries: readonly QuickEntry[], boards: readonly BoardSnapshot[]): QuickEntry[] | null {
  const items = new Map<string, BoardItem>();
  for (const board of boards) for (const item of board.items) items.set(noteRef(item), item);
  let changed = false;
  const next = entries.map(entry => {
    const item = items.get(quickRef(entry));
    if (!item || item.revision <= entry.revision) return entry;
    const fresh = entryFor(item);
    if (fresh.label === entry.label && fresh.template === entry.template && fresh.hidden === entry.hidden) return entry;
    changed = true;
    return fresh;
  });
  return changed ? next : null;
}

/** The live list (hidden entries included), re-rendering when any app changes it. */
export function useQuickList(store: QuickStore | undefined): QuickEntry[] {
  const subscribe = useCallback((listener: () => void) => store ? store.subscribe(listener) : () => undefined, [store]);
  useSyncExternalStore(subscribe, () => store?.version() ?? -1, () => store?.version() ?? -1);
  return store?.entries() ?? [];
}

/**
 * Saves a change against the revision the list was read at. When another app saved first, the change is applied to
 * that newer list instead (three tries). `change` returns null when there is nothing to do.
 */
export function useQuickSave(store: QuickStore | undefined) {
  const read = useRpc(quickSettingsRpc.read), write = useRpc(quickSettingsRpc.write);
  return useCallback(async (change: (entries: QuickEntry[]) => QuickEntry[] | null): Promise<boolean> => {
    if (!store) return false;
    let entries = store.entries(), revision = store.revision();
    for (let attempt = 0; attempt < 3; attempt++) {
      if (revision === null || attempt > 0) {
        const current = await read({});
        revision = current.revision; entries = current.status === "ready" ? quickEntries(current.values) : [];
      }
      const next = change(entries);
      if (!next) return false;
      const result = await write({ revision, values: { prompts: next } });
      if (result.status === "saved") { store.adopt(result.values, result.revision); return true; }
      if (result.status === "invalid") throw new Error(t("quick.invalid", { error: result.error.slice(0, 300) }));
    }
    throw new Error(t("quick.conflict"));
  }, [store, read, write]);
}

/** The changes a user makes to the list: add or remove a prompt, move one, drop one. */
export const quickChanges = {
  toggle: (item: BoardItem, on: boolean) => (entries: QuickEntry[]) => {
    const ref = noteRef(item), present = entries.some(entry => quickRef(entry) === ref || entry.itemId === item.id);
    if (on) return present ? entries.filter(entry => quickRef(entry) !== ref && entry.itemId !== item.id) : null;
    if (present) return null;
    if (entries.length >= QUICK_LIMIT) throw new Error(t("quick.full", { count: QUICK_LIMIT }));
    return [...entries, entryFor(item)];
  },
  togglePrompt: (prompt: PromptItem, on: boolean) => (entries: QuickEntry[]) => {
    const present = entries.some(entry => entry.itemId === prompt.id);
    if (on) return present ? entries.filter(entry => entry.itemId !== prompt.id) : null;
    if (present) return null;
    if (entries.length >= QUICK_LIMIT) throw new Error(t("quick.full", { count: QUICK_LIMIT }));
    return [...entries, promptEntryFor(prompt)];
  },
  move: (ref: string, delta: number) => (entries: QuickEntry[]) => {
    const index = entries.findIndex(entry => quickRef(entry) === ref), target = index + delta;
    if (index < 0 || target < 0 || target >= entries.length) return null;
    const next = [...entries], [moved] = next.splice(index, 1);
    next.splice(target, 0, moved!);
    return next;
  },
  remove: (refs: readonly string[]) => (entries: QuickEntry[]) => {
    const next = entries.filter(entry => !refs.includes(quickRef(entry)) && !refs.includes(entry.itemId));
    return next.length === entries.length ? null : next;
  },
};
