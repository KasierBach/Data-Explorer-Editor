import { Module, MiddlewareConsumer, NestModule } from '@nestjs/common';
import { LoggerModule } from 'nestjs-pino';
import { LoggerMiddleware } from './common/middlewares/logger.middleware';
import { CsrfMiddleware } from './common/middlewares/csrf.middleware';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { CacheModule } from '@nestjs/cache-manager';
import { BullModule } from '@nestjs/bullmq';
import { ThrottlerStorageRedisService } from '@nest-lab/throttler-storage-redis';
import { createKeyv } from '@keyv/redis';

import { AppController } from './app.controller';
import { AppService } from './app.service';
import { ConnectionsModule } from './connections/connections.module';
import { QueryModule } from './query/query.module';
import { AuthModule } from './auth/auth.module';
import { PrismaModule } from './prisma/prisma.module';
import { MetadataModule } from './metadata/metadata.module';
import { DatabaseStrategiesModule } from './database-strategies';
import { AiModule } from './ai/ai.module';
import { UsersModule } from './users/users.module';
import { AuditModule } from './audit/audit.module';
import { MailModule } from './mail/mail.module';
import { OtpModule } from './otp/otp.module';
import { SeedModule } from './seed/seed.module';
import { ThrottlerModule, ThrottlerGuard } from '@nestjs/throttler';
import { APP_GUARD } from '@nestjs/core';
import { MigrationModule } from './migration/migration.module';
import { PipelinesModule } from './pipelines/pipelines.module';
import { SavedQueriesModule } from './saved-queries/saved-queries.module';
import { DashboardsModule } from './dashboards/dashboards.module';
import { ErdWorkspacesModule } from './erd-workspaces/erd-workspaces.module';
import { NotificationsModule } from './notifications/notifications.module';
import { SearchModule } from './search/search.module';
import { OrganizationsModule } from './organizations/organizations.module';
import { PermissionsModule } from './permissions/permissions.module';
import { CollaborationModule } from './collaboration/collaboration.module';
import { TeamspacesModule } from './teamspaces/teamspaces.module';
import { FreshnessModule } from './common/freshness/freshness.module';
import { VersionHistoryModule } from './version-history/version-history.module';
import { PresenceModule } from './presence/presence.module';
import { RedisModule } from './redis/redis.module';
import { NoSqlModule } from './nosql/nosql.module';
import { BillingModule } from './billing/billing.module';
import { validateEnvironment } from './config/environment.validation';
import { MaintenanceModule } from './maintenance/maintenance.module';
import { AiQualityModule } from './ai-quality/ai-quality.module';

@Module({
  imports: [
    // Structured JSON logging for production; Nest's default logger in dev.
    LoggerModule.forRoot({
      pinoHttp: {
        level:
          process.env.LOG_LEVEL ||
          (process.env.NODE_ENV === 'production' ? 'info' : 'debug'),
        redact: {
          paths: [
            'req.headers.authorization',
            'req.headers.cookie',
            'req.headers["x-requested-with"]',
            'res.headers["set-cookie"]',
          ],
          censor: '[REDACTED]',
        },
        autoLogging:
          process.env.NODE_ENV === 'production'
            ? {
                ignore: (req) => {
                  const url = (req as { url?: string }).url || '';
                  // Skip health checks and docs to avoid log noise.
                  return (
                    url.includes('/api/health') || url.includes('/api/docs')
                  );
                },
              }
            : false,
        customProps: (req) => ({ requestId: (req as { id?: string }).id }),
      },
    }),
    ConfigModule.forRoot({
      isGlobal: true,
      cache: true,
      validate: validateEnvironment,
    }),
    BullModule.forRootAsync({
      imports: [ConfigModule],
      inject: [ConfigService],
      useFactory: (configService: ConfigService) => ({
        connection: {
          url:
            configService.get<string>('REDIS_URL') || 'redis://localhost:6379',
        },
      }),
    }),
    CacheModule.registerAsync({
      isGlobal: true,
      imports: [ConfigModule],
      inject: [ConfigService],
      useFactory: (configService: ConfigService) => ({
        stores: [
          createKeyv(
            configService.get<string>('REDIS_URL') || 'redis://localhost:6379',
            {
              namespace: 'data-explorer-cache',
              throwOnConnectError: true,
              throwOnErrors: true,
              connectionTimeout: 5000,
            },
          ),
        ],
        ttl: 60000,
      }),
    }),
    ThrottlerModule.forRootAsync({
      imports: [ConfigModule],
      inject: [ConfigService],
      useFactory: (configService: ConfigService) => ({
        throttlers: [
          {
            ttl: 60000,
            limit: 100,
          },
        ],
        storage: new ThrottlerStorageRedisService(
          configService.get<string>('REDIS_URL') || 'redis://localhost:6379',
        ),
      }),
    }),
    MailModule,
    DatabaseStrategiesModule,
    PrismaModule,
    ConnectionsModule,
    QueryModule,
    AuthModule,
    MetadataModule,
    AiModule,
    UsersModule,
    AuditModule,
    OtpModule,
    SeedModule,
    MigrationModule,
    PipelinesModule,
    SavedQueriesModule,
    DashboardsModule,
    ErdWorkspacesModule,
    NotificationsModule,
    SearchModule,
    OrganizationsModule,
    PermissionsModule,
    CollaborationModule,
    TeamspacesModule,
    FreshnessModule,
    VersionHistoryModule,
    PresenceModule,
    RedisModule,
    NoSqlModule,
    BillingModule,
    MaintenanceModule,
    AiQualityModule,
  ],
  controllers: [AppController],
  providers: [
    AppService,
    {
      provide: APP_GUARD,
      useClass: ThrottlerGuard,
    },
  ],
})
export class AppModule implements NestModule {
  configure(consumer: MiddlewareConsumer) {
    consumer.apply(LoggerMiddleware, CsrfMiddleware).forRoutes('{*path}');
  }
}
