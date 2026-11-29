import express, { type Request, type Response, type Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import * as z from 'zod';
import { randomUUID } from 'node:crypto';
import { basePath, type Config } from '../config.js';
import { newToken, type SecretBox } from '../crypto.js';
import { describeError, LoginFailed, signInAndCreateKey } from '../immich.js';
import type { PendingAuthorization, Store } from '../store.js';
import {
  allowedMethods,
  authenticateClient,
  type ClientRequest,
  cors,
  invalidClient,
  invalidRequest,
  limit,
  OAuthError,
  sendError,
} from './http.js';
import { renderLoginPage, renderMessagePage, signInPageHeaders } from './login-page.js';
import { ImmichOAuthProvider, SCOPE } from './provider.js';
import {
  type AuthorizationServerMetadata,
  type ClientInformation,
  ClientMetadataSchema,
  type ProtectedResourceMetadata,
} from './types.js';

export interface OAuthRoutes {
  router: Router;
  provider: ImmichOAuthProvider;
  resourceMetadataUrl: string;
}

const formField = (body: unknown, name: string): string => {
  const value = (body as Record<string, unknown> | undefined)?.[name];
  return typeof value === 'string' ? value : '';
};

/**
 * OAuth 2.1 authorization server under `<base>/oauth/*`, so the MCP can share an origin with Immich.
 * Discovery documents are served at every location clients look for them.
 */
export function oauthRoutes(
  config: Config,
  store: Store,
  box: SecretBox,
  options: { fetch?: typeof fetch; log?: (message: string) => void } = {},
): OAuthRoutes {
  const log = options.log ?? ((message: string) => console.log(message));
  const base = basePath(config);
  const at = (path: string) => new URL(`${base}${path}`, config.publicUrl.origin).href;
  const loginPath = `${base}/oauth/login`;
  const provider = new ImmichOAuthProvider(store, config, loginPath);

  const issuer = config.publicUrl.href;
  const metadata: AuthorizationServerMetadata = {
    issuer,
    authorization_endpoint: at('/oauth/authorize'),
    token_endpoint: at('/oauth/token'),
    registration_endpoint: at('/oauth/register'),
    revocation_endpoint: at('/oauth/revoke'),
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['client_secret_post', 'client_secret_basic', 'none'],
    revocation_endpoint_auth_methods_supported: ['client_secret_post', 'client_secret_basic', 'none'],
    scopes_supported: [SCOPE],
    authorization_response_iss_parameter_supported: true,
  };
  const resourceMetadata: ProtectedResourceMetadata = {
    resource: config.publicUrl.href,
    authorization_servers: [issuer],
    scopes_supported: [SCOPE],
    bearer_methods_supported: ['header'],
    resource_name: 'Immich',
    resource_documentation: 'https://github.com/tonimelisma/immich-mcp',
  };
  const resourceMetadataUrl = new URL(`/.well-known/oauth-protected-resource${base}`, config.publicUrl.origin)
    .href;

  const router = express.Router();
  const metadataRoute = (document: object) =>
    express.Router().use(cors(), allowedMethods(['GET', 'OPTIONS']), (_req: Request, res: Response) => {
      res.status(200).json(document);
    });
  for (const path of new Set([
    `/.well-known/oauth-authorization-server${base}`,
    `/.well-known/openid-configuration${base}`,
    `${base}/.well-known/oauth-authorization-server`,
    `${base}/.well-known/openid-configuration`,
  ])) {
    router.use(path, metadataRoute(metadata));
  }
  router.use(`/.well-known/oauth-protected-resource${base}`, metadataRoute(resourceMetadata));

  router.use(
    `${base}/oauth/authorize`,
    allowedMethods(['GET', 'POST']),
    express.urlencoded({ extended: false }),
    limit(15, 100, 'authorization requests'),
    (req: Request, res: Response) => authorize(req, res),
  );
  router.use(
    `${base}/oauth/token`,
    cors(),
    allowedMethods(['POST']),
    express.urlencoded({ extended: false }),
    limit(15, 50, 'token requests'),
    authenticateClient(store, log),
    (req: ClientRequest, res: Response) => exchangeToken(req, res),
  );
  router.use(
    `${base}/oauth/register`,
    cors(),
    allowedMethods(['POST']),
    express.json(),
    limit(60, 20, 'client registration requests'),
    (req: Request, res: Response) => registerClient(req, res),
  );
  router.use(
    `${base}/oauth/revoke`,
    cors(),
    allowedMethods(['POST']),
    express.urlencoded({ extended: false }),
    limit(15, 50, 'token revocation requests'),
    authenticateClient(store, log),
    (req: ClientRequest, res: Response) => revokeToken(req, res),
  );

  /** RFC 7591 dynamic registration, limited to the redirect URI allow-list. */
  const registerClient = (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
      const parsed = ClientMetadataSchema.safeParse(req.body);
      if (!parsed.success) throw new OAuthError('invalid_client_metadata', z.prettifyError(parsed.error));
      res.status(201).json(provider.clientsStore.registerClient(parsed.data));
    } catch (error) {
      sendError(res, error, log);
    }
  };

  const AuthorizationRequest = z.object({
    response_type: z.literal('code'),
    code_challenge: z.string(),
    code_challenge_method: z.literal('S256'),
    scope: z.string().optional(),
    state: z.string().optional(),
    resource: z.url().optional(),
  });

  /**
   * RFC 6749 §4.1.1 with PKCE. Until the client and its redirect URI are established, errors are answered
   * here (400); after that they go back to the client's redirect URI with `state` and `iss` (§4.1.2.1).
   */
  const authorize = (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    const params = (req.method === 'POST' ? req.body : req.query) as Record<string, unknown>;
    let client: ClientInformation;
    let redirectUri: string;
    try {
      const clientId = typeof params.client_id === 'string' ? params.client_id : undefined;
      if (!clientId) throw invalidRequest('client_id is required');
      const found = store.getClient(clientId);
      if (!found) throw invalidClient('Invalid client_id');
      client = found;
      const requested = typeof params.redirect_uri === 'string' ? params.redirect_uri : undefined;
      if (requested !== undefined) {
        if (!URL.canParse(requested)) throw invalidRequest('redirect_uri must be a valid URL');
        if (!client.redirect_uris.some((registered) => redirectUriMatches(requested, registered))) {
          throw invalidRequest('Unregistered redirect_uri');
        }
        redirectUri = requested;
      } else if (client.redirect_uris.length === 1) {
        redirectUri = client.redirect_uris[0] as string;
      } else {
        throw invalidRequest('redirect_uri must be specified when client has multiple registered URIs');
      }
    } catch (error) {
      sendError(res, error, log);
      return;
    }
    const state = typeof params.state === 'string' ? params.state : undefined;
    try {
      const parsed = AuthorizationRequest.safeParse(params);
      if (!parsed.success) throw invalidRequest(z.prettifyError(parsed.error));
      const { scope, code_challenge, resource } = parsed.data;
      provider.authorize(
        client,
        {
          redirectUri,
          codeChallenge: code_challenge,
          state,
          scopes: scope === undefined ? [] : scope.split(' '),
          resource: resource === undefined ? undefined : new URL(resource),
        },
        res,
      );
    } catch (error) {
      const oauth =
        error instanceof OAuthError ? error : new OAuthError('server_error', 'Internal Server Error', 500);
      if (!(error instanceof OAuthError)) log(`authorize error: ${describeError(error)}`);
      const target = new URL(redirectUri);
      target.searchParams.set('error', oauth.code);
      target.searchParams.set('error_description', oauth.message);
      if (state !== undefined) target.searchParams.set('state', state);
      target.searchParams.set('iss', issuer);
      res.redirect(302, target.href);
    }
  };

  const CodeGrant = z.object({
    code: z.string(),
    code_verifier: z.string(),
    redirect_uri: z.string().optional(),
    resource: z.url().optional(),
  });
  const RefreshGrant = z.object({
    refresh_token: z.string(),
    scope: z.string().optional(),
    resource: z.url().optional(),
  });

  /** RFC 6749 §4.1.3 and §6: the authorization_code and refresh_token grants. */
  const exchangeToken = async (req: ClientRequest, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
      const client = req.client as ClientInformation;
      const grantType = (req.body as Record<string, unknown> | undefined)?.grant_type;
      if (typeof grantType !== 'string') throw invalidRequest('grant_type is required');
      if (grantType === 'authorization_code') {
        const parsed = CodeGrant.safeParse(req.body);
        if (!parsed.success) throw invalidRequest(z.prettifyError(parsed.error));
        const { code, code_verifier, redirect_uri, resource } = parsed.data;
        res
          .status(200)
          .json(
            await provider.exchangeAuthorizationCode(
              client,
              code,
              code_verifier,
              redirect_uri,
              resource === undefined ? undefined : new URL(resource),
            ),
          );
        return;
      }
      if (grantType === 'refresh_token') {
        const parsed = RefreshGrant.safeParse(req.body);
        if (!parsed.success) throw invalidRequest(z.prettifyError(parsed.error));
        res.status(200).json(await provider.exchangeRefreshToken(client, parsed.data.refresh_token));
        return;
      }
      throw new OAuthError(
        'unsupported_grant_type',
        'The grant type is not supported by this authorization server.',
      );
    } catch (error) {
      sendError(res, error, log);
    }
  };

  const RevocationRequest = z.object({ token: z.string(), token_type_hint: z.string().optional() });

  /** RFC 7009 token revocation. */
  const revokeToken = async (req: ClientRequest, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
      const parsed = RevocationRequest.safeParse(req.body);
      if (!parsed.success) throw invalidRequest(z.prettifyError(parsed.error));
      await provider.revokeToken(req.client as ClientInformation, parsed.data.token);
      res.status(200).json({});
    } catch (error) {
      sendError(res, error, log);
    }
  };

  /** Clients count as the same app when they register the same redirect URIs (claude.ai registers anew). */
  const sameApp = (a: string[], b: string[]) =>
    JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());

  type Outcome = { redirect: string } | { status: number; error: string };
  // A second submit of the same form (impatient click, reload) joins the first instead of racing it.
  const inflight = new Map<string, Promise<Outcome>>();
  const completed = new Map<string, { redirect: string; expiresAt: number }>();

  const completeSignIn = async (
    requestId: string,
    pending: PendingAuthorization,
    client: ClientInformation,
    email: string,
    password: string,
    clientIp: string | undefined,
  ): Promise<Outcome> => {
    const started = Date.now();
    let signIn;
    try {
      signIn = await signInAndCreateKey({
        immichUrl: config.immichUrl,
        email,
        password,
        keyName: config.apiKeyName,
        keyGraceMs: config.keyGraceSeconds * 1000,
        clientIp,
        fetch: options.fetch,
      });
    } catch (error) {
      if (error instanceof LoginFailed) {
        log(`sign-in failed for ${email} from ${clientIp}`);
        return { status: 401, error: error.message };
      }
      log(`sign-in error for ${email}: ${describeError(error)}`);
      return { status: 502, error: `Immich could not complete the sign-in (${describeError(error)}).` };
    }
    const user = signIn.user;
    // Signing in again from the same app replaces the earlier sign-in and deletes its API key.
    const earlier = store
      .grantsForUser(user.userId)
      .filter((g) => sameApp(store.getClient(g.clientId)?.redirect_uris ?? [], client.redirect_uris));
    const grantId = randomUUID();
    try {
      for (const old of earlier) store.deleteGrant(old.id);
      store.saveGrant({
        id: grantId,
        clientId: client.client_id,
        userId: user.userId,
        email: user.userEmail,
        name: user.name,
        isAdmin: user.isAdmin,
        apiKeyId: signIn.apiKeyId,
        apiKeySealed: box.seal(signIn.apiKeySecret),
        scopes: pending.scopes,
        resource: pending.resource,
        createdAt: Math.floor(started / 1000),
      });
      const redirect = provider.issueCode(grantId, requestId).href;
      // Keep the keys of this user's other live sign-ins (other apps); every other key with this
      // server's name is left over from replaced, expired or failed sign-ins.
      const live = () => store.grantsForUser(user.userId).map((g) => g.apiKeyId);
      void signIn.finish({ keep: live, discard: earlier.map((g) => g.apiKeyId) }).then((deleted) => {
        if (deleted.length) log(`sign-in: deleted ${deleted.length} unused API key(s) of ${user.userEmail}`);
      });
      const seconds = ((Date.now() - started) / 1000).toFixed(1);
      log(
        `sign-in: ${user.userEmail} (${user.isAdmin ? 'admin' : 'user'}) via ${client.client_name ?? client.client_id} in ${seconds} s`,
      );
      return { redirect };
    } catch (error) {
      store.deleteGrant(grantId);
      void signIn.finish({
        keep: () => store.grantsForUser(user.userId).map((g) => g.apiKeyId),
        discard: [signIn.apiKeyId],
      });
      log(`sign-in error for ${email}: ${describeError(error)}`);
      return {
        status: 400,
        error: 'This sign-in request has expired. Start connecting again from your app.',
      };
    }
  };

  const loginLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 20,
    standardHeaders: true,
    legacyHeaders: false,
  });
  router.post(
    loginPath,
    loginLimiter,
    express.urlencoded({ extended: false, limit: '8kb' }),
    async (req: Request, res: Response) => {
      const requestId = formField(req.body, 'request_id');
      const email = formField(req.body, 'email').trim();
      const password = formField(req.body, 'password');
      const nowMs = Date.now();
      for (const [id, done] of completed) if (done.expiresAt <= nowMs) completed.delete(id);

      const done = completed.get(requestId);
      if (done) {
        res.setHeader('Cache-Control', 'no-store');
        res.redirect(302, done.redirect);
        return;
      }
      const pending = requestId ? store.getPending(requestId, Math.floor(nowMs / 1000)) : undefined;
      const client = pending && store.getClient(pending.clientId);
      if (!pending || !client) {
        res.setHeader('Cache-Control', 'no-store');
        res
          .status(400)
          .type('html')
          .send(
            renderMessagePage(
              'Sign-in expired',
              'This sign-in request has expired. Start connecting again from your app.',
            ),
          );
        return;
      }
      const nonce = newToken(16);
      res.set(signInPageHeaders(pending.redirectUri, nonce));
      const again = (status: number, error: string) =>
        res
          .status(status)
          .type('html')
          .send(
            renderLoginPage({
              nonce,
              action: loginPath,
              requestId,
              clientName: client.client_name,
              redirectUri: pending.redirectUri,
              immichUrl: config.immichPublicUrl,
              keyName: config.apiKeyName,
              email,
              error,
            }),
          );
      if (!email || !password) {
        again(400, 'Enter your email and password.');
        return;
      }
      let attempt = inflight.get(requestId);
      if (!attempt) {
        attempt = completeSignIn(requestId, pending, client, email, password, req.ip).finally(() =>
          inflight.delete(requestId),
        );
        inflight.set(requestId, attempt);
      }
      const outcome = await attempt;
      if ('redirect' in outcome) {
        completed.set(requestId, { redirect: outcome.redirect, expiresAt: pending.expiresAt * 1000 });
        res.redirect(302, outcome.redirect);
      } else {
        again(outcome.status, outcome.error);
      }
    },
  );

  return { router, provider, resourceMetadataUrl };
}

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * A requested redirect URI matches a registered one exactly, except that a loopback URI may use any port
 * (RFC 8252 §7.3: native apps get an ephemeral port). Scheme, host, path and query must still match.
 */
export function redirectUriMatches(requested: string, registered: string): boolean {
  if (requested === registered) return true;
  let req: URL;
  let reg: URL;
  try {
    req = new URL(requested);
    reg = new URL(registered);
  } catch {
    return false;
  }
  if (!LOOPBACK_HOSTS.has(req.hostname) || !LOOPBACK_HOSTS.has(reg.hostname)) return false;
  return (
    req.protocol === reg.protocol &&
    req.hostname === reg.hostname &&
    req.pathname === reg.pathname &&
    req.search === reg.search
  );
}
