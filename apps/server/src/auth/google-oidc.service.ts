import { createHash, createPublicKey, randomBytes, verify as verifySignature } from 'node:crypto';
import {
  Injectable,
  Logger,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Env } from '../config/env';
import { RedisService } from '../redis/redis.service';

const GOOGLE_AUTH_ENDPOINT = 'https://accounts.google.com/o/oauth2/v2/auth';
const GOOGLE_TOKEN_ENDPOINT = 'https://oauth2.googleapis.com/token';
const GOOGLE_JWKS_ENDPOINT = 'https://www.googleapis.com/oauth2/v3/certs';
const STATE_TTL_SECONDS = 600;
const STATE_PREFIX = 'learnloop:oidc:google:state:';

export interface GoogleProfile {
  sub: string;
  email: string;
  name: string;
  emailVerified: boolean;
}

interface GoogleJwk {
  kty?: string;
  kid?: string;
  use?: string;
  alg?: string;
  n?: string;
  e?: string;
  x5c?: string[];
  [key: string]: unknown;
}

/**
 * Google OpenID Connect (FR-1.3) — authorization code flow with PKCE, state and
 * nonce stored in Redis, and ID token signature verification against Google's
 * JWKS (RS256). Endpoints return 503 while GOOGLE_CLIENT_ID/SECRET are unset.
 */
@Injectable()
export class GoogleOidcService {
  private readonly logger = new Logger(GoogleOidcService.name);
  private jwksCache?: { keys: GoogleJwk[]; expiresAt: number };

  constructor(
    private readonly config: ConfigService<Env, true>,
    private readonly redis: RedisService,
  ) {}

  isConfigured(): boolean {
    return Boolean(
      this.config.get('GOOGLE_CLIENT_ID', { infer: true }) &&
        this.config.get('GOOGLE_CLIENT_SECRET', { infer: true }),
    );
  }

  async buildAuthorizationUrl(): Promise<string> {
    const settings = this.requireSettings();
    const state = randomBytes(16).toString('base64url');
    const nonce = randomBytes(16).toString('base64url');
    const verifier = randomBytes(32).toString('base64url');
    const challenge = createHash('sha256').update(verifier).digest('base64url');

    try {
      const client = await this.redis.getReadyClient();
      await client.set(
        `${STATE_PREFIX}${state}`,
        JSON.stringify({ verifier, nonce }),
        'EX',
        STATE_TTL_SECONDS,
      );
    } catch {
      throw new ServiceUnavailableException('Sign-in service is temporarily unavailable');
    }

    const params = new URLSearchParams({
      client_id: settings.clientId,
      redirect_uri: settings.redirectUri,
      response_type: 'code',
      scope: 'openid email profile',
      state,
      nonce,
      code_challenge: challenge,
      code_challenge_method: 'S256',
      prompt: 'select_account',
    });
    return `${GOOGLE_AUTH_ENDPOINT}?${params.toString()}`;
  }

  async handleCallback(code: string, state: string): Promise<GoogleProfile> {
    const settings = this.requireSettings();
    if (!code || !state) {
      throw new UnauthorizedException('Google sign-in callback is incomplete');
    }

    let stored: string | null;
    try {
      const client = await this.redis.getReadyClient();
      const key = `${STATE_PREFIX}${state}`;
      stored = await client.getdel(key);
    } catch {
      throw new ServiceUnavailableException('Sign-in service is temporarily unavailable');
    }

    if (!stored) {
      throw new UnauthorizedException('Google sign-in state is invalid or has expired');
    }

    let nonce: string;
    let verifier: string;
    try {
      const parsed = JSON.parse(stored) as { verifier?: string; nonce?: string };
      if (!parsed.verifier || !parsed.nonce) throw new Error('incomplete state');
      verifier = parsed.verifier;
      nonce = parsed.nonce;
    } catch {
      throw new UnauthorizedException('Google sign-in state is invalid or has expired');
    }

    let response: Response;
    try {
      response = await fetch(GOOGLE_TOKEN_ENDPOINT, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          code,
          client_id: settings.clientId,
          client_secret: settings.clientSecret,
          redirect_uri: settings.redirectUri,
          code_verifier: verifier,
        }),
      });
    } catch {
      throw new ServiceUnavailableException('Google sign-in is temporarily unavailable');
    }

    if (!response.ok) {
      this.logger.warn(`Google token exchange failed with status ${response.status}`);
      throw new UnauthorizedException('Google sign-in failed');
    }

    const tokenBody = (await response.json()) as { id_token?: unknown };
    if (typeof tokenBody.id_token !== 'string') {
      throw new UnauthorizedException('Google sign-in did not return an ID token');
    }

    return this.verifyIdToken(tokenBody.id_token, nonce, settings.clientId);
  }

  private requireSettings(): { clientId: string; clientSecret: string; redirectUri: string } {
    const clientId = this.config.get('GOOGLE_CLIENT_ID', { infer: true });
    const clientSecret = this.config.get('GOOGLE_CLIENT_SECRET', { infer: true });
    if (!clientId || !clientSecret) {
      throw new ServiceUnavailableException('Google sign-in is not configured');
    }
    return {
      clientId,
      clientSecret,
      redirectUri: this.config.get('GOOGLE_REDIRECT_URI', { infer: true }),
    };
  }

  private async verifyIdToken(
    idToken: string,
    expectedNonce: string,
    clientId: string,
  ): Promise<GoogleProfile> {
    const parts = idToken.split('.');
    if (parts.length !== 3) throw new UnauthorizedException('Invalid Google ID token');

    let header: { alg?: string; kid?: string };
    let payload: Record<string, unknown>;
    try {
      header = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8')) as typeof header;
      payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as Record<
        string,
        unknown
      >;
    } catch {
      throw new UnauthorizedException('Invalid Google ID token');
    }

    if (header.alg !== 'RS256' || !header.kid) {
      throw new UnauthorizedException('Unsupported Google ID token');
    }

    const jwk = await this.findSigningKey(header.kid);
    let signatureValid = false;
    try {
      const publicKey = createPublicKey({
        key: jwk,
        format: 'jwk',
      } as unknown as Parameters<typeof createPublicKey>[0]);
      signatureValid = verifySignature(
        'RSA-SHA256',
        Buffer.from(`${parts[0]}.${parts[1]}`),
        publicKey,
        Buffer.from(parts[2], 'base64url'),
      );
    } catch {
      signatureValid = false;
    }
    if (!signatureValid) {
      throw new UnauthorizedException('Invalid Google ID token signature');
    }

    const nowSeconds = Math.floor(Date.now() / 1000);
    const issuer = payload.iss;
    if (issuer !== 'https://accounts.google.com' && issuer !== 'accounts.google.com') {
      throw new UnauthorizedException('Invalid Google ID token issuer');
    }
    if (payload.aud !== clientId) {
      throw new UnauthorizedException('Google ID token audience mismatch');
    }
    if (typeof payload.exp !== 'number' || payload.exp <= nowSeconds) {
      throw new UnauthorizedException('Google ID token has expired');
    }
    if (typeof payload.iat === 'number' && payload.iat > nowSeconds + 300) {
      throw new UnauthorizedException('Google ID token is not yet valid');
    }
    if (payload.nonce !== expectedNonce) {
      throw new UnauthorizedException('Google ID token nonce mismatch');
    }
    if (
      payload.email_verified !== true ||
      typeof payload.email !== 'string' ||
      typeof payload.sub !== 'string'
    ) {
      throw new UnauthorizedException('Google account email is not verified');
    }

    const email = payload.email.trim().toLowerCase();
    const name =
      typeof payload.name === 'string' && payload.name.trim()
        ? payload.name.trim().slice(0, 120)
        : email.split('@')[0];
    return { sub: payload.sub, email, name, emailVerified: true };
  }

  private async findSigningKey(kid: string): Promise<GoogleJwk> {
    const now = Date.now();
    if (this.jwksCache && this.jwksCache.expiresAt > now) {
      const cached = this.jwksCache.keys.find((key) => key.kid === kid);
      if (cached) return cached;
    }

    let response: Response;
    try {
      response = await fetch(GOOGLE_JWKS_ENDPOINT);
    } catch {
      throw new ServiceUnavailableException('Google sign-in is temporarily unavailable');
    }
    if (!response.ok) {
      throw new ServiceUnavailableException('Google sign-in is temporarily unavailable');
    }

    const body = (await response.json()) as { keys?: GoogleJwk[] };
    const keys = Array.isArray(body.keys) ? body.keys : [];
    const maxAgeMatch = /max-age=(\d+)/.exec(response.headers.get('cache-control') ?? '');
    const maxAgeSeconds = maxAgeMatch ? Math.max(60, Number(maxAgeMatch[1])) : 3600;
    this.jwksCache = { keys, expiresAt: now + maxAgeSeconds * 1000 };

    const key = keys.find((candidate) => candidate.kid === kid);
    if (!key) {
      throw new UnauthorizedException('Unknown Google signing key');
    }
    return key;
  }
}
