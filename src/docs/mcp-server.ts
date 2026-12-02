import { McpServer, ResourceTemplate } from "@modelcontextprotocol/server";
import { z } from "zod";
import { VERSION } from "../version.js";
import {
  ALL_SLUGS,
  DEFAULT_LOCALE,
  docPublicUrl,
  DOCS_NAV,
  getDoc,
  isDocSlug,
  isLocale,
  LOCALES,
  renderDocMarkdown,
  renderFullDocumentation,
  type Locale,
} from "./catalog.js";
import { integrationGuides, integrationUseCases, type IntegrationUseCase } from "./integration-guides.js";
import { searchDocumentation } from "./search.js";

export interface DocsMcpOptions {
  docsSiteUrl: string;
  docsMcpUrl: string;
  walletMcpUrl?: string;
}

const localeSchema = z
  .enum(LOCALES)
  .default(DEFAULT_LOCALE)
  .describe("Documentation locale; falls back to English when a page is not translated.");
const slugSchema = z.enum(ALL_SLUGS as [string, ...string[]]);
const useCaseSchema = z.enum(integrationUseCases);
const cacheHint = { ttlMs: 3_600_000, cacheScope: "public" as const };

const docSummarySchema = z.object({
  slug: z.string(),
  title: z.string(),
  description: z.string(),
  uri: z.string(),
  url: z.string(),
});

const searchResultSchema = z.object({
  slug: z.string(),
  title: z.string(),
  heading: z.string().nullable(),
  anchor: z.string().nullable(),
  excerpt: z.string(),
  score: z.number(),
  uri: z.string(),
  url: z.string(),
});

function docsFor(locale: Locale, docsSiteUrl: string) {
  return ALL_SLUGS.flatMap((slug) => {
    const doc = getDoc(slug, locale);
    return doc ? [{
      slug,
      title: doc.title,
      description: doc.description,
      uri: `docs://2328/${locale}/${slug}`,
      url: docPublicUrl(docsSiteUrl, locale, slug),
    }] : [];
  });
}

function asString(value: string | string[] | undefined): string {
  if (Array.isArray(value)) return value[0] ?? "";
  return value ?? "";
}

function guideAsText(useCase: IntegrationUseCase, docsSiteUrl: string, stack?: string): string {
  const guide = integrationGuides[useCase];
  const request = Object.entries(guide.requestShape)
    .map(([field, description]) => `- \`${field}\`: ${description}`)
    .join("\n");
  const numbered = (items: string[]) => items.map((item, index) => `${String(index + 1)}. ${item}`).join("\n");
  const bullets = (items: string[]) => items.map((item) => `- ${item}`).join("\n");
  const docs = guide.docs.map((slug) => `- ${docPublicUrl(docsSiteUrl, DEFAULT_LOCALE, slug)}`).join("\n");
  return [
    `# ${guide.title}`,
    "",
    guide.summary,
    ...(stack ? ["", `Target stack: **${stack}**`] : []),
    "",
    "## Request shape",
    "",
    request,
    "",
    "## Implementation sequence",
    "",
    numbered(guide.steps),
    "",
    "## Edge cases",
    "",
    bullets(guide.edgeCases),
    "",
    "## Acceptance checks",
    "",
    bullets(guide.acceptanceChecks),
    "",
    "## Authoritative documentation",
    "",
    docs,
  ].join("\n");
}

export function createDocsMcpServer(options: DocsMcpOptions): McpServer {
  const docsSiteUrl = options.docsSiteUrl.replace(/\/$/u, "");
  const docsMcpUrl = options.docsMcpUrl;
  const walletMcpUrl = options.walletMcpUrl;

  const server = new McpServer(
    {
      name: "2328 Documentation",
      version: VERSION,
      title: "2328.io Documentation MCP",
      description: "Public, read-only integration knowledge for the 2328.io payment platform.",
      websiteUrl: `${docsSiteUrl}/api`,
    },
    {
      instructions: "Public, read-only 2328.io API documentation server. Start with list_docs, search_docs, or get_integration_guide, then read the linked pages with get_doc or docs://2328/{locale}/{slug}. Never pass API keys, webhook secrets, or customer data to documentation tools.",
    },
  );

  server.registerResource(
    "documentation-index",
    "docs://2328/index",
    {
      title: "2328.io documentation index",
      description: "Ordered index of API topics and machine-readable resource URIs.",
      mimeType: "application/json",
      cacheHint,
    },
    (uri) => ({
      contents: [{
        uri: uri.href,
        mimeType: "application/json",
        text: JSON.stringify({
          service: "2328.io",
          baseUrl: "https://api.2328.io/api",
          documentation: `${docsSiteUrl}/api`,
          llms: `${docsSiteUrl}/llms.txt`,
          llmsFull: `${docsSiteUrl}/llms-full.txt`,
          mcp: docsMcpUrl,
          ...(walletMcpUrl ? { walletMcp: walletMcpUrl } : {}),
          locales: [...LOCALES],
          sections: DOCS_NAV.map((section) => ({ title: section.title, slugs: [...section.slugs] })),
          documents: docsFor(DEFAULT_LOCALE, docsSiteUrl),
        }, null, 2),
      }],
    }),
  );

  server.registerResource(
    "full-documentation",
    "docs://2328/en/full",
    {
      title: "Complete 2328.io integration reference",
      description: "All English documentation in portable Markdown, including expanded shared code samples.",
      mimeType: "text/markdown",
      cacheHint,
    },
    (uri) => ({
      contents: [{
        uri: uri.href,
        mimeType: "text/markdown",
        text: renderFullDocumentation(DEFAULT_LOCALE, docsMcpUrl, docsSiteUrl),
      }],
    }),
  );

  server.registerResource(
    "documentation-page",
    new ResourceTemplate("docs://2328/{locale}/{slug}", {
      list: () => ({
        resources: docsFor(DEFAULT_LOCALE, docsSiteUrl).map((doc) => ({
          uri: doc.uri,
          name: doc.slug,
          title: doc.title,
          description: doc.description,
          mimeType: "text/markdown",
        })),
      }),
      complete: {
        locale: () => [...LOCALES],
        slug: () => [...ALL_SLUGS],
      },
    }),
    {
      title: "2328.io documentation page",
      description: "One localized documentation page. Missing translations fall back to English.",
      mimeType: "text/markdown",
      cacheHint,
    },
    (uri, variables) => {
      const localeValue = asString(variables.locale);
      const slugValue = asString(variables.slug);
      const locale: Locale = isLocale(localeValue) ? localeValue : DEFAULT_LOCALE;
      if (!isDocSlug(slugValue)) throw new Error(`Unknown documentation slug: ${slugValue}`);
      const markdown = renderDocMarkdown(slugValue, locale, docsMcpUrl, docsSiteUrl);
      if (!markdown) throw new Error(`Documentation is unavailable: ${locale}/${slugValue}`);
      return { contents: [{ uri: uri.href, mimeType: "text/markdown", text: markdown }] };
    },
  );

  server.registerTool(
    "list_docs",
    {
      title: "List 2328 documentation",
      description: "List available documentation pages with MCP resource URIs and public URLs. Start here when the relevant topic is unknown.",
      inputSchema: z.object({ locale: localeSchema.optional() }),
      outputSchema: z.object({ locale: z.string(), documents: z.array(docSummarySchema) }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    ({ locale = DEFAULT_LOCALE }) => {
      const output = { locale, documents: docsFor(locale, docsSiteUrl) };
      return { content: [{ type: "text", text: JSON.stringify(output, null, 2) }], structuredContent: output };
    },
  );

  server.registerTool(
    "search_docs",
    {
      title: "Search 2328 documentation",
      description: "Search section-level documentation and return ranked excerpts plus resource links. Use specific domain terms such as h2h, underpaid, static wallet, auto-convert, payout, signature, or idempotency.",
      inputSchema: z.object({
        query: z.string().trim().min(2).max(200),
        locale: localeSchema.optional(),
        limit: z.number().int().min(1).max(20).default(8),
      }),
      outputSchema: z.object({ query: z.string(), locale: z.string(), results: z.array(searchResultSchema) }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    ({ query, locale = DEFAULT_LOCALE, limit }) => {
      const results = searchDocumentation(query, locale, limit, docsSiteUrl);
      const output = { query, locale, results };
      return {
        content: [
          {
            type: "text",
            text: results.length > 0
              ? results.map((item) => `## ${item.title}${item.heading ? ` — ${item.heading}` : ""}\n${item.excerpt}\n${item.url}`).join("\n\n")
              : "No matching documentation sections found.",
          },
          ...results.map((item) => ({
            type: "resource_link" as const,
            uri: item.uri,
            name: item.heading ?? item.title,
            description: item.excerpt,
            mimeType: "text/markdown",
          })),
        ],
        structuredContent: output,
      };
    },
  );

  server.registerTool(
    "get_doc",
    {
      title: "Read a 2328 documentation page",
      description: "Return one complete documentation page as portable Markdown. Use after search_docs to obtain the full contract and examples.",
      inputSchema: z.object({ slug: slugSchema, locale: localeSchema.optional() }),
      outputSchema: z.object({
        slug: z.string(),
        locale: z.string(),
        uri: z.string(),
        url: z.string(),
        markdown: z.string(),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    ({ slug, locale = DEFAULT_LOCALE }) => {
      const markdown = renderDocMarkdown(slug, locale, docsMcpUrl, docsSiteUrl);
      if (!markdown) {
        return { isError: true, content: [{ type: "text", text: `Documentation is unavailable: ${locale}/${slug}` }] };
      }
      const output = {
        slug,
        locale,
        uri: `docs://2328/${locale}/${slug}`,
        url: docPublicUrl(docsSiteUrl, locale, slug),
        markdown,
      };
      return {
        content: [
          { type: "text", text: markdown },
          { type: "resource_link", uri: output.uri, name: slug, description: `Complete ${slug} reference`, mimeType: "text/markdown" },
        ],
        structuredContent: output,
      };
    },
  );

  server.registerTool(
    "get_integration_guide",
    {
      title: "Build a 2328 integration plan",
      description: "Return a use-case-specific implementation sequence, request shape, edge cases, acceptance checks, and authoritative documentation links.",
      inputSchema: z.object({
        use_case: useCaseSchema,
        stack: z.string().trim().min(1).max(120).optional().describe("Language and framework, for example Laravel 12 or Node.js 24 with Fastify."),
      }),
      outputSchema: z.object({
        useCase: z.string(),
        title: z.string(),
        summary: z.string(),
        requestShape: z.record(z.string(), z.string()),
        steps: z.array(z.string()),
        edgeCases: z.array(z.string()),
        acceptanceChecks: z.array(z.string()),
        docs: z.array(z.string()),
        markdown: z.string(),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    ({ use_case, stack }) => {
      const guide = integrationGuides[use_case];
      const markdown = guideAsText(use_case, docsSiteUrl, stack);
      const output = {
        ...guide,
        docs: guide.docs.map((slug) => docPublicUrl(docsSiteUrl, DEFAULT_LOCALE, slug)),
        markdown,
      };
      return {
        content: [
          { type: "text", text: markdown },
          ...guide.docs.map((slug) => ({
            type: "resource_link" as const,
            uri: `docs://2328/${DEFAULT_LOCALE}/${slug}`,
            name: slug,
            mimeType: "text/markdown",
          })),
        ],
        structuredContent: output,
      };
    },
  );

  server.registerPrompt(
    "integrate-2328",
    {
      title: "Implement a safe 2328 integration",
      description: "Create an implementation prompt grounded in the selected 2328 integration guide and documentation resources.",
      argsSchema: z.object({
        use_case: useCaseSchema,
        stack: z.string().trim().min(1).max(120),
        requirements: z.string().trim().max(4_000).optional(),
      }),
    },
    ({ use_case, stack, requirements }) => ({
      description: `Implement ${integrationGuides[use_case].title} in ${stack}`,
      messages: [{
        role: "user",
        content: {
          type: "text",
          text: [
            `Implement a production-quality 2328.io ${integrationGuides[use_case].title} integration in ${stack}.`,
            requirements ? `Product requirements:\n${requirements}` : "",
            "Before writing code, call get_integration_guide and read every linked documentation resource.",
            "Preserve decimal strings, server-side secrets, exact request signing, webhook signature verification, idempotent settlement, retry/reconciliation behavior, and explicit handling of non-happy statuses.",
            "Return the implementation, tests for signing/webhook/idempotency edge cases, configuration variables, and a go-live checklist. Never claim a payout or payment is complete from a browser redirect or an ambiguous timeout.",
          ].filter(Boolean).join("\n\n"),
        },
      }],
    }),
  );

  server.registerPrompt(
    "review-2328-integration",
    {
      title: "Review a 2328 integration",
      description: "Review existing integration code against 2328 authentication, settlement, webhook, and reconciliation invariants.",
      argsSchema: z.object({
        use_case: useCaseSchema,
        stack: z.string().trim().min(1).max(120),
        implementation: z.string().trim().min(1).max(20_000),
      }),
    },
    ({ use_case, stack, implementation }) => ({
      description: `Review ${integrationGuides[use_case].title} implementation`,
      messages: [{
        role: "user",
        content: {
          type: "text",
          text: `Review this ${stack} implementation of ${integrationGuides[use_case].title}. First read the relevant MCP guide and documentation. Report concrete correctness or security findings with fixes, then list missing tests. Check exact HMAC bytes, key selection, tenant/project scoping, decimal handling, idempotency, webhook replays/out-of-order delivery, ambiguous upstream timeouts, status policy, and reconciliation.\n\n${implementation}`,
        },
      }],
    }),
  );

  return server;
}
