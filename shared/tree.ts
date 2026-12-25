/**
 * Pure zero-dependency infinite-depth WorkNode tree, rollup, cycle-guard, and hierarchy helpers.
 * Shared identically by server, client, CLI, and unit tests.
 */

export interface WorkTreeItemLike {
  id: string;
  parentId?: string | null;
  status: "inbox" | "todo" | "doing" | "done";
  priority?: "normal" | "high";
  pinned?: boolean;
  createdAt?: string;
  updatedAt?: string;
}

export interface WorkTreeRollup {
  totalDescendants: number;
  doneDescendants: number;
  doingDescendants: number;
  todoDescendants: number;
  inboxDescendants: number;
  /** Percentage 0–100 across all descendants (0 when there are no descendants). */
  progressPct: number;
  hasActiveDescendant: boolean;
}

export interface WorkTreeNode<T extends WorkTreeItemLike = WorkTreeItemLike> {
  item: T;
  depth: number;
  ancestorIds: string[];
  children: WorkTreeNode<T>[];
  rollup: WorkTreeRollup;
}

const STATUS_RANK: Record<WorkTreeItemLike["status"], number> = {
  doing: 3,
  todo: 2,
  inbox: 1,
  done: 0,
};

export function defaultWorkNodeCompare(a: WorkTreeItemLike, b: WorkTreeItemLike): number {
  const pinDiff = Number(Boolean(b.pinned)) - Number(Boolean(a.pinned));
  if (pinDiff !== 0) return pinDiff;
  const rankDiff = STATUS_RANK[b.status] - STATUS_RANK[a.status];
  if (rankDiff !== 0) return rankDiff;
  const prioDiff = Number(b.priority === "high") - Number(a.priority === "high");
  if (prioDiff !== 0) return prioDiff;
  const timeDiff = (b.updatedAt ?? b.createdAt ?? "").localeCompare(a.updatedAt ?? a.createdAt ?? "");
  if (timeDiff !== 0) return timeDiff;
  return a.id.localeCompare(b.id);
}

/** Collects every descendant UUID of `rootId` with cycle protection. */
export function collectDescendantIds(
  items: readonly { id: string; parentId?: string | null }[],
  rootId: string,
): Set<string> {
  const childrenByParent = new Map<string, string[]>();
  for (const item of items) {
    if (!item.parentId || item.parentId === item.id) continue;
    const list = childrenByParent.get(item.parentId);
    if (list) list.push(item.id);
    else childrenByParent.set(item.parentId, [item.id]);
  }
  const seen = new Set<string>();
  const stack = [...(childrenByParent.get(rootId) ?? [])];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (cur === rootId || seen.has(cur)) continue;
    seen.add(cur);
    const kids = childrenByParent.get(cur);
    if (kids) {
      for (const kid of kids) stack.push(kid);
    }
  }
  return seen;
}

/** Returns true if setting `nodeId.parentId = nextParentId` would create a self-loop or cycle. */
export function wouldCreateCycle(
  items: readonly { id: string; parentId?: string | null }[],
  nodeId: string,
  nextParentId: string | null | undefined,
): boolean {
  if (!nextParentId) return false;
  if (nextParentId === nodeId) return true;
  const byId = new Map(items.map(item => [item.id, item]));
  const visited = new Set<string>([nodeId]);
  let cursor: string | null | undefined = nextParentId;
  let guard = 0;
  while (cursor && guard < 512) {
    if (visited.has(cursor)) return true;
    visited.add(cursor);
    cursor = byId.get(cursor)?.parentId ?? null;
    guard += 1;
  }
  return false;
}

/** Returns ordered ancestors from top-most root down to the direct parent of `nodeId` (excluding `nodeId`). */
export function ancestorChain<T extends { id: string; parentId?: string | null }>(
  items: readonly T[],
  nodeId: string,
): T[] {
  const byId = new Map(items.map(item => [item.id, item]));
  const start = byId.get(nodeId);
  if (!start) return [];
  const chain: T[] = [];
  const visited = new Set<string>([nodeId]);
  let cursor = start.parentId ?? null;
  let guard = 0;
  while (cursor && guard < 512) {
    if (visited.has(cursor)) break;
    visited.add(cursor);
    const parent = byId.get(cursor);
    if (!parent) break;
    chain.push(parent);
    cursor = parent.parentId ?? null;
    guard += 1;
  }
  return chain.reverse();
}

/** Computes the next `parentId` when promoting `nodeId` one level up. Returns `undefined` if already at root. */
export function computePromoteParent(
  items: readonly { id: string; parentId?: string | null }[],
  nodeId: string,
): string | null | undefined {
  const byId = new Map(items.map(item => [item.id, item]));
  const node = byId.get(nodeId);
  if (!node || !node.parentId) return undefined;
  const parent = byId.get(node.parentId);
  if (!parent) return null;
  const grandParentId = parent.parentId ?? null;
  if (grandParentId === nodeId) return null;
  return grandParentId;
}

/**
 * Computes the next `parentId` when demoting `nodeId` under its preceding sibling (or explicit `targetSiblingId`).
 * Returns `null` when no valid sibling target exists.
 */
export function computeDemoteParent(
  items: readonly { id: string; parentId?: string | null }[],
  nodeId: string,
  options: { targetSiblingId?: string | null; orderedSiblingIds?: readonly string[] } = {},
): string | null {
  const byId = new Map(items.map(item => [item.id, item]));
  const node = byId.get(nodeId);
  if (!node) return null;
  const currentParent = node.parentId ?? null;

  if (options.targetSiblingId) {
    const target = byId.get(options.targetSiblingId);
    if (!target || target.id === nodeId) return null;
    if (wouldCreateCycle(items, nodeId, target.id)) return null;
    return target.id;
  }

  const siblings = options.orderedSiblingIds
    ? options.orderedSiblingIds.filter(id => {
        const entry = byId.get(id);
        return Boolean(entry && (entry.parentId ?? null) === currentParent);
      })
    : items.filter(entry => (entry.parentId ?? null) === currentParent).map(entry => entry.id);

  const idx = siblings.indexOf(nodeId);
  if (idx <= 0) return null;
  const prevSiblingId = siblings[idx - 1]!;
  if (wouldCreateCycle(items, nodeId, prevSiblingId)) return null;
  return prevSiblingId;
}

function emptyRollup(): WorkTreeRollup {
  return {
    totalDescendants: 0,
    doneDescendants: 0,
    doingDescendants: 0,
    todoDescendants: 0,
    inboxDescendants: 0,
    progressPct: 0,
    hasActiveDescendant: false,
  };
}

/**
 * Builds a cycle-safe, infinite-depth WorkNode tree with automatic Notion-style Rollups.
 * Items whose `parentId` points outside `items` (or participates in a corrupted cycle) safely become roots.
 */
export function buildWorkTree<T extends WorkTreeItemLike>(
  items: readonly T[],
  compare: (a: T, b: T) => number = defaultWorkNodeCompare,
): WorkTreeNode<T>[] {
  const byId = new Map<string, T>();
  for (const item of items) byId.set(item.id, item);

  // Resolve safe parent links (drop missing, self, or cyclic links).
  const safeParent = new Map<string, string | null>();
  for (const item of items) {
    const rawParent = item.parentId ?? null;
    if (!rawParent || rawParent === item.id || !byId.has(rawParent)) {
      safeParent.set(item.id, null);
      continue;
    }
    // Check if walking up from rawParent hits item.id or any already-detected cycle.
    const visited = new Set<string>([item.id]);
    let cur: string | null = rawParent;
    let cyclic = false;
    let guard = 0;
    while (cur && guard < 512) {
      if (visited.has(cur)) {
        cyclic = true;
        break;
      }
      visited.add(cur);
      const p = byId.get(cur);
      cur = p?.parentId ?? null;
      if (cur && !byId.has(cur)) cur = null;
      guard += 1;
    }
    safeParent.set(item.id, cyclic ? null : rawParent);
  }

  const childrenMap = new Map<string, T[]>();
  const rootItems: T[] = [];
  for (const item of items) {
    const pid = safeParent.get(item.id) ?? null;
    if (!pid) {
      rootItems.push(item);
    } else {
      const list = childrenMap.get(pid);
      if (list) list.push(item);
      else childrenMap.set(pid, [item]);
    }
  }

  rootItems.sort(compare);
  for (const list of childrenMap.values()) list.sort(compare);

  const attached = new Set<string>();
  const buildNode = (item: T, depth: number, ancestorIds: string[]): WorkTreeNode<T> => {
    attached.add(item.id);
    const childAncestors = [...ancestorIds, item.id];
    const directChildren = (childrenMap.get(item.id) ?? []).filter(child => !attached.has(child.id));
    const childNodes = directChildren.map(child => buildNode(child, depth + 1, childAncestors));

    const rollup = emptyRollup();
    for (const childNode of childNodes) {
      rollup.totalDescendants += 1 + childNode.rollup.totalDescendants;
      rollup.doneDescendants += (childNode.item.status === "done" ? 1 : 0) + childNode.rollup.doneDescendants;
      rollup.doingDescendants += (childNode.item.status === "doing" ? 1 : 0) + childNode.rollup.doingDescendants;
      rollup.todoDescendants += (childNode.item.status === "todo" ? 1 : 0) + childNode.rollup.todoDescendants;
      rollup.inboxDescendants += (childNode.item.status === "inbox" ? 1 : 0) + childNode.rollup.inboxDescendants;
    }
    rollup.progressPct = rollup.totalDescendants > 0
      ? Math.round((rollup.doneDescendants / rollup.totalDescendants) * 100)
      : 0;
    rollup.hasActiveDescendant = rollup.doingDescendants > 0 || rollup.todoDescendants > 0 || rollup.inboxDescendants > 0;

    return {
      item,
      depth,
      ancestorIds,
      children: childNodes,
      rollup,
    };
  };

  const roots = rootItems.map(item => buildNode(item, 0, []));
  // Safety net: any disconnected cyclic component not reached from roots is promoted to root so zero items vanish.
  for (const item of [...items].sort(compare)) {
    if (!attached.has(item.id)) {
      roots.push(buildNode(item, 0, []));
    }
  }
  return roots;
}

/** Flattens a tree in DFS visual order while respecting collapsed parent IDs. */
export function flattenWorkTree<T extends WorkTreeItemLike>(
  roots: readonly WorkTreeNode<T>[],
  collapsedIds?: ReadonlySet<string>,
): WorkTreeNode<T>[] {
  const out: WorkTreeNode<T>[] = [];
  const visit = (nodes: readonly WorkTreeNode<T>[]) => {
    for (const node of nodes) {
      out.push(node);
      if (node.children.length > 0 && !collapsedIds?.has(node.item.id)) {
        visit(node.children);
      }
    }
  };
  visit(roots);
  return out;
}

/** Computes a quick lookup map from `item.id` to its `WorkTreeRollup`. */
export function indexWorkTreeRollups<T extends WorkTreeItemLike>(
  items: readonly T[],
): Map<string, WorkTreeRollup> {
  const roots = buildWorkTree(items);
  const map = new Map<string, WorkTreeRollup>();
  const walk = (nodes: readonly WorkTreeNode<T>[]) => {
    for (const node of nodes) {
      map.set(node.item.id, node.rollup);
      if (node.children.length > 0) walk(node.children);
    }
  };
  walk(roots);
  return map;
}
