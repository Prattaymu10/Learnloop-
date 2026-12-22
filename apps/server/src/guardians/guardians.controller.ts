import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Request } from 'express';
import { CurrentUser } from '../auth/current-user.decorator';
import { InstitutionGuard } from '../auth/institution.guard';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import type { TokenClaims } from '../auth/token.service';
import { parseInput } from '../common/validation';
import { RequirePermission } from '../permissions/require-permission.decorator';
import {
  acceptGuardianInviteSchema,
  createGuardianInviteSchema,
  createLinkCodeSchema,
  redeemLinkCodeSchema,
} from './guardians.schemas';
import { GuardiansService } from './guardians.service';

@ApiTags('guardians')
@ApiBearerAuth()
@Controller('guardians')
export class GuardiansController {
  constructor(private readonly guardians: GuardiansService) {}

  @Post('link-code')
  @UseGuards(JwtAuthGuard, InstitutionGuard)
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({
    summary: 'Generate/rotate a per-student guardian link code (students, or staff for a student)',
  })
  async createLinkCode(@CurrentUser() user: TokenClaims, @Body() body: unknown) {
    const input = parseInput(createLinkCodeSchema, body);
    return this.guardians.createLinkCode(user.sub, user.inst as string, input);
  }

  @Post('link')
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Redeem a per-student guardian link code' })
  async redeemLinkCode(
    @CurrentUser() user: TokenClaims,
    @Body() body: unknown,
    @Req() req: Request,
  ) {
    const input = parseInput(redeemLinkCodeSchema, body);
    return this.guardians.redeemLinkCode(user.sub, input.code, req.ip);
  }

  @Post('invites')
  @UseGuards(JwtAuthGuard, InstitutionGuard)
  @RequirePermission('user:invite', {
    resource: (req) => {
      const studentUserId = (req.body as { studentUserId?: unknown } | undefined)?.studentUserId;
      return typeof studentUserId === 'string'
        ? { type: 'student', studentUserId }
        : { type: 'institution' };
    },
  })
  @ApiOperation({ summary: 'Create an SMS guardian invite for a student (owner/admin/teacher)' })
  async createInvite(@CurrentUser() user: TokenClaims, @Body() body: unknown) {
    const input = parseInput(createGuardianInviteSchema, body);
    return this.guardians.createInvite(user.sub, user.inst as string, input);
  }

  @Post('invites/accept')
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Accept an SMS guardian invite with the invited phone + code' })
  async acceptInvite(
    @CurrentUser() user: TokenClaims,
    @Body() body: unknown,
    @Req() req: Request,
  ) {
    const input = parseInput(acceptGuardianInviteSchema, body);
    return this.guardians.acceptInvite(user.sub, input, req.ip);
  }

  @Get('children')
  @UseGuards(JwtAuthGuard, InstitutionGuard)
  @ApiOperation({ summary: 'Linked children for the current guardian (child switcher, FR-1.6)' })
  async children(@CurrentUser() user: TokenClaims) {
    return this.guardians.listChildren(user.sub, user.inst as string);
  }

  @Get('links')
  @UseGuards(JwtAuthGuard, InstitutionGuard)
  @RequirePermission('user:invite')
  @ApiOperation({ summary: 'List active guardian links in the institution (owner/admin/teacher)' })
  async links(@CurrentUser() user: TokenClaims) {
    return this.guardians.listLinks(user.inst as string);
  }
}
