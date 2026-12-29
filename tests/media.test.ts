import { mkdir, mkdtemp, readdir, rm, symlink, truncate, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { bodyMediaRefs, MEDIA_MAX_BYTES, parseMediaRef, removeMediaRef, splitBody } from "../shared/media";
import { imageSize, readMedia, saveMedia, saveMediaFromPath, sniffMedia } from "../server/media";

const hash = "a".repeat(64);

/** A minimal PNG header: signature, IHDR length/type, width, height. Enough for size and type sniffing. */
function png(width: number, height: number): Buffer {
  const bytes = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(bytes, 0);
  bytes.writeUInt32BE(13, 8);
  bytes.write("IHDR", 12, "ascii");
  bytes.writeUInt32BE(width, 16);
  bytes.writeUInt32BE(height, 20);
  return bytes;
}

function gif(width: number, height: number): Buffer {
  const bytes = Buffer.alloc(13);
  bytes.write("GIF89a", 0, "ascii");
  bytes.writeUInt16LE(width, 6);
  bytes.writeUInt16LE(height, 8);
  return bytes;
}

function jpeg(width: number, height: number): Buffer {
  // SOI, APP0 (4 bytes), then SOF0 with the frame size.
  const bytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x00, 0x00, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x00, 0x00, 0x00, 0x00]);
  bytes.writeUInt16BE(height, 13);
  bytes.writeUInt16BE(width, 15);
  return bytes;
}

function webp(width: number, height: number): Buffer {
  const bytes = Buffer.alloc(30);
  bytes.write("RIFF", 0, "ascii");
  bytes.writeUInt32LE(22, 4);
  bytes.write("WEBP", 8, "ascii");
  bytes.write("VP8X", 12, "ascii");
  bytes.writeUInt32LE(10, 16);
  bytes.writeUIntLE(width - 1, 24, 3);
  bytes.writeUIntLE(height - 1, 27, 3);
  return bytes;
}

describe("media references", () => {
  it("parses only the strict media/<hash>.<ext> shape", () => {
    expect(parseMediaRef(`media/${hash}.png`)).toEqual({ hash, extension: "png" });
    for (const bad of [`media/${hash}.svg`, `../media/${hash}.png`, `/media/${hash}.png`, `media/${hash}.png/x`, `media/${hash}`, "media/x.png"]) {
      expect(parseMediaRef(bad)).toBeNull();
    }
  });

  it("splits a body into text and image segments, keeping unknown refs as text", () => {
    const body = `看这张图\n\n![截图](media/${hash}.png)\n\n以及旧格式 ![x](media/zzz.png)`;
    expect(splitBody(body)).toEqual([
      { kind: "text", text: `看这张图\n\n` },
      { kind: "image", ref: `media/${hash}.png`, alt: "截图" },
      { kind: "text", text: `\n\n以及旧格式 ![x](media/zzz.png)` },
    ]);
    expect(bodyMediaRefs(body)).toEqual([`media/${hash}.png`]);
  });

  it("removes the picture even after its alt text was edited, leaving the rest of the body alone", () => {
    const body = `开头\n\n![改过的说明](media/${hash}.png)\n\n结尾 ![x](media/${"b".repeat(64)}.gif)`;
    expect(removeMediaRef(body, `media/${hash}.png`)).toBe(`开头\n\n结尾 ![x](media/${"b".repeat(64)}.gif)`);
  });
});

describe("image sniffing and dimensions", () => {
  it("measures every accepted format", () => {
    expect(imageSize(png(640, 480))).toEqual({ width: 640, height: 480 });
    expect(imageSize(gif(120, 90))).toEqual({ width: 120, height: 90 });
    expect(imageSize(jpeg(1024, 768))).toEqual({ width: 1024, height: 768 });
    expect(imageSize(webp(800, 600))).toEqual({ width: 800, height: 600 });
  });

  it("rejects a file whose bytes do not match its declared extension", () => {
    const bytes = png(10, 10);
    expect(sniffMedia(bytes, "png")).toBe(true);
    expect(sniffMedia(bytes, "jpg")).toBe(false);
    expect(sniffMedia(bytes, "gif")).toBe(false);
    expect(sniffMedia(bytes, "webp")).toBe(false);
  });
});

describe("media store", () => {
  let root = "";
  afterEach(async () => { if (root) await rm(root, { recursive: true, force: true }); });

  it("stores by content hash, so the same image is written once, and reads it back", async () => {
    root = await mkdtemp(join(tmpdir(), "project-notes-media-"));
    const data = png(32, 16).toString("base64");
    const ref = await saveMedia(root, "image/png", data);
    expect(ref).toMatch(new RegExp(`^media/[a-f0-9]{64}\\.png$`));
    expect(await saveMedia(root, "image/png", data)).toBe(ref);
    expect(await readdir(join(root, "media"))).toEqual([ref.split("/")[1]]);
    const image = await readMedia(root, ref);
    expect(image).toMatchObject({ ref, width: 32, height: 16, dataUrl: `data:image/png;base64,${data}` });
  });

  it("stores an image the file picker chose, reading the bytes from its path", async () => {
    root = await mkdtemp(join(tmpdir(), "project-notes-media-"));
    const file = join(root, "shot.png");
    await writeFile(file, png(8, 4));
    const ref = await saveMediaFromPath(root, file);
    expect(ref).toMatch(new RegExp(`^media/[a-f0-9]{64}\\.png$`));
    expect(await readMedia(root, ref)).toMatchObject({ width: 8, height: 4 });
    await expect(saveMediaFromPath(root, join(root, "notes.txt"))).rejects.toThrow("不支持的图片类型");
  });

  it("rejects an oversized picked file from stat before reading its bytes", async () => {
    root = await mkdtemp(join(tmpdir(), "project-notes-media-"));
    const file = join(root, "huge.png");
    await writeFile(file, "");
    await truncate(file, MEDIA_MAX_BYTES + 1);
    await expect(saveMediaFromPath(root, file)).rejects.toThrow(/5 MB/);
    await expect(readdir(root)).resolves.toEqual(["huge.png"]);
  });

  it("refuses unsupported types, empty payloads and files that lie about their format", async () => {
    root = await mkdtemp(join(tmpdir(), "project-notes-media-"));
    await expect(saveMedia(root, "image/svg+xml", Buffer.from("<svg/>").toString("base64"))).rejects.toThrow("不支持的图片类型");
    await expect(saveMedia(root, "image/png", "")).rejects.toThrow("图片内容为空");
    await expect(saveMedia(root, "image/png", Buffer.from("not a png").toString("base64"))).rejects.toThrow("文件内容不是");
  });

  it("blocks ~/.paseo internals, expanded credential paths, and enforces optional allowedRoots via realpath", async () => {
    root = await mkdtemp(join(tmpdir(), "project-notes-media-sec-"));
    const storage = join(root, "storage");
    const fakePaseo = join(root, "fake-paseo");
    const allowedDir = join(root, "allowed");
    const outsideDir = join(root, "outside");
    await mkdir(join(fakePaseo, "internal"), { recursive: true });
    await mkdir(allowedDir, { recursive: true });
    await mkdir(outsideDir, { recursive: true });

    const env = { PASEO_HOME: fakePaseo };

    // 1. Files inside PASEO_HOME / ~/.paseo (even real PNGs) are blocked directly and via symlink
    const paseoPng = join(fakePaseo, "internal", "avatar.png");
    await writeFile(paseoPng, png(16, 16));
    await expect(saveMediaFromPath(storage, paseoPng, { env })).rejects.toThrow(/敏感/);

    const paseoLink = join(allowedDir, "sneaky-paseo.png");
    await symlink(paseoPng, paseoLink);
    await expect(saveMediaFromPath(storage, paseoLink, { env, allowedRoots: [allowedDir] })).rejects.toThrow(/敏感/);
    await expect(saveMediaFromPath(storage, join(homedir(), ".paseo", "plugin-data", "x.png"), { env })).rejects.toThrow(/敏感/);

    // 2. Expanded credential paths from shared isSensitivePath are blocked via realpath
    await mkdir(join(allowedDir, ".config", "gcloud"), { recursive: true });
    const gcloudPng = join(allowedDir, ".config", "gcloud", "token.png");
    await writeFile(gcloudPng, png(16, 16));
    const gcloudLink = join(allowedDir, "ok-name.png");
    await symlink(gcloudPng, gcloudLink);
    await expect(saveMediaFromPath(storage, gcloudLink, { env, allowedRoots: [allowedDir] })).rejects.toThrow(/敏感/);

    // 3. Optional allowedRoots confines both direct paths and symlink targets
    const okInAllowed = join(allowedDir, "good.png");
    const outsidePng = join(outsideDir, "outside.png");
    const escapeLink = join(allowedDir, "escape.png");
    await writeFile(okInAllowed, png(20, 10));
    await writeFile(outsidePng, png(20, 10));
    await symlink(outsidePng, escapeLink);

    const saved = await saveMediaFromPath(storage, okInAllowed, { env, allowedRoots: [allowedDir] });
    expect(saved).toMatch(/^media\/[a-f0-9]{64}\.png$/);
    await expect(saveMediaFromPath(storage, outsidePng, { env, allowedRoots: [allowedDir] })).rejects.toThrow(/允许范围/);
    await expect(saveMediaFromPath(storage, escapeLink, { env, allowedRoots: [allowedDir] })).rejects.toThrow(/允许范围/);
  });
});
