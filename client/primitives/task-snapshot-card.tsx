import type { PluginTheme } from "@getpaseo/plugin";
import { Icon } from "@getpaseo/plugin/client/ui";
import type React from "react";
import { useEffect, useMemo, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import type { TaskSnapshot, TaskSummaryEntry } from "../../shared/board";
import { sanitizeUserFacingSummary } from "../../shared/schema";
import {
  extractDesignAuthorityTarget,
  stripFileLineSuffix,
  type LinkedDesignIdentity,
} from "../../shared/authority-refs";
import { formatAuthorityRefDisplay, sanitizeDesignLabel } from "../../shared/display-labels";
import { t } from "../../shared/text";
import {
  NO_WRAP_LABEL,
  control,
  dcProps,
  fontSize,
  hairline,
  hoverable,
  iconSize,
  radius,
  relativeTime,
  space,
  toneColor,
  type Tone,
} from "../kit";
import { isWeb } from "../platform/capabilities";
import { isLocalPathRef } from "./host-bridge";

export { isLocalPathRef };

const DOC_EXT_RE = /\.(?:md|mdx|txt|pdf|docx?|rst|org|adoc)$/i;
const CODE_EXT_RE = /\.(?:tsx?|jsx?|mjs|cjs|json|ya?ml|toml|go|py|rs|sql|s?css|html?|sh|zsh|bash|xml|proto|graphql|vue|svelte|java|kt|swift|c|cpp|h|hpp|env)$/i;
const DESIGN_PREFIX_IN_TEXT_RE = /(?:design:)?(?:pn:(?:key|snap):)?((?:note-[0-9a-f-]{8,}|(?:dsn|ws)-[0-9a-f]{6,})\/([a-z0-9][a-z0-9._-]*))/gi;
const CJK_WIDE_CHAR_RE = /[\u1100-\u11FF\u2E80-\u9FFF\uAC00-\uD7AF\uF900-\uFAFF\uFE10-\uFE6F\uFF00-\uFFEF]/;
const DEFAULT_VISIBLE_SUMMARIES = 2;

/** Estimates visual text width in CJK-equivalent columns (CJK/fullwidth = 1.0, ASCII/digits/punctuation = 0.55). */
export function approxVisualLength(text: string): number {
  let width = 0;
  for (const ch of text) {
    if (ch === "\n" || ch === "\r") continue;
    width += CJK_WIDE_CHAR_RE.test(ch) ? 1.0 : 0.55;
  }
  return width;
}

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
 * Display-only cleanup for summaries: trims blank padding and strips raw internal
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

/** Parses one `authorityRefs` entry into a structured list row (kept exported for utilities & legacy tests). */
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

interface DisplaySummaryEntry {
  id: string;
  summary: string;
  createdAt: string;
  source: "agent" | "reconciler" | "user";
  branch: string | null;
  headCommit: string | null;
}

function resolveDisplaySummaries(
  summaries: readonly TaskSummaryEntry[] | null | undefined,
  autoSummary: string | null | undefined,
  snapshot: TaskSnapshot | null | undefined,
  designTitles?: ReadonlyMap<string, string> | Record<string, string>,
): DisplaySummaryEntry[] {
  const fromStream: DisplaySummaryEntry[] = [];
  if (summaries?.length) {
    const sorted = [...summaries].sort((a, b) => (b.createdAt ?? "").localeCompare(a.createdAt ?? ""));
    for (const entry of sorted) {
      const preCleaned = cleanSummaryDisplay(entry.summary, designTitles);
      const sanitized = sanitizeUserFacingSummary(preCleaned);
      if (!sanitized) continue;
      fromStream.push({
        id: entry.id,
        summary: sanitized,
        createdAt: entry.createdAt ?? "",
        source: entry.source ?? "agent",
        branch: entry.branch?.trim() || null,
        headCommit: entry.headCommit?.trim() || null,
      });
    }
  }
  if (fromStream.length > 0) return fromStream;

  const preCleanedAuto = cleanSummaryDisplay(autoSummary, designTitles);
  const sanitizedAuto = sanitizeUserFacingSummary(preCleanedAuto);
  if (!sanitizedAuto) return [];
  return [{
    id: "auto-summary",
    summary: sanitizedAuto,
    createdAt: snapshot?.updatedAt ?? "",
    source: snapshot?.source ?? "agent",
    branch: null,
    headCommit: null,
  }];
}

function resolveCodePointer(
  snapshot: TaskSnapshot | null | undefined,
  entries: readonly DisplaySummaryEntry[],
): { branch: string; headCommit: string } {
  const branch = snapshot?.branch?.trim() || entries.find(e => e.branch)?.branch || "";
  const headCommit = snapshot?.headCommit?.trim() || entries.find(e => e.headCommit)?.headCommit || "";
  return { branch, headCommit };
}

/** Single source of truth for whether a task has visible AI summaries or a lightweight code pointer. */
export function hasTaskSnapshotContent(
  snapshot: TaskSnapshot | null | undefined,
  autoSummary?: string | null,
  _linkedDesigns?: readonly LinkedDesignIdentity[],
  summaries?: readonly TaskSummaryEntry[] | null,
): boolean {
  const entries = resolveDisplaySummaries(summaries, autoSummary, snapshot);
  if (entries.length > 0) return true;
  const { branch, headCommit } = resolveCodePointer(snapshot, entries);
  return Boolean(branch || headCommit);
}

/**
 * Clean, transparent AI Session Summary Stream (AC-U2, AC-U3, AC-T1):
 * - Renders chronological AI summaries (default newest 2, 1-click toggle for older history).
 * - Every summary item carries an explicit `AI 摘要` badge + relative timestamp.
 * - Long summaries (>3 lines) collapse with an interactive `展开全文 / 收起` toggle (zero dead truncation).
 * - Never renders L3 engineering noise (`authorityRefs`, `goal`, `completed[]`, `verified`, `pitfalls`, `nextSteps`).
 * - Leaves at most one ultra-lightweight `branch @ shortSha` code pointer chip at the bottom when present.
 */
export function TaskSnapshotCard({
  snapshot,
  autoSummary,
  summaries,
  designTitles,
  linkedDesigns: _linkedDesigns,
  theme,
  compact = false,
  onOpenRef: _onOpenRef,
  onOpenCommit,
  commitActionMode = "diff",
  showHeader = true,
}: {
  snapshot?: TaskSnapshot | null;
  autoSummary?: string | null;
  summaries?: readonly TaskSummaryEntry[] | null;
  designTitles?: ReadonlyMap<string, string> | Record<string, string>;
  linkedDesigns?: readonly LinkedDesignIdentity[];
  theme: PluginTheme;
  compact?: boolean;
  onOpenRef?: (ref: string) => void;
  onOpenCommit?: (sha: string) => void;
  commitActionMode?: "diff" | "copy";
  showHeader?: boolean;
}): React.ReactElement | null {
  const entries = useMemo(
    () => resolveDisplaySummaries(summaries, autoSummary, snapshot, designTitles),
    [summaries, autoSummary, snapshot, designTitles],
  );
  const { branch, headCommit } = useMemo(
    () => resolveCodePointer(snapshot, entries),
    [snapshot, entries],
  );

  const resetKey = `${entries.map(e => `${e.id}:${e.summary.length}`).join("|")}:${branch}:${headCommit}:${compact ? 1 : 0}`;
  const [showAllHistory, setShowAllHistory] = useState(false);
  const [expandedIds, setExpandedIds] = useState<Record<string, boolean>>({});
  const [measuredOverflow, setMeasuredOverflow] = useState<Record<string, boolean>>({});
  const prevResetKeyRef = useRef(resetKey);

  useEffect(() => {
    if (prevResetKeyRef.current === resetKey) return;
    prevResetKeyRef.current = resetKey;
    setShowAllHistory(false);
    setExpandedIds({});
    setMeasuredOverflow({});
  }, [resetKey]);

  if (entries.length === 0 && !branch && !headCommit) return null;

  const { colors } = theme;
  const nativeMeasure = !isWeb();
  const visibleEntries = showAllHistory ? entries : entries.slice(0, DEFAULT_VISIBLE_SUMMARIES);
  const hiddenCount = Math.max(0, entries.length - DEFAULT_VISIBLE_SUMMARIES);
  const chipHeight = compact ? control.compactSm : control.sm;
  const chipSlopV = Math.max(6, Math.ceil((44 - chipHeight) / 2));
  const chipHitSlop = { top: chipSlopV, bottom: chipSlopV, left: 6, right: 6 };
  const shortSha = headCommit ? headCommit.slice(0, 7) : "";
  const pointerLabel = branch && shortSha ? `${branch} @ ${shortSha}` : branch || shortSha;
  const isCopyCommit = commitActionMode === "copy";
  const visualThreshold = compact ? 76 : 140;
  const summaryTextStyle = {
    fontSize: compact ? fontSize.small : fontSize.body,
    lineHeight: compact ? 19 : 21,
    fontWeight: "400" as const,
  };

  // Strictly write-once unclamped measurement on native: measures real line count from an off-flow probe
  // without numberOfLines, then unmounts the probe so visible Text's numberOfLines never feeds back into
  // onTextLayout (prevents the iOS CoreText 60fps 3-line <-> 4-line oscillation loop).
  const handleSummaryMeasureLayout = (
    entryId: string,
    event: { nativeEvent?: { lines?: ReadonlyArray<{ text?: string; width?: number }> } },
  ) => {
    const lines = event?.nativeEvent?.lines;
    if (!Array.isArray(lines) || lines.length === 0) return;
    if (lines.every(line => typeof line?.width === "number" && line.width <= 0)) return;
    const overflows = lines.length > 3;
    setMeasuredOverflow(prev => (prev[entryId] !== undefined ? prev : { ...prev, [entryId]: overflows }));
  };

  return (
    <View
      testID="task-snapshot-card"
      {...dcProps("section-summary")}
      style={{
        padding: compact ? space.sm + 2 : space.md,
        gap: space.sm,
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
            {t("vNext.aiSummarySectionTitle")}
          </Text>
          {entries.length > 1 ? (
            <Text style={{ ...NO_WRAP_LABEL, color: colors.foregroundMuted, fontSize: fontSize.meta, fontVariant: ["tabular-nums"] }}>
              {entries.length}
            </Text>
          ) : null}
        </View>
      ) : null}

      {visibleEntries.length > 0 ? (
        <View style={{ gap: space.xs + 2 }}>
          {visibleEntries.map(entry => {
            const isExpanded = Boolean(expandedIds[entry.id]);
            const lineCount = entry.summary.split("\n").length;
            const heuristicNeedsToggle = approxVisualLength(entry.summary) > visualThreshold || lineCount > 3;
            const measured = measuredOverflow[entry.id];
            const needsToggle = isExpanded || (measured !== undefined ? measured : heuristicNeedsToggle);
            return (
              <View
                key={entry.id}
                testID="ai-summary-item"
                style={{
                  paddingHorizontal: space.sm + 2,
                  paddingVertical: space.sm,
                  gap: space.xs + 1,
                  borderRadius: radius.md,
                  borderWidth: hairline,
                  borderColor: colors.border,
                  backgroundColor: colors.surface0,
                }}
              >
                <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: space.xs }}>
                  <View
                    testID="ai-summary-badge"
                    style={{
                      flexDirection: "row",
                      alignItems: "center",
                      gap: 4,
                      minHeight: 20,
                      paddingHorizontal: 7,
                      borderRadius: radius.full,
                      borderWidth: hairline,
                      borderColor: toneColor(theme, "accent", "line"),
                      backgroundColor: toneColor(theme, "accent", "soft"),
                    }}
                  >
                    <Icon name="Sparkles" size={11} color={toneColor(theme, "accent", "mark")} />
                    <Text style={{ ...NO_WRAP_LABEL, color: toneColor(theme, "accent", "text"), fontSize: fontSize.meta, fontWeight: "600", lineHeight: 15 }}>
                      {t("vNext.aiSummaryBadge")}
                    </Text>
                  </View>
                  {entry.createdAt ? (
                    <Text style={{ ...NO_WRAP_LABEL, color: colors.foregroundMuted, fontSize: fontSize.meta }}>
                      {relativeTime(entry.createdAt)}
                    </Text>
                  ) : null}
                </View>

                <View style={{ position: "relative", overflow: "hidden" }}>
                  {nativeMeasure && !isExpanded && measured === undefined ? (
                    <Text
                      testID="ai-summary-measure-probe"
                      accessible={false}
                      accessibilityElementsHidden
                      importantForAccessibility="no"
                      pointerEvents="none"
                      onTextLayout={e => handleSummaryMeasureLayout(entry.id, e)}
                      style={{
                        position: "absolute",
                        top: 0,
                        left: 0,
                        right: 0,
                        opacity: 0,
                        color: "transparent",
                        ...summaryTextStyle,
                      }}
                    >
                      {entry.summary}
                    </Text>
                  ) : null}
                  <Text
                    testID="ai-summary-text"
                    selectable
                    numberOfLines={isExpanded ? undefined : 3}
                    style={{
                      color: colors.foreground,
                      ...summaryTextStyle,
                    }}
                  >
                    {entry.summary}
                  </Text>
                </View>

                {needsToggle ? (
                  <Pressable
                    testID="ai-summary-expand-toggle"
                    accessibilityRole="button"
                    accessibilityLabel={isExpanded ? t("vNext.aiSummaryCollapse") : t("vNext.aiSummaryExpand")}
                    onPress={() => setExpandedIds(prev => ({ ...prev, [entry.id]: !prev[entry.id] }))}
                    hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
                    style={state => ({
                      alignSelf: "flex-start",
                      flexDirection: "row",
                      alignItems: "center",
                      gap: 3,
                      opacity: hoverable(state).pressed ? 0.7 : 1,
                    })}
                  >
                    <Text style={{ ...NO_WRAP_LABEL, color: toneColor(theme, "accent", "text"), fontSize: fontSize.meta, fontWeight: "500" }}>
                      {isExpanded ? t("vNext.aiSummaryCollapse") : t("vNext.aiSummaryExpand")}
                    </Text>
                    <Icon name={isExpanded ? "ChevronUp" : "ChevronDown"} size={iconSize.sm} color={toneColor(theme, "accent", "mark")} />
                  </Pressable>
                ) : null}
              </View>
            );
          })}

          {hiddenCount > 0 ? (
            <Pressable
              testID="ai-summary-more-toggle"
              accessibilityRole="button"
              accessibilityLabel={showAllHistory ? t("vNext.aiSummaryHideMore") : t("vNext.aiSummaryMore", { count: hiddenCount })}
              onPress={() => setShowAllHistory(value => !value)}
              hitSlop={compact ? { top: 4, bottom: 4 } : undefined}
              style={state => ({
                width: "100%",
                alignSelf: "stretch",
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "center",
                gap: space.xs + 1,
                minHeight: compact ? control.compactSm : 34,
                paddingHorizontal: space.md,
                borderRadius: radius.md,
                borderWidth: hairline,
                borderColor: colors.border,
                backgroundColor: hoverable(state).pressed || hoverable(state).hovered ? colors.surface2 : colors.surface0,
              })}
            >
              <Icon name={showAllHistory ? "ChevronUp" : "ChevronDown"} size={iconSize.sm} color={toneColor(theme, "accent", "mark")} />
              <Text style={{ ...NO_WRAP_LABEL, color: toneColor(theme, "accent", "text"), fontSize: fontSize.meta, fontWeight: "600" }}>
                {showAllHistory ? t("vNext.aiSummaryHideMore") : t("vNext.aiSummaryMore", { count: hiddenCount })}
              </Text>
            </Pressable>
          ) : null}
        </View>
      ) : null}

      {pointerLabel ? (
        <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 6 }}>
          {headCommit && onOpenCommit ? (
            <Pressable
              testID="snapshot-commit-pill"
              {...dcProps("commit-chip")}
              accessibilityRole="button"
              accessibilityLabel={isCopyCommit ? t("detailUi.copyCommit", { sha: shortSha }) : t("peek.commitOpenDiff", { sha: shortSha })}
              onPress={() => onOpenCommit(headCommit)}
              hitSlop={chipHitSlop}
              style={state => {
                const { pressed, hovered } = hoverable(state);
                return {
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 5,
                  minHeight: chipHeight,
                  maxWidth: "100%",
                  paddingHorizontal: 9,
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
                numberOfLines={1}
                style={{
                  flexShrink: 1,
                  color: toneColor(theme, "info", "text"),
                  fontSize: fontSize.meta,
                  lineHeight: 16,
                  fontWeight: "600",
                  fontVariant: ["tabular-nums"],
                }}
              >
                {pointerLabel}
              </Text>
              <Icon name={isCopyCommit ? "Copy" : "ArrowUpRight"} size={iconSize.sm} color={toneColor(theme, "info", "mark")} />
            </Pressable>
          ) : (
            <View
              testID="snapshot-commit-pill"
              {...dcProps("commit-chip")}
              style={{
                flexDirection: "row",
                alignItems: "center",
                gap: 5,
                minHeight: chipHeight,
                maxWidth: "100%",
                paddingHorizontal: 9,
                paddingVertical: 3,
                borderRadius: radius.sm,
                borderWidth: hairline,
                borderColor: colors.border,
                backgroundColor: colors.surface0,
              }}
            >
              <Icon name={headCommit ? "GitCommitHorizontal" : "GitBranch"} size={iconSize.sm} color={colors.foregroundMuted} />
              <Text
                numberOfLines={1}
                style={{
                  flexShrink: 1,
                  color: colors.foregroundMuted,
                  fontSize: fontSize.meta,
                  lineHeight: 16,
                  fontWeight: "500",
                  fontVariant: ["tabular-nums"],
                }}
              >
                {pointerLabel}
              </Text>
            </View>
          )}
        </View>
      ) : null}
    </View>
  );
}
