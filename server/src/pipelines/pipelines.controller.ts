import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseIntPipe,
  ParseUUIDPipe,
  Post,
  Put,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import type { AuthenticatedRequest } from '../auth/auth-request.types';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import {
  CreatePipelineDatasetDto,
  CreatePipelineDto,
  PipelineRevisionDto,
  PipelineScopeDto,
  SavePipelineDraftDto,
} from './pipelines.dto';
import { PipelinesService } from './pipelines.service';

@Controller('pipelines')
@UseGuards(JwtAuthGuard)
export class PipelinesController {
  constructor(private readonly pipelines: PipelinesService) {}

  @Get()
  list(@Req() req: AuthenticatedRequest, @Query() scope: PipelineScopeDto) {
    return this.pipelines.list(req.user.id, scope.organizationId ?? null);
  }

  @Post()
  create(@Req() req: AuthenticatedRequest, @Body() dto: CreatePipelineDto) {
    return this.pipelines.create(req.user.id, dto);
  }

  @Get('datasets')
  listDatasets(
    @Req() req: AuthenticatedRequest,
    @Query() scope: PipelineScopeDto,
  ) {
    return this.pipelines.listDatasets(
      req.user.id,
      scope.organizationId ?? null,
    );
  }

  @Post('datasets')
  registerDataset(
    @Req() req: AuthenticatedRequest,
    @Body() dto: CreatePipelineDatasetDto,
  ) {
    return this.pipelines.registerDataset(req.user.id, dto);
  }

  @Get('datasets/:datasetId/source-schema')
  previewSourceSchema(
    @Req() req: AuthenticatedRequest,
    @Param('datasetId', ParseUUIDPipe) datasetId: string,
  ) {
    return this.pipelines.previewSourceSchema(req.user.id, datasetId);
  }

  @Get(':id/versions/:revision/checkpoint')
  readCheckpoint(
    @Req() req: AuthenticatedRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Param('revision', ParseIntPipe) revision: number,
  ) {
    return this.pipelines.readCheckpoint(req.user.id, id, revision);
  }

  @Delete('datasets/:datasetId')
  revokeDataset(
    @Req() req: AuthenticatedRequest,
    @Param('datasetId', ParseUUIDPipe) datasetId: string,
  ) {
    return this.pipelines.revokeDataset(req.user.id, datasetId);
  }

  @Get(':id')
  findOne(
    @Req() req: AuthenticatedRequest,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.pipelines.findOne(req.user.id, id);
  }

  @Put(':id/draft')
  saveDraft(
    @Req() req: AuthenticatedRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: SavePipelineDraftDto,
  ) {
    return this.pipelines.saveDraft(req.user.id, id, dto);
  }

  @Get(':id/versions')
  listVersions(
    @Req() req: AuthenticatedRequest,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.pipelines.listVersions(req.user.id, id);
  }

  @Post(':id/versions')
  createVersion(
    @Req() req: AuthenticatedRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: PipelineRevisionDto,
  ) {
    return this.pipelines.createVersion(req.user.id, id, dto.revision);
  }

  @Get(':id/versions/:revision')
  findVersion(
    @Req() req: AuthenticatedRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Param('revision', ParseIntPipe) revision: number,
  ) {
    return this.pipelines.findVersion(req.user.id, id, revision);
  }
}
