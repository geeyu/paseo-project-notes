const EXCERPT_CACHE_LIMIT = 1000;
const excerptCache = new Map<string, string>();

/** One-line preview of a body: whitespace and list markers collapse, so two lines show two lines of content. */
export function excerpt(body: string): string {
  if (!body) return "";
  const key = body.length <= 2000 ? body : body.slice(0, 2000);
  const cached = excerptCache.get(key);
  if (cached !== undefined) {
    excerptCache.delete(key);
    excerptCache.set(key, cached);
    return cached;
  }
  const text = key
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .split("\n").filter(line => !/^\s*(?:https?:\/\/|www\.|\/|~\/|\.{1,2}\/|[A-Za-z]:[\\/])\S*\s*$/i.test(line)).join("\n")
    .replace(/(^|\n)\s*(?:[-*•]|\d+[.)、])\s+/g, "$1")
    .replace(/\S+/g, token => {
      if (token.length <= 48) return token;
      // Chinese/Japanese/Korean prose has no spaces: its whole paragraph is one token, so leave it to the 240 cap.
      if (/[\u3400-\u9fff\u3040-\u30ff\uac00-\ud7af]/.test(token)) return token;
      const chars = Array.from(token);
      return chars.length > 48 ? `${chars.slice(0, 45).join("")}…` : token;
    })
    .replace(/\s+/g, " ").trim();
  const result = Array.from(text).slice(0, 240).join("");
  if (excerptCache.size >= EXCERPT_CACHE_LIMIT) {
    const oldest = excerptCache.keys().next().value;
    if (oldest !== undefined) excerptCache.delete(oldest);
  }
  excerptCache.set(key, result);
  return result;
}
