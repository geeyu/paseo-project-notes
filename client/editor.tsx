import { t } from "../shared/text";
import { currentLanguage } from "../shared/i18n";
import type { PluginTheme } from "@getpaseo/plugin";
import { Icon, ScrollView } from "@getpaseo/plugin/client/ui";
import { useRpc } from "@getpaseo/plugin/client";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import { ActivityIndicator, KeyboardAvoidingView, Pressable, Text, View } from "react-native";
import { INBOX_PROJECT_ID, readMediaRpc, readTaskContextRpc, uploadMediaPathRpc, uploadMediaRpc, type BoardItem, type NoteFields, type NoteKind } from "../shared/board";
import { effectiveItemPoolId, resolvePoolDisplayName } from "../shared/display-labels";
import type { CallRpc } from "./canvas/types";
import { Banner, Button, Chip, IconButton, Segmented, Spacer, aria, control, dcProps, errorMessage, fontSize, hairline, hoverable, iconSize, radius, space, toneColor } from "./kit";
import { bodyMediaRefs, removeMediaRef } from "../shared/media";
import { basename, fileLinkMarkdown, filePathFromLink } from "../shared/files";
import { canPickFiles, pathOfFile, pickFiles } from "./desktop";
import { MediaPicture, createPasteImagesHandler, useMediaImagesDirectWithReader } from "./media";
import { promptEnvironmentRpc, structurePrompt } from "../shared/enhance";
import { launchOptionsRpc, NO_REPO_ID } from "../shared/launch";
import { isIos } from "./platform/capabilities";
import { KEY_SCOPE_PRIORITY, useKeyScope } from "./platform/key-scope";
import { createRpcDispatcher } from "./primitives/host-bridge";
import { ReparentPicker } from "./primitives/reparent-picker";
import { StatusSegmented } from "./primitives/task-status";
import { FieldLabel, FormField, MARK_HUES, WORK_TYPES, WORK_TYPE_LABELS, WORK_TYPE_TONES } from "./primitives/form-fields";
import { agentDisplayName, agentMetaLine } from "./agent-picker";
import { queryKeys } from "./queries/keys";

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

const AvoidView = (KeyboardAvoidingView ?? View) as typeof KeyboardAvoidingView;
const TITLE_HINTS: Record<NoteKind, string> = { get task() { return t("editor.taskTitleHint"); }, get prompt() { return t("editor.promptTitleHint"); }, get idea() { return t("editor.ideaTitleHint"); } };
const BODY_HINTS: Record<NoteKind, string> = { get task() { return t("editor.taskBodyHint"); }, get prompt() { return t("editor.promptBodyHint"); }, get idea() { return t("editor.ideaBodyHint"); } };

export interface EditorFormProps {
  theme: PluginTheme;
  hostId: string;
  editor: Editor;
  poolName?: string;
  /** Optional parent WorkNode title shown as a context bar when creating/editing a subtask. */
  parentLabel?: string;
  /** Full item list for picking/changing `parentId` via ReparentPicker when creating or editing a task. */
  allItems?: readonly BoardItem[];
  /** Optional custom submit button text (e.g. from TaskCreateSheet); defaults to editor.create / editor.save. */
  submitLabel?: string;
  /** Optional testID forwarded to the primary Save/Create button. */
  submitTestID?: string;
  /** Optional custom start button text; defaults to editor.createAndStart / editor.createAndStartDesign. */
  startLabel?: string;
  busy: boolean;
  compact: boolean;
  error: string | null;
  changedElsewhere: boolean;
  /** The library: a task is filed under one pool; the Paseo project only matters at launch. */
  pools?: readonly { id: string; name: string; repoIds?: readonly string[] }[];
  /** The repositories this note may start in: the pool's bound list, or the one fallback when it has none. */
  repos?: readonly { id: string; name: string }[];
  onFiling?: (poolId: string | null) => void;
  onManage?: () => void;
  /** The repository a pool starts in when the person files the note under it. */
  defaultRepo?: (poolId: string) => string | null;
  onCancel: () => void;
  onSave: (fields: NoteFields) => void;
  onStart?: (fields: NoteFields, workflowId?: string, profileId?: string) => void;
  onCopyDraft: (fields: NoteFields) => void;
  onLoadLatest: () => void;
  /** Enables iOS KeyboardAvoidingView padding; disable when an outer AdaptiveModal already provides KAV padding. */
  avoidKeyboard?: boolean;
  /** Notifies an outer modal host when a nested picker inside EditorForm opens or closes. */
  onNestedOverlayChange?: (open: boolean) => void;
  /** Optional external RPC caller for surfaces outside contributed plugin hooks (e.g. ChatNoteFooter). */
  rpc?: CallRpc;
}

/**
 * New / edit form for a bounded sheet body (Modal.Content scrollable={false}): the fields scroll on their own and
 * 保存 stays pinned — above the keyboard on phones, in the footer on desktop. The project is fixed after creation.
 */
export function EditorForm(props: EditorFormProps) {
  if (props.rpc) return <EditorFormBody {...props} callRpc={props.rpc} />;
  return <EditorFormWithHostRpc {...props} />;
}

function EditorFormWithHostRpc(props: EditorFormProps) {
  const loadLaunchOptions = useRpc(launchOptionsRpc);
  const loadTaskContext = useRpc(readTaskContextRpc);
  const probe = useRpc(promptEnvironmentRpc);
  const uploadPath = useRpc(uploadMediaPathRpc);
  const uploadMedia = useRpc(uploadMediaRpc);
  const readMedia = useRpc(readMediaRpc);
  const callRpc = useMemo<CallRpc>(
    () => createRpcDispatcher<CallRpc>([
      [launchOptionsRpc, loadLaunchOptions],
      [readTaskContextRpc, loadTaskContext],
      [promptEnvironmentRpc, probe],
      [uploadMediaPathRpc, uploadPath],
      [uploadMediaRpc, uploadMedia],
      [readMediaRpc, readMedia],
    ]),
    [loadLaunchOptions, loadTaskContext, probe, uploadPath, uploadMedia, readMedia],
  );
  return <EditorFormBody {...props} callRpc={callRpc} />;
}

function EditorFormBody({ theme, hostId, editor, poolName, parentLabel, allItems, submitLabel, submitTestID, startLabel: customStartLabel, busy, compact, error, changedElsewhere, pools = [], repos = [], onFiling, onManage, defaultRepo, onCancel, onSave, onStart, onCopyDraft, onLoadLatest, avoidKeyboard = true, onNestedOverlayChange, callRpc }: EditorFormProps & { callRpc: CallRpc }) {
  const [filingOpen, setFilingOpen] = useState(false);
  const [explicitUnassigned, setExplicitUnassigned] = useState(false);
  const [parentPickerOpen, setParentPickerOpen] = useState(false);
  const onNestedOverlayChangeRef = useRef(onNestedOverlayChange);
  onNestedOverlayChangeRef.current = onNestedOverlayChange;
  useEffect(() => {
    onNestedOverlayChangeRef.current?.(parentPickerOpen);
  }, [parentPickerOpen]);
  useEffect(() => () => {
    onNestedOverlayChangeRef.current?.(false);
  }, []);
  const [agentOpen, setAgentOpen] = useState(false);
  const [profileId, setProfileId] = useState<string | undefined>(undefined);
  const [enhancing, setEnhancing] = useState(false);
  const [enhanceNotice, setEnhanceNotice] = useState<string | null>(null);
  const [repoOpen, setRepoOpen] = useState(false);
  const [designFirst, setDesignFirst] = useState(false);
  const [pasting, setPasting] = useState(false);
  const creating = editor.original === null;
  const needsBodyHydration = Boolean(!creating && editor.original?.bodyTruncated === true);
  const taskContextQuery = useQuery({
    queryKey: queryKeys.taskContext(hostId || "default", editor.original?.id ?? "__draft__"),
    queryFn: () => callRpc(readTaskContextRpc, { itemId: editor.original!.id, projectId: editor.projectId }),
    enabled: needsBodyHydration,
    retry: false,
    staleTime: 30_000,
    refetchOnWindowFocus: false,
  });
  const hydratedTask = taskContextQuery.data?.task;
  const hasHydratedBody = Boolean(
    hydratedTask && editor.original && hydratedTask.id === editor.original.id && hydratedTask.revision >= editor.original.revision,
  );
  const [bodyHydrated, setBodyHydrated] = useState<boolean>(() => !needsBodyHydration || hasHydratedBody);
  const hydratedKeyRef = useRef<string | null>(
    hasHydratedBody && editor.original ? `${editor.original.id}:${editor.original.revision}` : null,
  );
  // The form owns what is being typed. A keystroke rerenders only this sheet, never the board behind it; that keeps
  // Chinese IME composition and fast typing from stalling on a whole-board reconciliation.
  const [fields, setFields] = useState<NoteFields>(() =>
    needsBodyHydration && hasHydratedBody && hydratedTask
      ? { ...editor.fields, body: hydratedTask.body }
      : editor.fields,
  );
  const update = (patch: Partial<NoteFields>) => setFields(previous => ({ ...previous, ...patch }));
  const agentOptions = useQuery({
    queryKey: queryKeys.launchOptions(hostId || "default", currentLanguage(), "editor"),
    queryFn: () => callRpc(launchOptionsRpc, {}),
    enabled: creating && fields.kind === "task",
    retry: false, staleTime: 60_000, refetchOnWindowFocus: false,
  });
  const agents = agentOptions.data?.agents ?? [];
  const caret = useRef({ start: -1, end: -1 });
  const [pasteNotice, setPasteNotice] = useState<string | null>(null);
  const pasteImages = useMemo(
    () => createPasteImagesHandler(input => callRpc(uploadMediaRpc, input), message => setPasteNotice(t("editor.imageRejected", { message }))),
    [callRpc],
  );
  const latest = useRef(editor); latest.current = { ...editor, fields };
  // Filing can move the note to a pool with another repository set; fall back to the pool's default repository (or NO_REPO_ID) rather than hijacking repos[0].
  useEffect(() => {
    if (fields.repoId === undefined) {
      const fallback = defaultRepo?.(fields.poolId ?? editor.projectId) ?? (repos[0]?.id ?? NO_REPO_ID);
      setFields(previous => (previous.repoId !== undefined ? previous : { ...previous, repoId: fallback }));
    }
  }, [repos, fields.repoId, fields.poolId, editor.projectId, defaultRepo]);
  const viewed = useRef({ id: editor.original?.id ?? "new", revision: editor.original?.revision ?? 0 });
  // An explicit 载入最新 replaces the draft; the board's own refreshes must never overwrite what is being typed.
  useEffect(() => {
    const id = editor.original?.id ?? "new", revision = editor.original?.revision ?? 0;
    if (id === viewed.current.id && revision === viewed.current.revision) return;
    viewed.current = { id, revision };
    const nextNeedsHydration = Boolean(editor.original?.bodyTruncated === true);
    const nextHasHydrated = Boolean(
      hydratedTask && editor.original && hydratedTask.id === editor.original.id && hydratedTask.revision >= editor.original.revision,
    );
    setBodyHydrated(!nextNeedsHydration || nextHasHydrated);
    hydratedKeyRef.current = nextHasHydrated && editor.original ? `${editor.original.id}:${editor.original.revision}` : null;
    setFields(nextNeedsHydration && nextHasHydrated && hydratedTask ? { ...editor.fields, body: hydratedTask.body } : editor.fields);
    setExplicitUnassigned(false);
  }, [editor.original?.id, editor.original?.revision, editor.original?.bodyTruncated, editor.fields, hydratedTask]);
  // Hydrate truncated summary bodies before allowing edits/saves so a 240-char preview can never overwrite a full body.
  useEffect(() => {
    if (!needsBodyHydration || !hasHydratedBody || !hydratedTask || !editor.original) return;
    const key = `${editor.original.id}:${editor.original.revision}`;
    if (hydratedKeyRef.current === key) return;
    hydratedKeyRef.current = key;
    setBodyHydrated(true);
    setFields(previous => ({ ...previous, body: hydratedTask.body }));
  }, [needsBodyHydration, hasHydratedBody, hydratedTask, editor.original]);
  const hydratingBody = needsBodyHydration && !bodyHydrated && taskContextQuery.isPending;
  const hydrationFailed = needsBodyHydration && !bodyHydrated && !taskContextQuery.isPending;
  const bodyLocked = hydratingBody || hydrationFailed;
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  /** Insert text where the caret was; a value past the end (a shrinking body) falls back to appending. */
  function insertLines(lines: string[]) {
    if (!lines.length) return;
    const body = latest.current.fields.body;
    const at = caret.current.start >= 0 && caret.current.start <= body.length ? caret.current.start : body.length;
    const head = body.slice(0, at), tail = body.slice(at);
    const added = lines.join("\n");
    const prefix = head && !head.endsWith("\n") ? "\n\n" : "";
    const suffix = tail && !tail.startsWith("\n") ? "\n\n" : "";
    update({ body: `${head}${prefix}${added}${suffix}${tail}`.slice(0, 32000) });
  }
  /**
   * A paste carries pictures (stored as media), files (referenced by their on-disk path, never copied) or the text of
   * a path. The clipboard handler consumes the paste, so no filename noise lands in the body.
   */
  function paste(files: File[], text: string): boolean {
    if (pasting || busy) return false;
    const images = files.filter(file => file.type.startsWith("image/") && file.type !== "image/svg+xml");
    const links: string[] = [];
    for (const file of files) {
      if (images.includes(file)) continue;
      // The desktop app's bridge knows a pasted file's path; a plain browser has none. Only the path is useful here.
      const diskPath = pathOfFile(file);
      if (diskPath) links.push(fileLinkMarkdown(file.name, diskPath));
    }
    const trimmed = text.trim();
    const linked = trimmed && !trimmed.includes("\n") ? filePathFromLink(trimmed) : null;
    if (linked) links.push(fileLinkMarkdown(basename(linked), linked));
    if (!images.length && !links.length) {
      if (files.length) setPasteNotice(t("editor.fileNoPath"));
      return files.length > 0;
    }
    setPasteNotice(null);
    void (async () => {
      setPasting(true);
      try {
        const refs = await pasteImages(images);
        if (!mounted.current) return;
        insertLines([...refs.map(ref => `![image](${ref})`), ...links]);
      } finally { if (mounted.current) setPasting(false); }
    })();
    return true;
  }
  /** The + button: the native picker's images are stored like pasted ones, every other file stays a path reference. */
  async function attach() {
    if (pasting || busy) return;
    let paths: string[] = [];
    try { paths = await pickFiles(); } catch (failure) { setPasteNotice(errorMessage(failure)); return; }
    if (!paths.length) return;
    setPasteNotice(null);
    setPasting(true);
    try {
      const lines: string[] = [];
      for (const file of paths) {
        if (/\.(png|jpe?g|gif|webp)$/i.test(file)) lines.push(`![image](${(await callRpc(uploadMediaPathRpc, { path: file })).ref})`);
        else lines.push(fileLinkMarkdown(basename(file), file));
      }
      insertLines(lines);
    } catch (failure) { setPasteNotice(errorMessage(failure)); }
    finally { if (mounted.current) setPasting(false); }
  }
  async function enhance() {
    if (enhancing || busy) return;
    const draft = latest.current;
    setEnhancing(true); setEnhanceNotice(null);
    try {
      const environment = await callRpc(promptEnvironmentRpc, { projectId: draft.projectId });
      if (!mounted.current) return;
      const current = latest.current;
      if (current.projectId !== draft.projectId || current.fields.title !== draft.fields.title || current.fields.body !== draft.fields.body || current.fields.kind !== draft.fields.kind) {
        setEnhanceNotice(t("editor.draftChanged")); return;
      }
      update({ body: structurePrompt(draft.fields.title, draft.fields.body, environment) });
      setEnhanceNotice(environment.notices.join(" ") || t("editor.templateReady"));
    } catch (error) { if (mounted.current) setEnhanceNotice(errorMessage(error, t("editor.templateFailed"))); }
    finally { if (mounted.current) setEnhancing(false); }
  }
  const { colors } = theme;
  const isWorkKind = fields.kind === "task" || fields.kind === "idea";
  const currentWorkStatus = fields.kind === "idea" && fields.status === "todo" ? "inbox" : fields.status;
  const poolLookup = useMemo(() => new Map(pools.map(entry => [entry.id, entry.name])), [pools]);
  const originalPoolId = editor.original ? effectiveItemPoolId(editor.original) : null;
  const resolvedPoolId = explicitUnassigned || fields.poolId === null
    ? null
    : (fields.poolId ?? pools.find(value => fields.repoId && value.repoIds?.includes(fields.repoId))?.id ?? (editor.projectId !== INBOX_PROJECT_ID ? editor.projectId : null));
  const pool = resolvedPoolId ? pools.find(value => value.id === resolvedPoolId) ?? null : null;
  const poolLabel = resolvedPoolId === null
    ? t("board.inbox")
    : (resolvePoolDisplayName(resolvedPoolId, {
        poolName: pool?.name ?? (resolvedPoolId === originalPoolId ? poolName : null),
        lookup: poolLookup,
        fallback: t("board.inbox"),
      }) ?? t("board.inbox"));
  const canChangeFiling = pools.length > 0 || resolvedPoolId !== null || Boolean(onManage);
  const resolvedParentLabel = useMemo(() => {
    const pid = fields.parentId;
    if (!pid) return undefined;
    const fromAll = allItems?.find(entry => entry.id === pid)?.title;
    if (fromAll) return fromAll;
    return pid === editor.fields.parentId ? parentLabel : undefined;
  }, [fields.parentId, allItems, editor.fields.parentId, parentLabel]);
  const showParentRow = isWorkKind && (allItems !== undefined || Boolean(fields.parentId));
  const selectedAgent = agents.find(agent => agent.id === profileId);
  const bodyRefs = useMemo(() => bodyMediaRefs(fields.body), [fields.body]);
  const readMedia = useMemo(() => (input: { refs: string[] }) => callRpc(readMediaRpc, input), [callRpc]);
  const pastedImages = useMediaImagesDirectWithReader(bodyRefs, hostId, readMedia);
  const removeImage = (ref: string) => update({ body: removeMediaRef(fields.body, ref) });
  // What was pasted shows as thumbnails inside the body field, so the picture sits where it was inserted.
  const imageStrip = bodyRefs.length ? <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.sm }}>
    {bodyRefs.map(ref => <View key={ref} style={{ width: 72, gap: space.xs }}>
      <View style={{ borderRadius: radius.md, overflow: "hidden", borderWidth: hairline, borderColor: colors.border }}>
        {pastedImages.images.get(ref) ? <MediaPicture image={pastedImages.images.get(ref)!} size={72} />
          : pastedImages.loaded ? <View style={{ height: 72, alignItems: "center", justifyContent: "center" }}><Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>{t("editor.imageMissing")}</Text></View>
            : <View style={{ height: 72 }} />}
      </View>
      <IconButton theme={theme} icon="Trash2" size="sm" compact={compact} label={t("editor.imageRemove")} onPress={() => { if (!busy) removeImage(ref); }} />
    </View>)}
  </View> : null;
  const canSave = !busy && !enhancing && !changedElsewhere && !bodyLocked && (fields.title.trim().length > 0 || fields.body.trim().length > 0);
  const canSaveRef = useRef(canSave);
  canSaveRef.current = canSave;
  const onSaveRef = useRef(onSave);
  onSaveRef.current = onSave;
  useKeyScope(
    KEY_SCOPE_PRIORITY.MODAL,
    event => {
      if (event.isComposing) return false;
      if (event.repeat || event.altKey) return false;
      if (!(event.metaKey || event.ctrlKey) || event.key !== "Enter") return false;
      if (!canSaveRef.current) return false;
      event.preventDefault();
      event.stopPropagation();
      onSaveRef.current(latest.current.fields);
      return true;
    },
    !parentPickerOpen,
  );
  const startLabel = customStartLabel ?? t(designFirst ? "editor.createAndStartDesign" : "editor.createAndStart");
  const resolvedSubmitLabel = submitLabel ?? t(creating ? "editor.create" : "editor.save");
  const start = creating && fields.kind === "task" && onStart ? <Button theme={theme} label={startLabel} icon="Play" variant="primary" compact={compact} busy={busy} disabled={!canSave} onPress={() => onStart(latest.current.fields, designFirst ? "design-first" : undefined, profileId)} /> : null;
  const save = <Button testID={submitTestID} theme={theme} label={resolvedSubmitLabel} variant={start ? "secondary" : "primary"} compact={compact} busy={busy} disabled={!canSave} onPress={() => onSave(latest.current.fields)} />;
  // Allow copying the in-flight draft while creating or whenever background updates disable saving (`changedElsewhere`).
  const showCopyDraft = creating || changedElsewhere;
  const copyDraft = showCopyDraft ? <Button testID="editor-copy-draft" theme={theme} label={t("editor.copyDraft")} icon="Copy" variant="ghost" compact={compact} onPress={() => onCopyDraft(latest.current.fields)} /> : null;
  const cancel = <Button theme={theme} label={t("editor.cancel")} compact={compact} disabled={busy} onPress={onCancel} />;
  const banners = changedElsewhere || error || hydrationFailed ? <View style={{ gap: space.sm }}>
    {hydrationFailed ? <Banner theme={theme} tone="warning" message={errorMessage(taskContextQuery.error, t("board.readFailed"))} action={{ label: t("board.retry"), onPress: () => void taskContextQuery.refetch() }} /> : null}
    {changedElsewhere ? (
      <View testID="editor-changed-elsewhere-banner" style={{ gap: space.xs }}>
        <Banner theme={theme} tone="warning" message={t("editor.changedElsewhere")} action={{ label: t("editor.loadLatest"), onPress: onLoadLatest }} />
        {compact ? <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "flex-end", gap: space.sm }}>{copyDraft}</View> : null}
      </View>
    ) : null}
    {error ? <Banner theme={theme} tone="danger" message={t("editor.errorDraftKept", { error })} /> : null}
  </View> : null;
  const bar = { gap: space.md, paddingHorizontal: space.xl, paddingVertical: space.md, borderColor: colors.surface2 };
  const bodyField = <FormField theme={theme} compact={compact} label={t("editor.body")} value={fields.body} onChangeText={body => update({ body })} maxLength={32000} editable={!busy && !bodyLocked} multiline grow={!compact} minHeight={compact ? 96 : 140} maxHeight={compact ? 300 : undefined} placeholder={compact && creating && fields.kind === "task" ? t("editor.mobileBodyHintTask") : BODY_HINTS[fields.kind]} onPasteFiles={paste} onSelectionChange={(start, end) => { caret.current = { start, end }; }}
    below={imageStrip}
    footer={hydratingBody ? { text: t("launchUi.loading") } : pasting ? { text: t("editor.imagePasting") } : pasteNotice ? { text: pasteNotice, tone: "danger" } : compact ? null : { text: t("editor.imageHint") }}
    corner={canPickFiles() ? <IconButton theme={theme} icon="Plus" compact={compact} label={t("editor.attach")} disabled={busy || pasting || bodyLocked} onPress={() => void attach()} /> : undefined} />;
  const rowMinHeight = compact ? control.compactLg : control.md;
  const accentMark = toneColor(theme, "accent", "mark");
  const accentSoft = toneColor(theme, "accent", "soft");
  return <AvoidView {...dcProps("unified-edit-form")} behavior={avoidKeyboard && isIos() ? "padding" : undefined} style={{ flex: 1, minHeight: 0 }}>
    {compact && banners ? <View style={[bar, { borderBottomWidth: hairline }]}>{banners}</View> : null}
    <ScrollView style={{ flex: 1, minHeight: 0 }} keyboardShouldPersistTaps="handled" contentContainerStyle={{ flexGrow: 1, gap: compact ? space.sm + 2 : space.lg, padding: compact ? space.md : space.xl }}>
      {resolvedParentLabel ? <View testID="editor-parent-banner" style={{ flexDirection: "row", alignItems: "center", gap: space.xs + 2, paddingHorizontal: space.md, paddingVertical: space.xs + 2, borderRadius: radius.md, borderWidth: hairline, borderColor: toneColor(theme, "accent", "line"), backgroundColor: accentSoft }}>
        <Icon name="CornerDownRight" size={iconSize.md} color={accentMark} />
        <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: "500" }}>{t("editor.parentTaskLabel")}</Text>
        <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, color: colors.foreground, fontSize: fontSize.small, fontWeight: "600" }}>{resolvedParentLabel}</Text>
        <IconButton theme={theme} icon="X" size="sm" compact={compact} label={t("reparent.moveToTop")} disabled={busy} onPress={() => update({ parentId: null })} />
      </View> : null}
      {creating && fields.kind === "task" ? <View style={{ gap: space.xs }}>
        <Segmented
          theme={theme}
          compact={compact}
          value={designFirst ? "design" : "direct"}
          options={[
            { value: "direct", label: t("editor.launchModeDirect") },
            { value: "design", label: t("editor.launchModeDesign") },
          ] as const}
          onChange={value => { if (!busy) setDesignFirst(value === "design"); }}
        />
        <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, lineHeight: 16 }}>{t(designFirst ? "editor.designFirstHint" : "editor.directStartHint")}</Text>
      </View> : null}
      <FormField theme={theme} compact={compact} autoFocus={creating && !compact} label={t("editor.title")} value={fields.title} onChangeText={title => update({ title })} maxLength={160} editable={!busy} placeholder={creating ? t("editor.optionalTitlePlaceholder") : TITLE_HINTS[fields.kind]} />
      <View testID="editor-meta-strip" style={{ flexDirection: "row", flexWrap: "wrap", columnGap: space.xl, rowGap: space.md }}>
        {isWorkKind && !creating ? <View style={{ gap: space.xs + 2 }}>
          <FieldLabel theme={theme}>{t("editor.status")}</FieldLabel>
          <StatusSegmented theme={theme} value={currentWorkStatus} disabled={busy} compact={compact} onChange={status => {
            if (busy) return;
            update({
              status,
              ...(fields.kind === "idea" && status !== "inbox" ? { kind: "task", workType: fields.workType ?? "requirement" } : {}),
            });
          }} />
        </View> : null}
        {isWorkKind ? <View style={{ gap: space.xs + 2 }}>
          <FieldLabel theme={theme}>{t("editor.workType")}</FieldLabel>
          <Segmented theme={theme} size="sm" compact={compact} value={fields.workType ?? "requirement"} accessibilityLabel={t("editor.workType")}
            options={WORK_TYPES.map(value => ({ value, label: WORK_TYPE_LABELS[value], tone: WORK_TYPE_TONES[value] }))}
            onChange={workType => { if (!busy) update({ workType }); }} />
        </View> : null}
        <View style={{ gap: space.xs + 2 }}>
          <FieldLabel theme={theme}>{t("editor.marks")}</FieldLabel>
          <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, minHeight: control.md }}>
            <Chip theme={theme} icon="Flag" label={t("editor.priority")} compact={compact} selected={fields.priority === "high"} tone={fields.priority === "high" ? MARK_HUES.high : undefined} onPress={() => { if (!busy) update({ priority: fields.priority === "high" ? "normal" : "high" }); }} />
            <Chip theme={theme} icon="Pin" label={t("editor.pin")} compact={compact} selected={fields.pinned} tone={fields.pinned ? MARK_HUES.pinned : undefined} onPress={() => { if (!busy) update({ pinned: !fields.pinned }); }} />
          </View>
        </View>
      </View>
      {isWorkKind ? <View style={{ borderRadius: radius.lg, borderWidth: hairline, borderColor: colors.border, backgroundColor: colors.surface1, overflow: "hidden" }}>
        <View style={{ paddingHorizontal: space.md, paddingVertical: space.sm, gap: space.xs }}>
          {(() => {
            const unassignedOptionLabel = creating || resolvedPoolId === null ? t("board.inbox") : t("boot.moveToUnassigned");
            return <>
              <Pressable accessibilityRole="button" accessibilityLabel={t("editor.changeFiling")} aria-expanded={filingOpen} disabled={busy || !canChangeFiling}
                onPress={() => { if (!busy && canChangeFiling) setFilingOpen(value => !value); }}
                style={{ flexDirection: "row", alignItems: "center", gap: space.sm, minHeight: compact ? control.compactLg : 30 }}>
                <Icon name="FolderTree" size={iconSize.md} color={colors.foregroundMuted} />
                <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>{t("editor.filing")}</Text>
                <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, color: colors.foreground, fontSize: fontSize.small, fontWeight: "500" }}>
                  {poolLabel}
                </Text>
                {canChangeFiling ? <Icon name={filingOpen ? "ChevronUp" : "ChevronDown"} size={iconSize.md} color={colors.foregroundMuted} /> : null}
              </Pressable>
              {!pools.length ? <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.small }}>{t("library.emptyPools")}</Text> : null}
              {filingOpen && canChangeFiling ? <View style={{ gap: 2, borderWidth: hairline, borderColor: colors.border, borderRadius: radius.md, backgroundColor: colors.surface0, padding: space.xs }}>
                {pools.length > 0 || resolvedPoolId !== null ? <Pressable key="__unassigned__" testID="editor-filing-unassigned" accessibilityRole="button" accessibilityLabel={unassignedOptionLabel} aria-selected={resolvedPoolId === null}
                  onPress={() => { setExplicitUnassigned(true); onFiling?.(null); update({ poolId: null }); setFilingOpen(false); }}
                  style={state => {
                    const { pressed, hovered } = hoverable(state);
                    return { flexDirection: "row", alignItems: "center", gap: space.sm, minHeight: rowMinHeight, paddingVertical: space.xs + 2, paddingHorizontal: space.sm, borderRadius: radius.sm, backgroundColor: resolvedPoolId === null ? accentSoft : pressed || hovered ? colors.surface2 : "transparent" };
                  }}>
                  <Icon name={resolvedPoolId === null ? "Check" : "Inbox"} size={iconSize.md} color={resolvedPoolId === null ? accentMark : colors.foregroundMuted} />
                  <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, color: resolvedPoolId === null ? toneColor(theme, "accent", "text") : colors.foreground, fontSize: fontSize.small, fontWeight: resolvedPoolId === null ? "600" : "400" }}>{unassignedOptionLabel}</Text>
                </Pressable> : null}
                {pools.map(value => {
                  const selected = value.id === resolvedPoolId;
                  return <Pressable key={value.id} accessibilityRole="button" accessibilityLabel={value.name} aria-selected={selected} onPress={() => { setExplicitUnassigned(false); onFiling?.(value.id); update({ poolId: value.id, repoId: defaultRepo?.(value.id) ?? null }); setFilingOpen(false); }}
                    style={state => {
                      const { pressed, hovered } = hoverable(state);
                      return { flexDirection: "row", alignItems: "center", gap: space.sm, minHeight: rowMinHeight, paddingVertical: space.xs + 2, paddingHorizontal: space.sm, borderRadius: radius.sm, backgroundColor: selected ? accentSoft : pressed || hovered ? colors.surface2 : "transparent" };
                    }}>
                    <Icon name={selected ? "Check" : "Folder"} size={iconSize.md} color={selected ? accentMark : colors.foregroundMuted} />
                    <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, color: selected ? toneColor(theme, "accent", "text") : colors.foreground, fontSize: fontSize.small, fontWeight: selected ? "600" : "400" }}>{value.name}</Text>
                  </Pressable>;
                })}
                {onManage ? <Button theme={theme} label={t("editor.managePools")} icon="Plus" size="sm" compact={compact} variant="ghost" onPress={onManage} /> : null}
              </View> : null}
            </>;
          })()}
        </View>
        <View style={{ height: hairline, backgroundColor: colors.border }} />
        <View style={{ paddingHorizontal: space.md, paddingVertical: space.sm, gap: space.xs }}>
          {(() => {
            const noRepoOption = { id: NO_REPO_ID, name: t("editor.repoNone") };
            const allRepoChoices = [...repos, noRepoOption];
            const defaultId = defaultRepo?.(fields.poolId ?? editor.projectId) ?? (repos[0]?.id ?? NO_REPO_ID);
            const current = fields.repoId === NO_REPO_ID
              ? noRepoOption
              : repos.find(repo => repo.id === fields.repoId)
                ?? (defaultId === NO_REPO_ID ? noRepoOption : repos.find(repo => repo.id === defaultId))
                ?? noRepoOption;
            const isProjectless = current.id === NO_REPO_ID;
            return <>
              <Pressable accessibilityRole="button" accessibilityLabel={t("editor.repoPickerLabel")} aria-expanded={repoOpen} disabled={busy || allRepoChoices.length <= 1}
                onPress={() => { if (!busy && allRepoChoices.length > 1) setRepoOpen(value => !value); }}
                style={{ flexDirection: "row", alignItems: "center", gap: space.sm, minHeight: compact ? control.compactLg : 30 }}>
                <Icon name={isProjectless ? "Box" : "FolderGit2"} size={iconSize.md} color={colors.foregroundMuted} />
                <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>{t("editor.repo")}</Text>
                <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, color: colors.foreground, fontSize: fontSize.small, fontWeight: "500" }}>{current.name}</Text>
                {allRepoChoices.length > 1 ? <Icon name={repoOpen ? "ChevronUp" : "ChevronDown"} size={iconSize.md} color={colors.foregroundMuted} /> : null}
              </Pressable>
              {repoOpen && allRepoChoices.length > 1 ? <View style={{ gap: 2, borderWidth: hairline, borderColor: colors.border, borderRadius: radius.md, backgroundColor: colors.surface0, padding: space.xs }}>
                {allRepoChoices.map(repo => {
                  const selected = repo.id === current.id;
                  const noneChoice = repo.id === NO_REPO_ID;
                  return <Pressable key={repo.id} accessibilityRole="button" accessibilityLabel={repo.name} aria-selected={selected}
                    onPress={() => { if (!busy) { update({ repoId: repo.id }); setRepoOpen(false); } }}
                    style={state => {
                      const { pressed, hovered } = hoverable(state);
                      return { flexDirection: "row", alignItems: "center", gap: space.sm, minHeight: rowMinHeight, paddingHorizontal: space.sm, borderRadius: radius.sm, backgroundColor: selected ? accentSoft : pressed || hovered ? colors.surface2 : "transparent" };
                    }}>
                    <Icon name={selected ? "Check" : noneChoice ? "Box" : "FolderGit2"} size={iconSize.md} color={selected ? accentMark : colors.foregroundMuted} />
                    <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, color: selected ? toneColor(theme, "accent", "text") : colors.foreground, fontSize: fontSize.small, fontWeight: selected ? "600" : "400" }}>{repo.name}</Text>
                  </Pressable>;
                })}
              </View> : null}
              {compact ? null : <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, lineHeight: 16 }}>{isProjectless ? t("editor.repoNoneHint") : t("editor.repoDefaultHint")}</Text>}
            </>;
          })()}
        </View>
        {showParentRow ? <>
          <View style={{ height: hairline, backgroundColor: colors.border }} />
          <View style={{ paddingHorizontal: space.md, paddingVertical: space.sm, gap: space.xs }}>
            <Pressable
              testID={allItems !== undefined ? "editor-parent-picker-trigger" : undefined}
              accessibilityRole="button"
              accessibilityLabel={t("editor.parentTaskLabel")}
              disabled={busy || allItems === undefined}
              onPress={() => { if (!busy && allItems !== undefined) setParentPickerOpen(true); }}
              style={{ flexDirection: "row", alignItems: "center", gap: space.sm, minHeight: compact ? control.compactLg : 30 }}
            >
              <Icon name="GitBranch" size={iconSize.md} color={colors.foregroundMuted} />
              <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>{t("editor.parentTaskLabel")}</Text>
              <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, color: resolvedParentLabel ? colors.foreground : colors.foregroundMuted, fontSize: fontSize.small, fontWeight: resolvedParentLabel ? "500" : "400" }}>
                {resolvedParentLabel ?? t("reparent.topLevel")}
              </Text>
              {allItems !== undefined ? <Icon name="ChevronRight" size={iconSize.md} color={colors.foregroundMuted} /> : null}
            </Pressable>
          </View>
        </> : null}
        {creating && fields.kind === "task" ? <>
          <View style={{ height: hairline, backgroundColor: colors.border }} />
          <View style={{ paddingHorizontal: space.md, paddingVertical: space.sm, gap: space.xs }}>
            <Pressable accessibilityRole="button" accessibilityLabel={t("editor.execAgent")} aria-expanded={agentOpen} disabled={busy}
              onPress={() => { if (!busy) setAgentOpen(value => !value); }}
              style={{ flexDirection: "row", alignItems: "center", gap: space.sm, minHeight: compact ? control.compactLg : 30 }}>
              <Icon name="Bot" size={iconSize.md} color={colors.foregroundMuted} />
              <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>{t("editor.execAgent")}</Text>
              <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, color: colors.foreground, fontSize: fontSize.small, fontWeight: "500" }}>
                {selectedAgent ? agentDisplayName(selectedAgent) : t("editor.agentDefault")}
              </Text>
              <Icon name={agentOpen ? "ChevronUp" : "ChevronDown"} size={iconSize.md} color={colors.foregroundMuted} />
            </Pressable>
            {/* Rendered inline without a nested vertical ScrollView so the parent form scrolls smoothly. */}
            {agentOpen ? <View style={{ borderRadius: radius.lg, borderWidth: hairline, borderColor: colors.border, backgroundColor: colors.surface0, overflow: "hidden" }}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={t("launchUi.agentDefault")}
                accessibilityState={{ selected: profileId === undefined, disabled: busy }}
                {...aria({ selected: profileId === undefined })}
                disabled={busy}
                onPress={() => { if (!busy) { setProfileId(undefined); setAgentOpen(false); } }}
                style={state => {
                  const { pressed, hovered } = hoverable(state);
                  return { paddingHorizontal: space.md, paddingVertical: 10, gap: 3, backgroundColor: profileId === undefined ? accentSoft : pressed || hovered ? colors.surface1 : "transparent", opacity: busy ? 0.6 : 1 };
                }}
              >
                <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
                  <Icon name="Bot" size={iconSize.md} color={profileId === undefined ? accentMark : colors.foregroundMuted} />
                  <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, color: colors.foreground, fontSize: fontSize.body, fontWeight: "600" }}>{t("launchUi.agentDefault")}</Text>
                  {profileId === undefined ? <Icon name="Check" size={iconSize.lg} color={accentMark} /> : null}
                </View>
                <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>{t("agentPicker.defaultHint")}</Text>
              </Pressable>
              {agents.map(agent => {
                const selected = profileId === agent.id;
                const name = agentDisplayName(agent);
                const meta = agentMetaLine(agent);
                const notes = agent.notes?.trim();
                return <View key={agent.id}>
                  <View style={{ height: hairline, backgroundColor: colors.border }} />
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={name}
                    accessibilityState={{ selected, disabled: busy }}
                    {...aria({ selected })}
                    disabled={busy}
                    onPress={() => { if (!busy) { setProfileId(agent.id); setAgentOpen(false); } }}
                    style={state => {
                      const { pressed, hovered } = hoverable(state);
                      return { paddingHorizontal: space.md, paddingVertical: 10, gap: 3, backgroundColor: selected ? accentSoft : pressed || hovered ? colors.surface1 : "transparent", opacity: busy ? 0.6 : 1 };
                    }}
                  >
                    <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
                      <Icon name="Bot" size={iconSize.md} color={selected ? accentMark : colors.foregroundMuted} />
                      <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, color: colors.foreground, fontSize: fontSize.body, fontWeight: "600" }}>{name}</Text>
                      {selected ? <Icon name="Check" size={iconSize.lg} color={accentMark} /> : null}
                    </View>
                    {meta ? <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>{meta}</Text> : null}
                    {notes ? <Text numberOfLines={2} style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, lineHeight: 17, opacity: 0.82 }}>{notes}</Text> : null}
                  </Pressable>
                </View>;
              })}
              {agentOptions.isPending ? <View accessibilityRole="progressbar" accessibilityLabel={t("launchUi.loading")} style={{ flexDirection: "row", alignItems: "center", gap: space.sm, paddingHorizontal: space.md, paddingVertical: space.md, borderTopWidth: agents.length ? hairline : 0, borderTopColor: colors.border }}>
                <ActivityIndicator size="small" color={colors.foregroundMuted} />
                <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>{t("launchUi.loading")}</Text>
              </View> : null}
              {agentOptions.isError ? <View style={{ gap: space.sm, paddingHorizontal: space.md, paddingVertical: space.md, borderTopWidth: agents.length ? hairline : 0, borderTopColor: colors.border }}>
                <Text style={{ color: toneColor(theme, "danger", "text"), fontSize: fontSize.meta }}>{errorMessage(agentOptions.error, t("launchUi.requestFailed"))}</Text>
                <Button theme={theme} label={t("launchUi.reload")} icon="RefreshCw" size="sm" compact={compact} onPress={() => void agentOptions.refetch()} />
              </View> : null}
            </View> : null}
          </View>
        </> : null}
      </View> : null}
      {bodyField}
      {fields.kind === "prompt" || enhanceNotice ? <View style={{ gap: space.sm }}>
        <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: space.sm }}>
          {fields.kind === "prompt" ? <Button theme={theme} label={t("editor.generateTemplate")} icon="WandSparkles" size="sm" compact={compact} busy={enhancing} disabled={busy || changedElsewhere} onPress={() => { void enhance(); }} /> : null}
        </View>
        {enhanceNotice ? <Banner theme={theme} tone="info" message={enhanceNotice} /> : null}
      </View> : null}
      {compact && creating && fields.kind !== "task" ? <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>{copyDraft}</View> : null}
    </ScrollView>
    {compact ? <View testID="compact-editor-footer" style={{ padding: space.md, backgroundColor: colors.surface1, borderTopWidth: hairline, borderTopColor: colors.border }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
        {creating && fields.kind === "task" ? <>
          <Button testID={submitTestID} theme={theme} label={resolvedSubmitLabel} variant="secondary" compact grow disabled={!canSave} onPress={() => onSave(latest.current.fields)} />
          {onStart ? <Button theme={theme} label={startLabel} icon="Play" variant="primary" compact grow busy={busy} disabled={!canSave} onPress={() => onStart(latest.current.fields, designFirst ? "design-first" : undefined, profileId)} /> : null}
        </> : !creating ? <>
          <Button theme={theme} label={t("editor.cancel")} variant="secondary" compact grow disabled={busy} onPress={onCancel} />
          <Button testID={submitTestID} theme={theme} label={resolvedSubmitLabel} variant="primary" compact grow busy={busy} disabled={!canSave} onPress={() => onSave(latest.current.fields)} />
        </> : <Button testID={submitTestID} theme={theme} label={resolvedSubmitLabel} variant="primary" compact grow busy={busy} disabled={!canSave} onPress={() => onSave(latest.current.fields)} />}
      </View>
    </View> : <View style={[bar, { borderTopWidth: hairline }]}>
      {banners}
      <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: space.sm, rowGap: space.sm }}>{copyDraft}<Spacer />{cancel}{save}{start}</View>
    </View>}
    {parentPickerOpen && allItems !== undefined ? (
      <ReparentPicker
        itemId={editor.original?.id ?? "__draft__"}
        currentParentId={fields.parentId ?? null}
        items={allItems}
        pools={pools}
        theme={theme}
        open={parentPickerOpen}
        compact={compact}
        busy={busy}
        onClose={() => setParentPickerOpen(false)}
        onSelectParent={nextParentId => {
          update({ parentId: nextParentId });
          setParentPickerOpen(false);
        }}
      />
    ) : null}
  </AvoidView>;
}
