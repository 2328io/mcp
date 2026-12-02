import { docPublicPath, getAllDocs, type Locale } from "./catalog.js";

export interface DocsSearchResult {
  slug: string;
  title: string;
  heading: string | null;
  anchor: string | null;
  excerpt: string;
  score: number;
  uri: string;
  url: string;
}

interface RawChunk {
  slug: string;
  title: string;
  heading: string | null;
  anchor: string | null;
  description: string;
  searchable: string;
  text: string;
  uri: string;
  path: string;
}

const chunkCache = new Map<Locale, readonly RawChunk[]>();

function plainText(markdown: string): string {
  return markdown
    .replace(/```[\s\S]*?```/gu, " ")
    .replace(/`([^`]+)`/gu, "$1")
    .replace(/\[([^\]]+)\]\([^)]+\)/gu, "$1")
    .replace(/<[^>]+>/gu, " ")
    .replace(/[#>*_~|]/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
}

function chunksForLocale(locale: Locale): readonly RawChunk[] {
  const cached = chunkCache.get(locale);
  if (cached) return cached;

  const built = getAllDocs(locale).flatMap((doc) => {
    const lines = doc.markdown.split("\n");
    const result: RawChunk[] = [];
    let heading: string | null = null;
    let anchor: string | null = null;
    let body: string[] = [];

    const push = () => {
      const text = plainText(body.join("\n"));
      if (!text) return;
      result.push({
        slug: doc.slug,
        title: doc.title,
        heading,
        anchor,
        description: doc.description,
        text,
        searchable: `${doc.title} ${doc.description} ${heading ?? ""} ${text}`.toLowerCase(),
        // Resource templates address whole pages; keep section anchors on the public URL only.
        uri: `docs://2328/${locale}/${doc.slug}`,
        path: docPublicPath(locale, doc.slug, anchor),
      });
    };

    for (const line of lines) {
      const match = /^##\s+(.+?)(?:\s+\{#([^}]+)\})?$/u.exec(line);
      if (match) {
        push();
        const headingText = match[1]?.replace(/[`*_]/gu, "").trim() ?? "";
        heading = headingText;
        anchor = match[2] ?? doc.headings.find((item) => item.text === headingText)?.slug ?? null;
        body = [];
      } else {
        body.push(line);
      }
    }
    push();
    return result;
  });

  chunkCache.set(locale, built);
  return built;
}

function buildExcerpt(text: string, terms: string[]): string {
  const lower = text.toLowerCase();
  const positions = terms
    .map((term) => lower.indexOf(term))
    .filter((index) => index >= 0)
    .sort((a, b) => a - b);
  if (positions.length === 0) return text.slice(0, 520);

  const windows: [number, number][] = [];
  for (const position of positions) {
    const start = Math.max(0, position - 110);
    const end = Math.min(text.length, position + 260);
    const previous = windows.at(-1);
    if (previous && start <= previous[1] + 40) previous[1] = Math.max(previous[1], end);
    else windows.push([start, end]);
  }

  return windows
    .map(([start, end]) => `${start > 0 ? "…" : ""}${text.slice(start, end).trim()}${end < text.length ? "…" : ""}`)
    .join(" ")
    .slice(0, 760);
}

export function searchDocumentation(
  query: string,
  locale: Locale,
  limit = 8,
  docsSiteUrl = "https://2328.io",
): DocsSearchResult[] {
  const normalized = query.trim().toLowerCase();
  const terms = [...new Set(normalized.split(/[^\p{L}\p{N}_.-]+/u).filter((term) => term.length >= 2))];
  if (terms.length === 0) return [];

  const baseUrl = docsSiteUrl.replace(/\/$/u, "");

  return chunksForLocale(locale)
    .map((chunk) => {
      const title = chunk.title.toLowerCase();
      const heading = chunk.heading?.toLowerCase() ?? "";
      let score = chunk.searchable.includes(normalized) ? 30 : 0;
      for (const term of terms) {
        if (title.includes(term)) score += 12;
        if (heading.includes(term)) score += 9;
        if (chunk.description.toLowerCase().includes(term)) score += 6;
        score += Math.min(5, chunk.searchable.split(term).length - 1);
      }
      return { chunk, score };
    })
    .filter(({ chunk, score }) => score > 0 && terms.every((term) => chunk.searchable.includes(term)))
    .sort((a, b) => b.score - a.score || a.chunk.slug.localeCompare(b.chunk.slug))
    .slice(0, Math.max(1, Math.min(limit, 20)))
    .map(({ chunk, score }) => ({
      slug: chunk.slug,
      title: chunk.title,
      heading: chunk.heading,
      anchor: chunk.anchor,
      excerpt: buildExcerpt(chunk.text, terms),
      score,
      uri: chunk.uri,
      url: `${baseUrl}${chunk.path}`,
    }));
}
