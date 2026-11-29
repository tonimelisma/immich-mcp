# 0004. Our own OAuth authorization server, on the v2 MCP SDK

- Status: accepted
- Date: 2026-11-28

## Context and problem

Claude connects with `mcp-protocol-version: 2026-07-28`. The v1 SDK (`@modelcontextprotocol/sdk` 1.32.2, its
last release) only knows revisions up to 2025-11-25, so every connection starts with a 400 (IM-072,
[#2](https://github.com/tonimelisma/immich-mcp/issues/2)). The v2 SDK (`@modelcontextprotocol/server` 2.x)
serves 2026-07-28 and the 2025 revisions statelessly from one entry point. But v2 no longer ships the
authorization-server half that this server is built on: the authorize, token, registration, revocation and
metadata handlers, and the provider and client-store types. Only the bearer check moved, to
`@modelcontextprotocol/express`. The sign-in itself (IM-001 to IM-012) has to keep working without change.

## Decision drivers

- Serve 2026-07-28 clients, and keep serving 2025-era clients.
- Keep every sign-in behavior and its tests: discovery, registration limited to the allow-list, PKCE S256,
  single-use codes, rotating refresh tokens with reuse detection, revocation, hashed tokens.
- Depend on nothing frozen or deprecated for a security boundary.
- The smallest code that does it; no new external service to run next to Immich.

## Considered options

### Our own authorization server in `src/oauth/`, the v2 SDK for MCP only

- Good: the OAuth code is ours to read and test end to end. It already held all the state (`provider.ts`,
  `store.ts`); what it lost is the HTTP layer of four endpoints. The v2 SDK then only carries the protocol.
- Bad: about 300 lines of security-sensitive HTTP handling to own: parameter validation, client
  authentication, error responses, CORS and rate limits.
- Failure modes: a validation gap would let a request through that the SDK used to refuse. Mitigated by an
  HTTP-level suite (`test/oauth.test.ts`) that covers each endpoint's refusals, and by mutation runs that show
  those tests fail when a check is removed.

### `@modelcontextprotocol/server-legacy/auth`

- Good: no new code; v1 behavior byte for byte.
- Bad: the SDK calls it a frozen, deprecated copy of v1, kept only so people can move away from it. It
  would get no fixes, and it would pin a second SDK generation next to v2.
- Failure modes: a vulnerability found later stays unfixed, or forces this migration anyway, under time
  pressure.

### A separate identity provider (Keycloak, Authelia, a hosted IdP)

- Good: a dedicated, maintained authorization server.
- Bad: the sign-in is the user's Immich password exchanged for a scoped Immich API key (ADR 0001), so an
  IdP would still need this custom step behind it. It is another service to deploy, secure and keep in
  sync next to Immich.
- Failure modes: two systems whose sessions disagree. A user is then signed in at the IdP while Immich
  refuses the key, or the other way round.

### Stay on v1

- Good: nothing changes.
- Bad: every Claude connection keeps starting with a 400, and v1 has had no release since 2026-10-23.

## Decision

Our own authorization server, with the v2 SDK for the MCP protocol. It keeps the sign-in that ADR 0001
requires fully under test, and it adds no dependency that is frozen or extra to run.

Design:

- `src/oauth/router.ts` serves the endpoints. Discovery documents go at every path clients look for them.
  `/oauth/authorize` (GET or POST) validates the client and redirect URI first and answers 400 itself until
  both are known. After that, errors go back to the redirect URI with `state` and `iss` (RFC 9207). Loopback
  redirect URIs may use any port (RFC 8252). `/oauth/token` handles `authorization_code` with PKCE S256 and
  `refresh_token`. `/oauth/register` is RFC 7591 registration limited to `ALLOWED_REDIRECT_URIS`.
  `/oauth/revoke` is RFC 7009. `/oauth/login` is the sign-in form.
- `src/oauth/http.ts` holds what the endpoints share: the OAuth error type and JSON responses, open CORS for
  the endpoints browsers call, 405 with `Allow`, per-IP rate limits, and client authentication (secret in the
  body or HTTP Basic, compared in constant time).
- `src/oauth/provider.ts` is the state machine: sign-in requests, codes, tokens and revocation. It also
  checks PKCE, so the check sits next to the code it guards.
- `src/oauth/bearer.ts` is the RFC 6750 bearer check on the MCP endpoint, with the `resource_metadata`
  challenge. It is ours rather than the v2 express helper, so the token check and the token issuer are one
  module with one error type.
- `src/oauth/types.ts` holds the metadata, client and token shapes, and the registration schema (zod).

## Consequences

- The `@modelcontextprotocol/*` packages are used for MCP only, and no SDK type crosses into `src/oauth/`.
- OAuth behavior can change only through our code and its tests. Every refusal the v1 handlers made is a
  test in `test/oauth.test.ts`.
- Two gaps in v1's handlers are closed. Error redirects now always carry `state` and `iss`. HTTP Basic client
  authentication, which the metadata always advertised, now works.

## Confirmation

`test/oauth.test.ts` (IM-001 to IM-007, IM-012 to IM-016) runs every endpoint over HTTP against a fake
Immich. The e2e suite (`e2e/flow.test.ts`) runs the same flows against a real Immich and a real browser.
Each PR that touches `src/oauth/` reports mutation runs: a check is removed and the suite must fail.

## Retirement proof

A maintained library that provides an OAuth 2.1 authorization server with custom sign-in, and passes the
same suite unchanged.

## Reversal plan

Mount the handlers from `@modelcontextprotocol/server-legacy/auth` in `router.ts`, adapt `provider.ts` to
their interface again, and run the same suite. That takes about a day, and it brings back the frozen
dependency.
