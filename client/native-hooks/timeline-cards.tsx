import type { PluginTheme } from "@getpaseo/plugin";
import type { PluginClientContext, PluginTimelineItemProps } from "@getpaseo/plugin/client";
import type * as paseoUi from "@getpaseo/plugin/client/ui";
import { createElement, useEffect, useMemo, useRef, useState, type ComponentType } from "react";
import { ActivityIndicator, Pressable, Text, View } from "react-native";
import { sanitizeDesignLabel, sanitizeDisplayTitle } from "../../shared/display-labels";
import { undoReconcileDesignRpc, undoTaskTransitionRpc } from "../../shared/reconcile";
import {
  spaceResolveProjectActionRpc,
  type ProjectActionTimelineData,
  type TurnDigestTimelineData,
} from "../../shared/space-checklist";
import { readTaxonomyRpc, type Pool } from "../../shared/taxonomy";
import { t } from "../../shared/text";
import { showComposerNotice } from "../composer-notice";
import { useI18n } from "../i18n-client";
import {
  Badge,
  Banner,
  Button,
  NO_WRAP_LABEL,
  control,
  errorMessage,
  fontSize,
  hairline,
  hoverable,
  iconSize,
  radius,
  space,
  toneColor,
} from "../kit";
import { getTaskMutationService } from "../mutations/task-mutation-service";
import { openDesignCanvas, openTaskPeek, resolveHostId } from "../primitives/host-bridge";
import { statusLabel } from "../primitives/task-status";
import { usePluginQueryClient } from "../queries/keys";
import { designLifecycleLabel, safeUiExport, type ExtendedHookServices } from "./cockpit-bridge";

function PoolChoiceRow({
  colors,
  label,
  muted = false,
  compact,
  rowHeight,
  disabled,
  onPress,
}: {
  colors: PluginTheme["colors"];
  label: string;
  muted?: boolean;
  compact?: boolean;
  rowHeight: number;
  disabled: boolean;
  onPress(): void;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      disabled={disabled}
      onPress={onPress}
      hitSlop={compact ? { top: 4, bottom: 4 } : undefined}
      style={state => {
        const { pressed, hovered } = hoverable(state);
        return {
          width: "100%",
          alignSelf: "stretch",
          minHeight: rowHeight,
          paddingHorizontal: space.sm,
          justifyContent: "center",
          borderRadius: radius.sm,
          backgroundColor: pressed || hovered ? colors.surface2 : "transparent",
        };
      }}
    >
      <Text numberOfLines={1} style={{ color: muted ? colors.foregroundMuted : colors.foreground, fontSize: fontSize.small, textAlign: "left" }}>
        {label}
      </Text>
    </Pressable>
  );
}

/**
 * Builds the `turn-digest` and `project-action` timeline card components bound to the active
 * plugin client and resident services.
 */
export function createTimelineCards(client: PluginClientContext, services: ExtendedHookServices) {
  function TurnDigestCard({ theme, layout, host, agentId, item }: PluginTimelineItemProps<TurnDigestTimelineData>) {
    useI18n();
    const { colors } = theme;
    const hostId = resolveHostId(host);
    const queryClient = usePluginQueryClient();
    const mutationService = useMemo(() => getTaskMutationService(hostId, queryClient), [hostId, queryClient]);
    const HostIcon = safeUiExport("Icon") as ComponentType<paseoUi.IconProps> | undefined;
    const data = item.data;
    const [undoneMap, setUndoneMap] = useState<Record<string, boolean>>({});
    const [busyKey, setBusyKey] = useState<string | null>(null);
    const [undoError, setUndoError] = useState<string | null>(null);
    const mountedRef = useRef(true);
    useEffect(() => {
      mountedRef.current = true;
      return () => { mountedRef.current = false; };
    }, []);

    const runUndo = async (key: string, work: () => Promise<unknown>) => {
      if (busyKey) return;
      setBusyKey(key);
      setUndoError(null);
      try {
        await work();
        if (!mountedRef.current) return;
        setUndoneMap(prev => ({ ...prev, [key]: true }));
        showComposerNotice(client.paseo, t("boot.digestUndone"));
      } catch (err) {
        if (!mountedRef.current) return;
        const msg = errorMessage(err, t("board.operationFailed"));
        setUndoError(msg);
        showComposerNotice(client.paseo, msg);
      } finally {
        if (mountedRef.current) setBusyKey(null);
      }
    };

    const handleOpenGlobalWorkbench = () => {
      client.openScreen({ screenId: "notes", params: { view: "spaces" } });
    };
    const handleOpenTask = (itemId: string, projectId: string) => {
      openTaskPeek({ services, openScreen: client.openScreen }, itemId, { agentId, projectId });
    };
    const handleOpenDesign = (workspaceId: string, slug: string) => {
      openDesignCanvas(
        { services, openScreen: client.openScreen },
        slug,
        { workspaceId, agentId, slug },
      );
    };

    const commitChip = data.headCommit ? (
      <Text style={{ ...NO_WRAP_LABEL, color: colors.foregroundMuted, fontSize: fontSize.meta, fontVariant: ["tabular-nums"] }}>
        {data.headCommit.slice(0, 7)}
      </Text>
    ) : null;
    const openHubBtn = (
      <Button theme={theme as PluginTheme} size="sm" variant="ghost" compact={layout.compact} label={t("boot.digestOpenHub")} onPress={handleOpenGlobalWorkbench} />
    );

    // Collapse transition-less turn digests into a sleek 1-line summary bar.
    const hasTransitions = data.taskTransitions.length > 0 || data.designTransitions.length > 0;
    if (!hasTransitions) {
      return (
        <View
          testID="turn-digest-compact"
          style={{
            flexDirection: "row", alignItems: "center", gap: space.xs + 2,
            paddingHorizontal: space.sm + 2, paddingVertical: space.xs + 2,
            borderRadius: radius.md, borderWidth: hairline, borderColor: colors.border, backgroundColor: colors.surface1,
          }}
        >
          {typeof HostIcon === "function" ? createElement(HostIcon, { name: "Sparkles", size: iconSize.md, color: colors.foregroundMuted }) : null}
          <Text numberOfLines={1} style={{ flex: 1, flexShrink: 1, minWidth: 0, color: colors.foregroundMuted, fontSize: fontSize.small }}>
            {data.summary}
          </Text>
          {commitChip}
          {openHubBtn}
        </View>
      );
    }

    const rowBox = {
      flexDirection: "row" as const,
      alignItems: "center" as const,
      gap: space.sm,
      paddingHorizontal: space.sm,
      paddingVertical: space.xs + 2,
      borderRadius: radius.sm,
      backgroundColor: colors.surface0,
      borderWidth: hairline,
      borderColor: colors.border,
    };

    return (
      <View style={{ padding: space.md, gap: space.sm, borderRadius: radius.lg, borderWidth: hairline, borderColor: colors.border, backgroundColor: colors.surface1 }}>
        <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.xs + 2 }}>
          {typeof HostIcon === "function" ? createElement(HostIcon, { name: "Sparkles", size: iconSize.md, color: colors.foregroundMuted }) : null}
          <Text numberOfLines={1} style={{ flex: 1, flexShrink: 1, minWidth: 0, color: colors.foreground, fontSize: fontSize.small, fontWeight: "600" }}>
            {t("boot.digestTitle")}
          </Text>
          {commitChip}
          {openHubBtn}
        </View>

        <Text numberOfLines={2} style={{ flexShrink: 1, minWidth: 0, color: colors.foreground, fontSize: fontSize.body, lineHeight: 20 }}>
          {data.summary}
        </Text>

        {undoError ? <Banner theme={theme as PluginTheme} tone="danger" message={undoError} onDismiss={() => setUndoError(null)} /> : null}

        {data.taskTransitions.map(tr => {
          const key = `task:${tr.projectId}:${tr.itemId}`;
          const undone = Boolean(undoneMap[key]);
          return (
            <View key={key} style={rowBox}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={tr.title}
                onPress={() => handleOpenTask(tr.itemId, tr.projectId)}
                hitSlop={6}
                style={({ pressed }) => ({ flex: 1, minWidth: 0, opacity: pressed ? 0.7 : 1 })}
              >
                <Text numberOfLines={2} style={{ flexShrink: 1, minWidth: 0, color: colors.foreground, fontSize: fontSize.small, lineHeight: 19 }}>
                  {`${tr.title} · ${statusLabel(tr.from)} → ${statusLabel(tr.to)}`}
                </Text>
              </Pressable>
              {undone ? (
                <Badge theme={theme as PluginTheme} tone="neutral" label={t("boot.digestUndone")} />
              ) : tr.undoable ? (
                <Button
                  theme={theme as PluginTheme} size="sm" variant="secondary" tone="warning" compact={layout.compact}
                  disabled={busyKey !== null} busy={busyKey === key} label={t("boot.digestUndo")}
                  onPress={() => void runUndo(key, () => mutationService.undoAutoTransition({
                    queryClient,
                    hostId,
                    projectId: tr.projectId,
                    itemId: tr.itemId,
                    execute: input => client.rpc(undoTaskTransitionRpc, input),
                  }))}
                />
              ) : null}
            </View>
          );
        })}

        {data.designTransitions.map(tr => {
          const key = `design:${tr.workspaceId}:${tr.slug}`;
          const undone = Boolean(undoneMap[key]);
          const designTitle = sanitizeDesignLabel({ title: tr.title, slug: tr.slug }, t("boot.designLabel"));
          return (
            <View key={key} style={rowBox}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={designTitle}
                onPress={() => handleOpenDesign(tr.workspaceId, tr.slug)}
                hitSlop={6}
                style={({ pressed }) => ({ flex: 1, minWidth: 0, opacity: pressed ? 0.7 : 1 })}
              >
                <Text numberOfLines={2} style={{ flexShrink: 1, minWidth: 0, color: colors.foreground, fontSize: fontSize.small, lineHeight: 19 }}>
                  {`${designTitle} · ${designLifecycleLabel(tr.from)} → ${designLifecycleLabel(tr.to)}`}
                </Text>
              </Pressable>
              {undone ? (
                <Badge theme={theme as PluginTheme} tone="neutral" label={t("boot.digestUndone")} />
              ) : tr.undoable ? (
                <Button
                  theme={theme as PluginTheme} size="sm" variant="secondary" tone="warning" compact={layout.compact}
                  disabled={busyKey !== null} busy={busyKey === key} label={t("boot.digestUndo")}
                  onPress={() => void runUndo(key, () => client.rpc(undoReconcileDesignRpc, { workspaceId: tr.workspaceId, slug: tr.slug, reopenDecisions: true }))}
                />
              ) : null}
            </View>
          );
        })}
      </View>
    );
  }

  function ProjectActionCard({ theme, layout, item }: PluginTimelineItemProps<ProjectActionTimelineData>) {
    useI18n();
    const { colors } = theme;
    const HostIcon = safeUiExport("Icon") as ComponentType<paseoUi.IconProps> | undefined;
    const data = item.data;
    const rowHeight = layout.compact ? control.compactMd : control.md;

    const [busy, setBusy] = useState(false);
    const [pickerOpen, setPickerOpen] = useState(false);
    const [loadingPools, setLoadingPools] = useState(false);
    const [pools, setPools] = useState<Pool[]>([]);
    const [resolvedLabel, setResolvedLabel] = useState<string | null>(null);
    const [actionError, setActionError] = useState<string | null>(null);
    const mountedRef = useRef(true);

    useEffect(() => {
      mountedRef.current = true;
      return () => { mountedRef.current = false; };
    }, []);

    const loadPools = async () => {
      if (pools.length > 0 || loadingPools) return;
      setLoadingPools(true);
      try {
        const tax = await client.rpc(readTaxonomyRpc, {});
        if (mountedRef.current) setPools(tax.pools ?? []);
      } catch {
        // Ignore transient failure; unassigned remains available.
      } finally {
        if (mountedRef.current) setLoadingPools(false);
      }
    };

    const togglePicker = () => {
      const next = !pickerOpen;
      setPickerOpen(next);
      if (next) void loadPools();
    };

    const runAction = async (
      operation: "confirm" | "undo" | "switch" | "dismiss",
      overrides?: { targetPoolId?: string | null; targetPoolName?: string },
    ) => {
      if (busy) return;
      setBusy(true);
      setActionError(null);
      try {
        const res = await client.rpc(spaceResolveProjectActionRpc, {
          workspaceId: data.workspaceId,
          operation,
          ...(operation === "confirm"
            ? { targetPoolId: data.targetPoolId ?? null, targetPoolName: data.targetPoolName, repoId: data.repoId ?? null, migrateSpaceTasks: data.migrateSpaceTasks }
            : operation === "undo"
              ? { previousPoolId: data.previousPoolId ?? null, migrateSpaceTasks: data.migrateSpaceTasks }
              : operation === "switch"
                ? { targetPoolId: overrides?.targetPoolId ?? null, ...(!overrides?.targetPoolId && overrides?.targetPoolName ? { targetPoolName: overrides.targetPoolName } : {}), migrateSpaceTasks: true }
                : {}),
        });
        if (!mountedRef.current) return;
        setPickerOpen(false);
        if (operation === "undo") setResolvedLabel(t("boot.projectActionDoneUndone"));
        else if (operation === "dismiss") setResolvedLabel(t("boot.projectActionDoneDismissed"));
        else if (operation === "confirm") {
          const confirmedName = sanitizeDisplayTitle(res.poolName) ?? sanitizeDisplayTitle(data.targetPoolName) ?? t("boot.projectActionUnassigned");
          setResolvedLabel(t("boot.projectActionDoneConfirmed", { name: confirmedName }));
        } else {
          const labelName = sanitizeDisplayTitle(res.poolName) ?? sanitizeDisplayTitle(overrides?.targetPoolName) ?? t("boot.projectActionUnassigned");
          setResolvedLabel(t("boot.projectActionDoneSwitched", { name: labelName }));
        }
      } catch (err) {
        if (mountedRef.current) setActionError(errorMessage(err, t("board.operationFailed")));
      } finally {
        if (mountedRef.current) setBusy(false);
      }
    };

    if (resolvedLabel) {
      return (
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, paddingHorizontal: space.md, paddingVertical: space.sm, borderRadius: radius.lg, borderWidth: hairline, borderColor: colors.border, backgroundColor: colors.surface1 }}>
          {typeof HostIcon === "function" ? createElement(HostIcon, { name: "CheckCircle2", size: iconSize.md, color: toneColor(theme as PluginTheme, "success", "mark") }) : null}
          <Text numberOfLines={2} style={{ flex: 1, flexShrink: 1, minWidth: 0, color: colors.foregroundMuted, fontSize: fontSize.small }}>
            {resolvedLabel}
          </Text>
        </View>
      );
    }

    const isApplied = data.mode === "applied";
    const badgeTone = isApplied ? "accent" : "warning";

    return (
      <View style={{ padding: space.md, gap: space.sm, borderRadius: radius.lg, borderWidth: hairline, borderColor: toneColor(theme as PluginTheme, badgeTone, "line"), backgroundColor: colors.surface1 }}>
        <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.xs + 2 }}>
          {typeof HostIcon === "function" ? createElement(HostIcon, { name: "Folder", size: iconSize.md, color: toneColor(theme as PluginTheme, badgeTone, "mark") }) : null}
          <Badge theme={theme as PluginTheme} tone={badgeTone} label={isApplied ? t("boot.projectActionBadgeApplied") : t("boot.projectActionBadgeProposal")} />
          <Text numberOfLines={2} style={{ flexGrow: 1, flexShrink: 1, minWidth: 120, color: colors.foreground, fontSize: fontSize.body, fontWeight: "600" }}>
            {data.title}
          </Text>
        </View>

        {data.reason?.trim() ? (
          <Text style={{ flexShrink: 1, minWidth: 0, color: colors.foregroundMuted, fontSize: fontSize.small, lineHeight: 19 }}>
            {data.reason.trim()}
          </Text>
        ) : null}

        {isApplied && data.migratedTasks > 0 ? (
          <Text style={{ flexShrink: 1, minWidth: 0, color: toneColor(theme as PluginTheme, "accent", "text"), fontSize: fontSize.meta }}>
            {t("boot.projectActionMigrated", { count: data.migratedTasks })}
          </Text>
        ) : null}

        {actionError ? <Banner theme={theme as PluginTheme} tone="danger" message={actionError} onDismiss={() => setActionError(null)} /> : null}

        <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.sm }}>
          {isApplied ? (
            <>
              <Button theme={theme as PluginTheme} size="sm" variant="secondary" tone="warning" compact={layout.compact} disabled={busy} busy={busy} label={t("boot.projectActionUndo")} onPress={() => void runAction("undo")} />
              <Button theme={theme as PluginTheme} size="sm" variant="secondary" compact={layout.compact} disabled={busy} label={t("boot.projectActionSwitch")} onPress={togglePicker} />
            </>
          ) : (
            <>
              <Button theme={theme as PluginTheme} size="sm" variant="primary" compact={layout.compact} disabled={busy} busy={busy} label={t("boot.projectActionConfirm")} onPress={() => void runAction("confirm")} />
              <Button theme={theme as PluginTheme} size="sm" variant="secondary" compact={layout.compact} disabled={busy} label={t("boot.projectActionChooseExisting")} onPress={togglePicker} />
              <Button theme={theme as PluginTheme} size="sm" variant="ghost" compact={layout.compact} disabled={busy} label={t("boot.projectActionDismiss")} onPress={() => void runAction("dismiss")} />
            </>
          )}
        </View>

        {pickerOpen ? (
          <View style={{ marginTop: space.xxs, padding: space.sm, gap: space.xs, borderRadius: radius.md, borderWidth: hairline, borderColor: colors.border, backgroundColor: colors.surface0 }}>
            <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: "600", marginBottom: space.xxs }}>
              {t("boot.projectActionPickPrompt")}
            </Text>
            {loadingPools ? (
              <ActivityIndicator size="small" color={colors.foregroundMuted} />
            ) : (
              <>
                {pools.map(pool => (
                  <PoolChoiceRow
                    key={pool.id} colors={colors} label={pool.name} compact={layout.compact} rowHeight={rowHeight} disabled={busy}
                    onPress={() => void runAction("switch", { targetPoolId: pool.id, targetPoolName: pool.name })}
                  />
                ))}
                <PoolChoiceRow
                  colors={colors} label={t("boot.projectActionUnassigned")} muted compact={layout.compact} rowHeight={rowHeight} disabled={busy}
                  onPress={() => void runAction("switch", { targetPoolId: null })}
                />
              </>
            )}
          </View>
        ) : null}
      </View>
    );
  }

  return { TurnDigestCard, ProjectActionCard };
}
