import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as Lucid from '@lucid-evolution/lucid';
import { createScalusEvaluator } from '@lucid-evolution/scalus-uplc';
import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ConsensusHistoryService } from '../../shared/modules/lucid/consensus-history.service';
import { LucidService } from '../../shared/modules/lucid/lucid.service';
import { IbcTreeStateStore } from '../../shared/helpers/ibc-state-root';
import { ICS23MerkleTree } from '../../shared/helpers/ics23-merkle-tree';
import { ClientDatum, encodeClientStateValue, encodeConsensusStateValue } from '../../shared/types/client-datum';
import { IbcTreePendingUpdatesService } from '../../shared/services/ibc-tree-pending-updates.service';
import { TendermintClientService } from '../../tx/tendermint-client.service';
import { TxOperationRunnerService } from '../../tx/tx-operation-runner.service';
import { TxEventsService } from '../../tx/tx-events.service';
import { WalletContextService } from '../../tx/wallet-context.service';

async function main() {
  const input = JSON.parse(readFileSync(0, 'utf8'), (_key, value) =>
    value && typeof value === 'object' && Object.keys(value).length === 1 && 'bigint' in value
      ? BigInt(value.bigint) : value,
  );
  const emulator = new Lucid.Emulator([]);
  Object.assign(emulator, input.emulator);
  const evaluator = createScalusEvaluator({ protocolMajorVersion: 11 });
  const lucid = await Lucid.Lucid(emulator, 'Preprod', { evaluator });
  let evaluations = 0;
  // Gateway requests provider evaluation. Use the compiled-script evaluator as
  // that provider instead of Emulator's default budget echo.
  emulator.evaluateTx = async (tx, additionalUTxOs = []) => {
    const config = lucid.config();
    const result = await evaluator.evaluate({
      tx,
      additionalUTxOs: [
        ...Object.values(emulator.ledger).filter((entry) => !entry.spent).map((entry) => entry.utxo),
        ...additionalUTxOs,
      ].filter((utxo, index, all) => all.findIndex((other) =>
        other.txHash === utxo.txHash && other.outputIndex === utxo.outputIndex) === index),
      context: {
        protocolParameters: config.protocolParameters!,
        costModels: config.costModels!,
        network: 'Preprod',
        slotConfig: config.slotConfig!,
      },
    });
    evaluations++;
    return result;
  };
  const validators = input.deployment.validators;
  for (const name of ['mintIdentifier', 'mintVoucher', 'mintPort', 'verifyProof']) validators[name] = {};
  validators.spendChannel.refValidator = Object.fromEntries(
    ['chan_open_ack', 'chan_open_confirm', 'chan_close_confirm', 'chan_close_init', 'recv_packet', 'prune_packet_history', 'acknowledge_packet', 'send_packet', 'timeout_packet'].map((name) => [name, {}]),
  );
  for (const [name, ref] of Object.entries(input.references)) {
    validators[name] = { ...validators[name], refUtxo: ref };
  }
  validators.recoverClient.address = Lucid.validatorToRewardAddress('Preprod', input.references.recoverClient.scriptRef);
  const config = new ConfigService({ deployment: input.deployment, cardanoNetwork: 'Preprod' });
  const logger = new Logger('governed-recovery');
  // The fixture supplies the authenticated history index result. Transaction
  // building, encoding, approval attachment and completion all use real services.
  const history = { insertion: async () => input.insertion } as unknown as ConsensusHistoryService;
  const lucidService = new LucidService(Lucid, lucid, config, history);
  await lucidService.onModuleInit();
  const tree = new ICS23MerkleTree();
  for (const [id, utxo] of [['0', input.client], ['1', input.substitute]] as const) {
    const client = await lucidService.decodeDatum<ClientDatum>(utxo.datum, 'client');
    tree.set(`clients/07-tendermint-${id}/clientState`, await encodeClientStateValue(client.state.clientState, Lucid));
    for (const [height, consensus] of client.state.consensusStates) {
      tree.set(`clients/07-tendermint-${id}/consensusStates/${height.revisionNumber}-${height.revisionHeight}`,
        await encodeConsensusStateValue(consensus, Lucid));
    }
  }
  for (const encoded of input.histories) {
    const record = Lucid.Data.from(encoded) as Lucid.Constr<Lucid.Data>;
    const height = record.fields[1] as Lucid.Constr<bigint>;
    tree.set(`clients/07-tendermint-0/consensusStates/${height.fields[0]}-${height.fields[1]}`,
      Lucid.Data.to(record.fields[2]));
  }
  const store = new IbcTreeStateStore({ network: 'Preprod', hostStateNFT: input.deployment.hostStateNFT }, {
    queryAllClientUtxos: async () => [input.client, input.substitute],
    queryAllConnectionUtxos: async () => [],
    queryAllChannelUtxos: async () => [],
  }, lucidService);
  await store.restoreTreeFromCache(tree);
  const pending = new IbcTreePendingUpdatesService();
  const runner = new TxOperationRunnerService(lucidService, new WalletContextService(logger, lucidService), new TxEventsService(), pending);
  const service = new TendermintClientService(logger, config, lucidService, runner, store);
  // Replace the external Ogmios clock with the fixture's ledger clock.
  Object.assign(service, { computeTxValidityWindow: async () => ({
    validFromTime: emulator.now(), validToTime: emulator.now() + 30_000,
  }) });
  const response = await service.recoverClient({
    subject_client_id: '07-tendermint-0',
    substitute_client_id: '07-tendermint-1',
    signer: input.executorAddress,
  });
  assert(evaluations > 0, 'Gateway must evaluate its returned transaction against compiled scripts');
  const cbor = Buffer.from(response.unsigned_tx!.value).toString('utf8');
  const returnedEvaluation = await emulator.evaluateTx(cbor);
  assert.equal(returnedEvaluation.length, 6, 'Evaluate both guards, both withdrawals, registry and recovery authority');
  const hash = lucid.fromTx(cbor).toHash();
  assert(pending.peek(hash), 'Gateway must register its pending tree update');
  process.stdout.write(cbor);
}

Logger.overrideLogger(false);
main().catch((error) => { console.error(error); process.exitCode = 1; });
