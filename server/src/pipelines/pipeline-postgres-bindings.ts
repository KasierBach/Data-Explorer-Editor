import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Module,
} from '@nestjs/common';
import type { Connection } from '@prisma/client';
import { createHash } from 'node:crypto';
import { Pool } from 'pg';
import { ConnectionsService } from '../connections/connections.service';
import { ConnectionsModule } from '../connections/connections.module';
import { Permission } from '../permissions/enums/permission.enum';
import {
  inspectPipelinePostgresSource,
  type PipelinePostgresSourceSchema,
} from './pipeline-postgres-source';

export type PipelinePostgresEndpoint = {
  connectionId: string;
  database: string;
  schema: string;
};

type SourceEndpoint = PipelinePostgresEndpoint & { table: string };

export type PipelinePostgresSourceBinding = SourceEndpoint & {
  endpointFingerprint: string;
  sourceSchema: PipelinePostgresSourceSchema;
};

export type PipelinePostgresTargetBinding = PipelinePostgresEndpoint & {
  endpointFingerprint: string;
};

type WorkspaceAccess = { actorId: string; organizationId: string | null };

type EndpointIdentity = Pick<
  Connection,
  'type' | 'host' | 'port' | 'username' | 'sshHost' | 'sshPort' | 'sshUsername'
>;

function endpointFingerprint(connection: EndpointIdentity, database: string) {
  return createHash('sha256')
    .update(
      JSON.stringify([
        connection.type,
        connection.host?.trim().toLowerCase(),
        connection.port ?? 5432,
        connection.username,
        database,
        connection.sshHost?.trim().toLowerCase(),
        connection.sshPort,
        connection.sshUsername,
      ]),
    )
    .digest('hex');
}

@Injectable()
export class PipelinePostgresBindings {
  constructor(private readonly connections: ConnectionsService) {}

  async bindSource(
    workspace: WorkspaceAccess,
    endpoint: SourceEndpoint,
  ): Promise<PipelinePostgresSourceBinding> {
    const connection = await this.authorizeSource(workspace, endpoint);
    const pool = await this.getPool(workspace, endpoint);
    const sourceSchema = await inspectPipelinePostgresSource(
      pool,
      endpoint,
      Date.now() + 10_000,
    );
    return {
      ...endpoint,
      sourceSchema,
      endpointFingerprint: endpointFingerprint(connection, endpoint.database),
    };
  }

  async openSource(
    workspace: WorkspaceAccess,
    binding: PipelinePostgresSourceBinding,
  ) {
    const connection = await this.authorizeSource(workspace, binding);
    if (
      endpointFingerprint(connection, binding.database) !==
      binding.endpointFingerprint
    ) {
      throw new ConflictException(
        'The PostgreSQL source connection changed. Select the source again.',
      );
    }
    return this.getPool(workspace, binding);
  }

  async bindTarget(
    workspace: WorkspaceAccess,
    endpoint: PipelinePostgresEndpoint,
  ): Promise<PipelinePostgresTargetBinding> {
    const connection = await this.authorizeTarget(workspace, endpoint);
    const pool = await this.getPool(workspace, endpoint);
    const result = await pool.query<{ allowed: boolean }>(
      `SELECT pg_catalog.current_database() = $1
        AND pg_catalog.has_schema_privilege($2, 'USAGE')
        AND pg_catalog.has_schema_privilege($2, 'CREATE') AS allowed`,
      [endpoint.database, endpoint.schema],
    );
    if (!result.rows[0]?.allowed) {
      throw new ForbiddenException(
        'The pipeline target requires usage and create permissions in its managed schema.',
      );
    }
    return {
      ...endpoint,
      endpointFingerprint: endpointFingerprint(connection, endpoint.database),
    };
  }

  async openTarget(
    workspace: WorkspaceAccess,
    binding: PipelinePostgresTargetBinding,
  ) {
    const connection = await this.authorizeTarget(workspace, binding);
    if (
      endpointFingerprint(connection, binding.database) !==
      binding.endpointFingerprint
    ) {
      throw new ConflictException(
        'The PostgreSQL target connection changed. Select the target again.',
      );
    }
    return this.getPool(workspace, binding);
  }

  async openPublishedTarget(
    workspace: WorkspaceAccess,
    binding: PipelinePostgresTargetBinding,
  ) {
    const connection = await this.authorizeSource(workspace, binding);
    if (
      endpointFingerprint(connection, binding.database) !==
      binding.endpointFingerprint
    ) {
      throw new ConflictException(
        'The published PostgreSQL target no longer matches its connection.',
      );
    }
    return this.getPool(workspace, binding);
  }

  metadataDatabase() {
    const databaseUrl = process.env.DATABASE_URL;
    if (!databaseUrl)
      throw new BadRequestException(
        'The application database name is unavailable.',
      );
    const database = decodeURIComponent(new URL(databaseUrl).pathname.slice(1));
    if (!database)
      throw new BadRequestException(
        'The application database name is unavailable.',
      );
    return database;
  }

  private async authorizeSource(
    workspace: WorkspaceAccess,
    endpoint: PipelinePostgresEndpoint,
  ) {
    const connection = await this.connections.authorizeAccess(
      endpoint.connectionId,
      workspace.actorId,
      endpoint.database,
    );
    this.requireWorkspace(workspace, connection);
    if (!connection.allowQueryExecution) {
      throw new ForbiddenException(
        'Read operations are disabled for this connection.',
      );
    }
    return connection;
  }

  private async authorizeTarget(
    workspace: WorkspaceAccess,
    endpoint: PipelinePostgresEndpoint,
  ) {
    if (
      endpoint.database === this.metadataDatabase() ||
      !/^[a-z][a-z0-9_]{0,62}$/.test(endpoint.schema) ||
      endpoint.schema === 'public' ||
      endpoint.schema === 'information_schema' ||
      endpoint.schema.startsWith('pg_')
    ) {
      throw new BadRequestException(
        'Choose a separate analytics database with a managed pipeline schema.',
      );
    }
    const connection = await this.connections.getMigrationConnection(
      endpoint.connectionId,
      workspace.actorId,
      {
        permission: Permission.WRITE,
        database: endpoint.database,
        schema: endpoint.schema,
        write: true,
      },
    );
    this.requireWorkspace(workspace, connection);
    if (!connection.allowSchemaChanges) {
      throw new ForbiddenException(
        'Schema changes are disabled for the pipeline target.',
      );
    }
    return connection;
  }

  private requireWorkspace(
    workspace: WorkspaceAccess,
    connection: Pick<Connection, 'type' | 'organizationId' | 'userId'>,
  ) {
    if (
      connection.type !== 'postgres' ||
      connection.organizationId !== workspace.organizationId ||
      (!workspace.organizationId && connection.userId !== workspace.actorId)
    ) {
      throw new ForbiddenException(
        'Select a PostgreSQL connection from this pipeline workspace.',
      );
    }
  }

  private async getPool(
    workspace: WorkspaceAccess,
    endpoint: PipelinePostgresEndpoint,
  ) {
    const pool = await this.connections.getPool(
      endpoint.connectionId,
      endpoint.database,
      workspace.actorId,
    );
    if (!(pool instanceof Pool)) {
      throw new ConflictException('The connection no longer uses PostgreSQL.');
    }
    return pool;
  }
}

@Module({
  imports: [ConnectionsModule],
  providers: [PipelinePostgresBindings],
  exports: [PipelinePostgresBindings],
})
export class PipelinePostgresBindingsModule {}
