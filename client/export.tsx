import { t } from "../shared/text";
import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc } from "@getpaseo/plugin/client";
import { Icon, Modal, copyText, useToast } from "@getpaseo/plugin/client/react-native";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { Platform, Pressable, Text, View } from "react-native";
import { readDashboardRpc, type BoardItem } from "../shared/board";
import {
  precheckReportExport, toReportExportRpcInput,
  type ExportRecord, type ReportExportResult, type ReportExportScopeInput, type ReportIncludeInput, type ReportShareMode,
} from "../shared/report";
import { designLibraryListRpc, reportExportRpc, reportListRpc, reportStopRpc } from "../shared/report-rpc";
import { Banner, Button, Chip, EmptyState, IconButton, InlineInput, Skeleton, fontSize, hairline, radius, space, toneColor } from "./kit";

type ScopeKind = "board" | "design" | "tasks" | "pool";
type IncludeKey = keyof ReportIncludeInput;

const ALL_INCLUDE_KEYS: readonly IncludeKey[] = ["notes", "designs", "comments", "spacePages", "launches"];
const DESIGN_INCLUDE_KEYS: readonly IncludeKey[] = ["comments"];
const SHARE_MODES: readonly ReportShareMode[] = ["lan", "static", "remote"];

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback;
}

function CheckRow({ theme, label, hint, checked, disabled = false, onPress }: {
  theme: PluginTheme; label: string; hint?: string; checked: boolean; disabled?: boolean; onPress(): void;
}) {
  const { colors } = theme;
  const box = <View style={{ width: 18, height: 18, borderRadius: 5, borderWidth: 1.5, alignItems: "center", justifyContent: "center",
    borderColor: checked ? colors.accent : colors.border, backgroundColor: checked ? colors.accent : "transparent" }}>
    {checked ? <Icon name="Check" size={13} color={colors.accentForeground ?? "#ffffff"} /> : null}
  </View>;
  return <Pressable accessibilityRole="checkbox" accessibilityLabel={label} accessibilityState={{ checked, disabled }} aria-checked={checked} disabled={disabled} onPress={onPress}
    style={{ flexDirection: "row", alignItems: "flex-start", gap: space.sm, paddingVertical: space.xs, opacity: disabled ? 0.55 : 1 }}>
    <View style={{ paddingTop: 1 }}>{box}</View>
    <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
      <Text style={{ color: colors.foreground, fontSize: fontSize.small, fontWeight: "500" }}>{label}</Text>
      {hint ? <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, lineHeight: 16 }}>{hint}</Text> : null}
    </View>
  </Pressable>;
}

/** Export & share panel: pick scope, contents and sharing mode, confirm the checklist, then export and manage recent shares. */
export function ExportPanel({ theme, open, onClose }: { theme: PluginTheme; open: boolean; onClose(): void }) {
  const { colors } = theme;
  const toast = useToast();
  const queryClient = useQueryClient();
  const exportReport = useRpc(reportExportRpc);
  const listReports = useRpc(reportListRpc);
  const stopReport = useRpc(reportStopRpc);
  const loadDesigns = useRpc(designLibraryListRpc);
  const loadDashboard = useRpc(readDashboardRpc);
  const [scopeKind, setScopeKind] = useState<ScopeKind>("board");
  const [selectedDesign, setSelectedDesign] = useState<{ key: string; slug: string } | null>(null);
  const [selectedTasks, setSelectedTasks] = useState<string[]>([]);
  const [include, setInclude] = useState<Record<IncludeKey, boolean>>({ notes: true, designs: true, comments: true, spacePages: false, launches: false });
  const [title, setTitle] = useState("");
  const [confirmed, setConfirmed] = useState(false);
  const [mode, setMode] = useState<ReportShareMode>("lan");
  const [localOnly, setLocalOnly] = useState(false);
  const [busy, setBusy] = useState(false);
  const [stopBusy, setStopBusy] = useState<string | null>(null);
  const [reexportBusy, setReexportBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<ReportExportResult | null>(null);
  const reportsQuery = useQuery({
    queryKey: ["project-notes", "report", "exports"],
    enabled: open,
    retry: false,
    staleTime: 10_000,
    refetchOnWindowFocus: false,
    queryFn: () => listReports({}),
  });
  const designsQuery = useQuery({
    queryKey: ["project-notes", "design-library", "list"],
    enabled: open && scopeKind === "design",
    retry: false,
    staleTime: 15_000,
    refetchOnWindowFocus: false,
    queryFn: () => loadDesigns({}),
  });
  const tasksQuery = useQuery({
    queryKey: ["project-notes", "export", "tasks"],
    enabled: open && scopeKind === "tasks",
    retry: false,
    staleTime: 15_000,
    refetchOnWindowFocus: false,
    queryFn: () => loadDashboard({}),
  });
  const designs = designsQuery.data?.designs ?? [];
  const records = reportsQuery.data?.exports ?? [];
  const tasks: BoardItem[] = useMemo(() => {
    const data = tasksQuery.data;
    if (!data || ("unchanged" in data && data.unchanged) || !("boards" in data) || !data.boards) return [];
    return data.boards.flatMap(board => board.items).filter(item => item.kind === "task" && item.deletedAt === null).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }, [tasksQuery.data]);
  const scopeInput: ReportExportScopeInput = scopeKind === "design"
    ? { kind: "design", ...(selectedDesign ? { key: selectedDesign.key, slug: selectedDesign.slug } : {}) }
    : scopeKind === "tasks"
      ? { kind: "tasks", itemIds: selectedTasks }
      : { kind: scopeKind };
  const precheck = useMemo(() => precheckReportExport({ scope: scopeInput, title, include, confirmed }), [scopeKind, selectedDesign, selectedTasks, title, include, confirmed]);
  const includeKeys = scopeKind === "design" ? DESIGN_INCLUDE_KEYS : ALL_INCLUDE_KEYS;
  const modeBlocked = mode === "remote";
  const reasonText = modeBlocked ? t("reportExport.modeRemoteUnavailable")
    : precheck.ok ? null
      : precheck.code === "unconfirmed" ? t("reportExport.reasonUnconfirmed")
        : precheck.code === "no-content" ? t("reportExport.reasonNoContent")
          : precheck.code === "missing-tasks" ? t("reportExport.reasonMissingTasks")
            : t("reportExport.reasonMissingDesign");
  const scopeLabel = (kind: string) => kind === "design" ? t("reportExport.scopeDesignLabel")
    : kind === "pool" ? t("reportExport.scopePoolLabel")
      : kind === "tasks" ? t("reportExport.scopeTasksLabel")
        : t("reportExport.scopeBoardLabel");
  const statusLabel = (status: ExportRecord["status"]) => status === "serving" ? t("reportExport.statusServing") : status === "stopped" ? t("reportExport.statusStopped") : t("reportExport.statusExported");
  const statusTone = (status: ExportRecord["status"]): "success" | "neutral" | "warning" => status === "serving" ? "success" : status === "stopped" ? "neutral" : "warning";
  const serving = records.find(record => record.status === "serving");

  const toggleInclude = (key: IncludeKey) => setInclude(current => ({ ...current, [key]: !current[key] }));
  const toggleTask = (id: string) => setSelectedTasks(current => current.includes(id) ? current.filter(item => item !== id) : [...current, id]);
  const refreshRecords = () => void queryClient.invalidateQueries({ queryKey: ["project-notes", "report", "exports"] });

  const submit = async () => {
    if (!precheck.ok || busy || modeBlocked) return;
    setBusy(true);
    setError(null);
    try {
      const created = await exportReport(toReportExportRpcInput({ scope: scopeInput, title, include, mode, ...(mode === "lan" ? { local: localOnly } : {}) }));
      setResult(created);
      refreshRecords();
      toast.show(t("reportExport.doneToast"), { variant: "success" });
    } catch (failure) {
      setError(errorMessage(failure, t("reportExport.failed")));
    } finally {
      setBusy(false);
    }
  };

  const stopOne = async (id: string) => {
    if (stopBusy) return;
    setStopBusy(id);
    setError(null);
    try {
      const stopped = await stopReport({ id });
      queryClient.setQueryData<{ exports: ExportRecord[] }>(["project-notes", "report", "exports"], current => current
        ? { exports: current.exports.map(record => record.id === id ? { ...record, status: stopped.status } : record) }
        : current);
      setResult(current => current && current.id === id ? { ...current, status: stopped.status } : current);
      refreshRecords();
      toast.show(t("reportExport.stopDone"), { variant: "success" });
    } catch (failure) {
      setError(errorMessage(failure, t("reportExport.stopFailed")));
    } finally {
      setStopBusy(null);
    }
  };

  const scopeFromRecord = (record: ExportRecord): ReportExportScopeInput | null => {
    if (record.scope === "design") {
      if (!record.designSlug) return null;
      return { kind: "design", ...(record.designKey ? { key: record.designKey } : {}), slug: record.designSlug };
    }
    if (record.scope === "tasks") return record.itemIds?.length ? { kind: "tasks", itemIds: record.itemIds } : null;
    if (record.scope === "pool") return { kind: "pool" };
    return { kind: "board" };
  };

  const reexport = async (record: ExportRecord) => {
    if (reexportBusy || busy) return;
    const scope = scopeFromRecord(record);
    if (!scope) { setError(t("reportExport.reexportMissing")); return; }
    setReexportBusy(record.id);
    setError(null);
    try {
      const created = await exportReport(toReportExportRpcInput({ scope, title: record.title, include: record.include ?? include, mode: mode === "remote" ? "lan" : mode }));
      setResult(created);
      refreshRecords();
      toast.show(t("reportExport.doneToast"), { variant: "success" });
    } catch (failure) {
      setError(errorMessage(failure, t("reportExport.reexportFailed")));
    } finally {
      setReexportBusy(null);
    }
  };

  const openInBrowser = (url: string) => {
    if (Platform?.OS !== "web" || typeof window === "undefined") return;
    window.open(url, "_blank", "noopener,noreferrer");
  };

  const scopeOptions: Array<{ value: ScopeKind; label: string; hint: string }> = [
    { value: "board", label: t("reportExport.scopeBoard"), hint: t("reportExport.scopeBoardHint") },
    { value: "design", label: t("reportExport.scopeDesign"), hint: t("reportExport.scopeDesignHint") },
    { value: "tasks", label: t("reportExport.scopeTasks"), hint: t("reportExport.scopeTasksHint") },
    { value: "pool", label: t("reportExport.scopePool"), hint: t("reportExport.scopePoolHint") },
  ];
  const includeOptions: Record<IncludeKey, { label: string; hint: string }> = {
    notes: { label: t("reportExport.includeNotes"), hint: t("reportExport.includeNotesHint") },
    designs: { label: t("reportExport.includeDesigns"), hint: t("reportExport.includeDesignsHint") },
    comments: { label: t("reportExport.includeComments"), hint: t("reportExport.includeCommentsHint") },
    spacePages: { label: t("reportExport.includeSpacePages"), hint: t("reportExport.includeSpacePagesHint") },
    launches: { label: t("reportExport.includeLaunches"), hint: t("reportExport.includeLaunchesHint") },
  };
  const modeOptions: Record<ReportShareMode, { label: string; hint: string }> = {
    lan: { label: t("reportExport.modeLan"), hint: t("reportExport.modeLanHint") },
    static: { label: t("reportExport.modeStatic"), hint: t("reportExport.modeStaticHint") },
    remote: { label: t("reportExport.modeRemote"), hint: t("reportExport.modeRemoteHint") },
  };
  const selectedScopeHint = scopeOptions.find(option => option.value === scopeKind)?.hint ?? "";
  const securityHints = [
    t("reportExport.securityReadonly"),
    t("reportExport.securitySecrets"),
    t("reportExport.securityStop"),
    t("reportExport.securityScope"),
  ];
  const resultIsStatic = result?.url.startsWith("file://") ?? false;

  return <Modal title={t("reportExport.title")} open={open} onOpenChange={value => { if (!value) onClose(); }}>
    <Modal.Content contentContainerStyle={{ padding: space.lg, gap: space.md }}>
      <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.small, lineHeight: 19 }}>{t("reportExport.subtitle")}</Text>
      {error ? <Banner theme={theme} tone="danger" message={error} onDismiss={() => setError(null)} /> : null}

      <View style={{ gap: space.xs }}>
        <Text style={{ color: colors.foreground, fontSize: fontSize.small, fontWeight: "600" }}>{t("reportExport.includeLabel")}</Text>
        {includeKeys.map(key => <CheckRow key={key} theme={theme} label={includeOptions[key].label} hint={includeOptions[key].hint}
          checked={include[key]} onPress={() => toggleInclude(key)} />)}
        {scopeKind === "design" ? <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, lineHeight: 17 }}>{t("reportExport.designAlwaysIncluded")}</Text> : null}
      </View>

      <View style={{ gap: space.xs }}>
        <Text style={{ color: colors.foreground, fontSize: fontSize.small, fontWeight: "600" }}>{t("reportExport.scopeLabel")}</Text>
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.xs + 2 }}>
          {scopeOptions.map(option => <Chip key={option.value} theme={theme} label={option.label} selected={scopeKind === option.value}
            onPress={() => { setScopeKind(option.value); if (option.value !== "design") setSelectedDesign(null); }} />)}
        </View>
        <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, lineHeight: 17 }}>{selectedScopeHint}</Text>
        {scopeKind === "design" ? <>
          <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: "500", marginTop: space.xs }}>{t("reportExport.designPickerLabel")}</Text>
          {designsQuery.isPending ? <Skeleton theme={theme} rows={2} /> : designsQuery.isError ? <Banner theme={theme} tone="danger"
            message={t("reportExport.designLoadFailed", { message: errorMessage(designsQuery.error, "") })}
            action={{ label: t("reportExport.retry"), onPress: () => void designsQuery.refetch() }} />
            : designs.length === 0 ? <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>{t("reportExport.designPickerEmpty")}</Text>
              : <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.xs }}>
                {designs.map(design => {
                  const selected = selectedDesign?.key === design.key && selectedDesign.slug === design.slug;
                  return <Chip key={`${design.key}/${design.slug}`} theme={theme} label={design.title}
                    selected={selected} onPress={() => setSelectedDesign({ key: design.key, slug: design.slug })} />;
                })}
              </View>}
        </> : null}
        {scopeKind === "tasks" ? <>
          <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: "500", marginTop: space.xs }}>{t("reportExport.taskPickerLabel", { count: selectedTasks.length })}</Text>
          {tasksQuery.isPending ? <Skeleton theme={theme} rows={2} /> : tasksQuery.isError ? <Banner theme={theme} tone="danger"
            message={t("reportExport.taskLoadFailed", { message: errorMessage(tasksQuery.error, "") })}
            action={{ label: t("reportExport.retry"), onPress: () => void tasksQuery.refetch() }} />
            : tasks.length === 0 ? <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>{t("reportExport.taskPickerEmpty")}</Text>
              : <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.xs }}>
                {tasks.map(task => <Chip key={task.id} theme={theme} label={task.title} selected={selectedTasks.includes(task.id)} onPress={() => toggleTask(task.id)} />)}
              </View>}
        </> : null}
      </View>

      <View style={{ gap: space.xs }}>
        <Text style={{ color: colors.foreground, fontSize: fontSize.small, fontWeight: "600" }}>{t("reportExport.modeLabel")}</Text>
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.xs + 2 }}>
          {SHARE_MODES.map(value => <Chip key={value} theme={theme} label={modeOptions[value].label} selected={mode === value} onPress={() => setMode(value)} />)}
        </View>
        <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, lineHeight: 17 }}>{modeOptions[mode].hint}</Text>
        {modeBlocked ? <Banner theme={theme} tone="warning" message={t("reportExport.modeRemoteUnavailable")} /> : null}
        {mode === "lan" ? <View style={{ borderWidth: hairline, borderColor: colors.border, borderRadius: radius.md, backgroundColor: colors.surface1, paddingHorizontal: space.md, paddingVertical: space.xs, gap: 4 }}>
          <CheckRow theme={theme} label={t("reportExport.serviceLocalOnly")} hint={t("reportExport.serviceLocalOnlyHint")} checked={localOnly} onPress={() => setLocalOnly(value => !value)} />
          <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, lineHeight: 17 }}>{t("reportExport.serviceBindHint")}</Text>
          <Text style={{ color: serving ? toneColor(theme, "success", "text") : colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: serving ? "600" : "400" }}>
            {serving?.url ? t("reportExport.serviceRunning", { host: serving.host, port: serving.port }) : t("reportExport.serviceStopped")}
          </Text>
        </View> : null}
      </View>

      <View style={{ gap: space.xs }}>
        <Text style={{ color: colors.foreground, fontSize: fontSize.small, fontWeight: "600" }}>{t("reportExport.titleLabel")}</Text>
        <InlineInput theme={theme} value={title} onChangeText={setTitle} placeholder={t("reportExport.titlePlaceholder")} accessibilityLabel={t("reportExport.titleLabel")}
          maxLength={200} minHeight={36} style={{ backgroundColor: colors.surface1 }} />
      </View>

      <View style={{ borderWidth: hairline, borderColor: colors.border, borderRadius: radius.md, backgroundColor: colors.surface1, paddingHorizontal: space.md, paddingVertical: space.xs }}>
        <CheckRow theme={theme} label={t("reportExport.confirmLabel")} hint={t("reportExport.confirmHint")} checked={confirmed} onPress={() => setConfirmed(value => !value)} />
      </View>

      <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.sm }}>
        <Button theme={theme} label={busy ? t("reportExport.exporting") : t("reportExport.submit")} icon="Share2" variant="primary" busy={busy} disabled={!precheck.ok || busy || modeBlocked} onPress={() => void submit()} />
        {reasonText ? <Text style={{ flexShrink: 1, minWidth: 0, color: toneColor(theme, "warning", "text"), fontSize: fontSize.meta, lineHeight: 17 }}>{reasonText}</Text> : null}
      </View>

      {result ? <View style={{ borderWidth: hairline, borderColor: toneColor(theme, "success", "line"), backgroundColor: toneColor(theme, "success", "soft"), borderRadius: radius.md, padding: space.md, gap: space.xs }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs, flexWrap: "wrap" }}>
          <Text style={{ color: toneColor(theme, "success", "mark"), fontSize: fontSize.small, fontWeight: "600" }}>{t("reportExport.resultTitle")}</Text>
          <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>{resultIsStatic
            ? t("reportExport.resultStaticMeta", { time: result.snapshotAt.slice(0, 16).replace("T", " ") })
            : t("reportExport.resultMeta", { host: result.host, port: result.port, time: result.snapshotAt.slice(0, 16).replace("T", " ") })}</Text>
        </View>
        <Text selectable style={{ color: colors.foreground, fontSize: fontSize.small }}>{result.url}</Text>
        <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>{t("reportExport.dirLabel")}</Text>
        <Text selectable style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>{result.dir}</Text>
        <View style={{ flexDirection: "row", gap: space.sm, flexWrap: "wrap", marginTop: space.xs }}>
          <Button theme={theme} label={t("reportExport.copy")} icon="Copy" size="sm" onPress={() => { void copyText(result.url); toast.show(t("reportExport.copied"), { variant: "success" }); }} />
          <Button theme={theme} label={t("reportExport.openInBrowser")} icon="ExternalLink" size="sm" onPress={() => openInBrowser(result.url)} />
          {result.status !== "stopped" ? <Button theme={theme} label={stopBusy === result.id ? t("reportExport.stopping") : t("reportExport.stop")} icon="Square" size="sm"
            busy={stopBusy === result.id} disabled={stopBusy !== null} onPress={() => void stopOne(result.id)} /> : null}
        </View>
        {resultIsStatic ? <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, lineHeight: 17 }}>{t("reportExport.resultOfflineHint")}</Text> : null}
      </View> : null}

      <View style={{ gap: space.xs, borderTopWidth: hairline, borderTopColor: colors.border, paddingTop: space.sm }}>
        <Text style={{ color: colors.foreground, fontSize: fontSize.small, fontWeight: "600" }}>{t("reportExport.recentTitle")}</Text>
        {reportsQuery.isPending ? <Skeleton theme={theme} rows={2} /> : reportsQuery.isError ? <Banner theme={theme} tone="danger"
          message={t("reportExport.recentFailed", { message: errorMessage(reportsQuery.error, "") })}
          action={{ label: t("reportExport.retry"), onPress: () => void reportsQuery.refetch() }} />
          : records.length === 0 ? <EmptyState theme={theme} icon="Share2" tone="neutral" title={t("reportExport.recentEmptyTitle")} message={t("reportExport.recentEmptyMessage")} />
            : records.map(record => {
              const tone = statusTone(record.status);
              return <View key={record.id} style={{ borderWidth: hairline, borderColor: colors.border, borderRadius: radius.md, backgroundColor: colors.surface1, padding: space.sm, gap: space.xs }}>
                <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs + 2, flexWrap: "wrap" }}>
                  <Text numberOfLines={1} style={{ flexShrink: 1, minWidth: 0, color: colors.foreground, fontSize: fontSize.small, fontWeight: "500" }}>{record.title}</Text>
                  <View style={{ borderRadius: radius.full, paddingHorizontal: 7, paddingVertical: 1, borderWidth: hairline,
                    borderColor: toneColor(theme, tone, "line"), backgroundColor: toneColor(theme, tone, "soft") }}>
                    <Text style={{ color: toneColor(theme, tone, "mark"), fontSize: fontSize.meta, fontWeight: "600" }}>{statusLabel(record.status)}</Text>
                  </View>
                </View>
                <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>{t("reportExport.recentMeta", { scope: scopeLabel(record.scope), time: record.snapshotAt.slice(0, 16).replace("T", " ") })}</Text>
                {record.url ? <Text selectable numberOfLines={2} style={{ color: colors.accent, fontSize: fontSize.meta }}>{record.url}</Text> : null}
                <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs + 2, flexWrap: "wrap" }}>
                  {record.url ? <IconButton theme={theme} icon="Copy" size="sm" label={t("reportExport.copy")} onPress={() => { void copyText(record.url!); toast.show(t("reportExport.copied"), { variant: "success" }); }} /> : null}
                  {record.status !== "stopped" ? <Button theme={theme} label={stopBusy === record.id ? t("reportExport.stopping") : t("reportExport.stop")} icon="Square" size="sm"
                    busy={stopBusy === record.id} disabled={stopBusy !== null} onPress={() => void stopOne(record.id)} /> : null}
                  <Button theme={theme} label={reexportBusy === record.id ? t("reportExport.reexporting") : t("reportExport.reexport")} icon="RefreshCw" size="sm"
                    busy={reexportBusy === record.id} disabled={reexportBusy !== null || busy} onPress={() => void reexport(record)} />
                </View>
              </View>;
            })}
      </View>

      <View style={{ gap: space.xs, borderTopWidth: hairline, borderTopColor: colors.border, paddingTop: space.sm }}>
        <Text style={{ color: colors.foreground, fontSize: fontSize.small, fontWeight: "600" }}>{t("reportExport.securityTitle")}</Text>
        {securityHints.map((hint, index) => <View key={index} style={{ flexDirection: "row", alignItems: "flex-start", gap: space.xs }}>
          <Icon name="ShieldCheck" size={13} color={colors.foregroundMuted} />
          <Text style={{ flex: 1, minWidth: 0, color: colors.foregroundMuted, fontSize: fontSize.meta, lineHeight: 17 }}>{hint}</Text>
        </View>)}
      </View>
    </Modal.Content>
  </Modal>;
}
