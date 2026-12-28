import { VoucherRegistrationController } from './voucher-registration.controller';
import { PacketHistoryController } from './packet-history.controller';
import { PacketIntentController } from './packet-intent.controller';
import { HistoricalReadOnlyGuard } from '../security/historical-read-only.guard';
import { Logger, Module } from '@nestjs/common';
import { ApiController } from './api.controller';
import { QueryModule } from '~@/query/query.module';
import { LucidModule } from '@shared/modules/lucid/lucid.module';
import { HttpModule } from '@nestjs/axios';
import { TxModule } from '~@/tx/tx.module';
import { CheqdIcqService } from './cheqd-icq.service';
import { TransferPlannerService } from './transfer-planner.service';
import { PlannerClientService } from './planner-client.service';

@Module({
  imports: [QueryModule, TxModule, LucidModule, HttpModule],
  controllers: [ApiController, VoucherRegistrationController, PacketIntentController, PacketHistoryController],
  providers: [
    Logger,
    HistoricalReadOnlyGuard,
    CheqdIcqService,
    PlannerClientService,
    TransferPlannerService,
  ],
})
export class ApiModule {}
