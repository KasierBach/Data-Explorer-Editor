import { PipelineDatasetKind } from '@prisma/client';
import { Transform } from 'class-transformer';
import {
  IsEnum,
  IsInt,
  IsObject,
  IsOptional,
  IsString,
  IsUUID,
  Length,
  Max,
  Min,
} from 'class-validator';

export class PipelineScopeDto {
  @IsOptional()
  @IsUUID('4')
  organizationId?: string;
}

export class CreatePipelineDatasetDto extends PipelineScopeDto {
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @Length(1, 100)
  name: string;

  @IsEnum(PipelineDatasetKind)
  kind: PipelineDatasetKind;

  @IsOptional()
  @IsObject()
  postgres?: Record<string, unknown>;
}

export class CreatePipelineDto extends PipelineScopeDto {
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @Length(1, 100)
  name: string;

  @IsObject()
  graph: unknown;
}

export class PipelineRevisionDto {
  @IsInt()
  @Min(1)
  @Max(2_147_483_646)
  revision: number;
}

export class SavePipelineDraftDto extends PipelineRevisionDto {
  @IsObject()
  graph: unknown;
}
