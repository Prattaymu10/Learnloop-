import {
  Body,
  Controller,
  ForbiddenException,
  Get,
  HttpCode,
  HttpStatus,
  Patch,
  Post,
  Query,
  Req,
  Res,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Request, Response } from 'express';
import { readCookie } from '../common/http-cookies';
import { assertAllowedOrigin } from '../common/origin';
import { parseInput } from '../common/validation';
import type { Env } from '../config/env';
import { AuthService, type AuthOutcome, type SessionResult } from './auth.service';
import {
  loginSchema,
  otpRequestSchema,
  otpVerifySchema,
  signupSchema,
  switchInstitutionSchema,
  totpCodeSchema,
  totpDisableSchema,
  twoFactorVerifySchema,
  updateProfileSchema,
} from './auth.schemas';
import type { ClientMeta } from './auth.types';
import { CurrentUser } from './current-user.decorator';
import { GoogleOidcService } from './google-oidc.service';
import { JwtAuthGuard } from './jwt-auth.guard';
import { RefreshTokenService } from './refresh-token.service';
import type { TokenClaims } from './token.service';

@ApiTags('auth')
@Controller('auth')
export class AuthController {
  constructor(
    private readonly auth: AuthService,
    private readonly refreshTokens: RefreshTokenService,
    private readonly google: GoogleOidcService,
    private readonly config: ConfigService<Env, true>,
  ) {}

  // --- Public flows -------------------------------------------------------------

  @Post('signup')
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({ summary: 'Email + password signup (Argon2id) and session' })
  async signup(
    @Body() body: unknown,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    const input = parseInput(signupSchema, body);
    const session = await this.auth.signup(input, this.meta(req));
    this.setRefreshCookie(res, session);
    return this.publicSession(session);
  }

  @Post('login')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Email + password login (may return a 2FA challenge)' })
  async login(
    @Body() body: unknown,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    const input = parseInput(loginSchema, body);
    const outcome = await this.auth.login(input, this.meta(req));
    return this.respondWithOutcome(outcome, res);
  }

  @Post('otp/request')
  @HttpCode(HttpStatus.ACCEPTED)
  @ApiOperation({ summary: 'Send a 6-digit phone OTP (5-min expiry, rate-limited)' })
  async requestOtp(@Body() body: unknown, @Req() req: Request) {
    const { phone } = parseInput(otpRequestSchema, body);
    return this.auth.requestOtp(phone, this.meta(req));
  }

  @Post('otp/verify')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Verify a phone OTP; signs in or creates a phone-only account' })
  async verifyOtp(
    @Body() body: unknown,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    const input = parseInput(otpVerifySchema, body);
    const outcome = await this.auth.verifyOtp(input, this.meta(req));
    return this.respondWithOutcome(outcome, res);
  }

  @Post('2fa/verify')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Complete login with a TOTP code and a 2FA challenge token' })
  async verifyTwoFactor(
    @Body() body: unknown,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    const input = parseInput(twoFactorVerifySchema, body);
    const session = await this.auth.verifyTwoFactor(input, this.meta(req));
    this.setRefreshCookie(res, session);
    return this.publicSession(session);
  }

  @Post('refresh')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Rotate the refresh cookie and issue a new access token' })
  async refresh(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    this.assertAllowedOrigin(req);
    const token = readCookie(req, this.refreshTokens.cookieName);
    try {
      const session = await this.auth.refresh(token, this.meta(req));
      this.setRefreshCookie(res, session);
      return this.publicSession(session);
    } catch (error) {
      res.clearCookie(this.refreshTokens.cookieName, this.refreshTokens.clearCookieOptions());
      throw error;
    }
  }

  @Post('logout')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({ summary: 'Revoke the refresh token family and clear the cookie' })
  async logout(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ): Promise<void> {
    this.assertAllowedOrigin(req);
    const token = readCookie(req, this.refreshTokens.cookieName);
    await this.auth.logout(token);
    res.clearCookie(this.refreshTokens.cookieName, this.refreshTokens.clearCookieOptions());
  }

  // --- Authenticated flows ----------------------------------------------------------

  @Post('switch-institution')
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.OK)
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Switch active institution and mint a token with inst/role/scopes claims (FR-1.4)',
  })
  async switchInstitution(
    @CurrentUser() user: TokenClaims,
    @Body() body: unknown,
    @Req() req: Request,
  ) {
    this.assertAllowedOrigin(req);
    const input = parseInput(switchInstitutionSchema, body);
    const refreshToken = readCookie(req, this.refreshTokens.cookieName);
    return this.auth.switchInstitution(user.sub, input.institutionId, refreshToken);
  }

  @Get('me')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Current user and token claims (includes impersonation banner data)' })
  async me(@CurrentUser() user: TokenClaims) {
    return this.auth.getMe(user.sub, user);
  }

  @Patch('me')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Update profile: date of birth and guardian consent for under-18 accounts (FR-1.13)',
  })
  async updateMe(
    @CurrentUser() user: TokenClaims,
    @Body() body: unknown,
    @Req() req: Request,
  ) {
    assertAllowedOrigin(req, this.config.get('WEB_ORIGIN', { infer: true }));
    const input = parseInput(updateProfileSchema, body);
    return this.auth.updateProfile(user.sub, input);
  }

  @Post('2fa/setup')
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.OK)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Generate a TOTP secret for authenticator apps' })
  async setupTotp(@CurrentUser() user: TokenClaims) {
    return this.auth.setupTotp(user.sub);
  }

  @Post('2fa/enable')
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.OK)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Confirm a TOTP code and enable 2FA' })
  async enableTotp(@CurrentUser() user: TokenClaims, @Body() body: unknown) {
    const { code } = parseInput(totpCodeSchema, body);
    return this.auth.enableTotp(user.sub, code);
  }

  @Post('2fa/disable')
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.OK)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Disable 2FA (TOTP code + password when the account has one)' })
  async disableTotp(@CurrentUser() user: TokenClaims, @Body() body: unknown) {
    const input = parseInput(totpDisableSchema, body);
    return this.auth.disableTotp(user.sub, input.code, input.password);
  }

  // --- Google OIDC (FR-1.3) ------------------------------------------------------------

  @Get('google')
  @ApiOperation({ summary: 'Redirect to Google OIDC sign-in (503 when not configured)' })
  async googleStart(@Res() res: Response): Promise<void> {
    const url = await this.google.buildAuthorizationUrl();
    res.redirect(HttpStatus.FOUND, url);
  }

  @Get('google/callback')
  @ApiOperation({ summary: 'Google OIDC callback: sets the refresh cookie and redirects to the web app' })
  async googleCallback(
    @Query('code') code: string | undefined,
    @Query('state') state: string | undefined,
    @Query('error') error: string | undefined,
    @Req() req: Request,
    @Res() res: Response,
  ): Promise<void> {
    if (error) throw new UnauthorizedException('Google sign-in was cancelled');
    const profile = await this.google.handleCallback(code ?? '', state ?? '');
    const outcome = await this.auth.loginWithGoogle(profile, this.meta(req));
    if ('refreshToken' in outcome) {
      this.setRefreshCookie(res, outcome);
      res.redirect(HttpStatus.FOUND, `${this.webOrigin()}/auth/callback`);
      return;
    }
    res.status(HttpStatus.OK).json(outcome);
  }

  // --- Helpers ------------------------------------------------------------------------

  private meta(req: Request): ClientMeta {
    const userAgent = req.headers['user-agent'];
    return {
      ip: req.ip,
      userAgent: typeof userAgent === 'string' ? userAgent : undefined,
    };
  }

  private publicSession(session: SessionResult) {
    const { accessToken, tokenType, expiresIn, user, institution } = session;
    return { accessToken, tokenType, expiresIn, user, institution: institution ?? null };
  }

  private respondWithOutcome(outcome: AuthOutcome, res: Response) {
    if ('refreshToken' in outcome) {
      this.setRefreshCookie(res, outcome);
      return this.publicSession(outcome);
    }
    return outcome;
  }

  private setRefreshCookie(res: Response, session: SessionResult): void {
    res.cookie(
      this.refreshTokens.cookieName,
      session.refreshToken,
      this.refreshTokens.cookieOptions(session.refreshExpiresAt),
    );
  }

  /** CSRF defence-in-depth alongside SameSite=Strict: reject foreign browser origins. */
  private assertAllowedOrigin(req: Request): void {
    assertAllowedOrigin(req, this.config.get('WEB_ORIGIN', { infer: true }));
  }

  private webOrigin(): string {
    return (
      this.config
        .get('WEB_ORIGIN', { infer: true })
        .split(',')
        .map((value) => value.trim())
        .filter(Boolean)[0] ?? 'http://localhost:3000'
    );
  }
}
