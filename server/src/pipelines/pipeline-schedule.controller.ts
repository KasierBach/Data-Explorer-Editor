import {
  Body,
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Post,
  Put,
  Req,
  UseGuards,
} from '@nestjs/common';
import {
  IsBoolean,
  IsInt,
  IsISO8601,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import type { AuthenticatedRequest } from '../auth/auth-request.types';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { PipelineSchedulesService } from './pipeline-schedule.service';
import { PipelineRevisionDto } from './pipelines.dto';

class ScheduleRevisionDto extends PipelineRevisionDto {
  @IsInt()
  @Min(0)
  @Max(2147483647)
  generation: number;

  @IsString()
  @MaxLength(80)
  timezone: string;

  @Matches(/^(?:[01]\d|2[0-3]):[0-5]\d$/)
  localTime: string;

  @IsBoolean()
  enabled: boolean;
}

class BackfillRequestDto {
  @IsInt()
  @Min(1)
  @Max(2147483647)
  generation: number;

  @IsISO8601({ strict: true, strictSeparator: true })
  @Matches(/(?:Z|[+-]\d{2}:\d{2})$/)
  from: string;

  @IsISO8601({ strict: true, strictSeparator: true })
  @Matches(/(?:Z|[+-]\d{2}:\d{2})$/)
  until: string;

  @IsBoolean()
  includeFailed: boolean;
}

@Controller('pipelines/:pipelineId/schedule')
@UseGuards(JwtAuthGuard)
export class PipelineSchedulesController {
  constructor(private readonly schedules: PipelineSchedulesService) {}

  @Get()
  read(
    @Req() req: AuthenticatedRequest,
    @Param('pipelineId', ParseUUIDPipe) id: string,
  ) {
    return this.schedules.get(req.user.id, id);
  }

  @Put()
  save(
    @Req() req: AuthenticatedRequest,
    @Param('pipelineId', ParseUUIDPipe) id: string,
    @Body() body: ScheduleRevisionDto,
  ) {
    return this.schedules.save(req.user.id, id, body);
  }

  @Post('backfill/preview')
  preview(
    @Req() req: AuthenticatedRequest,
    @Param('pipelineId', ParseUUIDPipe) id: string,
    @Body() body: BackfillRequestDto,
  ) {
    return this.schedules.previewBackfill(req.user.id, id, body);
  }

  @Post('backfill')
  backfill(
    @Req() req: AuthenticatedRequest,
    @Param('pipelineId', ParseUUIDPipe) id: string,
    @Body() body: BackfillRequestDto,
  ) {
    return this.schedules.backfill(req.user.id, id, body);
  }
}
