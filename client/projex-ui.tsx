import { t } from "../shared/text";
import { useRpc } from "@getpaseo/plugin/client";
import type { PluginTheme } from "@getpaseo/plugin";
import { Modal } from "@getpaseo/plugin/client/react-native";
import { useEffect, useState } from "react";
import { Text, View } from "react-native";
import { projexPreviewRpc, projexStatusRpc, projexSyncRpc, type ProjexWorkItem } from "../shared/projex";
import { Banner, Button, fontSize, space, toneColor } from "./kit";

interface Outcome { created: number; updated: number; kept: number; skipped: number }

/**
 * 云效 Projex sync: read-only against Projex, and it only refreshes work items nobody edited here. The dialog states
 * what is missing instead of failing silently, since the plugin cannot configure the daemon's environment for you.
 */
export function ProjexDialog({ theme, projectId, open, onOpenChange, onSynced }: {
  theme: PluginTheme; projectId: string; open: boolean; onOpenChange: (open: boolean) => void; onSynced: () => void;
}) {
  const { colors } = theme;
  const status = useRpc(projexStatusRpc), preview = useRpc(projexPreviewRpc), sync = useRpc(projexSyncRpc);
  const [configured, setConfigured] = useState<boolean | null>(null);
  const [items, setItems] = useState<ProjexWorkItem[] | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const [busy, setBusy] = useState<"preview" | "sync" | null>(null);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setItems(null); setOutcome(null); setBusy(null); setConfigured(null); setMessage(null);
    void status({}).then(reply => {
      if (cancelled) return;
      setConfigured(reply.configured); setMessage(reply.message ?? null);
    }).catch(error => { if (!cancelled) { setConfigured(false); setMessage(error instanceof Error ? error.message : String(error)); } });
    return () => { cancelled = true; };
  }, [open]);

  const check = async () => {
    if (busy) return;
    setBusy("preview"); setMessage(null); setOutcome(null);
    try {
      const reply = await preview({ projectId });
      setConfigured(reply.configured); setItems(reply.items); setMessage(reply.message ?? null);
    } catch (error) {
      setMessage(error instanceof Error ? error.message : String(error));
    } finally { setBusy(null); }
  };
  const run = async () => {
    if (busy) return;
    setBusy("sync"); setMessage(null);
    try {
      const reply = await sync({ projectId, ...(items?.length ? { workitemIds: items.map(item => item.workitemId) } : {}) });
      setConfigured(reply.configured);
      setMessage(reply.message ?? null);
      setOutcome({ created: reply.created, updated: reply.updated, kept: reply.kept, skipped: reply.skipped });
      if (reply.configured) { setItems(null); onSynced(); }
    } catch (error) {
      setMessage(error instanceof Error ? error.message : String(error));
    } finally { setBusy(null); }
  };

  const hint = { color: colors.foregroundMuted, fontSize: fontSize.small, lineHeight: 19 };
  return <Modal title={t("projex.title")} open={open} onOpenChange={onOpenChange}>
    <Modal.Content contentContainerStyle={{ padding: space.xl, gap: space.lg }}>
      <Text style={hint}>{t("projex.description")}</Text>
      {message ? <Banner theme={theme} tone={outcome ? "info" : "warning"} message={message} /> : null}
      {outcome ? <Text style={{ color: toneColor(theme, "success", "text"), fontSize: fontSize.body, fontWeight: "600" }}>
        {t("projex.result", { created: outcome.created, updated: outcome.updated, kept: outcome.kept, skipped: outcome.skipped })}
      </Text> : null}
      {items ? (items.length
        ? <View style={{ gap: space.xs }}>
          <Text style={{ color: colors.foreground, fontSize: fontSize.small, fontWeight: "600" }}>{t("projex.available", { count: items.length })}</Text>
          {items.slice(0, 8).map(item => <Text key={item.workitemId} numberOfLines={1} style={hint}>{item.identifier ? `${item.identifier} ` : ""}{item.title}</Text>)}
          {items.length > 8 ? <Text style={hint}>+{items.length - 8}</Text> : null}
        </View>
        : <Text style={hint}>{t("projex.empty")}</Text>) : null}
      <View style={{ flexDirection: "row", gap: space.md }}>
        <Button theme={theme} label={busy === "preview" ? t("projex.previewing") : t("projex.preview")} icon="Search" busy={busy === "preview"} disabled={busy !== null || configured === false} grow onPress={() => void check()} />
        <Button theme={theme} label={busy === "sync" ? t("projex.syncing") : t("projex.sync")} icon="CloudDownload" variant="primary" busy={busy === "sync"} disabled={busy !== null || configured === false} grow onPress={() => void run()} />
      </View>
    </Modal.Content>
  </Modal>;
}
