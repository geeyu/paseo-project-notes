import { createClientChunkRpc } from "./client-chunk";
export const getClientChunk = createClientChunkRpc("project-notes.client-chunk.get", ["ui", "design", "prompt", "quick", "canvas"]);
