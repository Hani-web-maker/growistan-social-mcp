# MCP authorization

Specs: MCP authorization (2025-06-18) https://modelcontextprotocol.io/specification/2025-06-18/basic/authorization ,
OAuth 2.1 draft, RFC 8414 (AS metadata), RFC 9728 (protected resource metadata),
RFC 7591 (DCR), RFC 7636 (PKCE), RFC 8707 (resource indicators). Claude connector requirements:
https://support.claude.com/en/articles/11503834 (callback URLs, PKCE, DCR, timeouts).

- `/mcp` without a token → `401` with `WWW-Authenticate: Bearer resource_metadata=".../.well-known/oauth-protected-resource/mcp"`.
- Protected resource metadata: `resource` = `https://social.growistan.com/mcp`,
  `authorization_servers` = [issuer] (Claude uses the first only).
- AS metadata from the SDK's `mcpAuthRouter`: `code_challenge_methods_supported: ["S256"]`,
  `registration_endpoint`, form-encoded `/token`, `/revoke`.
- `/authorize` → stored flow state → `/oauth/consent` (Google sign-in if needed) → code.
- Tokens: opaque random, stored hashed. Access 1 h; refresh 30 d, rotated each use; a parallel
  refresh within 60 s gets the same replacement pair (stored encrypted), later reuse revokes the
  family. Dead refresh tokens return `invalid_grant` so Claude re-authorizes.
- Stateless Streamable HTTP: POST only, JSON responses (`enableJsonResponse`), `GET/DELETE /mcp` → 405.

Tests: `test/integration/oauth-mcp.test.ts` (discovery, DCR allow-list, consent sign-in redirect,
CSRF, PKCE mismatch, code replay → family revocation, refresh rotation/grace/reuse, allow-list
removal, end-to-end with the official MCP client).
