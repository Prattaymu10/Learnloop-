import { Module } from '@nestjs/common';
import { AuthController } from './auth.controller';
import { AuthService } from './auth.service';
import { CryptoService } from './crypto.service';
import { GoogleOidcService } from './google-oidc.service';
import { InstitutionGuard } from './institution.guard';
import { JwtAuthGuard } from './jwt-auth.guard';
import { OtpService } from './otp.service';
import { PasswordService } from './password.service';
import { RefreshTokenService } from './refresh-token.service';
import { SessionValidatorService } from './session-validator.service';
import { TokenService } from './token.service';
import { TotpService } from './totp.service';

/** Module 1 — Auth core (FR-1.1—1.4, 1.11—1.13). */
@Module({
  controllers: [AuthController],
  providers: [
    AuthService,
    CryptoService,
    PasswordService,
    TokenService,
    RefreshTokenService,
    TotpService,
    OtpService,
    GoogleOidcService,
    SessionValidatorService,
    JwtAuthGuard,
    InstitutionGuard,
  ],
  exports: [
    AuthService,
    CryptoService,
    TokenService,
    TotpService,
    SessionValidatorService,
    JwtAuthGuard,
    InstitutionGuard,
  ],
})
export class AuthModule {}
