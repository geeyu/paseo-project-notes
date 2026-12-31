import { createClientChunkRpc } from "./client-chunk";
export const getClientChunk = createClientChunkRpc("project-notes.client-chunk.get", [
  "ui",
  "cockpit",
  "dialogs",
  "design-desktop",
  "design-mobile",
  "prompt",
  "quick",
  "canvas",
  "iframe-desktop",
  "iframe-preview",
]);
