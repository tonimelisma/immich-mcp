import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { rateLimit } from 'express-rate-limit';
import { safeEqual } from '../crypto.js';
import type { Store } from '../store.js';
import type { ClientInformation } from './types.js';

/** An OAuth error response (RFC 6749 §5.2): `error` code, description, HTTP status. */
export class OAuthError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status = 400,
  ) {
    super(message);
  }

  toJSON() {
    return { error: this.code, error_description: this.message };
  }
}

export const invalidRequest = (message: string) => new OAuthError('invalid_request', message);
export const invalidClient = (message: string) => new OAuthError('invalid_client', message);
export const invalidGrant = (message: string) => new OAuthError('invalid_grant', message);

/** Sends an OAuth error as JSON; anything else is a 500 that says nothing about the cause. */
export function sendError(res: Response, error: unknown, log: (message: string) => void): void {
  if (error instanceof OAuthError) {
    res.status(error.status).json(error.toJSON());
    return;
  }
  log(`OAuth endpoint error: ${error instanceof Error ? error.message : String(error)}`);
  res.status(500).json({ error: 'server_error', error_description: 'Internal Server Error' });
}

/**
 * Open CORS for the endpoints browser-based clients call directly (discovery, registration, token,
 * revocation). They carry no cookies, so any origin may call them; a preflight is answered here.
 */
export function cors(): RequestHandler {
  return (req, res, next) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    if (req.method !== 'OPTIONS') {
      next();
      return;
    }
    res.setHeader('Access-Control-Allow-Methods', 'GET,HEAD,PUT,PATCH,POST,DELETE');
    const requested = req.get('access-control-request-headers');
    if (requested) {
      res.setHeader('Access-Control-Allow-Headers', requested);
      res.vary('Access-Control-Request-Headers');
    }
    res.setHeader('Content-Length', '0');
    res.status(204).end();
  };
}

/** 405 with an `Allow` header for any other method. */
export function allowedMethods(methods: string[]): RequestHandler {
  return (req, res, next) => {
    if (methods.includes(req.method)) {
      next();
      return;
    }
    res
      .status(405)
      .set('Allow', methods.join(', '))
      .json(
        new OAuthError(
          'method_not_allowed',
          `The method ${req.method} is not allowed for this endpoint`,
          405,
        ),
      );
  };
}

/** Per-IP rate limit answering 429 with an OAuth `too_many_requests` error. */
export function limit(windowMinutes: number, max: number, what: string): RequestHandler {
  return rateLimit({
    windowMs: windowMinutes * 60 * 1000,
    limit: max,
    standardHeaders: true,
    legacyHeaders: false,
    message: new OAuthError(
      'too_many_requests',
      `You have exceeded the rate limit for ${what}`,
      429,
    ).toJSON(),
  });
}

const field = (body: unknown, name: string): string | undefined => {
  const value = (body as Record<string, unknown> | undefined)?.[name];
  return typeof value === 'string' ? value : undefined;
};

/** The client credentials of a token or revocation request: HTTP Basic (RFC 6749 §2.3.1) or the body. */
function credentials(req: Request): { clientId?: string; clientSecret?: string } {
  const header = req.get('authorization');
  if (header && /^basic /i.test(header)) {
    const decoded = Buffer.from(header.slice(6).trim(), 'base64').toString('utf8');
    const colon = decoded.indexOf(':');
    if (colon < 0) throw invalidClient('Malformed Basic credentials');
    try {
      return {
        clientId: decodeURIComponent(decoded.slice(0, colon)),
        clientSecret: decodeURIComponent(decoded.slice(colon + 1)),
      };
    } catch {
      throw invalidClient('Malformed Basic credentials');
    }
  }
  return { clientId: field(req.body, 'client_id'), clientSecret: field(req.body, 'client_secret') };
}

export interface ClientRequest extends Request {
  client?: ClientInformation;
}

/**
 * Identifies the client of a token or revocation request. A public client names itself; a confidential
 * client must also present its secret.
 */
export function authenticateClient(store: Store, log: (message: string) => void): RequestHandler {
  return (req: ClientRequest, res: Response, next: NextFunction) => {
    try {
      const { clientId, clientSecret } = credentials(req);
      if (!clientId) throw invalidRequest('client_id is required');
      const client = store.getClient(clientId);
      if (!client) throw invalidClient('Invalid client_id');
      if (client.client_secret) {
        if (!clientSecret) throw invalidClient('Client secret is required');
        if (!safeEqual(client.client_secret, clientSecret)) throw invalidClient('Invalid client_secret');
        const expires = client.client_secret_expires_at;
        if (expires && expires < Math.floor(Date.now() / 1000))
          throw invalidClient('Client secret has expired');
      }
      req.client = client;
      next();
    } catch (error) {
      sendError(res, error, log);
    }
  };
}
