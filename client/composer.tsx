import { currentLanguage } from "../shared/i18n";
import { t } from "../shared/text";
import { usePaseo, useRpc, type PluginButtonContentProps, type PluginScreenProps, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { ScrollView, copyText, useToast } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import { ActivityIndicator, Pressable, Text, View, useWindowDimensions } from "react-native";
import { composerCapabilitiesRpc, composerSearchRpc, interpolateTemplate, noteContext, templateVariables, type ComposerNote } from "../shared/composer";
import { isOnItsWay, onItsWay, SEND_NOUN_LIMIT, type DeferredView } from "../shared/deferred-rpc";
import { Badge, Banner, Button, EmptyState, SearchField, TextField, fontSize, hue, radius, space, toneColor } from "./kit";
import { filterCachedPrompts, readPromptCache, writePromptCache } from "./composer-cache";
import { checkPromptSend, promptSource, serverCheck, type SendCheck } from "./composer-send";
import { DeferredList, useDeferredQueue } from "./deferred";
import { onItsWayLabel, notePromptKey, promptRecord, rememberUnanswered, requestId, settleRequest, unansweredId } from "./deferred-state";
import { useComposerDraft, type ComposerUndo } from "./web";
import type { QuickEntry } from "../shared/quick";
import { quickNoteRpc } from "../shared/quick-settings";

function errorMessage(error: unknown) { return error instanceof Error ? error.message.slice(0, 500) : t("composer.operationFailed"); }

/** Desktop floating popovers size to content up to a max height; give them a real width and cap without collapsing ScrollView. */
function useDesktopPopoverBounds(enabled: boolean) {
  const { width, height } = useWindowDimensions();
  if (!enabled) return null;
  const maxHeight = Math.max(220, Math.min(440, Math.round(height * 0.72) - 80));
  return {
    width: Math.min(460, Math.max(320, width - 32)),
    maxHeight,
    scrollMaxHeight: Math.max(140, maxHeight - 88),
  };
}

/** One delivery of a prompt at a time: the server's ledger keeps it, and every picker reads its list. */
type DeliveryTarget = { note: ComposerNote; text: string; plainText: string; key: string | null; ready: boolean; delivered: boolean; waitingView: DeferredView | null; preview: boolean };

export function PromptPicker({ theme, host, layout, agentId, initialQuery = "", initialNote = null, onClose, presentation = "screen" }: PluginSurfaceProps & { agentId?: string; initialQuery?: string; initialNote?: ComposerNote | null; onClose?: () => void; presentation?: "screen" | "popover" }) {
  const paseo = usePaseo(), search = useRpc(composerSearchRpc), capabilities = useRpc(composerCapabilitiesRpc), toast = useToast();
  const desktopPopover = useDesktopPopoverBounds(presentation === "popover" && !layout.compact);
  const [query, setQuery] = useState(initialQuery), [searchQuery, setSearchQuery] = useState(initialQuery);
  const [selected, setSelected] = useState<ComposerNote | null>(initialNote), [values, setValues] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false), [busyKey, setBusyKey] = useState<string | null>(null), [error, setError] = useState<string | null>(null), [confirmation, setConfirmation] = useState<SendCheck | null>(null);
  const sending = useRef(false), [delivered, setDelivered] = useState(false), [deliveredKeys, setDeliveredKeys] = useState<ReadonlySet<string>>(() => new Set());
  const resolvedDraft = useComposerDraft(agentId);
  const [draftLost, setDraftLost] = useState(false);
  useEffect(() => { setDraftLost(false); }, [resolvedDraft]);
  const draft = draftLost ? null : resolvedDraft;
  const [insertChoice, setInsertChoice] = useState<string | null>(null), [undo, setUndo] = useState<ComposerUndo | null>(null);
  // The ledger's record of what this picker sent or queued, followed until it is settled.
  const deferred = useDeferredQueue(host.id, agentId), [queuedId, setQueuedId] = useState<string | null>(null);
  const queued = queuedId ? deferred.all.find(view => view.messageId === queuedId) ?? null : null;
  useEffect(() => {
    if (query === searchQuery) return;
    if (!query.trim()) { setSearchQuery(query); return; }
    const timer = setTimeout(() => setSearchQuery(query), 150);
    return () => clearTimeout(timer);
  }, [query, searchQuery]);
  const language = currentLanguage();
  const cachedAll = readPromptCache(host.id, language);
  const warm = searchQuery === "" ? cachedAll : undefined;
  const library = useQuery({
    queryKey: ["notes-composer", host.id, language, searchQuery],
    queryFn: async () => {
      const result = await search({ query: searchQuery, promptsOnly: true });
      if (searchQuery === "") writePromptCache(language, result, host.id);
      return result;
    },
    ...(warm ? { initialData: warm, initialDataUpdatedAt: 0 } : {}),
    placeholderData: previous => {
      if (searchQuery !== "" && cachedAll) {
        const filtered = filterCachedPrompts(cachedAll, searchQuery);
        if (filtered) return filtered;
      }
      return previous;
    },
    staleTime: 30_000,
    gcTime: 10 * 60_000,
    refetchOnWindowFocus: false,
    retry: false,
  });
  const template = selected ? selected.body || selected.title : "";
  const variables = useMemo(() => templateVariables(template), [template]);
  const rendered = useMemo(() => interpolateTemplate(template, values), [template, values]);
  const ready = !!selected && !rendered.missing.length && !rendered.tooLong;
  const text = selected ? noteContext(selected, rendered.text) : "";
  const identity = selected ? notePromptKey(selected, rendered.text) : null;
  useEffect(() => {
    // Only the text it carries is settled by it: a preview edited since then is another prompt (recheck R8).
    if (!queued || !selected || queued.key !== identity) return;
    if (queued.state === "sent") setDelivered(true);
    // Nothing went out: the preview can be sent or queued again, as a new message.
    else if (queued.state === "canceled" || queued.state === "discarded" || queued.state === "expired") setQueuedId(null);
  }, [queued?.state, identity]);

  // One delivery of a prompt at a time. What the ledger lists for this text (from any picker or device) decides it:
  // on its way (queued, held for the user, being sent) locks sending; re-selecting or reopening finds the same state.
  const key = ready && agentId ? identity : null;
  const waitingView = key ? onItsWay(deferred.all, agentId!, key) : null;
  const uncertain = !waitingView && !!key && promptRecord(deferred.all, agentId!, key)?.state === "maybe-sent";
  const waiting = !!waitingView && !delivered;
  // A send or queueing of this prompt whose reply was lost, ended in the server's list (review r4-F2): its record
  // settles this preview as the reply would have (sent: delivered; dropped: free to send again), the notice of a lost
  // reply goes, and only then is the request over. While it is on its way it locks the picker and its row says what to
  // do, and every try still asks about it.
  useEffect(() => {
    if (!agentId || !key) return;
    const kept = unansweredId(agentId, key);
    const record = kept ? deferred.all.find(view => view.messageId === kept) : null;
    if (!record || isOnItsWay(record)) return;
    setQueuedId(record.messageId); setConfirmation(null); setError(null);
    if (record.state === "sent") setDelivered(true);
    settleRequest(agentId, key);
  }, [deferred.all, agentId, key]);
  const previewTarget: DeliveryTarget | null = selected ? {
    note: selected, text, plainText: rendered.text, key, ready, delivered, waitingView: waiting ? waitingView : null, preview: true,
  } : null;
  const rowTarget = (item: ComposerNote): DeliveryTarget => {
    const plain = interpolateTemplate(item.body || item.title, {});
    const identityValue = notePromptKey(item, plain.text);
    const readyValue = !plain.missing.length && !plain.tooLong;
    const targetKey = readyValue && agentId ? identityValue : null;
    return {
      note: item, text: noteContext(item, plain.text), plainText: plain.text, key: targetKey, ready: readyValue,
      delivered: targetKey ? deliveredKeys.has(`${agentId}:${targetKey}`) : false,
      waitingView: targetKey ? onItsWay(deferred.all, agentId!, targetKey) : null, preview: false,
    };
  };
  /** `check`: a confirmation the user said yes to, sent again with its text, id and consent. */
  const send = async (target: DeliveryTarget, check?: SendCheck) => {
    const deliveryKey = target.key;
    if (!agentId || !target.ready || !deliveryKey || sending.current || target.delivered || target.waitingView) return;
    sending.current = true; setBusy(true); setBusyKey(deliveryKey); setError(null);
    try {
      let current = check;
      if (!current) {
        // A send of this prompt whose reply was lost goes again under its id (r3-F5).
        const fresh = { ...await checkPromptSend(paseo, agentId, target.text, await capabilities({}), requestId(agentId, deliveryKey)), key: deliveryKey };
        if (fresh.plan.kind === "unavailable") { setConfirmation(null); setError(fresh.plan.note ?? t("composer.agentUnavailable")); return; }
        if (fresh.plan.kind === "confirm") { if (!target.preview) choose(target.note); setConfirmation(fresh); return; }
        current = { ...fresh, consent: null };
      }
      // The server plans again from the agent as it is, and sends only while the consent still covers that. A request
      // of this prompt whose reply was lost (a queueing tried after this confirmation was shown, say) is the one to ask
      // about: its id goes instead of the confirmation's, so nothing goes out under a second id (review r4-F2).
      const sendKey = current.key ?? deliveryKey;
      const kept = unansweredId(agentId, sendKey);
      const sent = kept ? { ...current, messageId: kept } : current;
      const what = t("composer.prompt");
      // The kit RPC caps this optional noun at 10 code units. Longer translations use its localized "message" default.
      const result = await deferred.send({ text: sent.text, messageId: sent.messageId, key: sendKey, source: promptSource(target.note.title), ...(what.length <= SEND_NOUN_LIMIT ? { what } : {}), consent: sent.consent }).catch((error: unknown) => {
        rememberUnanswered(agentId, sendKey, sent.messageId);
        throw error;
      });
      settleRequest(agentId, sendKey);
      if (result.status === "confirm") { if (!target.preview) choose(target.note); setConfirmation(serverCheck(sent, result)); return; }
      setConfirmation(null);
      if ("message" in result) { setError(result.message); return; }
      if (target.preview) {
        setQueuedId(result.view.messageId);
        if (result.status === "sent") { setDelivered(true); toast.show(t("composer.sent"), { variant: "success" }); onClose?.(); }
        else if (result.view.messageId !== sent.messageId) toast.show(t("composer.promptState", { state: onItsWayLabel(result.view) }), { variant: "success" });
        else if (result.status === "sending") toast.show(t("composer.sendingAbove"), { variant: "success" });
      } else {
        if (result.status === "sent") { setDeliveredKeys(previous => new Set(previous).add(`${agentId}:${sendKey}`)); toast.show(t("composer.sent"), { variant: "success" }); }
        else if (result.view.messageId !== sent.messageId) toast.show(t("composer.promptState", { state: onItsWayLabel(result.view) }), { variant: "success" });
        else if (result.status === "sending") toast.show(t("composer.sendingAbove"), { variant: "success" });
      }
      // Held (failed, or no answer from the agent): its row says what happened, with 仍然发送 and 取消.
    } catch (error) {
      setConfirmation(null); setError(t("composer.sendFailed", { error: errorMessage(error), help: t("composer.sendUnanswered") }));
    }
    finally { sending.current = false; setBusy(false); setBusyKey(null); }
  };
  // Waiting interrupts nothing, so it needs no second tap. A new id (or the id of a send or queueing of this prompt whose
  // reply was lost, r3-F5), and the prompt's key: the copy already on its way (from any picker or device) answers
  // instead of a second one.
  const defer = async (target: DeliveryTarget) => {
    const deliveryKey = target.key;
    if (!agentId || !target.ready || !deliveryKey || sending.current || target.delivered || target.waitingView) return;
    sending.current = true; setBusy(true); setBusyKey(deliveryKey); setError(null);
    const messageId = requestId(agentId, deliveryKey);
    try {
      const view = await deferred.enqueue({ text: target.text, messageId, key: deliveryKey, source: promptSource(target.note.title) }).catch((error: unknown) => {
        rememberUnanswered(agentId, deliveryKey, messageId);
        throw error;
      });
      settleRequest(agentId, deliveryKey);
      setConfirmation(null);
      if (target.preview) setQueuedId(view.messageId);
      toast.show(view.messageId !== messageId ? t("composer.promptState", { state: onItsWayLabel(view) }) : view.state === "sent" ? t("composer.sent") : t("composer.queued"), { variant: "success" });
    } catch (error) {
      // The confirmation still shown is now for this queueing's message: 中断并发送 asks about it, never under the id the
      // confirmation was made with (review r4-F2).
      setConfirmation(previous => previous ? { ...previous, messageId } : previous);
      setError(t("composer.queueFailed", { error: errorMessage(error) }));
    }
    finally { sending.current = false; setBusy(false); setBusyKey(null); }
  };
  const copyValue = async (value: string) => {
    try { await copyText(value); toast.show(t("composer.copied"), { variant: "success" }); }
    catch (error) { setError(errorMessage(error)); }
  };
  const copy = () => copyValue(rendered.text);
  const fillDraft = async (mode?: "replace" | "append") => {
    const previous = draft?.read();
    if (previous == null) { setDraftLost(true); setInsertChoice(null); await copy(); return; }
    if (!mode && previous) { setInsertChoice(previous); return; }
    const receipt = draft!.fill(rendered.text, insertChoice ?? previous, mode ?? "replace");
    setInsertChoice(null);
    if (!receipt) { setError(t("composer.draftChanged")); return; }
    setUndo(receipt); setError(null); toast.show(t("composer.filled"), { variant: "success" });
  };
  const undoFill = () => {
    if (!undo?.undo()) setError(t("composer.undoConflict"));
    else { setError(null); toast.show(t("composer.undone"), { variant: "success" }); }
    setUndo(null);
  };
  const choose = (item: ComposerNote | null) => {
    setSelected(item); setValues({}); setConfirmation(null); setError(null); setDelivered(false); setInsertChoice(null); setQueuedId(null);
  };
  return <View testID="prompt-picker" style={{
    width: desktopPopover ? desktopPopover.width : "100%",
    maxWidth: desktopPopover ? "100%" : 640,
    minWidth: 0,
    ...(desktopPopover ? { maxHeight: desktopPopover.maxHeight } : { flexGrow: 1, flexShrink: 1, minHeight: 0, maxHeight: "100%" }),
    gap: space.sm,
    padding: layout.compact ? space.sm : space.md,
    backgroundColor: theme.colors.surface0,
  }}>
    <View style={{ flexDirection: "row", flexShrink: 0, alignItems: "center", gap: space.sm, minHeight: 28 }}>
      {selected ? <Button theme={theme} label={t("composer.chooseAgain")} icon="ArrowLeft" size="sm" disabled={busy} onPress={() => choose(null)} /> : <Badge theme={theme} label={t("composer.libraryTitle")} tone="violet" icon="Terminal" />}
      {selected ? <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, color: theme.colors.foreground, fontSize: fontSize.body, fontWeight: "600" }}>{selected.title}</Text> : null}
    </View>
    <ScrollView key={`${selected?.id ?? "list"}:${confirmation ? "confirm" : "preview"}:${error ?? ""}`} testID="prompt-picker-scroll" keyboardShouldPersistTaps="handled" nestedScrollEnabled
      style={{ flexGrow: 1, flexShrink: 1, minHeight: 0, ...(desktopPopover ? { maxHeight: desktopPopover.scrollMaxHeight } : {}) }}
      contentContainerStyle={{ gap: space.md, paddingBottom: space.xs }}>
      {error ? <Banner theme={theme} tone="danger" message={error} /> : null}
      {delivered ? <Banner theme={theme} tone="success" message={t("composer.sentNotice")} /> : null}
      {waiting && waitingView?.state === "held" ? <Banner theme={theme} tone="orange" icon="CircleHelp" message={t("composer.heldNotice")} /> : null}
      {uncertain && !error ? <Banner theme={theme} tone="warning" message={t("composer.uncertain")} /> : null}
      <DeferredList theme={theme} queue={deferred} />
      {!selected ? <>
        <SearchField theme={theme} value={query} onChangeText={value => setQuery(value.slice(0, 300))} placeholder={t("composer.searchPlaceholder")} accessibilityLabel={t("composer.searchLabel")} grow={false} />
        {library.isPending && !library.data ? <ActivityIndicator color={hue(theme, "blue")} /> : null}
        {library.isError ? <Banner theme={theme} tone="danger" message={errorMessage(library.error)} action={{ label: t("composer.retry"), onPress: () => void library.refetch() }} /> : null}
        {!!library.data?.unavailable && <Banner theme={theme} tone="warning" message={t("composer.unavailableBoards", { count: library.data.unavailable })} />}
        {library.data?.items.map(item => {
          const variableCount = templateVariables(item.body || item.title).length;
          const quick = variableCount === 0 ? rowTarget(item) : null;
          const quickWaiting = quick?.waitingView ?? null;
          return <View key={`${item.projectId}:${item.id}`} style={{ flexDirection: "row", alignItems: "stretch", borderWidth: 1, borderColor: toneColor(theme, "violet", "line"), borderRadius: radius.md, backgroundColor: theme.colors.surface1, overflow: "hidden" }}>
            <Pressable accessibilityRole="button" accessibilityLabel={t("composer.choosePrompt", { title: item.title })} onPress={() => choose(item)} style={({ pressed }) => ({ flex: 1, minWidth: 0, padding: space.md, gap: space.xs, backgroundColor: pressed ? toneColor(theme, "violet", "soft") : "transparent" })}>
              <Text style={{ color: theme.colors.foreground, fontSize: fontSize.body, fontWeight: "600" }}>{item.title}</Text>
              <Text numberOfLines={2} style={{ color: theme.colors.foregroundMuted, fontSize: fontSize.small, lineHeight: 19 }}>{item.body}</Text>
              <Text style={{ color: hue(theme, "violet", "text"), fontSize: fontSize.meta }}>{variableCount ? t("composer.projectVariables", { project: item.projectName, count: variableCount }) : item.projectName}</Text>
            </Pressable>
            {quick ? <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs, paddingHorizontal: space.sm }}>
              <Button theme={theme} label={t("composer.copyShort")} accessibilityLabel={t("composer.copy")} icon="Copy" size="sm" disabled={busy} onPress={() => void copyValue(quick.plainText)} />
              {agentId ? quickWaiting
                ? <Button theme={theme} label={waitingLabel(quickWaiting.state)} accessibilityLabel={waitingLabel(quickWaiting.state)} icon={quickWaiting.state === "sending" ? "Send" : "Hourglass"} tone="warning" size="sm" disabled onPress={() => undefined} />
                : <Button theme={theme} label={t("composer.sendAgentShort")} accessibilityLabel={t("composer.sendAgent")} icon="Send" tone="info" size="sm" disabled={!quick.ready || quick.delivered || busy} busy={busy && busyKey === quick.key} onPress={() => void send(rowTarget(item))} /> : null}
            </View> : null}
          </View>;
        })}
        {library.data?.items.length === 0 ? <EmptyState theme={theme} tone="violet" icon="Terminal" title={t("composer.emptyTitle")} message={t("composer.emptyMessage")} /> : null}
        {library.data?.truncated ? <Text style={{ color: theme.colors.foregroundMuted }}>{t("composer.truncated")}</Text> : null}
      </> : <>
        {confirmation && !waiting ? <Banner theme={theme} tone="warning" message={confirmation.plan.confirm ?? t("composer.confirmSend")} /> : null}
        {confirmation?.offer && !waiting ? <Text style={{ color: theme.colors.foregroundMuted, fontSize: fontSize.meta, lineHeight: 18 }}>{t("composer.offerDescription", { label: confirmation.offer.label, note: confirmation.offer.note })}</Text> : null}
        {insertChoice !== null ? <Banner theme={theme} tone="warning" message={t("composer.draftChoice")} /> : null}
        {!confirmation && variables.map(name => <TextField key={name} theme={theme} label={t("composer.variable", { name })} value={values[name] ?? ""} editable={!busy} maxLength={32000} onChangeText={value => { setValues(current => ({ ...current, [name]: value })); setConfirmation(null); setDelivered(false); setQueuedId(null); }} placeholder={t("composer.variablePlaceholder", { name })} />)}
        <View style={{ padding: space.md, borderRadius: radius.md, backgroundColor: toneColor(theme, "violet", "soft"), gap: space.sm }}>
          <Text selectable style={{ color: theme.colors.foreground, fontSize: fontSize.body, lineHeight: 22 }}>{rendered.text}</Text>
        </View>
        {rendered.tooLong ? <Banner theme={theme} tone="danger" message={t("composer.tooLong")} /> : null}
      </>}
    </ScrollView>
    {selected ? <View testID="prompt-picker-actions" style={{ flexDirection: "row", flexShrink: 0, flexWrap: "wrap", alignItems: "center", gap: space.sm, paddingTop: space.xs, borderTopWidth: 1, borderTopColor: theme.colors.border }}>
      {insertChoice !== null ? <>
          <Button theme={theme} grow label={t("composer.cancelInsert")} onPress={() => setInsertChoice(null)} />
          <Button theme={theme} grow label={t("composer.replaceDraft")} tone="warning" onPress={() => void fillDraft("replace")} />
          <Button theme={theme} grow label={t("composer.appendDraft")} tone="info" onPress={() => void fillDraft("append")} />
      </> : confirmation && !waiting ? <>
          <Button theme={theme} grow label={confirmation.plan.label} tone="warning" busy={busy} disabled={!ready} onPress={() => { if (previewTarget) void send(previewTarget, confirmation); }} />
          {confirmation.offer ? <Button theme={theme} grow label={confirmation.offer.label} icon="Clock3" tone="info" disabled={busy || !ready} onPress={() => { if (previewTarget) void defer(previewTarget); }} /> : null}
          <Button theme={theme} grow label={t("composer.cancelSend")} disabled={busy} onPress={() => setConfirmation(null)} />
      </> : <>
        <Button theme={theme} grow label={layout.compact ? t("composer.copyShort") : t("composer.copy")} accessibilityLabel={t("composer.copy")} icon="Copy" variant="primary" disabled={!ready || busy} onPress={() => void copy()} />
        {draft ? <Button theme={theme} grow label={t("composer.fillDraft")} icon="TextCursorInput" tone="violet" disabled={!ready || busy} onPress={() => void fillDraft()} /> : null}
        {undo ? <Button theme={theme} grow label={t("composer.undoFill")} icon="Undo2" disabled={busy} onPress={undoFill} /> : null}
        {agentId && waiting ? <Button theme={theme} grow label={waitingLabel(waitingView!.state)} accessibilityLabel={waitingLabel(waitingView!.state)} icon={waitingView!.state === "sending" ? "Send" : "Hourglass"} tone="warning" disabled onPress={() => undefined} /> : agentId ? <Button theme={theme} grow label={layout.compact ? t("composer.sendAgentShort") : t("composer.sendAgent")} accessibilityLabel={t("composer.sendAgent")} icon="Send" tone="info" disabled={!ready || delivered} busy={busy} onPress={() => { if (previewTarget) void send(previewTarget); }} /> : null}
      </>}
    </View> : null}
  </View>;
}

/** The disabled stand-in for 发送 while this prompt is on its way. */
function waitingLabel(state: string) { return state === "held" ? t("composer.held") : state === "sending" ? t("composer.sending") : t("composer.waiting"); }

export function PromptPopover(props: PluginButtonContentProps & { quick?: Pick<QuickEntry, "projectId" | "itemId"> }) {
  const agentId = props.context === "agent" ? props.agentId : undefined;
  if (props.quick) return <QuickFill {...props} quick={props.quick} agentId={agentId} onClose={props.close} presentation="popover" />;
  return <PromptPicker {...props} presentation="popover" agentId={agentId} onClose={props.close} />;
}

/**
 * A quick prompt with {{variables}}: the picker opened on it, so the user fills them in and sends as usual. In its pill's
 * popover, or on the prompts screen when the 「一键 N」 menu opened it (`params.projectId` and `params.itemId`).
 */
function QuickFill(props: PluginSurfaceProps & { quick: Pick<QuickEntry, "projectId" | "itemId">; agentId?: string; onClose?: () => void; presentation: "screen" | "popover" }) {
  const { theme, host, quick, presentation, layout } = props, load = useRpc(quickNoteRpc);
  const desktopPopover = useDesktopPopoverBounds(presentation === "popover" && !layout.compact);
  const note = useQuery({ queryKey: ["project-notes", "quick-note", host.id, currentLanguage(), quick.projectId, quick.itemId], queryFn: () => load({ projectId: quick.projectId, itemId: quick.itemId }), staleTime: 0, refetchOnWindowFocus: false, retry: false });
  if (note.data) return <PromptPicker key={note.data.id} {...props} initialNote={note.data} />;
  return <View testID="quick-fill" style={{
    width: desktopPopover ? desktopPopover.width : "100%",
    maxWidth: desktopPopover ? "100%" : presentation === "popover" ? 640 : undefined,
    ...(desktopPopover ? { minHeight: 160, maxHeight: desktopPopover.maxHeight } : { flexGrow: 1, flexShrink: 1, minHeight: 0, maxHeight: "100%" }),
    alignItems: "center", justifyContent: "center", gap: space.sm, padding: space.lg, backgroundColor: theme.colors.surface0,
  }}>
    {note.isPending ? <ActivityIndicator color={hue(theme, "violet")} />
      : <Banner theme={theme} tone={note.isError ? "danger" : "warning"} message={note.isError ? errorMessage(note.error) : t("composer.quickGone")} />}
  </View>;
}
export function PromptScreen(props: PluginScreenProps) {
  const { agentId, query, projectId, itemId } = props.params ?? {};
  if (projectId && itemId) return <QuickFill key={`${agentId ?? ""}:${projectId}:${itemId}`} {...props} quick={{ projectId, itemId }} agentId={agentId} presentation="screen" />;
  return <PromptPicker key={`${agentId ?? ""}:${query ?? ""}`} {...props} agentId={agentId} initialQuery={query ?? ""} />;
}
