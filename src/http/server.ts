import {
  createMcpHandler,
  isLegacyRequest,
  validateHostHeader,
  WebStandardStreamableHTTPServerTransport,
  type McpServer,
} from "@modelcontextprotocol/server";
import { isIP } from "node:net";
import type { Config } from "../config.js";
import { publicDocsMcpUrl, publicMcpUrl } from "../config.js";
import { createDocsMcpServer } from "../docs/mcp-server.js";
import type { Principal } from "../domain.js";
import type { Logger } from "../logger.js";
import { createMcpServer } from "../mcp/server.js";
import type { ReplayStore } from "../security/replay-store.js";
import type { TokenService } from "../security/tokens.js";
import { OAuthHandler } from "./oauth.js";
import { json } from "./responses.js";

const MAX_REQUEST_BODY_SIZE = 1_048_576;

const PUBLIC_DOCS_CORS_HEADERS = {
  "access-control-allow-origin": "*",
  "access-control-expose-headers": "MCP-Protocol-Version, Mcp-Session-Id",
  "cache-control": "no-store",
  "cross-origin-resource-policy": "cross-origin",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
} as const;

function withPublicDocsHeaders(response: Response): Response {
  const headers = new Headers(response.headers);
  for (const [name, value] of Object.entries(PUBLIC_DOCS_CORS_HEADERS)) {
    headers.set(name, value);
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function publicDocsJson(data: unknown, status = 200, headers?: HeadersInit): Response {
  const responseHeaders = new Headers(PUBLIC_DOCS_CORS_HEADERS);
  if (headers) for (const [name, value] of new Headers(headers)) responseHeaders.set(name, value);
  return Response.json(data, { status, headers: responseHeaders });
}

function clientIp(config: Config, server: Bun.Server<undefined>, request: Request): string {
  if (config.TRUST_PROXY) {
    const cloudflare = request.headers.get("cf-connecting-ip")?.trim();
    if (cloudflare && isIP(cloudflare)) return cloudflare;
    const forwarded = request.headers.get("x-forwarded-for")?.split(",", 1)[0]?.trim();
    if (forwarded && isIP(forwarded)) return forwarded;
  }
  return server.requestIP(request)?.address ?? "unknown";
}

function bearer(request: Request): string | undefined {
  const value = request.headers.get("authorization");
  if (!value || value.length > 8_200) return undefined;
  const match = /^Bearer ([A-Za-z0-9._~-]+)$/u.exec(value);
  return match?.[1];
}

async function serveLegacyStatelessMcp(
  request: Request,
  createServer: () => McpServer,
  logger: Logger,
  ip: string,
  label: string,
): Promise<Response> {
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
    maxRequestBodySize: MAX_REQUEST_BODY_SIZE,
  });
  const mcp = createServer();
  try {
    await mcp.connect(transport);
    return await transport.handleRequest(request);
  } catch (error) {
    logger.error({ error: error instanceof Error ? error.message : "unknown", ip }, `${label} request failed`);
    return json({ error: "mcp_request_failed" }, 500);
  } finally {
    await mcp.close().catch((error: unknown) => {
      logger.warn({ error: error instanceof Error ? error.message : "unknown" }, `${label} cleanup failed`);
    });
  }
}

export function startHttpServer(
  config: Config,
  tokens: TokenService,
  store: ReplayStore,
  logger: Logger,
): Bun.Server<undefined> {
  const oauth = new OAuthHandler(config, tokens, store, logger);
  const publicUrl = new URL(config.PUBLIC_BASE_URL);
  const allowedHostnames = [publicUrl.hostname];
  const allowedOrigins = new Set([
    publicUrl.origin,
    ...config.ALLOWED_ORIGINS.split(",").map((value) => value.trim()).filter(Boolean),
  ]);
  const metadataUrl = new URL("/.well-known/oauth-protected-resource", config.PUBLIC_BASE_URL).toString();
  const docsOptions = {
    docsSiteUrl: config.DOCS_SITE_URL,
    docsMcpUrl: publicDocsMcpUrl(config),
    walletMcpUrl: publicMcpUrl(config),
  };
  const createDocsServer = () => createDocsMcpServer(docsOptions);
  const modernDocsHandler = createMcpHandler(createDocsServer, {
    legacy: "reject",
    maxRequestBodySize: MAX_REQUEST_BODY_SIZE,
    onerror: (error) => {
      logger.error({ error: error.message }, "Documentation MCP request failed");
    },
  });

  const server = Bun.serve({
    hostname: config.HOST,
    port: config.PORT,
    maxRequestBodySize: MAX_REQUEST_BODY_SIZE,
    idleTimeout: 30,
    async fetch(request, bunServer) {
      const url = new URL(request.url);
      const ip = clientIp(config, bunServer, request);

      if (url.pathname === "/healthz") return json({ status: "ok" });
      if (url.pathname === "/readyz") {
        return await store.ready() ? json({ status: "ready" }) : json({ status: "not_ready" }, 503);
      }
      if (url.pathname === "/.well-known/oauth-authorization-server") return oauth.metadata();
      if (url.pathname === "/.well-known/oauth-protected-resource" || url.pathname === `/.well-known/oauth-protected-resource${config.MCP_PATH}`) return oauth.resourceMetadata();
      if (url.pathname === "/oauth/register" && request.method === "POST") return oauth.register(request, ip);
      if (url.pathname === "/oauth/authorize" && request.method === "GET") return oauth.authorizeGet(request, ip);
      if (url.pathname === "/oauth/authorize" && request.method === "POST") return oauth.authorizePost(request, ip);
      if (url.pathname === "/oauth/token" && request.method === "POST") return oauth.token(request, ip);

      if (url.pathname === config.DOCS_MCP_PATH) {
        if (request.method === "OPTIONS") {
          return new Response(null, {
            status: 204,
            headers: {
              ...PUBLIC_DOCS_CORS_HEADERS,
              "access-control-allow-methods": "GET, POST, DELETE, OPTIONS",
              "access-control-allow-headers": "Accept, Content-Type, MCP-Protocol-Version, Mcp-Session-Id",
              "access-control-max-age": "86400",
            },
          });
        }

        const hostValidation = validateHostHeader(request.headers.get("host"), allowedHostnames);
        if (!hostValidation.ok) return publicDocsJson({ error: "invalid_host" }, 403);

        const contentLength = Number(request.headers.get("content-length") ?? "0");
        if (Number.isFinite(contentLength) && contentLength > MAX_REQUEST_BODY_SIZE) {
          return publicDocsJson({ error: "payload_too_large" }, 413);
        }

        const docsCount = await store.increment("rate:docs-mcp", ip, 60);
        if (docsCount > config.DOCS_MCP_RATE_LIMIT_PER_MINUTE) {
          return publicDocsJson({ error: "rate_limit_exceeded" }, 429, { "retry-after": "60" });
        }

        const docsResponse = await isLegacyRequest(request, undefined, { maxRequestBodySize: MAX_REQUEST_BODY_SIZE })
          ? await serveLegacyStatelessMcp(request, createDocsServer, logger, ip, "Documentation MCP")
          : await modernDocsHandler.fetch(request);
        return withPublicDocsHeaders(docsResponse);
      }

      if (url.pathname !== config.MCP_PATH) return json({ error: "not_found" }, 404);

      const hostValidation = validateHostHeader(request.headers.get("host"), allowedHostnames);
      if (!hostValidation.ok) return json({ error: "invalid_host" }, 403);

      const origin = request.headers.get("origin");
      if (origin && !allowedOrigins.has(origin)) return json({ error: "forbidden_origin" }, 403);
      const accessToken = bearer(request);
      if (!accessToken) {
        return json({ error: "unauthorized" }, 401, {
          "www-authenticate": `Bearer resource_metadata="${metadataUrl}"`,
        });
      }

      let principal: Principal;
      try {
        principal = await tokens.readAccessToken(accessToken);
      } catch (error) {
        logger.warn({ error: error instanceof Error ? error.message : "unknown", ip }, "MCP authorization failed");
        return json({ error: "invalid_token" }, 401, {
          "www-authenticate": `Bearer error="invalid_token", resource_metadata="${metadataUrl}"`,
        });
      }

      const requestCount = await store.increment("rate:mcp", `${principal.subject}:${ip}`, 60);
      if (requestCount > config.MCP_RATE_LIMIT_PER_MINUTE) {
        return json({ error: "rate_limit_exceeded" }, 429, { "retry-after": "60" });
      }

      const createWalletServer = () => createMcpServer(config, principal, tokens, logger);
      if (await isLegacyRequest(request, undefined, { maxRequestBodySize: MAX_REQUEST_BODY_SIZE })) {
        return serveLegacyStatelessMcp(request, createWalletServer, logger, ip, "MCP");
      }

      const modernWalletHandler = createMcpHandler(createWalletServer, {
        legacy: "reject",
        maxRequestBodySize: MAX_REQUEST_BODY_SIZE,
        onerror: (error) => {
          logger.error({ error: error.message, ip }, "MCP request failed");
        },
      });
      try {
        return await modernWalletHandler.fetch(request);
      } finally {
        await modernWalletHandler.close().catch((error: unknown) => {
          logger.warn({ error: error instanceof Error ? error.message : "unknown" }, "MCP request cleanup failed");
        });
      }
    },
    error(error) {
      logger.error({ error: error.message }, "Unhandled HTTP error");
      return json({ error: "internal_error" }, 500);
    },
  });

  logger.info(
    {
      address: server.url.toString(),
      resource: publicMcpUrl(config),
      docsResource: publicDocsMcpUrl(config),
    },
    "2328 MCP server started",
  );
  return server;
}
