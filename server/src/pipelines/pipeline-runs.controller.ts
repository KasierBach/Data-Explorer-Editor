import {
  Body,
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import { IsString, Matches } from 'class-validator';
import type { AuthenticatedRequest } from '../auth/auth-request.types';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { PipelineRevisionDto } from './pipelines.dto';
import { PipelineRunsService } from './pipeline-runs.service';

class StartPipelineRunDto extends PipelineRevisionDto {
  @IsString()
  @Matches(/^[a-zA-Z0-9_-]{8,80}$/)
  idempotencyKey: string;
}

class RetryPipelineRunDto {
  @IsString()
  @Matches(/^[a-zA-Z0-9_-]{8,80}$/)
  idempotencyKey: string;
}

@Controller('pipelines/:pipelineId/runs')
@UseGuards(JwtAuthGuard)
export class PipelineRunsController {
  constructor(private readonly runs: PipelineRunsService) {}

  @Get()
  list(
    @Req() req: AuthenticatedRequest,
    @Param('pipelineId', ParseUUIDPipe) pipelineId: string,
  ) {
    return this.runs.list(req.user.id, pipelineId);
  }

  @Post()
  start(
    @Req() req: AuthenticatedRequest,
    @Param('pipelineId', ParseUUIDPipe) pipelineId: string,
    @Body() body: StartPipelineRunDto,
  ) {
    return this.runs.start(
      req.user.id,
      pipelineId,
      body.revision,
      body.idempotencyKey,
    );
  }

  @Get(':runId')
  get(
    @Req() req: AuthenticatedRequest,
    @Param('pipelineId', ParseUUIDPipe) pipelineId: string,
    @Param('runId', ParseUUIDPipe) runId: string,
  ) {
    return this.runs.get(req.user.id, pipelineId, runId);
  }

  @Post(':runId/cancel')
  cancel(
    @Req() req: AuthenticatedRequest,
    @Param('pipelineId', ParseUUIDPipe) pipelineId: string,
    @Param('runId', ParseUUIDPipe) runId: string,
  ) {
    return this.runs.cancel(req.user.id, pipelineId, runId);
  }

  @Get(':runId/steps/:stepId/preview')
  getStepPreview(
    @Req() req: AuthenticatedRequest,
    @Param('pipelineId', ParseUUIDPipe) pipelineId: string,
    @Param('runId', ParseUUIDPipe) runId: string,
    @Param('stepId') stepId: string,
  ) {
    return this.runs.getStepPreview(req.user.id, pipelineId, runId, stepId);
  }

  @Get(':runId/steps/:stepId/rejected')
  getRejectedPreview(
    @Req() req: AuthenticatedRequest,
    @Param('pipelineId', ParseUUIDPipe) pipelineId: string,
    @Param('runId', ParseUUIDPipe) runId: string,
    @Param('stepId') stepId: string,
  ) {
    return this.runs.getStepPreview(
      req.user.id,
      pipelineId,
      runId,
      stepId,
      true,
    );
  }

  @Post(':runId/retry')
  retry(
    @Req() req: AuthenticatedRequest,
    @Param('pipelineId', ParseUUIDPipe) pipelineId: string,
    @Param('runId', ParseUUIDPipe) runId: string,
    @Body() body: RetryPipelineRunDto,
  ) {
    return this.runs.retry(req.user.id, pipelineId, runId, body.idempotencyKey);
  }
}
