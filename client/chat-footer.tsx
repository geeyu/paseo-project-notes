import type { PluginClientContext } from "@getpaseo/plugin/client";
import type { AgentDirectory } from "./agent-directory";
import {
  ChatNoteFooterBase,
  disposeDialogQueryClient,
  type ChatFooterDialogs,
  type ChatFooterProps,
} from "./chat-footer-base";
import { BindPicker } from "./chat-footer/bind-modal";
import type { FooterServices } from "./chat-footer/design-pill";
import { DesignDialog, TaskDialog } from "./design-popover";

export type { ChatFooterDialogs, ChatFooterProps };
export { disposeDialogQueryClient };

const staticDialogs: ChatFooterDialogs = {
  DesignDialog,
  TaskDialog,
  BindPicker,
};

/**
 * Full ChatNoteFooter with statically wired dialogs (`DesignDialog`, `TaskDialog`, `BindPicker`),
 * preserved for synchronous tests and standalone mounts. Production boot (`index.client.tsx`) mounts
 * `ChatNoteFooterBase` directly with lazy `dialogs-chunk` surfaces to keep resident startup lean.
 */
export function ChatNoteFooter(
  props: ChatFooterProps & { client: PluginClientContext; directory: AgentDirectory; services?: FooterServices },
) {
  return <ChatNoteFooterBase {...props} dialogs={staticDialogs} />;
}
