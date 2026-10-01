import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { SchedulerRegistry } from '@nestjs/schedule';
import { DepositsRepository } from './deposits.repository';
import { DepositsService } from './deposits.service';

const BATCH_SIZE = 50;

// Returns deposits whose releaseDueAt has passed — independently of the
// owner payout, so a failed payout (or a failed release) can't strand a
// renter's hold. Deposits under an open claim/dispute (rental Payment
// ON_HOLD) are skipped until an admin releases or captures them.
@Injectable()
export class DepositReleaseService implements OnModuleInit {
  private readonly logger = new Logger(DepositReleaseService.name);

  constructor(
    private readonly repo: DepositsRepository,
    private readonly deposits: DepositsService,
    private readonly config: ConfigService,
    private readonly schedulerRegistry: SchedulerRegistry,
  ) {}

  onModuleInit() {
    const minutes = Number(
      this.config.get<string>('DEPOSIT_RELEASE_INTERVAL_MINUTES', '5'),
    );
    const interval = setInterval(
      () => {
        this.run().catch((err) => {
          this.logger.error(
            `Deposit release run crashed: ${err instanceof Error ? err.message : String(err)}`,
          );
        });
      },
      minutes * 60 * 1000,
    );
    this.schedulerRegistry.addInterval('deposit-release', interval);
  }

  async run(now = new Date()): Promise<void> {
    const due = await this.repo.findDueForRelease(now, BATCH_SIZE);
    for (const { id } of due) {
      // processRelease never throws; each deposit is isolated.
      await this.deposits.processRelease(id, now);
    }
  }
}
