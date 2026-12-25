import { t } from "./text";
import { BODY_MAX_LENGTH } from "./schema";

/** `/notes <text>`: captures a unified WorkNode directly into Inbox (`status: "inbox"`). */
export function quickNoteFields(text: string) {
  const body = text.trim();
  if (!body) throw new Error(t("boot.quickNoteEmpty"));
  if (body.length > BODY_MAX_LENGTH) throw new Error(t("boot.quickNoteTooLong", { count: BODY_MAX_LENGTH }));
  return {
    kind: "task" as const,
    title: body.split(/\r?\n/)[0]!.slice(0, 160),
    body,
    status: "inbox" as const,
    workType: "requirement" as const,
    priority: "normal" as const,
    pinned: false,
  };
}
