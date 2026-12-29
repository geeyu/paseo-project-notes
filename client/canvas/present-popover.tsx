import type { PluginTheme } from "@getpaseo/plugin";
import { Icon } from "@getpaseo/plugin/client/ui";
import { createElement, useEffect, useRef, useState, type RefObject } from "react";
import { Platform } from "react-native";
import type { Comment } from "../../shared/canvas/design";
import type { Picked } from "../../shared/canvas/runtime-protocol";
import { toneColor } from "../kit";
import { computeFloatingPopoverPosition } from "./canvas-popover";
import type { PresentTranslate, ScreenBox } from "./present-slide";

export type PresentPopover =
  | {
      kind: "new";
      artboardId: string;
      picked: Picked;
      anchorRect: ScreenBox;
      canExpand: boolean;
      canShrink: boolean;
    }
  | {
      kind: "existing";
      artboardId: string;
      commentId: string;
      anchorRect: ScreenBox;
      editing: boolean;
    };

export interface PresentCommentPopoverProps {
  theme: PluginTheme;
  t: PresentTranslate;
  popover: PresentPopover | null;
  activeExistingComment: Comment | null;
  draftText: string;
  submitting: boolean;
  popoverError: string | null;
  textareaRef: RefObject<HTMLTextAreaElement | null>;
  canUpdate: boolean;
  canDelete: boolean;
  onChangeDraft(value: string): void;
  onClose(): void;
  onStepPick(delta: 1 | -1): void;
  onSubmitNew(): void;
  onSubmitEdit(comment: Comment): void;
  onToggleStatus(comment: Comment): void;
  onDelete(comment: Comment): void;
  onSetEditing(editing: boolean, initialBody?: string): void;
}

const DEFAULT_POPOVER_WIDTH = 320;
const DEFAULT_POPOVER_HEIGHT = 240;

function readWebViewport(): { width: number; height: number } {
  if (Platform?.OS === "web" && typeof window !== "undefined") {
    return {
      width: window.innerWidth || 1280,
      height: window.innerHeight || 800,
    };
  }
  return { width: 1280, height: 800 };
}

function formatTargetChip(
  target: { dcId?: string; tag: string; text: string; rect: { width: number; height: number } },
  t: PresentTranslate,
): string {
  const clip = (value: string, max: number): string => {
    const flat = value.replace(/\s+/g, " ").trim();
    return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
  };
  if (target.tag === "region") {
    const snippet = clip(target.text, 18);
    return snippet ? `${t("commentRegion")} · ${snippet}` : t("commentRegion");
  }
  if (target.dcId) {
    const snippet = clip(target.text, 16);
    return snippet ? `${target.dcId} · ${snippet}` : target.dcId;
  }
  const snippet = clip(target.text, 22);
  return snippet ? `<${target.tag}> ${snippet}` : `<${target.tag}>`;
}

export function PresentCommentPopover({
  theme,
  t,
  popover,
  activeExistingComment,
  draftText,
  submitting,
  popoverError,
  textareaRef,
  canUpdate,
  canDelete,
  onChangeDraft,
  onClose,
  onStepPick,
  onSubmitNew,
  onSubmitEdit,
  onToggleStatus,
  onDelete,
  onSetEditing,
}: PresentCommentPopoverProps) {
  const cardRef = useRef<HTMLDivElement | null>(null);
  const [viewport, setViewport] = useState(readWebViewport);
  const [measuredSize, setMeasuredSize] = useState({ width: DEFAULT_POPOVER_WIDTH, height: DEFAULT_POPOVER_HEIGHT });

  const isWebActive = Boolean(popover && Platform?.OS === "web" && typeof document !== "undefined");

  useEffect(() => {
    if (!isWebActive || typeof window === "undefined") return;
    const syncViewport = () => setViewport(readWebViewport());
    syncViewport();
    if (typeof window.addEventListener !== "function") return;
    window.addEventListener("resize", syncViewport);
    return () => window.removeEventListener("resize", syncViewport);
  }, [isWebActive]);

  useEffect(() => {
    if (!isWebActive) return;
    const node = cardRef.current;
    if (!node) return;
    const width = node.offsetWidth || DEFAULT_POPOVER_WIDTH;
    const height = node.offsetHeight || DEFAULT_POPOVER_HEIGHT;
    setMeasuredSize((prev) => (prev.width === width && prev.height === height ? prev : { width, height }));
  }, [
    isWebActive,
    popover?.kind,
    popover?.kind === "existing" ? popover.editing : null,
    activeExistingComment?.id,
    activeExistingComment?.body,
    activeExistingComment?.resolution,
    popoverError,
    viewport.width,
    viewport.height,
  ]);

  if (!popover || Platform?.OS !== "web" || typeof document === "undefined") return null;
  if (popover.kind === "existing" && !activeExistingComment) return null;

  const { colors } = theme;
  const muted = colors.foregroundMuted;
  const accentText = toneColor(theme, "accent", "text");
  const accentSoft = toneColor(theme, "accent", "soft");
  const warningText = toneColor(theme, "warning", "text");
  const warningSoft = toneColor(theme, "warning", "soft");
  const successText = toneColor(theme, "success", "text");
  const successSoft = toneColor(theme, "success", "soft");
  const successLine = toneColor(theme, "success", "line");
  const danger = colors.statusDanger ?? accentText;

  const pos = computeFloatingPopoverPosition({
    anchor: popover.anchorRect,
    popoverSize: measuredSize,
    viewport,
    margin: 12,
    gap: 12,
    preferredPlacement: "right",
  });
  const btnStyle = (primary = false, dangerBtn = false): Record<string, string | number> => ({
    height: "28px",
    padding: "0 10px",
    borderRadius: "8px",
    border: primary ? "none" : `1px solid ${colors.border}`,
    backgroundColor: primary ? colors.accent : colors.surface0,
    color: primary ? colors.accentForeground : dangerBtn ? danger : colors.foreground,
    fontSize: "12px",
    fontWeight: 600,
    cursor: submitting ? "default" : "pointer",
    opacity: submitting ? 0.6 : 1,
  });

  const cardChildren =
    popover.kind === "new"
      ? [
          createElement(
            "div",
            {
              key: "head",
              style: { display: "flex", alignItems: "center", gap: "6px", fontSize: "12px" },
            },
            createElement("strong", { style: { color: colors.foreground, flexShrink: 0 } }, t("newComment")),
            createElement(
              "span",
              {
                title: popover.picked.dcId || popover.picked.text || popover.picked.path,
                style: {
                  flex: 1,
                  minWidth: 0,
                  overflow: "hidden",
                  textOverflow: "ellipsis",
                  whiteSpace: "nowrap",
                  color: muted,
                  fontSize: "12px",
                },
              },
              formatTargetChip(popover.picked, t),
            ),
            createElement(
              "span",
              { style: { color: muted, fontSize: "12px", fontVariantNumeric: "tabular-nums", flexShrink: 0 } },
              `${Math.round(popover.picked.rect.width)}×${Math.round(popover.picked.rect.height)}`,
            ),
            popover.canExpand || popover.canShrink
              ? createElement(
                  "span",
                  { style: { display: "inline-flex", gap: "3px", flexShrink: 0 } },
                  createElement(
                    "button",
                    {
                      type: "button",
                      "data-testid": "present-pick-expand",
                      "aria-label": t("commentExpandTarget"),
                      title: t("commentExpandTarget"),
                      disabled: !popover.canExpand,
                      onClick: () => onStepPick(1),
                      style: {
                        width: "22px",
                        height: "22px",
                        padding: 0,
                        display: "inline-flex",
                        alignItems: "center",
                        justifyContent: "center",
                        borderRadius: "6px",
                        border: `1px solid ${colors.border}`,
                        backgroundColor: colors.surface0,
                        color: colors.foreground,
                        cursor: popover.canExpand ? "pointer" : "default",
                        opacity: popover.canExpand ? 1 : 0.35,
                      },
                    },
                    createElement(Icon, { name: "ArrowUp", size: 12, color: colors.foreground }),
                  ),
                  createElement(
                    "button",
                    {
                      type: "button",
                      "data-testid": "present-pick-shrink",
                      "aria-label": t("commentShrinkTarget"),
                      title: t("commentShrinkTarget"),
                      disabled: !popover.canShrink,
                      onClick: () => onStepPick(-1),
                      style: {
                        width: "22px",
                        height: "22px",
                        padding: 0,
                        display: "inline-flex",
                        alignItems: "center",
                        justifyContent: "center",
                        borderRadius: "6px",
                        border: `1px solid ${colors.border}`,
                        backgroundColor: colors.surface0,
                        color: colors.foreground,
                        cursor: popover.canShrink ? "pointer" : "default",
                        opacity: popover.canShrink ? 1 : 0.35,
                      },
                    },
                    createElement(Icon, { name: "ArrowDown", size: 12, color: colors.foreground }),
                  ),
                )
              : null,
          ),
          createElement("textarea", {
            key: "input",
            ref: textareaRef,
            value: draftText,
            placeholder: t("commentPlaceholder"),
            rows: 3,
            disabled: submitting,
            onChange: (event: { target: { value: string } }) => onChangeDraft(event.target.value),
            onKeyDown: (event: KeyboardEvent) => {
              event.stopPropagation();
              if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
                event.preventDefault();
                onSubmitNew();
              } else if (event.key === "Escape") {
                event.preventDefault();
                event.stopPropagation();
                onClose();
              }
            },
            style: {
              width: "100%",
              boxSizing: "border-box",
              resize: "vertical",
              minHeight: "72px",
              padding: "8px 10px",
              borderRadius: "8px",
              border: `1px solid ${colors.border}`,
              backgroundColor: colors.surface0,
              color: colors.foreground,
              fontFamily: "inherit",
              fontSize: "13px",
              lineHeight: 1.45,
              outline: "none",
            },
          }),
          popoverError
            ? createElement("div", { key: "err", style: { color: danger, fontSize: "12px" } }, popoverError)
            : null,
          createElement(
            "div",
            { key: "foot", style: { display: "flex", alignItems: "center", gap: "6px" } },
            createElement("span", { style: { flex: 1, color: muted, fontSize: "12px" } }, t("submitHint")),
            createElement("button", { type: "button", disabled: submitting, onClick: onClose, style: btnStyle() }, t("cancel")),
            createElement(
              "button",
              {
                type: "button",
                disabled: submitting || !draftText.trim(),
                onClick: onSubmitNew,
                style: { ...btnStyle(true), opacity: submitting || !draftText.trim() ? 0.5 : 1 },
              },
              submitting ? t("savingComment") : t("addComment"),
            ),
          ),
        ]
      : (() => {
          const comment = activeExistingComment!;
          const badgeBg =
            comment.status === "resolved" ? successSoft : comment.status === "sent" ? accentSoft : warningSoft;
          const badgeFg =
            comment.status === "resolved" ? successText : comment.status === "sent" ? accentText : warningText;
          return [
            createElement(
              "div",
              { key: "head", style: { display: "flex", alignItems: "center", gap: "6px", fontSize: "12px" } },
              createElement(
                "span",
                {
                  style: {
                    padding: "1px 7px",
                    borderRadius: "999px",
                    backgroundColor: badgeBg,
                    color: badgeFg,
                    fontWeight: 700,
                    fontSize: "12px",
                  },
                },
                `#${comment.number}`,
              ),
              createElement("strong", { style: { color: colors.foreground, flex: 1 } }, t(`status_${comment.status}`)),
              createElement(
                "button",
                {
                  type: "button",
                  "aria-label": t("close"),
                  onClick: onClose,
                  style: {
                    width: "24px",
                    height: "24px",
                    padding: 0,
                    display: "inline-flex",
                    alignItems: "center",
                    justifyContent: "center",
                    border: "none",
                    borderRadius: "6px",
                    background: "transparent",
                    color: muted,
                    cursor: "pointer",
                  },
                },
                createElement(Icon, { name: "X", size: 14, color: muted }),
              ),
            ),
            createElement(
              "div",
              {
                key: "anchor",
                style: {
                  padding: "3px 7px",
                  borderRadius: "6px",
                  border: `1px solid ${colors.border}`,
                  backgroundColor: colors.surface0,
                  color: muted,
                  fontSize: "12px",
                  overflow: "hidden",
                  textOverflow: "ellipsis",
                  whiteSpace: "nowrap",
                },
              },
              formatTargetChip(comment.anchor, t),
            ),
            popover.editing
              ? createElement("textarea", {
                  key: "edit-input",
                  ref: textareaRef,
                  value: draftText,
                  rows: 3,
                  disabled: submitting,
                  onChange: (event: { target: { value: string } }) => onChangeDraft(event.target.value),
                  onKeyDown: (event: KeyboardEvent) => {
                    event.stopPropagation();
                    if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
                      event.preventDefault();
                      onSubmitEdit(comment);
                    } else if (event.key === "Escape") {
                      event.preventDefault();
                      event.stopPropagation();
                      onSetEditing(false);
                    }
                  },
                  style: {
                    width: "100%",
                    boxSizing: "border-box",
                    resize: "vertical",
                    minHeight: "68px",
                    padding: "8px 10px",
                    borderRadius: "8px",
                    border: `1px solid ${colors.border}`,
                    backgroundColor: colors.surface0,
                    color: colors.foreground,
                    fontFamily: "inherit",
                    fontSize: "13px",
                    lineHeight: 1.45,
                    outline: "none",
                  },
                })
              : createElement(
                  "div",
                  {
                    key: "body",
                    style: {
                      color: colors.foreground,
                      fontSize: "13px",
                      lineHeight: 1.5,
                      whiteSpace: "pre-wrap",
                      wordBreak: "break-word",
                    },
                  },
                  comment.body,
                ),
            comment.resolution && !popover.editing
              ? createElement(
                  "div",
                  {
                    key: "resolution",
                    style: {
                      display: "flex",
                      alignItems: "flex-start",
                      gap: "6px",
                      padding: "6px 8px",
                      borderRadius: "6px",
                      border: `1px solid ${successLine}`,
                      backgroundColor: successSoft,
                      color: colors.foreground,
                      fontSize: "12px",
                      lineHeight: 1.45,
                    },
                  },
                  createElement(
                    "span",
                    { style: { paddingTop: "2px", display: "inline-flex", flexShrink: 0 } },
                    createElement(Icon, { name: "Check", size: 12, color: successText }),
                  ),
                  createElement("span", { style: { flex: 1 } }, comment.resolution),
                )
              : null,
            popoverError
              ? createElement("div", { key: "err", style: { color: danger, fontSize: "12px" } }, popoverError)
              : null,
            popover.editing
              ? createElement(
                  "div",
                  { key: "edit-foot", style: { display: "flex", justifyContent: "flex-end", gap: "6px" } },
                  createElement(
                    "button",
                    {
                      type: "button",
                      disabled: submitting,
                      onClick: () => onSetEditing(false),
                      style: btnStyle(),
                    },
                    t("cancel"),
                  ),
                  createElement(
                    "button",
                    {
                      type: "button",
                      disabled: submitting || !draftText.trim(),
                      onClick: () => onSubmitEdit(comment),
                      style: btnStyle(true),
                    },
                    t("save"),
                  ),
                )
              : createElement(
                  "div",
                  { key: "actions", style: { display: "flex", alignItems: "center", gap: "6px" } },
                  canDelete
                    ? createElement(
                        "button",
                        { type: "button", disabled: submitting, onClick: () => onDelete(comment), style: btnStyle(false, true) },
                        t("delete"),
                      )
                    : null,
                  createElement("span", { style: { flex: 1 } }),
                  canUpdate && comment.status !== "resolved"
                    ? createElement(
                        "button",
                        {
                          type: "button",
                          disabled: submitting,
                          onClick: () => onSetEditing(true, comment.body),
                          style: btnStyle(),
                        },
                        t("edit"),
                      )
                    : null,
                  canUpdate
                    ? createElement(
                        "button",
                        { type: "button", disabled: submitting, onClick: () => onToggleStatus(comment), style: btnStyle() },
                        comment.status === "resolved" ? t("reopen") : t("resolve"),
                      )
                    : null,
                ),
          ];
        })();

  return createElement(
    "div",
    {
      key: "popover-root",
      style: { position: "fixed", inset: 0, zIndex: 80, pointerEvents: "none" },
    },
    createElement("div", {
      onClick: onClose,
      style: { position: "fixed", inset: 0, pointerEvents: "auto" },
    }),
    createElement(
      "div",
      {
        ref: cardRef,
        "data-testid": "present-comment-popover",
        "data-placement": pos.placement,
        onClick: (event: MouseEvent) => event.stopPropagation(),
        style: {
          position: "fixed",
          left: `${pos.left}px`,
          top: `${pos.top}px`,
          width: `${Math.min(DEFAULT_POPOVER_WIDTH, pos.maxWidth)}px`,
          maxWidth: `${pos.maxWidth}px`,
          maxHeight: `${pos.maxHeight}px`,
          overflowY: "auto",
          boxSizing: "border-box",
          padding: "12px",
          display: "flex",
          flexDirection: "column",
          gap: "8px",
          borderRadius: "12px",
          border: `1px solid ${colors.border}`,
          backgroundColor: colors.surface1,
          boxShadow: "0 16px 40px rgba(15, 23, 42, 0.24)",
          pointerEvents: "auto",
          fontFamily: "inherit",
        },
      },
      ...cardChildren,
    ),
  );
}
