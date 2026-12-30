import { currentLanguage } from "../shared/i18n";
import { t } from "../shared/text";
import { useRpc, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { ScrollView, useToast } from "@getpaseo/plugin/client/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { Text, View } from "react-native";
import { INBOX_PROJECT_ID, type BoardItem } from "../shared/board";
import { launchOptionsRpc, NO_REPO_ID, orchestrateRpc } from "../shared/launch";
import { workflowsReadRpc } from "../shared/workflows";
import { AdaptiveModal, Banner, Button, Chip, Segmented, errorMessage, fontSize, hairline, radius, space } from "./kit";
import { designWorkflowId } from "./workflow-form";
import { AgentPickerList } from "./agent-picker";
import { invalidateProjectNotesQueries, queryKeys } from "./queries/keys";

function newLaunchId() { return `launch-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 11)}`; }

type LaunchDialogProps = PluginSurfaceProps & {
  item: BoardItem;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  repoIds?: readonly string[];
  defaultRepoId?: string | null;
};

/** Minimal picker: the task, one execution Agent (or Paseo default), optional design-first and repository. */
export function LaunchDialog(props: LaunchDialogProps) {
  if (!props.open) return null;
  return <LaunchDialogContent {...props} />;
}

function LaunchDialogContent({ item, open, onOpenChange, theme, host, layout, navigation, repoIds, defaultRepoId }: LaunchDialogProps) {
  const { colors } = theme;
  const hostId = host?.id ?? "default";
  const lang = currentLanguage();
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
    queryKey: queryKeys.launchOptions(hostId, lang),
    queryFn: () => optionsRpc({}),
    enabled: open, retry: false, staleTime: 5 * 60_000, refetchOnWindowFocus: false,
  });
  const workflows = useQuery({
    queryKey: queryKeys.workflows(hostId, lang),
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
    if (launching || (designFirst && showModes && workflows.isPending)) return;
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
      void invalidateProjectNotesQueries(queryClient, hostId, { itemId: item.id, includeDesigns: Boolean(workflow), includeLaunches: true });
      if (!mountedRef.current) return;
      toast.show(t("launchUi.startedToast"), { variant: "success" });
      onOpenChange(false);
      if (result.agentId) navigation?.openAgent?.({ agentId: result.agentId });
    } catch (failure) {
      if (mountedRef.current) setError(errorMessage(failure, t("launchUi.requestFailed")));
    } finally {
      if (mountedRef.current) setLaunching(false);
    }
  };

  const repoChips = <>
    {repos.map(repo => (
      <Chip
        key={`repo:${repo.id}`}
        theme={theme}
        label={repo.name}
        compact={compact}
        selected={selectedRepoId === repo.id}
        tone={selectedRepoId === repo.id ? "accent" : undefined}
        onPress={() => { if (!launching) setRepoId(repo.id); }}
      />
    ))}
    <Chip
      key={`repo:${NO_REPO_ID}`}
      theme={theme}
      label={t("launchUi.repoNone")}
      compact={compact}
      selected={selectedRepoId === NO_REPO_ID}
      tone={selectedRepoId === NO_REPO_ID ? "accent" : undefined}
      onPress={() => { if (!launching) setRepoId(NO_REPO_ID); }}
    />
  </>;

  return <AdaptiveModal
    theme={theme}
    title={t("launchUi.title")}
    open={open}
    onOpenChange={next => { if (!next && launching) return; onOpenChange(next); }}
    scrollable={false}
    layer="MODAL"
    dismissible={!launching}
    contentContainerStyle={{ padding: 0, gap: 0 }}
  >
      <View style={{ flex: 1, minHeight: 0 }}>
        {/* Single vertical scroll layer owned by AgentPickerList to avoid nested vertical ScrollView jitter. */}
        <View style={{ flex: 1, minHeight: 0, padding: space.lg, gap: space.md }}>
          <View style={{ flexShrink: 0, paddingHorizontal: space.md, paddingVertical: space.sm, borderRadius: radius.md, backgroundColor: colors.surface1, borderWidth: hairline, borderColor: colors.border }}>
            <Text numberOfLines={1} style={{ color: colors.foreground, fontSize: fontSize.body, fontWeight: "500" }}>{item.title}</Text>
          </View>
          <View style={{ flexShrink: 1, minHeight: 0, gap: space.xs }}>
            <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: "500" }}>{t("launchUi.agentLabel")}</Text>
            <AgentPickerList theme={theme} agents={agents} selectedId={profileId} onSelect={setProfileId}
              loading={options.isPending} error={options.isError ? errorMessage(options.error, t("launchUi.requestFailed")) : null} onRetry={() => void options.refetch()} disabled={launching} maxHeight={compact ? 200 : 280} />
          </View>
          {showModes ? <View style={{ flexShrink: 0, opacity: launching ? 0.6 : 1 }}>
            <Segmented
              theme={theme}
              compact={compact}
              value={designFirst ? "design" : "direct"}
              options={[
                { value: "direct", label: t("launchUi.modeDirect") },
                { value: "design", label: t("launchUi.modeDesign") },
              ] as const}
              onChange={value => { if (!launching) setDesignFirst(value === "design"); }}
            />
          </View> : null}
          {showRepos ? <View style={{ flexShrink: 0, gap: space.xs, opacity: launching ? 0.6 : 1 }}>
            <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: "500" }}>{t("launchUi.repoLabel")}</Text>
            {compact ? (
              <ScrollView horizontal showsHorizontalScrollIndicator={false} keyboardShouldPersistTaps="handled" style={{ flexGrow: 0, flexShrink: 0 }} contentContainerStyle={{ flexDirection: "row", alignItems: "center", gap: space.xs }}>
                {repoChips}
              </ScrollView>
            ) : (
              <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: space.xs }}>
                {repoChips}
              </View>
            )}
          </View> : null}
        </View>
        {error ? <View style={{ flexShrink: 0, paddingHorizontal: space.lg, paddingBottom: space.sm }}><Banner theme={theme} tone="danger" message={error} /></View> : null}
        <View style={{ flexShrink: 0, flexDirection: "row", alignItems: "center", gap: space.sm, paddingHorizontal: space.lg, paddingVertical: space.md, borderTopWidth: hairline, borderTopColor: colors.border, backgroundColor: colors.surface0 }}>
          <Button theme={theme} label={t("launchUi.cancel")} compact={compact} disabled={launching} onPress={() => onOpenChange(false)} />
          <Button theme={theme} label={startLabel} icon="Play" variant="primary" compact={compact} grow busy={launching} disabled={launching || options.isPending || (designFirst && workflows.isPending)} onPress={() => void submit()} />
        </View>
      </View>
  </AdaptiveModal>;
}
