import type { BoardItem, NoteFields } from "../shared/board";
import { effectiveItemPoolId } from "../shared/display-labels";

export type Editor = { original: BoardItem | null; projectId: string; fields: NoteFields };

export function editorFor(item: BoardItem): Editor {
  return {
    original: item,
    projectId: item.projectId,
    fields: {
      kind: item.kind,
      title: item.title,
      body: item.body,
      status: item.status,
      priority: item.priority,
      pinned: item.pinned,
      parentId: item.parentId ?? null,
      ...(item.due !== undefined ? { due: item.due } : {}),
      ...(item.tags !== undefined ? { tags: item.tags } : {}),
      ...(item.source !== undefined ? { source: item.source } : {}),
      poolId: effectiveItemPoolId(item),
      ...(item.repoId !== undefined ? { repoId: item.repoId } : {}),
      ...(item.workType ? { workType: item.workType } : {}),
    },
  };
}
