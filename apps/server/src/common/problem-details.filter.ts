import {
  ArgumentsHost,
  Catch,
  ExceptionFilter,
  HttpException,
  HttpStatus,
  Logger,
} from '@nestjs/common';
import type { Request, Response } from 'express';

const STATUS_TITLES: Record<number, string> = {
  400: 'Bad Request',
  401: 'Unauthorized',
  403: 'Forbidden',
  404: 'Not Found',
  409: 'Conflict',
  410: 'Gone',
  413: 'Payload Too Large',
  415: 'Unsupported Media Type',
  422: 'Unprocessable Entity',
  429: 'Too Many Requests',
  500: 'Internal Server Error',
  503: 'Service Unavailable',
};

interface ProblemDetails {
  type: string;
  title: string;
  status: number;
  detail: string;
  instance: string;
  correlationId?: string;
  errors?: Array<{ path: string; message: string }>;
  [key: string]: unknown;
}

/**
 * RFC 9457 `application/problem+json` error responses (spec §14.1 / §4).
 * Internal errors never leak stack traces or SQL details to the client.
 */
@Catch()
export class ProblemDetailsFilter implements ExceptionFilter {
  private readonly logger = new Logger(ProblemDetailsFilter.name);

  catch(exception: unknown, host: ArgumentsHost): void {
    const ctx = host.switchToHttp();
    const req = ctx.getRequest<Request>();
    const res = ctx.getResponse<Response>();

    let status = HttpStatus.INTERNAL_SERVER_ERROR;
    let title = STATUS_TITLES[status];
    let detail = 'An unexpected error occurred.';
    let extra: Record<string, unknown> = {};
    let errors: ProblemDetails['errors'];

    if (exception instanceof HttpException) {
      status = exception.getStatus();
      title = STATUS_TITLES[status] ?? exception.name;
      const body = exception.getResponse();
      if (typeof body === 'string') {
        detail = body;
      } else if (body && typeof body === 'object') {
        const record = body as Record<string, unknown>;
        const { message, error: _error, statusCode: _statusCode, ...rest } = record;
        if (typeof record.title === 'string') title = record.title;
        if (typeof record.detail === 'string') detail = record.detail;
        else if (Array.isArray(message)) detail = message.join('; ');
        else if (typeof message === 'string') detail = message;
        else if (typeof record.message === 'string') detail = record.message;
        if (Array.isArray(record.errors)) {
          errors = record.errors as Array<{ path: string; message: string }>;
        }
        extra = rest;
      }
    } else {
      const message = exception instanceof Error ? exception.message : String(exception);
      this.logger.error(`Unhandled exception on ${req.method} ${req.originalUrl}: ${message}`);
    }

    const correlationId =
      (typeof res.getHeader === 'function' ? res.getHeader('x-correlation-id') : undefined) ??
      req.headers['x-correlation-id'];
    const problem: ProblemDetails = {
      type: 'about:blank',
      title: title ?? 'Error',
      status,
      detail,
      instance: req.originalUrl,
      ...(typeof correlationId === 'string' ? { correlationId } : {}),
      ...extra,
      ...(errors ? { errors } : {}),
    };

    res.status(status).type('application/problem+json').send(problem);
  }
}
