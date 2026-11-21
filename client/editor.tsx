import { t } from "../shared/text";
import type { PluginTheme } from "@getpaseo/plugin";
import { Icon, ScrollView } from "@getpaseo/plugin/client/react-native";
import { useRpc } from "@getpaseo/plugin/client";
import { useEffect, useMemo, useRef, useState } from "react";
import { Text, View } from "react-native";
import type { BoardItem, BoardProject, NoteFields, NoteKind } from "../shared/board";
import { Banner, Button, Chip, IconButton, Segmented, Spacer, fontSize, hairline, radius, space } from "./kit";
import { ProjectList } from "./projects";
import { addDays, localDay, normalizeTags, weekBounds } from "../shared/organize";
import { bodyMediaRefs } from "../shared/media";
import { basename, fileLinkMarkdown, filePathFromLink } from "../shared/files";
import { MediaPicture, useMediaImagesDirect, usePasteImages } from "./media";
import { promptEnvironmentRpc, structurePrompt } from "../shared/enhance";
import { DueBadge, FieldLabel, FormField, KINDS, KIND_ICONS, KIND_LABELS, KIND_TONES, MARK_HUES, PickerButton, ScopeMark, StatusSegmented, TagChips, shortDay } from "./ui";

export type Editor = { original: BoardItem | null; projectId: string; fields: NoteFields };
export function newFields(kind: NoteKind, status: NoteFields["status"] = "todo", parentId: string | null = null): NoteFields { return { kind, status, title: "", body: "", priority: "normal", pinned: false, parentId }; }
export function editorFor(item: BoardItem): Editor { return { original: item, projectId: item.projectId, fields: { kind: item.kind, title: item.title, body: item.body, status: item.status, priority: item.priority, pinned: item.pinned, parentId: item.parentId ?? null } }; }

const TITLE_HINTS: Record<NoteKind, string> = { get task() { return t("editor.taskTitleHint"); }, get prompt() { return t("editor.promptTitleHint"); }, get idea() { return t("editor.ideaTitleHint"); } };
const BODY_HINTS: Record<NoteKind, string> = { get task() { return t("editor.taskBodyHint"); }, get prompt() { return t("editor.promptBodyHint"); }, get idea() { return t("editor.ideaBodyHint"); } };

/**
 * New / edit form for a bounded sheet body (Modal.Content scrollable={false}): the fields scroll on their own and
 * 保存 stays pinned — above the keyboard on phones, in the footer on desktop. The project is fixed after creation.
 */
export function EditorForm({ theme, hostId, editor, projects, projectName, busy, compact, error, changedElsewhere, onChange, onProject, onCancel, onSave, onCopyDraft, onLoadLatest }: {
  theme: PluginTheme; hostId: string; editor: Editor; projects: readonly BoardProject[]; projectName: (projectId: string) => string; busy: boolean; compact: boolean; error: string | null; changedElsewhere: boolean;
  onChange: (fields: Partial<NoteFields>) => void; onProject: (projectId: string) => void; onCancel: () => void; onSave: () => void; onCopyDraft: () => void; onLoadLatest: () => void;
}) {
  const [picking, setPicking] = useState(false);
  const probe = useRpc(promptEnvironmentRpc);
  const [enhancing, setEnhancing] = useState(false);
  const [enhanceNotice, setEnhanceNotice] = useState<string | null>(null);
  const [pasting, setPasting] = useState(false);
  const [fileOpen, setFileOpen] = useState(false);
  const [filePath, setFilePath] = useState("");
  const [dueText, setDueText] = useState(editor.fields.due ?? "");
  const [tagText, setTagText] = useState((editor.fields.tags ?? []).join(", "));
  const caret = useRef({ start: -1, end: -1 });
  const [pasteNotice, setPasteNotice] = useState<string | null>(null);
  const pasteImages = usePasteImages(message => setPasteNotice(t("editor.imageRejected", { message })));
  const latest = useRef(editor); latest.current = editor;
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
    onChange({ body: `${head}${prefix}${added}${suffix}${tail}`.slice(0, 32000) });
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
      // Electron's File carries the on-disk path; a browser's does not. Only the path is useful as a reference.
      const electronPath = (file as File & { path?: unknown }).path;
      if (typeof electronPath === "string" && electronPath.trim()) links.push(fileLinkMarkdown(file.name, electronPath.trim()));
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
      onChange({ body: structurePrompt(draft.fields.title, draft.fields.body, environment) });
      setEnhanceNotice(environment.notices.join(" ") || t("editor.templateReady"));
    } catch (error) { if (mounted.current) setEnhanceNotice(error instanceof Error ? error.message : t("editor.templateFailed")); }
    finally { if (mounted.current) setEnhancing(false); }
  }
  const today = localDay();
  const { fields } = editor, creating = editor.original === null, name = projectName(editor.projectId), { colors } = theme;
  const bodyRefs = useMemo(() => bodyMediaRefs(fields.body), [fields.body]);
  const pastedImages = useMediaImagesDirect(bodyRefs, hostId);
  const removeImage = (ref: string) => onChange({ body: fields.body.split(`![image](${ref})`).join("").replace(/\n{3,}/g, "\n\n").trimEnd() });
  const canSave = !busy && !enhancing && !changedElsewhere && fields.title.trim().length > 0 && projects.some(project => project.id === editor.projectId);
  const kinds = <Segmented theme={theme} value={fields.kind} accessibilityLabel={t("editor.type")} options={KINDS.map(kind => ({ value: kind, label: KIND_LABELS[kind], icon: KIND_ICONS[kind], tone: KIND_TONES[kind] }))} onChange={kind => { if (!busy) onChange({ kind }); }} />;
  const save = <Button theme={theme} label={t("editor.save")} variant="primary" busy={busy} disabled={!canSave} onPress={onSave} />;
  const copyDraft = <Button theme={theme} label={t("editor.copyDraft")} icon="Copy" variant="ghost" size="sm" onPress={onCopyDraft} />;
  const cancel = <Button theme={theme} label={t("editor.cancel")} disabled={busy} onPress={onCancel} />;
  const banners = changedElsewhere || error ? <View style={{ gap: space.sm }}>
    {changedElsewhere ? <Banner theme={theme} tone="warning" message={t("editor.changedElsewhere")} action={{ label: t("editor.loadLatest"), onPress: onLoadLatest }} /> : null}
    {error ? <Banner theme={theme} tone="danger" message={t("editor.errorDraftKept", { error })} /> : null}
  </View> : null;
  const bar = { gap: space.md, paddingHorizontal: space.xl, paddingVertical: space.md, borderColor: colors.surface2 };
  return <View style={{ flex: 1, minHeight: 0 }}>
    {compact ? <View style={[bar, { borderBottomWidth: hairline }]}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>{kinds}<Spacer />{save}</View>
      {banners}
    </View> : null}
    <ScrollView style={{ flex: 1, minHeight: 0 }} keyboardShouldPersistTaps="handled" contentContainerStyle={{ flexGrow: 1, gap: space.lg, padding: space.xl }}>
      {compact ? null : kinds}
      <View style={{ gap: space.xs + 2 }}>
        <FieldLabel theme={theme}>{t("editor.saveTo")}</FieldLabel>
        <PickerButton theme={theme} block leading={<ScopeMark theme={theme} project={projects.find(project => project.id === editor.projectId) ?? { id: editor.projectId, name, path: "" }} />} label={name} disabled={!creating || busy}
          trailingIcon={creating ? (picking ? "ChevronUp" : "ChevronDown") : "LockKeyhole"} accessibilityLabel={creating ? t("editor.saveToProject", { name }) : t("editor.fixedProject", { name })} expanded={creating ? picking : undefined} onPress={() => setPicking(!picking)} />
        {picking && creating ? <View style={{ marginHorizontal: -space.md }}>
          <ProjectList theme={theme} projects={projects} selectedId={editor.projectId} searchLabel={t("editor.searchProject")} onSelect={project => { onProject(project.id); setPicking(false); }} />
        </View> : null}
      </View>
      {fields.parentId ? <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
        <Icon name="ListTree" size={14} color={colors.foregroundMuted} />
        <Text style={{ flexShrink: 1, color: colors.foregroundMuted, fontSize: fontSize.small }}>{t("subtasks.isSubtask")}</Text>
        <Chip theme={theme} icon="X" label={t("subtasks.detach")} onPress={() => { if (!busy) onChange({ parentId: null }); }} />
      </View> : null}
      <FormField theme={theme} label={t("editor.title")} value={fields.title} onChangeText={title => onChange({ title })} maxLength={160} editable={!busy} autoFocus={creating} placeholder={TITLE_HINTS[fields.kind]} onSubmitEditing={canSave ? onSave : undefined} />
      <FormField theme={theme} label={t("editor.body")} value={fields.body} onChangeText={body => onChange({ body })} maxLength={32000} editable={!busy} multiline grow={!compact} minHeight={compact ? 140 : 160} maxHeight={compact ? 320 : undefined} placeholder={BODY_HINTS[fields.kind]} onPasteFiles={paste} onSelectionChange={(start, end) => { caret.current = { start, end }; }}
        footer={pasting ? { text: t("editor.imagePasting") } : pasteNotice ? { text: pasteNotice, tone: "danger" } : { text: t("editor.imageHint") }} />
      <View style={{ gap: space.sm }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
          <Button theme={theme} label={t("files.insert")} icon="Paperclip" size="sm" disabled={busy} onPress={() => setFileOpen(value => !value)} />
        </View>
        <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, lineHeight: 17 }}>{t("files.insertHint")}</Text>
        {fileOpen ? <View style={{ gap: space.sm }}>
          <FormField theme={theme} label={t("files.insertPath")} value={filePath} onChangeText={setFilePath} placeholder={t("files.insertPlaceholder")} multiline={false} editable={!busy} maxLength={4096} />
          <View style={{ flexDirection: "row", gap: space.sm }}>
            <Button theme={theme} label={t("files.insertAction")} icon="FilePlus2" size="sm" variant="secondary" disabled={busy} onPress={() => {
              const linked = filePathFromLink(filePath.trim());
              if (!linked) { setPasteNotice(t("files.missing")); return; }
              insertLines([fileLinkMarkdown(basename(linked), linked)]);
              setFilePath(""); setFileOpen(false);
            }} />
            <Button theme={theme} label={t("editor.cancel")} size="sm" variant="ghost" onPress={() => { setFileOpen(false); setFilePath(""); }} />
          </View>
        </View> : null}
      </View>
      {bodyRefs.length ? <View style={{ gap: space.xs + 2 }}>
        <FieldLabel theme={theme}>{t("editor.images")}</FieldLabel>
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.sm }}>
          {bodyRefs.map(ref => <View key={ref} style={{ width: 96, gap: space.xs }}>
            <View style={{ borderRadius: radius.md, overflow: "hidden", borderWidth: hairline, borderColor: colors.border }}>
              {pastedImages.get(ref) ? <MediaPicture image={pastedImages.get(ref)!} /> : <View style={{ height: 64, alignItems: "center", justifyContent: "center" }}><Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>{t("editor.imageMissing")}</Text></View>}
            </View>
            <IconButton theme={theme} icon="Trash2" size="sm" label={t("editor.imageRemove")} onPress={() => { if (!busy) removeImage(ref); }} />
          </View>)}
        </View>
      </View> : null}
      <View style={{ gap: space.xs + 2 }}>
        <FieldLabel theme={theme}>{t("editor.due")}</FieldLabel>
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, flexWrap: "wrap" }}>
          {([
            { key: "today", label: t("editor.dueToday"), day: today },
            { key: "tomorrow", label: t("editor.dueTomorrow"), day: addDays(today, 1) },
            { key: "week", label: t("editor.dueThisWeek"), day: weekBounds(today).end },
          ]).map(option => <Chip key={option.key} theme={theme} icon="CalendarDays" label={option.day === fields.due ? shortDay(option.day) : option.label} selected={fields.due === option.day}
            onPress={() => { if (busy) return; const next = fields.due === option.day ? null : option.day; setDueText(next ?? ""); onChange({ due: next }); }} />)}
          {fields.due ? <Chip theme={theme} icon="X" label={t("editor.dueClear")} onPress={() => { if (busy) return; setDueText(""); onChange({ due: null }); }} /> : null}
        </View>
        <FormField theme={theme} label={t("editor.dueCustom")} value={dueText} placeholder="YYYY-MM-DD" multiline={false} editable={!busy} maxLength={10}
          onChangeText={value => {
            setDueText(value);
            const trimmed = value.trim();
            if (!trimmed) { if (fields.due) onChange({ due: null }); return; }
            if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) onChange({ due: trimmed });
          }}
          footer={dueText.trim() && !/^\d{4}-\d{2}-\d{2}$/.test(dueText.trim()) ? { text: t("schema.dueFormat"), tone: "danger" as const } : { text: t("editor.dueHint") }} />
      </View>
      <View style={{ gap: space.xs + 2 }}>
        <FieldLabel theme={theme}>{t("editor.tags")}</FieldLabel>
        <FormField theme={theme} label={t("editor.tags")} value={tagText} placeholder={t("editor.tagsPlaceholder")} multiline={false} editable={!busy} maxLength={200}
          onChangeText={value => { setTagText(value); onChange({ tags: normalizeTags(value.split(/[,，]/)) }); }}
          footer={{ text: t("editor.tagsHint") }} />
        {fields.tags?.length ? <TagChips theme={theme} tags={fields.tags} max={12} /> : null}
      </View>
      {fields.kind === "prompt" ? <View style={{ gap: space.sm }}>
        <Button theme={theme} label={t("editor.generateTemplate")} icon="WandSparkles" size="sm" busy={enhancing} disabled={busy || changedElsewhere} onPress={() => { void enhance(); }} />
        {enhanceNotice ? <Banner theme={theme} tone="info" message={enhanceNotice} /> : null}
      </View> : null}
      <View style={{ flexDirection: "row", flexWrap: "wrap", columnGap: space.xl, rowGap: space.lg }}>
        {fields.kind === "task" ? <View style={{ gap: space.xs + 2 }}>
          <FieldLabel theme={theme}>{t("editor.status")}</FieldLabel>
          <StatusSegmented theme={theme} value={fields.status} onChange={status => { if (!busy) onChange({ status }); }} />
        </View> : null}
        <View style={{ gap: space.xs + 2 }}>
          <FieldLabel theme={theme}>{t("editor.marks")}</FieldLabel>
          <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, minHeight: 32 }}>
            <Chip theme={theme} icon="Flag" label={t("editor.priority")} selected={fields.priority === "high"} tone={fields.priority === "high" ? MARK_HUES.high : undefined} onPress={() => { if (!busy) onChange({ priority: fields.priority === "high" ? "normal" : "high" }); }} />
            <Chip theme={theme} icon="Pin" label={t("editor.pin")} selected={fields.pinned} tone={fields.pinned ? MARK_HUES.pinned : undefined} onPress={() => { if (!busy) onChange({ pinned: !fields.pinned }); }} />
          </View>
        </View>
      </View>
      {compact ? <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>{copyDraft}<Spacer />{cancel}</View> : null}
    </ScrollView>
    {compact ? null : <View style={[bar, { borderTopWidth: hairline }]}>
      {banners}
      <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>{copyDraft}<Spacer />{cancel}{save}</View>
    </View>}
  </View>;
}
