import {
  Controller,
  Post,
  Body,
  Req,
  UseGuards,
  Param,
  Query,
  Sse,
  UnauthorizedException,
} from '@nestjs/common';
import type { MessageEvent } from '@nestjs/common';
import { Observable } from 'rxjs';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { MigrationService } from './migration.service';
import type { MigrationJob } from './migration.types';
import { StartMigrationDto } from './dto/start-migration.dto';
import { TokenService } from '../auth/token.service';
import type { AuthenticatedRequest } from '../auth/auth-request.types';

@Controller('migration')
export class MigrationController {
  constructor(
    private readonly migrationService: MigrationService,
    private readonly tokenService: TokenService,
  ) {}

  @Post('start')
  @UseGuards(JwtAuthGuard)
  async startMigration(
    @Req() req: AuthenticatedRequest,
    @Body() dto: StartMigrationDto,
  ) {
    return this.migrationService.startMigration(req.user.id, dto);
  }

  @Post('preview')
  @UseGuards(JwtAuthGuard)
  async previewMigration(
    @Req() req: AuthenticatedRequest,
    @Body() dto: StartMigrationDto,
  ) {
    return this.migrationService.previewMigration(req.user.id, dto);
  }

  @Post('progress-ticket/:jobId')
  @UseGuards(JwtAuthGuard)
  async createProgressTicket(
    @Param('jobId') jobId: string,
    @Req() req: AuthenticatedRequest,
  ) {
    const userId = req.user.id;
    await this.migrationService.assertJobOwnership(jobId, userId);

    return {
      ticket: this.tokenService.createMigrationProgressTicket(userId, jobId),
    };
  }

  @Sse('progress/:jobId')
  progress(
    @Param('jobId') jobId: string,
    @Query('ticket') ticket: string,
  ): Observable<MessageEvent> {
    const payload = this.tokenService.verifyMigrationProgressTicket(ticket);
    if (payload.jobId !== jobId) {
      throw new UnauthorizedException(
        'Migration progress ticket does not match this job.',
      );
    }

    return new Observable<MessageEvent>((observer) => {
      const event = `migration-${jobId}`;
      let listening = false;
      let refreshing = false;
      let localRevision = 0;

      const publish = (update: MigrationJob) => {
        observer.next({ data: update });
        if (update.status === 'completed' || update.status === 'failed') {
          observer.complete();
        }
      };
      const listener = (update: MigrationJob) => {
        localRevision++;
        publish(update);
      };
      const refreshProgress = async () => {
        if (refreshing || observer.closed) return;
        refreshing = true;
        const revision = localRevision;
        try {
          const snapshot = await this.migrationService.getPublicJob(
            jobId,
            payload.sub,
          );
          if (observer.closed) return;
          if (!listening) {
            this.migrationService.eventEmitter.on(event, listener);
            listening = true;
          }
          if (revision === localRevision) publish(snapshot);
        } catch (error) {
          observer.error(error);
        } finally {
          refreshing = false;
        }
      };

      // Heartbeat: send a comment ping every 15s to keep the SSE connection
      // alive through proxies, load balancers, and browser idle timeouts.
      const heartbeat = setInterval(() => {
        observer.next({ data: '__heartbeat__', type: 'ping' });
        // A stalled worker or a worker in another process cannot emit locally.
        void refreshProgress();
      }, 15_000);
      void refreshProgress();

      // Cleanup when client disconnects or migration ends
      return () => {
        clearInterval(heartbeat);
        this.migrationService.eventEmitter.removeListener(event, listener);
      };
    });
  }
}
