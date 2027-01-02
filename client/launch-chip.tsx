import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useSyncExternalStore } from "react";
import { Pressable, Text, View } from "react-native";
import type { TaskStatus } from "../shared/board";
import { launchesRpc, type LaunchAgent, type LaunchRecord } from "../shared/launch";
import { t } from "../shared/text";
import type { AgentDirectory } from "./agent-directory";
import { agentsOfItem, subAgents } from "./directory-index";
import { NO_WRAP_LABEL, fontSize, hairline, hoverable, iconSize, radius, toneColor } from "./kit";
import { LIVE_PHASES, PHASE_TONES, launchEntries, launchPending, lastActivity, primaryLaunch, type LaunchEntry, type LaunchPhase } from "./launch-status";
import { Breathe, Ping } from "./motion";
import { useForeground } from "./use-foreground";

/** What cards and the detail need to show a note's launches: the live directory, the records, and how to open an agent. */
export interface LaunchLinks {
  directory: AgentDirectory;
  records(itemId: string): readonly LaunchRecord[] | undefined;
  /** Opens the agent in the app; absent where the client cannot navigate. */
  open?: (agentId: string) => void;
}

export const phaseLabel = (phase: LaunchPhase): string => {
  switch (phase) {
    case "needs": return t("launchStatus.needs");
    case "failed": return t("launchStatus.failed");
    case "running": return t("launchStatus.running");
    case "starting": return t("launchStatus.starting");
    case "launching": return t("launchStatus.launching");
    case "queued": return t("launchStatus.queued");
    case "check": return t("launchStatus.check");
    case "unread": return t("launchStatus.unread");
    case "idle": return t("launchStatus.idle");
    case "rejected": return t("launchStatus.rejected");
    case "ended": return t("launchStatus.ended");
  }
};

/** What of the directory one note's launches depend on: a card re-renders only when this changes. */
export function itemSignature(directory: AgentDirectory, itemId: string, agentIds: readonly string[]): string {
  const agents = agentsOfItem(directory, itemId);
  const part = (id: string) => { const agent = directory.get(id); return agent ? [agent.id, agent.status, agent.pending.join(), agent.attention, lastActivity(agent), agent.title, subAgents(directory, agent.id).map(child => child.status).join()].join("~") : `-${id}`; };
  return `${directory.ready()}|${agents.map(agent => part(agent.id)).join(";")}|${agentIds.map(part).join(";")}`;
}

/**
 * A note's launches from the shared directory, recomputed only when they change and only while the app is in front
 * (a card scrolled away is unmounted, so it stops too).
 */
export function useItemLaunches(directory: AgentDirectory, itemId: string, records: readonly LaunchRecord[] | undefined, agents?: readonly LaunchAgent[]): LaunchEntry[] {
  const foreground = useForeground();
  const named = useMemo(() => [...(records ?? []).flatMap(record => record.agentId ? [record.agentId] : []), ...(agents ?? []).map(agent => agent.agentId)], [records, agents]);
  const subscribe = useCallback((listener: () => void) => foreground ? directory.subscribe(listener) : () => undefined, [directory, foreground]);
  const snapshot = () => itemSignature(directory, itemId, named);
  const signature = useSyncExternalStore(subscribe, snapshot, snapshot);
  return useMemo(() => launchEntries(directory, itemId, records, agents), [signature, directory, itemId, records, agents]);
}

type RecordList = { revision: string; records: LaunchRecord[] };
const NO_RECORDS: LaunchRecord[] = [];
const EMPTY_LAUNCH_ENTRIES: LaunchEntry[] = [];

/**
 * Launch records for every card on the board, read when the board shows and then only when something says they
 * changed: a launch started here, an agent launched elsewhere appearing in the directory, or (every 4 s) a launch
 * still being created. The server answers `unchanged` for a revision it still has, so a re-read costs a few bytes.
 */
export function useLaunchLinks({ directory, hostId, enabled, open }: { directory: AgentDirectory | undefined; hostId: string; enabled: boolean; open?: (agentId: string) => void }): LaunchLinks | undefined {
  const load = useRpc(launchesRpc), queryClient = useQueryClient(), foreground = useForeground();
  const queryKey = useMemo(() => ["project-notes", "launches", hostId], [hostId]);
  const active = !!directory && enabled && foreground;
  const query = useQuery({
    queryKey, enabled: active, retry: false, staleTime: 10_000, refetchOnWindowFocus: false,
    queryFn: async (): Promise<RecordList> => {
      const before = queryClient.getQueryData<RecordList>(queryKey);
      const update = await load(before ? { revision: before.revision } : {});
      if (!update.unchanged) return { revision: update.revision, records: update.records };
      if (before) return before;
      const full = await load({});
      return full.unchanged ? { revision: full.revision, records: [] } : { revision: full.revision, records: full.records };
    },
    refetchInterval: current => active && current.state.data?.records.some(launchPending) ? 1_500 : false,
  });
  const records = query.data?.records ?? NO_RECORDS;
  const byItem = useMemo(() => {
    const map = new Map<string, LaunchRecord[]>();
    for (const record of records) {
      if (!record.itemId) continue;
      const group = map.get(record.itemId);
      if (group) group.push(record); else map.set(record.itemId, [record]);
    }
    return map;
  }, [records]);
  const known = useRef(new Set<string>()), asked = useRef(new Set<string>());
  known.current = new Set(records.map(record => record.launchId));
  useEffect(() => {
    if (!directory || !active) return;
    const check = () => {
      if (!directory.ready()) return;
      const unknown = directory.list().filter(agent => agent.itemId && agent.launchId && !known.current.has(agent.launchId) && !asked.current.has(agent.launchId));
      if (!unknown.length) return;
      for (const agent of unknown) asked.current.add(agent.launchId!);
      void queryClient.invalidateQueries({ queryKey });
    };
    check();
    return directory.subscribe(check);
  }, [directory, active, queryClient, queryKey]);
  return useMemo(() => directory ? { directory, records: (itemId: string) => byItem.get(itemId), open } : undefined, [directory, byItem, open]);
}

/** The status mark: blue rings for work going on, a breathing amber dot while it waits for the user, a hollow ring once ended. */
export function PhaseDot({ theme, phase, size = 8 }: { theme: PluginTheme; phase: LaunchPhase; size?: number }) {
  const tone = PHASE_TONES[phase], color = tone === "neutral" ? theme.colors.foregroundMuted : toneColor(theme, tone, "mark");
  const dot = <View style={phase === "ended" ? { width: size, height: size, borderRadius: size / 2, borderWidth: 1.5, borderColor: color } : { width: size, height: size, borderRadius: size / 2, backgroundColor: color }} />;
  return <View accessibilityElementsHidden importantForAccessibility="no-hide-descendants" style={{ width: size, height: size, flexShrink: 0 }}>
    {LIVE_PHASES.has(phase) ? <Ping size={size} color={color} /> : null}
    {phase === "needs" || phase === "check" || phase === "queued" ? <Breathe>{dot}</Breathe> : dot}
  </View>;
}

/**
 * Resolves the primary visible launch entry for a card/row chip, applying the same
 * suppression rules as `LaunchChip` so callers can avoid rendering empty badge containers.
 */
export function useVisibleLaunchChip(
  links: LaunchLinks | undefined,
  itemId: string,
  itemStatus?: TaskStatus,
  hasDesign = false,
): LaunchEntry | null {
  const foreground = useForeground();
  const directory = links?.directory;
  const records = links?.records(itemId);
  const named = useMemo(() => (records ?? []).flatMap(record => record.agentId ? [record.agentId] : []), [records]);
  const subscribe = useCallback((listener: () => void) => directory && foreground ? directory.subscribe(listener) : () => undefined, [directory, foreground]);
  const snapshot = () => directory ? itemSignature(directory, itemId, named) : "";
  const signature = useSyncExternalStore(subscribe, snapshot, snapshot);
  const entries = useMemo(() => directory ? launchEntries(directory, itemId, records) : EMPTY_LAUNCH_ENTRIES, [signature, directory, itemId, records]);
  const primary = primaryLaunch(entries);
  if (!primary) return null;
  if (primary.phase === "ended" && (itemStatus === "done" || hasDesign)) return null;
  return primary;
}

/** Pure presentational launch chip; callers that already computed `primary` via `useVisibleLaunchChip` avoid a second directory subscription. */
export function LaunchChipView({ theme, primary, open }: {
  theme: PluginTheme; primary: LaunchEntry | null; open?: (agentId: string) => void;
}) {
  if (!primary) return null;
  const tone = PHASE_TONES[primary.phase], muted = theme.colors.foregroundMuted;
  const label = phaseLabel(primary.phase);
  const openable = !!(primary.agentId && open && primary.phase !== "ended");
  const quietEnded = primary.phase === "ended";
  const body = <>
    <PhaseDot theme={theme} phase={primary.phase} />
    <Text style={{ ...NO_WRAP_LABEL, color: tone === "neutral" ? muted : toneColor(theme, tone), fontSize: fontSize.meta, lineHeight: 16, fontWeight: quietEnded ? "500" : "600" }}>{label}</Text>
    {openable ? <View style={{ flexShrink: 0 }}><Icon name="ArrowUpRight" size={iconSize.sm} color={muted} /></View> : null}
  </>;
  const frame = {
    flexDirection: "row" as const, alignItems: "center" as const, gap: 5, alignSelf: "flex-start" as const, flexShrink: 0, maxWidth: "100%" as const,
    minHeight: 24, paddingHorizontal: 8, borderRadius: radius.full,
    borderWidth: hairline,
    borderColor: tone === "neutral" ? theme.colors.border : toneColor(theme, tone, "line"),
    backgroundColor: quietEnded ? "transparent" : tone === "neutral" ? theme.colors.surface2 : toneColor(theme, tone, "soft"),
    ...(quietEnded ? { opacity: 0.72 } : {}),
  };
  if (!openable) return <View accessible accessibilityLabel={t("launchStatus.chipLabel", { status: label })} style={frame}>{body}</View>;
  return <Pressable accessibilityRole="button" accessibilityLabel={t("launchStatus.openAgent", { status: label })} hitSlop={{ top: 6, bottom: 6 }} onPress={() => open!(primary.agentId!)}
    style={state => [frame, hoverable(state).pressed ? { opacity: 0.75 } : null]}>{body}</Pressable>;
}
