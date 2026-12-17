import { UtxoDto } from '../dtos/utxo.dto';
import { TxDto } from '../dtos/tx.dto';
import type { IbcTreeHostStateRef, IbcTreeSnapshot } from '../../shared/helpers/ibc-state-root';
import type { PoolRegistryState, PoolProductionHistory } from '@cardano-ibc/proto-types/ibc/lightclients/probabilistic/v1/probabilistic';
import type { PacketLaneTree } from '@cardano-ibc/tx-builder-runtime/packetLaneTransactions';
import type { UTxO } from '@lucid-evolution/lucid';

export const HISTORY_SERVICE = Symbol('HISTORY_SERVICE');

export type HistoryTxRedeemer = {
  type: string;
  data: string;
  index: number;
};

export type HistoryTxEvidence = {
  txHash: string;
  blockNo: number;
  blockHash?: string | null;
  slotNo?: bigint | null;
  txIndex: number;
  txCborHex: string;
  txBodyCborHex: string;
  redeemers: HistoryTxRedeemer[];
  hostStateOutputIndex?: number | null;
  hostStateDatum?: string | null;
  hostStateDatumHash?: string | null;
  hostStateRoot?: string | null;
  gasFee?: number | null;
  txSize?: number | null;
};

export type HistoryBlock = {
  height: number;
  hash: string;
  prevHash: string;
  slotNo: bigint;
  epochNo: number;
  timestampUnixNs: bigint;
  slotLeader: string;
};

export type HistoryStakeDistributionEntry = {
  poolId: string;
  stake: bigint;
  vrfKeyHash: string;
  relativeStakeNumerator: bigint;
  relativeStakeDenominator: bigint;
  firstRegistrationSlot?: bigint | null;
};

export type HistoryEpochVerificationContext = {
  epochNonce: string;
  slotsPerKesPeriod: number;
  maxKesEvolutions: number;
  activeSlotCoefficientNumerator: bigint;
  activeSlotCoefficientDenominator: bigint;
  slotLengthNs: bigint;
  currentEpochStartSlot: bigint;
  currentEpochEndSlotExclusive: bigint;
};

export type HistoryEpochContextAtBlock = {
  epoch: number;
  stakeDistribution: HistoryStakeDistributionEntry[];
  verificationContext: HistoryEpochVerificationContext;
};

export type BlockEventData = {
  utxos: UtxoDto[];
  clientUtxos: UtxoDto[];
  hasPoolRegistration: boolean;
  hasPoolRetirement: boolean;
};

export type HistoryService = {
  // Operator-trusted initialization only. Runtime verification uses destination history.
  findInitialPoolRegistryAtBlock(block: HistoryBlock, requiredPools?: string[]): Promise<PoolRegistryState>;
  // Observational history also supplies the operator-trusted starting snapshot.
  findObservedPoolProductionAtBlock(block: HistoryBlock): Promise<PoolProductionHistory>;
  rebuildIbcStateTreeAtBlock(height: bigint, hostState: IbcTreeHostStateRef): Promise<IbcTreeSnapshot>;
  rebuildPacketLaneTreeAtBlock(height: bigint, target: UTxO): Promise<PacketLaneTree>;
  findUtxosByPolicyIdAndPrefixTokenName(policyId: string, prefixTokenName: string): Promise<UtxoDto[]>;
  findUtxosByBlockNo(height: number): Promise<UtxoDto[]>;
  findUtxoByUnitAtOrBeforeBlockNo(unit: string, height: bigint): Promise<UtxoDto>;
  findHostStateUtxoAtOrBeforeBlockNo(height: bigint): Promise<UtxoDto>;
  findLatestBlock(): Promise<HistoryBlock | null>;
  findBlockByHeight(height: bigint): Promise<HistoryBlock | null>;
  findBridgeBlocks(trustedHeight: bigint, anchorHeight: bigint): Promise<HistoryBlock[]>;
  findDescendantBlocks(anchorHeight: bigint, limit: number): Promise<HistoryBlock[]>;
  findEpochContextAtBlock(block: HistoryBlock): Promise<HistoryEpochContextAtBlock | null>;
  findOperationalCertificateCountersAtBlock(block: HistoryBlock): Promise<Map<string, bigint>>;
  findFirstPoolRegistrationSlots(
    poolIds: string[],
    referenceBlock: Pick<HistoryBlock, 'slotNo' | 'timestampUnixNs'>,
  ): Promise<Map<string, bigint>>;
  findClientUtxosByBlockNo(height: number): Promise<UtxoDto[]>;
  findBlockEventData(height: number): Promise<BlockEventData>;
  findTxByHash(hash: string): Promise<TxDto | null>;
  findIntentSpendingTransaction(hash: string, address: string): Promise<HistoryTxEvidence | null>;
  findTransactionEvidenceByHash(hash: string): Promise<HistoryTxEvidence | null>;
};
