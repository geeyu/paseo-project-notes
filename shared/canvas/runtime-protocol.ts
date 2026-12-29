import { z } from "zod";
import { commentStatusSchema, editTextSchema, moveStyleSchema, rectSchema, type TextTarget, textTargetSchema } from "./design";
import { PAGE_ZOOM_MAX, PAGE_ZOOM_MIN, PROTOCOL_MARK, RUNTIME_REV } from "./runtime-constants";

export { PAGE_ZOOM_MAX, PAGE_ZOOM_MIN, PROTOCOL_MARK, RUNTIME_REV };

/** Capability names a runtime and a host exchange; names neither side knows are ignored. */
export const runtimeCapsSchema = z.array(z.string().min(1).max(40)).max(32);

/** What this canvas offers a runtime: link titles, phone zoom, live motion inspector and cross-board state bridge. */
export const HOST_CAPS = ["link-titles", "page-zoom", "motion", "dc-state"] as const;

/** Move selects and drags elements, Hand pans, Comment pins comments, Preview clicks through the prototype. */
export const canvasModeSchema = z.enum(["move", "hand", "comment", "preview"]);
export type CanvasMode = z.infer<typeof canvasModeSchema>;

/** What the runtime reports about a picked element; the canvas adds the artboard id. */
export const pickedSchema = z.object({
  dcId: z.string().max(120).optional(),
  path: z.string().max(2000),
  tag: z.string().max(40),
  text: z.string().max(200),
  html: z.string().max(1200),
  /** In page coordinates. */
  rect: rectSchema,
});
export type Picked = z.infer<typeof pickedSchema>;

export const pinSchema = z.object({
  id: z.string(),
  number: z.number().int(),
  status: commentStatusSchema,
  dcId: z.string().optional(),
  path: z.string(),
  rect: rectSchema,
});
export type Pin = z.infer<typeof pinSchema>;

/** What a link in a page jumps to, and the title Preview names it by. */
export const linkTitleSchema = z
  .object({
    /** A page file next to design.json, e.g. `checkout.html`. */
    file: z.string().min(1).max(200).optional(),
    /** An artboard id. */
    artboard: z.string().min(1).max(120).optional(),
    /** What the artboard is called; falls back to the file or id when the runtime has no entry. */
    title: z.string().max(120),
  })
  .refine((entry) => entry.file !== undefined || entry.artboard !== undefined, {
    message: "a link title names a file or an artboard",
  });
export type LinkTitle = z.infer<typeof linkTitleSchema>;

/** A phone page zooms between 10% and 400%. */
export const pageZoomSchema = z.number().min(PAGE_ZOOM_MIN).max(PAGE_ZOOM_MAX);

export type ToRuntime =
  | { mark: typeof PROTOCOL_MARK; type: "mode"; mode: CanvasMode }
  | { mark: typeof PROTOCOL_MARK; type: "pins"; pins: Pin[]; selectedId: string | null }
  | { mark: typeof PROTOCOL_MARK; type: "guides"; on: boolean }
  /** The canvas zoom, so pins and outlines keep their size on screen. */
  | { mark: typeof PROTOCOL_MARK; type: "zoom"; zoom: number }
  /**
   * The phone viewer's zoom: a transform on the page's body, so the page is never rebuilt. `viewport`
   * is the viewer's visible area, in the frame's pixels: the page centers its content inside that
   * box and fits against it. A host always sends it; without it the page uses its window.
   * `center` puts the content in the middle of that box; without it the page sits at its top-left.
   */
  | {
      mark: typeof PROTOCOL_MARK;
      type: "page-zoom";
      scale: number;
      viewport?: { width: number; height: number };
      center?: boolean;
      preservePan?: boolean;
      /** When true (phone flow layout at 100%), the host enables native WebView vertical scrolling. */
      nativeScroll?: boolean;
      viewMode?: "desktop" | "phone";
      designWidth?: number;
      designHeight?: number;
      fitScale?: number;
      pan?: { x: number; y: number };
    }
  | { mark: typeof PROTOCOL_MARK; type: "zoom-in"; scale?: number }
  | { mark: typeof PROTOCOL_MARK; type: "zoom-out"; scale?: number }
  | { mark: typeof PROTOCOL_MARK; type: "zoom-reset"; scale?: number }
  | { mark: typeof PROTOCOL_MARK; type: "zoom-set"; scale: number; center?: boolean }
  | {
      mark: typeof PROTOCOL_MARK;
      type: "set-view-mode";
      viewMode: "desktop" | "phone";
      designWidth?: number;
      designHeight?: number;
      fitScale?: number;
      viewport?: { width: number; height: number };
      nativeScroll?: boolean;
      scale?: number;
    }
  | { mark: typeof PROTOCOL_MARK; type: "grayscale"; enabled: boolean }
  /**
   * The phone viewer's annotate mode: a tap that stays a tap names the element under it and posts
   * it back as `pick`, so a comment can be written without leaving the phone. One finger still pans.
   */
  | { mark: typeof PROTOCOL_MARK; type: "annotate"; on: boolean }
  | { mark: typeof PROTOCOL_MARK; type: "clear-selection" }
  /** Sets inline style on a named element, for undo and redo. */
  | { mark: typeof PROTOCOL_MARK; type: "set-style"; dcId: string; style: Record<string, string> }
  /** Sets a text node's text, for undo and redo. */
  | { mark: typeof PROTOCOL_MARK; type: "set-text"; target: TextTarget; text: string }
  /** The Tweaks panel's variables, to count what each drives and to light up tweaks on hover; [] when it is closed. */
  | { mark: typeof PROTOCOL_MARK; type: "tweak-scan"; names: string[] }
  /** Outline what this variable drives and fade the rest; null stops. */
  | { mark: typeof PROTOCOL_MARK; type: "tweak-show"; name: string | null }
  /** CSS custom properties on the page's root; "" removes one so the page's own value applies. */
  | { mark: typeof PROTOCOL_MARK; type: "tweaks"; vars: Record<string, string> }
  /** The pointer is over the canvas, not this page; iframes do not always hear it leave. */
  | { mark: typeof PROTOCOL_MARK; type: "clear-hover" }
  /** The Properties panel opened or closed: report the named elements and the selection while it is open. */
  | { mark: typeof PROTOCOL_MARK; type: "layers"; on: boolean }
  /** Select a named element with the Move tool; null clears. */
  | { mark: typeof PROTOCOL_MARK; type: "select"; id: string | null }
  /** Outline a named element, for the panel row under the pointer; null stops. */
  | { mark: typeof PROTOCOL_MARK; type: "point"; id: string | null }
  /** Preview: what each link target is called, so hovering a link can name where it goes. */
  | { mark: typeof PROTOCOL_MARK; type: "link-titles"; entries: LinkTitle[] }
  /** Host modifier key (Cmd/Ctrl) held: flips Comment/Move <-> Interact, or Preview -> Temp Annotate. */
  | { mark: typeof PROTOCOL_MARK; type: "interact-hold"; on: boolean }
  /** Configures host-level interaction behavior (native scrolling, Cmd/Ctrl annotate in Preview, pins in Preview, proto nav cleanup). */
  | { mark: typeof PROTOCOL_MARK; type: "host-options"; nativeScroll?: boolean; metaAnnotate?: boolean; showPinsInPreview?: boolean; hideProtoNav?: boolean }
  /** Step the active comment pick up (+1) or down (-1) the element granularity chain. */
  | { mark: typeof PROTOCOL_MARK; type: "pick-step"; delta: 1 | -1 }
  /** Live motion inspector controls: playback speed (1 / 0.25 / 0.1), reduced-motion simulation, and replay trigger. */
  | { mark: typeof PROTOCOL_MARK; type: "motion"; speed?: number; reduced?: boolean; replay?: boolean }
  /** Host pushes synchronized cross-artboard prototype state into `window.__dcState`. */
  | { mark: typeof PROTOCOL_MARK; type: "dc-state-sync"; state: Record<string, unknown> }
  /** Answers a runtime's `hello`; the canvas sends it at the revision and with the caps it offers. */
  | { mark: typeof PROTOCOL_MARK; type: "welcome"; rev: number; caps: string[] };

/** A message to the runtime before the marker is added. */
export type RuntimeCommand = ToRuntime extends infer Message
  ? Message extends ToRuntime
    ? Omit<Message, "mark">
    : never
  : never;

const base = { mark: z.literal(PROTOCOL_MARK) };

/** Messages from a design's iframe. The design's own scripts can post too, so all of it is validated. */
/** A named element, and the index of the nearest named element around it (-1 for none). */
export const layerNodeSchema = z.object({ id: z.string().min(1).max(120), tag: z.string().max(40), parent: z.number().int().min(-1) });
export type LayerNode = z.infer<typeof layerNodeSchema>;

/** The selected element, as the Properties panel shows it. `rect` is in page coordinates. */
export const selectionSchema = z.object({
  id: z.string().max(120),
  tag: z.string().max(40),
  text: z.string().max(200),
  rect: rectSchema,
  styles: z.record(z.string().max(40), z.string().max(200)),
});
export type Selection = z.infer<typeof selectionSchema>;

export const fromRuntimeSchema = z.discriminatedUnion("type", [
  /** A runtime that speaks v2 announces itself before it is ready; v1 runtimes never send this. */
  z.object({ ...base, type: z.literal("hello"), rev: z.number().int().min(1), caps: runtimeCapsSchema }),
  z.object({ ...base, type: z.literal("ready"), height: z.number() }),
  z.object({ ...base, type: z.literal("size"), height: z.number() }),
  /**
   * `viewport` is the element's box in the iframe's viewport, for placing the comment box. The phone
   * viewer's annotate pick also carries the same fields as `anchor`: the comment it will become.
   */
  z.object({
    ...base,
    type: z.literal("pick"),
    picked: pickedSchema,
    viewport: rectSchema,
    anchor: pickedSchema.optional(),
    canExpand: z.boolean().optional(),
    canShrink: z.boolean().optional(),
  }),
  z.object({ ...base, type: z.literal("pin"), id: z.string(), viewport: rectSchema }),
  z.object({
    ...base,
    type: z.literal("wheel"),
    deltaX: z.number(),
    deltaY: z.number(),
    zoom: z.boolean(),
    x: z.number(),
    y: z.number(),
  }),
  /** The middle button went down at `x`, `y` (or came up) over the page; the canvas follows the drag itself. */
  z.object({ ...base, type: z.literal("pan"), phase: z.enum(["start", "end"]), x: z.number(), y: z.number() }),
  z.object({
    ...base,
    type: z.literal("key"),
    key: z.string().max(20),
    meta: z.boolean(),
    shift: z.boolean(),
  }),
  /** The Move tool moved a named element; `before` and `after` are its inline values. */
  z.object({ ...base, type: z.literal("moved"), dcId: z.string().min(1).max(120), before: moveStyleSchema, after: moveStyleSchema }),
  /** The Move tool was pressed on something it cannot move. */
  z.object({ ...base, type: z.literal("unmovable"), reason: z.enum(["no-id", "unit"]) }),
  /** The user finished editing a text node in the Move tool. */
  z.object({ ...base, type: z.literal("text-edited"), target: textTargetSchema, before: editTextSchema, after: editTextSchema }),
  /** How many elements of this page each listed variable drives. */
  z.object({ ...base, type: z.literal("tweak-uses"), counts: z.record(z.string().max(64), z.number().int().min(0)) }),
  /** The listed variables that drive the element under the pointer. */
  z.object({ ...base, type: z.literal("tweak-hover"), names: z.array(z.string().max(64)).max(40) }),
  /** A double click found no text the canvas can edit. */
  z.object({ ...base, type: z.literal("uneditable"), reason: z.enum(["no-text", "svg"]) }),
  /** Text editing started or ended; the canvas holds reloads of the page meanwhile. */
  z.object({ ...base, type: z.literal("editing"), on: z.boolean() }),
  /**
   * The phone page's zoom after a pinch or a host command. `active` is true while two fingers are
   * down, so the host can hold its paging; absent means the zoom settled.
   */
  z.object({
    ...base,
    type: z.literal("page-scale"),
    scale: pageZoomSchema,
    /** The body's translate in the frame's pixels, so the host can lay overlays on the page. */
    pan: z.object({ x: z.number(), y: z.number() }).optional(),
    active: z.boolean().optional(),
    gesturing: z.boolean().optional(),
  }),
  /** A click on a link or a `data-dc-link` element: another page of the design, or an artboard by id. */
  z
    .object({
      ...base,
      type: z.literal("navigate"),
      /** The page to show, e.g. `checkout.html`. */
      file: z.string().max(200).optional(),
      /** An artboard id, for interactions that jump between artboards of different files. */
      artboard: z.string().max(120).optional(),
    })
    .refine((message) => (message.file === undefined) !== (message.artboard === undefined), {
      message: "navigate carries either a file or an artboard",
    }),
  /** The page's named elements, while the Properties panel is open. */
  z.object({ ...base, type: z.literal("layers"), nodes: z.array(layerNodeSchema).max(2000) }),
  /** What the Move tool has selected on this page, while the Properties panel is open. */
  z.object({ ...base, type: z.literal("selection"), node: selectionSchema.nullable() }),
  /** Modifier key (Cmd/Ctrl) held inside the frame so the canvas shows the temporary-interact indicator. */
  z.object({ ...base, type: z.literal("interact-hold"), on: z.boolean() }),
  /** Cross-artboard shared prototype state mutated inside the iframe via `window.__dcState`. */
  z.object({ ...base, type: z.literal("dc-state-update"), state: z.record(z.string().max(120), z.unknown()) }),
  /** Single tap on non-interactive page background (used by mobile viewer to toggle immersive reading mode). */
  z.object({ ...base, type: z.literal("tap") }),
  /** Horizontal edge swipe gesture on phone viewer to navigate between artboards. */
  z.object({ ...base, type: z.literal("swipe"), delta: z.union([z.literal(-1), z.literal(1)]) }),
]);
export type FromRuntime = z.infer<typeof fromRuntimeSchema>;
