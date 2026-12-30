import { addDefaults, t as kitT } from "../shared/i18n";
import { kitLazy } from "../shared/locales/kit/zh-CN.json";
import { t } from "../shared/text";
import { useRpc } from "@getpaseo/plugin/client";
import { Icon, ScrollView, copyText, useToast } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import { Image, Platform, Pressable, Text, View } from "react-native";
import type { PluginTheme } from "@getpaseo/plugin";
import { fileReferences, readFileRpc, type FileReference } from "../shared/files";
import type { CallRpc } from "./canvas/types";
import { AdaptiveModal, Button, IconButton, errorMessage, fontSize, hairline, hoverable, radius, space, toneColor } from "./kit";
import { createRpcDispatcher } from "./primitives/host-bridge";
import { queryKeys } from "./queries/keys";

addDefaults({ kitLazy });

const SIZE_UNITS = ["B", "KB", "MB", "GB"];
export function fileSize(bytes: number): string {
  let value = bytes, unit = 0;
  while (value >= 1024 && unit < SIZE_UNITS.length - 1) { value /= 1024; unit++; }
  return `${value < 10 && unit > 0 ? value.toFixed(1) : Math.round(value)} ${SIZE_UNITS[unit]}`;
}

/** One row per file link in a note body; pressing it opens the read-only preview. */
export function NoteFiles({
  theme,
  body,
  hostId,
  projectId,
  poolId,
  rpc,
  onPreviewOpenChange,
}: {
  theme: PluginTheme;
  body: string;
  hostId: string;
  projectId?: string | null;
  poolId?: string | null;
  rpc?: CallRpc;
  onPreviewOpenChange?: (open: boolean) => void;
}) {
  const files = useMemo(() => fileReferences(body), [body]);
  const [open, setOpen] = useState<FileReference | null>(null);
  const toast = useToast();
  const isOpen = files.length > 0 && open !== null;
  const onPreviewOpenChangeRef = useRef(onPreviewOpenChange);
  onPreviewOpenChangeRef.current = onPreviewOpenChange;
  useEffect(() => {
    onPreviewOpenChange?.(isOpen);
  }, [isOpen, onPreviewOpenChange]);
  useEffect(() => () => {
    onPreviewOpenChangeRef.current?.(false);
  }, []);
  if (!files.length) return null;
  const { colors } = theme;
  const copyPath = (targetPath: string) => {
    void copyText(targetPath).then(
      () => toast.show(t("files.pathCopied"), { variant: "success" }),
      error => toast.show(errorMessage(error, t("board.operationFailed")), { variant: "error" }),
    );
  };
  return <View style={{ gap: space.sm }}>
    <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: "500" }}>{t("files.title", { count: files.length })}</Text>
    {files.map(file => <View key={file.path} style={{ flexDirection: "row", alignItems: "center", borderRadius: radius.md, borderWidth: hairline, borderColor: colors.border, backgroundColor: colors.surface2 }}>
      {/* The row opens the preview; the copy control is a sibling, because a button cannot contain another button. */}
      <Pressable accessibilityRole="button" accessibilityLabel={t("files.open", { name: file.label })} onPress={() => setOpen(file)}
        style={state => ({ flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: space.sm, minHeight: 44, paddingLeft: space.md, paddingRight: space.sm, paddingVertical: space.sm,
          borderRadius: radius.md, backgroundColor: hoverable(state).hovered ? colors.surface1 : "transparent" })}>
        <Icon name="FileText" size={15} color={toneColor(theme, "info", "mark")} />
        <View style={{ flex: 1, minWidth: 0, gap: 1 }}>
          <Text numberOfLines={1} style={{ color: colors.foreground, fontSize: fontSize.body }}>{file.label}</Text>
          <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>{file.path}</Text>
        </View>
        <Icon name="ChevronRight" size={15} color={colors.foregroundMuted} />
      </Pressable>
      <View style={{ paddingRight: space.xs }}>
        <IconButton theme={theme} icon="Copy" size="sm" label={t("files.copyPath")} onPress={() => copyPath(file.path)} />
      </View>
    </View>)}
    <FilePreviewDialog theme={theme} hostId={hostId} file={open} projectId={projectId} poolId={poolId} rpc={rpc} onClose={() => setOpen(null)} />
  </View>;
}

export interface FilePreviewDialogProps {
  theme: PluginTheme;
  hostId: string;
  file: FileReference | null;
  projectId?: string | null;
  poolId?: string | null;
  /** Optional external RPC caller for surfaces mounted outside contributed plugin hooks (e.g. chat footer). */
  rpc?: CallRpc;
  onClose: () => void;
}

/** Read-only file view: text and Markdown as text, pictures inline, anything else as its metadata and path. */
export function FilePreviewDialog(props: FilePreviewDialogProps) {
  if (props.rpc) return <FilePreviewDialogBody {...props} callRpc={props.rpc} />;
  return <FilePreviewDialogWithHostRpc {...props} />;
}

function FilePreviewDialogWithHostRpc(props: FilePreviewDialogProps) {
  const read = useRpc(readFileRpc);
  const callRpc = useMemo<CallRpc>(
    () => createRpcDispatcher<CallRpc>([[readFileRpc, read]]),
    [read],
  );
  return <FilePreviewDialogBody {...props} callRpc={callRpc} />;
}

function FilePreviewDialogBody({ theme, hostId, file, projectId, poolId, callRpc, onClose }: FilePreviewDialogProps & { callRpc: CallRpc }) {
  const toast = useToast();
  const { colors } = theme;
  const resolvedProjectId = projectId?.trim() || undefined;
  const resolvedPoolId = poolId?.trim() || undefined;
  const query = useQuery({
    queryKey: resolvedPoolId
      ? [...queryKeys.file(hostId, file?.path ?? "", resolvedProjectId ?? ""), resolvedPoolId]
      : queryKeys.file(hostId, file?.path ?? "", resolvedProjectId ?? ""),
    queryFn: () => {
      const input: { path: string; projectId?: string; poolId?: string } = {
        path: file!.path,
        ...(resolvedProjectId ? { projectId: resolvedProjectId } : {}),
        ...(resolvedPoolId ? { poolId: resolvedPoolId } : {}),
      };
      return callRpc(readFileRpc, input);
    },
    enabled: file !== null, retry: false, staleTime: 30_000, refetchOnWindowFocus: false,
  });
  const data = query.data;
  const copyPath = (targetPath: string) => {
    void copyText(targetPath).then(
      () => toast.show(t("files.pathCopied"), { variant: "success" }),
      error => toast.show(errorMessage(error, t("board.operationFailed")), { variant: "error" }),
    );
  };
  return (
    <AdaptiveModal
      theme={theme}
      title={file?.label ?? t("files.preview")}
      open={file !== null}
      onOpenChange={open => { if (!open) onClose(); }}
      scrollable={false}
      layer="CONFIRM"
      contentContainerStyle={{ padding: 0, gap: 0 }}
    >
      <View style={{ flex: 1, minHeight: 0 }}>
        {file ? (
          <View style={{ flexShrink: 0, flexDirection: "row", alignItems: "center", gap: space.sm, paddingHorizontal: space.lg, paddingTop: space.md, paddingBottom: space.sm }}>
            <Text selectable numberOfLines={2} style={{ flex: 1, minWidth: 0, color: colors.foregroundMuted, fontSize: fontSize.meta, lineHeight: 17 }}>{file.path}</Text>
            <Button theme={theme} label={t("files.copyPath")} icon="Copy" size="sm" variant="ghost" onPress={() => copyPath(file.path)} />
          </View>
        ) : null}
        <View style={{ flex: 1, minHeight: 0, paddingHorizontal: space.lg, paddingBottom: space.md, gap: space.sm }}>
          {query.isPending ? <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.body }}>{t("files.loading")}</Text> : null}
          {query.isError ? <Text style={{ color: colors.statusDanger, fontSize: fontSize.body }}>{query.error instanceof Error ? query.error.message : t("files.failed")}</Text> : null}
          {data ? (
            <View style={{ flex: 1, minHeight: 0, gap: space.sm }}>
              <Text style={{ flexShrink: 0, color: colors.foregroundMuted, fontSize: fontSize.meta }}>{data.mime} · {fileSize(data.size)}</Text>
              {data.kind === "text" ? (
                <>
                  <ScrollView
                    style={{ flex: 1, minHeight: 0, maxHeight: 460, borderWidth: hairline, borderColor: colors.border, borderRadius: radius.md, backgroundColor: colors.surface2 }}
                    contentContainerStyle={{ padding: space.md }}
                  >
                    <Text selectable style={{ color: colors.foreground, fontSize: fontSize.meta, lineHeight: 19, fontFamily: typeof Platform?.select === "function" ? Platform.select({ ios: "Menlo", android: "monospace", default: "Menlo, monospace" }) : "Menlo, monospace" }}>{data.text}</Text>
                  </ScrollView>
                  {data.truncated ? <Text style={{ flexShrink: 0, color: colors.foregroundMuted, fontSize: fontSize.meta }}>{t("files.truncated")}</Text> : null}
                </>
              ) : null}
              {data.kind === "image" ? <Image source={{ uri: data.dataUrl }} resizeMode="contain" style={{ width: "100%", height: 380, borderRadius: radius.md, backgroundColor: colors.surface2 }} /> : null}
              {data.kind === "binary" ? <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.body, lineHeight: 21 }}>{t("files.binary")}</Text> : null}
            </View>
          ) : null}
        </View>
        <View style={{ flexShrink: 0, flexDirection: "row", alignItems: "center", justifyContent: "flex-end", gap: space.sm, paddingHorizontal: space.lg, paddingVertical: space.md, borderTopWidth: hairline, borderTopColor: colors.border }}>
          {query.isError ? <Button theme={theme} label={kitT("kitLazy.retry")} icon="RotateCw" onPress={() => { void query.refetch(); }} /> : null}
          <Button theme={theme} label={t("files.close")} onPress={onClose} />
        </View>
      </View>
    </AdaptiveModal>
  );
}
