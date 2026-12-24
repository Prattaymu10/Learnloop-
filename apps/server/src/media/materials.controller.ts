import { pipeline } from 'node:stream/promises';
import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  NotFoundException,
  Param,
  Post,
  Query,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Request, Response } from 'express';
import { CurrentUser } from '../auth/current-user.decorator';
import { InstitutionGuard } from '../auth/institution.guard';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import type { TokenClaims } from '../auth/token.service';
import { parseInput } from '../common/validation';
import { CurrentSubject } from '../permissions/current-subject.decorator';
import { RequirePermission } from '../permissions/require-permission.decorator';
import type { PolicySubject } from '../permissions/policy.types';
import { contentDisposition } from '../storage/filenames';
import { createMaterialSchema } from './media.schemas';
import { MediaService, RangeNotSatisfiableException } from './media.service';

/** Lesson material publishing, listing, streaming downloads and deletion. */
@ApiTags('materials')
@ApiBearerAuth()
@Controller('materials')
@UseGuards(JwtAuthGuard, InstitutionGuard)
export class MaterialsController {
  constructor(private readonly media: MediaService) {}

  @Post()
  @RequirePermission('content:upload')
  @ApiOperation({ summary: 'Publish a clean upload as a section lesson material' })
  async create(
    @CurrentUser() user: TokenClaims,
    @CurrentSubject() subject: PolicySubject,
    @Body() body: unknown,
  ) {
    return this.media.createMaterial(
      user.inst as string,
      user.sub,
      subject,
      parseInput(createMaterialSchema, body),
    );
  }

  @Get()
  @RequirePermission('content:view')
  @ApiOperation({ summary: 'List visible materials (ABAC section visibility, optional filters)' })
  async list(
    @CurrentUser() user: TokenClaims,
    @CurrentSubject() subject: PolicySubject,
    @Query('sectionId') sectionId?: string,
    @Query('uploadedByMe') uploadedByMe?: string,
  ) {
    return {
      materials: await this.media.listMaterials(user.inst as string, subject, {
        ...(sectionId ? { sectionId } : {}),
        uploadedByMe: uploadedByMe === 'true' || uploadedByMe === '1',
      }),
    };
  }

  @Get(':id')
  @RequirePermission('content:view')
  async get(
    @CurrentUser() user: TokenClaims,
    @CurrentSubject() subject: PolicySubject,
    @Param('id') id: string,
  ) {
    return { material: await this.media.getMaterial(user.inst as string, subject, id) };
  }

  @Get(':id/download')
  @RequirePermission('content:view')
  @ApiOperation({
    summary:
      'Stream a material with HTTP Range, ETag and RFC 5987 Unicode Content-Disposition',
  })
  async download(
    @CurrentUser() user: TokenClaims,
    @CurrentSubject() subject: PolicySubject,
    @Param('id') id: string,
    @Query('disposition') disposition: string | undefined,
    @Req() req: Request,
    @Res() res: Response,
  ): Promise<void> {
    let result: Awaited<ReturnType<MediaService['prepareDownload']>>;
    try {
      result = await this.media.prepareDownload(
        user.inst as string,
        subject,
        id,
        typeof req.headers.range === 'string' ? req.headers.range : undefined,
        typeof req.headers['if-none-match'] === 'string'
          ? req.headers['if-none-match']
          : undefined,
      );
    } catch (error) {
      if (error instanceof RangeNotSatisfiableException) {
        res.setHeader('Content-Range', `bytes */${error.sizeBytes}`);
        res.setHeader('Accept-Ranges', 'bytes');
      }
      throw error;
    }
    res.setHeader('ETag', result.etag);
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'private, no-cache');
    const inline = disposition === 'inline';
    res.setHeader(
      'Content-Disposition',
      contentDisposition(result.filename, inline ? 'inline' : 'attachment'),
    );
    if (result.notModified) {
      res.status(304).end();
      return;
    }
    res.setHeader('Content-Type', result.mimeType);
    if (result.range) {
      const length = result.range.end - result.range.start + 1;
      res.status(206);
      res.setHeader('Content-Range', `bytes ${result.range.start}-${result.range.end}/${result.sizeBytes}`);
      res.setHeader('Content-Length', String(length));
    } else {
      res.status(200);
      res.setHeader('Content-Length', String(result.sizeBytes));
    }
    try {
      await pipeline(result.stream, res);
    } catch {
      if (!res.headersSent) throw new NotFoundException('Material stream failed');
      res.destroy();
    }
  }

  @Delete(':id')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RequirePermission('content:upload')
  @ApiOperation({ summary: 'Soft-delete a material, decrement blob ref-count and schedule GC' })
  async remove(
    @CurrentUser() user: TokenClaims,
    @CurrentSubject() subject: PolicySubject,
    @Param('id') id: string,
  ): Promise<void> {
    await this.media.deleteMaterial(user.inst as string, user.sub, subject, id);
  }
}
