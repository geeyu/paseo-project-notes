import type { BoardItem, WriteBoardInput } from "../shared/board";

export interface BulkOperationInput {
  items: readonly BoardItem[];
  perform: (projectId: string, operation: WriteBoardInput["operation"], key?: string | null) => Promise<unknown | null>;
  setBusy: (busy: boolean) => void;
  operationOf: (item: BoardItem) => WriteBoardInput["operation"];
}

/** Runs one write per item, stopping at the first failure; returns how many succeeded. */
export async function runBulkBoardOperations({ items, perform, setBusy, operationOf }: BulkOperationInput): Promise<number> {
  if (!items.length) return 0;
  setBusy(true);
  let done = 0;
  try {
    for (const item of items) {
      const result = await perform(item.projectId, operationOf(item));
      if (!result) break;
      done++;
    }
  } finally {
    setBusy(false);
  }
  return done;
}
