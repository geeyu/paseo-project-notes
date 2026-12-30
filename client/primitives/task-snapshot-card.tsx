import type { PluginTheme } from "@getpaseo/plugin";
import { Icon } from "@getpaseo/plugin/client/ui";
import type React from "react";
import { Fragment, useEffect, useState } from "react";
import { Pressable, Text, View } from "react-native";
import type { TaskSnapshot } from "../../shared/board";
import {
  classifyAuthorityRef,
  extractDesignAuthorityTarget,
  isDuplicateLinkedDesignRef,
  sanitizeAuthorityRefs,
  stripFileLineSuffix,
  type LinkedDesignIdentity,
} from "../../shared/authority-refs";
import { formatAuthorityRefDisplay, sanitizeDesignLabel } from "../../shared/display-labels";
import { t } from "../../shared/text";
import { NO_WRAP_LABEL, control, dcProps, fontSize, hairline, hoverable, iconSize, radius, relativeTime, space, toneColor, type Tone } from "../kit";
import { isLocalPathRef } from "./host-bridge";

export { isLocalPathRef };

const DOC_EXT_RE = /\.(?:md|mdx|txt|pdf|docx?|rst|org|adoc)$/i;
const CODE_EXT_RE = /\.(?:tsx?|jsx?|mjs|cjs|json|ya?ml|toml|go|py|rs|sql|s?css|html?|sh|zsh|bash|xml|proto|graphql|vue|svelte|java|kt|swift|c|cpp|h|hpp|env)$/i;
const DESIGN_PREFIX_IN_TEXT_RE = /(?:design:)?(?:pn:(?:key|snap):)?((?:note-[0-9a-f-]{8,}|(?:dsn|ws)-[0-9a-f]{6,})\/([a-z0-9][a-z0-9._-]*))/gi;
const DESIGN_REF_PATH_RE = /^(?:design:|pn:(?:key|snap):)?(?:note-[0-9a-f-]{8,}|(?:dsn|ws)-[0-9a-f]{6,})\/[^\s]+$/i;

function lookupDesignTitle(
  designTitles: ReadonlyMap<string, string> | Record<string, string> | undefined,
  key: string,
): string | undefined {
  if (!designTitles) return undefined;
  if (typeof (designTitles as ReadonlyMap<string, string>).get === "function") {
    return (designTitles as ReadonlyMap<string, string>).get(key);
  }
  return (designTitles as Record<string, string>)[key];
}

/**
 * Display-only cleanup for `autoSummary`: trims blank padding and strips raw internal
 * design directory prefixes (`dsn-xxxxxxxx/slug`, `note-<uuid>/slug`, `ws-xxxxxxxx/slug`)
 * without mutating persisted data.
 */
export function cleanSummaryDisplay(
  raw: string | null | undefined,
  designTitles?: ReadonlyMap<string, string> | Record<string, string>,
): string {
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  if (!trimmed) return "";
  return trimmed
    .replace(/\r\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .replace(DESIGN_PREFIX_IN_TEXT_RE, (_match, fullKey: string, slug: string) => {
      const resolved = lookupDesignTitle(designTitles, fullKey) ?? lookupDesignTitle(designTitles, slug);
      return resolved?.trim() || slug;
    })
    .replace(/\bdesign:([a-z0-9][a-z0-9._-]*)/gi, (_match, slug: string) => {
      const resolved = lookupDesignTitle(designTitles, slug);
      return resolved?.trim() || slug;
    })
    .trim();
}

export interface AuthorityRefRow {
  icon: string;
  tone: Tone;
  title: string;
  subtitle: string | null;
  local: boolean;
}

/** Parses one `authorityRefs` entry into a structured list row (icon + clean title + optional directory/domain subtitle). */
export function parseAuthorityRefRow(
  ref: string,
  designTitles: ReadonlyMap<string, string> | Record<string, string> | undefined,
  designPrefix: string,
): AuthorityRefRow {
  const trimmed = ref.trim();
  const designTarget = extractDesignAuthorityTarget(trimmed);
  if (designTarget) {
    const rawTarget = designTarget.fullKey ?? designTarget.slug;
    const slug = designTarget.slug;
    const resolvedTitle = lookupDesignTitle(designTitles, rawTarget) ?? (slug ? lookupDesignTitle(designTitles, slug) : undefined);
    const title = sanitizeDesignLabel({ title: resolvedTitle, ref: rawTarget }, designPrefix);
    const subtitle = slug && slug !== title ? slug : designPrefix !== title ? designPrefix : null;
    return { icon: "Palette", tone: "accent", title, subtitle, local: false };
  }

  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const url = new URL(trimmed);
      const segments = url.pathname.split("/").filter(Boolean);
      const last = segments.length > 0 ? decodeURIComponent(segments[segments.length - 1]!) : "";
      const dirPath = segments.length > 1 ? `/${segments.slice(0, -1).join("/")}` : "";
      const title = last || url.hostname;
      const subtitle = last ? `${url.hostname}${dirPath}` : (url.pathname !== "/" ? url.pathname : null);
      return { icon: "ExternalLink", tone: "info", title, subtitle, local: false };
    } catch {
      return { icon: "ExternalLink", tone: "info", title: trimmed, subtitle: null, local: false };
    }
  }

  if (/^mailto:/i.test(trimmed)) {
    return { icon: "ExternalLink", tone: "info", title: trimmed.slice("mailto:".length) || trimmed, subtitle: null, local: false };
  }

  let strippedFile = trimmed;
  if (/^file:\/\//i.test(strippedFile)) {
    strippedFile = strippedFile.replace(/^file:\/\/(?:localhost)?/i, "");
    try { strippedFile = decodeURIComponent(strippedFile); } catch { /* keep raw */ }
  } else if (/^file:/i.test(strippedFile)) {
    strippedFile = strippedFile.slice("file:".length).trim();
  }
  const local = /^file:/i.test(trimmed) || isLocalPathRef(strippedFile);
  if (local) {
    const normalized = stripFileLineSuffix(strippedFile).replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");
    const slashIdx = normalized.lastIndexOf("/");
    const title = slashIdx >= 0 ? normalized.slice(slashIdx + 1) : normalized;
    const subtitle = slashIdx >= 0 ? normalized.slice(0, slashIdx + 1) : null;
    const icon = DOC_EXT_RE.test(title) ? "FileText" : CODE_EXT_RE.test(title) ? "FileCode2" : "FileText";
    const tone: Tone = DOC_EXT_RE.test(title) ? "info" : CODE_EXT_RE.test(title) ? "accent" : "neutral";
    return { icon, tone, title: title || normalized, subtitle, local: true };
  }

  const display = formatAuthorityRefDisplay(trimmed, { designTitles, designPrefix });
  const hasScheme = /^[a-z][a-z0-9+.-]*:/i.test(trimmed);
  return {
    icon: hasScheme ? "ExternalLink" : "Link2",
    tone: "neutral",
    title: display,
    subtitle: null,
    local: false,
  };
}

function partitionVisibleAuthorityRefs(
  rawRefs: readonly string[] | null | undefined,
  linkedDesigns: readonly LinkedDesignIdentity[] | undefined,
): { extraDesignRefs: string[]; docAndLinkRefs: string[] } {
  const { kept } = sanitizeAuthorityRefs(rawRefs);
  const extraDesignRefs: string[] = [];
  const docAndLinkRefs: string[] = [];
  for (const ref of kept) {
    const kind = classifyAuthorityRef(ref);
    if (kind === "design") {
      if (!isDuplicateLinkedDesignRef(ref, linkedDesigns)) extraDesignRefs.push(ref);
    } else if (kind === "doc" || kind === "link") {
      docAndLinkRefs.push(ref);
    }
  }
  return { extraDesignRefs, docAndLinkRefs };
}

/** Single source of truth for whether a task's snapshot or autoSummary has visible content. */
export function hasTaskSnapshotContent(
  snapshot: TaskSnapshot | null | undefined,
  autoSummary?: string | null,
  linkedDesigns?: readonly LinkedDesignIdentity[],
): boolean {
  if (typeof autoSummary === "string" && autoSummary.trim()) return true;
  if (!snapshot) return false;
  const { extraDesignRefs, docAndLinkRefs } = partitionVisibleAuthorityRefs(snapshot.authorityRefs, linkedDesigns);
  return Boolean(
    snapshot.goal?.trim()
    || snapshot.branch?.trim()
    || snapshot.headCommit?.trim()
    || snapshot.completed?.some(entry => entry.trim())
    || snapshot.verified?.trim()
    || snapshot.nextSteps?.some(entry => entry.trim())
    || snapshot.pitfalls?.some(entry => entry.trim())
    || extraDesignRefs.length > 0
    || docAndLinkRefs.length > 0,
  );
}

/**
 * Progressive-disclosure progress summary & folded engineering trace card (`d-docsplace = folded`):
 * 1. First screen stays clean and scannable in 5 seconds: summary (<=3 lines), single primary next step,
 *    and risk/pitfall alerts.
 * 2. Detailed engineering execution log (branch/commit, goal, completed checklist, verification output,
 *    extra next steps) AND remaining reference docs / extra linked designs collapse inside `snapshot-log-body`
 *    by default whenever a summary exists or the log is lengthy, surfacing counts in the toggle header.
 */
export function TaskSnapshotCard({
  snapshot,
  autoSummary,
  designTitles,
  linkedDesigns,
  theme,
  compact = false,
  onOpenRef,
  onOpenCommit,
  showHeader = true,
}: {
  snapshot: TaskSnapshot | null | undefined;
  autoSummary?: string | null;
  designTitles?: ReadonlyMap<string, string> | Record<string, string>;
  /** Designs already shown in the task's dedicated top Design section; matching `design:` refs are suppressed here. */
  linkedDesigns?: readonly LinkedDesignIdentity[];
  theme: PluginTheme;
  compact?: boolean;
  onOpenRef?: (ref: string) => void;
  onOpenCommit?: (sha: string) => void;
  showHeader?: boolean;
}): React.ReactElement | null {
  const summaryText = cleanSummaryDisplay(autoSummary, designTitles);
  const goal = snapshot?.goal?.trim() || "";
  const branch = snapshot?.branch?.trim() || "";
  const headCommit = snapshot?.headCommit?.trim() || "";
  const completed = (snapshot?.completed ?? []).map(entry => entry.trim()).filter(Boolean);
  const verified = snapshot?.verified?.trim() || "";
  const nextSteps = (snapshot?.nextSteps ?? []).map(entry => entry.trim()).filter(Boolean);
  const pitfalls = (snapshot?.pitfalls ?? []).map(entry => entry.trim()).filter(Boolean);
  const { extraDesignRefs, docAndLinkRefs } = partitionVisibleAuthorityRefs(snapshot?.authorityRefs, linkedDesigns);

  const primaryNextStep = nextSteps[0] ?? null;
  const extraNextSteps = nextSteps.slice(1);
  const hasLogContent = Boolean(
    goal
    || branch
    || headCommit
    || completed.length
    || verified
    || extraNextSteps.length
    || extraDesignRefs.length
    || docAndLinkRefs.length,
  );
  const hasAnyContent = Boolean(
    summaryText
    || primaryNextStep
    || pitfalls.length
    || hasLogContent,
  );

  // Strictly obey d-docsplace=folded: keep execution log collapsed whenever summary/next-step/pitfalls or any
  // reference doc / extra design exists so first screen stays clean (including Space Cockpit rows without autoSummary).
  const defaultExpanded =
    !summaryText
    && !primaryNextStep
    && pitfalls.length === 0
    && docAndLinkRefs.length === 0
    && extraDesignRefs.length === 0
    && completed.length <= 2
    && verified.length <= 80;
  const [expanded, setExpanded] = useState(defaultExpanded);
  const [summaryExpanded, setSummaryExpanded] = useState(false);

  useEffect(() => {
    setExpanded(defaultExpanded);
    setSummaryExpanded(false);
  }, [defaultExpanded, snapshot?.updatedAt, summaryText]);

  if (!hasAnyContent) return null;

  const { colors } = theme;
  const chipHeight = compact ? control.compactSm : control.sm;
  const chipSlopV = Math.max(6, Math.ceil((44 - chipHeight) / 2));
  const chipHitSlop = { top: chipSlopV, bottom: chipSlopV, left: 6, right: 6 };
  const bodySize = compact ? fontSize.meta : fontSize.small;
  const lineHeight = compact ? 18 : 19;
  const summaryNeedsToggle = summaryText.length > 90 || summaryText.split("\n").length > 3;

  const renderRefRows = (refs: readonly string[], startIndex: number, listTestId?: string, dcId?: string) => (
    <View
      testID={listTestId}
      {...(dcId ? dcProps(dcId) : {})}
      style={{
        borderRadius: radius.md,
        borderWidth: hairline,
        borderColor: colors.border,
        backgroundColor: colors.surface1,
        overflow: "hidden",
      }}
    >
      {refs.map((ref, localIdx) => {
        const idx = startIndex + localIdx;
        const row = parseAuthorityRefRow(ref, designTitles, t("boot.designLabel"));
        const displayRef = formatAuthorityRefDisplay(ref, { designTitles, designPrefix: t("boot.designLabel") });
        const iconColor = row.tone === "neutral" ? colors.foregroundMuted : toneColor(theme, row.tone, "mark");
        const iconBg = row.tone === "neutral" ? colors.surface2 : toneColor(theme, row.tone, "soft");
        const rowInner = (
          <>
            <View
              style={{
                width: 26,
                height: 26,
                flexShrink: 0,
                borderRadius: radius.sm,
                alignItems: "center",
                justifyContent: "center",
                backgroundColor: iconBg,
              }}
            >
              <Icon name={row.icon} size={iconSize.md} color={iconColor} />
            </View>
            <View style={{ flex: 1, minWidth: 0, gap: 1 }}>
              <Text
                numberOfLines={1}
                style={{
                  color: colors.foreground,
                  fontSize: fontSize.small,
                  lineHeight: 18,
                  fontWeight: "500",
                }}
              >
                {row.title}
              </Text>
              {row.subtitle ? (
                <Text
                  numberOfLines={1}
                  style={{
                    color: colors.foregroundMuted,
                    fontSize: fontSize.meta,
                    lineHeight: 16,
                  }}
                >
                  {row.subtitle}
                </Text>
              ) : null}
            </View>
            <Icon name="ChevronRight" size={iconSize.md} color={colors.foregroundMuted} />
          </>
        );
        const rowStyle = {
          width: "100%" as const,
          flexDirection: "row" as const,
          alignItems: "center" as const,
          gap: space.sm,
          minHeight: compact ? 44 : 40,
          paddingHorizontal: space.sm + 2,
          paddingVertical: space.xs + 3,
          borderTopWidth: localIdx > 0 ? hairline : 0,
          borderTopColor: colors.border,
        };
        if (!onOpenRef) {
          return (
            <View key={`${idx}-${ref}`} style={rowStyle}>
              {rowInner}
            </View>
          );
        }
        return (
          <Pressable
            key={`${idx}-${ref}`}
            testID={`snapshot-ref-${idx}`}
            accessibilityRole="button"
            accessibilityLabel={row.local ? t("peek.openFileRef", { path: displayRef }) : displayRef}
            onPress={() => onOpenRef(ref)}
            style={state => {
              const { pressed, hovered } = hoverable(state);
              return [rowStyle, { backgroundColor: pressed || hovered ? colors.surface2 : "transparent" }];
            }}
          >
            {rowInner}
          </Pressable>
        );
      })}
    </View>
  );

  const logSummaryItems: Array<{ key: string; node: React.ReactNode }> = [];
  if (completed.length > 0) {
    logSummaryItems.push({
      key: "completed",
      node: (
        <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
          <Icon name="Check" size={iconSize.sm} color={toneColor(theme, "success", "mark")} />
          <Text style={{ ...NO_WRAP_LABEL, color: colors.foreground, fontSize: fontSize.meta, fontWeight: "500" }}>
            {t("detail.snapshotCompletedCount", { count: completed.length })}
          </Text>
        </View>
      ),
    });
  }
  if (verified) {
    logSummaryItems.push({
      key: "verified",
      node: (
        <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
          <Icon name="ShieldCheck" size={iconSize.sm} color={toneColor(theme, "success", "mark")} />
          <Text style={{ ...NO_WRAP_LABEL, color: toneColor(theme, "success", "text"), fontSize: fontSize.meta, fontWeight: "500" }}>
            {t("detail.snapshotVerifiedBadge")}
          </Text>
        </View>
      ),
    });
  }
  if (docAndLinkRefs.length > 0) {
    logSummaryItems.push({
      key: "docs",
      node: (
        <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
          <Icon name="FileText" size={iconSize.sm} color={toneColor(theme, "info", "mark")} />
          <Text style={{ ...NO_WRAP_LABEL, color: colors.foreground, fontSize: fontSize.meta, fontWeight: "500" }}>
            {t("detail.snapshotRefsCount", { count: docAndLinkRefs.length })}
          </Text>
        </View>
      ),
    });
  }
  if (extraDesignRefs.length > 0) {
    logSummaryItems.push({
      key: "designs",
      node: (
        <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
          <Icon name="Palette" size={iconSize.sm} color={toneColor(theme, "accent", "mark")} />
          <Text style={{ ...NO_WRAP_LABEL, color: colors.foreground, fontSize: fontSize.meta, fontWeight: "500" }}>
            {t("detail.snapshotDesignsCount", { count: extraDesignRefs.length })}
          </Text>
        </View>
      ),
    });
  }
  if (logSummaryItems.length === 0) {
    logSummaryItems.push({
      key: "default",
      node: (
        <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
          <Icon name="History" size={iconSize.sm} color={colors.foregroundMuted} />
          <Text style={{ ...NO_WRAP_LABEL, color: colors.foreground, fontSize: fontSize.meta, fontWeight: "500" }}>
            {t("detail.snapshotLogTitle")}
          </Text>
        </View>
      ),
    });
  }

  return (
    <View
      testID="task-snapshot-card"
      {...dcProps("section-summary")}
      style={{
        padding: compact ? space.sm + 2 : space.md,
        gap: space.sm + 2,
        borderRadius: radius.lg,
        borderWidth: hairline,
        borderColor: colors.border,
        backgroundColor: colors.surface1,
      }}
    >
      {showHeader ? (
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
          <Icon name="Sparkles" size={iconSize.md} color={toneColor(theme, "accent", "mark")} />
          <Text style={{ flex: 1, minWidth: 0, color: colors.foreground, fontSize: fontSize.small, fontWeight: "600" }}>
            {t("peek.telemetryTitle")}
          </Text>
          {snapshot?.updatedAt ? (
            <Text style={{ ...NO_WRAP_LABEL, color: colors.foregroundMuted, fontSize: fontSize.meta }}>
              {relativeTime(snapshot.updatedAt)}
            </Text>
          ) : null}
        </View>
      ) : null}

      {summaryText ? (
        <View style={{ gap: space.xs }}>
          <View
            style={{
              paddingLeft: space.sm,
              borderLeftWidth: 2,
              borderLeftColor: toneColor(theme, "accent", "mark"),
            }}
          >
            <Text
              selectable
              numberOfLines={summaryExpanded ? undefined : 3}
              style={{
                color: colors.foreground,
                fontSize: compact ? fontSize.small : fontSize.body,
                lineHeight: compact ? 20 : 21,
                fontWeight: "500",
              }}
            >
              {summaryText}
            </Text>
          </View>
          {summaryNeedsToggle ? (
            <Pressable
              testID="snapshot-summary-toggle"
              accessibilityRole="button"
              accessibilityLabel={summaryExpanded ? t("detail.snapshotSummaryLess") : t("detail.snapshotSummaryMore")}
              onPress={() => setSummaryExpanded(value => !value)}
              hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
              style={state => ({
                alignSelf: "flex-start",
                flexDirection: "row",
                alignItems: "center",
                gap: 3,
                paddingLeft: space.sm + 2,
                opacity: hoverable(state).pressed ? 0.7 : 1,
              })}
            >
              <Text style={{ ...NO_WRAP_LABEL, color: toneColor(theme, "accent", "text"), fontSize: fontSize.meta, fontWeight: "500" }}>
                {summaryExpanded ? t("detail.snapshotSummaryLess") : t("detail.snapshotSummaryMore")}
              </Text>
              <Icon name={summaryExpanded ? "ChevronUp" : "ChevronDown"} size={iconSize.sm} color={toneColor(theme, "accent", "mark")} />
            </Pressable>
          ) : null}
        </View>
      ) : null}

      {primaryNextStep ? (
        <View
          testID="snapshot-next-step"
          style={{
            flexDirection: "row",
            alignItems: "flex-start",
            gap: space.xs + 2,
            paddingHorizontal: space.sm + 2,
            paddingVertical: space.xs + 3,
            borderRadius: radius.md,
            borderWidth: hairline,
            borderColor: colors.border,
            backgroundColor: colors.surface0,
          }}
        >
          <View style={{ paddingTop: 2 }}>
            <Icon name="ArrowRight" size={iconSize.sm} color={toneColor(theme, "info", "mark")} />
          </View>
          <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
            <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs + 2 }}>
              <Text style={{ ...NO_WRAP_LABEL, color: toneColor(theme, "info", "text"), fontSize: fontSize.meta, fontWeight: "600" }}>
                {t("detail.snapshotNext")}
              </Text>
              {extraNextSteps.length > 0 ? (
                <Text style={{ ...NO_WRAP_LABEL, color: colors.foregroundMuted, fontSize: fontSize.meta }}>
                  {t("detail.snapshotNextMore", { count: extraNextSteps.length })}
                </Text>
              ) : null}
            </View>
            <Text selectable numberOfLines={2} style={{ color: colors.foreground, fontSize: bodySize, lineHeight }}>
              {primaryNextStep}
            </Text>
          </View>
        </View>
      ) : null}

      {pitfalls.length > 0 ? (
        <View
          testID="snapshot-pitfalls"
          style={{
            gap: 4,
            paddingHorizontal: space.sm + 2,
            paddingVertical: space.xs + 3,
            borderRadius: radius.md,
            borderWidth: hairline,
            borderColor: toneColor(theme, "warning", "line"),
            backgroundColor: toneColor(theme, "warning", "soft"),
          }}
        >
          <View style={{ flexDirection: "row", alignItems: "center", gap: 5 }}>
            <Icon name="TriangleAlert" size={iconSize.sm} color={toneColor(theme, "warning", "mark")} />
            <Text style={{ color: toneColor(theme, "warning", "text"), fontSize: fontSize.meta, fontWeight: "600" }}>
              {t("detail.snapshotPitfalls")}
            </Text>
          </View>
          {pitfalls.map((pitfall, idx) => (
            <Text key={`${idx}-${pitfall}`} selectable style={{ color: colors.foreground, fontSize: bodySize, lineHeight: lineHeight - 1 }}>
              {pitfalls.length > 1 ? `• ${pitfall}` : pitfall}
            </Text>
          ))}
        </View>
      ) : null}

      {hasLogContent ? (
        <View
          {...dcProps("section-trace")}
          style={{
            borderRadius: radius.md,
            borderWidth: hairline,
            borderColor: colors.border,
            backgroundColor: colors.surface0,
            overflow: "hidden",
          }}
        >
          <Pressable
            testID="snapshot-log-toggle"
            {...dcProps("toggle-exec-log")}
            accessibilityRole="button"
            accessibilityLabel={expanded ? t("detail.snapshotLogHide") : t("detail.snapshotLogShow")}
            accessibilityState={{ expanded }}
            onPress={() => setExpanded(value => !value)}
            hitSlop={compact ? { top: 6, bottom: 6, left: 4, right: 4 } : undefined}
            style={state => {
              const { pressed, hovered } = hoverable(state);
              return {
                width: "100%",
                alignSelf: "stretch",
                flexDirection: "row",
                flexWrap: "wrap",
                alignItems: "center",
                justifyContent: "space-between",
                gap: space.xs + 2,
                minHeight: compact ? control.compactSm : 34,
                paddingHorizontal: space.sm + 2,
                paddingVertical: space.xs + 2,
                backgroundColor: pressed || hovered ? colors.surface2 : "transparent",
              };
            }}
          >
            <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.xs + 2, flexShrink: 1, minWidth: 0 }}>
              {logSummaryItems.map((entry, idx) => (
                <Fragment key={entry.key}>
                  {idx > 0 ? (
                    <Text style={{ ...NO_WRAP_LABEL, color: colors.foregroundMuted, fontSize: fontSize.meta }}>
                      {t("ui.metaSeparator")}
                    </Text>
                  ) : null}
                  {entry.node}
                </Fragment>
              ))}
            </View>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 3, flexShrink: 0, marginLeft: "auto" as never }}>
              <Text style={{ ...NO_WRAP_LABEL, color: colors.foregroundMuted, fontSize: fontSize.meta }}>
                {expanded ? t("detail.snapshotLogHide") : t("detail.snapshotLogShow")}
              </Text>
              <Icon name={expanded ? "ChevronUp" : "ChevronDown"} size={iconSize.sm} color={colors.foregroundMuted} />
            </View>
          </Pressable>

          {expanded ? (
            <View
              testID="snapshot-log-body"
              {...dcProps("exec-log-drawer")}
              style={{
                padding: space.sm + 2,
                gap: space.sm,
                borderTopWidth: hairline,
                borderTopColor: colors.border,
              }}
            >
              {branch || headCommit ? (() => {
                const gitPillPadH = compact ? 10 : 8;
                return (
                  <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
                    {branch ? (
                      <View
                        style={{
                          flexDirection: "row",
                          alignItems: "center",
                          justifyContent: "center",
                          gap: 4,
                          minHeight: chipHeight,
                          paddingHorizontal: gitPillPadH,
                          paddingVertical: 3,
                          borderRadius: radius.sm,
                          borderWidth: hairline,
                          borderColor: colors.border,
                          backgroundColor: colors.surface1,
                          maxWidth: "100%",
                        }}
                      >
                        <Icon name="GitBranch" size={iconSize.sm} color={colors.foregroundMuted} />
                        <Text numberOfLines={1} style={{ flexShrink: 1, color: colors.foreground, fontSize: fontSize.meta, lineHeight: 16 }}>
                          {branch}
                        </Text>
                      </View>
                    ) : null}
                    {headCommit ? (
                      onOpenCommit ? (
                        <Pressable
                          testID="snapshot-commit-pill"
                          {...dcProps("commit-chip")}
                          accessibilityRole="button"
                          accessibilityLabel={t("peek.commitOpenDiff", { sha: headCommit.slice(0, 7) })}
                          onPress={() => onOpenCommit(headCommit)}
                          hitSlop={chipHitSlop}
                          style={state => {
                            const { pressed, hovered } = hoverable(state);
                            return {
                              flexDirection: "row",
                              alignItems: "center",
                              justifyContent: "center",
                              gap: 4,
                              minHeight: chipHeight,
                              paddingHorizontal: gitPillPadH,
                              paddingVertical: 3,
                              borderRadius: radius.sm,
                              borderWidth: hairline,
                              borderColor: toneColor(theme, "info", "line"),
                              backgroundColor: pressed || hovered ? colors.surface2 : toneColor(theme, "info", "soft"),
                            };
                          }}
                        >
                          <Icon name="GitCommitHorizontal" size={iconSize.sm} color={toneColor(theme, "info", "mark")} />
                          <Text
                            style={{
                              color: toneColor(theme, "info", "text"),
                              fontSize: fontSize.meta,
                              lineHeight: 16,
                              fontWeight: "600",
                              fontVariant: ["tabular-nums"],
                            }}
                          >
                            {headCommit.slice(0, 7)}
                          </Text>
                          <Icon name="ArrowUpRight" size={iconSize.sm} color={toneColor(theme, "info", "mark")} />
                        </Pressable>
                      ) : (
                        <View
                          {...dcProps("commit-chip")}
                          style={{
                            flexDirection: "row",
                            alignItems: "center",
                            justifyContent: "center",
                            gap: 4,
                            minHeight: chipHeight,
                            paddingHorizontal: gitPillPadH,
                            paddingVertical: 3,
                            borderRadius: radius.sm,
                            borderWidth: hairline,
                            borderColor: toneColor(theme, "info", "line"),
                            backgroundColor: toneColor(theme, "info", "soft"),
                          }}
                        >
                          <Icon name="GitCommitHorizontal" size={iconSize.sm} color={toneColor(theme, "info", "mark")} />
                          <Text
                            style={{
                              color: toneColor(theme, "info", "text"),
                              fontSize: fontSize.meta,
                              lineHeight: 16,
                              fontWeight: "600",
                              fontVariant: ["tabular-nums"],
                            }}
                          >
                            {headCommit.slice(0, 7)}
                          </Text>
                        </View>
                      )
                    ) : null}
                  </View>
                );
              })() : null}

              {goal ? (
                <View style={{ gap: 2 }}>
                  <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: "600" }}>
                    {t("cockpit.snapshotGoal")}
                  </Text>
                  <Text selectable style={{ color: colors.foreground, fontSize: bodySize, lineHeight }}>
                    {goal}
                  </Text>
                </View>
              ) : null}

              {completed.length > 0 ? (
                <View style={{ gap: 4 }}>
                  <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: "600" }}>
                    {t("detail.snapshotCompleted")}
                  </Text>
                  {completed.map((entry, idx) => (
                    <View key={`${idx}-${entry}`} style={{ flexDirection: "row", alignItems: "flex-start", gap: 6 }}>
                      <View style={{ paddingTop: 2 }}>
                        <Icon name="Check" size={iconSize.sm} color={toneColor(theme, "success", "mark")} />
                      </View>
                      <Text selectable style={{ flex: 1, minWidth: 0, color: colors.foreground, fontSize: bodySize, lineHeight }}>
                        {entry}
                      </Text>
                    </View>
                  ))}
                </View>
              ) : null}

              {verified ? (
                <View
                  style={{
                    gap: 4,
                    paddingHorizontal: space.sm,
                    paddingVertical: space.xs + 2,
                    borderRadius: radius.sm,
                    backgroundColor: colors.surface1,
                    borderWidth: hairline,
                    borderColor: colors.border,
                  }}
                >
                  <View style={{ flexDirection: "row", alignItems: "center", gap: 5 }}>
                    <Icon name="ShieldCheck" size={iconSize.sm} color={toneColor(theme, "success", "mark")} />
                    <Text style={{ color: toneColor(theme, "success", "text"), fontSize: fontSize.meta, fontWeight: "600" }}>
                      {t("detail.snapshotVerified")}
                    </Text>
                  </View>
                  <Text selectable style={{ color: colors.foreground, fontSize: bodySize, lineHeight: lineHeight - 1 }}>
                    {verified}
                  </Text>
                </View>
              ) : null}

              {extraNextSteps.length > 0 ? (
                <View style={{ gap: 4 }}>
                  <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: "600" }}>
                    {t("detail.snapshotNext")}
                  </Text>
                  {extraNextSteps.map((step, idx) => (
                    <View key={`${idx}-${step}`} style={{ flexDirection: "row", alignItems: "flex-start", gap: 6 }}>
                      <View style={{ paddingTop: 2 }}>
                        <Icon name="ArrowRight" size={iconSize.sm} color={toneColor(theme, "info", "mark")} />
                      </View>
                      <Text selectable style={{ flex: 1, minWidth: 0, color: colors.foreground, fontSize: bodySize, lineHeight }}>
                        {step}
                      </Text>
                    </View>
                  ))}
                </View>
              ) : null}

              {extraDesignRefs.length > 0 ? (
                <View style={{ gap: space.xs + 2 }}>
                  <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: "600" }}>
                    {t("detail.snapshotDesigns")}
                  </Text>
                  {renderRefRows(
                    extraDesignRefs,
                    0,
                    docAndLinkRefs.length === 0 ? "snapshot-refs-list" : "snapshot-designs-list",
                    docAndLinkRefs.length === 0 ? "ref-doc-list" : undefined,
                  )}
                </View>
              ) : null}

              {docAndLinkRefs.length > 0 ? (
                <View style={{ gap: space.xs + 2 }}>
                  <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: "600" }}>
                    {t("detail.snapshotRefs")}
                  </Text>
                  {renderRefRows(docAndLinkRefs, extraDesignRefs.length, "snapshot-refs-list", "ref-doc-list")}
                </View>
              ) : null}
            </View>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}
