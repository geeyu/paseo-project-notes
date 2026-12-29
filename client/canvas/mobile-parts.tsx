import type { PluginTheme } from "@getpaseo/plugin";
import { Icon } from "@getpaseo/plugin/client/ui";
import { ActivityIndicator, Pressable, ScrollView, Text, TextInput, View } from "react-native";
import { fontSize, radius, space, toneColor } from "../kit";

type Translate = (key: string, values?: Record<string, string | number>) => string;

export function MobileNotice({ theme, t, text, retry, onRetry }: { theme: PluginTheme; t: Translate; text: string; retry?: boolean; onRetry(): void }) {
  const colors = theme.colors;
  const muted = { color: colors.foregroundMuted, fontSize: fontSize.small };
  return (
    <View style={{ padding: space.xl, gap: space.md }}>
      <Text style={muted}>{text}</Text>
      {retry ? (
        <Pressable accessibilityRole="button" accessibilityLabel={t("retry")} hitSlop={8} onPress={onRetry} style={{ alignSelf: "flex-start", minHeight: 44, justifyContent: "center" }}>
          <Text style={{ color: toneColor(theme, "accent", "text"), fontSize: fontSize.small }}>{t("retry")}</Text>
        </Pressable>
      ) : null}
    </View>
  );
}

export function MobileSkeleton({ theme, t }: { theme: PluginTheme; t: Translate }) {
  const colors = theme.colors;
  const muted = { color: colors.foregroundMuted, fontSize: fontSize.small };
  return (
    <View style={{ flex: 1, padding: 16, gap: 12 }}>
      <View style={{ height: 30, width: "55%", borderRadius: 8, backgroundColor: colors.surface1 }} />
      <View
        style={{
          flex: 1,
          borderRadius: 14,
          borderWidth: 1,
          borderColor: colors.border,
          backgroundColor: colors.surface1,
          padding: 16,
          gap: 12,
        }}
      >
        <View style={{ height: 18, width: "70%", borderRadius: 6, backgroundColor: colors.surface2 }} />
        <View style={{ height: 12, width: "90%", borderRadius: 6, backgroundColor: colors.surface2 }} />
        <View style={{ height: 12, width: "64%", borderRadius: 6, backgroundColor: colors.surface2 }} />
        <View style={{ height: 96, borderRadius: 10, backgroundColor: colors.surface2, marginTop: 4 }} />
      </View>
      <View style={{ alignItems: "center", flexDirection: "row", gap: 8, paddingHorizontal: 4 }}>
        <ActivityIndicator size="small" color={colors.foregroundMuted} />
        <Text style={muted}>{t("loading")}</Text>
      </View>
    </View>
  );
}

export interface MobileEmptyStateProps {
  theme: PluginTheme;
  t: Translate;
  agentId: string | null;
  sendDisabledReason: string | null;
  openAgent?(agentId: string): void;
  brief: string;
  onChangeBrief(text: string): void;
  sending: boolean;
  sent: boolean;
  sendError: string | null;
  onSend(): void;
  onRefresh(): void;
}

export function MobileEmptyState({
  theme, t, agentId, sendDisabledReason, openAgent, brief, onChangeBrief, sending, sent, sendError, onSend, onRefresh,
}: MobileEmptyStateProps) {
  const colors = theme.colors;
  const muted = { color: colors.foregroundMuted, fontSize: fontSize.small };
  const errorText = { color: colors.statusDanger, fontSize: fontSize.small };
  const canSend = brief.trim() !== "" && agentId !== null && !sending;
  return (
    <ScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: space.xl, gap: space.md }}>
      <Text style={{ color: colors.foreground, fontSize: fontSize.heading, fontWeight: "600" }}>{t("emptyTitle")}</Text>
      <Text style={muted}>{t("mobileEmptyHint")}</Text>
      {agentId && !sendDisabledReason ? (
        <>
          {openAgent && agentId ? (
            <Pressable accessibilityRole="button" accessibilityLabel={t("openAgentChat")} onPress={() => openAgent(agentId)} style={{ alignSelf: "flex-start", paddingHorizontal: space.md, minHeight: 44, justifyContent: "center", borderRadius: 10, borderWidth: 1, borderColor: colors.border }}>
              <Text style={{ color: toneColor(theme, "accent", "text"), fontSize: fontSize.body }}>{t("openAgentChat")}</Text>
            </Pressable>
          ) : null}
          <TextInput
            value={brief}
            onChangeText={onChangeBrief}
            multiline
            placeholder={t("briefPlaceholder")}
            placeholderTextColor={colors.foregroundMuted}
            accessibilityLabel={t("briefPlaceholder")}
            style={{
              minHeight: 88,
              paddingHorizontal: 12,
              paddingTop: 10,
              paddingBottom: 10,
              borderRadius: 12,
              borderWidth: 1,
              borderColor: colors.border,
              backgroundColor: colors.surface1,
              color: colors.foreground,
              fontSize: 16,
              textAlignVertical: "top",
            }}
          />
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("startDesign")}
            disabled={!canSend}
            onPress={onSend}
            style={{
              alignSelf: "flex-start",
              paddingHorizontal: 14,
              minHeight: 44,
              borderRadius: 10,
              alignItems: "center",
              justifyContent: "center",
              backgroundColor: canSend ? colors.accent : colors.surface2,
            }}
          >
            <Text style={{ color: canSend ? colors.accentForeground : colors.foregroundMuted, fontSize: fontSize.body }}>
              {sending ? t("sending") : t("startDesign")}
            </Text>
          </Pressable>
          {sent ? <Text style={muted}>{t("startedDesign")}</Text> : null}
          {sendError ? <Text style={errorText}>{t("error", { error: sendError })}</Text> : null}
        </>
      ) : (
        <Text style={muted}>{t("mobileNoAgent")}</Text>
      )}
      <Pressable accessibilityRole="button" accessibilityLabel={t("refresh")} hitSlop={8} onPress={onRefresh} style={{ alignSelf: "flex-start", minHeight: 44, justifyContent: "center" }}>
        <Text style={{ color: toneColor(theme, "accent", "text"), fontSize: fontSize.small }}>{t("refresh")}</Text>
      </Pressable>
    </ScrollView>
  );
}

export function MobileTopBar({ theme, t, title, statusLabel, isReadOnly, reviewing, onClose, onEnterImmersive, onMore }: {
  theme: PluginTheme;
  t: Translate;
  title: string | null;
  statusLabel: string | null;
  isReadOnly: boolean;
  reviewing: boolean;
  onClose?(): void;
  onEnterImmersive?(): void;
  onMore(): void;
}) {
  const colors = theme.colors;
  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: 4,
        minHeight: 48,
        maxHeight: 52,
        paddingHorizontal: 6,
        borderBottomWidth: 1,
        borderBottomColor: colors.border,
        backgroundColor: colors.surface0,
      }}
    >
      {onClose ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t("back")}
          onPress={onClose}
          style={{ width: 44, height: 44, alignItems: "center", justifyContent: "center", borderRadius: radius.md }}
        >
          <Icon name="ChevronLeft" size={19} color={colors.foreground} />
        </Pressable>
      ) : null}
      <View style={{ flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: 6 }}>
        <Text numberOfLines={1} style={{ flexShrink: 1, color: colors.foreground, fontSize: fontSize.body, fontWeight: "600" }}>
          {title ?? t("panelTitle")}
        </Text>
        {statusLabel ? (
          <View style={{ flexShrink: 0, paddingHorizontal: 6, paddingVertical: space.xxs, borderRadius: radius.full, backgroundColor: colors.surface2, borderWidth: 1, borderColor: colors.border }}>
            <Text numberOfLines={1} style={{ color: isReadOnly ? colors.foregroundMuted : reviewing ? colors.statusWarning : toneColor(theme, "accent", "text"), fontSize: fontSize.meta, fontWeight: "600" }}>
              {statusLabel}
            </Text>
          </View>
        ) : null}
      </View>
      {onEnterImmersive ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t("mobileImmersiveEnter")}
          onPress={onEnterImmersive}
          style={{ width: 44, height: 44, alignItems: "center", justifyContent: "center", borderRadius: radius.md }}
        >
          <Icon name="Maximize2" size={17} color={colors.foregroundMuted} />
        </Pressable>
      ) : null}
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={t("more")}
        onPress={onMore}
        style={{ width: 44, height: 44, alignItems: "center", justifyContent: "center", borderRadius: radius.md }}
      >
        <Icon name="Ellipsis" size={19} color={colors.foregroundMuted} />
      </Pressable>
    </View>
  );
}

export function MobileHistoryBanner({ theme, t, versionLabel, loading = false, onReturn }: {
  theme: PluginTheme;
  t: Translate;
  versionLabel: string;
  loading?: boolean;
  onReturn(): void;
}) {
  const colors = theme.colors;
  return (
    <View
      testID="mobile-history-banner"
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: 8,
        paddingHorizontal: 12,
        paddingVertical: 6,
        borderBottomWidth: 1,
        borderBottomColor: colors.border,
        backgroundColor: colors.surface2,
      }}
    >
      {loading ? <ActivityIndicator size="small" color={toneColor(theme, "accent", "mark")} /> : <Icon name="History" size={15} color={toneColor(theme, "accent", "mark")} />}
      <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, color: colors.foreground, fontSize: fontSize.meta, fontWeight: "600" }}>
        {t("mobileHistoryViewing", { version: versionLabel })}
      </Text>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={t("mobileHistoryReturn")}
        onPress={onReturn}
        style={({ pressed }) => ({
          minHeight: 34,
          paddingHorizontal: 10,
          borderRadius: radius.md,
          borderWidth: 1,
          borderColor: colors.accent,
          backgroundColor: pressed ? colors.surface1 : colors.surface0,
          alignItems: "center",
          justifyContent: "center",
        })}
      >
        <Text style={{ color: toneColor(theme, "accent", "text"), fontSize: fontSize.meta, fontWeight: "600" }}>
          {t("mobileHistoryReturn")}
        </Text>
      </Pressable>
    </View>
  );
}

export function MobilePublishedBanner({ theme, t, published, activeSlug, onOpenUrl, onCopyLink, onDismiss }: {
  theme: PluginTheme;
  t: Translate;
  published: { slug: string; url: string; compareUrl: string | null; pdfUrl: string | null } | null;
  activeSlug: string | null;
  onOpenUrl(url: string): void;
  onCopyLink(url: string): void;
  onDismiss?(): void;
}) {
  const colors = theme.colors;
  if (!published || published.slug !== activeSlug) return null;
  return (
    <View
      style={{
        gap: 6,
        paddingHorizontal: 16,
        paddingVertical: 8,
        borderBottomWidth: 1,
        borderColor: colors.border,
        backgroundColor: colors.surface1,
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
        <Text numberOfLines={1} style={{ flex: 1, color: colors.foregroundMuted, fontSize: fontSize.small }}>
          {t("published", { url: published.url })}
        </Text>
        <Pressable accessibilityRole="button" accessibilityLabel={t("copyReportLink")} hitSlop={6} onPress={() => onCopyLink(published.url)} style={{ minHeight: 44, justifyContent: "center" }}>
          <Text style={{ color: toneColor(theme, "accent", "text"), fontSize: fontSize.small }}>{t("copyReportLink")}</Text>
        </Pressable>
        {onDismiss ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("close")}
            hitSlop={6}
            onPress={onDismiss}
            style={{ width: 36, height: 36, alignItems: "center", justifyContent: "center", borderRadius: radius.sm }}
          >
            <Icon name="X" size={16} color={colors.foregroundMuted} />
          </Pressable>
        ) : null}
      </View>
      {/* The hub's newer fields; a report from before them shows the report link alone. */}
      <View style={{ flexDirection: "row", gap: 16 }}>
        {[
          { label: t("report"), url: published.url },
          ...(published.compareUrl ? [{ label: t("implementationCompare"), url: published.compareUrl }] : []),
          ...(published.pdfUrl ? [{ label: t("pdf"), url: published.pdfUrl }] : []),
        ].map((item) => (
          <Pressable key={item.url} accessibilityRole="link" accessibilityLabel={item.label} hitSlop={6} onPress={() => onOpenUrl(item.url)} style={{ minHeight: 44, justifyContent: "center" }}>
            <Text style={{ color: toneColor(theme, "accent", "text"), fontSize: fontSize.small }}>{item.label}</Text>
          </Pressable>
        ))}
      </View>
    </View>
  );
}

export function MobileAnnotateOffHint({ theme, t }: { theme: PluginTheme; t: Translate }) {
  const colors = theme.colors;
  return (
    <View
      style={{
        pointerEvents: "none",
        alignItems: "center",
        paddingHorizontal: 16,
        paddingVertical: 8,
        backgroundColor: colors.surface0,
      }}
    >
      <View
        style={{
          paddingHorizontal: 12,
          paddingVertical: 6,
          borderRadius: 14,
          backgroundColor: colors.surface2,
          borderWidth: 1,
          borderColor: colors.border,
        }}
      >
        <Text style={{ color: colors.foreground, fontSize: fontSize.small }}>{t("annotateOffHint")}</Text>
      </View>
    </View>
  );
}

