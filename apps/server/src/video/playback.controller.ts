import { pipeline } from 'node:stream/promises';
import {
  Controller,
  Get,
  NotFoundException,
  Param,
  Query,
  Res,
} from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { VideoService } from './video.service';

/**
 * Signed playback endpoints (no Bearer auth): playlists/segments/keys are
 * authorized by the short-lived playback token + per-URI HMAC signatures issued
 * after the enrollment/ABAC check in `GET /lessons/:id/playback`. Raw storage
 * keys never reach the browser, and every URI expires.
 */
@ApiTags('playback')
@Controller('lessons')
export class PlaybackController {
  constructor(private readonly video: VideoService) {}

  @Get(':id/playback/master.m3u8')
  @ApiOperation({ summary: 'Serve the master playlist with signed rendition URLs' })
  async master(
    @Param('id') id: string,
    @Query('token') token: string | undefined,
    @Res() res: Response,
  ): Promise<void> {
    const content = await this.video.getMasterPlaylist(id, token);
    res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.status(200).send(content);
  }

  @Get(':id/playback/:rendition/index.m3u8')
  @ApiOperation({ summary: 'Serve a rendition playlist with signed segment/key URLs' })
  async rendition(
    @Param('id') id: string,
    @Param('rendition') rendition: string,
    @Query('token') token: string | undefined,
    @Query('exp') exp: string | undefined,
    @Query('sig') sig: string | undefined,
    @Res() res: Response,
  ): Promise<void> {
    const content = await this.video.getRenditionPlaylist(id, rendition, token, exp, sig);
    res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.status(200).send(content);
  }

  @Get(':id/playback/:rendition/:segment')
  @ApiOperation({ summary: 'Stream a signed HLS segment or the AES-128 key' })
  async segment(
    @Param('id') id: string,
    @Param('rendition') rendition: string,
    @Param('segment') segment: string,
    @Query('token') token: string | undefined,
    @Query('exp') exp: string | undefined,
    @Query('sig') sig: string | undefined,
    @Res() res: Response,
  ): Promise<void> {
    const result = await this.video.getSegment(id, rendition, segment, token, exp, sig);
    res.setHeader('Cache-Control', 'private, max-age=30');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    if (result.kind === 'key') {
      res.setHeader('Content-Type', 'application/octet-stream');
      res.status(200).send(result.buffer);
      return;
    }
    res.setHeader('Content-Type', 'video/mp2t');
    res.status(200);
    try {
      await pipeline(result.stream, res);
    } catch {
      if (!res.headersSent) throw new NotFoundException('Segment stream failed');
      res.destroy();
    }
  }

  @Get(':id/assets/:file')
  @ApiOperation({ summary: 'Serve a signed poster, sprite sheet or WebVTT caption track' })
  async artifact(
    @Param('id') id: string,
    @Param('file') file: string,
    @Query('iid') iid: string | undefined,
    @Query('exp') exp: string | undefined,
    @Query('sig') sig: string | undefined,
    @Res() res: Response,
  ): Promise<void> {
    const result = await this.video.getSignedArtifact(id, file, iid, exp, sig);
    res.setHeader('Cache-Control', 'private, max-age=60');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    if ('text' in result && result.text !== undefined) {
      res.setHeader('Content-Type', result.contentType);
      res.status(200).send(result.text);
      return;
    }
    if ('stream' in result && result.stream) {
      res.setHeader('Content-Type', result.contentType);
      res.status(200);
      try {
        await pipeline(result.stream, res);
      } catch {
        if (!res.headersSent) throw new NotFoundException('Asset stream failed');
        res.destroy();
      }
      return;
    }
    throw new NotFoundException('Asset not found');
  }
}
