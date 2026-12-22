/** Whether this client can open a file picker: the web and desktop apps, not the phone apps. */
export const canPickFiles = typeof document !== "undefined" && typeof document.createElement === "function";

/** Asks the user for a zip. Resolves null when they cancel (where the browser says so). */
export function pickZip(): Promise<File | null> {
  // The phone apps have no document; there is nothing to pick with and nothing to open.
  if (!canPickFiles) return Promise.resolve(null);
  return new Promise((resolve) => {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = ".zip,application/zip";
    input.style.display = "none";
    const done = (file: File | null) => {
      input.remove();
      resolve(file);
    };
    input.addEventListener("change", () => done(input.files?.[0] ?? null));
    input.addEventListener("cancel", () => done(null));
    document.body.append(input);
    input.click();
  });
}

export async function fileToBase64(file: Blob): Promise<string> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  let binary = "";
  for (let at = 0; at < bytes.length; at += 0x8000) binary += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
  return btoa(binary);
}

/** Triggers a browser download for a base64-encoded zip payload. */
export function downloadZipBase64(fileName: string, base64: string): boolean {
  if (!canPickFiles || typeof atob !== "function" || typeof URL === "undefined" || typeof URL.createObjectURL !== "function") return false;
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  const url = URL.createObjectURL(new Blob([bytes], { type: "application/zip" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = fileName;
  link.style.display = "none";
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
  return true;
}

