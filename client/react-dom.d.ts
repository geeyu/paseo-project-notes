/** The host provides react-dom at runtime; the repo only needs the portal entry for web top-layer dialogs. */
declare module "react-dom" {
  import type { ReactNode } from "react";
  export function createPortal(children: ReactNode, container: Element | DocumentFragment, key?: string | null): ReactNode;
}
