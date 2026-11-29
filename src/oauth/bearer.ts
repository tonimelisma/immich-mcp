import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { OAuthError } from './http.js';
import type { ImmichOAuthProvider } from './provider.js';
import type { AccessTokenInfo } from './types.js';

export interface AuthenticatedRequest extends Request {
  token?: AccessTokenInfo;
}

/**
 * Requires a valid, unexpired bearer access token (RFC 6750). A request without one gets 401 with a
 * `WWW-Authenticate` challenge naming the protected-resource metadata, which is how MCP clients find the
 * authorization server.
 */
export function requireBearer(
  provider: ImmichOAuthProvider,
  resourceMetadataUrl: string,
  log: (message: string) => void,
): RequestHandler {
  const challenge = (res: Response, error: OAuthError) => {
    res
      .status(error.status)
      .set(
        'WWW-Authenticate',
        `Bearer error="${error.code}", error_description="${error.message}", resource_metadata="${resourceMetadataUrl}"`,
      )
      .json(error.toJSON());
  };
  return async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    let token: AccessTokenInfo;
    try {
      const header = req.get('authorization');
      if (!header) throw new OAuthError('invalid_token', 'Missing Authorization header', 401);
      const [type, value] = header.split(' ');
      if (type?.toLowerCase() !== 'bearer' || !value) {
        throw new OAuthError(
          'invalid_token',
          "Invalid Authorization header format, expected 'Bearer TOKEN'",
          401,
        );
      }
      token = await provider.verifyAccessToken(value);
    } catch (error) {
      if (error instanceof OAuthError) {
        challenge(res, error);
        return;
      }
      log(`bearer check failed: ${error instanceof Error ? error.message : String(error)}`);
      res.status(500).json({ error: 'server_error', error_description: 'Internal Server Error' });
      return;
    }
    req.token = token;
    next();
  };
}
