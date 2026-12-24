import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Request } from 'express';
import { CurrentUser } from '../auth/current-user.decorator';
import { InstitutionGuard } from '../auth/institution.guard';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import type { TokenClaims } from '../auth/token.service';
import { parseInput } from '../common/validation';
import { CurrentSubject } from '../permissions/current-subject.decorator';
import { RequirePermission } from '../permissions/require-permission.decorator';
import type { PolicySubject } from '../permissions/policy.types';
import {
  addEnrollmentSchema,
  addSectionStaffSchema,
  createAcademicSessionSchema,
  createCourseSchema,
  createSectionSchema,
  updateAcademicSessionSchema,
  updateCourseSchema,
  updateEnrollmentSchema,
  updateSectionSchema,
  upsertCalendarDaySchema,
} from './courses.schemas';
import { CoursesService } from './courses.service';

const sectionResource = (req: Request) => ({
  type: 'section' as const,
  sectionId: String((req.params as Record<string, string>).id),
});

/**
 * Academic structure management (Phase 2, Module 2): academic sessions,
 * courses, sections, section staff, enrollments and calendar days.
 */
@ApiTags('courses')
@ApiBearerAuth()
@Controller()
@UseGuards(JwtAuthGuard, InstitutionGuard)
export class CoursesController {
  constructor(private readonly courses: CoursesService) {}

  // --- Academic sessions -----------------------------------------------------

  @Get('academic/sessions')
  @ApiOperation({ summary: 'List academic sessions for the active institution' })
  async listSessions(@CurrentUser() user: TokenClaims) {
    return { sessions: await this.courses.listSessions(user.inst as string) };
  }

  @Post('academic/sessions')
  @RequirePermission('course:manage', { resource: () => ({ type: 'institution' }) })
  @ApiOperation({ summary: 'Create an academic session (institution-wide manager)' })
  async createSession(@CurrentUser() user: TokenClaims, @Body() body: unknown) {
    const input = parseInput(createAcademicSessionSchema, body);
    return this.courses.createSession(user.inst as string, user.sub, input);
  }

  @Patch('academic/sessions/:id')
  @RequirePermission('course:manage', { resource: () => ({ type: 'institution' }) })
  async updateSession(
    @CurrentUser() user: TokenClaims,
    @Param('id') id: string,
    @Body() body: unknown,
  ) {
    return this.courses.updateSession(
      user.inst as string,
      user.sub,
      id,
      parseInput(updateAcademicSessionSchema, body),
    );
  }

  // --- Courses ---------------------------------------------------------------

  @Get('courses')
  @ApiOperation({ summary: 'List courses in the active institution' })
  async listCourses(@CurrentUser() user: TokenClaims) {
    return { courses: await this.courses.listCourses(user.inst as string) };
  }

  @Post('courses')
  @RequirePermission('course:manage', { resource: () => ({ type: 'institution' }) })
  async createCourse(@CurrentUser() user: TokenClaims, @Body() body: unknown) {
    return this.courses.createCourse(
      user.inst as string,
      user.sub,
      parseInput(createCourseSchema, body),
    );
  }

  @Patch('courses/:id')
  @RequirePermission('course:manage', { resource: () => ({ type: 'institution' }) })
  async updateCourse(
    @CurrentUser() user: TokenClaims,
    @Param('id') id: string,
    @Body() body: unknown,
  ) {
    return this.courses.updateCourse(
      user.inst as string,
      user.sub,
      id,
      parseInput(updateCourseSchema, body),
    );
  }

  @Delete('courses/:id')
  @RequirePermission('course:manage', { resource: () => ({ type: 'institution' }) })
  @HttpCode(HttpStatus.NO_CONTENT)
  async deleteCourse(@CurrentUser() user: TokenClaims, @Param('id') id: string): Promise<void> {
    await this.courses.deleteCourse(user.inst as string, user.sub, id);
  }

  // --- Sections --------------------------------------------------------------

  @Get('sections')
  @RequirePermission('content:view')
  @ApiOperation({ summary: 'List sections visible to the caller (ABAC filtered in SQL)' })
  async listSections(@CurrentUser() user: TokenClaims, @CurrentSubject() subject: PolicySubject) {
    return { sections: await this.courses.listSections(user.inst as string, subject) };
  }

  @Get('sections/:id')
  @RequirePermission('content:view')
  async getSection(
    @CurrentUser() user: TokenClaims,
    @CurrentSubject() subject: PolicySubject,
    @Param('id') id: string,
  ) {
    return { section: await this.courses.getSection(user.inst as string, subject, id) };
  }

  @Post('sections')
  @RequirePermission('course:manage', { resource: () => ({ type: 'institution' }) })
  async createSection(@CurrentUser() user: TokenClaims, @Body() body: unknown) {
    return this.courses.createSection(
      user.inst as string,
      user.sub,
      parseInput(createSectionSchema, body),
    );
  }

  @Patch('sections/:id')
  @RequirePermission('course:manage', { resource: sectionResource })
  async updateSection(
    @CurrentUser() user: TokenClaims,
    @Param('id') id: string,
    @Body() body: unknown,
  ) {
    return this.courses.updateSection(
      user.inst as string,
      user.sub,
      id,
      parseInput(updateSectionSchema, body),
    );
  }

  @Delete('sections/:id')
  @RequirePermission('course:manage', { resource: sectionResource })
  @HttpCode(HttpStatus.NO_CONTENT)
  async deleteSection(@CurrentUser() user: TokenClaims, @Param('id') id: string): Promise<void> {
    await this.courses.deleteSection(user.inst as string, user.sub, id);
  }

  // --- Section staff ---------------------------------------------------------

  @Get('sections/:id/staff')
  @RequirePermission('course:manage', { resource: sectionResource })
  async listStaff(@CurrentUser() user: TokenClaims, @Param('id') id: string) {
    return { staff: await this.courses.listStaff(user.inst as string, id) };
  }

  @Post('sections/:id/staff')
  @RequirePermission('course:manage', { resource: sectionResource })
  async addStaff(
    @CurrentUser() user: TokenClaims,
    @Param('id') id: string,
    @Body() body: unknown,
  ) {
    return this.courses.addStaff(
      user.inst as string,
      user.sub,
      id,
      parseInput(addSectionStaffSchema, body),
    );
  }

  @Delete('sections/:id/staff/:userId')
  @RequirePermission('course:manage', { resource: sectionResource })
  @HttpCode(HttpStatus.NO_CONTENT)
  async removeStaff(
    @CurrentUser() user: TokenClaims,
    @Param('id') id: string,
    @Param('userId') userId: string,
    @Query('role') role?: string,
  ): Promise<void> {
    await this.courses.removeStaff(user.inst as string, user.sub, id, userId, role);
  }

  // --- Enrollments -----------------------------------------------------------

  @Get('sections/:id/enrollments')
  @RequirePermission('course:manage', { resource: sectionResource })
  async listEnrollments(@CurrentUser() user: TokenClaims, @Param('id') id: string) {
    return { enrollments: await this.courses.listEnrollments(user.inst as string, id) };
  }

  @Post('sections/:id/enrollments')
  @RequirePermission('course:manage', { resource: sectionResource })
  async addEnrollment(
    @CurrentUser() user: TokenClaims,
    @Param('id') id: string,
    @Body() body: unknown,
  ) {
    return this.courses.addEnrollment(
      user.inst as string,
      user.sub,
      id,
      parseInput(addEnrollmentSchema, body),
    );
  }

  @Patch('sections/:id/enrollments/:studentUserId')
  @RequirePermission('course:manage', { resource: sectionResource })
  async updateEnrollment(
    @CurrentUser() user: TokenClaims,
    @Param('id') id: string,
    @Param('studentUserId') studentUserId: string,
    @Body() body: unknown,
  ) {
    return this.courses.updateEnrollment(
      user.inst as string,
      user.sub,
      id,
      studentUserId,
      parseInput(updateEnrollmentSchema, body),
    );
  }

  @Delete('sections/:id/enrollments/:studentUserId')
  @RequirePermission('course:manage', { resource: sectionResource })
  @HttpCode(HttpStatus.NO_CONTENT)
  async removeEnrollment(
    @CurrentUser() user: TokenClaims,
    @Param('id') id: string,
    @Param('studentUserId') studentUserId: string,
  ): Promise<void> {
    await this.courses.removeEnrollment(user.inst as string, user.sub, id, studentUserId);
  }

  // --- Calendar days ---------------------------------------------------------

  @Get('calendar-days')
  @ApiOperation({ summary: 'List calendar days (optional from/to ISO dates)' })
  async listCalendarDays(
    @CurrentUser() user: TokenClaims,
    @Query('from') from?: string,
    @Query('to') to?: string,
  ) {
    return { days: await this.courses.listCalendarDays(user.inst as string, from, to) };
  }

  @Post('calendar-days')
  @RequirePermission('course:manage', { resource: () => ({ type: 'institution' }) })
  async upsertCalendarDay(@CurrentUser() user: TokenClaims, @Body() body: unknown) {
    return this.courses.upsertCalendarDay(
      user.inst as string,
      user.sub,
      parseInput(upsertCalendarDaySchema, body),
    );
  }

  @Delete('calendar-days/:day')
  @RequirePermission('course:manage', { resource: () => ({ type: 'institution' }) })
  @HttpCode(HttpStatus.NO_CONTENT)
  async deleteCalendarDay(@CurrentUser() user: TokenClaims, @Param('day') day: string): Promise<void> {
    await this.courses.deleteCalendarDay(user.inst as string, user.sub, day);
  }
}
