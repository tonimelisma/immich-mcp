import * as z from 'zod';

/** A URL a browser may be sent to: parseable and not a script or data scheme. */
const SafeUrl = z.url().refine((value) => {
  const { protocol } = new URL(value);
  return protocol !== 'javascript:' && protocol !== 'data:' && protocol !== 'vbscript:';
}, 'URL cannot use javascript:, data:, or vbscript: scheme');
const OptionalSafeUrl = SafeUrl.optional().or(z.literal('').transform(() => undefined));

/** RFC 7591 client metadata, as a registration request carries it. Unknown fields are dropped. */
export const ClientMetadataSchema = z
  .object({
    redirect_uris: z.array(SafeUrl),
    token_endpoint_auth_method: z.string().optional(),
    grant_types: z.array(z.string()).optional(),
    response_types: z.array(z.string()).optional(),
    client_name: z.string().optional(),
    client_uri: SafeUrl.optional(),
    logo_uri: OptionalSafeUrl,
    scope: z.string().optional(),
    contacts: z.array(z.string()).optional(),
    tos_uri: OptionalSafeUrl,
    policy_uri: z.string().optional(),
    jwks_uri: SafeUrl.optional(),
    jwks: z.unknown().optional(),
    software_id: z.string().optional(),
    software_version: z.string().optional(),
    software_statement: z.string().optional(),
  })
  .strip();

export type ClientMetadata = z.infer<typeof ClientMetadataSchema>;

/** A registered client as stored and as returned by registration (RFC 7591 §3.2.1). */
export interface ClientInformation extends ClientMetadata {
  client_id: string;
  client_id_issued_at: number;
  /** Only for confidential clients. */
  client_secret?: string;
  /** 0: never expires. */
  client_secret_expires_at?: number;
}

/** RFC 8414 authorization server metadata, the fields this server publishes. */
export interface AuthorizationServerMetadata {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  registration_endpoint: string;
  revocation_endpoint: string;
  response_types_supported: string[];
  grant_types_supported: string[];
  code_challenge_methods_supported: string[];
  token_endpoint_auth_methods_supported: string[];
  revocation_endpoint_auth_methods_supported: string[];
  scopes_supported: string[];
  authorization_response_iss_parameter_supported: boolean;
}

/** RFC 9728 protected resource metadata. */
export interface ProtectedResourceMetadata {
  resource: string;
  authorization_servers: string[];
  scopes_supported: string[];
  bearer_methods_supported: string[];
  resource_name: string;
  resource_documentation: string;
}

/** A token response (RFC 6749 §5.1). */
export interface TokenResponse {
  access_token: string;
  token_type: 'Bearer';
  expires_in: number;
  refresh_token: string;
  scope: string;
}

/** What a verified access token stands for. */
export interface AccessTokenInfo {
  grantId: string;
  clientId: string;
  scopes: string[];
  expiresAt: number;
}

/** The validated parameters of an authorization request. */
export interface AuthorizationParams {
  redirectUri: string;
  codeChallenge: string;
  state?: string;
  scopes: string[];
  resource?: URL;
}
