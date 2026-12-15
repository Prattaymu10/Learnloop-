import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { SchedulerModule } from './scheduler.module';

async function bootstrap(): Promise<void> {
  const app = await NestFactory.createApplicationContext(SchedulerModule);
  app.enableShutdownHooks();
  Logger.log(
    'Scheduler started — no jobs registered yet (added in Phase 4/8, Module 8)',
    'SchedulerBootstrap',
  );
}

void bootstrap();
