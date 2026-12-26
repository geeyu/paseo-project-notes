import { currentLanguage } from "../shared/i18n";
import { t } from "../shared/text";
import { useRpc, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { Modal, ScrollView, useToast } from "@getpaseo/plugin/client/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { INBOX_PROJECT_ID, type BoardItem } from "../shared/board";
import { launchOptionsRpc, NO_REPO_ID, orchestrateRpc } from "../shared/launch";
import { workflowsReadRpc } from "../shared/workflows";
import { Banner, Button, fontSize, hairline, radius, space, toneColor } from "./kit";
import { designWorkflowId } from "./workflow-form";
import { AgentPickerList } from "./agent-picker";
import { invalidateProjectNotesQueries } from "./queries/keys";

function errorMessage(error: unknown) { return error instanceof Error ? error.message : t("launchUi.requestFailed"); }
function newLaunchId() { return `launch-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 11)}`; }

/** Minimal picker: the task, one execution Agent (or Paseo default), optional design-first and repository. */
export function LaunchDialog({ item, open, onOpenChange, theme, host, layout, navigation, repoIds, defaultRepoId }: PluginSurfaceProps & { item: BoardItem; open: boolean; onOpenChange: (open: boolean) => void; repoIds?: readonly string[]; defaultRepoId?: string | null }) {
  const { colors } = theme;
  const compact = Boolean(layout?.compact);
  const toast = useToast();
  const queryClient = useQueryClient();
  const optionsRpc = useRpc(launchOptionsRpc);
  const orchestrate = useRpc(orchestrateRpc);
  const workflowsRpc = useRpc(workflowsReadRpc);
  const [profileId, setProfileId] = useState<string | null>(null);
  const [designFirst, setDesignFirst] = useState(false);
  const [repoId, setRepoId] = useState<string | null>(null);
  const [launching, setLaunching] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);
  // Each task gets a clean form: switching rows in the board or reopening starts from the defaults.
  useEffect(() => {
    setProfileId(null);
    setDesignFirst(false);
    setRepoId(null);
    setError(null);
    setLaunching(false);
  }, [open, item.id]);
  const showModes = item.kind === "task";
  const options = useQuery({
    queryKey: ["project-notes", "launch-options", host.id, currentLanguage(), ""],
    queryFn: () => optionsRpc({}),
    enabled: open, retry: false, staleTime: 5 * 60_000, refetchOnWindowFocus: false,
  });
  const workflows = useQuery({
    queryKey: ["project-notes", "workflows", currentLanguage()],
    queryFn: () => workflowsRpc({}),
    enabled: open && showModes, retry: false, staleTime: 30_000, refetchOnWindowFocus: false,
  });
  const allowedRepos = repoIds?.length ? new Set(repoIds) : null;
  const repos = (options.data?.projects ?? []).filter(project => project.id !== INBOX_PROJECT_ID && project.path.trim() && (!allowedRepos || allowedRepos.has(project.id)));
  const selectedRepoId = repoId === NO_REPO_ID
    ? NO_REPO_ID
    : repoId && repos.some(repo => repo.id === repoId)
      ? repoId
      : item.repoId === NO_REPO_ID || (!item.repoId && defaultRepoId === NO_REPO_ID)
        ? NO_REPO_ID
        : [defaultRepoId, item.repoId].find(id => id && repos.some(repo => repo.id === id)) ?? repos[0]?.id ?? NO_REPO_ID;
  const showRepos = repos.length > 0 || item.repoId === NO_REPO_ID || (!options.isPending && repos.length === 0);
  const agents = options.data?.agents ?? [];
  const startLabel = designFirst && showModes ? t("launchUi.startDesign") : t("launchUi.start");

  const submit = async () => {
    if (launching) return;
    setLaunching(true);
    setError(null);
    const workflow = designFirst && showModes ? designWorkflowId(workflows.data?.config) : undefined;
    try {
      const result = await orchestrate({
        launchId: newLaunchId(),
        sourceProjectId: item.projectId,
        itemId: item.id,
        projectId: item.projectId,
        ...(selectedRepoId ? { repoId: selectedRepoId } : {}),
        ...(workflow ? { workflow } : {}),
        ...(profileId ? { profileId } : {}),
      });
      if (result.error) throw new Error(result.error);
      void queryClient.invalidateQueries({ queryKey: ["project-notes", "launches", host.id] });
      void queryClient.invalidateQueries({ queryKey: ["project-notes", "space-panel"] });
      void invalidateProjectNotesQueries(queryClient, host.id, { itemId: item.id, includeDesigns: Boolean(workflow) });
      if (!mountedRef.current) return;
      toast.show(t("launchUi.startedToast"), { variant: "success" });
      onOpenChange(false);
      if (result.agentId) navigation?.openAgent?.({ agentId: result.agentId });
    } catch (failure) {
      if (mountedRef.current) setError(errorMessage(failure));
    } finally {
      if (mountedRef.current) setLaunching(false);
    }
  };

  const pick = (key: string, label: string, selected: boolean, onPress: () => void) =>
    <Pressable key={key} accessibilityRole="button" accessibilityLabel={label} accessibilityState={{ selected }} disabled={launching} onPress={onPress}
      style={({ pressed }) => ({ minHeight: compact ? 44 : 36, paddingHorizontal: space.md, alignItems: "center", justifyContent: "center", borderRadius: radius.full, borderWidth: hairline,
        borderColor: selected ? colors.accent : colors.border, backgroundColor: selected ? toneColor(theme, "accent", "soft") : colors.surface1,
        opacity: launching ? 0.6 : pressed ? 0.8 : 1 })}>
      <Text numberOfLines={1} style={{ color: selected ? colors.foreground : colors.foregroundMuted, fontSize: fontSize.small, fontWeight: selected ? "600" : "400" }}>{label}</Text>
    </Pressable>;

  return <Modal title={t("launchUi.title")} open={open} onOpenChange={next => { if (!next && launching) return; onOpenChange(next); }}>
    <Modal.Content scrollable={false} contentContainerStyle={{ padding: 0, gap: 0 }}>
      <View style={{ flexShrink: 1 }}>
        <ScrollView style={{ flexShrink: 1, maxHeight: 420 }} keyboardShouldPersistTaps="handled" contentContainerStyle={{ padding: space.lg, gap: space.lg }}>
          <View style={{ paddingHorizontal: space.md, paddingVertical: space.sm, borderRadius: radius.md, backgroundColor: colors.surface1, borderWidth: hairline, borderColor: colors.border }}>
            <Text numberOfLines={1} style={{ color: colors.foreground, fontSize: fontSize.body, fontWeight: "500" }}>{item.title}</Text>
          </View>
          <View style={{ gap: space.xs }}>
            <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: "500" }}>{t("launchUi.agentLabel")}</Text>
            <AgentPickerList theme={theme} agents={agents} selectedId={profileId} onSelect={setProfileId}
              loading={options.isPending} error={options.isError ? errorMessage(options.error) : null} onRetry={() => void options.refetch()} disabled={launching} maxHeight={280} />
          </View>
          {showModes ? <View accessibilityRole="tablist" style={{ flexDirection: "row", padding: 3, gap: space.xxs, borderRadius: radius.md, backgroundColor: colors.surface2 }}>
            {([
              { key: "direct", label: t("launchUi.modeDirect"), active: !designFirst },
              { key: "design", label: t("launchUi.modeDesign"), active: designFirst },
            ] as const).map(option => <Pressable key={option.key} accessibilityRole="tab" accessibilityLabel={option.label} accessibilityState={{ selected: option.active }} aria-selected={option.active}
              disabled={launching} onPress={() => setDesignFirst(option.key === "design")}
              style={({ pressed }) => ({ flex: 1, minHeight: compact ? 44 : 36, alignItems: "center", justifyContent: "center", paddingHorizontal: space.sm, borderRadius: radius.sm,
                backgroundColor: option.active ? colors.surface0 : pressed ? colors.surface1 : "transparent", borderWidth: option.active ? hairline : 0, borderColor: colors.border,
                opacity: launching ? 0.6 : 1 })}>
              <Text numberOfLines={1} style={{ color: option.active ? colors.foreground : colors.foregroundMuted, fontSize: fontSize.small, fontWeight: option.active ? "600" : "400" }}>{option.label}</Text>
            </Pressable>)}
          </View> : null}
          {showRepos ? <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: space.xs }}>
            <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: "500" }}>{t("launchUi.repoLabel")}</Text>
            {repos.map(repo => pick(`repo:${repo.id}`, repo.name, selectedRepoId === repo.id, () => setRepoId(repo.id)))}
            {pick(`repo:${NO_REPO_ID}`, t("launchUi.repoNone"), selectedRepoId === NO_REPO_ID, () => setRepoId(NO_REPO_ID))}
          </View> : null}
        </ScrollView>
        {error ? <View style={{ paddingHorizontal: space.lg, paddingBottom: space.sm }}><Banner theme={theme} tone="danger" message={error} /></View> : null}
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, paddingHorizontal: space.lg, paddingVertical: space.md, borderTopWidth: hairline, borderTopColor: colors.border, backgroundColor: colors.surface0 }}>
          <Button theme={theme} label={t("launchUi.cancel")} disabled={launching} onPress={() => onOpenChange(false)} />
          <Button theme={theme} label={startLabel} icon="Play" variant="primary" grow busy={launching} disabled={launching || options.isPending} onPress={() => void submit()} />
        </View>
      </View>
    </Modal.Content>
  </Modal>;
}
