import { Controller, Get, Param, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { CurrentUser } from '../auth/current-user.decorator';
import { InstitutionGuard } from '../auth/institution.guard';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import type { TokenClaims } from '../auth/token.service';
import { RequirePermission } from '../permissions/require-permission.decorator';
import { GradesService } from './grades.service';

@ApiTags('grades')
@ApiBearerAuth()
@Controller('grades')
export class GradesController {
  constructor(private readonly grades: GradesService) {}

  @Get('report-cards/:studentUserId')
  @UseGuards(JwtAuthGuard, InstitutionGuard)
  @RequirePermission('grade:view')
  @ApiOperation({
    summary:
      'Read a student report card (Phase 1 acceptance seam; unpublished grades are hidden and invisible students return 404)',
  })
  async reportCard(
    @CurrentUser() user: TokenClaims,
    @Param('studentUserId') studentUserId: string,
  ) {
    return this.grades.getReportCard(user.sub, user.inst as string, studentUserId);
  }
}
