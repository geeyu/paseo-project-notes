import { normalizeTags, tagKey } from "./organize";

/** What a new note's body can tell us before any model runs. */
export interface InferInput {
  body: string;
  title?: string;
  kind: "task" | "prompt" | "idea";
  pools: readonly { id: string; name: string }[];
  modules: readonly { id: string; poolId: string; name: string }[];
  knownTags: readonly string[];
}

export type InferWorkType = "requirement" | "bug" | "chore";

export interface InferResult {
  title: string;
  workType: InferWorkType;
  priority: "normal" | "high";
  tags: string[];
  poolId: string | null;
  moduleId: string | null;
}

const IMAGE = /!\[[^\]]*]\([^)]*\)/g;
const LINK = /\[([^\]]*)]\([^)]*\)/g;
const URL = /(?:https?:\/\/|www\.)[^\s<>()，。；、！？【】（）]+/gi;
const LEADING_MARKER = /^\s*(?:#{1,6}|[-*+>]|\d+[.)])\s+/;
const EMPHASIS = /[*_~`]/g;
const SENTENCE_END = /[。！？.!?]/;
const PATH_ONLY = /^[\w.~:/\\-]+$/;

const MAX_TITLE = 60;
const MAX_TAGS = 12;
const MAX_KNOWN_TAGS = 3;
const MAX_TAG_LENGTH = 24;

const BUG_WORDS = /修复|报错|崩溃|闪退|白屏|卡死|卡住|卡顿|异常|失败|错误|缺陷|漏洞|不生效|失效|无效|不一致|不符合|不对|打不开|没反应|点不动|无法|不能|错乱|丢失|bug|error|crash|regression/i;
const CHORE_WORDS = /升级|重构|文档|整理|清理|依赖/;
const HIGH_WORDS = /P0|线上|崩溃|阻塞|紧急|全部失败/i;
const BODY_TAG = /#([^\s#，。；、,.;:!?！？()（）[\]【】]+)/gu;

/** Markdown syntax and bare URLs out, visible text in. */
function cleanLine(line: string): string {
  return line
    .replace(IMAGE, " ")
    .replace(LINK, "$1")
    .replace(URL, " ")
    .replace(LEADING_MARKER, "")
    .replace(EMPHASIS, "")
    .replace(/\s+/g, " ")
    .trim();
}

/** First meaningful line's first sentence: what a card would be called if the person left the title empty. */
function inferTitle(body: string): string {
  for (const raw of body.split(/\r?\n/)) {
    const line = cleanLine(raw);
    if (!line) continue;
    if (PATH_ONLY.test(line) && /[/\\]/.test(line)) continue;
    const end = line.search(SENTENCE_END);
    return Array.from((end === -1 ? line : line.slice(0, end)).trim()).slice(0, MAX_TITLE).join("").trim();
  }
  return "";
}

function bodyTags(body: string): string[] {
  const tags: string[] = [];
  const seen = new Set<string>();
  for (const match of body.matchAll(BODY_TAG)) {
    const tag = match[1]?.trim().slice(0, MAX_TAG_LENGTH);
    if (!tag) continue;
    const key = tagKey(tag);
    if (seen.has(key)) continue;
    seen.add(key);
    tags.push(tag);
    if (tags.length >= MAX_TAGS) break;
  }
  return tags;
}

/** One unique name hit is a placement; two notes called the same module tell us nothing. */
function uniqueName<T extends { name: string }>(entries: readonly T[], text: string): T | null {
  const hits = entries.filter(entry => {
    const name = entry.name.trim();
    return name.length > 0 && text.includes(name);
  });
  return hits.length === 1 ? hits[0]! : null;
}

/** Local, dependency-free guess: no model, no translation, no I/O. */
export function inferFields(input: InferInput): InferResult {
  const body = input.body ?? "";
  const text = `${input.title ?? ""}\n${body}`;

  const workType: InferWorkType = BUG_WORDS.test(text) ? "bug" : CHORE_WORDS.test(text) ? "chore" : "requirement";
  const priority: InferResult["priority"] = HIGH_WORDS.test(text) ? "high" : "normal";

  const tags = bodyTags(body);
  // Known tags are only a hint: keep at most three of the ones the text actually mentions.
  let knownAdded = 0;
  for (const raw of input.knownTags) {
    if (knownAdded >= MAX_KNOWN_TAGS) break;
    const tag = raw.trim();
    if (!tag || !text.includes(tag)) continue;
    if (tags.some(existing => tagKey(existing) === tagKey(tag))) continue;
    tags.push(tag);
    knownAdded++;
  }

  const moduleMatch = uniqueName(input.modules, text);
  let moduleId: string | null = null;
  let poolId: string | null = null;
  if (moduleMatch) {
    moduleId = moduleMatch.id;
    if (input.pools.some(pool => pool.id === moduleMatch.poolId)) poolId = moduleMatch.poolId;
  } else {
    poolId = uniqueName(input.pools, text)?.id ?? null;
  }

  return { title: inferTitle(body), workType, priority, tags: normalizeTags(tags), poolId, moduleId };
}
