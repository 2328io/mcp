import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { ALL_SLUGS, DEFAULT_LOCALE, DOCS_NAV, isDocSlug, LOCALES, type DocHeading, type DocPage, type Locale } from "../src/docs/catalog.js";
import { integrationGuides } from "../src/docs/integration-guides.js";

type SnippetMap = Record<string, Partial<Record<string, string>>>;

const repositoryRoot = resolve(import.meta.dir, "..");
const sourceDirectory = resolve(process.env.DOCS_SOURCE_DIR ?? resolve(repositoryRoot, "../doc"));
const outputDirectory = resolve(repositoryRoot, "data/docs");
const localesOutputDirectory = join(outputDirectory, "locales");

function unquoteYamlValue(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed.slice(1, -1).replace(/\\"/gu, '"').replace(/\\\\/gu, "\\");
  }
  if (trimmed.length >= 2 && trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1).replace(/''/gu, "'");
  }
  return trimmed;
}

function parseFrontmatter(source: string, label: string): { title: string; description: string; body: string } {
  const normalized = source.replace(/\r\n/gu, "\n");
  const match = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/u.exec(normalized);
  if (!match) throw new Error(`Missing YAML frontmatter in ${label}`);

  const fields = new Map<string, string>();
  for (const line of (match[1] ?? "").split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const colon = trimmed.indexOf(":");
    if (colon <= 0) throw new Error(`Unsupported frontmatter line in ${label}: ${line}`);
    const key = trimmed.slice(0, colon).trim();
    const value = unquoteYamlValue(trimmed.slice(colon + 1));
    fields.set(key, value);
  }

  const title = fields.get("title");
  if (!title) throw new Error(`Missing frontmatter title in ${label}`);

  return {
    title,
    description: fields.get("description") ?? "",
    body: match[2] ?? "",
  };
}

function createGithubSlugger(): (value: string) => string {
  const occurrences = new Map<string, number>();
  return (value: string): string => {
    const base = value
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\s-]/gu, "")
      .trim()
      .replace(/\s+/gu, "-");
    const count = occurrences.get(base) ?? 0;
    occurrences.set(base, count + 1);
    return count === 0 ? base : `${base}-${String(count)}`;
  };
}

function extractHeadingsAndStripAnchors(markdown: string): { headings: DocHeading[]; content: string } {
  const lines = markdown.split("\n");
  const headings: DocHeading[] = [];
  const output: string[] = [];
  const slugify = createGithubSlugger();
  let inCodeBlock = false;

  for (const line of lines) {
    if (line.trim().startsWith("```")) {
      inCodeBlock = !inCodeBlock;
      output.push(line);
      continue;
    }
    if (inCodeBlock) {
      output.push(line);
      continue;
    }

    const match = /^(#{2,4})\s+(.+?)(?:\s*\{#([^}\s]+)\})?\s*$/u.exec(line);
    if (match) {
      const hashes = match[1] ?? "##";
      const rawTitle = match[2] ?? "";
      const explicitAnchor = match[3];
      const text = rawTitle.replace(/[`*_]/gu, "").trim();
      headings.push({
        level: hashes.length,
        text,
        slug: explicitAnchor ?? slugify(text),
      });
      output.push(explicitAnchor ? `${hashes} ${rawTitle}`.trimEnd() : line);
    } else {
      output.push(line);
    }
  }

  return { headings, content: output.join("\n") };
}

function attribute(source: string, name: string): string | null {
  return new RegExp(`${name}="([^"]*)"`, "u").exec(source)?.[1] ?? null;
}

function expandCodeSnippets(markdown: string, snippets: SnippetMap): string {
  return markdown.replace(
    /<CodeSnippet\s+name="([^"]+)"\s+langs="([^"]+)"\s*\/>/gu,
    (_, name: string, languages: string) => {
      const snippet = snippets[name];
      if (!snippet) throw new Error(`Unknown CodeSnippet '${name}'`);

      return languages
        .split(",")
        .map((language) => language.trim())
        .map((language) => {
          const code = snippet[language];
          return code ? `#### ${language}\n\n\`\`\`${language}\n${code}\n\`\`\`` : "";
        })
        .filter(Boolean)
        .join("\n\n");
    },
  );
}

function toAgentMarkdown(content: string, snippets: SnippetMap): string {
  return expandCodeSnippets(content, snippets)
    .replace(/<Callout\s+type="(\w+)">([\s\S]*?)<\/Callout>/gu, (_, type: string, body: string) =>
      body
        .trim()
        .split("\n")
        .map((line: string, index: number) => `> ${index === 0 ? `**${type.toUpperCase()}:** ` : ""}${line}`)
        .join("\n"),
    )
    .replace(/<Callout>([\s\S]*?)<\/Callout>/gu, (_, body: string) =>
      body.trim().split("\n").map((line: string) => `> ${line}`).join("\n"),
    )
    .replace(/<TryIt\s+endpoint="([^"]+)"\s*\/?>/gu, (_, endpoint: string) => `#### Interactive request: \`${endpoint}\``)
    .replace(/<CodeTabs\b[^>]*>/gu, "")
    .replace(/<\/CodeTabs>/gu, "")
    .replace(/<Param\s+([^>]+?)\s*\/>/gu, (_, attrs: string) => {
      const name = attribute(attrs, "name") ?? "parameter";
      const type = attribute(attrs, "type") ?? "string";
      const required = /\brequired\b/u.test(attrs) ? ", required" : "";
      const values = attribute(attrs, "values");
      return `- \`${name}\` (${type}${required})${values ? `: ${values}` : ""}`;
    })
    .replace(/<EnumValues\s+([^>]+?)\s*\/>/gu, (_, attrs: string) => {
      const values = attribute(attrs, "values");
      return values ? values.split(",").map((value) => `\`${value.trim()}\``).join(", ") : "";
    })
    .replace(/<InputValue\s+[^>]+?\s*\/>/gu, "")
    .replace(/<Endpoint\s+method="(\w+)"\s+path="([^"]+)"\s*\/>/gu, "`$1 $2`")
    .replace(/<Credentials\s*\/>/gu, "> Use your project UUID and the endpoint-appropriate API key from the merchant dashboard.")
    .replace(/<\/?(?:TwoCol|TwoColAside|TryIt)>/gu, "")
    .replace(/\]\(\/docs\//gu, "](/api/")
    .replace(/\n{3,}/gu, "\n\n")
    .trim();
}

async function loadSnippets(docRoot: string): Promise<SnippetMap> {
  const snippetFile = join(docRoot, "src/lib/code-snippets.ts");
  if (!existsSync(snippetFile)) {
    throw new Error(`Could not find code snippets at ${snippetFile}`);
  }
  const moduleUrl = pathToFileURL(snippetFile).href;
  const imported = await import(moduleUrl) as { snippets?: SnippetMap };
  if (!imported.snippets) throw new Error(`Expected 'snippets' export in ${snippetFile}`);
  return imported.snippets;
}

async function main(): Promise<void> {
  const contentRoot = join(sourceDirectory, "content");
  if (!existsSync(contentRoot)) {
    throw new Error(`Documentation source content directory not found: ${contentRoot}. Set DOCS_SOURCE_DIR to the 2328 doc repository.`);
  }

  const snippets = await loadSnippets(sourceDirectory);
  mkdirSync(localesOutputDirectory, { recursive: true });

  for (const guide of Object.values(integrationGuides)) {
    for (const slug of guide.docs) {
      if (!isDocSlug(slug)) {
        throw new Error(`Integration guide '${guide.useCase}' references unknown slug '${slug}'`);
      }
    }
  }

  let totalDocuments = 0;

  for (const locale of LOCALES) {
    const pages: DocPage[] = [];
    for (const slug of ALL_SLUGS) {
      const candidatePaths: { locale: Locale; path: string }[] = [
        { locale, path: join(contentRoot, locale, `${slug}.mdx`) },
        { locale: DEFAULT_LOCALE, path: join(contentRoot, DEFAULT_LOCALE, `${slug}.mdx`) },
      ];
      const match = candidatePaths.find((candidate) => existsSync(candidate.path));
      if (!match) throw new Error(`Missing documentation source for ${locale}/${slug}`);

      const raw = readFileSync(match.path, "utf8");
      const { title, description, body } = parseFrontmatter(raw, `${match.locale}/${slug}.mdx`);
      const { headings, content } = extractHeadingsAndStripAnchors(body);
      const markdown = toAgentMarkdown(content, snippets);

      if (/<(?:CodeSnippet|Callout|TryIt|Param|EnumValues|Endpoint|Credentials|TwoCol)\b/u.test(markdown)) {
        throw new Error(`Unexpanded MDX component remained in ${match.locale}/${slug}.mdx`);
      }

      pages.push({
        slug,
        locale: match.locale,
        title,
        description,
        headings,
        markdown,
      });
      totalDocuments += 1;
    }

    writeFileSync(join(localesOutputDirectory, `${locale}.json`), `${JSON.stringify(pages, null, 2)}\n`, "utf8");
  }

  const indexDocument = {
    defaultLocale: DEFAULT_LOCALE,
    locales: [...LOCALES],
    sections: DOCS_NAV.map((section) => ({ title: section.title, slugs: [...section.slugs] })),
    slugs: [...ALL_SLUGS],
  };
  writeFileSync(join(outputDirectory, "index.json"), `${JSON.stringify(indexDocument, null, 2)}\n`, "utf8");

  console.log(`Synced ${String(totalDocuments)} documentation pages across ${String(LOCALES.length)} locales into ${outputDirectory}`);
}

await main();
