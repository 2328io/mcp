import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { renderDocMarkdown, renderFullDocumentation } from "../src/docs/catalog.js";
import { createDocsMcpServer } from "../src/docs/mcp-server.js";
import { searchDocumentation } from "../src/docs/search.js";

describe("2328 documentation MCP", () => {
  let server: ReturnType<typeof createDocsMcpServer>;
  let client: Client;

  beforeEach(async () => {
    server = createDocsMcpServer({
      docsSiteUrl: "https://2328.io",
      docsMcpUrl: "https://mcp.2328.io/doc",
      walletMcpUrl: "https://mcp.2328.io/mcp",
    });
    client = new Client({ name: "docs-test", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
  });

  afterEach(async () => {
    await client.close();
    await server.close();
  });

  test("advertises read-only discovery and guidance tools", async () => {
    const { tools } = await client.listTools();
    const names = tools.map((tool) => tool.name);
    for (const expected of ["list_docs", "search_docs", "get_doc", "get_integration_guide"]) {
      expect(names).toContain(expected);
    }
    expect(tools.every((tool) => tool.annotations?.readOnlyHint === true)).toBeTrue();
    expect(tools.every((tool) => tool.annotations?.destructiveHint === false)).toBeTrue();
  });

  test("lists all documentation pages and exposes index metadata with public /doc MCP URL", async () => {
    const listed = await client.callTool({ name: "list_docs", arguments: {} });
    expect(listed.isError).not.toBeTrue();
    const listOutput = listed.structuredContent as { locale: string; documents: { slug: string; uri: string; url: string }[] };
    expect(listOutput.locale).toBe("en");
    expect(listOutput.documents.length).toBe(12);
    expect(listOutput.documents.some((doc) => doc.slug === "payments" && doc.url === "https://2328.io/api/payments")).toBeTrue();

    const listedRu = await client.callTool({ name: "list_docs", arguments: { locale: "ru" } });
    expect(listedRu.isError).not.toBeTrue();
    const listRuOutput = listedRu.structuredContent as { locale: string; documents: { slug: string; url: string }[] };
    expect(listRuOutput.documents.some((doc) => doc.slug === "payments" && doc.url === "https://2328.io/ru/api/payments")).toBeTrue();

    const indexResource = await client.readResource({ uri: "docs://2328/index" });
    const first = indexResource.contents[0];
    expect(first).toMatchObject({ mimeType: "application/json" });
    const indexPayload = JSON.parse(first && "text" in first ? first.text : "{}") as {
      documentation: string;
      llms: string;
      llmsFull: string;
      mcp: string;
      walletMcp: string;
      locales: string[];
    };
    expect(indexPayload.documentation).toBe("https://2328.io/api");
    expect(indexPayload.llms).toBe("https://2328.io/llms.txt");
    expect(indexPayload.llmsFull).toBe("https://2328.io/llms-full.txt");
    expect(indexPayload.mcp).toBe("https://mcp.2328.io/doc");
    expect(indexPayload.walletMcp).toBe("https://mcp.2328.io/mcp");
    expect(indexPayload.locales.length).toBe(20);
  });

  test("returns structured H2H guidance with edge cases", async () => {
    const result = await client.callTool({
      name: "get_integration_guide",
      arguments: { use_case: "h2h", stack: "Node.js with Fastify" },
    });
    expect(result.isError).not.toBeTrue();
    expect(result.structuredContent).toMatchObject({ useCase: "h2h" });
    const structured = result.structuredContent as { edgeCases: string[]; markdown: string };
    expect(structured.edgeCases.length).toBeGreaterThanOrEqual(4);
    expect(structured.markdown).toContain("Node.js with Fastify");
  });

  test("searches and reads documentation resources", async () => {
    const search = await client.callTool({ name: "search_docs", arguments: { query: "static wallet duplicate txid" } });
    expect(search.isError).not.toBeTrue();
    const searchOutput = search.structuredContent as { results: { slug: string; uri: string }[] };
    expect(searchOutput.results.some((result) => result.slug === "static-wallets")).toBeTrue();

    const firstResult = searchOutput.results[0];
    expect(firstResult).toBeDefined();
    const linkedPage = await client.readResource({ uri: firstResult!.uri });
    expect(linkedPage.contents[0]).toMatchObject({ mimeType: "text/markdown" });

    const page = await client.readResource({ uri: "docs://2328/en/static-wallets" });
    expect(page.contents[0]).toMatchObject({ mimeType: "text/markdown" });
    expect("text" in page.contents[0]! ? page.contents[0].text : "").toContain("Lifecycle and idempotency");
  });

  test("serves canonical /doc MCP URL and main-domain 2328.io links without doc subdomain", async () => {
    const page = await client.callTool({ name: "get_doc", arguments: { slug: "ai-integration", locale: "en" } });
    expect(page.isError).not.toBeTrue();
    const structured = page.structuredContent as { url: string; markdown: string };
    expect(structured.url).toBe("https://2328.io/api/ai-integration");
    expect(structured.markdown).toContain("https://mcp.2328.io/doc");
    expect(structured.markdown).toContain("https://2328.io/llms.txt");
    expect(structured.markdown).not.toContain("doc.2328.io");
  });

  test("exposes implementation and review prompts", async () => {
    const { prompts } = await client.listPrompts();
    const promptNames = prompts.map((prompt) => prompt.name);
    for (const expected of ["integrate-2328", "review-2328-integration"]) {
      expect(promptNames).toContain(expected);
    }
    const prompt = await client.getPrompt({
      name: "integrate-2328",
      arguments: { use_case: "auto_convert", stack: "Laravel 12" },
    });
    expect(prompt.messages[0]?.content).toMatchObject({ type: "text" });
  });

  test("serves complete translated guidance through localized resources", async () => {
    const russian = await client.readResource({ uri: "docs://2328/ru/payments" });
    const first = russian.contents[0];
    const text = first && "text" in first ? first.text : "";
    expect(text).toContain("Платёжная страница, H2H");
    expect(text).toContain("`url_callback`");
    expect(text).toContain("`underpaid_check`");
  });
});

describe("documentation search and portable Markdown", () => {
  test("returns section-level H2H guidance", () => {
    const results = searchDocumentation("H2H address qr", "en", 5);
    expect(results.length).toBeGreaterThan(0);
    expect(results[0]?.slug).toBe("payments");
    expect(results.some((result) => result.heading?.includes("H2H"))).toBeTrue();
  });

  test("finds auto-convert fallback edge cases", () => {
    const results = searchDocumentation("auto-convert fallback", "en", 10);
    expect(results.some((result) => result.slug === "converts")).toBeTrue();
    expect(results.some((result) => result.excerpt.toLowerCase().includes("fallback"))).toBeTrue();
  });

  test("returns no results for an empty semantic query", () => {
    expect(searchDocumentation(" ", "en")).toEqual([]);
  });

  test("expands shared code snippets and removes display-only MDX", () => {
    const markdown = renderDocMarkdown("authentication", "en", "https://mcp.2328.io/doc");
    expect(markdown).toContain("function apiSign");
    expect(markdown).not.toContain("<CodeSnippet");
    expect(markdown).not.toContain("<Callout");
  });

  test("full documentation contains advanced integration guidance", () => {
    const markdown = renderFullDocumentation("en", "https://mcp.2328.io/doc");
    expect(markdown).toContain("Direct-address H2H invoice");
    expect(markdown).toContain("Automatic conversion of incoming payments");
    expect(markdown).toContain("Static wallet edge cases");
    expect(markdown).toContain("Documentation MCP server");
    expect(markdown).toContain("https://mcp.2328.io/doc");
  });
});
