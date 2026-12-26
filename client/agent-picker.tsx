import type { PluginTheme } from "@getpaseo/plugin";
import type { ReactNode } from "react";
import { Icon, ScrollView } from "@getpaseo/plugin/client/ui";
import { ActivityIndicator, Pressable, Text, View } from "react-native";
import type { LaunchOptions } from "../shared/launch";
import { isRawInternalId, sanitizeDisplayTitle } from "../shared/display-labels";
import { t } from "../shared/text";
import { Button, aria, fontSize, hairline, radius, space, toneColor } from "./kit";

export type AgentOption = LaunchOptions["agents"][number];

const RUNTIME_LABELS: Record<string, string> = { omp: "Oh My Pi", cursor: "Cursor", antigravity: "Antigravity", claude: "Claude", codex: "Codex" };
const MODE_LABELS: Record<string, string> = { full: "Full access", "full-access": "Full access", agent: "Agent", ask: "Ask", write: "Write" };
const THINKING_LABELS: Record<string, string> = { max: "Max", high: "High", medium: "Medium", low: "Low" };

/** The model id without its provider prefix: `acme/model-fast` → `model-fast`. */
export function modelLabel(model: string | null | undefined): string | null {
  const value = model?.trim();
  if (!value) return null;
  const slash = value.lastIndexOf("/");
  return slash >= 0 ? value.slice(slash + 1) : value;
}

export function runtimeLabel(provider: string | null | undefined): string | null {
  const value = provider?.trim();
  if (!value) return null;
  return RUNTIME_LABELS[value.toLowerCase()] ?? value;
}

export function modeLabel(modeId: string | null | undefined): string | null {
  const value = modeId?.trim();
  if (!value) return null;
  return MODE_LABELS[value.toLowerCase()] ?? value;
}

export function thinkingLabel(thinkingOptionId: string | null | undefined): string | null {
  const value = thinkingOptionId?.trim();
  if (!value) return null;
  return THINKING_LABELS[value.toLowerCase()] ?? value;
}

/** Resolves a human-friendly Agent preset name without exposing raw internal IDs. */
export function agentDisplayName(agent: Pick<AgentOption, "id" | "name">): string {
  return sanitizeDisplayTitle(agent.name)
    ?? (isRawInternalId(agent.id) ? t("boot.unnamedAgent") : (agent.id.trim() || t("boot.unnamedAgent")));
}

/** One muted line under an Agent's name: model · runtime · mode · thinking. */
export function agentMetaLine(agent: Pick<AgentOption, "provider" | "model" | "modeId" | "thinkingOptionId">): string {
  return [modelLabel(agent.model), runtimeLabel(agent.provider), modeLabel(agent.modeId), thinkingLabel(agent.thinkingOptionId)].filter(Boolean).join(" · ");
}

export interface AgentPickerListProps {
  theme: PluginTheme;
  agents: readonly AgentOption[];
  /** `null` selects the Paseo default row. */
  selectedId: string | null;
  onSelect: (id: string | null) => void;
  loading?: boolean;
  error?: string | null;
  onRetry?: () => void;
  defaultLabel?: string;
  defaultHint?: string;
  maxHeight?: number;
  disabled?: boolean;
  elevated?: boolean;
  testID?: string;
}

/** Paseo's row-per-Agent list: a default row plus every configured Agent with model, runtime and purpose. */
export function AgentPickerList({ theme, agents, selectedId, onSelect, loading = false, error = null, onRetry, defaultLabel, defaultHint, maxHeight = 320, disabled = false, elevated = false, testID }: AgentPickerListProps) {
  const { colors } = theme;
  const label = defaultLabel ?? t("launchUi.agentDefault");
  const hint = defaultHint ?? t("agentPicker.defaultHint");
  const rowFrame = { paddingHorizontal: space.md, paddingVertical: 10, gap: 3 };
  const selectedTint = toneColor(theme, "accent", "soft");
  const accentMark = toneColor(theme, "accent", "mark");
  const check = <Icon name="Check" size={16} color={accentMark} />;
  const row = (key: string, selected: boolean, accessibilityLabel: string, onPress: () => void, content: ReactNode) =>
    <Pressable key={key} accessibilityRole="button" accessibilityLabel={accessibilityLabel} accessibilityState={{ selected, disabled }}
      {...aria({ selected })} disabled={disabled} onPress={onPress}
      style={({ pressed }) => ({ ...rowFrame, backgroundColor: selected ? selectedTint : pressed ? colors.surface1 : "transparent", opacity: disabled ? 0.6 : 1 })}>
      {content}
    </Pressable>;
  return <View testID={testID} style={{ borderRadius: radius.lg, borderWidth: hairline, borderColor: colors.border, backgroundColor: colors.surface0, overflow: "hidden",
    ...(elevated ? { boxShadow: "0px 8px 24px rgba(15, 23, 42, 0.18)" } as object : {}) }}>
    <ScrollView style={{ maxHeight }} nestedScrollEnabled keyboardShouldPersistTaps="handled">
      {row("default", selectedId === null, label, () => { if (!disabled) onSelect(null); }, <>
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
          <Icon name="Bot" size={15} color={selectedId === null ? accentMark : colors.foregroundMuted} />
          <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, color: colors.foreground, fontSize: fontSize.body, fontWeight: "600" }}>{label}</Text>
          {selectedId === null ? check : null}
        </View>
        <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>{hint}</Text>
      </>)}
      {agents.map(agent => {
        const selected = selectedId === agent.id;
        const name = agentDisplayName(agent);
        const meta = agentMetaLine(agent);
        const notes = agent.notes?.trim();
        return <View key={agent.id}>
          <View style={{ height: hairline, backgroundColor: colors.border }} />
          {row(agent.id, selected, name, () => { if (!disabled) onSelect(agent.id); }, <>
            <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
              <Icon name="Bot" size={15} color={selected ? accentMark : colors.foregroundMuted} />
              <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, color: colors.foreground, fontSize: fontSize.body, fontWeight: "600" }}>{name}</Text>
              {selected ? check : null}
            </View>
            {meta ? <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>{meta}</Text> : null}
            {notes ? <Text numberOfLines={2} style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, lineHeight: 17, opacity: 0.82 }}>{notes}</Text> : null}
          </>)}
        </View>;
      })}
      {loading ? <View accessibilityRole="progressbar" accessibilityLabel={t("launchUi.loading")} style={{ flexDirection: "row", alignItems: "center", gap: space.sm, paddingHorizontal: space.md, paddingVertical: space.md, borderTopWidth: agents.length ? hairline : 0, borderTopColor: colors.border }}>
        <ActivityIndicator size="small" color={colors.foregroundMuted} />
        <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>{t("launchUi.loading")}</Text>
      </View> : null}
      {error ? <View style={{ gap: space.sm, paddingHorizontal: space.md, paddingVertical: space.md, borderTopWidth: hairline, borderTopColor: colors.border }}>
        <Text style={{ color: toneColor(theme, "danger", "text"), fontSize: fontSize.meta }}>{error}</Text>
        {onRetry ? <Button theme={theme} label={t("launchUi.reload")} icon="RefreshCw" size="sm" onPress={onRetry} /> : null}
      </View> : null}
    </ScrollView>
  </View>;
}
