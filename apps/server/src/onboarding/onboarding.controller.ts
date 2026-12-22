import {
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Res,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import {
  ApiBearerAuth,
  ApiBody,
  ApiConsumes,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';
import type { Response } from 'express';
import { CurrentUser } from '../auth/current-user.decorator';
import { InstitutionGuard } from '../auth/institution.guard';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import type { TokenClaims } from '../auth/token.service';
import { RequirePermission } from '../permissions/require-permission.decorator';
import { ONBOARDING_MAX_FILE_BYTES } from './onboarding.constants';
import { OnboardingService, type UploadedOnboardingFile } from './onboarding.service';

@ApiTags('onboarding')
@ApiBearerAuth()
@Controller('onboarding')
@UseGuards(JwtAuthGuard, InstitutionGuard)
export class OnboardingController {
  constructor(private readonly onboarding: OnboardingService) {}

  @Post('students')
  @RequirePermission('user:invite', { resource: () => ({ type: 'institution' }) })
  @HttpCode(HttpStatus.ACCEPTED)
  @UseInterceptors(
    FileInterceptor('file', {
      limits: { fileSize: ONBOARDING_MAX_FILE_BYTES, files: 1 },
    }),
  )
  @ApiConsumes('multipart/form-data')
  @ApiBody({
    schema: {
      type: 'object',
      properties: { file: { type: 'string', format: 'binary' } },
      required: ['file'],
    },
  })
  @ApiOperation({
    summary: 'Upload a CSV/XLSX of students; processed asynchronously by the io queue (FR-1.5)',
  })
  async uploadStudents(
    @CurrentUser() user: TokenClaims,
    @UploadedFile() file: UploadedOnboardingFile | undefined,
  ) {
    return this.onboarding.startUpload(user.sub, user.inst as string, file);
  }

  @Get('jobs/:jobId')
  @RequirePermission('user:invite', { resource: () => ({ type: 'institution' }) })
  @ApiOperation({ summary: 'Onboarding job status, progress and summary result' })
  async jobStatus(@CurrentUser() user: TokenClaims, @Param('jobId') jobId: string) {
    return this.onboarding.getJobStatus(user.inst as string, jobId);
  }

  @Get('jobs/:jobId/report')
  @RequirePermission('user:invite', { resource: () => ({ type: 'institution' }) })
  @ApiOperation({ summary: 'Download the per-row error report CSV for an onboarding job' })
  async errorReport(
    @CurrentUser() user: TokenClaims,
    @Param('jobId') jobId: string,
    @Res() res: Response,
  ): Promise<void> {
    const report = await this.onboarding.getErrorReport(user.inst as string, jobId);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${report.filename}"`);
    res.setHeader('Cache-Control', 'no-store');
    res.status(HttpStatus.OK).send(report.csv);
  }
}
