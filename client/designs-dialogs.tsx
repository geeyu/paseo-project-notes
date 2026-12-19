import type { PluginTheme } from "@getpaseo/plugin";
import { Icon, Modal } from "@getpaseo/plugin/client/react-native";
import type { ReactNode } from "react";
import { KeyboardAvoidingView, Platform, Pressable, Text, View } from "react-native";
import { currentLanguage } from "../shared/i18n";
import type { AttachedReportSummary, DesignLibraryEntryView, ExportRecord } from "../shared/report";
import { t as sharedT } from "../shared/text";
import { Banner, Button, Skeleton, TextField, fontSize, hairline, radius, relativeTime, space, toneColor } from "./kit";

type Tone = "success" | "warning" | "info";
type Translate = typeof sharedT;

export function DesignStatusChip({ theme, label, tone }: { theme: PluginTheme; label: string; tone: Tone }) {
  return <View style={{ borderRadius: radius.full, paddingHorizontal: 8, paddingVertical: 2,
    borderWidth: hairline, borderColor: toneColor(theme, tone, "line"), backgroundColor: toneColor(theme, tone, "soft") }}>
    <Text style={{ color: toneColor(theme, tone, "mark"), fontSize: fontSize.meta, fontWeight: "600" }}>{label}</Text>
  </View>;
}

export function designChip(theme: PluginTheme, labelFor: Translate, design: DesignLibraryEntryView) {
  if (design.archived) return <DesignStatusChip theme={theme} label={labelFor("designLibrary.archivedTag")} tone="warning" />;
  if (design.lifecycleState === "in_review") return <DesignStatusChip theme={theme} label={labelFor("designLibrary.badgePending")} tone="warning" />;
  if (design.lifecycleState === "revising") return <DesignStatusChip theme={theme} label={labelFor("designLibrary.badgeRevising", { version: design.workingVersion ?? "" })} tone="info" />;
  if (design.lifecycleState === "approved") return <DesignStatusChip theme={theme} label={labelFor("designLibrary.badgeApproved", { version: design.activeBaseline ?? design.workingVersion ?? "" })} tone="success" />;
  if (design.lifecycleState === "drafting") return <DesignStatusChip theme={theme} label={labelFor("designLibrary.badgeDrafting")} tone="info" />;
  return design.live ? <DesignStatusChip theme={theme} label={labelFor("designLibrary.liveTag")} tone="warning" /> : null;
}

export function reportKindLabel(labelFor: Translate, kind: AttachedReportSummary["kind"]): string {
  return kind === "research" ? labelFor("designLibrary.reportKindResearch")
    : kind === "review" ? labelFor("designLibrary.reportKindReview")
      : kind === "verify" ? labelFor("designLibrary.reportKindVerify")
        : labelFor("designLibrary.reportKindNote");
}

const avoidKeyboard = (content: ReactNode) => Platform.OS === "web"
  ? content
  : <KeyboardAvoidingView behavior={Platform.OS === "ios" ? "padding" : "height"}>{content}</KeyboardAvoidingView>;

export function DesignStorageModal({ theme, t: labelFor, open, onClose }: { theme: PluginTheme; t: Translate; open: boolean; onClose(): void }) {
  const colors = theme.colors;
  const sideRows: Array<[string, string]> = [
    [labelFor("designLibrary.storageRepo"), labelFor("designLibrary.repoPath")],
    [labelFor("designLibrary.storageRule"), labelFor("designLibrary.storageRuleValue")],
    [labelFor("designLibrary.storageSave"), labelFor("designLibrary.storageSaveValue")],
    [labelFor("designLibrary.storageArchive"), labelFor("designLibrary.storageArchiveValue")],
    [labelFor("designLibrary.storageDelete"), labelFor("designLibrary.storageDeleteValue")],
    [labelFor("designLibrary.storageClean"), labelFor("designLibrary.storageCleanValue")],
  ];
  const sideNotes: Array<{ title: string; body: string; tone?: "warning" }> = [
    { title: labelFor("designLibrary.noteGitTitle"), body: labelFor("designLibrary.noteGitBody") },
    { title: labelFor("designLibrary.noteBoundaryTitle"), body: labelFor("designLibrary.noteBoundaryBody"), tone: "warning" },
    { title: labelFor("designLibrary.noteCleanTitle"), body: labelFor("designLibrary.noteCleanBody") },
    { title: labelFor("designLibrary.noteCanvasTitle"), body: labelFor("designLibrary.noteCanvasBody") },
  ];
  return <Modal title={labelFor("designLibrary.storageTitle")} open={open} onOpenChange={value => { if (!value) onClose(); }}>
    <Modal.Content scrollable contentContainerStyle={{ padding: space.lg, gap: space.md }}>
      <View style={{ gap: space.xs }}>
        {sideRows.map(([label, value]) => <View key={label} style={{ flexDirection: "row", justifyContent: "space-between", gap: space.sm, paddingVertical: 5, borderBottomWidth: hairline, borderBottomColor: colors.border }}>
          <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>{label}</Text>
          <Text style={{ flexShrink: 1, textAlign: "right", color: colors.foreground, fontSize: fontSize.meta }}>{value}</Text>
        </View>)}
      </View>
      {sideNotes.map(note => <View key={note.title} style={{ borderWidth: hairline, borderColor: note.tone ? toneColor(theme, note.tone, "line") : colors.border,
        backgroundColor: note.tone ? toneColor(theme, note.tone, "soft") : colors.surface2, borderRadius: radius.md, padding: space.sm, gap: space.xxs }}>
        <Text style={{ color: note.tone ? toneColor(theme, note.tone, "mark") : colors.foreground, fontSize: fontSize.meta, fontWeight: "600" }}>{note.title}</Text>
        <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, lineHeight: 17 }}>{note.body}</Text>
      </View>)}
      <View style={{ flexDirection: "row", justifyContent: "flex-end" }}>
        <Button theme={theme} label={labelFor("designLibrary.close")} size="sm" onPress={onClose} />
      </View>
    </Modal.Content>
  </Modal>;
}

export function DesignRenameModal({ theme, t: labelFor, target, error, busy, onClose, onTitleChange, onSave }: {
  theme: PluginTheme; t: Translate;
  target: { design: DesignLibraryEntryView; title: string } | null;
  error: string | null; busy: string | null;
  onClose(): void; onTitleChange(title: string): void; onSave(): void;
}) {
  return <Modal title={labelFor("designLibrary.renameDesign")} open={target !== null} onOpenChange={value => { if (!value && !busy) onClose(); }}>
    <Modal.Content contentContainerStyle={{ padding: space.lg, gap: space.md }}>
      {target ? avoidKeyboard(<>
        {error ? <Banner theme={theme} tone="danger" message={error} /> : null}
        <TextField theme={theme} label={labelFor("designLibrary.renameDesign")} value={target.title} onChangeText={onTitleChange} placeholder={labelFor("designLibrary.renameDesign")} />
        <View style={{ flexDirection: "row", gap: space.sm }}>
          <Button theme={theme} label={labelFor("designLibrary.cancel")} grow disabled={busy !== null} onPress={onClose} />
          <Button theme={theme} label={labelFor("designLibrary.save")} grow variant="primary" busy={busy === "rename"} disabled={busy !== null} onPress={onSave} />
        </View>
      </>) : null}
    </Modal.Content>
  </Modal>;
}

export function DesignCleanModal({ theme, t: labelFor, target, error, busy, onClose, onConfirm }: {
  theme: PluginTheme; t: Translate;
  target: DesignLibraryEntryView | null;
  error: string | null; busy: string | null;
  onClose(): void; onConfirm(): void;
}) {
  const colors = theme.colors;
  return <Modal title={labelFor("designLibrary.cleanConfirmTitle")} open={target !== null} onOpenChange={value => { if (!value && !busy) onClose(); }}>
    <Modal.Content contentContainerStyle={{ padding: space.lg, gap: space.md }}>
      {target ? <>
        <Banner theme={theme} tone="danger" message={labelFor("designLibrary.cleanConfirmMessage", { design: `${target.key}/${target.slug}` })} />
        <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, lineHeight: 18 }}>{labelFor("designLibrary.cleanConfirmHint")}</Text>
        {error ? <Banner theme={theme} tone="danger" message={error} /> : null}
        <View style={{ flexDirection: "row", gap: space.sm }}>
          <Button theme={theme} label={labelFor("designLibrary.cancel")} grow disabled={busy !== null} onPress={onClose} />
          <Button theme={theme} label={labelFor("designLibrary.cleanConfirm")} icon="Trash2" tone="danger" grow busy={busy === `clean:${target.key}/${target.slug}`} disabled={busy !== null} onPress={onConfirm} />
        </View>
      </> : null}
    </Modal.Content>
  </Modal>;
}

export function DesignCommentsModal({ theme, t: labelFor, design, onClose }: {
  theme: PluginTheme; t: Translate;
  design: DesignLibraryEntryView | null;
  onClose(): void;
}) {
  const colors = theme.colors;
  return <Modal title={design ? labelFor("designLibrary.commentsTitle", { title: design.title }) : labelFor("designLibrary.commentsTitleEmpty")} open={design !== null} onOpenChange={value => { if (!value) onClose(); }}>
    <Modal.Content contentContainerStyle={{ padding: space.lg, gap: space.sm }}>
      {design ? <>
        <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>{design.key} / {design.slug}</Text>
        {(design.comments ?? []).length === 0 ? <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.small }}>{labelFor("designLibrary.commentsEmpty")}</Text>
          : (design.comments ?? []).map(comment => <View key={comment.id} style={{ borderWidth: hairline, borderColor: colors.border, borderRadius: radius.md, backgroundColor: colors.surface1, padding: space.sm, gap: space.xxs }}>
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.xs, alignItems: "center" }}>
              {comment.number !== undefined ? <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>#{comment.number}</Text> : null}
              {comment.author ? <Text style={{ color: colors.foreground, fontSize: fontSize.meta, fontWeight: "600" }}>{comment.author}</Text> : null}
              {comment.status ? <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>{comment.status}</Text> : null}
              {comment.artboardId ? <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>{comment.artboardId}</Text> : null}
            </View>
            <Text style={{ color: colors.foreground, fontSize: fontSize.small, lineHeight: 19 }}>{comment.body}</Text>
            {comment.resolution ? <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>{comment.resolution}</Text> : null}
          </View>)}
        <View style={{ flexDirection: "row", justifyContent: "flex-end" }}>
          <Button theme={theme} label={labelFor("designLibrary.close")} size="sm" onPress={onClose} />
        </View>
      </> : null}
    </Modal.Content>
  </Modal>;
}

export function DesignFolderEditModal({ theme, t: labelFor, target, error, busy, onClose, onChange, onSave }: {
  theme: PluginTheme; t: Translate;
  target: { key: string; title: string; note: string } | null;
  error: string | null; busy: string | null;
  onClose(): void; onChange(next: { key: string; title: string; note: string }): void; onSave(): void;
}) {
  return <Modal title={labelFor("designLibrary.editFolder")} open={target !== null} onOpenChange={value => { if (!value && !busy) onClose(); }}>
    <Modal.Content contentContainerStyle={{ padding: space.lg, gap: space.md }}>
      {target ? avoidKeyboard(<>
        {error ? <Banner theme={theme} tone="danger" message={error} /> : null}
        <TextField theme={theme} label={labelFor("designLibrary.folderTitle")} value={target.title} onChangeText={title => onChange({ ...target, title })} placeholder={labelFor("designLibrary.folderTitle")} />
        <TextField theme={theme} label={labelFor("designLibrary.folderNote")} value={target.note} onChangeText={note => onChange({ ...target, note })} placeholder={labelFor("designLibrary.folderNote")} multiline minHeight={96} />
        <View style={{ flexDirection: "row", gap: space.sm }}>
          <Button theme={theme} label={labelFor("designLibrary.cancel")} grow disabled={busy !== null} onPress={onClose} />
          <Button theme={theme} label={labelFor("designLibrary.save")} grow variant="primary" busy={busy === "folder"} disabled={busy !== null} onPress={onSave} />
        </View>
      </>) : null}
    </Modal.Content>
  </Modal>;
}

export function DesignNewFolderModal({ theme, t: labelFor, target, error, busy, onClose, onChange, onSave }: {
  theme: PluginTheme; t: Translate;
  target: { title: string; note: string } | null;
  error: string | null; busy: string | null;
  onClose(): void; onChange(next: { title: string; note: string }): void; onSave(): void;
}) {
  return <Modal title={labelFor("designLibrary.newFolder")} open={target !== null} onOpenChange={value => { if (!value && !busy) onClose(); }}>
    <Modal.Content contentContainerStyle={{ padding: space.lg, gap: space.md }}>
      {target ? avoidKeyboard(<>
        {error ? <Banner theme={theme} tone="danger" message={error} /> : null}
        <TextField theme={theme} label={labelFor("designLibrary.folderTitle")} value={target.title} onChangeText={title => onChange({ ...target, title })} placeholder={labelFor("designLibrary.nameRequired")} />
        <TextField theme={theme} label={labelFor("designLibrary.folderNote")} value={target.note} onChangeText={note => onChange({ ...target, note })} placeholder={labelFor("designLibrary.folderNote")} multiline minHeight={80} />
        <View style={{ flexDirection: "row", gap: space.sm }}>
          <Button theme={theme} label={labelFor("designLibrary.cancel")} grow disabled={busy !== null} onPress={onClose} />
          <Button theme={theme} label={labelFor("designLibrary.newFolder")} icon="FolderPlus" grow variant="primary" busy={busy === "folder-create"} disabled={busy !== null} onPress={onSave} />
        </View>
      </>) : null}
    </Modal.Content>
  </Modal>;
}

export function DesignCreateModal({ theme, t: labelFor, target, error, busy, onClose, onTitleChange, onSave }: {
  theme: PluginTheme; t: Translate;
  target: { folderKey: string; title: string } | null;
  error: string | null; busy: string | null;
  onClose(): void; onTitleChange(title: string): void; onSave(): void;
}) {
  return <Modal title={labelFor("designLibrary.newDesign")} open={target !== null} onOpenChange={value => { if (!value && !busy) onClose(); }}>
    <Modal.Content contentContainerStyle={{ padding: space.lg, gap: space.md }}>
      {target ? avoidKeyboard(<>
        {error ? <Banner theme={theme} tone="danger" message={error} /> : null}
        <TextField theme={theme} label={labelFor("designLibrary.folderTitle")} value={target.title} onChangeText={onTitleChange} placeholder={labelFor("designLibrary.nameRequired")} />
        <View style={{ flexDirection: "row", gap: space.sm }}>
          <Button theme={theme} label={labelFor("designLibrary.cancel")} grow disabled={busy !== null} onPress={onClose} />
          <Button theme={theme} label={labelFor("designLibrary.newDesign")} icon="Plus" grow variant="primary" busy={busy === "create"} disabled={busy !== null} onPress={onSave} />
        </View>
      </>) : null}
    </Modal.Content>
  </Modal>;
}

export function DesignExportedBanner({ theme, t: labelFor, exported, onCopy, onClose }: {
  theme: PluginTheme; t: Translate;
  exported: { key: string; slug: string; url: string } | null;
  onCopy(url: string): void; onClose(): void;
}) {
  const colors = theme.colors;
  if (!exported) return null;
  return <View style={{ borderWidth: hairline, borderColor: toneColor(theme, "success", "line"), backgroundColor: toneColor(theme, "success", "soft"), borderRadius: radius.md, padding: space.md, gap: space.xs }}>
    <Text style={{ color: toneColor(theme, "success", "mark"), fontSize: fontSize.meta, fontWeight: "600" }}>{labelFor("designLibrary.exportedTitle", { design: `${exported.key}/${exported.slug}` })}</Text>
    <Text selectable style={{ color: colors.foreground, fontSize: fontSize.small }}>{exported.url}</Text>
    <View style={{ flexDirection: "row", gap: space.sm }}>
      <Button theme={theme} label={labelFor("reportExport.copy")} icon="Copy" size="sm" onPress={() => onCopy(exported.url)} />
      <Button theme={theme} label={labelFor("designLibrary.close")} size="sm" variant="ghost" onPress={onClose} />
    </View>
  </View>;
}

export function scopeLabelOf(labelFor: Translate, scope: ExportRecord["scope"]): string {
  return scope === "design" ? labelFor("reportExport.scopeDesignLabel")
    : scope === "pool" ? labelFor("reportExport.scopePoolLabel")
      : scope === "tasks" ? labelFor("reportExport.scopeTasksLabel")
        : labelFor("reportExport.scopeBoardLabel");
}

export function DesignReportsExportTab({
  theme, t: labelFor, tab, reportFilter, onReportFilterChange, attachedReports, legacyReports, allDesigns, onOpenDesign, onReportMissing,
  exportsQuery, exportBusy, onCopyExportLink, onStopExport, onReexportRecord,
}: {
  theme: PluginTheme; t: Translate;
  tab: "designs" | "reports";
  reportFilter: "all" | "research" | "review" | "verify";
  onReportFilterChange(filter: "all" | "research" | "review" | "verify"): void;
  attachedReports: AttachedReportSummary[];
  legacyReports: DesignLibraryEntryView[];
  allDesigns: DesignLibraryEntryView[];
  onOpenDesign(design: DesignLibraryEntryView, reportId?: string | null): void;
  onReportMissing(): void;
  exportsQuery: { data?: { exports: ExportRecord[] }; isError: boolean; isPending: boolean; error: unknown; refetch(): unknown };
  exportBusy: string | null;
  onCopyExportLink(record: ExportRecord): void;
  onStopExport(record: ExportRecord): void;
  onReexportRecord(record: ExportRecord): void;
}) {
  const colors = theme.colors;
  const reportFilterButton = (value: "all" | "research" | "review" | "verify", label: string) => {
    const selected = reportFilter === value;
    return <Pressable key={value} accessibilityRole="button" accessibilityLabel={label} onPress={() => onReportFilterChange(value)}
      style={{ minHeight: 28, paddingHorizontal: 10, justifyContent: "center", borderRadius: radius.full, borderWidth: hairline,
        borderColor: selected ? colors.accent : colors.border, backgroundColor: selected ? toneColor(theme, "accent", "soft") : colors.surface1 }}>
      <Text style={{ color: selected ? colors.foreground : colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: selected ? "600" : "400" }}>{label}</Text>
    </Pressable>;
  };
  const exports = exportsQuery.data?.exports ?? [];
  const visibleAttachedReports = attachedReports.filter(report => reportFilter === "all" || report.kind === reportFilter);
  const visibleLegacyReports = reportFilter === "all" ? legacyReports : [];
  return <View style={{ gap: space.lg }}>
    <View style={{ gap: space.sm }}>
      <Text style={{ color: colors.foreground, fontSize: fontSize.title, fontWeight: "700" }}>{labelFor("designLibrary.attachedReportsTitle", { count: attachedReports.length + legacyReports.length })}</Text>
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.xs + 2 }}>
        {reportFilterButton("all", labelFor("designLibrary.reportFilterAll"))}
        {reportFilterButton("research", labelFor("designLibrary.reportFilterResearch"))}
        {reportFilterButton("review", labelFor("designLibrary.reportFilterReview"))}
        {reportFilterButton("verify", labelFor("designLibrary.reportFilterVerify"))}
      </View>
      {visibleAttachedReports.length === 0 && visibleLegacyReports.length === 0 ? <View style={{ padding: space.lg, alignItems: "center" }}>
        <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.small }}>{labelFor("designLibrary.attachedReportsEmpty")}</Text>
      </View> : <View style={{ gap: space.xs + 2 }}>
        {visibleAttachedReports.map(report => {
          const badgeTone = report.kind === "verify" ? "success" as const : report.kind === "review" ? "warning" as const : "info" as const;
          return <Pressable key={`${report.designKey}/${report.designSlug}/${report.id}`} accessibilityRole="button" accessibilityLabel={labelFor("designLibrary.openReport", { title: report.title })}
            onPress={() => {
              const owner = allDesigns.find(design => design.key === report.designKey && design.slug === report.designSlug);
              if (owner) onOpenDesign(owner, report.id);
              else onReportMissing();
            }}
            style={({ pressed }) => ({ flexDirection: "row", alignItems: "center", gap: space.sm, paddingHorizontal: space.md, paddingVertical: space.sm, borderRadius: radius.md,
              borderWidth: hairline, borderColor: colors.border, backgroundColor: pressed ? colors.surface2 : colors.surface1 })}>
            <Icon name="FileText" size={16} color={colors.accent} />
            <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
              <Text numberOfLines={1} style={{ color: colors.foreground, fontSize: fontSize.small, fontWeight: "600" }}>{report.title}</Text>
              <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>{`${report.designTitle}${report.baselineVersion ? ` · ${report.baselineVersion}` : ""} · ${relativeTime(report.updatedAt)}`}</Text>
            </View>
            <DesignStatusChip theme={theme} label={reportKindLabel(labelFor, report.kind)} tone={badgeTone} />
            <Icon name="ChevronRight" size={14} color={colors.foregroundMuted} />
          </Pressable>;
        })}
        {visibleLegacyReports.map(entry => <Pressable key={`${entry.key}/${entry.slug}`} accessibilityRole="button" accessibilityLabel={labelFor("designLibrary.openReport", { title: entry.title })}
          onPress={() => onOpenDesign(entry)}
          style={({ pressed }) => ({ flexDirection: "row", alignItems: "center", gap: space.sm, paddingHorizontal: space.md, paddingVertical: space.sm, borderRadius: radius.md,
            borderWidth: hairline, borderColor: colors.border, backgroundColor: pressed ? colors.surface2 : colors.surface1 })}>
          <Icon name="FileText" size={16} color={colors.accent} />
          <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
            <Text numberOfLines={1} style={{ color: colors.foreground, fontSize: fontSize.small, fontWeight: "600" }}>{entry.title}</Text>
            <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>{`${entry.noteTitle ?? labelFor("designLibrary.noNote")} · ${relativeTime(entry.updatedAt ?? entry.createdAt)}`}</Text>
          </View>
          <DesignStatusChip theme={theme} label={labelFor("designLibrary.legacyReportTag")} tone="info" />
          <Icon name="ChevronRight" size={14} color={colors.foregroundMuted} />
        </Pressable>)}
      </View>}
    </View>
    <View style={{ gap: space.sm }}>
      <Text style={{ color: colors.foreground, fontSize: fontSize.title, fontWeight: "700" }}>{labelFor("designLibrary.exportsTitle")}</Text>
      {exportsQuery.isError ? <Banner theme={theme} tone="danger" message={labelFor("reportExport.recentFailed", { message: exportsQuery.error instanceof Error && exportsQuery.error.message ? exportsQuery.error.message : "" })}
        action={{ label: labelFor("designLibrary.retry"), onPress: () => void exportsQuery.refetch() }} /> : null}
      {exportsQuery.isPending && tab === "reports" ? <Skeleton theme={theme} rows={2} /> : exports.length === 0
        ? <View style={{ padding: space.lg, alignItems: "center" }}><Text style={{ color: colors.foregroundMuted, fontSize: fontSize.small }}>{labelFor("designLibrary.exportsEmpty")}</Text></View>
        : <View style={{ gap: space.xs + 2 }}>
          {exports.map(record => {
            const serving = record.status === "serving";
            const stopping = exportBusy === `stop:${record.id}`, reexporting = exportBusy === `reexport:${record.id}`;
            return <View key={record.id} style={{ paddingHorizontal: space.md, paddingVertical: space.sm, gap: space.xs, borderRadius: radius.md, borderWidth: hairline, borderColor: colors.border, backgroundColor: colors.surface1 }}>
              <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
                <Text numberOfLines={1} style={{ flex: 1, color: colors.foreground, fontSize: fontSize.small, fontWeight: "600" }}>{record.title}</Text>
                <DesignStatusChip theme={theme} label={serving ? labelFor("reportExport.statusServing") : labelFor("reportExport.statusStopped")} tone={serving ? "success" : "warning"} />
              </View>
              <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>
                {`${labelFor("designLibrary.exportScope", { scope: scopeLabelOf(labelFor, record.scope) })} · ${labelFor("designLibrary.exportSnapshot", { time: new Date(record.snapshotAt).toLocaleString(currentLanguage()) })}`}
              </Text>
              <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.xs }}>
                {record.url ? <Button theme={theme} label={labelFor("reportExport.copy")} icon="Copy" size="sm" variant="ghost" onPress={() => onCopyExportLink(record)} /> : null}
                {serving ? <Button theme={theme} label={stopping ? labelFor("reportExport.stopping") : labelFor("designLibrary.stopService")} icon="Square" size="sm" variant="ghost" tone="danger" busy={stopping} disabled={exportBusy !== null} onPress={() => onStopExport(record)} /> : null}
                <Button theme={theme} label={reexporting ? labelFor("reportExport.reexporting") : labelFor("designLibrary.reexportAction")} icon="RefreshCw" size="sm" variant="ghost" busy={reexporting} disabled={exportBusy !== null} onPress={() => onReexportRecord(record)} />
              </View>
            </View>;
          })}
        </View>}
    </View>
  </View>;
}
