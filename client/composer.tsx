import { currentLanguage } from "../shared/i18n";
import { t } from "../shared/text";
import { usePaseo, useRpc, type PluginButtonContentProps, type PluginScreenProps, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { Icon, ScrollView, copyText, useToast } from "@getpaseo/plugin/client/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ActivityIndicator, Platform, Pressable, StyleSheet, Text, View, useWindowDimensions } from "react-native";
import { INBOX_PROJECT_ID } from "../shared/board";
import { composerCapabilitiesRpc, composerSearchRpc, interpolateTemplate, noteContext, templateVariables, type ComposerNote } from "../shared/composer";
import { isOnItsWay, onItsWay, SEND_NOUN_LIMIT, type DeferredView } from "../shared/deferred-rpc";
import { promptsReadRpc, promptsWriteRpc, type PromptFields, type PromptItem, type PromptsFile } from "../shared/prompts";
import { QUICK_LIMIT, quickEntries, quickSettingsRpc, type QuickEntry } from "../shared/quick";
import { quickNoteRpc } from "../shared/quick-settings";
import {
  Badge, Banner, Button, Chip, EmptyState, IconButton, SearchField, Spacer, TextField, VirtualFlatList,
  cardElevation, errorMessage, fontSize, hairline, hoverable, hue, iconSize, radius, space, toneColor, type Tone,
} from "./kit";
import { keyboardAvoidingComponent } from "./platform/overlay-portal";
import { readPromptCache, writePromptCache } from "./composer-cache";
import { checkPromptSend, promptSource, serverCheck, type SendCheck } from "./composer-send";
import { DeferredList, useDeferredQueue } from "./deferred";
import { onItsWayLabel, notePromptKey, promptRecord, rememberUnanswered, requestId, settleRequest, unansweredId } from "./deferred-state";
import { queryKeys } from "./queries/keys";
import { useComposerDraft, type ComposerUndo } from "./web";
import type { QuickStore } from "./quick-store";

const formatComposerError = (error: unknown) => errorMessage(error, t("composer.operationFailed")).slice(0, 500);
let promptReqSeq = 0;
const nextPromptRequestId = () => `prompt-${Date.now().toString(36)}-${(++promptReqSeq).toString(36)}-${Math.random().toString(36).slice(2, 10)}`;

const promptToComposerNote = (item: PromptItem): ComposerNote => ({
  id: item.id, projectId: INBOX_PROJECT_ID, projectName: t("composer.globalBadge"), kind: "prompt",
  title: item.title, body: item.body, status: "todo", priority: "normal", pinned: item.pinned,
  tags: item.tags, revision: item.revision, createdAt: item.createdAt, updatedAt: item.updatedAt, deletedAt: item.deletedAt,
});

const composerNoteToPromptItem = (item: ComposerNote): PromptItem => ({
  id: item.id, title: item.title, body: item.body, tags: item.tags ?? [], pinned: Boolean(item.pinned),
  revision: item.revision, createdAt: item.createdAt, updatedAt: item.updatedAt, deletedAt: item.deletedAt,
});

const sortPrompts = (items: readonly PromptItem[]) =>
  [...items].sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id));

function parseTagsInput(raw: string): string[] {
  const seen = new Set<string>(), out: string[] = [];
  for (const part of raw.split(/[,，\n]/)) {
    const clean = part.trim().slice(0, 24);
    if (!clean || seen.has(clean)) continue;
    seen.add(clean); out.push(clean);
    if (out.length >= 12) break;
  }
  return out;
}

function useDesktopPopoverBounds(enabled: boolean) {
  const { width, height } = useWindowDimensions();
  if (!enabled) return null;
  const maxHeight = Math.max(220, Math.min(440, Math.round(height * 0.72) - 80));
  return { width: Math.min(460, Math.max(320, width - 32)), maxHeight, scrollMaxHeight: Math.max(140, maxHeight - 88) };
}

type DeliveryTarget = { note: ComposerNote; text: string; plainText: string; key: string | null; ready: boolean; delivered: boolean; waitingView: DeferredView | null; preview: boolean };
interface PromptDraft { id: string | null; expectedRevision?: number; title: string; body: string; tagsText: string; pinned: boolean }
type PromptLibraryPayload = { source: "store" | "legacy"; items: ComposerNote[]; promptsById: Map<string, PromptItem>; truncated: boolean; unavailable: number };
interface CachedPromptMeta { variableCount: number; plainText: string; text: string; identity: string; ready: boolean }

const promptMetaCache = new WeakMap<ComposerNote, { lang: string; meta: CachedPromptMeta }>();
function getPromptMeta(item: ComposerNote, lang: string): CachedPromptMeta {
  const cached = promptMetaCache.get(item);
  if (cached && cached.lang === lang) return cached.meta;
  const source = item.body || item.title;
  const variableCount = templateVariables(source).length;
  const plain = variableCount === 0 ? interpolateTemplate(source, {}) : { text: "", missing: ["_"], tooLong: false };
  const ready = variableCount === 0 && !plain.missing.length && !plain.tooLong;
  const meta: CachedPromptMeta = { variableCount, plainText: plain.text, text: ready ? noteContext(item, plain.text) : "", identity: ready ? notePromptKey(item, plain.text) : "", ready };
  promptMetaCache.set(item, { lang, meta });
  return meta;
}

const promptKeyExtractor = (item: ComposerNote) => `${item.projectId}:${item.id}`;
const touch = StyleSheet.create({ through: { pointerEvents: "box-none" }, ignore: { pointerEvents: "none" } });
const waitingLabel = (state: string) => t(state === "held" ? "composer.held" : state === "sending" ? "composer.sending" : "composer.waiting");

export function PromptPicker({
  theme, host, layout, agentId, initialQuery = "", initialNote = null, onClose,
  presentation = "screen", manageable, quickStore, onPromptCountChange,
}: PluginSurfaceProps & {
  agentId?: string; initialQuery?: string; initialNote?: ComposerNote | null; onClose?: () => void;
  presentation?: "screen" | "popover"; manageable?: boolean; quickStore?: QuickStore; onPromptCountChange?: (count: number) => void;
}) {
  const paseo = usePaseo();
  const readPrompts = useRpc(promptsReadRpc);
  const writePrompts = useRpc(promptsWriteRpc);
  const legacySearch = useRpc(composerSearchRpc);
  const capabilities = useRpc(composerCapabilitiesRpc);
  const readQuickSettings = useRpc(quickSettingsRpc.read);
  const writeQuickSettings = useRpc(quickSettingsRpc.write);
  const queryClient = useQueryClient();
  const toast = useToast();

  const canManage = manageable ?? (presentation === "screen");
  const compact = layout.compact;
  const desktopPopover = useDesktopPopoverBounds(presentation === "popover" && !compact);
  const [query, setQuery] = useState(initialQuery);
  const [searchQuery, setSearchQuery] = useState(initialQuery);
  const [activeTag, setActiveTag] = useState<string | null>(null);
  const [selected, setSelected] = useState<ComposerNote | null>(initialNote);
  const [values, setValues] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [mutatingPrompt, setMutatingPrompt] = useState(false);
  const [draftEditor, setDraftEditor] = useState<PromptDraft | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<PromptItem | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [confirmation, setConfirmation] = useState<SendCheck | null>(null);
  const sending = useRef(false);
  const [delivered, setDelivered] = useState(false);
  const [deliveredKeys, setDeliveredKeys] = useState<ReadonlySet<string>>(() => new Set());
  const resolvedDraft = useComposerDraft(agentId);
  const [draftLost, setDraftLost] = useState(false);
  useEffect(() => { setDraftLost(false); }, [resolvedDraft]);
  const draft = draftLost ? null : resolvedDraft;
  const [insertChoice, setInsertChoice] = useState<string | null>(null);
  const [undo, setUndo] = useState<ComposerUndo | null>(null);

  const deferred = useDeferredQueue(host.id, agentId);
  const [queuedId, setQueuedId] = useState<string | null>(null);
  const queued = queuedId ? deferred.all.find(v => v.messageId === queuedId) ?? null : null;
  useEffect(() => {
    if (query === searchQuery) return;
    if (!query.trim()) { setSearchQuery(query); return; }
    const timer = setTimeout(() => setSearchQuery(query), 150);
    return () => clearTimeout(timer);
  }, [query, searchQuery]);

  const language = currentLanguage();
  const cachedAll = readPromptCache(host.id, language);
  const warmPayload = useMemo<PromptLibraryPayload | undefined>(() => {
    if (!cachedAll) return undefined;
    const source: PromptLibraryPayload["source"] = cachedAll.truncated ? "legacy" : "store";
    return {
      source, items: cachedAll.items, truncated: cachedAll.truncated, unavailable: cachedAll.unavailable,
      promptsById: source === "store" ? new Map(cachedAll.items.map(i => [i.id, composerNoteToPromptItem(i)])) : new Map(),
    };
  }, [cachedAll]);

  const library = useQuery<PromptLibraryPayload>({
    queryKey: ["notes-composer", host.id, language],
    queryFn: async () => {
      try {
        const file: PromptsFile = await readPrompts({ includeDeleted: false });
        const active = sortPrompts(file.prompts.filter(e => e.deletedAt === null));
        const allNotes = active.map(promptToComposerNote);
        writePromptCache(language, { items: allNotes, truncated: false, unavailable: 0 }, host.id);
        quickStore?.adoptPrompts?.(file.prompts);
        onPromptCountChange?.(active.length);
        return { source: "store", items: allNotes, promptsById: new Map(active.map(e => [e.id, e])), truncated: false, unavailable: 0 };
      } catch (storeErr) {
        if (typeof legacySearch === "function") {
          const result = await legacySearch({ query: "", promptsOnly: true });
          writePromptCache(language, result, host.id);
          return { source: "legacy", items: result.items, promptsById: new Map(), truncated: result.truncated, unavailable: result.unavailable };
        }
        throw storeErr;
      }
    },
    ...(warmPayload ? { initialData: warmPayload, initialDataUpdatedAt: 0 } : {}),
    staleTime: 30_000, gcTime: 10 * 60_000, refetchOnWindowFocus: false, retry: false,
  });

  const needsTruncatedServerSearch = library.data?.source === "legacy" && library.data.truncated && searchQuery.trim().length > 0 && typeof legacySearch === "function";
  const serverSearch = useQuery<PromptLibraryPayload>({
    queryKey: ["notes-composer", host.id, language, "search", searchQuery],
    enabled: needsTruncatedServerSearch,
    queryFn: async () => {
      const result = await legacySearch({ query: searchQuery, promptsOnly: true });
      return { source: "legacy", items: result.items, promptsById: new Map(), truncated: result.truncated, unavailable: result.unavailable };
    },
    staleTime: 30_000, gcTime: 10 * 60_000, refetchOnWindowFocus: false, retry: false,
  });

  const availableTags = useMemo(() => {
    const source = needsTruncatedServerSearch
      ? (serverSearch.data?.items ?? library.data?.items ?? [])
      : (library.data?.items ?? []);
    const seen = new Set<string>();
    for (const item of source) {
      for (const raw of item.tags ?? []) {
        const clean = raw.trim();
        if (clean) seen.add(clean);
      }
    }
    return Array.from(seen).sort((a, b) => a.localeCompare(b, language));
  }, [needsTruncatedServerSearch, serverSearch.data?.items, library.data?.items, language]);

  useEffect(() => {
    if (activeTag && !availableTags.includes(activeTag)) {
      setActiveTag(null);
    }
  }, [activeTag, availableTags]);

  const toggleTagFilter = useCallback((tag: string) => {
    setActiveTag(current => (current === tag ? null : tag));
  }, []);

  const activeItems = useMemo(() => {
    const base = needsTruncatedServerSearch
      ? (serverSearch.data?.items ?? [])
      : (() => {
          const list = library.data?.items ?? [];
          const needle = searchQuery.trim().toLocaleLowerCase();
          return needle ? list.filter(i => `${i.title}\n${i.body}\n${(i.tags ?? []).join(" ")}\n${i.projectName}`.toLocaleLowerCase().includes(needle)) : list;
        })();
    if (!activeTag) return base;
    return base.filter(i => (i.tags ?? []).some(tag => tag.trim() === activeTag));
  }, [needsTruncatedServerSearch, serverSearch.data?.items, library.data?.items, searchQuery, activeTag]);

  const activePayload = needsTruncatedServerSearch ? (serverSearch.data ?? library.data) : library.data;
  const activePending = needsTruncatedServerSearch ? serverSearch.isPending && !serverSearch.data : library.isPending && !library.data;
  const activeError = needsTruncatedServerSearch && serverSearch.isError ? serverSearch.error : library.isError ? library.error : null;
  const refetchActive = needsTruncatedServerSearch ? () => void serverSearch.refetch() : () => void library.refetch();

  const quickQuery = useQuery({
    queryKey: ["notes-composer-quick", host.id],
    enabled: canManage && typeof readQuickSettings === "function",
    retry: false, staleTime: 15_000, refetchOnWindowFocus: false,
    queryFn: () => readQuickSettings({}).then(r => ({ revision: r.revision, entries: r.status === "ready" ? quickEntries(r.values) : [] })).catch(() => null),
  });
  const quickEntriesList = quickQuery.data?.entries ?? quickStore?.entries() ?? [];
  const quickItemIds = useMemo(() => new Set(quickEntriesList.filter(e => !e.hidden).map(e => e.itemId)), [quickEntriesList]);

  const syncAfterStoreWrite = useCallback((file: PromptsFile) => {
    const active = sortPrompts(file.prompts.filter(e => e.deletedAt === null));
    writePromptCache(language, { items: active.map(promptToComposerNote), truncated: false, unavailable: 0 }, host.id);
    quickStore?.adoptPrompts?.(file.prompts);
    onPromptCountChange?.(active.length);
    void queryClient.invalidateQueries({ queryKey: ["notes-composer", host.id] });
    void queryClient.invalidateQueries({ queryKey: queryKeys.prompts(host.id) });
  }, [host.id, language, onPromptCountChange, queryClient, quickStore]);

  const runPromptMutation = useCallback(async (work: () => Promise<void>) => {
    if (mutatingPrompt) return;
    setMutatingPrompt(true); setError(null);
    try { await work(); }
    catch (failure) { setError(formatComposerError(failure)); }
    finally { setMutatingPrompt(false); }
  }, [mutatingPrompt]);

  const writePromptOp = useCallback(async (operation: Parameters<typeof writePrompts>[0]["operation"]) => {
    const result = await writePrompts({ requestId: nextPromptRequestId(), operation });
    syncAfterStoreWrite(result.file);
    return result;
  }, [syncAfterStoreWrite, writePrompts]);

  const toggleQuickPrompt = useCallback((prompt: PromptItem) => {
    if (typeof readQuickSettings !== "function" || typeof writeQuickSettings !== "function") return;
    void runPromptMutation(async () => {
      const current = await readQuickSettings({});
      const entries = current.status === "ready" ? quickEntries(current.values) : [];
      const exists = entries.some(e => e.itemId === prompt.id);
      if (!exists && entries.length >= QUICK_LIMIT) throw new Error(t("quick.full", { count: QUICK_LIMIT }));
      const next: QuickEntry[] = exists ? entries.filter(e => e.itemId !== prompt.id) : [
        ...entries,
        { projectId: INBOX_PROJECT_ID, itemId: prompt.id, label: prompt.title, template: templateVariables(prompt.body || prompt.title).length > 0, hidden: false, revision: prompt.revision },
      ];
      const saved = await writeQuickSettings({ revision: current.revision, values: { prompts: next } });
      if (saved.status === "saved") {
        quickStore?.adopt(saved.values, saved.revision);
        void queryClient.invalidateQueries({ queryKey: ["notes-composer-quick", host.id] });
        toast.show(t(exists ? "board.quickRemoved" : "composer.quickToggleOn"), { variant: "success" });
      } else setError(saved.status === "invalid" ? t("quick.invalid", { error: saved.error.slice(0, 300) }) : t("quick.conflict"));
    });
  }, [host.id, queryClient, quickStore, readQuickSettings, runPromptMutation, toast, writeQuickSettings]);

  const openEditorFor = useCallback((prompt: PromptItem | null) => {
    setError(null); setConfirmDelete(null);
    setDraftEditor(prompt
      ? { id: prompt.id, expectedRevision: prompt.revision, title: prompt.title, body: prompt.body, tagsText: prompt.tags.join(", "), pinned: prompt.pinned }
      : { id: null, title: "", body: "", tagsText: "", pinned: false });
  }, []);

  const savePromptDraft = () => {
    if (!draftEditor || typeof writePrompts !== "function") return;
    const title = draftEditor.title.trim();
    if (!title) { setError(t("schema.titleRequired")); return; }
    const fields: PromptFields = { title: title.slice(0, 160), body: draftEditor.body.slice(0, 32000), tags: parseTagsInput(draftEditor.tagsText), pinned: draftEditor.pinned };
    void runPromptMutation(async () => {
      const res = await writePromptOp(draftEditor.id ? { type: "update", id: draftEditor.id, expectedRevision: draftEditor.expectedRevision, fields } : { type: "create", fields });
      const updated = res.file.prompts.find(e => e.id === res.promptId && e.deletedAt === null) ?? null;
      setDraftEditor(null);
      if (selected && updated && selected.id === updated.id) setSelected(promptToComposerNote(updated));
      toast.show(t(draftEditor.id ? "composer.promptUpdated" : "composer.promptCreated"), { variant: "success" });
    });
  };

  const togglePinPrompt = useCallback((prompt: PromptItem) => {
    if (typeof writePrompts !== "function") return;
    void runPromptMutation(async () => {
      const res = await writePromptOp({ type: "update", id: prompt.id, expectedRevision: prompt.revision, fields: { pinned: !prompt.pinned } });
      const updated = res.file.prompts.find(e => e.id === prompt.id && e.deletedAt === null);
      if (selected && updated && selected.id === updated.id) setSelected(promptToComposerNote(updated));
      toast.show(t("composer.promptUpdated"), { variant: "success" });
    });
  }, [runPromptMutation, selected, toast, writePromptOp, writePrompts]);

  const executeDeletePrompt = (prompt: PromptItem) => {
    if (typeof writePrompts !== "function") return;
    void runPromptMutation(async () => {
      await writePromptOp({ type: "delete", id: prompt.id, expectedRevision: prompt.revision });
      setConfirmDelete(null);
      if (selected?.id === prompt.id) setSelected(null);
      toast.show(t("composer.promptDeleted"), { variant: "success" });
    });
  };

  const storeEditable = canManage && library.data?.source !== "legacy" && typeof writePrompts === "function";
  const selectedPromptRecord = selected ? library.data?.promptsById.get(selected.id) ?? null : null;

  const template = selected ? selected.body || selected.title : "";
  const variables = useMemo(() => templateVariables(template), [template]);
  const rendered = useMemo(() => interpolateTemplate(template, values), [template, values]);
  const ready = !!selected && !rendered.missing.length && !rendered.tooLong;
  const text = selected ? noteContext(selected, rendered.text) : "";
  const identity = selected ? notePromptKey(selected, rendered.text) : null;
  useEffect(() => {
    if (!queued || !selected || queued.key !== identity) return;
    if (queued.state === "sent") setDelivered(true);
    else if (queued.state === "canceled" || queued.state === "discarded" || queued.state === "expired") setQueuedId(null);
  }, [queued?.state, identity]);

  const key = ready && agentId ? identity : null;
  const waitingView = key ? onItsWay(deferred.all, agentId!, key) : null;
  const uncertain = !waitingView && !!key && promptRecord(deferred.all, agentId!, key)?.state === "maybe-sent";
  const waiting = !!waitingView && !delivered;

  useEffect(() => {
    if (!agentId || !key) return;
    const kept = unansweredId(agentId, key);
    const record = kept ? deferred.all.find(v => v.messageId === kept) : null;
    if (!record || isOnItsWay(record)) return;
    setQueuedId(record.messageId); setConfirmation(null); setError(null);
    if (record.state === "sent") setDelivered(true);
    settleRequest(agentId, key);
  }, [deferred.all, agentId, key]);

  const previewTarget: DeliveryTarget | null = selected ? {
    note: selected, text, plainText: rendered.text, key, ready, delivered, waitingView: waiting ? waitingView : null, preview: true,
  } : null;

  const waitingByKey = useMemo(() => {
    const map = new Map<string, DeferredView>();
    if (!agentId) return map;
    for (const v of deferred.all) if (v.agentId === agentId && v.key && isOnItsWay(v) && !map.has(v.key)) map.set(v.key, v);
    return map;
  }, [deferred.all, agentId]);

  const rowMetaAndTarget = useCallback((item: ComposerNote): { variableCount: number; quick: DeliveryTarget | null } => {
    const meta = getPromptMeta(item, language);
    if (meta.variableCount > 0) return { variableCount: meta.variableCount, quick: null };
    const targetKey = meta.ready && agentId ? meta.identity : null;
    return {
      variableCount: 0,
      quick: {
        note: item, text: meta.text, plainText: meta.plainText, key: targetKey, ready: meta.ready,
        delivered: targetKey ? deliveredKeys.has(`${agentId}:${targetKey}`) : false,
        waitingView: targetKey ? (waitingByKey.get(targetKey) ?? null) : null, preview: false,
      },
    };
  }, [agentId, deliveredKeys, language, waitingByKey]);

  const choose = useCallback((item: ComposerNote | null) => {
    setSelected(item); setValues({}); setConfirmation(null); setError(null); setDelivered(false); setInsertChoice(null); setQueuedId(null); setConfirmDelete(null);
  }, []);

  const send = useCallback(async (target: DeliveryTarget, check?: SendCheck) => {
    const deliveryKey = target.key;
    if (!agentId || !target.ready || !deliveryKey || sending.current || target.delivered || target.waitingView) return;
    sending.current = true; setBusy(true); setBusyKey(deliveryKey); setError(null);
    try {
      let current = check;
      if (!current) {
        const fresh = { ...await checkPromptSend(paseo, agentId, target.text, await capabilities({}), requestId(agentId, deliveryKey)), key: deliveryKey };
        if (fresh.plan.kind === "unavailable") { setConfirmation(null); setError(fresh.plan.note ?? t("composer.agentUnavailable")); return; }
        if (fresh.plan.kind === "confirm") { if (!target.preview) choose(target.note); setConfirmation(fresh); return; }
        current = { ...fresh, consent: null };
      }
      const sendKey = current.key ?? deliveryKey;
      const kept = unansweredId(agentId, sendKey);
      const sent = kept ? { ...current, messageId: kept } : current;
      const what = t("composer.prompt");
      const result = await deferred.send({
        text: sent.text, messageId: sent.messageId, key: sendKey, source: promptSource(target.note.title),
        ...(what.length <= SEND_NOUN_LIMIT ? { what } : {}), consent: sent.consent,
      }).catch((err: unknown) => { rememberUnanswered(agentId, sendKey, sent.messageId); throw err; });
      settleRequest(agentId, sendKey);
      if (result.status === "confirm") { if (!target.preview) choose(target.note); setConfirmation(serverCheck(sent, result)); return; }
      setConfirmation(null);
      if ("message" in result) { setError(result.message); return; }
      if (target.preview) setQueuedId(result.view.messageId);
      if (result.status === "sent") {
        if (target.preview) { setDelivered(true); onClose?.(); }
        else setDeliveredKeys(prev => new Set(prev).add(`${agentId}:${sendKey}`));
        toast.show(t("composer.sent"), { variant: "success" });
      } else if (result.view.messageId !== sent.messageId) {
        toast.show(t("composer.promptState", { state: onItsWayLabel(result.view) }), { variant: "success" });
      } else if (result.status === "sending") {
        toast.show(t("composer.sendingAbove"), { variant: "success" });
      }
    } catch (err) {
      setConfirmation(null); setError(t("composer.sendFailed", { error: formatComposerError(err), help: t("composer.sendUnanswered") }));
    } finally { sending.current = false; setBusy(false); setBusyKey(null); }
  }, [agentId, capabilities, choose, deferred, onClose, paseo, toast]);

  const defer = async (target: DeliveryTarget) => {
    const deliveryKey = target.key;
    if (!agentId || !target.ready || !deliveryKey || sending.current || target.delivered || target.waitingView) return;
    sending.current = true; setBusy(true); setBusyKey(deliveryKey); setError(null);
    const messageId = requestId(agentId, deliveryKey);
    try {
      const view = await deferred.enqueue({ text: target.text, messageId, key: deliveryKey, source: promptSource(target.note.title) })
        .catch((err: unknown) => { rememberUnanswered(agentId, deliveryKey, messageId); throw err; });
      settleRequest(agentId, deliveryKey);
      setConfirmation(null);
      if (target.preview) setQueuedId(view.messageId);
      toast.show(view.messageId !== messageId ? t("composer.promptState", { state: onItsWayLabel(view) }) : view.state === "sent" ? t("composer.sent") : t("composer.queued"), { variant: "success" });
    } catch (err) {
      setConfirmation(prev => (prev ? { ...prev, messageId } : prev));
      setError(t("composer.queueFailed", { error: formatComposerError(err) }));
    } finally { sending.current = false; setBusy(false); setBusyKey(null); }
  };

  const copyValue = useCallback(async (value: string) => {
    try { await copyText(value); toast.show(t("composer.copied"), { variant: "success" }); }
    catch (err) { setError(formatComposerError(err)); }
  }, [toast]);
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

  const renderToggleChip = useCallback((icon: string, label: string, selectedFlag: boolean, tone: Tone, onPress: () => void) => (
    <View style={mutatingPrompt ? { opacity: 0.45 } : undefined} accessibilityState={mutatingPrompt ? { disabled: true } : undefined}>
      <Chip theme={theme} icon={icon} compact={compact} label={label} selected={selectedFlag} tone={selectedFlag ? tone : undefined} onPress={mutatingPrompt ? undefined : onPress} />
    </View>
  ), [compact, mutatingPrompt, theme]);

  const scrollStyle = useMemo(() => ({ flexGrow: 1, flexShrink: 1, minHeight: 0, ...(desktopPopover ? { maxHeight: desktopPopover.scrollMaxHeight } : {}) }), [desktopPopover]);
  const listContentStyle = useMemo(() => ({ gap: space.md, paddingBottom: space.xs }), []);

  const renderPromptItem = useCallback(({ item }: { item: ComposerNote }) => {
    const { variableCount, quick } = rowMetaAndTarget(item);
    const quickWaiting = quick?.waitingView ?? null;
    const promptRecordItem = library.data?.promptsById.get(item.id) ?? null;
    const isQuickOn = quickItemIds.has(item.id);
    return (
      <View style={[{ borderWidth: hairline, borderColor: toneColor(theme, "violet", "line"), borderRadius: radius.md, backgroundColor: theme.colors.surface1, overflow: "hidden" }, cardElevation(theme)]}>
        <View style={{ flexDirection: "row", alignItems: "stretch" }}>
          <View style={{ flex: 1, minWidth: 0, position: "relative" }}>
            <Pressable accessibilityRole="button" accessibilityLabel={t("composer.choosePrompt", { title: item.title })} onPress={() => choose(item)}
              style={s => ({ position: "absolute", top: 0, right: 0, bottom: 0, left: 0, backgroundColor: hoverable(s).pressed || hoverable(s).hovered ? toneColor(theme, "violet", "soft") : "transparent" })} />
            <View style={[touch.through, { padding: space.md, gap: space.xs }]}>
              <View style={[touch.ignore, { flexDirection: "row", alignItems: "center", gap: space.xs }]}>
                {item.pinned ? <Icon name="Pin" size={iconSize.sm} color={hue(theme, "amber")} /> : null}
                <Text numberOfLines={2} style={{ flexShrink: 1, minWidth: 0, color: theme.colors.foreground, fontSize: fontSize.body, fontWeight: "600" }}>{item.title}</Text>
              </View>
              {item.body ? <Text numberOfLines={2} style={[touch.ignore, { color: theme.colors.foregroundMuted, fontSize: fontSize.small, lineHeight: 19 }]}>{item.body}</Text> : null}
              <View style={[touch.through, { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.xs }]}>
                <Text style={[touch.ignore, { color: hue(theme, "violet", "text"), fontSize: fontSize.meta }]}>
                  {variableCount ? t("composer.projectVariables", { project: item.projectName, count: variableCount }) : item.projectName}
                </Text>
                {isQuickOn ? <View style={touch.ignore}><Badge theme={theme} label={t("composer.quickToggleOn")} icon="Zap" tone="violet" /></View> : null}
                {(item.tags ?? []).slice(0, 4).map((rawTag, idx) => {
                  const clean = rawTag.trim();
                  if (!clean) return null;
                  const tagSelected = activeTag === clean;
                  return (
                    <Pressable
                      key={`${clean}-${idx}`}
                      testID={`prompt-card-tag-${item.id}-${clean}`}
                      accessibilityRole="button"
                      accessibilityLabel={`#${clean}`}
                      accessibilityState={{ selected: tagSelected }}
                      hitSlop={{ top: 4, bottom: 4, left: 2, right: 2 }}
                      onPress={event => {
                        (event as { stopPropagation?: () => void } | undefined)?.stopPropagation?.();
                        toggleTagFilter(clean);
                      }}
                      style={s => ({ opacity: hoverable(s).pressed ? 0.72 : 1 })}
                    >
                      <Badge theme={theme} label={`#${clean}`} tone={tagSelected ? "violet" : "neutral"} />
                    </Pressable>
                  );
                })}
              </View>
            </View>
          </View>
          {quick ? (
            <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs, paddingHorizontal: space.sm }}>
              <Button theme={theme} label={t("composer.copyShort")} accessibilityLabel={t("composer.copy")} icon="Copy" size="sm" compact={compact} disabled={busy} onPress={() => void copyValue(quick.plainText)} />
              {agentId ? quickWaiting
                ? <Button theme={theme} label={waitingLabel(quickWaiting.state)} accessibilityLabel={waitingLabel(quickWaiting.state)} icon={quickWaiting.state === "sending" ? "Send" : "Hourglass"} tone="warning" size="sm" compact={compact} disabled onPress={() => undefined} />
                : <Button theme={theme} label={t("composer.sendAgentShort")} accessibilityLabel={t("composer.sendAgent")} icon="Send" tone="info" size="sm" compact={compact} disabled={!quick.ready || quick.delivered || busy} busy={busy && busyKey === quick.key} onPress={() => void send(quick)} /> : null}
            </View>
          ) : null}
        </View>
        {storeEditable && promptRecordItem ? (
          <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.xs, paddingHorizontal: space.md, paddingVertical: space.xs, borderTopWidth: hairline, borderTopColor: theme.colors.border, backgroundColor: theme.colors.surface0 }}>
            {renderToggleChip("Pin", t(promptRecordItem.pinned ? "composer.unpinPrompt" : "composer.pinPrompt"), promptRecordItem.pinned, "warning", () => togglePinPrompt(promptRecordItem))}
            {renderToggleChip("Zap", t(isQuickOn ? "composer.quickToggleOn" : "composer.quickToggleOff"), isQuickOn, "violet", () => toggleQuickPrompt(promptRecordItem))}
            <Spacer />
            <IconButton theme={theme} icon="Pencil" size="sm" compact={compact} label={t("composer.editPrompt")} disabled={mutatingPrompt} onPress={() => openEditorFor(promptRecordItem)} />
            <IconButton theme={theme} icon="Trash2" size="sm" compact={compact} tone="danger" label={t("composer.deletePrompt")} disabled={mutatingPrompt} onPress={() => setConfirmDelete(promptRecordItem)} />
          </View>
        ) : null}
      </View>
    );
  }, [activeTag, agentId, busy, busyKey, choose, compact, copyValue, library.data?.promptsById, mutatingPrompt, openEditorFor, quickItemIds, renderToggleChip, rowMetaAndTarget, send, storeEditable, theme, togglePinPrompt, toggleQuickPrompt, toggleTagFilter]);

  const hasStatusBanners = Boolean(error || delivered || (waiting && waitingView?.state === "held") || (uncertain && !error) || deferred.views.length > 0 || confirmDelete);
  const statusBanners = (
    <>
      {error ? <Banner theme={theme} tone="danger" message={error} onDismiss={() => setError(null)} /> : null}
      {delivered ? <Banner theme={theme} tone="success" message={t("composer.sentNotice")} /> : null}
      {waiting && waitingView?.state === "held" ? <Banner theme={theme} tone="orange" icon="CircleHelp" message={t("composer.heldNotice")} /> : null}
      {uncertain && !error ? <Banner theme={theme} tone="warning" message={t("composer.uncertain")} /> : null}
      <DeferredList theme={theme} queue={deferred} />
      {confirmDelete ? (
        <View testID="prompt-delete-confirm" style={{ padding: space.md, gap: space.sm, borderRadius: radius.md, borderWidth: hairline, borderColor: toneColor(theme, "danger", "line"), backgroundColor: toneColor(theme, "danger", "soft") }}>
          <Text style={{ color: theme.colors.foreground, fontSize: fontSize.small, fontWeight: "600" }}>{t("composer.confirmDeletePrompt", { title: confirmDelete.title })}</Text>
          <View style={{ flexDirection: "row", gap: space.sm }}>
            <Button theme={theme} label={t("composer.cancelEdit")} size="sm" compact={compact} disabled={mutatingPrompt} onPress={() => setConfirmDelete(null)} />
            <Button theme={theme} label={t("composer.deletePrompt")} icon="Trash2" size="sm" compact={compact} tone="danger" busy={mutatingPrompt} onPress={() => executeDeletePrompt(confirmDelete)} />
          </View>
        </View>
      ) : null}
    </>
  );

  const KAV = keyboardAvoidingComponent();
  const kavProps = KAV !== View ? { behavior: Platform?.OS === "ios" ? ("padding" as const) : undefined } : {};
  const kavStyle = desktopPopover ? { flexShrink: 1, minHeight: 0, gap: space.sm } : { flexGrow: 1, flexShrink: 1, minHeight: 0, gap: space.sm };
  const footerBarStyle = { flexDirection: "row" as const, flexShrink: 0, alignItems: "center" as const, gap: space.sm, paddingTop: space.xs, borderTopWidth: hairline, borderTopColor: theme.colors.border };

  return (
    <View testID="prompt-picker" style={{
      width: desktopPopover ? desktopPopover.width : "100%",
      maxWidth: desktopPopover ? "100%" : presentation === "screen" ? 760 : 640,
      ...(presentation === "screen" ? { alignSelf: "center" } : {}),
      minWidth: 0,
      ...(desktopPopover ? { maxHeight: desktopPopover.maxHeight } : { flexGrow: 1, flexShrink: 1, minHeight: 0, maxHeight: "100%" }),
      gap: space.sm, padding: compact ? space.sm : space.md, backgroundColor: theme.colors.surface0,
    }}>
      <View style={{ flexDirection: "row", flexShrink: 0, alignItems: "center", gap: space.sm, minHeight: 32 }}>
        {draftEditor ? (
          <>
            <Icon name="Terminal" size={iconSize.lg} color={toneColor(theme, "violet", "mark")} />
            <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, color: theme.colors.foreground, fontSize: fontSize.body, fontWeight: "600" }}>
              {t(draftEditor.id ? "composer.editPrompt" : "composer.newPrompt")}
            </Text>
          </>
        ) : selected ? (
          <>
            <Button theme={theme} label={t("composer.chooseAgain")} icon="ArrowLeft" size="sm" compact={compact} disabled={busy || mutatingPrompt} onPress={() => choose(null)} />
            <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, color: theme.colors.foreground, fontSize: fontSize.body, fontWeight: "600" }}>{selected.title}</Text>
            {storeEditable && selectedPromptRecord ? (
              <View style={{ flexDirection: "row", alignItems: "center", gap: 2 }}>
                <IconButton theme={theme} icon="Pin" size="sm" compact={compact} active={selectedPromptRecord.pinned} tone={selectedPromptRecord.pinned ? "warning" : undefined} label={t(selectedPromptRecord.pinned ? "composer.unpinPrompt" : "composer.pinPrompt")} disabled={mutatingPrompt} onPress={() => togglePinPrompt(selectedPromptRecord)} />
                <IconButton theme={theme} icon="Pencil" size="sm" compact={compact} label={t("composer.editPrompt")} disabled={mutatingPrompt} onPress={() => openEditorFor(selectedPromptRecord)} />
                <IconButton theme={theme} icon="Trash2" size="sm" compact={compact} tone="danger" label={t("composer.deletePrompt")} disabled={mutatingPrompt} onPress={() => setConfirmDelete(selectedPromptRecord)} />
              </View>
            ) : null}
          </>
        ) : (
          <>
            <Badge theme={theme} label={t("composer.libraryTitle")} tone="violet" icon="Terminal" />
            <Spacer />
            {storeEditable ? <Button theme={theme} testID="prompt-create-button" label={t("composer.newPrompt")} icon="Plus" size="sm" compact={compact} variant="primary" disabled={mutatingPrompt} onPress={() => openEditorFor(null)} /> : null}
          </>
        )}
      </View>

      {!draftEditor && !selected ? (
        <>
          <View style={{ flexShrink: 0, gap: space.sm }}>
            {statusBanners}
            <SearchField theme={theme} value={query} onChangeText={v => setQuery(v.slice(0, 300))} placeholder={t("composer.searchPlaceholder")} accessibilityLabel={t("composer.searchLabel")} grow={false} />
            {availableTags.length > 0 ? (
              <ScrollView
                testID="prompt-tag-filter-bar"
                horizontal
                showsHorizontalScrollIndicator={false}
                keyboardShouldPersistTaps="handled"
                style={{ flexGrow: 0, flexShrink: 0 }}
                contentContainerStyle={{ flexDirection: "row", alignItems: "center", gap: space.xs, paddingVertical: 2 }}
              >
                <Chip
                  theme={theme}
                  testID="prompt-tag-filter-all"
                  compact={compact}
                  label={t("composer.allTags")}
                  selected={activeTag === null}
                  tone={activeTag === null ? "violet" : undefined}
                  onPress={() => setActiveTag(null)}
                />
                {availableTags.map(tag => {
                  const tagSelected = activeTag === tag;
                  return (
                    <Chip
                      key={tag}
                      theme={theme}
                      testID={`prompt-tag-filter-${tag}`}
                      compact={compact}
                      label={`#${tag}`}
                      selected={tagSelected}
                      tone={tagSelected ? "violet" : undefined}
                      onPress={() => toggleTagFilter(tag)}
                    />
                  );
                })}
              </ScrollView>
            ) : null}
            {activePending ? <ActivityIndicator color={hue(theme, "blue")} /> : null}
            {activeError ? <Banner theme={theme} tone="danger" message={formatComposerError(activeError)} action={{ label: t("composer.retry"), onPress: refetchActive }} /> : null}
            {!!activePayload?.unavailable && <Banner theme={theme} tone="warning" message={t("composer.unavailableBoards", { count: activePayload.unavailable })} />}
          </View>
          <VirtualFlatList key="list:browse" testID="prompt-picker-scroll" data={activeItems} extraData={activeTag} keyExtractor={promptKeyExtractor}
            initialNumToRender={12} maxToRenderPerBatch={12} windowSize={5} keyboardShouldPersistTaps="handled" nestedScrollEnabled
            style={scrollStyle} contentContainerStyle={listContentStyle}
            ListEmptyComponent={!activePending && activePayload ? (
              <EmptyState theme={theme} tone="violet" icon="Terminal" title={t("composer.emptyTitle")} message={t("composer.emptyMessage")}
                action={storeEditable ? { label: t("composer.newPrompt"), icon: "Plus", onPress: () => openEditorFor(null) } : undefined} />
            ) : null}
            renderItem={renderPromptItem} />
          {activePayload?.truncated ? <Text style={{ flexShrink: 0, color: theme.colors.foregroundMuted }}>{t("composer.truncated")}</Text> : null}
        </>
      ) : draftEditor ? (
        <KAV {...kavProps} style={kavStyle}>
          {hasStatusBanners ? <View style={{ flexShrink: 0, gap: space.sm }}>{statusBanners}</View> : null}
          <ScrollView key={`edit:${confirmation ? "confirm" : "preview"}`} testID="prompt-picker-scroll" keyboardShouldPersistTaps="handled" nestedScrollEnabled style={scrollStyle} contentContainerStyle={listContentStyle}>
            <View testID="prompt-editor-form" style={{ gap: space.md }}>
              <TextField theme={theme} label={t("composer.promptTitleLabel")} value={draftEditor.title} onChangeText={title => setDraftEditor(p => p ? { ...p, title } : p)} maxLength={160} editable={!mutatingPrompt} placeholder={t("composer.promptTitleLabel")} minHeight={compact ? 42 : 36} />
              <TextField theme={theme} label={t("composer.promptBodyLabel")} value={draftEditor.body} onChangeText={body => setDraftEditor(p => p ? { ...p, body } : p)} maxLength={32000} multiline minHeight={150} editable={!mutatingPrompt} placeholder={t("composer.promptBodyLabel")} />
              <TextField theme={theme} label={t("composer.promptTagsLabel")} value={draftEditor.tagsText} onChangeText={tagsText => setDraftEditor(p => p ? { ...p, tagsText } : p)} editable={!mutatingPrompt} placeholder={t("composer.promptTagsPlaceholder")} minHeight={compact ? 42 : 36} />
              <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
                {renderToggleChip("Pin", t(draftEditor.pinned ? "composer.unpinPrompt" : "composer.pinPrompt"), draftEditor.pinned, "warning", () => setDraftEditor(p => p ? { ...p, pinned: !p.pinned } : p))}
              </View>
            </View>
          </ScrollView>
          <View style={footerBarStyle}>
            <Button theme={theme} grow compact={compact} label={t("composer.cancelEdit")} disabled={mutatingPrompt} onPress={() => { setDraftEditor(null); setError(null); }} />
            <Button theme={theme} testID="prompt-editor-save" grow compact={compact} label={t("composer.savePrompt")} icon="Check" variant="primary" busy={mutatingPrompt} disabled={!draftEditor.title.trim()} onPress={savePromptDraft} />
          </View>
        </KAV>
      ) : (
        <>
          {hasStatusBanners ? <View style={{ flexShrink: 0, gap: space.sm }}>{statusBanners}</View> : null}
          <ScrollView key={`${selected?.id ?? "list"}:${confirmation ? "confirm" : "preview"}`} testID="prompt-picker-scroll" keyboardShouldPersistTaps="handled" nestedScrollEnabled style={scrollStyle} contentContainerStyle={listContentStyle}>
            {storeEditable && selectedPromptRecord ? (
              <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.xs }}>
                {renderToggleChip("Zap", t(quickItemIds.has(selectedPromptRecord.id) ? "composer.quickToggleOn" : "composer.quickToggleOff"), quickItemIds.has(selectedPromptRecord.id), "violet", () => toggleQuickPrompt(selectedPromptRecord))}
                {selectedPromptRecord.tags.map(tag => <Badge key={tag} theme={theme} label={`#${tag}`} tone="neutral" />)}
              </View>
            ) : null}
            {confirmation && !waiting ? <Banner theme={theme} tone="warning" message={confirmation.plan.confirm ?? t("composer.confirmSend")} /> : null}
            {confirmation?.offer && !waiting ? <Text style={{ color: theme.colors.foregroundMuted, fontSize: fontSize.meta, lineHeight: 18 }}>{t("composer.offerDescription", { label: confirmation.offer.label, note: confirmation.offer.note })}</Text> : null}
            {insertChoice !== null ? <Banner theme={theme} tone="warning" message={t("composer.draftChoice")} /> : null}
            {!confirmation && variables.map(name => (
              <TextField key={name} theme={theme} label={t("composer.variable", { name })} value={values[name] ?? ""} editable={!busy} maxLength={32000}
                onChangeText={value => { setValues(cur => ({ ...cur, [name]: value })); setConfirmation(null); setDelivered(false); setQueuedId(null); }}
                placeholder={t("composer.variablePlaceholder", { name })} />
            ))}
            <View style={{ padding: space.md, borderRadius: radius.md, backgroundColor: toneColor(theme, "violet", "soft"), gap: space.sm }}>
              <Text selectable style={{ color: theme.colors.foreground, fontSize: fontSize.body, lineHeight: 22 }}>{rendered.text}</Text>
            </View>
            {rendered.tooLong ? <Banner theme={theme} tone="danger" message={t("composer.tooLong")} /> : null}
          </ScrollView>
        </>
      )}

      {!draftEditor && selected ? (
        <View testID="prompt-picker-actions" style={{ ...footerBarStyle, flexWrap: "wrap" }}>
          {insertChoice !== null ? (
            <>
              <Button theme={theme} grow compact={compact} label={t("composer.cancelInsert")} onPress={() => setInsertChoice(null)} />
              <Button theme={theme} grow compact={compact} label={t("composer.replaceDraft")} tone="warning" onPress={() => void fillDraft("replace")} />
              <Button theme={theme} grow compact={compact} label={t("composer.appendDraft")} tone="info" onPress={() => void fillDraft("append")} />
            </>
          ) : confirmation && !waiting ? (
            <>
              <Button theme={theme} grow compact={compact} label={confirmation.plan.label} tone="warning" busy={busy} disabled={!ready} onPress={() => { if (previewTarget) void send(previewTarget, confirmation); }} />
              {confirmation.offer ? <Button theme={theme} grow compact={compact} label={confirmation.offer.label} icon="Clock3" tone="info" disabled={busy || !ready} onPress={() => { if (previewTarget) void defer(previewTarget); }} /> : null}
              <Button theme={theme} grow compact={compact} label={t("composer.cancelSend")} disabled={busy} onPress={() => setConfirmation(null)} />
            </>
          ) : (
            <>
              <Button theme={theme} grow compact={compact} label={compact ? t("composer.copyShort") : t("composer.copy")} accessibilityLabel={t("composer.copy")} icon="Copy" variant="primary" disabled={!ready || busy} onPress={() => void copy()} />
              {draft ? <Button theme={theme} grow compact={compact} label={t("composer.fillDraft")} icon="TextCursorInput" tone="violet" disabled={!ready || busy} onPress={() => void fillDraft()} /> : null}
              {undo ? <Button theme={theme} grow compact={compact} label={t("composer.undoFill")} icon="Undo2" disabled={busy} onPress={undoFill} /> : null}
              {agentId && waiting
                ? <Button theme={theme} grow compact={compact} label={waitingLabel(waitingView!.state)} accessibilityLabel={waitingLabel(waitingView!.state)} icon={waitingView!.state === "sending" ? "Send" : "Hourglass"} tone="warning" disabled onPress={() => undefined} />
                : agentId ? <Button theme={theme} grow compact={compact} label={compact ? t("composer.sendAgentShort") : t("composer.sendAgent")} accessibilityLabel={t("composer.sendAgent")} icon="Send" tone="info" disabled={!ready || delivered} busy={busy} onPress={() => { if (previewTarget) void send(previewTarget); }} /> : null}
            </>
          )}
        </View>
      ) : null}
    </View>
  );
}

export function PromptPopover(props: PluginButtonContentProps & { quick?: Pick<QuickEntry, "projectId" | "itemId"> }) {
  const agentId = props.context === "agent" ? props.agentId : undefined;
  return props.quick
    ? <QuickFill {...props} quick={props.quick} agentId={agentId} onClose={props.close} presentation="popover" />
    : <PromptPicker {...props} presentation="popover" manageable={false} agentId={agentId} onClose={props.close} />;
}

/** Resolves a quick prompt with {{variables}} from PromptStore first (falling back to legacy quickNoteRpc), then opens PromptPicker. */
function QuickFill(props: PluginSurfaceProps & { quick: Pick<QuickEntry, "projectId" | "itemId">; agentId?: string; onClose?: () => void; presentation: "screen" | "popover" }) {
  const { theme, host, quick, presentation, layout } = props;
  const readPrompts = useRpc(promptsReadRpc);
  const loadLegacy = useRpc(quickNoteRpc);
  const desktopPopover = useDesktopPopoverBounds(presentation === "popover" && !layout.compact);
  const note = useQuery<ComposerNote | null>({
    queryKey: ["project-notes", "quick-note", host.id, currentLanguage(), quick.projectId, quick.itemId],
    queryFn: async () => {
      try {
        const matched = (await readPrompts({ includeDeleted: false })).prompts.find(e => e.id === quick.itemId && e.deletedAt === null);
        if (matched) return promptToComposerNote(matched);
      } catch { /* fall through to legacy quickNoteRpc */ }
      return typeof loadLegacy === "function" ? await loadLegacy({ projectId: quick.projectId, itemId: quick.itemId }) : null;
    },
    staleTime: 0, refetchOnWindowFocus: false, retry: false,
  });
  if (note.data) return <PromptPicker key={note.data.id} {...props} initialNote={note.data} manageable={presentation === "screen"} />;
  return (
    <View testID="quick-fill" style={{
      width: desktopPopover ? desktopPopover.width : "100%",
      maxWidth: desktopPopover ? "100%" : presentation === "popover" ? 640 : undefined,
      ...(desktopPopover ? { minHeight: 160, maxHeight: desktopPopover.maxHeight } : { flexGrow: 1, flexShrink: 1, minHeight: 0, maxHeight: "100%" }),
      alignItems: "center", justifyContent: "center", gap: space.sm, padding: space.lg, backgroundColor: theme.colors.surface0,
    }}>
      {note.isPending ? <ActivityIndicator color={hue(theme, "violet")} /> : (
        <>
          <Banner theme={theme} tone={note.isError ? "danger" : "warning"} message={note.isError ? formatComposerError(note.error) : t("composer.quickGone")} />
          <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
            <Button theme={theme} label={t("composer.retry")} icon="RefreshCw" size="sm" compact={layout.compact} onPress={() => void note.refetch()} />
            {props.onClose ? <Button theme={theme} label={t("detail.imageClose")} icon="X" size="sm" compact={layout.compact} variant="ghost" onPress={props.onClose} /> : null}
          </View>
        </>
      )}
    </View>
  );
}

export function PromptScreen(props: PluginScreenProps) {
  const { agentId, query, projectId, itemId } = props.params ?? {};
  return projectId && itemId
    ? <QuickFill key={`${agentId ?? ""}:${projectId}:${itemId}`} {...props} quick={{ projectId, itemId }} agentId={agentId} presentation="screen" />
    : <PromptPicker key={`${agentId ?? ""}:${query ?? ""}`} {...props} agentId={agentId} initialQuery={query ?? ""} presentation="screen" manageable />;
}
