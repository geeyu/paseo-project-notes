import { t } from "../shared/text";
import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc } from "@getpaseo/plugin/client";
import { Icon, Modal, copyText, useToast } from "@getpaseo/plugin/client/react-native";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import {
  precheckReportExport, toReportExportRpcInput,
  type ExportRecord, type ReportExportResult, type ReportExportScopeInput, type ReportIncludeInput,
} from "../shared/report";
import { designLibraryListRpc, reportExportRpc, reportListRpc, reportStopRpc } from "../shared/report-rpc";
import { Banner, Button, Chip, EmptyState, IconButton, InlineInput, Skeleton, fontSize, hairline, radius, space, toneColor } from "./kit";

type ScopeKind = "board" | "design" | "pool";
type IncludeKey = keyof ReportIncludeInput;

const ALL_INCLUDE_KEYS: readonly IncludeKey[] = ["notes", "designs", "comments", "spacePages", "launches"];
const DESIGN_INCLUDE_KEYS: readonly IncludeKey[] = ["comments"];

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback;
}

function CheckRow({ theme, label, hint, checked, disabled = false, onPress }: {
  theme: PluginTheme; label: string; hint?: string; checked: boolean; disabled?: boolean; onPress(): void;
}) {
  const { colors } = theme;
  const box = <View style={{ width: 18, height: 18, borderRadius: 5, borderWidth: 1.5, alignItems: "center", justifyContent: "center",
    borderColor: checked ? colors.accent : colors.border, backgroundColor: checked ? colors.accent : "transparent" }}>
    {checked ? <Icon name="Check" size={12} color={colors.accentForeground} /> : null}
  </View>;
  return <Pressable accessibilityRole="checkbox" accessibilityLabel={label} accessibilityState={{ checked, disabled }} aria-checked={checked} disabled={disabled} onPress={onPress}
    style={{ flexDirection: "row", alignItems: "flex-start", gap: space.sm, paddingVertical: space.xs, opacity: disabled ? 0.65 : 1 }}>
    <View style={{ paddingTop: 1 }}>{box}</View>
    <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
      <Text style={{ color: colors.foreground, fontSize: fontSize.small, fontWeight: "500" }}>{label}</Text>
      {hint ? <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, lineHeight: 16 }}>{hint}</Text> : null}
    </View>
  </Pressable>;
}

/** Export & share panel: pick scope and contents, confirm the checklist, then export and manage recent shares. */
export function ExportPanel({ theme, open, onClose }: { theme: PluginTheme; open: boolean; onClose(): void }) {
  const { colors } = theme;
  const toast = useToast();
  const queryClient = useQueryClient();
  const exportReport = useRpc(reportExportRpc);
  const listReports = useRpc(reportListRpc);
  const stopReport = useRpc(reportStopRpc);
  const loadDesigns = useRpc(designLibraryListRpc);
  const [scopeKind, setScopeKind] = useState<ScopeKind>("board");
  const [selectedDesign, setSelectedDesign] = useState<{ key: string; slug: string } | null>(null);
  const [include, setInclude] = useState<Record<IncludeKey, boolean>>({ notes: true, designs: true, comments: true, spacePages: false, launches: false });
  const [title, setTitle] = useState("");
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [stopBusy, setStopBusy] = useState<string | null>(null);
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
  const designs = designsQuery.data?.designs ?? [];
  const records = reportsQuery.data?.exports ?? [];
  const scopeInput: ReportExportScopeInput = scopeKind === "design"
    ? { kind: "design", ...(selectedDesign ? { key: selectedDesign.key, slug: selectedDesign.slug } : {}) }
    : { kind: scopeKind };
  const precheck = useMemo(() => precheckReportExport({ scope: scopeInput, title, include, confirmed }), [scopeKind, selectedDesign, title, include, confirmed]);
  const includeKeys = scopeKind === "design" ? DESIGN_INCLUDE_KEYS : ALL_INCLUDE_KEYS;
  const reasonText = precheck.ok ? null
    : precheck.code === "unconfirmed" ? t("reportExport.reasonUnconfirmed")
      : precheck.code === "no-content" ? t("reportExport.reasonNoContent")
        : t("reportExport.reasonMissingDesign");
  const scopeLabel = (kind: string) => kind === "design" ? t("reportExport.scopeDesignLabel") : kind === "pool" ? t("reportExport.scopePoolLabel") : t("reportExport.scopeBoardLabel");
  const statusLabel = (status: ExportRecord["status"]) => status === "serving" ? t("reportExport.statusServing") : status === "stopped" ? t("reportExport.statusStopped") : t("reportExport.statusExported");
  const statusTone = (status: ExportRecord["status"]): "success" | "neutral" | "warning" => status === "serving" ? "success" : status === "stopped" ? "neutral" : "warning";

  const toggleInclude = (key: IncludeKey) => setInclude(current => ({ ...current, [key]: !current[key] }));

  const submit = async () => {
    if (!precheck.ok || busy) return;
    setBusy(true);
    setError(null);
    try {
      const created = await exportReport(toReportExportRpcInput({ scope: scopeInput, title, include }));
      setResult(created);
      void queryClient.invalidateQueries({ queryKey: ["project-notes", "report", "exports"] });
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
      void queryClient.invalidateQueries({ queryKey: ["project-notes", "report", "exports"] });
      toast.show(t("reportExport.stopDone"), { variant: "success" });
    } catch (failure) {
      setError(errorMessage(failure, t("reportExport.stopFailed")));
    } finally {
      setStopBusy(null);
    }
  };

  const scopeOptions: Array<{ value: ScopeKind; label: string; hint: string }> = [
    { value: "board", label: t("reportExport.scopeBoard"), hint: t("reportExport.scopeBoardHint") },
    { value: "design", label: t("reportExport.scopeDesign"), hint: t("reportExport.scopeDesignHint") },
    { value: "pool", label: t("reportExport.scopePool"), hint: t("reportExport.scopePoolHint") },
  ];
  const includeOptions: Record<IncludeKey, { label: string; hint: string }> = {
    notes: { label: t("reportExport.includeNotes"), hint: t("reportExport.includeNotesHint") },
    designs: { label: t("reportExport.includeDesigns"), hint: t("reportExport.includeDesignsHint") },
    comments: { label: t("reportExport.includeComments"), hint: t("reportExport.includeCommentsHint") },
    spacePages: { label: t("reportExport.includeSpacePages"), hint: t("reportExport.includeSpacePagesHint") },
    launches: { label: t("reportExport.includeLaunches"), hint: t("reportExport.includeLaunchesHint") },
  };
  const selectedScopeHint = scopeOptions.find(option => option.value === scopeKind)?.hint ?? "";
  const securityHints = [
    t("reportExport.securityReadonly"),
    t("reportExport.securityLan"),
    t("reportExport.securityStop"),
    t("reportExport.securitySecrets"),
  ];

  return <Modal title={t("reportExport.title")} open={open} onOpenChange={value => { if (!value) onClose(); }}>
    <Modal.Content contentContainerStyle={{ padding: space.lg, gap: space.md }}>
      <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.small, lineHeight: 19 }}>{t("reportExport.subtitle")}</Text>
      {error ? <Banner theme={theme} tone="danger" message={error} onDismiss={() => setError(null)} /> : null}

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
      </View>

      <View style={{ gap: space.xs }}>
        <Text style={{ color: colors.foreground, fontSize: fontSize.small, fontWeight: "600" }}>{t("reportExport.includeLabel")}</Text>
        {includeKeys.map(key => <CheckRow key={key} theme={theme} label={includeOptions[key].label} hint={includeOptions[key].hint}
          checked={include[key]} onPress={() => toggleInclude(key)} />)}
        {scopeKind === "design" ? <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, lineHeight: 17 }}>{t("reportExport.designAlwaysIncluded")}</Text> : null}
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
        <Button theme={theme} label={busy ? t("reportExport.exporting") : t("reportExport.submit")} icon="Share2" variant="primary" busy={busy} disabled={!precheck.ok || busy} onPress={() => void submit()} />
        {reasonText ? <Text style={{ flexShrink: 1, minWidth: 0, color: toneColor(theme, "warning", "text"), fontSize: fontSize.meta, lineHeight: 17 }}>{reasonText}</Text> : null}
      </View>

      {result ? <View style={{ borderWidth: hairline, borderColor: toneColor(theme, "success", "line"), backgroundColor: toneColor(theme, "success", "soft"), borderRadius: radius.md, padding: space.md, gap: space.xs }}>
        <Text style={{ color: toneColor(theme, "success", "mark"), fontSize: fontSize.small, fontWeight: "600" }}>{t("reportExport.resultTitle")}</Text>
        <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>{t("reportExport.resultMeta", { host: result.host, port: result.port, time: result.snapshotAt.slice(0, 16).replace("T", " ") })}</Text>
        <Text selectable style={{ color: colors.foreground, fontSize: fontSize.small }}>{result.url}</Text>
        <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>{t("reportExport.dirLabel")}</Text>
        <Text selectable style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>{result.dir}</Text>
        <View style={{ flexDirection: "row", gap: space.sm, flexWrap: "wrap", marginTop: space.xs }}>
          <Button theme={theme} label={t("reportExport.copy")} icon="Copy" size="sm" onPress={() => { void copyText(result.url); toast.show(t("reportExport.copied"), { variant: "success" }); }} />
        </View>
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
