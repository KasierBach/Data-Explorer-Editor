import {
  Body,
  Controller,
  Get,
  Header,
  Param,
  ParseIntPipe,
  ParseUUIDPipe,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { Type } from 'class-transformer';
import { IsInt, IsOptional, Max, Min } from 'class-validator';
import type { AuthenticatedRequest } from '../auth/auth-request.types';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { PipelinePublicationsService } from './pipeline-publications.service';

class PublishOutputDto {
  @IsInt()
  @Min(0)
  @Max(2_147_483_646)
  expectedRevision: number;
}

class PublicationRowsDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(100_000)
  offset = 0;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(25)
  limit = 25;
}

@Controller('pipelines')
@UseGuards(JwtAuthGuard)
export class PipelinePublicationsController {
  constructor(private readonly publications: PipelinePublicationsService) {}

  @Post(':pipelineId/runs/:runId/publish')
  publish(
    @Req() request: AuthenticatedRequest,
    @Param('pipelineId', ParseUUIDPipe) pipelineId: string,
    @Param('runId', ParseUUIDPipe) runId: string,
    @Body() dto: PublishOutputDto,
  ) {
    return this.publications.publish(
      request.user.id,
      pipelineId,
      runId,
      dto.expectedRevision,
    );
  }

  @Get('datasets/:datasetId/publications')
  @Header('Cache-Control', 'private, no-store')
  latest(
    @Req() request: AuthenticatedRequest,
    @Param('datasetId', ParseUUIDPipe) datasetId: string,
  ) {
    return this.publications.read(request.user.id, datasetId);
  }

  @Post('datasets/:datasetId/publications/:revision/activate')
  activate(
    @Req() request: AuthenticatedRequest,
    @Param('datasetId', ParseUUIDPipe) datasetId: string,
    @Param('revision', ParseIntPipe) revision: number,
    @Body() dto: PublishOutputDto,
  ) {
    return this.publications.activate(
      request.user.id,
      datasetId,
      revision,
      dto.expectedRevision,
    );
  }

  @Get('datasets/:datasetId/publications/:revision')
  @Header('Cache-Control', 'private, no-store')
  read(
    @Req() request: AuthenticatedRequest,
    @Param('datasetId', ParseUUIDPipe) datasetId: string,
    @Param('revision', ParseIntPipe) revision: number,
  ) {
    return this.publications.read(request.user.id, datasetId, revision);
  }

  @Get('datasets/:datasetId/publications/:revision/preview')
  @Header('Cache-Control', 'private, no-store')
  preview(
    @Req() request: AuthenticatedRequest,
    @Param('datasetId', ParseUUIDPipe) datasetId: string,
    @Param('revision', ParseIntPipe) revision: number,
  ) {
    return this.publications.preview(request.user.id, datasetId, revision);
  }

  @Get('datasets/:datasetId/publications/:revision/rows')
  @Header('Cache-Control', 'private, no-store')
  rows(
    @Req() request: AuthenticatedRequest,
    @Param('datasetId', ParseUUIDPipe) datasetId: string,
    @Param('revision', ParseIntPipe) revision: number,
    @Query() page: PublicationRowsDto,
  ) {
    return this.publications.rows(
      request.user.id,
      datasetId,
      revision,
      page.offset,
      page.limit,
    );
  }

  @Get('datasets/:datasetId/publications/:revision/download')
  @Header('Cache-Control', 'private, no-store')
  download(
    @Req() request: AuthenticatedRequest,
    @Param('datasetId', ParseUUIDPipe) datasetId: string,
    @Param('revision', ParseIntPipe) revision: number,
  ) {
    return this.publications.download(request.user.id, datasetId, revision);
  }
}
