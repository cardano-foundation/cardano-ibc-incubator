import { withClientRecoveryApproval } from '@cardano-ibc/tx-builder-runtime/migrationRuntime';
jest.mock('@cardano-ibc/tx-builder-runtime/migrationRuntime', () => ({
  ...jest.requireActual('@cardano-ibc/tx-builder-runtime/migrationRuntime'),
  withClientRecoveryApproval: jest.fn(async (_lucid, tx) => tx),
  withMigrationReference: jest.fn(async (_lucid, tx) => tx),
}));
import { LucidService } from './lucid.service';

describe('LucidService recover client wiring', () => {
  function setup() {
    const txBuilder: any = {};
    txBuilder.readFrom = jest.fn().mockReturnValue(txBuilder);
    txBuilder.collectFrom = jest.fn().mockReturnValue(txBuilder);
    txBuilder.withdraw = jest.fn().mockReturnValue(txBuilder);
    txBuilder.addSignerKey = jest.fn().mockReturnValue(txBuilder);
    txBuilder.pay = { ToContract: jest.fn().mockReturnValue(txBuilder) };

    const service: any = Object.create(LucidService.prototype);
    service.configService = {
      getOrThrow(name: string) {
        return this.get(name);
      },
      get: jest.fn().mockReturnValue({
        hostStateNFT: { policyId: 'host-policy', name: 'host-token' },
        validators: {
          hostStateStt: { address: 'addr_test1host' },
          spendClient: { address: 'addr_test1client' },
          recoverClient: { address: 'stake_test1recovery' },
        },
      }),
    };
    service.lucid = { newTx: jest.fn().mockReturnValue(txBuilder) };
    service.referenceScripts = {
      hostStateStt: { txHash: 'host-ref', outputIndex: 0 },
      spendClient: { txHash: 'client-ref', outputIndex: 0 },
      recoverClient: { txHash: 'recovery-ref', outputIndex: 0 },
    };

    return { service, txBuilder };
  }

  it('spends the subject, reads the substitute and invokes the recovery withdrawal', async () => {
    const { service, txBuilder } = setup();
    const host = {
      txHash: 'host',
      outputIndex: 0,
      datum: 'host-datum',
      datumHash: 'hash',
      assets: { lovelace: 8_000_000n, 'host-policyhost-token': 1n, reserve: 7n },
    };
    const subject = { txHash: 'subject', outputIndex: 0, assets: { lovelace: 9_000_000n, 'subject-unit': 1n } };
    const substitute = { txHash: 'substitute', outputIndex: 0 };

    const result = await service.createUnsignedRecoverClientTransaction(
      host,
      'host-redeemer',
      subject,
      'subject-redeemer',
      substitute,
      'withdrawal-redeemer',
      'new-host-datum',
      'new-subject-datum',
      'subject-unit',
      'signer-key-hash',
      { substituteUnit: 'substitute-unit', validFrom: 100, validTo: 200 },
    );

    expect(withClientRecoveryApproval).toHaveBeenCalledWith(
      service.lucid,
      txBuilder,
      service.configService.get('deployment'),
      'subject-unit',
      'substitute-unit',
      100,
      200,
      [host, subject],
    );
    expect(result).toBe(txBuilder);
    expect(txBuilder.readFrom).toHaveBeenCalledWith([
      service.referenceScripts.hostStateStt,
      service.referenceScripts.spendClient,
      service.referenceScripts.recoverClient,
      substitute,
    ]);
    expect(txBuilder.collectFrom).toHaveBeenNthCalledWith(
      1,
      [{ ...host, datum: 'host-datum', datumHash: undefined }],
      'host-redeemer',
    );
    expect(txBuilder.collectFrom).toHaveBeenNthCalledWith(2, [subject], 'subject-redeemer');
    expect(txBuilder.withdraw).toHaveBeenCalledWith('stake_test1recovery', 0n, 'withdrawal-redeemer');
    expect(txBuilder.addSignerKey).toHaveBeenCalledWith('signer-key-hash');
    expect(txBuilder.pay.ToContract).toHaveBeenCalledWith(
      'addr_test1host',
      { kind: 'inline', value: 'new-host-datum' },
      host.assets,
    );
    expect(txBuilder.pay.ToContract).toHaveBeenCalledWith(
      'addr_test1client',
      { kind: 'inline', value: 'new-subject-datum' },
      subject.assets,
    );
  });

  it('preserves the client and HostState reserves during a normal client update', async () => {
    const { service, txBuilder } = setup();
    const host = {
      txHash: 'host',
      outputIndex: 0,
      datum: 'host-datum',
      assets: { lovelace: 8_000_000n, 'host-policyhost-token': 1n, reserve: 7n },
    };
    const client = { txHash: 'client', outputIndex: 0, assets: { lovelace: 9_000_000n, 'client-unit': 1n } };
    await service.createUnsignedUpdateClientTransaction(
      host,
      'host-redeemer',
      client,
      'client-redeemer',
      'new-host-datum',
      'new-client-datum',
      'client-unit',
      'signer',
    );
    expect(txBuilder.pay.ToContract).toHaveBeenCalledWith(
      'addr_test1host',
      { kind: 'inline', value: 'new-host-datum' },
      host.assets,
    );
    expect(txBuilder.pay.ToContract).toHaveBeenCalledWith(
      'addr_test1client',
      { kind: 'inline', value: 'new-client-datum' },
      client.assets,
    );
  });

  it('fails clearly when the recovery validator is absent from the deployment', async () => {
    const { service } = setup();
    service.configService.get.mockReturnValue({
      hostStateNFT: { policyId: 'host-policy', name: 'host-token' },
      validators: {
        hostStateStt: { address: 'addr_test1host' },
        spendClient: { address: 'addr_test1client' },
      },
    });
    service.referenceScripts.recoverClient = undefined;

    await expect(
      async () => await service.createUnsignedRecoverClientTransaction({}, '', {}, '', {}, '', '', '', '', '', { substituteUnit: 'substitute', validFrom: 100, validTo: 200 }),
    ).rejects.toThrow('Tendermint client recovery is not configured');
  });
});
