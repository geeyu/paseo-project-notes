import type { PluginTheme } from "@getpaseo/plugin";
import type { PluginClientContext, PluginTimelineItemProps } from "@getpaseo/plugin/client";
import type * as paseoUi from "@getpaseo/plugin/client/ui";
import { createElement, useEffect, useRef, useState, type ComponentType } from "react";
import { ActivityIndicator, Pressable, Text, View } from "react-native";
import { sanitizeDisplayTitle } from "../../shared/display-labels";
import {
  spaceResolveProjectActionRpc,
  type ProjectActionTimelineData,
} from "../../shared/space-checklist";
import { readTaxonomyRpc, type Pool } from "../../shared/taxonomy";
import { t } from "../../shared/text";
import { useI18n } from "../i18n-client";
import {
  Badge,
  Banner,
  Button,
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
import { safeUiExport, type ExtendedHookServices } from "./cockpit-bridge";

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

/** Builds the interactive `project-action` timeline card bound to the active plugin client. */
export function createTimelineCards(client: PluginClientContext, _services: ExtendedHookServices) {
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

  return { ProjectActionCard };
}
