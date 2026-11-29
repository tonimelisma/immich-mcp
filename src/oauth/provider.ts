import type { Response } from 'express';
import { randomBytes, randomUUID } from 'node:crypto';
import { redirectUriAllowed, type Config } from '../config.js';
import { hashToken, newToken, pkceMatches } from '../crypto.js';
import type { Grant, Store } from '../store.js';
import { invalidGrant, OAuthError } from './http.js';
import { renderLoginPage, signInPageHeaders } from './login-page.js';
import type {
  AccessTokenInfo,
  AuthorizationParams,
  ClientInformation,
  ClientMetadata,
  TokenResponse,
} from './types.js';

export const PENDING_TTL_SECONDS = 15 * 60;
export const CODE_TTL_SECONDS = 60;
/** A refresh token presented again within this window gets a fresh pair (clients retry); later, it is replay. */
export const REFRESH_REUSE_GRACE_SECONDS = 60;

export const SCOPE = 'immich';

const nowSeconds = () => Math.floor(Date.now() / 1000);

class ClientsStore {
  constructor(
    private readonly store: Store,
    private readonly config: Config,
  ) {}

  getClient(clientId: string): ClientInformation | undefined {
    return this.store.getClient(clientId);
  }

  /**
   * Registers a client whose redirect URIs are all on the allow-list. A confidential client gets a secret
   * that never expires: an expiring secret would silently end every sign-in after it.
   */
  registerClient(metadata: ClientMetadata): ClientInformation {
    const rejected = metadata.redirect_uris.filter(
      (uri) => !redirectUriAllowed(uri, this.config.allowedRedirectUris),
    );
    if (rejected.length > 0) {
      throw new OAuthError(
        'invalid_client_metadata',
        `redirect_uri not allowed on this server: ${rejected.join(', ')}`,
      );
    }
    const now = nowSeconds();
    const confidential = metadata.token_endpoint_auth_method !== 'none';
    const client: ClientInformation = {
      ...metadata,
      client_id: randomUUID(),
      client_id_issued_at: now,
      ...(confidential
        ? { client_secret: randomBytes(32).toString('hex'), client_secret_expires_at: 0 }
        : {}),
    };
    this.store.saveClient(client, now);
    return client;
  }
}

/** The authorization server's state machine: sign-in requests, codes, tokens, revocation. */
export class ImmichOAuthProvider {
  readonly clientsStore: ClientsStore;

  constructor(
    private readonly store: Store,
    private readonly config: Config,
    private readonly loginPath: string,
  ) {
    this.clientsStore = new ClientsStore(store, config);
  }

  /** Shows the Immich sign-in form; the login route finishes the flow. */
  authorize(client: ClientInformation, params: AuthorizationParams, res: Response): void {
    const id = newToken();
    this.store.savePending({
      id,
      clientId: client.client_id,
      redirectUri: params.redirectUri,
      codeChallenge: params.codeChallenge,
      state: params.state,
      scopes: params.scopes.length ? params.scopes : [SCOPE],
      resource: params.resource?.href,
      expiresAt: nowSeconds() + PENDING_TTL_SECONDS,
    });
    const nonce = newToken(16);
    res
      .status(200)
      .set(signInPageHeaders(params.redirectUri, nonce))
      .type('html')
      .send(
        renderLoginPage({
          nonce,
          action: this.loginPath,
          requestId: id,
          clientName: client.client_name,
          redirectUri: params.redirectUri,
          immichUrl: this.config.immichPublicUrl,
          keyName: this.config.apiKeyName,
        }),
      );
  }

  /** Called by the login route once Immich accepted the password and the grant exists. */
  issueCode(grantId: string, pendingId: string): URL {
    const pending = this.store.getPending(pendingId, nowSeconds());
    if (!pending) throw invalidGrant('sign-in request expired');
    this.store.deletePending(pendingId);
    const code = newToken();
    this.store.saveCode(hashToken(code), {
      grantId,
      clientId: pending.clientId,
      codeChallenge: pending.codeChallenge,
      redirectUri: pending.redirectUri,
      resource: pending.resource,
      expiresAt: nowSeconds() + CODE_TTL_SECONDS,
    });
    const target = new URL(pending.redirectUri);
    target.searchParams.set('code', code);
    if (pending.state !== undefined) target.searchParams.set('state', pending.state);
    target.searchParams.set('iss', this.config.publicUrl.href);
    return target;
  }

  /**
   * Exchanges a code for tokens: once, only for the client it was issued to, only with the PKCE verifier of
   * its challenge, and only for the redirect URI and resource it was requested for.
   */
  async exchangeAuthorizationCode(
    client: ClientInformation,
    authorizationCode: string,
    codeVerifier: string,
    redirectUri?: string,
    resource?: URL,
  ): Promise<TokenResponse> {
    const hash = hashToken(authorizationCode);
    // Check the client and verifier before consuming, so a wrong presenter cannot burn the code.
    const pending = this.store.getCode(hash, nowSeconds());
    if (pending?.clientId !== client.client_id) throw invalidGrant('invalid authorization code');
    if (!pkceMatches(codeVerifier, pending.codeChallenge)) {
      throw invalidGrant('code_verifier does not match the challenge');
    }
    const code = this.store.takeCode(hash, nowSeconds());
    if (!code) throw invalidGrant('invalid authorization code');
    if (redirectUri !== undefined && redirectUri !== code.redirectUri) {
      throw invalidGrant('redirect_uri does not match the authorization request');
    }
    if (resource && code.resource && resource.href !== code.resource) {
      throw invalidGrant('resource does not match the authorization request');
    }
    const grant = this.store.getGrant(code.grantId);
    if (!grant) throw invalidGrant('the sign-in was revoked');
    return this.issueTokens(grant);
  }

  async exchangeRefreshToken(client: ClientInformation, refreshToken: string): Promise<TokenResponse> {
    const now = nowSeconds();
    const hash = hashToken(refreshToken);
    const token = this.store.getRefreshToken(hash, now);
    if (!token) throw invalidGrant('invalid refresh token');
    const grant = this.store.getGrant(token.grantId);
    if (!grant || grant.clientId !== client.client_id) throw invalidGrant('invalid refresh token');
    if (token.usedAt !== undefined && now - token.usedAt > REFRESH_REUSE_GRACE_SECONDS) {
      // A rotated-out token came back: someone holds a copy. End the whole sign-in.
      this.store.deleteGrant(grant.id);
      throw invalidGrant('refresh token reuse detected; sign in again');
    }
    this.store.markRefreshTokenUsed(hash, now);
    return this.issueTokens(grant);
  }

  private issueTokens(grant: Grant): TokenResponse {
    const now = nowSeconds();
    const accessToken = newToken();
    const refreshToken = newToken();
    this.store.saveAccessToken(hashToken(accessToken), {
      grantId: grant.id,
      expiresAt: now + this.config.accessTokenTtlSeconds,
    });
    this.store.saveRefreshToken(hashToken(refreshToken), {
      grantId: grant.id,
      expiresAt: now + this.config.refreshTokenTtlSeconds,
    });
    return {
      access_token: accessToken,
      token_type: 'Bearer',
      expires_in: this.config.accessTokenTtlSeconds,
      refresh_token: refreshToken,
      scope: grant.scopes.join(' '),
    };
  }

  /** The grant an unexpired access token belongs to; `invalid_token` (401) otherwise. */
  async verifyAccessToken(token: string): Promise<AccessTokenInfo> {
    const access = this.store.getAccessToken(hashToken(token), nowSeconds());
    const grant = access && this.store.getGrant(access.grantId);
    if (!access || !grant) throw new OAuthError('invalid_token', 'invalid or expired access token', 401);
    return { grantId: grant.id, clientId: grant.clientId, scopes: grant.scopes, expiresAt: access.expiresAt };
  }

  /** RFC 7009: a client revokes only its own tokens, and an unknown token is not an error. */
  async revokeToken(client: ClientInformation, token: string): Promise<void> {
    const hash = hashToken(token);
    const now = nowSeconds();
    const refresh = this.store.getRefreshToken(hash, now);
    if (refresh) {
      const grant = this.store.getGrant(refresh.grantId);
      // Revoking a refresh token ends the sign-in it belongs to.
      if (grant?.clientId === client.client_id) this.store.deleteGrant(grant.id);
      return;
    }
    const access = this.store.getAccessToken(hash, now);
    if (access && this.store.getGrant(access.grantId)?.clientId === client.client_id) {
      this.store.deleteAccessToken(hash);
    }
  }
}
