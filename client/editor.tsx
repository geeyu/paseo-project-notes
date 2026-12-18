import { t } from "../shared/text";
import { currentLanguage } from "../shared/i18n";
import type { PluginTheme } from "@getpaseo/plugin";
import { Icon, ScrollView } from "@getpaseo/plugin/client/react-native";
import { useRpc } from "@getpaseo/plugin/client";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import type { BoardItem, NoteFields, NoteKind } from "../shared/board";
import { Banner, Button, Chip, IconButton, Spacer, fontSize, hairline, radius, space, toneColor } from "./kit";
import { addDays, localDay, normalizeTags, weekBounds } from "../shared/organize";
import { bodyMediaRefs, removeMediaRef } from "../shared/media";
import { uploadMediaPathRpc } from "../shared/board";
import { basename, fileLinkMarkdown, filePathFromLink } from "../shared/files";
import { canPickFiles, pathOfFile, pickFiles } from "./desktop";
import { MediaPicture, useMediaImagesDirect, usePasteImages } from "./media";
import { promptEnvironmentRpc, structurePrompt } from "../shared/enhance";
import { analyzeRpc } from "../shared/analyze";
import { spacePanelRpc } from "../shared/spaces";
import { renderTemplate, workflowsReadRpc } from "../shared/workflows";
import type { InferResult } from "../shared/infer";
import { defaultWorkflowStartsDesign, isDesignStage, workflowStages } from "./workflow-form";
import { FieldLabel, FormField, MARK_HUES, StatusSegmented, TagChips, WORK_TYPES, WORK_TYPE_LABELS, WORK_TYPE_TONES, workTypeOf, shortDay } from "./ui";

export type Editor = { original: BoardItem | null; projectId: string; fields: NoteFields };
export function newFields(kind: NoteKind, status: NoteFields["status"] = "todo", filing: { poolId?: string | null; moduleId?: string | null; workType?: NoteFields["workType"] } = {}): NoteFields {
  return { kind, status, title: "", body: "", priority: "normal", pinned: false, parentId: null,
    ...(kind === "task" ? { poolId: filing.poolId ?? null, moduleId: filing.moduleId ?? null, workType: filing.workType ?? "requirement" } : {}) };
}
export function editorFor(item: BoardItem): Editor { return { original: item, projectId: item.projectId, fields: { ...item, parentId: item.parentId ?? null, poolId: item.poolId ?? null, moduleId: item.moduleId ?? null } }; }

const TITLE_HINTS: Record<NoteKind, string> = { get task() { return t("editor.taskTitleHint"); }, get prompt() { return t("editor.promptTitleHint"); }, get idea() { return t("editor.ideaTitleHint"); } };
const BODY_HINTS: Record<NoteKind, string> = { get task() { return t("editor.taskBodyHint"); }, get prompt() { return t("editor.promptBodyHint"); }, get idea() { return t("editor.ideaBodyHint"); } };

/**
 * New / edit form for a bounded sheet body (Modal.Content scrollable={false}): the fields scroll on their own and
 * 保存 stays pinned — above the keyboard on phones, in the footer on desktop. The project is fixed after creation.
 */
export function EditorForm({ theme, hostId, editor, projectName, parentTitle = null, busy, compact, error, changedElsewhere, pools = [], modules = [], repos = [], knownTags = [], parentOptions = [], onFiling, onManage, defaultRepo, onCancel, onSave, onStart, onCreateNew, onChooseAgent, onCopyDraft, onLoadLatest }: {
  theme: PluginTheme; hostId: string; editor: Editor; projectName: string; busy: boolean; compact: boolean; error: string | null; changedElsewhere: boolean;
  /** The card this draft is a subtask of, shown above the fields; null for a root card. */
  parentTitle?: string | null;
  /** Selectable parent tasks from the board (`allItems`), excluding the note itself. */
  parentOptions?: readonly { id: string; title: string }[];
  /** The library tree: a task is filed under a pool and one of its modules; the Paseo project only matters at launch. */
  pools?: readonly { id: string; name: string }[]; modules?: readonly { id: string; poolId: string; name: string }[];
  /** The repositories this note may start in: the pool's bound list, or the one fallback when it has none. */
  repos?: readonly { id: string; name: string }[];
  /** Tags already in use, offered to the inferrer so a body mention reuses an existing tag. */
  knownTags?: readonly string[];
  onFiling?: (poolId: string, moduleId: string | null) => void; onManage?: () => void;
  /** The repository a pool starts in when the person files the note under it. */
  defaultRepo?: (poolId: string, moduleId?: string | null) => string | null;
  onCancel: () => void; onSave: (fields: NoteFields) => void; onStart?: (fields: NoteFields, workflowId?: string) => void; onCreateNew?: (fields: NoteFields) => void; onChooseAgent?: (fields: NoteFields) => void; onCopyDraft: (fields: NoteFields) => void; onLoadLatest: () => void;
}) {
  const [filingOpen, setFilingOpen] = useState(false);
  const probe = useRpc(promptEnvironmentRpc);
  const [enhancing, setEnhancing] = useState(false);
  const [enhanceNotice, setEnhanceNotice] = useState<string | null>(null);
  const analyze = useRpc(analyzeRpc);
  const readWorkflows = useRpc(workflowsReadRpc);
  const [analyzing, setAnalyzing] = useState(false);
  const [analyzeNotice, setAnalyzeNotice] = useState<{ message: string; tone: "info" | "warning" } | null>(null);
  const [analysis, setAnalysis] = useState<{ original: string; suggestion: InferResult; source: "local" | "ai" } | null>(null);
  const [workflowId, setWorkflowId] = useState("");
  const [parentOpen, setParentOpen] = useState(false);
  const [pasting, setPasting] = useState(false);
  // A new note only needs its body; deadline, tags and marks stay behind one optional row.
  const [moreOpen, setMoreOpen] = useState(false);
  // The form owns what is being typed. A keystroke rerenders only this sheet, never the board behind it; that keeps
  // Chinese IME composition and fast typing from stalling on a whole-board reconciliation.
  const [fields, setFields] = useState<NoteFields>(editor.fields);
  const update = (patch: Partial<NoteFields>) => setFields(previous => ({ ...previous, ...patch }));
  const workflows = useQuery({
    queryKey: ["project-notes", "workflows", currentLanguage()], queryFn: () => readWorkflows({}),
    enabled: fields.kind === "task", retry: false, refetchOnWindowFocus: false, staleTime: 30_000,
  });
  const readSpaces = useRpc(spacePanelRpc);
  const spaces = useQuery({
    queryKey: ["project-notes", "space-panel", "editor", currentLanguage()], queryFn: () => readSpaces({}),
    enabled: fields.kind === "task" && Boolean(workflows.data), retry: false, refetchOnWindowFocus: false, staleTime: 10_000,
  });
  const [dueText, setDueText] = useState(editor.fields.due ?? "");
  const [tagText, setTagText] = useState((editor.fields.tags ?? []).join(", "));
  const caret = useRef({ start: -1, end: -1 });
  const [pasteNotice, setPasteNotice] = useState<string | null>(null);
  const pasteImages = usePasteImages(message => setPasteNotice(t("editor.imageRejected", { message })));
  const uploadPath = useRpc(uploadMediaPathRpc);
  const latest = useRef(editor); latest.current = { ...editor, fields };
  // Filing can move the note to a pool with another repository set; fall back to its first repository at once.
  useEffect(() => { if (!fields.repoId && repos.length) setFields(previous => previous.repoId ? previous : { ...previous, repoId: repos[0]!.id }); }, [repos, fields.repoId]);
  const viewed = useRef({ id: editor.original?.id ?? "new", revision: editor.original?.revision ?? 0 });
  // An explicit 载入最新 replaces the draft; the board's own refreshes must never overwrite what is being typed.
  useEffect(() => {
    const id = editor.original?.id ?? "new", revision = editor.original?.revision ?? 0;
    if (id === viewed.current.id && revision === viewed.current.revision) return;
    viewed.current = { id, revision };
    setFields(editor.fields); setDueText(editor.fields.due ?? ""); setTagText((editor.fields.tags ?? []).join(", "));
  }, [editor.original?.id, editor.original?.revision, editor.fields]);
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
      if (files.length) setPasteNotice(t("files.noPath"));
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
    try { paths = await pickFiles(); } catch (failure) { setPasteNotice(failure instanceof Error ? failure.message : String(failure)); return; }
    if (!paths.length) return;
    setPasteNotice(null);
    setPasting(true);
    try {
      const lines: string[] = [];
      for (const file of paths) {
        if (/\.(png|jpe?g|gif|webp)$/i.test(file)) lines.push(`![image](${(await uploadPath({ path: file })).ref})`);
        else lines.push(fileLinkMarkdown(basename(file), file));
      }
      insertLines(lines);
    } catch (failure) { setPasteNotice(failure instanceof Error ? failure.message : String(failure)); }
    finally { if (mounted.current) setPasting(false); }
  }
  async function enhance() {
    if (enhancing || busy) return;
    const draft = latest.current;
    setEnhancing(true); setEnhanceNotice(null);
    try {
      const environment = await probe({ projectId: draft.projectId });
      if (!mounted.current) return;
      const current = latest.current;
      if (current.projectId !== draft.projectId || current.fields.title !== draft.fields.title || current.fields.body !== draft.fields.body || current.fields.kind !== draft.fields.kind) {
        setEnhanceNotice(t("editor.draftChanged")); return;
      }
      update({ body: structurePrompt(draft.fields.title, draft.fields.body, environment) });
      setEnhanceNotice(environment.notices.join(" ") || t("editor.templateReady"));
    } catch (error) { if (mounted.current) setEnhanceNotice(error instanceof Error ? error.message : t("editor.templateFailed")); }
    finally { if (mounted.current) setEnhancing(false); }
  }
  /** Ask for a suggestion and show it beside the original text; nothing is written until the person accepts. */
  async function organize() {
    if (analyzing || busy) return;
    const draft = latest.current;
    setAnalyzing(true); setAnalyzeNotice(null);
    try {
      const result = await analyze({
        projectId: draft.projectId, body: draft.fields.body, ...(draft.fields.title.trim() ? { title: draft.fields.title } : {}),
        kind: draft.fields.kind, pools: [...pools], modules: [...modules], knownTags: [...knownTags],
      });
      if (!mounted.current) return;
      if (result.error) console.warn("[project-notes] analyze fell back", result.error);
      if (result.suggestion) {
        setAnalysis({ original: draft.fields.body.trim() || draft.fields.title, suggestion: result.suggestion, source: result.source });
      }
      setAnalyzeNotice(result.error ? { message: t("editor.aiFallback"), tone: "info" } : { message: result.source === "ai" ? t("editor.aiDone") : t("editor.aiLocal"), tone: "info" });
    } catch (error) {
      console.warn("[project-notes] analyze failed", error);
      if (mounted.current) setAnalyzeNotice({ message: t("editor.aiFailed"), tone: "warning" });
    } finally { if (mounted.current) setAnalyzing(false); }
  }
  const applySuggestion = (suggestion: InferResult, target = latest.current.fields) => {
    const task = target.kind === "task";
    return {
      ...target, title: suggestion.title || target.title, workType: suggestion.workType, priority: suggestion.priority, tags: suggestion.tags,
      ...(task && suggestion.poolId ? { poolId: suggestion.poolId } : {}),
      ...(task && suggestion.moduleId ? { moduleId: suggestion.moduleId } : {}),
    };
  };
  const applyToCurrent = () => {
    if (!analysis || busy) return;
    update(applySuggestion(analysis.suggestion));
    setAnalysis(null);
    setAnalyzeNotice({ message: t("editor.aiApplied"), tone: "info" });
  };
  const acceptAsNewTask = () => {
    if (!analysis || busy) return;
    const next: NoteFields = { ...applySuggestion(analysis.suggestion), kind: "task", status: "todo" };
    setAnalysis(null);
    if (creating) { onSave(next); return; }
    if (onCreateNew) { onCreateNew(next); return; }
    setAnalyzeNotice({ message: t("editor.aiNewUnavailable"), tone: "warning" });
  };
  const today = localDay();
  const creating = editor.original === null, { colors } = theme;
  const pool = pools.find(value => value.id === fields.poolId) ?? null;
  const module = modules.find(value => value.id === fields.moduleId) ?? null;
  const bodyRefs = useMemo(() => bodyMediaRefs(fields.body), [fields.body]);
  const pastedImages = useMediaImagesDirect(bodyRefs, hostId);
  const removeImage = (ref: string) => update({ body: removeMediaRef(fields.body, ref) });
  // What was pasted shows as thumbnails inside the body field, so the picture sits where it was inserted.
  const imageStrip = bodyRefs.length ? <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.sm }}>
    {bodyRefs.map(ref => <View key={ref} style={{ width: 72, gap: space.xs }}>
      <View style={{ borderRadius: radius.md, overflow: "hidden", borderWidth: hairline, borderColor: colors.border }}>
        {pastedImages.images.get(ref) ? <MediaPicture image={pastedImages.images.get(ref)!} size={72} />
          : pastedImages.loaded ? <View style={{ height: 72, alignItems: "center", justifyContent: "center" }}><Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>{t("editor.imageMissing")}</Text></View>
            : <View style={{ height: 72 }} />}
      </View>
      <IconButton theme={theme} icon="Trash2" size="sm" label={t("editor.imageRemove")} onPress={() => { if (!busy) removeImage(ref); }} />
    </View>)}
  </View> : null;
  const canSave = !busy && !enhancing && !analyzing && !changedElsewhere && (fields.title.trim().length > 0 || fields.body.trim().length > 0);
  const workflowConfig = workflows.data?.config;
  const workflowEntries = workflowConfig ? Object.entries(workflowConfig.workflows.items) : [];
  const selectedWorkflowId = workflowId && workflowConfig?.workflows.items[workflowId] ? workflowId : workflowConfig?.workflows.default ?? workflowEntries[0]?.[0] ?? "";
  const selectedWorkflow = workflowConfig?.workflows.items[selectedWorkflowId] ?? null;
  const selectedStage = selectedWorkflow?.stages[0] ?? null;
  const defaultWorkflow = workflowConfig ? workflowStages(workflowConfig, workflowConfig.workflows.default) : null;
  const startsDesign = selectedStage ? isDesignStage(selectedStage) : defaultWorkflowStartsDesign(workflowConfig);
  const start = creating && fields.kind === "task" && onStart ? <Button theme={theme} label={t(startsDesign ? "editor.createAndStartDesign" : "editor.createAndStart")} icon="Play" variant="primary" busy={busy} disabled={!canSave} onPress={() => onStart(latest.current.fields, selectedWorkflowId || undefined)} /> : null;
  const choose = creating && fields.kind === "task" && onChooseAgent ? <Button theme={theme} label={t("editor.chooseAgent")} icon="Settings2" size="sm" variant="ghost" busy={busy} disabled={!canSave} onPress={() => onChooseAgent(latest.current.fields)} /> : null;
  const save = <Button theme={theme} label={t(creating ? (fields.kind === "task" ? "editor.saveTodo" : "editor.create") : "editor.save")} variant={start ? "secondary" : "primary"} busy={busy} disabled={!canSave} onPress={() => onSave(latest.current.fields)} />;
  // Edit mode keeps a single 保存 action; copying a draft only exists while creating.
  const copyDraft = creating ? <Button theme={theme} label={t("editor.copyDraft")} icon="Copy" variant="ghost" size="sm" onPress={() => onCopyDraft(latest.current.fields)} /> : null;
  const cancel = <Button theme={theme} label={t("editor.cancel")} disabled={busy} onPress={onCancel} />;
  const banners = changedElsewhere || error ? <View style={{ gap: space.sm }}>
    {changedElsewhere ? <Banner theme={theme} tone="warning" message={t("editor.changedElsewhere")} action={{ label: t("editor.loadLatest"), onPress: onLoadLatest }} /> : null}
    {error ? <Banner theme={theme} tone="danger" message={t("editor.errorDraftKept", { error })} /> : null}
  </View> : null;
  const bar = { gap: space.md, paddingHorizontal: space.xl, paddingVertical: space.md, borderColor: colors.surface2 };
  const bodyField = <FormField theme={theme} label={t("editor.body")} value={fields.body} onChangeText={body => update({ body })} maxLength={32000} editable={!busy} multiline grow={!compact} autoFocus={creating} minHeight={compact ? 140 : 160} maxHeight={compact ? 320 : undefined} placeholder={BODY_HINTS[fields.kind]} onPasteFiles={paste} onSelectionChange={(start, end) => { caret.current = { start, end }; }}
    below={imageStrip}
    footer={pasting ? { text: t("editor.imagePasting") } : pasteNotice ? { text: pasteNotice, tone: "danger" } : { text: t("editor.imageHint") }}
    corner={canPickFiles() ? <IconButton theme={theme} icon="Plus" label={t("editor.attach")} disabled={busy || pasting} onPress={() => void attach()} /> : undefined} />;
  const isolationLabel = workflowConfig?.space.isolation === "worktree" ? t("launchUi.worktree") : t("launchUi.local");
  const spacePreview = useMemo(() => {
    if (!workflowConfig) return null;
    const mode = workflowConfig.space.mode;
    if (mode === "per-task") return { text: t("editor.spaceTargetPerTask", { isolation: isolationLabel }), reuse: false };
    const key = mode === "per-pool" ? `pool:${fields.poolId ?? editor.projectId}` : `repo:${fields.repoId ?? editor.projectId}`;
    const existing = spaces.data?.spaces.find(space => space.entry.key === key);
    return existing
      ? { text: t("editor.spaceTargetReuse", { name: existing.entry.title || existing.entry.workspaceId }), reuse: true }
      : { text: t("editor.spaceTargetNew", { isolation: isolationLabel }), reuse: false };
  }, [workflowConfig, isolationLabel, fields.poolId, fields.repoId, editor.projectId, spaces.data]);
  const templatePreview = useMemo(() => {
    if (!workflowConfig || fields.kind !== "task") return "";
    const template = selectedStage?.template ?? workflowConfig.templates.task;
    const parent = fields.parentId ? parentOptions.find(option => option.id === fields.parentId)?.title ?? parentTitle ?? "" : "";
    try {
      return renderTemplate(template, {
        id: (editor.original?.id ?? "new").slice(0, 8), itemId: editor.original?.id ?? "new", title: fields.title || TITLE_HINTS.task,
        body: fields.body.slice(0, 240), pool: pool?.name ?? "", module: module?.name ?? "", cli: "", "parent.title": parent, "parent.body": "", syncNote: "",
      }, { lenient: true });
    } catch { return template; }
  }, [workflowConfig, fields.kind, selectedStage, fields.parentId, fields.title, fields.body, parentOptions, parentTitle, editor.original?.id, pool?.name, module?.name]);
  const parentCandidates = parentOptions.filter(option => option.id !== editor.original?.id);
  const parentLabel = fields.parentId ? (parentOptions.find(option => option.id === fields.parentId)?.title ?? parentTitle) : null;
  return <View style={{ flex: 1, minHeight: 0 }}>
    {compact ? <View style={[bar, { borderBottomWidth: hairline }]}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}><Text numberOfLines={1} style={{ flex: 1, minWidth: 0, color: colors.foregroundMuted, fontSize: fontSize.small }}>{fields.kind === "task" ? `${pool?.name ?? t("board.unnamedProject")} / ${module?.name ?? t("checklist.ungrouped")}` : ""}</Text>{choose}{start}{save}</View>
      {banners}
    </View> : null}
    <ScrollView style={{ flex: 1, minHeight: 0 }} keyboardShouldPersistTaps="handled" contentContainerStyle={{ flexGrow: 1, gap: space.lg, padding: space.xl }}>
      {parentTitle ? <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs + 2, minHeight: 24 }}>
        <Icon name="Layers" size={14} color={colors.foregroundMuted} />
        <Text numberOfLines={1} style={{ flexShrink: 1, minWidth: 0, color: colors.foregroundMuted, fontSize: fontSize.small }}>{t("editor.childOf", { title: parentTitle })}</Text>
      </View> : null}
      {creating ? null : <Button theme={theme} label={t("editor.projectLocked", { name: projectName })} icon="Folder" disabled onPress={() => undefined} />}
      {fields.kind === "task" ? <View style={{ gap: space.xs + 2 }}>
        <FieldLabel theme={theme}>{t("editor.workflowLabel")}</FieldLabel>
        {workflowEntries.length ? <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.xs + 2 }}>
          {workflowEntries.map(([id, workflow]) => <Chip key={id} theme={theme} label={workflow.name || id} selected={selectedWorkflowId === id} onPress={() => { if (!busy) setWorkflowId(id); }} />)}
        </View> : defaultWorkflow ? <Text style={{ color: colors.foreground, fontSize: fontSize.body }}>{defaultWorkflow.workflow.name} · {defaultWorkflow.workflow.stages[0]?.id ?? ""}</Text> : null}
        <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, lineHeight: 16 }}>{t("editor.workflowHint")}</Text>
        {spacePreview ? <View style={{ gap: 3 }}>
          <FieldLabel theme={theme}>{t("editor.spaceTargetTitle")}</FieldLabel>
          <Chip theme={theme} tone={spacePreview.reuse ? "success" : "info"} label={spacePreview.text} selected />
          <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, lineHeight: 16 }}>{t("editor.spaceTargetHint")}</Text>
        </View> : null}
        {templatePreview ? <View style={{ gap: 3 }}>
          <FieldLabel theme={theme}>{t("editor.templatePreview")}</FieldLabel>
          <View style={{ padding: space.sm, borderRadius: radius.md, borderWidth: hairline, borderColor: colors.border, backgroundColor: colors.surface1 }}>
            <Text selectable numberOfLines={6} style={{ color: colors.foreground, fontSize: fontSize.meta, lineHeight: 18 }}>{templatePreview}</Text>
          </View>
          <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, lineHeight: 16 }}>{t("editor.templateHint")}</Text>
        </View> : null}
      </View> : null}
      {/* New notes start with the one thing a person must write; filing and repository are defaults below it. */}
      {creating ? bodyField : null}
      {fields.kind === "task" ? <View style={{ gap: space.xs + 2 }}>
        <FieldLabel theme={theme}>{t("editor.filing")}</FieldLabel>
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
          <Icon name="FolderTree" size={15} color={colors.foregroundMuted} />
          <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, color: colors.foreground, fontSize: fontSize.body }}>
            {pool?.name ?? t("board.unnamedProject")}<Text style={{ color: colors.foregroundMuted }}> / </Text>{module?.name ?? t("checklist.ungrouped")}
          </Text>
          <Button theme={theme} label={t("editor.changeFiling")} icon="FolderInput" size="sm" variant="ghost" disabled={busy || !pools.length} onPress={() => setFilingOpen(value => !value)} />
        </View>
        {!pools.length ? <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
          <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.small }}>{t("library.emptyPools")}</Text>
          {onManage ? <Button theme={theme} label={t("library.manage")} size="sm" variant="ghost" onPress={onManage} /> : null}
        </View> : null}
        {filingOpen ? <View style={{ gap: 2, borderWidth: hairline, borderColor: colors.border, borderRadius: radius.md, padding: space.xs }}>
          {pools.map(value => <View key={value.id} style={{ gap: 1 }}>
            <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: "600", paddingHorizontal: space.sm, paddingTop: space.xs }}>{value.name}</Text>
            <Pressable accessibilityRole="button" onPress={() => { onFiling?.(value.id, null); update({ poolId: value.id, moduleId: null, repoId: defaultRepo?.(value.id) ?? null }); setFilingOpen(false); }}
              style={{ paddingVertical: space.xs + 2, paddingHorizontal: space.sm, borderRadius: radius.sm, backgroundColor: value.id === fields.poolId && !fields.moduleId ? toneColor(theme, "info", "soft") : "transparent" }}>
              <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.small }}>{t("checklist.ungrouped")}</Text>
            </Pressable>
            {modules.filter(entry => entry.poolId === value.id).map(entry => <Pressable key={entry.id} accessibilityRole="button" onPress={() => { onFiling?.(value.id, entry.id); update({ poolId: value.id, moduleId: entry.id, repoId: defaultRepo?.(value.id, entry.id) ?? null }); setFilingOpen(false); }}
              style={{ paddingVertical: space.xs + 2, paddingHorizontal: space.sm, borderRadius: radius.sm, backgroundColor: entry.id === fields.moduleId ? toneColor(theme, "info", "soft") : "transparent" }}>
              <Text style={{ color: colors.foreground, fontSize: fontSize.small }}>{entry.name}</Text>
            </Pressable>)}
          </View>)}
        </View> : null}
      </View> : null}
      {/* A new card takes only its content: the title and work type are derived locally, then refined by the agent. */}
      {fields.kind === "task" ? <View style={{ gap: space.xs + 2 }}>
        <FieldLabel theme={theme}>{t("editor.repo")}</FieldLabel>
        {repos.length === 0 ? <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.small }}>{t("editor.repoEmpty")}</Text>
          : repos.length === 1 ? <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs + 2, minHeight: 28 }}>
            <Icon name="FolderGit2" size={14} color={colors.foregroundMuted} />
            <Text numberOfLines={1} style={{ flexShrink: 1, color: colors.foreground, fontSize: fontSize.body }}>{repos[0]!.name}</Text>
            <Text style={{ color: toneColor(theme, "info"), fontSize: fontSize.meta, fontWeight: "600" }}>{t("library.repoDefault")}</Text>
          </View>
          : <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.xs + 2 }}>{(() => {
            const defaultId = defaultRepo?.(fields.poolId ?? editor.projectId, fields.moduleId) ?? repos[0]?.id;
            return repos.map(repo => <Chip key={repo.id} theme={theme} label={repo.id === defaultId ? `${repo.name} · ${t("library.repoDefault")}` : repo.name}
              selected={fields.repoId === repo.id} onPress={() => { if (!busy) update({ repoId: repo.id }); }} />);
          })()}</View>}
        <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, lineHeight: 16 }}>{repos.length ? t("editor.repoDefaultHint") : t("editor.repoUnbound")}</Text>
      </View> : null}
      {fields.kind === "task" ? <View style={{ gap: space.xs + 2 }}>
        <FieldLabel theme={theme}>{t("editor.parentLabel")}</FieldLabel>
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
          <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, color: parentLabel ? colors.foreground : colors.foregroundMuted, fontSize: fontSize.body }}>{parentLabel ?? t("editor.parentPlaceholder")}</Text>
          {fields.parentId ? <Button theme={theme} label={t("editor.parentClear")} size="sm" variant="ghost" disabled={busy} onPress={() => { update({ parentId: null }); setParentOpen(false); }} /> : null}
          <Button theme={theme} label={t("editor.parentPick")} icon="Layers" size="sm" variant="ghost" disabled={busy || !parentCandidates.length} onPress={() => setParentOpen(value => !value)} />
        </View>
        {parentOpen ? <View style={{ gap: 2, borderWidth: hairline, borderColor: colors.border, borderRadius: radius.md, padding: space.xs }}>
          {parentCandidates.length === 0 ? <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, padding: space.xs }}>{t("editor.parentEmpty")}</Text>
            : parentCandidates.slice(0, 60).map(option => <Pressable key={option.id} accessibilityRole="button" onPress={() => { if (busy) return; update({ parentId: option.id }); setParentOpen(false); }}
              style={{ paddingVertical: space.xs + 2, paddingHorizontal: space.sm, borderRadius: radius.sm, backgroundColor: option.id === fields.parentId ? toneColor(theme, "info", "soft") : "transparent" }}>
              <Text numberOfLines={1} style={{ color: colors.foreground, fontSize: fontSize.small }}>{option.title}</Text>
            </Pressable>)}
        </View> : null}
      </View> : null}
      {creating ? null : <FormField theme={theme} label={t("editor.title")} value={fields.title} onChangeText={title => update({ title })} maxLength={160} editable={!busy} placeholder={TITLE_HINTS[fields.kind]} onSubmitEditing={canSave ? () => onSave(latest.current.fields) : undefined} />}
      <View style={{ gap: space.sm }}>
        <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: space.sm }}>
          {creating ? null : <Button theme={theme} label={analyzing ? t("editor.aiOrganizing") : t("editor.aiOrganize")} icon="Sparkles" size="sm" busy={analyzing} disabled={busy || (!fields.title.trim() && !fields.body.trim())} onPress={() => { void organize(); }} />}
          {fields.kind === "prompt" ? <Button theme={theme} label={t("editor.generateTemplate")} icon="WandSparkles" size="sm" busy={enhancing} disabled={busy || changedElsewhere} onPress={() => { void enhance(); }} /> : null}
        </View>
        {analyzeNotice ? <Banner theme={theme} tone={analyzeNotice.tone} message={analyzeNotice.message} /> : null}
        {enhanceNotice ? <Banner theme={theme} tone="info" message={enhanceNotice} /> : null}
        {analysis ? <View style={{ gap: space.sm, padding: space.md, borderRadius: radius.md, borderWidth: hairline, borderColor: colors.border, backgroundColor: colors.surface1 }}>
          <Text style={{ color: colors.foreground, fontSize: fontSize.small, fontWeight: "600" }}>{t("editor.aiAnalyzeTitle")}</Text>
          <View style={{ gap: 2 }}>
            <FieldLabel theme={theme}>{t("editor.aiOriginal")}</FieldLabel>
            <Text selectable style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, lineHeight: 17 }}>{analysis.original}</Text>
          </View>
          <View style={{ gap: space.xs }}>
            <FieldLabel theme={theme}>{t("editor.aiSuggestionTitle")}</FieldLabel>
            <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.small }}>{t("editor.aiFieldTitle", { value: analysis.suggestion.title || t("editor.aiNone") })}</Text>
            <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.small }}>{t("editor.aiFieldType", { value: WORK_TYPE_LABELS[analysis.suggestion.workType] })}</Text>
            <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.small }}>{t("editor.aiFieldTags", { value: analysis.suggestion.tags.length ? analysis.suggestion.tags.join(t("launchUi.listSeparator")) : t("editor.aiNone") })}</Text>
          </View>
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.sm }}>
            <Button theme={theme} label={t("editor.aiAcceptNew")} size="sm" variant="primary" disabled={busy || (!creating && !onCreateNew)} onPress={acceptAsNewTask} />
            <Button theme={theme} label={t("editor.aiApplyCurrent")} size="sm" disabled={busy} onPress={applyToCurrent} />
            <Button theme={theme} label={t("editor.aiDiscard")} size="sm" variant="ghost" disabled={busy} onPress={() => { setAnalysis(null); setAnalyzeNotice({ message: t("editor.aiDiscarded"), tone: "info" }); }} />
          </View>
        </View> : null}
      </View>
      {fields.kind === "task" && !creating ? <View style={{ gap: space.xs + 2 }}>
        <FieldLabel theme={theme}>{t("editor.workType")}</FieldLabel>
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.xs + 2 }}>
          {WORK_TYPES.map(type => <Chip key={type} theme={theme} label={WORK_TYPE_LABELS[type]} tone={WORK_TYPE_TONES[type]} selected={(fields.workType ?? workTypeOf(fields)) === type}
            onPress={() => { if (!busy) update({ workType: type }); }} />)}
        </View>
      </View> : null}
      {creating ? null : bodyField}
      {creating ? <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
        <Spacer />
        <Button theme={theme} label={moreOpen ? t("editor.fewerAttributes") : t("editor.moreAttributes")} icon={moreOpen ? "ChevronUp" : "SlidersHorizontal"} size="sm" variant="ghost" onPress={() => setMoreOpen(value => !value)} />
      </View> : null}
      {!creating || moreOpen ? <>
      <View style={{ gap: space.xs + 2 }}>
        <FieldLabel theme={theme}>{t("editor.due")}</FieldLabel>
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, flexWrap: "wrap" }}>
          {([
            { key: "today", label: t("editor.dueToday"), day: today },
            { key: "tomorrow", label: t("editor.dueTomorrow"), day: addDays(today, 1) },
            { key: "week", label: t("editor.dueThisWeek"), day: weekBounds(today).end },
          ]).map(option => <Chip key={option.key} theme={theme} icon="CalendarDays" label={option.day === fields.due ? shortDay(option.day) : option.label} selected={fields.due === option.day}
            onPress={() => { if (busy) return; const next = fields.due === option.day ? null : option.day; setDueText(next ?? ""); update({ due: next }); }} />)}
          {fields.due ? <Chip theme={theme} icon="X" label={t("editor.dueClear")} onPress={() => { if (busy) return; setDueText(""); update({ due: null }); }} /> : null}
        </View>
        <FormField theme={theme} label={t("editor.dueCustom")} value={dueText} placeholder="YYYY-MM-DD" multiline={false} editable={!busy} maxLength={10}
          onChangeText={value => {
            setDueText(value);
            const trimmed = value.trim();
            if (!trimmed) { if (fields.due) update({ due: null }); return; }
            if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) update({ due: trimmed });
          }}
          footer={dueText.trim() && !/^\d{4}-\d{2}-\d{2}$/.test(dueText.trim()) ? { text: t("schema.dueFormat"), tone: "danger" as const } : { text: t("editor.dueHint") }} />
      </View>
      <View style={{ gap: space.xs + 2 }}>
        <FieldLabel theme={theme}>{t("editor.tags")}</FieldLabel>
        <FormField theme={theme} label={t("editor.tags")} value={tagText} placeholder={t("editor.tagsPlaceholder")} multiline={false} editable={!busy} maxLength={200}
          onChangeText={value => { setTagText(value); update({ tags: normalizeTags(value.split(/[,，]/)) }); }}
          footer={{ text: t("editor.tagsHint") }} />
        {fields.tags?.length ? <TagChips theme={theme} tags={fields.tags} max={12} /> : null}
      </View>
      <View style={{ flexDirection: "row", flexWrap: "wrap", columnGap: space.xl, rowGap: space.lg }}>
        {fields.kind === "task" ? <View style={{ gap: space.xs + 2 }}>
          <FieldLabel theme={theme}>{t("editor.status")}</FieldLabel>
          <StatusSegmented theme={theme} value={fields.status} onChange={status => { if (!busy) update({ status }); }} />
        </View> : null}
        <View style={{ gap: space.xs + 2 }}>
          <FieldLabel theme={theme}>{t("editor.marks")}</FieldLabel>
          <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, minHeight: 32 }}>
            <Chip theme={theme} icon="Flag" label={t("editor.priority")} selected={fields.priority === "high"} tone={fields.priority === "high" ? MARK_HUES.high : undefined} onPress={() => { if (!busy) update({ priority: fields.priority === "high" ? "normal" : "high" }); }} />
            <Chip theme={theme} icon="Pin" label={t("editor.pin")} selected={fields.pinned} tone={fields.pinned ? MARK_HUES.pinned : undefined} onPress={() => { if (!busy) update({ pinned: !fields.pinned }); }} />
          </View>
        </View>
      </View>
      </> : null}
      {compact ? <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>{copyDraft}<Spacer />{cancel}</View> : null}
    </ScrollView>
    {compact ? null : <View style={[bar, { borderTopWidth: hairline }]}>
      {banners}
      <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>{copyDraft}{choose}<Spacer />{cancel}{save}{start}</View>
    </View>}
  </View>;
}
