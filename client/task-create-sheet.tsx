import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc } from "@getpaseo/plugin/client";
import { Icon, copyText, useToast } from "@getpaseo/plugin/client/ui";
import { QueryClientContext, QueryClientProvider } from "@tanstack/react-query";
import { useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Text, View } from "react-native";
import {
  INBOX_PROJECT_ID,
  newFields,
  writeBoardRpc,
  type BoardItem,
  type NoteFields,
  type TaskStatus,
} from "../shared/board";
import { bindWorkspaceRpc, NO_REPO_ID, orchestrateRpc } from "../shared/launch";
import { sanitizeDesignLabel } from "../shared/display-labels";
import { designLibraryListRpc, designLibraryUpdateMetaRpc } from "../shared/report-rpc";
import type { SpaceInboxTask } from "../shared/space-checklist";
import type { Pool } from "../shared/taxonomy";
import { t } from "../shared/text";
import { EditorForm, type Editor } from "./editor";
import { useI18n } from "./i18n-client";
import { AdaptiveModal, Badge, Banner, Button, errorMessage, fontSize, hairline, iconSize, space, toneColor } from "./kit";
import { getTaskMutationService, nextMutationRequestId } from "./mutations/task-mutation-service";
import { useInsideNativeOverlayBoundary } from "./platform/overlay-portal";
import {
  UnifiedTaskInlineEditor,
  deriveTaskTitle,
  resolveDefaultRepoForPool,
  resolveFilteredRepos,
  sanitizeRepoId,
  type UnifiedTaskInlineEditorProps,
} from "./primitives/unified-task-editor";
import { getPluginQueryClient, invalidateProjectNotesQueries, queryKeys, usePluginQueryClient } from "./queries/keys";

type WorkType = NonNullable<NoteFields["workType"]>;

interface ParsedDesignRef {
  normalized: string;
  key: string | null;
  slug: string;
}

function parseSpinoffDesignRef(raw: string): ParsedDesignRef | null {
  const cleaned = raw.trim().replace(/^design:/i, "").trim();
  if (!cleaned) return null;
  const slash = cleaned.indexOf("/");
  if (slash > 0 && slash < cleaned.length - 1) {
    const key = cleaned.slice(0, slash).trim();
    const slug = cleaned.slice(slash + 1).trim();
    if (!key || !slug) return null;
    return { normalized: `${key}/${slug}`, key, slug };
  }
  return { normalized: cleaned, key: null, slug: cleaned };
}

export interface TaskCreateDraft {
  title?: string;
  body?: string;
  status?: TaskStatus;
  workType?: WorkType;
  priority?: "normal" | "high";
  pinned?: boolean;
  poolId?: string | null;
  repoId?: string | null;
  parentId?: string | null;
  parentTitle?: string | null;
  parentProjectId?: string;
  sourceDesignRefs?: readonly string[];
  designTitles?: Record<string, string>;
}

export interface TaskCreateResult {
  itemId: string;
  projectId: string;
  launchedAgentId?: string | null;
  launchedWorkspaceId?: string | null;
}

export interface TaskCreateSheetProps {
  open: boolean;
  onClose: () => void;
  theme: PluginTheme;
  hostId: string;
  compact: boolean;
  pools: readonly Pool[];
  repos: readonly { id: string; name: string }[];
  allItems?: readonly BoardItem[];
  workspaceId?: string | null;
  agentId?: string | null;
  projectlessSpace?: boolean;
  mode: "create" | "subtask" | "spinoff";
  initialDraft?: TaskCreateDraft;
  onCreated?: (result: TaskCreateResult) => void;
  onOpenAgent?: (agentId: string) => void;
  onOpenWorkspace?: (workspaceId: string) => void;
}

/**
 * Builds a clean spinoff draft preserving hierarchy (`parentId`), human-authored body text,
 * and structured design references without leaking L3 engineering snapshots into human `body`.
 */
export function buildSpinoffDraft(
  task: Pick<SpaceInboxTask, "title" | "body" | "workType" | "priority" | "poolId" | "repoId" | "designRefs"> &
    Partial<Pick<SpaceInboxTask, "itemId" | "projectId" | "parentId" | "autoSummary" | "snapshot">> & {
      id?: string;
    },
  fallbackPoolId?: string | null,
  fallbackRepoId?: string | null,
  designTitles?: ReadonlyMap<string, string> | Record<string, string>,
  options?: { parentId?: string | null },
): TaskCreateDraft {
  const cleanBody = task.body?.trim() ? task.body.trim().slice(0, 32000) : "";
  const resolvedParentId =
    options && "parentId" in options
      ? (options.parentId ?? null)
      : (task.id ?? task.itemId ?? null);
  let serializedDesignTitles: Record<string, string> | undefined;
  if (designTitles) {
    const record: Record<string, string> = {};
    if (typeof (designTitles as ReadonlyMap<string, string>).forEach === "function") {
      (designTitles as ReadonlyMap<string, string>).forEach((value, key) => {
        if (value) record[key] = value;
      });
    } else {
      for (const [key, value] of Object.entries(designTitles as Record<string, string>)) {
        if (value) record[key] = value;
      }
    }
    if (Object.keys(record).length > 0) serializedDesignTitles = record;
  }
  return {
    title: task.title,
    body: cleanBody,
    status: "todo",
    workType: task.workType ?? "requirement",
    priority: task.priority ?? "normal",
    poolId: task.poolId ?? fallbackPoolId ?? null,
    repoId: task.repoId ?? fallbackRepoId ?? null,
    parentId: resolvedParentId,
    ...(resolvedParentId ? { parentTitle: task.title } : {}),
    ...(task.projectId ? { parentProjectId: task.projectId } : {}),
    sourceDesignRefs: task.designRefs ?? [],
    ...(serializedDesignTitles ? { designTitles: serializedDesignTitles } : {}),
  };
}

/**
 * Reuses the ancestor `QueryClient` when mounted inside Paseo; otherwise wraps children in the
 * single shared plugin-level `QueryClient` (`getPluginQueryClient()`).
 */
function SheetQueryBoundary({ children }: { children: ReactNode }) {
  const existing = useContext(QueryClientContext);
  return existing ? <>{children}</> : <QueryClientProvider client={getPluginQueryClient()}>{children}</QueryClientProvider>;
}

export type TaskInlineEditorProps = UnifiedTaskInlineEditorProps;

/** Backwards-compatible alias forwarding directly to the single unified `UnifiedTaskInlineEditor`. */
export function TaskInlineEditor(props: TaskInlineEditorProps) {
  return <UnifiedTaskInlineEditor {...props} />;
}

/**
 * Context-aware task creation, subtask breakdown, and spinoff sheet.
 * Reuses `EditorForm` inside a bounded `<AdaptiveModal scrollable={false} layer="MODAL">` container.
 */
export function TaskCreateSheet({
  open,
  onClose,
  theme,
  hostId,
  compact,
  pools,
  repos,
  allItems,
  workspaceId,
  agentId,
  projectlessSpace,
  mode,
  initialDraft,
  onCreated,
  onOpenAgent,
  onOpenWorkspace,
}: TaskCreateSheetProps) {
  useI18n({ full: true });
  const { colors } = theme;
  const insideNativeOverlayBoundary = useInsideNativeOverlayBoundary();
  const queryClient = usePluginQueryClient();
  const mutationService = useMemo(() => getTaskMutationService(hostId, queryClient), [hostId, queryClient]);
  const writeBoard = useRpc(writeBoardRpc);
  const bindWorkspace = useRpc(bindWorkspaceRpc);
  const orchestrate = useRpc(orchestrateRpc);
  const listDesigns = useRpc(designLibraryListRpc);
  const updateDesignMeta = useRpc(designLibraryUpdateMetaRpc);
  const toast = useToast();

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [launchedTarget, setLaunchedTarget] = useState<{ agentId?: string | null; workspaceId?: string | null } | null>(null);
  const [selectedPoolId, setSelectedPoolId] = useState<string | null>(initialDraft?.poolId ?? null);
  const [nestedOverlayOpen, setNestedOverlayOpen] = useState(false);
  const [openKey, setOpenKey] = useState(0);
  const mountedRef = useRef(true);
  const submittingRef = useRef(false);
  const createdItemRef = useRef<{ itemId: string; projectId: string } | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    createdItemRef.current = null;
    submittingRef.current = false;
    if (open) {
      setError(null);
      setBusy(false);
      setNestedOverlayOpen(false);
      setLaunchedTarget(null);
      setSelectedPoolId(initialDraft?.poolId ?? null);
      setOpenKey(prev => prev + 1);
    }
  }, [open, mode, initialDraft?.parentId, initialDraft?.poolId]);

  const validRepos = useMemo(() => repos.filter(repo => repo.id !== INBOX_PROJECT_ID), [repos]);
  const poolById = useMemo(() => new Map(pools.map(pool => [pool.id, pool])), [pools]);
  const repoById = useMemo(() => new Map(validRepos.map(repo => [repo.id, repo])), [validRepos]);
  const filteredRepos = useMemo(() => resolveFilteredRepos(selectedPoolId, poolById, validRepos), [selectedPoolId, poolById, validRepos]);
  const targetProjectId = mode === "subtask" ? (initialDraft?.parentProjectId ?? INBOX_PROJECT_ID) : INBOX_PROJECT_ID;
  const defaultRepo = (poolId: string) => resolveDefaultRepoForPool(poolId, poolById, repoById, validRepos, {
    subtaskRepoId: mode === "subtask" ? initialDraft?.repoId : null,
    projectlessSpace,
  });

  const linkSpinoffDesigns = async (itemId: string): Promise<{ linkedCount: number; failedCount: number }> => {
    if (mode !== "spinoff") return { linkedCount: 0, failedCount: 0 };
    const seenRefs = new Set<string>();
    const refs: ParsedDesignRef[] = [];
    for (const raw of initialDraft?.sourceDesignRefs ?? []) {
      const parsed = parseSpinoffDesignRef(raw);
      if (!parsed || seenRefs.has(parsed.normalized)) continue;
      seenRefs.add(parsed.normalized);
      refs.push(parsed);
    }
    if (refs.length === 0) return { linkedCount: 0, failedCount: 0 };

    let designs: Awaited<ReturnType<typeof listDesigns>>["designs"] = [];
    try {
      const listed = await listDesigns({ filter: "designs", includeComments: false });
      designs = listed?.designs ?? [];
    } catch {
      return { linkedCount: 0, failedCount: refs.length };
    }

    const updatedKeys = new Set<string>();
    let linkedCount = 0;
    let failedCount = 0;
    for (const ref of refs) {
      const matched = ref.key
        ? designs.find(entry => entry.key === ref.key && entry.slug === ref.slug)
        : designs.find(entry => entry.slug === ref.slug);
      if (!matched) {
        failedCount += 1;
        continue;
      }
      const canonicalKey = `${matched.key}/${matched.slug}`;
      if (updatedKeys.has(canonicalKey)) continue;
      updatedKeys.add(canonicalKey);

      const mergedIds = new Set<string>();
      for (const existingId of matched.taskIds ?? []) {
        if (typeof existingId === "string" && existingId.trim()) mergedIds.add(existingId.trim());
      }
      if (typeof matched.noteId === "string" && matched.noteId.trim()) {
        mergedIds.add(matched.noteId.trim());
      }
      mergedIds.add(itemId);

      try {
        await updateDesignMeta({
          key: matched.key,
          slug: matched.slug,
          taskIds: [...mergedIds],
        });
        linkedCount += 1;
      } catch {
        failedCount += 1;
      }
    }

    if (linkedCount > 0) {
      void invalidateProjectNotesQueries(queryClient, hostId, {
        itemId,
        includeDesigns: true,
        includeTaskContext: true,
        includeSpaceInbox: true,
        includeDashboard: false,
      });
    }
    return { linkedCount, failedCount };
  };

  const ensureCreatedItem = async (fields: NoteFields, status: TaskStatus, prefix: string) => {
    const safeRepoId = sanitizeRepoId(fields.repoId);
    const resolvedParentId = fields.parentId ?? null;
    let createdItem = createdItemRef.current;
    let designLinkedCount = 0;
    let designLinkPartialFail = false;
    if (!createdItem) {
      const createFields: NoteFields = {
        ...fields,
        kind: "task",
        title: deriveTaskTitle(fields.title, fields.body),
        status,
        workType: fields.workType ?? "requirement",
        poolId: fields.poolId ?? null,
        repoId: safeRepoId,
        parentId: resolvedParentId,
      };
      const created = await mutationService.writeBoard({
        queryClient,
        hostId,
        projectId: targetProjectId,
        queueKey: targetProjectId,
        requestId: nextMutationRequestId(prefix),
        compactResponse: true,
        execute: writeBoard,
        operation: { type: "create", fields: createFields },
      });
      if (!created) return null;
      createdItem = { itemId: created.itemId, projectId: targetProjectId };
      createdItemRef.current = createdItem;
      const syncResult = await linkSpinoffDesigns(createdItem.itemId);
      designLinkedCount = syncResult.linkedCount;
      designLinkPartialFail = syncResult.failedCount > 0;
    }
    return { createdItem, safeRepoId, resolvedParentId, designLinkedCount, designLinkPartialFail };
  };

  const invalidateAfterMutation = (itemId: string, parentId?: string | null, includeDesigns = false) => {
    void invalidateProjectNotesQueries(queryClient, hostId, {
      itemId,
      ...(includeDesigns ? { includeDesigns: true } : {}),
    });
    const parentToInvalidate = parentId ?? (mode === "subtask" || mode === "spinoff" ? initialDraft?.parentId : null);
    if (parentToInvalidate) {
      void queryClient.invalidateQueries({ queryKey: queryKeys.taskContext(hostId, parentToInvalidate) });
    }
  };

  const editor = useMemo<Editor>(() => {
    const base = newFields("task", initialDraft?.status ?? "todo", {
      poolId: initialDraft?.poolId ?? null,
      workType: initialDraft?.workType ?? "requirement",
    });
    const draftRepo = initialDraft?.repoId === NO_REPO_ID
      ? NO_REPO_ID
      : initialDraft?.repoId && initialDraft.repoId !== INBOX_PROJECT_ID
        ? initialDraft.repoId
        : null;
    const resolvedRepo =
      draftRepo
      ?? (initialDraft?.poolId ? defaultRepo(initialDraft.poolId) : null)
      ?? (projectlessSpace ? NO_REPO_ID : (validRepos[0]?.id ?? NO_REPO_ID));
    return {
      original: null,
      projectId: targetProjectId,
      fields: {
        ...base,
        title: initialDraft?.title ?? "",
        body: initialDraft?.body ?? "",
        status: initialDraft?.status ?? "todo",
        workType: initialDraft?.workType ?? "requirement",
        priority: initialDraft?.priority ?? "normal",
        pinned: initialDraft?.pinned ?? false,
        poolId: initialDraft?.poolId ?? null,
        repoId: resolvedRepo,
        ...(initialDraft?.parentId ? { parentId: initialDraft.parentId } : {}),
      },
    };
  }, [mode, initialDraft, validRepos, poolById, repoById, targetProjectId, projectlessSpace]);

  const modalTitle =
    mode === "subtask"
      ? t("cockpit.subtaskSheetTitle")
      : mode === "spinoff"
        ? t("cockpit.spinoffSheetTitle")
        : t("cockpit.createSheetTitle");

  const handleSave = async (fields: NoteFields) => {
    if (submittingRef.current || busy) return;
    submittingRef.current = true;
    setBusy(true);
    setError(null);
    try {
      const ensured = await ensureCreatedItem(fields, fields.status ?? initialDraft?.status ?? "todo", "create");
      if (!ensured || !mountedRef.current) return;
      const { createdItem, resolvedParentId, designLinkedCount, designLinkPartialFail } = ensured;

      const shouldBindCurrentSpace = (mode === "create" || mode === "subtask") && Boolean(workspaceId);
      let bindFailed = false;
      if (shouldBindCurrentSpace && workspaceId) {
        try {
          await bindWorkspace({
            itemId: createdItem.itemId,
            sourceProjectId: createdItem.projectId,
            workspaceId,
            ...(agentId ? { agentId } : {}),
          });
        } catch {
          bindFailed = true;
        }
      }

      if (!mountedRef.current) return;
      invalidateAfterMutation(createdItem.itemId, resolvedParentId, designLinkedCount > 0);
      if (mode === "spinoff") {
        if (designLinkPartialFail) toast.show(t("cockpit.spinoffDesignLinkPartialFail"), { variant: "warning" });
        else toast.show(t("cockpit.spinoffCreated"), { variant: "success" });
      }
      else if (shouldBindCurrentSpace && bindFailed) toast.show(t("cockpit.taskCreatedBindFailed"), { variant: "warning" });
      else if (shouldBindCurrentSpace) toast.show(t("cockpit.taskCreatedAndBound"), { variant: "success" });
      else toast.show(t("cockpit.taskCreated"), { variant: "success" });
      createdItemRef.current = null;
      onCreated?.({ itemId: createdItem.itemId, projectId: createdItem.projectId });
      onClose();
    } catch (err) {
      if (mountedRef.current) setError(errorMessage(err, t("board.operationFailed")));
    } finally {
      submittingRef.current = false;
      if (mountedRef.current) setBusy(false);
    }
  };

  const handleStart = async (fields: NoteFields, workflowId?: string, profileId?: string) => {
    if (submittingRef.current || busy) return;
    submittingRef.current = true;
    setBusy(true);
    setError(null);
    try {
      const ensured = await ensureCreatedItem(fields, "doing", "create-start");
      if (!ensured) return;
      const { createdItem, safeRepoId, resolvedParentId, designLinkedCount, designLinkPartialFail } = ensured;
      invalidateAfterMutation(createdItem.itemId, resolvedParentId, designLinkedCount > 0);
      if (!mountedRef.current) return;
      if (designLinkPartialFail) {
        toast.show(t("cockpit.spinoffDesignLinkPartialFail"), { variant: "warning" });
      }

      const receipt = await orchestrate({
        launchId: nextMutationRequestId("launch"),
        sourceProjectId: createdItem.projectId,
        itemId: createdItem.itemId,
        projectId: createdItem.projectId,
        ...(safeRepoId ? { repoId: safeRepoId } : {}),
        ...(workflowId ? { workflow: workflowId } : {}),
        ...(profileId ? { profileId } : {}),
      });
      if (!mountedRef.current) return;

      invalidateAfterMutation(createdItem.itemId, resolvedParentId);
      onCreated?.({
        itemId: createdItem.itemId,
        projectId: createdItem.projectId,
        launchedAgentId: receipt.agentId,
        launchedWorkspaceId: receipt.workspaceId,
      });

      if (receipt.error) { setError(receipt.error); return; }
      createdItemRef.current = null;
      toast.show(t("cockpit.taskLaunchedNewSpace"), { variant: "success" });
      if (receipt.agentId && onOpenAgent) { onClose(); onOpenAgent(receipt.agentId); return; }
      if (receipt.workspaceId && onOpenWorkspace) { onClose(); onOpenWorkspace(receipt.workspaceId); return; }
      if (receipt.agentId || receipt.workspaceId) { setLaunchedTarget({ agentId: receipt.agentId, workspaceId: receipt.workspaceId }); return; }
      onClose();
    } catch (err) {
      if (mountedRef.current) setError(errorMessage(err, t("launchUi.requestFailed")));
    } finally {
      submittingRef.current = false;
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

  const parentTitle = mode === "subtask" || mode === "spinoff" ? (initialDraft?.parentTitle?.trim() || null) : null;
  const selectedPoolName = selectedPoolId ? poolById.get(selectedPoolId)?.name : undefined;
  const designRefs = mode === "spinoff" ? (initialDraft?.sourceDesignRefs ?? []) : [];

  return (
    <AdaptiveModal
      theme={theme}
      title={modalTitle}
      open={open}
      onOpenChange={next => { if (!next && !busy && !submittingRef.current && !nestedOverlayOpen) onClose(); }}
      scrollable={false}
      layer="MODAL"
      dismissible={!busy && !nestedOverlayOpen}
      contentContainerStyle={{ padding: 0, gap: 0 }}
    >
      <View
        accessibilityLabel={parentTitle ? t("cockpit.parentTaskBanner", { title: parentTitle }) : undefined}
        style={{ flex: 1, minHeight: 0, backgroundColor: colors.surface0 }}
      >
        {mode === "spinoff" ? (
          <View
            style={{
              gap: space.xs + 2,
              paddingHorizontal: compact ? space.md : space.xl,
              paddingVertical: space.sm,
              borderBottomWidth: hairline,
              borderBottomColor: toneColor(theme, "info", "line"),
              backgroundColor: toneColor(theme, "info", "soft"),
            }}
          >
            <View style={{ flexDirection: "row", alignItems: "flex-start", gap: space.sm }}>
              <Icon name="Sparkles" size={iconSize.md} color={toneColor(theme, "info", "mark")} />
              <Text style={{ flex: 1, color: colors.foreground, fontSize: fontSize.meta, lineHeight: 18 }}>
                {t("cockpit.spinoffContextBanner")}
              </Text>
            </View>
            {designRefs.length > 0 ? (
              <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.xs }}>
                {designRefs.map(ref => {
                  const resolvedTitle = initialDraft?.designTitles?.[ref]
                    ?? initialDraft?.designTitles?.[ref.replace(/^design:/i, "")];
                  return (
                    <Badge
                      key={ref}
                      theme={theme}
                      icon="Palette"
                      label={sanitizeDesignLabel({ title: resolvedTitle, ref }, t("boot.designLabel"))}
                      tone="info"
                    />
                  );
                })}
              </View>
            ) : null}
          </View>
        ) : null}

        {launchedTarget ? (
          <View style={{ paddingHorizontal: compact ? space.md : space.xl, paddingVertical: space.sm }}>
            <Banner
              theme={theme}
              tone="success"
              message={t("cockpit.taskLaunchedNewSpace")}
              action={
                launchedTarget.agentId && onOpenAgent
                  ? { label: t("cockpit.jumpNewSpace"), onPress: () => { onClose(); onOpenAgent(launchedTarget.agentId!); } }
                  : launchedTarget.workspaceId && onOpenWorkspace
                    ? { label: t("cockpit.jumpNewSpace"), onPress: () => { onClose(); onOpenWorkspace(launchedTarget.workspaceId!); } }
                    : { label: t("cockpit.close"), onPress: onClose }
              }
            />
            <View style={{ marginTop: space.sm, alignItems: "flex-end" }}>
              <Button theme={theme} label={t("cockpit.close")} variant="secondary" compact={compact} onPress={onClose} />
            </View>
          </View>
        ) : (
          <SheetQueryBoundary>
            <EditorForm
              key={`${mode}-${openKey}`}
              theme={theme}
              hostId={hostId}
              editor={editor}
              poolName={selectedPoolName}
              parentLabel={initialDraft?.parentTitle ?? undefined}
              allItems={allItems}
              busy={busy}
              compact={compact}
              error={error}
              changedElsewhere={false}
              pools={pools}
              repos={filteredRepos}
              onFiling={nextPoolId => setSelectedPoolId(nextPoolId)}
              defaultRepo={defaultRepo}
              submitLabel={t("editor.create")}
              onCancel={onClose}
              onSave={fields => { void handleSave(fields); }}
              onStart={(fields, workflowId, profileId) => { void handleStart(fields, workflowId, profileId); }}
              onCopyDraft={handleCopyDraft}
              onLoadLatest={() => undefined}
              onNestedOverlayChange={setNestedOverlayOpen}
              avoidKeyboard={!insideNativeOverlayBoundary}
            />
          </SheetQueryBoundary>
        )}
      </View>
    </AdaptiveModal>
  );
}
