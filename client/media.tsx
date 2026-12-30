import { useRpc } from "@getpaseo/plugin/client";
import * as PaseoUi from "@getpaseo/plugin/client/ui";
import type { PluginTheme } from "@getpaseo/plugin";
import { useQuery } from "@tanstack/react-query";
import { Fragment, createElement, useEffect, useMemo, useState, type ComponentType } from "react";
import { Pressable, Text, View } from "react-native";
import { readMediaRpc, uploadMediaRpc } from "../shared/board";
import { basename, filePathFromLink } from "../shared/files";
import { MEDIA_MAX_BYTES, MEDIA_REFS_PER_REQUEST, splitBody } from "../shared/media";
import type { CallRpc } from "./canvas/types";
import { radius, space } from "./kit";
import { isWeb } from "./platform/capabilities";
import { queryKeys } from "./queries/keys";

export interface MediaImage { ref: string; dataUrl: string; width: number; height: number }

/** Reads media refs in bounded chunks (`MEDIA_REFS_PER_REQUEST`) so notes with >24 images never fail RPC validation. */
async function readMediaImagesBatched(
  read: (input: { refs: string[] }) => Promise<{ images: MediaImage[] }>,
  refs: readonly string[],
): Promise<MediaImage[]> {
  const received: MediaImage[] = [];
  for (let index = 0; index < refs.length; index += MEDIA_REFS_PER_REQUEST) {
    received.push(...(await read({ refs: refs.slice(index, index + MEDIA_REFS_PER_REQUEST) })).images);
  }
  return received;
}

/** Content-addressed refs never change, so one batched fetch per ref set is enough for the life of the screen. */
export function useMediaImages(refs: readonly string[], hostId: string): Map<string, MediaImage> {
  const read = useRpc(readMediaRpc);
  return useMediaImagesWithReader(refs, hostId, read);
}

function useMediaImagesWithReader(
  refs: readonly string[],
  hostId: string,
  read: (input: { refs: string[] }) => Promise<{ images: MediaImage[] }>,
): Map<string, MediaImage> {
  const key = [...new Set(refs)].join(",");
  const list = useMemo(() => (key ? key.split(",") : []), [key]);
  const query = useQuery({
    queryKey: queryKeys.media(hostId, list),
    queryFn: () => readMediaImagesBatched(read, list),
    enabled: list.length > 0,
    staleTime: 5 * 60 * 1000,
    gcTime: 3 * 60 * 1000,
    retry: false,
    refetchOnWindowFocus: false,
  });
  return useMemo(() => new Map((query.data ?? []).map(image => [image.ref, image])), [query.data]);
}

/**
 * Same batched fetch as `useMediaImages`, without React Query: the editor renders inside a plain tree in tests and in the
 * host's sheet, where a query client is not guaranteed. Content-addressed refs never change, so one load is enough.
 */
export function useMediaImagesDirect(refs: readonly string[], hostId: string): { images: Map<string, MediaImage>; loaded: boolean } {
  const read = useRpc(readMediaRpc);
  return useMediaImagesDirectWithReader(refs, hostId, read);
}

/** Variant of `useMediaImagesDirect` that accepts an explicit reader function for surfaces outside `PluginRpcProvider`. */
export function useMediaImagesDirectWithReader(
  refs: readonly string[],
  _hostId: string,
  read: (input: { refs: string[] }) => Promise<{ images: MediaImage[] }>,
): { images: Map<string, MediaImage>; loaded: boolean } {
  const [state, setState] = useState<{ images: Map<string, MediaImage>; loaded: boolean }>(() => ({ images: new Map(), loaded: false }));
  const key = [...new Set(refs)].join(",");
  const list = useMemo(() => (key ? key.split(",") : []), [key]);
  useEffect(() => {
    if (!list.length) { setState({ images: new Map(), loaded: true }); return; }
    let cancelled = false;
    setState(previous => ({ images: previous.images, loaded: false }));
    void readMediaImagesBatched(read, list)
      .then(received => { if (!cancelled) setState({ images: new Map(received.map(image => [image.ref, image])), loaded: true }); })
      .catch(() => { if (!cancelled) setState({ images: new Map(), loaded: true }); });
    return () => { cancelled = true; };
  }, [key]);
  return state;
}

/** Web renders the data URL as a CSS background; native (RN 0.81) takes the same through its experimental prop. */
function painted(url: string, aspectRatio: number) {
  const background = `url("${url}")`;
  return {
    width: "100%" as const,
    aspectRatio,
    borderRadius: radius.md,
    ...(isWeb()
      ? { backgroundImage: background, backgroundSize: "contain", backgroundRepeat: "no-repeat", backgroundPosition: "center" }
      : { experimental_backgroundImage: background }),
  };
}

/** A square tile for a thumbnail row: a tall screenshot is cropped to the tile instead of setting the row's height. */
function tile(url: string, size: number) {
  const background = `url("${url}")`;
  return {
    width: size,
    height: size,
    borderRadius: radius.md,
    ...(isWeb()
      ? { backgroundImage: background, backgroundSize: "cover", backgroundRepeat: "no-repeat", backgroundPosition: "center" }
      : { experimental_backgroundImage: background }),
  };
}

/** One stored image at its own aspect ratio, capped so a tall screenshot never fills the pane; `size` makes it a square tile. */
export function MediaPicture({ image, onPress, size }: { image: MediaImage; onPress?: () => void; size?: number }) {
  const ratio = image.width > 0 && image.height > 0 ? image.width / image.height : 16 / 10;
  const frame = <View style={size ? tile(image.dataUrl, size) : painted(image.dataUrl, Math.min(ratio, 4))} />;
  return onPress ? <Pressable accessibilityRole="button" onPress={onPress}>{frame}</Pressable> : frame;
}

const MARKDOWN_LINK = /!?\[([^\]\n]*)\]\(\s*(<[^>\n]+>|(?:[^()\n]|\([^()\n]*\))+?)\s*\)/g;
const DANGEROUS_URI_SCHEME = /^(?:javascript|data|vbscript)\s*:/i;
const DANGEROUS_AUTOLINK = /<([^>\n]+)>/g;

function hasDangerousUriScheme(rawTarget: string): boolean {
  const trimmed = rawTarget.trim();
  const unwrapped = trimmed.startsWith("<") && trimmed.endsWith(">")
    ? trimmed.slice(1, -1).trim()
    : trimmed;
  const normalized = unwrapped.replace(/[\u0000-\u0020]+/g, "");
  return DANGEROUS_URI_SCHEME.test(normalized);
}

/** Neutralizes dangerous URI schemes and replaces local file-path Markdown links with their display labels (previewed by `<NoteFiles>` below), keeping safe Markdown formatting intact. */
function formatBodySegmentForMarkdown(text: string): string {
  const sanitizedLinks = text.replace(MARKDOWN_LINK, (match, label: string, target: string) => {
    if (hasDangerousUriScheme(target)) return label.trim();
    if (match.startsWith("!")) return match;
    const filePath = filePathFromLink(target);
    return filePath ? (label.trim() || basename(filePath)) : match;
  });
  return sanitizedLinks.replace(DANGEROUS_AUTOLINK, (match, target: string) =>
    hasDangerousUriScheme(target) ? "" : match,
  );
}

function resolveHostMarkdown(): ComponentType<PaseoUi.MarkdownProps> | undefined {
  try {
    const candidate = (PaseoUi as { Markdown?: unknown }).Markdown;
    if (typeof candidate === "function" || (typeof candidate === "object" && candidate !== null)) {
      return candidate as ComponentType<PaseoUi.MarkdownProps>;
    }
  } catch {
    // Minimal unit-test doubles omit optional host UI primitives.
  }
  return undefined;
}

export interface NoteBodyProps {
  theme: PluginTheme;
  body: string;
  hostId: string;
  selectable?: boolean;
  empty?: string;
  rpc?: CallRpc;
  onOpenImage?: (image: MediaImage) => void;
}

/** A body with inline images: Markdown text segments render via Paseo's host Markdown component (falling back to
 * selectable Text under minimal mocks), while each `![](media/<hash>.<ext>)` stays a clickable picture. */
export function NoteBody(props: NoteBodyProps) {
  if (props.rpc) {
    const rpc = props.rpc;
    return <NoteBodyInner {...props} readMedia={input => rpc(readMediaRpc, input)} />;
  }
  return <NoteBodyWithHostRpc {...props} />;
}

function NoteBodyWithHostRpc(props: NoteBodyProps) {
  const read = useRpc(readMediaRpc);
  return <NoteBodyInner {...props} readMedia={read} />;
}

function NoteBodyInner({ theme, body, hostId, selectable = true, empty, onOpenImage, readMedia }: NoteBodyProps & {
  readMedia: (input: { refs: string[] }) => Promise<{ images: MediaImage[] }>;
}) {
  const { colors } = theme;
  const segments = useMemo(() => splitBody(body), [body]);
  const images = useMediaImagesWithReader(segments.flatMap(segment => (segment.kind === "image" ? [segment.ref] : [])), hostId, readMedia);
  const HostMarkdown = resolveHostMarkdown();
  const text = { color: colors.foreground, fontSize: 15, lineHeight: 24 };
  if (!body.trim()) {
    return empty ? <Text style={{ color: colors.foregroundMuted, fontSize: 13 }}>{empty}</Text> : null;
  }
  return <View style={{ gap: space.sm }}>
    {segments.map((segment, index) => {
      if (segment.kind === "text") {
        if (!segment.text.trim()) return null;
        const formatted = formatBodySegmentForMarkdown(segment.text);
        return HostMarkdown
          ? <Fragment key={index}>{createElement(HostMarkdown, null, formatted)}</Fragment>
          : <Text key={index} selectable={selectable} style={text}>{formatted}</Text>;
      }
      const image = images.get(segment.ref);
      return image
        ? <View key={index} accessibilityLabel={segment.alt || undefined}><MediaPicture image={image} onPress={onOpenImage ? () => onOpenImage(image) : undefined} /></View>
        : <Text key={index} selectable={selectable} accessibilityLabel={segment.alt || undefined} style={{ color: colors.foregroundMuted, fontSize: 13 }}>{segment.alt || segment.ref}</Text>;
    })}
  </View>;
}

export function readFileAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error ?? new Error("Could not read the image"));
    reader.onload = () => {
      const result = typeof reader.result === "string" ? reader.result : "";
      const comma = result.indexOf(",");
      resolve(comma >= 0 ? result.slice(comma + 1) : result);
    };
    reader.readAsDataURL(file);
  });
}

/** Pure paste-upload handler factory so surfaces outside `PluginRpcProvider` can supply `callRpc` directly. */
export function createPasteImagesHandler(
  upload: (input: { mime: string; data: string }) => Promise<{ ref: string }>,
  reject: (message: string) => void,
) {
  return async (files: readonly File[]): Promise<string[]> => {
    const refs: string[] = [];
    for (const file of files) {
      if (!file.type.startsWith("image/") || file.type === "image/svg+xml") continue;
      if (file.size > MEDIA_MAX_BYTES) { reject(`${file.type} ${(file.size / 1024 / 1024).toFixed(1)} MB`); continue; }
      try {
        const { ref } = await upload({ mime: file.type, data: await readFileAsBase64(file) });
        refs.push(ref);
      } catch (error) {
        reject(error instanceof Error ? error.message : String(error));
      }
    }
    return refs;
  };
}

/** Uploads pasted images one at a time, stopping at the size cap the host enforces. */
export function usePasteImages(reject: (message: string) => void) {
  const upload = useRpc(uploadMediaRpc);
  return createPasteImagesHandler(upload, reject);
}
