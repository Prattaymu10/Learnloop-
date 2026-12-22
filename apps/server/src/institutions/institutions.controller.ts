import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Post,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { TokenClaims } from '../auth/token.service';
import { CurrentUser } from '../auth/current-user.decorator';
import { InstitutionGuard } from '../auth/institution.guard';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { parseInput } from '../common/validation';
import { RequirePermission } from '../permissions/require-permission.decorator';
import {
  createBranchSchema,
  createInstitutionSchema,
  updateInstitutionSchema,
} from './institutions.schemas';
import { InstitutionsService } from './institutions.service';

@ApiTags('institutions')
@ApiBearerAuth()
@Controller('institutions')
export class InstitutionsController {
  constructor(private readonly institutions: InstitutionsService) {}

  @Post()
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({ summary: 'Create an institution (owner bootstrap) with roles and default branch' })
  async create(@CurrentUser() user: TokenClaims, @Body() body: unknown) {
    const input = parseInput(createInstitutionSchema, body);
    return this.institutions.create(user.sub, input);
  }

  @Get()
  @UseGuards(JwtAuthGuard)
  @ApiOperation({ summary: 'List institutions the current user belongs to (FR-1.4)' })
  async list(@CurrentUser() user: TokenClaims) {
    return { institutions: await this.institutions.listForUser(user.sub) };
  }

  @Get('current')
  @UseGuards(JwtAuthGuard, InstitutionGuard)
  @ApiOperation({ summary: 'Details of the active institution and its branches' })
  async current(@CurrentUser() user: TokenClaims) {
    return this.institutions.getCurrent(user.inst as string);
  }

  @Patch('current')
  @UseGuards(JwtAuthGuard, InstitutionGuard)
  @RequirePermission('course:manage', { resource: () => ({ type: 'institution' }) })
  @ApiOperation({ summary: 'Update institution settings (owner/admin)' })
  async update(@CurrentUser() user: TokenClaims, @Body() body: unknown) {
    const input = parseInput(updateInstitutionSchema, body);
    return this.institutions.update(user.inst as string, user.sub, input);
  }

  @Get('current/members')
  @UseGuards(JwtAuthGuard, InstitutionGuard)
  @RequirePermission('user:invite', { resource: () => ({ type: 'institution' }) })
  @ApiOperation({ summary: 'List institution members with role and status (owner/admin)' })
  async members(@CurrentUser() user: TokenClaims) {
    return { members: await this.institutions.listMembers(user.inst as string) };
  }

  @Get('current/branches')
  @UseGuards(JwtAuthGuard, InstitutionGuard)
  @ApiOperation({ summary: 'List branches of the active institution' })
  async branches(@CurrentUser() user: TokenClaims) {
    return { branches: await this.institutions.listBranches(user.inst as string) };
  }

  @Post('current/branches')
  @UseGuards(JwtAuthGuard, InstitutionGuard)
  @RequirePermission('course:manage', { resource: () => ({ type: 'institution' }) })
  @ApiOperation({ summary: 'Create a branch in the active institution (owner/admin)' })
  async createBranch(@CurrentUser() user: TokenClaims, @Body() body: unknown) {
    const input = parseInput(createBranchSchema, body);
    return this.institutions.createBranch(user.inst as string, input);
  }
}
