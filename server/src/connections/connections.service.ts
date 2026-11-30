import {
  Injectable,
  NotFoundException,
  OnModuleDestroy,
  BadRequestException,
  ForbiddenException,
  Logger,
} from '@nestjs/common';
import { CreateConnectionDto } from './dto/create-connection.dto';
import { UpdateConnectionDto } from './dto/update-connection.dto';
import { Connection } from './entities/connection.entity';
import { PrismaService } from '../prisma/prisma.service';
import { DatabaseStrategyFactory } from '../database-strategies/strategy.factory';
import { encryptAttribute, decryptAttribute } from '../utils/crypto.util';
import { AuditService, AuditAction } from '../audit/audit.service';
import { defaultConnectionTls } from '../common/utils/database-network.util';
import {
  buildSshTunnelConfig,
  resolveSshFields,
} from './ssh-connection-settings';
import { SshTunnelService } from './ssh-tunnel.service';
import { OrganizationsService } from '../organizations/services/organizations.service';
import { ResourceType } from '../permissions/enums/resource-type.enum';
import { Permission } from '../permissions/enums/permission.enum';
import { PermissionsService } from '../permissions/services/permissions.service';
import { getErrorMessage } from '../common/utils/error.util';
import { assertTeamConnectionAccess } from '../permissions/utils/team-connection-access.util';
import type { IDatabaseStrategy } from '../database-strategies/database-strategy.interface';

interface PoolResource {
  pool: any;
  lastAccessed: number;
  createdAt: number;
  connectionId: string;
  database: string | null;
  generation: number;
  strategy: Pick<IDatabaseStrategy, 'closePool'>;
  tunnelKey?: string;
  closing?: Promise<void>;
}

interface PoolCreation {
  connectionId: string;
  generation: number;
  tunnelKey?: string;
  promise: Promise<PoolResource>;
}

interface ConnectionPoolState {
  generation: number;
  mutations: number;
  deleted: boolean;
  publications: Set<Promise<unknown>>;
}

@Injectable()
export class ConnectionsService implements OnModuleDestroy {
  private readonly logger = new Logger(ConnectionsService.name);
  private pools = new Map<string, PoolResource>();
  private readonly poolCreations = new Map<string, PoolCreation>();
  private readonly poolCreationsInFlight = new Set<PoolCreation>();
  private readonly poolRequests = new Set<Promise<unknown>>();
  private readonly poolClosures = new Set<Promise<void>>();
  private readonly connectionPoolStates = new Map<
    string,
    ConnectionPoolState
  >();
  private nextTunnelId = 0;
  private shuttingDown = false;
  private shutdownPromise?: Promise<void>;
  private readonly POOL_TTL = 15 * 60 * 1000; // 15 mins
  private readonly POOL_PRESSURE_IDLE_MS = 60 * 1000;
  private readonly MAX_ACTIVE_POOLS = 30;
  private readonly MAX_POOLS_PER_CONNECTION = 5;
  private readonly cleanupInterval: NodeJS.Timeout;

  constructor(
    private prisma: PrismaService,
    private strategyFactory: DatabaseStrategyFactory,
    private auditService: AuditService,
    private sshTunnelService: SshTunnelService,
    private organizationsService: OrganizationsService,
    private permissionsService: PermissionsService,
  ) {
    // Run cleanup every minute
    this.cleanupInterval = setInterval(() => void this.cleanupPools(), 60000);
  }

  private sanitizeConnection<T extends { password?: string | null }>(
    connection: T,
  ) {
    const {
      password: _,
      sshPrivateKey: __,
      sshPassphrase: ___,
      ...safe
    } = connection as T & {
      sshPrivateKey?: string | null;
      sshPassphrase?: string | null;
    };
    return {
      ...safe,
      hasSshPrivateKey: Boolean(__),
      hasSshPassphrase: Boolean(___),
    };
  }

  private requiresExplicitHost(type: string) {
    return !['sqlite', 'mock'].includes(type);
  }

  private normalizeHost(host?: string | null) {
    const normalized = host?.trim();
    return normalized ? normalized : null;
  }

  private ensureHostConfigured(type: string, host?: string | null) {
    if (this.requiresExplicitHost(type) && !this.normalizeHost(host)) {
      throw new BadRequestException(
        'Host is required for this connection type.',
      );
    }
  }

  private async ensureOrganizationMembership(
    organizationId: string,
    userId: string,
  ) {
    await this.organizationsService.ensureMemberAccess(organizationId, userId);
  }

  private getConnectionPoolState(id: string): ConnectionPoolState {
    let state = this.connectionPoolStates.get(id);
    if (!state) {
      state = {
        generation: 0,
        mutations: 0,
        deleted: false,
        publications: new Set(),
      };
      this.connectionPoolStates.set(id, state);
    }
    return state;
  }

  private isPoolAdmissionCurrent(id: string, generation: number): boolean {
    const state = this.connectionPoolStates.get(id);
    return (
      !this.shuttingDown &&
      !!state &&
      !state.deleted &&
      state.mutations === 0 &&
      state.generation === generation
    );
  }

  private assertPoolAdmission(id: string, generation: number): void {
    if (!this.isPoolAdmissionCurrent(id, generation)) {
      throw new Error('Connection pool admission was invalidated.');
    }
  }

  private assertOwnedPoolAdmission(
    id: string,
    generation: number,
    tunnelKey?: string,
  ): void {
    this.assertPoolAdmission(id, generation);
    if (tunnelKey) this.sshTunnelService.assertTunnelOpen(tunnelKey);
  }

  private beginPoolMutation(id: string): ConnectionPoolState {
    const state = this.getConnectionPoolState(id);
    if (this.shuttingDown || state.deleted) {
      throw new Error('Connection pool admission was invalidated.');
    }
    state.generation++;
    state.mutations++;
    return state;
  }

  private async publishForPoolGeneration<T>(
    id: string,
    generation: number,
    publish: () => Promise<T>,
  ): Promise<T> {
    this.assertPoolAdmission(id, generation);
    const state = this.getConnectionPoolState(id);
    const publication = publish();
    state.publications.add(publication);
    try {
      const result = await publication;
      this.assertPoolAdmission(id, generation);
      return result;
    } finally {
      state.publications.delete(publication);
    }
  }

  private async updateHealthState(
    id: string,
    health: {
      status: 'healthy' | 'error';
      latencyMs?: number | null;
      error?: string | null;
      connected?: boolean;
    },
    generation = this.getConnectionPoolState(id).generation,
  ) {
    await this.publishForPoolGeneration(id, generation, () =>
      this.prisma.connection.update({
        where: { id },
        data: {
          lastHealthCheckAt: new Date(),
          lastHealthStatus: health.status,
          lastHealthError: health.error ?? null,
          lastConnectionLatencyMs: health.latencyMs ?? null,
          ...(health.connected ? { lastConnectedAt: new Date() } : {}),
        },
      }),
    );
  }

  private async upgradeLegacySshCredentials(
    connection: {
      id: string;
      sshPrivateKey?: string | null;
      sshPassphrase?: string | null;
    },
    generation: number,
  ) {
    const data: {
      sshPrivateKey?: string;
      sshPassphrase?: string;
    } = {};

    if (
      connection.sshPrivateKey &&
      !connection.sshPrivateKey.startsWith('v1:')
    ) {
      data.sshPrivateKey = encryptAttribute(connection.sshPrivateKey);
    }
    if (
      connection.sshPassphrase &&
      !connection.sshPassphrase.startsWith('v1:')
    ) {
      data.sshPassphrase = encryptAttribute(connection.sshPassphrase);
    }

    if (Object.keys(data).length === 0) {
      return;
    }

    try {
      await this.publishForPoolGeneration(connection.id, generation, () =>
        this.prisma.connection.update({
          where: { id: connection.id },
          data,
        }),
      );
    } catch {
      this.assertPoolAdmission(connection.id, generation);
      // Availability of a legacy tunnel must not depend on its opportunistic upgrade.
      this.logger.warn(
        `Could not upgrade legacy SSH credential encryption for connection ${connection.id}.`,
      );
    }
  }

  private async pingPool(pool: any, type: string) {
    switch (type) {
      case 'postgres':
      case 'cockroach':
        await pool.query('SELECT 1');
        return;
      case 'mysql':
      case 'mariadb':
        await pool.query('SELECT 1');
        return;
      case 'mssql':
        await pool.request().query('SELECT 1');
        return;
      case 'mongodb':
      case 'mongodb+srv':
        await pool.db().admin().ping();
        return;
      case 'redis':
        await (pool as { ping(): Promise<string> }).ping();
        return;
      default:
        return;
    }
  }

  private getConnectionIdFromPoolKey(key: string) {
    return key.split(':')[0];
  }

  private getPoolMetrics() {
    const perConnection = new Map<string, number>();

    for (const key of this.pools.keys()) {
      const connectionId = this.getConnectionIdFromPoolKey(key);
      perConnection.set(
        connectionId,
        (perConnection.get(connectionId) ?? 0) + 1,
      );
    }

    return {
      totalPools: this.pools.size,
      perConnection,
    };
  }

  private async trimIdlePoolsToSoftLimit(now: number) {
    if (this.pools.size <= this.MAX_ACTIVE_POOLS) {
      return;
    }

    const overflow = this.pools.size - this.MAX_ACTIVE_POOLS;
    const idleCutoff = now - this.POOL_PRESSURE_IDLE_MS;
    const victims = [...this.pools.entries()]
      .filter(([, poolData]) => poolData.lastAccessed <= idleCutoff)
      .sort((left, right) => left[1].lastAccessed - right[1].lastAccessed)
      .slice(0, overflow);

    let trimmed = 0;
    for (const [key, poolData] of victims) {
      if (
        this.pools.get(key) !== poolData ||
        poolData.lastAccessed > idleCutoff
      )
        continue;
      await this.closePoolByKey(key, { silent: true, expected: poolData });
      trimmed++;
    }

    if (trimmed > 0) {
      this.logger.warn(
        `Trimmed ${trimmed} idle connection pool(s) under pressure.`,
      );
    }
  }

  private logPoolPressure(connectionId: string) {
    const metrics = this.getPoolMetrics();
    const connectionPoolCount = metrics.perConnection.get(connectionId) ?? 0;

    if (
      metrics.totalPools > this.MAX_ACTIVE_POOLS ||
      connectionPoolCount > this.MAX_POOLS_PER_CONNECTION
    ) {
      this.logger.warn(
        `Connection pools under pressure: total=${metrics.totalPools}, connection=${connectionId}, fanOut=${connectionPoolCount}.`,
      );
    }
  }

  /**
   * Generic fallback for closing a pool when the strategy/connection is unavailable.
   */
  private async fallbackClosePool(pool: any): Promise<void> {
    try {
      if (typeof pool.end === 'function') await pool.end();
      else if (typeof pool.close === 'function') await pool.close();
    } catch {
      // Ignore fallback close errors
    }
  }

  private trackPoolClosure(closure: Promise<void>): Promise<void> {
    this.poolClosures.add(closure);
    void closure.then(
      () => this.poolClosures.delete(closure),
      () => this.poolClosures.delete(closure),
    );
    return closure;
  }

  private closeOwnedTunnel(tunnelKey?: string): Promise<void> {
    if (!tunnelKey) return Promise.resolve();
    return this.trackPoolClosure(
      this.sshTunnelService.closeTunnel(tunnelKey).catch(() => {
        this.logger.warn(`Could not close SSH tunnel ${tunnelKey}.`);
      }),
    );
  }

  private closePoolResource(poolData: PoolResource): Promise<void> {
    if (poolData.closing) return poolData.closing;
    // Record ownership before yielding: retries and stale completions close
    // this resource, never whatever now occupies its stable cache key.
    const closure = Promise.resolve().then(async () => {
      try {
        await poolData.strategy.closePool(poolData.pool);
      } catch {
        await this.fallbackClosePool(poolData.pool);
      } finally {
        await this.closeOwnedTunnel(poolData.tunnelKey);
      }
    });
    poolData.closing = this.trackPoolClosure(closure);
    return poolData.closing;
  }

  /** Safely detaches a captured pool before closing its own driver/tunnel. */
  private async closePoolByKey(
    key: string,
    options?: { silent?: boolean; expected?: PoolResource },
  ): Promise<void> {
    const poolData = this.pools.get(key);
    if (!poolData || (options?.expected && options.expected !== poolData))
      return;

    // Detach synchronously so a caller cannot acquire a pool already closing.
    this.pools.delete(key);
    await this.closePoolResource(poolData);
  }

  /**
   * Closes all pools belonging to a specific connection ID.
   */
  private async closePoolsByConnectionId(connectionId: string): Promise<void> {
    const pendingTunnels = [...this.poolCreationsInFlight]
      .filter((creation) => creation.connectionId === connectionId)
      .map((creation) => this.closeOwnedTunnel(creation.tunnelKey));
    const pools = [...this.pools.entries()]
      .filter(([, poolData]) => poolData.connectionId === connectionId)
      .map(([key]) => this.closePoolByKey(key, { silent: true }));
    await Promise.all([...pendingTunnels, ...pools]);
  }

  private async cleanupPools() {
    const now = Date.now();
    for (const [key, poolData] of [...this.pools.entries()]) {
      if (now - poolData.lastAccessed > this.POOL_TTL) {
        await this.closePoolByKey(key, { silent: true, expected: poolData });
      }
    }

    await this.trimIdlePoolsToSoftLimit(now);
  }

  async onModuleDestroy() {
    if (this.shutdownPromise) return this.shutdownPromise;
    this.shuttingDown = true;
    clearInterval(this.cleanupInterval);
    for (const state of this.connectionPoolStates.values()) state.generation++;

    this.shutdownPromise = (async () => {
      await Promise.all([
        ...[...this.poolCreationsInFlight].map((creation) =>
          this.closeOwnedTunnel(creation.tunnelKey),
        ),
        ...[...this.pools.keys()].map((key) => this.closePoolByKey(key)),
      ]);
      // Include requests still doing authorization/config lookup, not just
      // creations already keyed in the cache. Late resources close themselves.
      while (this.poolRequests.size > 0 || this.poolClosures.size > 0) {
        await Promise.allSettled([...this.poolRequests, ...this.poolClosures]);
      }
    })();
    return this.shutdownPromise;
  }

  async create(
    createConnectionDto: CreateConnectionDto,
    userId: string,
  ): Promise<Connection> {
    const {
      name,
      password,
      organizationId,
      sshHost,
      sshPort,
      sshUsername,
      sshPrivateKey,
      sshPassphrase,
      ...rest
    } = createConnectionDto;
    const encryptedPassword = password ? encryptAttribute(password) : undefined;
    const ssh = resolveSshFields({
      sshHost,
      sshPort,
      sshUsername,
      sshPrivateKey,
      sshPassphrase,
    });
    if (ssh.sshHost) buildSshTunnelConfig({ ...rest, ...ssh });
    const teamOrganizationId = organizationId?.trim() || null;
    this.ensureHostConfigured(
      createConnectionDto.type,
      createConnectionDto.host,
    );

    if (teamOrganizationId) {
      await this.ensureOrganizationMembership(teamOrganizationId, userId);
    }

    const normalizedHost = this.normalizeHost(createConnectionDto.host);
    const hasHost = Object.prototype.hasOwnProperty.call(
      createConnectionDto,
      'host',
    );

    // Safe defaults: production connections shared with a team start locked
    // down — read-only, no schema changes, and members limited to read-only
    // queries. Owners can relax these explicitly after reviewing.
    const isProduction =
      (createConnectionDto.environment || 'none') === 'production';
    const isTeamProduction = isProduction && !!teamOrganizationId;

    const connection = await this.prisma.connection.create({
      data: {
        ...rest,
        ...(hasHost ? { host: normalizedHost } : {}),
        tls:
          createConnectionDto.tls ??
          (!ssh.sshHost && defaultConnectionTls(rest.type, normalizedHost)),
        name,
        password: encryptedPassword,
        ...ssh,
        sshPrivateKey: ssh.sshPrivateKey
          ? encryptAttribute(ssh.sshPrivateKey)
          : null,
        sshPassphrase: ssh.sshPassphrase
          ? encryptAttribute(ssh.sshPassphrase)
          : null,
        userId,
        readOnly: createConnectionDto.readOnly ?? isTeamProduction,
        allowSchemaChanges: createConnectionDto.readOnly
          ? false
          : (createConnectionDto.allowSchemaChanges ?? !isTeamProduction),
        allowImportExport: createConnectionDto.readOnly
          ? false
          : (createConnectionDto.allowImportExport ?? !isTeamProduction),
        allowQueryExecution: createConnectionDto.allowQueryExecution ?? true,
        environment: createConnectionDto.environment || 'none',
        ...(teamOrganizationId ? { organizationId: teamOrganizationId } : {}),
        ...(isTeamProduction
          ? {
              roleQueryModes: {
                OWNER: 'full',
                ADMIN: 'full',
                MEMBER: 'readonly',
                VIEWER: 'readonly',
              },
            }
          : {}),
      } as any,
    });
    const safeConnection = this.sanitizeConnection(connection);

    await this.auditService.log({
      action: AuditAction.DB_CONNECTION_CREATE,
      userId,
      organizationId: teamOrganizationId ?? undefined,
      details: {
        name: connection.name,
        type: connection.type,
        database: connection.database,
      },
    });

    if (teamOrganizationId) {
      await this.organizationsService.ensureResourcePolicy(
        ResourceType.CONNECTION,
        connection.id,
        teamOrganizationId,
      );

      await this.auditService.log({
        action: AuditAction.TEAM_RESOURCE_SHARE,
        userId,
        organizationId: teamOrganizationId,
        details: {
          resourceType: ResourceType.CONNECTION,
          resourceId: connection.id,
          resourceName: connection.name,
        },
      });
    }

    return safeConnection as unknown as Connection;
  }

  private assertSavedPasswordTarget(
    saved: {
      type: string;
      host?: string | null;
      port?: number | null;
      sshHost?: string | null;
      sshPort?: number | null;
      sshUsername?: string | null;
      password?: string | null;
    },
    next: {
      type: string;
      host?: string | null;
      port?: number | null;
      sshHost?: string | null;
      sshPort?: number | null;
      sshUsername?: string | null;
    },
    suppliedPassword?: string | null,
  ) {
    if (!saved.password || suppliedPassword != null) return;
    if (
      saved.type !== next.type ||
      this.normalizeHost(saved.host) !== this.normalizeHost(next.host) ||
      (saved.port ?? null) !== (next.port ?? null) ||
      (saved.sshHost ?? null) !== (next.sshHost ?? null) ||
      (saved.sshHost &&
        ((saved.sshPort ?? 22) !== (next.sshPort ?? 22) ||
          saved.sshUsername !== next.sshUsername))
    ) {
      throw new BadRequestException(
        'Enter the database password again after changing the connection endpoint.',
      );
    }
  }

  async testSaved(id: string, draft: CreateConnectionDto, userId: string) {
    const connection = await this.findRawOne(id, userId, Permission.MANAGE);
    const savedSsh = {
      ...connection,
      sshPrivateKey: connection.sshPrivateKey
        ? decryptAttribute(connection.sshPrivateKey)
        : null,
      sshPassphrase: connection.sshPassphrase
        ? decryptAttribute(connection.sshPassphrase)
        : null,
    };
    const ssh = resolveSshFields(draft, savedSsh);
    this.assertSavedPasswordTarget(
      connection,
      { ...draft, ...ssh },
      draft.password,
    );
    return this.test({
      ...draft,
      ...ssh,
      tls:
        draft.tls ??
        (draft.sshHost === null && connection.sshHost
          ? defaultConnectionTls(draft.type, draft.host)
          : connection.tls),
      password:
        draft.password ??
        (connection.password
          ? decryptAttribute(connection.password)
          : undefined),
    });
  }

  async test(
    createConnectionDto: CreateConnectionDto,
  ): Promise<{ status: string; latencyMs: number; error: string | null }> {
    this.ensureHostConfigured(
      createConnectionDto.type,
      createConnectionDto.host,
    );
    const strategy = this.strategyFactory.getStrategy(createConnectionDto.type);
    const startedAt = Date.now();
    let pool: any;
    let localSshKey: string | null = null;

    try {
      let testDto = { ...createConnectionDto };
      const ssh = resolveSshFields(createConnectionDto);
      if (ssh.sshHost) {
        const tunnelConfig = buildSshTunnelConfig({
          ...createConnectionDto,
          ...ssh,
        });
        localSshKey = `test:${Date.now()}:${Math.random()}`;
        const localPort = await this.sshTunnelService.openTunnel(
          localSshKey,
          tunnelConfig,
        );
        testDto = {
          ...testDto,
          host: '127.0.0.1',
          port: localPort,
          tls: false,
        };
      }
      pool = await strategy.createPool(testDto);
      await this.pingPool(pool, createConnectionDto.type);

      return {
        status: 'healthy',
        latencyMs: Date.now() - startedAt,
        error: null,
      };
    } catch (error) {
      return {
        status: 'error',
        latencyMs: Date.now() - startedAt,
        error: error instanceof Error ? error.message : 'Connection failed',
      };
    } finally {
      if (pool) {
        await strategy.closePool(pool).catch(() => undefined);
      }
      if (localSshKey) {
        await this.sshTunnelService
          .closeTunnel(localSshKey)
          .catch(() => undefined);
      }
    }
  }

  async findAll(userId: string): Promise<Connection[]> {
    const connections = await this.prisma.connection.findMany({
      where: {
        OR: [{ userId }, { organization: { members: { some: { userId } } } }],
      },
    });
    return connections.map((c) =>
      this.sanitizeConnection(c),
    ) as unknown as Connection[];
  }

  private async findRawOne(
    id: string,
    userId: string,
    permission: Permission = Permission.READ,
  ) {
    const connection = await this.prisma.connection.findFirst({
      where: {
        id,
        OR: [{ userId }, { organization: { members: { some: { userId } } } }],
      },
    });
    if (!connection) {
      throw new NotFoundException(
        `Connection with ID ${id} not found or you don't have permission`,
      );
    }
    await this.permissionsService.ensurePermission(
      userId,
      ResourceType.CONNECTION,
      id,
      permission,
    );
    return connection;
  }

  async findOne(id: string, userId: string): Promise<Connection> {
    const connection = await this.findRawOne(id, userId);
    const safeConnection = this.sanitizeConnection(connection);
    return safeConnection as unknown as Connection;
  }

  async getMigrationConnection(
    id: string,
    userId: string,
    options: {
      permission: Permission;
      database?: string | null;
      schema?: string | null;
      write: boolean;
    },
  ) {
    const connection = await this.findRawOne(id, userId, options.permission);
    const schemaDatabase =
      connection.type === 'mysql' ||
      connection.type === 'mariadb' ||
      connection.type === 'clickhouse'
        ? options.schema?.trim()
        : undefined;
    const database =
      schemaDatabase ||
      options.database?.trim() ||
      connection.database?.trim() ||
      (connection.type === 'clickhouse' ? 'default' : undefined);

    if (
      (connection.type === 'postgres' || connection.type === 'cockroach') &&
      !database
    ) {
      throw new BadRequestException(
        'An explicit database is required for PostgreSQL/CockroachDB migrations; connection defaults are not inferred.',
      );
    }

    if (connection.organizationId && connection.userId !== userId) {
      const role = await this.permissionsService.getMemberRole(
        userId,
        connection.organizationId,
      );
      assertTeamConnectionAccess(
        connection,
        { userId, role },
        { database, isReadOnlySql: !options.write },
      );
    }

    if (connection.allowImportExport === false || connection.readOnly) {
      throw new ForbiddenException(
        'Import/export is disabled for this connection.',
      );
    }
    if (connection.sshHost) {
      throw new BadRequestException(
        'Migration does not support SSH tunnel connections. Use a direct connection.',
      );
    }

    return {
      ...connection,
      database,
      password: connection.password
        ? decryptAttribute(connection.password)
        : undefined,
    };
  }

  /**
   * Retrieves a connection with the password decrypted.
   * Internal use only (e.g. MigrationService).
   */
  async getDecryptedConnection(
    id: string,
    userId: string,
    permission: Permission = Permission.READ,
  ) {
    const connection = await this.findRawOne(id, userId, permission);
    const decryptedPassword = connection.password
      ? decryptAttribute(connection.password)
      : undefined;
    return { ...connection, password: decryptedPassword };
  }

  private async createAndCachePool(
    id: string,
    databaseOverride: string | undefined,
    connection: any,
    poolKey: string,
    generation: number,
    tunnelKey?: string,
  ) {
    let poolData: PoolResource | undefined;
    try {
      this.assertPoolAdmission(id, generation);
      const poolMetrics = this.getPoolMetrics();
      const connectionPoolCount = poolMetrics.perConnection.get(id) ?? 0;
      if (
        poolMetrics.totalPools >= this.MAX_ACTIVE_POOLS ||
        connectionPoolCount >= this.MAX_POOLS_PER_CONNECTION
      ) {
        await this.cleanupPools();
        this.assertPoolAdmission(id, generation);
      }

      const decryptedPassword = connection.password
        ? decryptAttribute(connection.password)
        : undefined;
      const decryptedSshPrivateKey = connection.sshPrivateKey
        ? decryptAttribute(connection.sshPrivateKey)
        : undefined;
      const decryptedSshPassphrase = connection.sshPassphrase
        ? decryptAttribute(connection.sshPassphrase)
        : undefined;
      let connectionWithDecryptedPassword = {
        ...connection,
        password: decryptedPassword,
      };

      if (tunnelKey) {
        const tunnelConfig = buildSshTunnelConfig({
          ...connection,
          sshPrivateKey: decryptedSshPrivateKey,
          sshPassphrase: decryptedSshPassphrase,
        });
        await this.upgradeLegacySshCredentials(connection, generation);
        this.assertPoolAdmission(id, generation);
        const localPort = await this.sshTunnelService.openTunnel(
          tunnelKey,
          tunnelConfig,
        );
        this.assertOwnedPoolAdmission(id, generation, tunnelKey);
        connectionWithDecryptedPassword = {
          ...connectionWithDecryptedPassword,
          host: '127.0.0.1',
          port: localPort,
          tls: false,
        };
      }

      const strategy = this.strategyFactory.getStrategy(connection.type);
      const pool = await strategy.createPool(
        connectionWithDecryptedPassword,
        databaseOverride,
      );
      const timestamp = Date.now();
      poolData = {
        pool,
        lastAccessed: timestamp,
        createdAt: timestamp,
        connectionId: id,
        database: databaseOverride || connection.database || null,
        generation,
        strategy,
        tunnelKey,
      };
      this.assertOwnedPoolAdmission(id, generation, tunnelKey);
      await this.updateHealthState(
        id,
        { status: 'healthy', connected: true },
        generation,
      );
      this.assertOwnedPoolAdmission(id, generation, tunnelKey);
      this.pools.set(poolKey, poolData);
      this.logPoolPressure(id);
      return poolData;
    } catch (error) {
      if (poolData) await this.closePoolResource(poolData);
      else await this.closeOwnedTunnel(tunnelKey);
      // Obsolete work must not overwrite the new generation's health state.
      if (this.isPoolAdmissionCurrent(id, generation)) {
        await this.updateHealthState(
          id,
          {
            status: 'error',
            error: getErrorMessage(error) || 'Connection failed',
          },
          generation,
        ).catch(() => undefined);
      }
      throw error;
    }
  }

  /** Internal authorization context; never return its credential fields from a controller. */
  async authorizeAccess(id: string, userId: string, database?: string | null) {
    const connection = await this.findRawOne(id, userId);
    if (connection.organizationId && connection.userId !== userId) {
      const role = await this.permissionsService.getMemberRole(
        userId,
        connection.organizationId,
      );
      assertTeamConnectionAccess(
        connection,
        { userId, role },
        // null is metadata enumeration only; getPool never passes it.
        {
          database:
            database === null ? undefined : database || connection.database,
        },
      );
    }
    return connection;
  }

  async getPool(id: string, databaseOverride?: string, userId?: string) {
    if (!userId) {
      // Every caller must be authenticated so ownership is enforced; a
      // system-wide fetch here would let unauthenticated code paths reach
      // any connection by id.
      throw new ForbiddenException(
        'An authenticated user is required to access a connection pool.',
      );
    }
    // Admission precedes even the async configuration lookup. Each caller
    // still authorizes independently before accessing a warm/shared pool.
    const generation = this.getConnectionPoolState(id).generation;
    this.assertPoolAdmission(id, generation);
    const request = this.getAdmittedPool(
      id,
      databaseOverride,
      userId,
      generation,
    );
    this.poolRequests.add(request);
    try {
      const poolData = await request;
      this.assertOwnedPoolAdmission(id, generation, poolData.tunnelKey);
      if (poolData.closing)
        throw new Error('Connection pool admission was invalidated.');
      return poolData.pool;
    } finally {
      this.poolRequests.delete(request);
    }
  }

  private async getAdmittedPool(
    id: string,
    databaseOverride: string | undefined,
    userId: string,
    generation: number,
  ): Promise<PoolResource> {
    const connection = await this.authorizeAccess(id, userId, databaseOverride);
    this.assertPoolAdmission(id, generation);
    const poolKey = `${id}:${databaseOverride || connection.database}`;
    const poolData = this.pools.get(poolKey);
    if (poolData && poolData.generation === generation && !poolData.closing) {
      if (poolData.tunnelKey) {
        try {
          this.sshTunnelService.assertTunnelOpen(poolData.tunnelKey);
        } catch {
          await this.closePoolByKey(poolKey, { expected: poolData });
          this.assertPoolAdmission(id, generation);
          return this.getAdmittedPool(id, databaseOverride, userId, generation);
        }
      }
      if (!poolData.closing) {
        poolData.lastAccessed = Date.now();
        return poolData;
      }
    }

    const pendingCreation = this.poolCreations.get(poolKey);
    if (pendingCreation?.generation === generation)
      return pendingCreation.promise;

    // The cache key is stable; a tunnel belongs to exactly one creation,
    // including replacements within the same connection generation.
    const tunnelKey =
      connection.sshHost && connection.sshUsername
        ? `${poolKey}:generation:${generation}:${++this.nextTunnelId}`
        : undefined;
    const creation: PoolCreation = {
      connectionId: id,
      generation,
      tunnelKey,
      promise: this.createAndCachePool(
        id,
        databaseOverride,
        connection,
        poolKey,
        generation,
        tunnelKey,
      ),
    };
    this.poolCreations.set(poolKey, creation);
    this.poolCreationsInFlight.add(creation);
    try {
      return await creation.promise;
    } finally {
      this.poolCreationsInFlight.delete(creation);
      if (this.poolCreations.get(poolKey) === creation) {
        this.poolCreations.delete(poolKey);
      }
    }
  }

  async update(
    id: string,
    updateConnectionDto: UpdateConnectionDto,
    userId: string,
  ): Promise<Connection> {
    const connection = await this.findRawOne(id, userId, Permission.MANAGE);
    const poolState = this.beginPoolMutation(id);
    try {
      await this.closePoolsByConnectionId(id);
      // Writes admitted before invalidation must finish before the new config
      // commits; later healthy/legacy publications are refused by generation.
      await Promise.allSettled([...poolState.publications]);

      const {
        password,
        sshHost,
        sshPort,
        sshUsername,
        sshPrivateKey,
        sshPassphrase,
        ...rest
      } = updateConnectionDto;
      const ssh = resolveSshFields(
        { sshHost, sshPort, sshUsername, sshPrivateKey, sshPassphrase },
        connection,
      );
      const encryptedPassword =
        password !== undefined && password !== null
          ? encryptAttribute(password)
          : undefined;
      const encryptedSshPrivateKey =
        ssh.sshPrivateKey && ssh.sshPrivateKey !== connection.sshPrivateKey
          ? encryptAttribute(ssh.sshPrivateKey)
          : ssh.sshPrivateKey;
      const encryptedSshPassphrase =
        ssh.sshPassphrase && ssh.sshPassphrase !== connection.sshPassphrase
          ? encryptAttribute(ssh.sshPassphrase)
          : ssh.sshPassphrase;
      const hasOrganizationId = Object.prototype.hasOwnProperty.call(
        updateConnectionDto,
        'organizationId',
      );
      const nextOrganizationId = hasOrganizationId
        ? updateConnectionDto.organizationId?.trim() || null
        : (connection.organizationId ?? null);
      const hasHost = Object.prototype.hasOwnProperty.call(
        updateConnectionDto,
        'host',
      );
      const nextType = updateConnectionDto.type ?? connection.type;
      const nextHost = hasHost ? updateConnectionDto.host : connection.host;
      this.ensureHostConfigured(nextType, nextHost);
      this.assertSavedPasswordTarget(
        connection,
        { ...connection, ...rest, ...ssh, type: nextType, host: nextHost },
        password,
      );
      const transportChanged =
        Boolean(ssh.sshHost) !== Boolean(connection.sshHost);
      const nextTls =
        rest.tls ??
        (transportChanged
          ? !ssh.sshHost && defaultConnectionTls(nextType, nextHost)
          : connection.tls);
      if (ssh.sshHost)
        buildSshTunnelConfig({
          ...connection,
          ...rest,
          ...ssh,
          type: nextType,
          host: nextHost,
          tls: nextTls,
        });
      if (
        hasOrganizationId &&
        nextOrganizationId &&
        nextOrganizationId !== connection.organizationId
      ) {
        await this.ensureOrganizationMembership(nextOrganizationId, userId);
      }
      const readOnly =
        updateConnectionDto.readOnly !== undefined
          ? updateConnectionDto.readOnly
          : connection.readOnly;
      const dataToUpdate = {
        ...rest,
        lastHealthCheckAt: null,
        lastHealthStatus: null,
        lastHealthError: null,
        lastConnectionLatencyMs: null,
        ...(hasHost ? { host: this.normalizeHost(nextHost) } : {}),
        ...(password !== undefined && password !== null
          ? { password: encryptedPassword }
          : {}),
        ...(sshHost !== undefined ? { sshHost: ssh.sshHost } : {}),
        ...(sshPort !== undefined || sshHost === null
          ? { sshPort: ssh.sshPort }
          : {}),
        ...(sshUsername !== undefined || sshHost === null
          ? { sshUsername: ssh.sshUsername }
          : {}),
        ...(sshPrivateKey === null || sshPrivateKey?.trim() || sshHost === null
          ? { sshPrivateKey: encryptedSshPrivateKey }
          : {}),
        ...(sshPassphrase !== undefined ||
        sshPrivateKey === null ||
        sshPrivateKey?.trim() ||
        sshHost === null
          ? { sshPassphrase: encryptedSshPassphrase }
          : {}),
        ...(rest.tls !== undefined || transportChanged ? { tls: nextTls } : {}),
        readOnly,
        allowSchemaChanges: readOnly
          ? false
          : (updateConnectionDto.allowSchemaChanges ??
            connection.allowSchemaChanges),
        allowImportExport: readOnly
          ? false
          : (updateConnectionDto.allowImportExport ??
            connection.allowImportExport),
        allowQueryExecution:
          updateConnectionDto.allowQueryExecution ??
          connection.allowQueryExecution,
        ...(updateConnectionDto.environment !== undefined
          ? { environment: updateConnectionDto.environment || 'none' }
          : {}),
        ...(updateConnectionDto.allowedDatabases !== undefined
          ? {
              allowedDatabases:
                updateConnectionDto.allowedDatabases.length > 0
                  ? updateConnectionDto.allowedDatabases
                  : null,
            }
          : {}),
        ...(updateConnectionDto.roleQueryModes !== undefined
          ? { roleQueryModes: updateConnectionDto.roleQueryModes }
          : {}),
        ...(hasOrganizationId ? { organizationId: nextOrganizationId } : {}),
      };

      const updatedConnection = await this.prisma.connection.update({
        where: { id },
        data: dataToUpdate as any,
      });

      if (
        connection.organizationId &&
        connection.organizationId !== nextOrganizationId
      ) {
        await this.organizationsService.removeResourcePolicy(
          ResourceType.CONNECTION,
          id,
          connection.organizationId,
        );

        await this.auditService.log({
          action: AuditAction.TEAM_RESOURCE_UNSHARE,
          userId,
          organizationId: connection.organizationId,
          details: {
            resourceType: ResourceType.CONNECTION,
            resourceId: id,
            resourceName: updatedConnection.name,
          },
        });
      }

      if (nextOrganizationId) {
        await this.organizationsService.ensureResourcePolicy(
          ResourceType.CONNECTION,
          id,
          nextOrganizationId,
        );

        if (nextOrganizationId !== connection.organizationId) {
          await this.auditService.log({
            action: AuditAction.TEAM_RESOURCE_SHARE,
            userId,
            organizationId: nextOrganizationId,
            details: {
              resourceType: ResourceType.CONNECTION,
              resourceId: id,
              resourceName: updatedConnection.name,
            },
          });
        }
      }

      const safeConnection = this.sanitizeConnection(updatedConnection);
      return safeConnection as unknown as Connection;
    } finally {
      poolState.mutations--;
    }
  }

  async remove(id: string, userId: string): Promise<void> {
    const connection = await this.findRawOne(id, userId, Permission.DELETE);
    const poolState = this.beginPoolMutation(id);
    try {
      await this.closePoolsByConnectionId(id);
      await Promise.allSettled([...poolState.publications]);
      await this.prisma.connection.delete({
        where: { id },
      });
      poolState.deleted = true;

      await this.auditService.log({
        action: AuditAction.DB_CONNECTION_DELETE,
        userId,
        details: { name: connection.name, type: connection.type },
      });
    } finally {
      poolState.mutations--;
    }
  }

  async removePool(poolKey: string, userId?: string): Promise<void> {
    await this.closePoolByKey(poolKey);
  }

  async checkHealth(id: string, userId: string) {
    const generation = this.getConnectionPoolState(id).generation;
    this.assertPoolAdmission(id, generation);
    const request = this.getAdmittedHealth(id, userId, generation);
    this.poolRequests.add(request);
    try {
      const health = await request;
      this.assertPoolAdmission(id, generation);
      return health;
    } finally {
      this.poolRequests.delete(request);
    }
  }

  private async getAdmittedHealth(
    id: string,
    userId: string,
    generation: number,
  ) {
    const connection = await this.getDecryptedConnection(id, userId);
    this.assertPoolAdmission(id, generation);
    const strategy = this.strategyFactory.getStrategy(connection.type);
    const startedAt = Date.now();
    let pool: any;

    try {
      pool = await strategy.createPool(connection);
      this.assertPoolAdmission(id, generation);
      await this.pingPool(pool, connection.type);
      this.assertPoolAdmission(id, generation);

      const health = {
        status: 'healthy' as const,
        checkedAt: new Date().toISOString(),
        latencyMs: Date.now() - startedAt,
        error: null,
      };

      await this.updateHealthState(
        id,
        {
          status: 'healthy',
          latencyMs: health.latencyMs,
          connected: true,
        },
        generation,
      );

      await this.auditService.log({
        action: AuditAction.DB_CONNECTION_HEALTH_CHECK,
        userId,
        details: { connectionId: id, ...health },
      });

      return health;
    } catch (error) {
      this.assertPoolAdmission(id, generation);
      const health = {
        status: 'error' as const,
        checkedAt: new Date().toISOString(),
        latencyMs: Date.now() - startedAt,
        error: getErrorMessage(error) || 'Connection failed',
      };

      await this.updateHealthState(
        id,
        {
          status: 'error',
          latencyMs: health.latencyMs,
          error: health.error,
        },
        generation,
      );

      await this.auditService.log({
        action: AuditAction.DB_CONNECTION_HEALTH_CHECK,
        userId,
        details: { connectionId: id, ...health },
      });

      return health;
    } finally {
      if (pool) {
        await this.trackPoolClosure(
          Promise.resolve()
            .then(() => strategy.closePool(pool))
            .catch(() => undefined),
        );
      }
    }
  }
}
