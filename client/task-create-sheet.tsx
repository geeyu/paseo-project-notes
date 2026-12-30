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
  type TaskSnapshot,
  type TaskStatus,
} from "../shared/board";
import { bindWorkspaceRpc, NO_REPO_ID, orchestrateRpc } from "../shared/launch";
import { extractDesignAuthorityTarget, isDuplicateLinkedDesignRef, sanitizeAuthorityRefs } from "../shared/authority-refs";
import { formatAuthorityRefDisplay, sanitizeDesignLabel } from "../shared/display-labels";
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

/** Formats AI summary, handover snapshot, body, and linked design refs into a rich spinoff draft. */
export function buildSpinoffDraft(
  task: Pick<SpaceInboxTask, "title" | "body" | "workType" | "priority" | "poolId" | "repoId" | "autoSummary" | "snapshot" | "designRefs">,
  fallbackPoolId?: string | null,
  fallbackRepoId?: string | null,
  designTitles?: ReadonlyMap<string, string> | Record<string, string>,
): TaskCreateDraft {
  const sections: string[] = [];
  if (task.autoSummary?.trim()) {
    sections.push(`> ${task.autoSummary.trim()}`);
  }
  const snap: TaskSnapshot | null | undefined = task.snapshot;
  if (snap) {
    const snapLines: string[] = [];
    if (snap.goal?.trim()) snapLines.push(`- ${t("cockpit.snapshotGoal")}: ${snap.goal.trim()}`);
    if (snap.branch || snap.headCommit) {
      const ref = [snap.branch, snap.headCommit ? snap.headCommit.slice(0, 7) : ""].filter(Boolean).join("@");
      if (ref) snapLines.push(`- Git: \`${ref}\``);
    }
    if (snap.verified?.trim()) snapLines.push(`- ${t("detail.snapshotVerified")}: ${snap.verified.trim()}`);
    if (snap.completed?.length) {
      snapLines.push(`- ${t("detail.snapshotCompleted")}:`);
      for (const line of snap.completed) snapLines.push(`  - ${line}`);
    }
    if (snap.nextSteps?.length) {
      snapLines.push(`- ${t("detail.snapshotNext")}:`);
      for (const line of snap.nextSteps) snapLines.push(`  - ${line}`);
    }
    if (snap.authorityRefs?.length) {
      const linkedDesignIdentities = (task.designRefs ?? []).map(ref => {
        const parsed = extractDesignAuthorityTarget(ref);
        if (parsed) return { key: parsed.key, slug: parsed.slug };
        const [k, s] = ref.includes("/") ? ref.split("/", 2) : [null, ref];
        return { key: k || null, slug: s || ref };
      });
      const { kept } = sanitizeAuthorityRefs(snap.authorityRefs);
      const visibleRefs = kept.filter(ref => !isDuplicateLinkedDesignRef(ref, linkedDesignIdentities));
      if (visibleRefs.length > 0) {
        const formattedRefs = visibleRefs.map(ref =>
          formatAuthorityRefDisplay(ref, { designTitles, designPrefix: t("boot.designLabel") }),
        );
        snapLines.push(`- ${t("detail.snapshotRefs")}: ${formattedRefs.join(", ")}`);
      }
    }
    if (snapLines.length) sections.push(snapLines.join("\n"));
  }
  if (task.designRefs?.length) {
    const formattedDesignRefs = task.designRefs.map(ref =>
      formatAuthorityRefDisplay(ref.startsWith("design:") ? ref : `design:${ref}`, {
        designTitles,
        designPrefix: t("boot.designLabel"),
      }),
    );
    sections.push(`${t("cockpit.designsSectionTitle")}: ${formattedDesignRefs.join(", ")}`);
  }
  if (task.body?.trim()) {
    sections.push(task.body.trim());
  }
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
    body: sections.join("\n\n").slice(0, 32000),
    status: "todo",
    workType: task.workType ?? "requirement",
    priority: task.priority ?? "normal",
    poolId: task.poolId ?? fallbackPoolId ?? null,
    repoId: task.repoId ?? fallbackRepoId ?? null,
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
  const toast = useToast();

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [launchedTarget, setLaunchedTarget] = useState<{ agentId?: string | null; workspaceId?: string | null } | null>(null);
  const [selectedPoolId, setSelectedPoolId] = useState<string | null>(initialDraft?.poolId ?? null);
  const [nestedOverlayOpen, setNestedOverlayOpen] = useState(false);
  const [openKey, setOpenKey] = useState(0);
  const mountedRef = useRef(true);
  const createdItemRef = useRef<{ itemId: string; projectId: string } | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    createdItemRef.current = null;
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

  const ensureCreatedItem = async (fields: NoteFields, status: TaskStatus, prefix: string) => {
    const safeRepoId = sanitizeRepoId(fields.repoId);
    const resolvedParentId = fields.parentId ?? null;
    let createdItem = createdItemRef.current;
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
    }
    return { createdItem, safeRepoId, resolvedParentId };
  };

  const invalidateAfterMutation = (itemId: string, parentId?: string | null) => {
    void invalidateProjectNotesQueries(queryClient, hostId, { itemId });
    const parentToInvalidate = parentId ?? (mode === "subtask" ? initialDraft?.parentId : null);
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
        ...(mode === "subtask" && initialDraft?.parentId ? { parentId: initialDraft.parentId } : {}),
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
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const ensured = await ensureCreatedItem(fields, fields.status ?? initialDraft?.status ?? "todo", "create");
      if (!ensured || !mountedRef.current) return;
      const { createdItem, resolvedParentId } = ensured;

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
      invalidateAfterMutation(createdItem.itemId, resolvedParentId);
      if (mode === "spinoff") toast.show(t("cockpit.spinoffCreated"), { variant: "success" });
      else if (shouldBindCurrentSpace && bindFailed) toast.show(t("cockpit.taskCreatedBindFailed"), { variant: "warning" });
      else if (shouldBindCurrentSpace) toast.show(t("cockpit.taskCreatedAndBound"), { variant: "success" });
      else toast.show(t("cockpit.taskCreated"), { variant: "success" });
      createdItemRef.current = null;
      onCreated?.({ itemId: createdItem.itemId, projectId: createdItem.projectId });
      onClose();
    } catch (err) {
      if (mountedRef.current) setError(errorMessage(err, t("board.operationFailed")));
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  };

  const handleStart = async (fields: NoteFields, workflowId?: string, profileId?: string) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const ensured = await ensureCreatedItem(fields, "doing", "create-start");
      if (!ensured) return;
      const { createdItem, safeRepoId, resolvedParentId } = ensured;
      invalidateAfterMutation(createdItem.itemId, resolvedParentId);
      if (!mountedRef.current) return;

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

  const parentTitle = mode === "subtask" ? (initialDraft?.parentTitle?.trim() || null) : null;
  const selectedPoolName = selectedPoolId ? poolById.get(selectedPoolId)?.name : undefined;
  const designRefs = mode === "spinoff" ? (initialDraft?.sourceDesignRefs ?? []) : [];

  return (
    <AdaptiveModal
      theme={theme}
      title={modalTitle}
      open={open}
      onOpenChange={next => { if (!next && !busy && !nestedOverlayOpen) onClose(); }}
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
