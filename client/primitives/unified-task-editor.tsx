import type { PluginTheme } from "@getpaseo/plugin";
import { copyText, useToast } from "@getpaseo/plugin/client/ui";
import { QueryClientContext, QueryClientProvider } from "@tanstack/react-query";
import { useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { INBOX_PROJECT_ID, type BoardItem, type NoteFields } from "../../shared/board";
import { effectiveItemPoolId } from "../../shared/display-labels";
import { NO_REPO_ID } from "../../shared/launch";
import type { Pool } from "../../shared/taxonomy";
import { t } from "../../shared/text";
import { boundRepoIds, reposForPool } from "../board-selectors";
import type { CallRpc } from "../canvas/types";
import { EditorForm, editorFor, type Editor } from "../editor";
import { useI18n } from "../i18n-client";
import { errorMessage } from "../kit";
import { getTaskMutationService, writeBoardExecutorFromCallRpc } from "../mutations/task-mutation-service";
import { getPluginQueryClient, invalidateProjectNotesQueries, queryKeys, usePluginQueryClient } from "../queries/keys";

export function deriveTaskTitle(title: string, body: string): string {
  const trimmed = title.trim();
  if (trimmed) return trimmed.slice(0, 160);
  const firstLine = body
    .split(/\r?\n/)
    .map(line => line.replace(/^#+\s*/, "").trim())
    .find(Boolean);
  return (firstLine ?? t("cockpit.newTask")).slice(0, 160);
}

export function sanitizeRepoId(repoId: string | null | undefined): string | null {
  if (repoId === NO_REPO_ID) return NO_REPO_ID;
  return repoId && repoId !== INBOX_PROJECT_ID ? repoId : null;
}

export function resolveFilteredRepos(
  selectedPoolId: string | null,
  poolById: ReadonlyMap<string, Pool>,
  validRepos: readonly { id: string; name: string }[],
) {
  return boundRepoIds(selectedPoolId, poolById, validRepos).length > 0
    ? reposForPool(selectedPoolId, poolById, validRepos)
    : validRepos;
}

export function resolveDefaultRepoForPool(
  poolId: string,
  poolById: ReadonlyMap<string, Pool>,
  repoById: ReadonlyMap<string, { id: string; name: string }>,
  validRepos: readonly { id: string; name: string }[],
  fallback?: { subtaskRepoId?: string | null; projectlessSpace?: boolean },
): string | null {
  const pool = poolById.get(poolId);
  if (pool) {
    const firstBound = pool.repoIds?.find(id => repoById.has(id));
    if (firstBound) return firstBound;
    const subRepo = fallback?.subtaskRepoId;
    if (subRepo && subRepo !== INBOX_PROJECT_ID && subRepo !== NO_REPO_ID && repoById.has(subRepo)) return subRepo;
    return NO_REPO_ID;
  }
  if (repoById.has(poolId)) return poolId;
  if (fallback?.projectlessSpace) return NO_REPO_ID;
  return validRepos[0]?.id ?? NO_REPO_ID;
}

function EditorQueryBoundary({ children }: { children: ReactNode }) {
  const existing = useContext(QueryClientContext);
  return existing ? <>{children}</> : <QueryClientProvider client={getPluginQueryClient()}>{children}</QueryClientProvider>;
}

export interface UnifiedTaskInlineEditorProps {
  theme: PluginTheme;
  hostId: string;
  compact: boolean;
  item: BoardItem;
  ancestors?: readonly BoardItem[];
  pools: readonly Pool[];
  repos: readonly { id: string; name: string }[];
  allItems?: readonly BoardItem[];
  callRpc: CallRpc;
  /** Optional explicit RPC bridge passed only by non-provider surfaces (e.g. ChatFooter); omitted on host surfaces so EditorForm uses full host RPCs. */
  rpc?: CallRpc;
  /** Optional testID forwarded to the primary Save button (`task-dialog-edit-save` by default). */
  submitTestID?: string;
  onBusyChange?: (busy: boolean) => void;
  onNestedOpenChange?: (open: boolean) => void;
  onCancel: () => void;
  onSaved: (updated: BoardItem) => void;
}

/**
 * Single canonical in-place task editor (`d-unifysheet = unify-all`) shared across Space Cockpit,
 * ChatFooter, Sidebar, and TaskDialog. Wraps `EditorForm` with `TaskMutationService`, preserves
 * full body hydration and user drafts on save failure, and runs safely both inside and outside
 * contributed `PluginRpcProvider` surfaces via `rpc={callRpc}`.
 */
export function UnifiedTaskInlineEditor({
  theme,
  hostId,
  compact,
  item,
  ancestors = [],
  pools,
  repos,
  allItems,
  callRpc,
  rpc,
  submitTestID = "task-dialog-edit-save",
  onBusyChange,
  onNestedOpenChange,
  onCancel,
  onSaved,
}: UnifiedTaskInlineEditorProps) {
  useI18n({ full: true });
  const toast = useToast();
  const queryClient = usePluginQueryClient();
  const mutationService = useMemo(() => getTaskMutationService(hostId, queryClient), [hostId, queryClient]);

  const validRepos = useMemo(() => repos.filter(repo => repo.id !== INBOX_PROJECT_ID), [repos]);
  const poolById = useMemo(() => new Map(pools.map(pool => [pool.id, pool])), [pools]);
  const repoById = useMemo(() => new Map(validRepos.map(repo => [repo.id, repo])), [validRepos]);

  // Freeze the base item on enter so background refreshes/reconciler writes never discard the user's in-flight draft.
  const [baseItem, setBaseItem] = useState<BoardItem>(item);
  const [selectedPoolId, setSelectedPoolId] = useState<string | null>(() => effectiveItemPoolId(item));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const mountedRef = useRef(true);
  const savingRef = useRef(false);

  useEffect(() => { mountedRef.current = true; return () => { mountedRef.current = false; }; }, []);
  useEffect(() => {
    setBaseItem(item);
    setSelectedPoolId(effectiveItemPoolId(item));
    setError(null);
  }, [item.id]);
  useEffect(() => { onBusyChange?.(busy); return () => { onBusyChange?.(false); }; }, [busy, onBusyChange]);
  useEffect(() => () => { onNestedOpenChange?.(false); }, [onNestedOpenChange]);

  const changedElsewhere = !busy && !savingRef.current && item.id === baseItem.id && item.revision !== baseItem.revision;
  const editor = useMemo<Editor>(() => editorFor(baseItem), [baseItem]);
  const filteredRepos = useMemo(() => resolveFilteredRepos(selectedPoolId, poolById, validRepos), [selectedPoolId, poolById, validRepos]);

  const handleLoadLatest = () => {
    setBaseItem(item);
    setSelectedPoolId(effectiveItemPoolId(item));
    setError(null);
  };

  const handleSave = async (fields: NoteFields) => {
    if (savingRef.current || busy) return;
    savingRef.current = true;
    setBusy(true);
    setError(null);
    try {
      const nextFields: Partial<NoteFields> = {
        ...(fields.kind !== baseItem.kind ? { kind: fields.kind } : {}),
        title: deriveTaskTitle(fields.title, fields.body),
        body: fields.body,
        status: fields.status,
        workType: fields.workType ?? "requirement",
        priority: fields.priority,
        pinned: fields.pinned,
        poolId: fields.poolId ?? null,
        repoId: sanitizeRepoId(fields.repoId),
        ...(fields.parentId !== undefined ? { parentId: fields.parentId } : {}),
      };
      const result = await mutationService.writeBoard({
        queryClient,
        hostId,
        projectId: baseItem.projectId,
        queueKey: baseItem.id,
        requestPrefix: "dialog-edit",
        compactResponse: true,
        execute: writeBoardExecutorFromCallRpc(callRpc),
        operation: { type: "update", id: baseItem.id, expectedRevision: baseItem.revision, fields: nextFields },
        optimisticPatch: { itemId: baseItem.id, projectId: baseItem.projectId, fields: nextFields },
        invalidate: { itemId: baseItem.id, includeDashboard: true },
      });
      if (!mountedRef.current || !result) return;
      const updatedItem: BoardItem = result.item ?? { ...baseItem, ...nextFields, revision: baseItem.revision + 1 };
      void invalidateProjectNotesQueries(queryClient, hostId, { itemId: baseItem.id });
      const parentTargets = new Set<string>();
      if (baseItem.parentId) parentTargets.add(baseItem.parentId);
      if (updatedItem.parentId) parentTargets.add(updatedItem.parentId);
      for (const anc of ancestors) if (anc.id) parentTargets.add(anc.id);
      parentTargets.delete(baseItem.id);
      for (const parentId of parentTargets) {
        void queryClient.invalidateQueries({ queryKey: queryKeys.taskContext(hostId, parentId) });
      }
      toast?.show?.(t("peek.savedNotice"), { variant: "success" });
      onSaved(updatedItem);
    } catch (failure) {
      if (mountedRef.current) setError(errorMessage(failure, t("board.operationFailed")));
    } finally {
      savingRef.current = false;
      if (mountedRef.current) setBusy(false);
    }
  };

  const handleCopyDraft = (fields: NoteFields) => {
    const text = [fields.title.trim(), fields.body.trim()].filter(Boolean).join("\n\n");
    if (!text) return;
    void copyText(text).then(
      () => toast.show(t("board.copied"), { variant: "success" }),
      () => undefined,
    );
  };

  return (
    <EditorQueryBoundary>
      <EditorForm
        key={`inline-edit-${baseItem.id}-${baseItem.revision}`}
        theme={theme}
        hostId={hostId}
        editor={editor}
        poolName={selectedPoolId ? poolById.get(selectedPoolId)?.name : undefined}
        parentLabel={baseItem.parentId ? ancestors.find(entry => entry.id === baseItem.parentId)?.title : undefined}
        allItems={allItems}
        busy={busy}
        compact={compact}
        error={error}
        changedElsewhere={changedElsewhere}
        pools={pools}
        repos={filteredRepos}
        rpc={rpc}
        submitTestID={submitTestID}
        onFiling={setSelectedPoolId}
        defaultRepo={poolId => resolveDefaultRepoForPool(poolId, poolById, repoById, validRepos)}
        submitLabel={t("editor.save")}
        onCancel={onCancel}
        onSave={fields => { void handleSave(fields); }}
        onCopyDraft={handleCopyDraft}
        onLoadLatest={handleLoadLatest}
        onNestedOverlayChange={onNestedOpenChange}
      />
    </EditorQueryBoundary>
  );
}
