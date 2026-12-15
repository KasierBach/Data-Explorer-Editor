import { Module } from '@nestjs/common';
import { PipelinesController } from './pipelines.controller';
import { PipelinesService } from './pipelines.service';
import { PipelineRunsController } from './pipeline-runs.controller';
import { PipelineRunsService } from './pipeline-runs.service';
import { PipelinePublicationsController } from './pipeline-publications.controller';
import { PipelinePublicationsService } from './pipeline-publications.service';
import { PipelineSchedulesController } from './pipeline-schedule.controller';
import { PipelineSchedulesService } from './pipeline-schedule.service';
import { PipelinePostgresBindingsModule } from './pipeline-postgres-bindings';

@Module({
  imports: [PipelinePostgresBindingsModule],
  controllers: [
    PipelinesController,
    PipelineSchedulesController,
    PipelineRunsController,
    PipelinePublicationsController,
  ],
  providers: [
    PipelinesService,
    PipelineSchedulesService,
    PipelineRunsService,
    PipelinePublicationsService,
  ],
})
export class PipelinesModule {}
