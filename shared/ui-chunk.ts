import { createClientChunkRpc } from "./client-chunk";
export const getClientChunk = createClientChunkRpc("project-notes.client-chunk.get", [
  "ui",
  "gallery",
  "spaces",
  "board-tools",
  "entity-graph",
  "cockpit",
  "dialogs",
  "canvas-shared",
  "design-desktop",
  "design-desktop-modes",
  "design-mobile",
  "prompt",
  "quick",
  "canvas",
  "iframe-desktop",
  "iframe-preview",
]);
