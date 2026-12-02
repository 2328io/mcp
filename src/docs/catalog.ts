import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

export const LOCALES = [
  "en",
  "zh",
  "es",
  "pt",
  "ru",
  "ar",
  "fr",
  "de",
  "ja",
  "tr",
  "it",
  "pl",
  "uk",
  "ko",
  "nl",
  "sv",
  "id",
  "th",
  "vi",
  "hi",
] as const;

export type Locale = (typeof LOCALES)[number];

export const DEFAULT_LOCALE: Locale = "en";

export const DOCS_NAV = [
  {
    title: "Introduction",
    slugs: ["general", "authentication", "references", "webhooks", "ai-integration"],
  },
  {
    title: "Payments and Payouts",
    slugs: ["payments", "payouts", "static-wallets"],
  },
  {
    title: "Converts",
    slugs: ["converts"],
  },
  {
    title: "Info",
    slugs: ["directions", "balance", "exchange-rates"],
  },
] as const;

export const ALL_SLUGS = DOCS_NAV.flatMap((section) => [...section.slugs]);

export type DocSlug = (typeof ALL_SLUGS)[number];

export function isDocSlug(value: string): value is DocSlug {
  return (ALL_SLUGS as readonly string[]).includes(value);
}

export interface DocHeading {
  level: number;
  text: string;
  slug: string;
}

export interface DocPage {
  slug: string;
  locale: Locale;
  title: string;
  description: string;
  headings: DocHeading[];
  markdown: string;
}

const localeCache = new Map<Locale, readonly DocPage[]>();
let resolvedDocsDirectory: string | undefined;

export function resolveDocsDataDirectory(): string {
  if (resolvedDocsDirectory) return resolvedDocsDirectory;

  const candidates = [
    resolve(import.meta.dir, "../data/docs"),
    resolve(import.meta.dir, "../../data/docs"),
    resolve(process.cwd(), "data/docs"),
  ];

  let cursor = import.meta.dir;
  for (let depth = 0; depth < 5; depth += 1) {
    candidates.push(join(cursor, "data/docs"));
    const parent = dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }

  for (const candidate of candidates) {
    if (existsSync(join(candidate, "index.json"))) {
      resolvedDocsDirectory = candidate;
      return candidate;
    }
  }

  throw new Error("Bundled documentation corpus not found (expected data/docs/index.json)");
}

export function isLocale(value: string): value is Locale {
  return (LOCALES as readonly string[]).includes(value);
}

export function loadLocaleDocs(locale: Locale): readonly DocPage[] {
  const cached = localeCache.get(locale);
  if (cached) return cached;

  const filePath = join(resolveDocsDataDirectory(), "locales", `${locale}.json`);
  if (!existsSync(filePath)) {
    if (locale !== DEFAULT_LOCALE) return loadLocaleDocs(DEFAULT_LOCALE);
    throw new Error(`Missing English documentation corpus at ${filePath}`);
  }

  const parsed = JSON.parse(readFileSync(filePath, "utf8")) as DocPage[];
  localeCache.set(locale, parsed);
  return parsed;
}

export function getDoc(slug: string, locale: Locale = DEFAULT_LOCALE): DocPage | null {
  const localized = loadLocaleDocs(locale).find((doc) => doc.slug === slug);
  if (localized) return localized;
  if (locale !== DEFAULT_LOCALE) {
    return loadLocaleDocs(DEFAULT_LOCALE).find((doc) => doc.slug === slug) ?? null;
  }
  return null;
}

export function getAllDocs(locale: Locale = DEFAULT_LOCALE): DocPage[] {
  return ALL_SLUGS
    .map((slug) => getDoc(slug, locale))
    .filter((doc): doc is DocPage => doc !== null);
}

export function docPublicPath(locale: Locale, slug: string, anchor?: string | null): string {
  const prefix = locale === DEFAULT_LOCALE ? "" : `/${locale}`;
  return `${prefix}/api/${slug}${anchor ? `#${anchor}` : ""}`;
}

export function docPublicUrl(
  docsSiteUrl: string,
  locale: Locale,
  slug: string,
  anchor?: string | null,
): string {
  const baseUrl = docsSiteUrl.replace(/\/$/u, "");
  return `${baseUrl}${docPublicPath(locale, slug, anchor)}`;
}

function rewriteDocUrls(markdown: string, locale: Locale, docsSiteUrl?: string, docsMcpUrl?: string): string {
  let result = markdown;
  if (docsMcpUrl) {
    result = result.replaceAll("https://doc.2328.io/mcp", docsMcpUrl);
  }
  if (docsSiteUrl) {
    const baseUrl = docsSiteUrl.replace(/\/$/u, "");
    const localePrefix = locale === DEFAULT_LOCALE ? "" : `/${locale}`;
    result = result
      .replaceAll("https://doc.2328.io/", `${baseUrl}/`)
      .replaceAll("https://doc.2328.io", `${baseUrl}/api`)
      .replace(/\]\(\/docs\//gu, `](${baseUrl}${localePrefix}/api/`);
  }
  return result;
}

export function renderDocMarkdown(
  slug: string,
  locale: Locale = DEFAULT_LOCALE,
  docsMcpUrl?: string,
  docsSiteUrl?: string,
): string | null {
  const doc = getDoc(slug, locale);
  if (!doc) return null;

  const lines = [`# ${doc.title}`, ""];
  if (doc.description) lines.push(`> ${doc.description}`, "");
  lines.push(rewriteDocUrls(doc.markdown, locale, docsSiteUrl, docsMcpUrl));
  return lines.join("\n").trim();
}

export function renderFullDocumentation(
  locale: Locale = DEFAULT_LOCALE,
  docsMcpUrl?: string,
  docsSiteUrl?: string,
): string {
  const sections = ALL_SLUGS
    .map((slug) => renderDocMarkdown(slug, locale, docsMcpUrl, docsSiteUrl))
    .filter((section): section is string => section !== null);

  return [
    "# 2328.io API Documentation",
    "",
    "> Integration reference for payments, direct-address H2H flows, static wallets, payouts, conversions, webhooks, and operational edge cases.",
    "",
    ...sections.flatMap((section, index) => (index === 0 ? [section] : ["---", "", section])),
  ].join("\n");
}
