import type { UTxO } from '@lucid-evolution/lucid';
import { TRANSACTION_SET_COLLATERAL } from '../../config/constant.config';
import { TxOperationRunnerService } from '../tx-operation-runner.service';
import * as CML from '@dcspark/cardano-multiplatform-lib-nodejs';

describe('TxOperationRunnerService', () => {
  const makeService = () => {
    const walletSelectionState = {
      nextScopeId: 0,
      activeScopeId: null as number | null,
      explicitSelectionScopeId: null as number | null,
    };
    const lucidService = {
      getCurrentLedgerTime: jest.fn(async () => 100),
      lucid: { wallet: jest.fn(() => ({ address: 'selected-wallet' })) },
      validateCompletedTransactions: jest.fn().mockResolvedValue(undefined),
      beginWalletSelectionScope: jest.fn(() => {
        const scopeId = ++walletSelectionState.nextScopeId;
        walletSelectionState.activeScopeId = scopeId;
        walletSelectionState.explicitSelectionScopeId = null;
        return scopeId;
      }),
      assertWalletSelectionScopeSatisfied: jest.fn((scopeId: number, operationName: string) => {
        if (
          walletSelectionState.activeScopeId !== scopeId ||
          walletSelectionState.explicitSelectionScopeId !== scopeId
        ) {
          throw new Error(`${operationName} failed: no explicit address-backed wallet context was selected before complete()`);
        }
      }),
      endWalletSelectionScope: jest.fn((scopeId: number) => {
        if (walletSelectionState.activeScopeId === scopeId) {
          walletSelectionState.activeScopeId = null;
          walletSelectionState.explicitSelectionScopeId = null;
        }
      }),
      selectWalletFromAddress: jest.fn(() => {
        walletSelectionState.explicitSelectionScopeId = walletSelectionState.activeScopeId;
      }),
    } as any;
    const walletContextService = {
      selectWalletFromAddressWithRetry: jest.fn(async () => {
        lucidService.selectWalletFromAddress();
      }),
    } as any;
    const txEventsService = {
      register: jest.fn(),
    } as any;
    const ibcTreePendingUpdatesService = {
      register: jest.fn(),
    } as any;

    const service = new TxOperationRunnerService(
      lucidService,
      walletContextService,
      txEventsService,
      ibcTreePendingUpdatesService,
    );

    return {
      service,
      lucidService,
      walletContextService,
      txEventsService,
      ibcTreePendingUpdatesService,
    };
  };

  it('rejects direct runner entrypoints before constructing or completing in historical mode', async () => {
    const original = process.env.GATEWAY_HISTORICAL_READ_ONLY;
    try {
      process.env.GATEWAY_HISTORICAL_READ_ONLY = 'true';
      const { service, lucidService } = makeService();
      delete process.env.GATEWAY_HISTORICAL_READ_ONLY;
      const build = jest.fn();
      await expect(service.run({ unsignedTx: build } as never)).rejects.toThrow('historical read-only mode');
      await expect(service.runChain({ build } as never)).rejects.toThrow('historical read-only mode');
      expect(build).not.toHaveBeenCalled();
      expect(lucidService.beginWalletSelectionScope).not.toHaveBeenCalled();
    } finally {
      if (original === undefined) delete process.env.GATEWAY_HISTORICAL_READ_ONLY;
      else process.env.GATEWAY_HISTORICAL_READ_ONLY = original;
    }
  });

  it('constructs a lazy builder after fresh wallet selection so it cannot capture the previous transaction inputs', async () => {
    const { service, lucidService, walletContextService } = makeService();
    let selectedInput = 'spent-previous-operation-input';
    walletContextService.selectWalletFromAddressWithRetry.mockImplementation(async () => {
      selectedInput = 'canonical-unspent-input';
      lucidService.selectWalletFromAddress();
    });
    const factory = jest.fn(() => {
      const capturedInput = selectedInput;
      return { lucidConfig: () => ({}), complete: async () => {
        if (capturedInput !== 'canonical-unspent-input') throw new Error('Builder captured stale wallet');
        return { toCBOR: () => '00', toHash: () => 'heartbeat-hash' };
      } } as never;
    });
    const result = await service.run({
      operationName: 'hostStateHeartbeat', unsignedTx: factory,
      wallet: { mode: 'refresh_from_address', address: 'authority', context: 'heartbeat' },
      validity: { apply: (tx) => tx },
    });
    expect(result.unsignedTxHash).toBe('heartbeat-hash');
    expect(factory).toHaveBeenCalledTimes(1);
  });

  it('does not register state or events for an evaluated candidate rejected by the budget gate', async () => {
    const { service, lucidService, txEventsService, ibcTreePendingUpdatesService } = makeService();
    const completed = { toCBOR: () => 'evaluated-candidate', toHash: () => 'rejected-hash' };
    const builder = { complete: jest.fn().mockResolvedValue(completed), lucidConfig: () => ({ wallet: {} }) } as any;
    const validateCompleted = jest.fn(() => { throw new Error('direct budget exceeded'); });
    await expect(service.run({
      operationName: 'updateCachedClient', unsignedTx: builder,
      wallet: { mode: 'refresh_from_address', address: 'operator', context: 'updateCachedClient' },
      validity: { apply: (tx) => tx }, validateCompleted,
      pendingTreeUpdate: { expectedNewRoot: 'new-root', commit: jest.fn() },
      syntheticEvents: [{ type: 'update_client', attributes: [] }],
    })).rejects.toThrow('direct budget exceeded');
    expect(validateCompleted).toHaveBeenCalledWith(completed);
    expect(txEventsService.register).not.toHaveBeenCalled();
    expect(ibcTreePendingUpdatesService.register).not.toHaveBeenCalled();
    expect(lucidService.endWalletSelectionScope).toHaveBeenCalledTimes(1);
  });

  it('completes tx and registers pending update/events for refresh wallet mode', async () => {
    const {
      service,
      lucidService,
      walletContextService,
      txEventsService,
      ibcTreePendingUpdatesService,
    } = makeService();

    const completedTx = {
      toCBOR: jest.fn().mockReturnValue('84a30081825820deadbeef'),
      toHash: jest.fn().mockReturnValue('txhash-create-client'),
    };

    const complete = jest.fn().mockResolvedValue(completedTx);
    const builderConfig = { wallet: { address: 'old-wallet' } };
    const txBuilder = { complete, lucidConfig: () => builderConfig } as any;

    const pendingTreeUpdate = {
      expectedNewRoot: 'abc123',
      commit: jest.fn(),
    };
    const syntheticEvents = [
      {
        type: 'create_client',
        attributes: [{ key: 'client_id', value: '07-tendermint-0' }],
      },
    ];

    const result = await service.run({
      operationName: 'createClient',
      unsignedTx: txBuilder,
      validity: {
        apply: () => txBuilder,
      },
      wallet: {
        mode: 'refresh_from_address',
        address: 'addr_test1xyz',
        context: 'createClient',
      },
      pendingTreeUpdate,
      syntheticEvents,
    });

    expect(walletContextService.selectWalletFromAddressWithRetry).toHaveBeenCalledWith(
      'addr_test1xyz',
      'createClient',
    );
    expect(lucidService.beginWalletSelectionScope).toHaveBeenCalledTimes(1);
    expect(lucidService.assertWalletSelectionScopeSatisfied).toHaveBeenCalledTimes(1);
    expect(lucidService.endWalletSelectionScope).toHaveBeenCalledTimes(1);
    expect(builderConfig.wallet).toEqual({ address: 'selected-wallet' });
    expect(complete).toHaveBeenCalledWith({
      localUPLCEval: false,
      // Keep normal completion below Hermes's default 10 ADA collateral cap.
      setCollateral: TRANSACTION_SET_COLLATERAL,
    });
    expect(ibcTreePendingUpdatesService.register).toHaveBeenCalledWith(
      'txhash-create-client',
      pendingTreeUpdate,
    );
    expect(txEventsService.register).toHaveBeenCalledWith(
      'txhash-create-client',
      syntheticEvents,
      'abc123',
    );
    expect(result.unsignedTxHash).toBe('txhash-create-client');
    expect(result.unsignedTxCbor).toBe('84a30081825820deadbeef');
    expect(result.unsignedTxBytes).toEqual(new Uint8Array(Buffer.from('84a30081825820deadbeef', 'utf-8')));
  });

  it('runs custom wallet hook and returns extra response fields', async () => {
    const {
      service,
      lucidService,
      walletContextService,
      txEventsService,
      ibcTreePendingUpdatesService,
    } = makeService();

    const customWalletHook = jest.fn().mockImplementation(async () => {
      lucidService.selectWalletFromAddress();
    });
    const txBuilder = {
      lucidConfig: () => ({}),
      complete: jest.fn().mockResolvedValue({
        toCBOR: () => 'deadbeef',
        toHash: () => 'txhash-send-packet',
      }),
    } as any;

    const result = await service.run({
      operationName: 'sendPacket',
      unsignedTx: txBuilder,
      validity: {
        apply: () => txBuilder,
      },
      wallet: {
        mode: 'custom_before_complete',
        run: customWalletHook,
      },
      extraResponseFields: {
        result: 'RESPONSE_RESULT_TYPE_UNSPECIFIED',
      },
    });

    expect(customWalletHook).toHaveBeenCalledTimes(1);
    expect(walletContextService.selectWalletFromAddressWithRetry).not.toHaveBeenCalled();
    expect(ibcTreePendingUpdatesService.register).not.toHaveBeenCalled();
    expect(txEventsService.register).not.toHaveBeenCalled();
    expect(result.extraResponseFields).toEqual({
      result: 'RESPONSE_RESULT_TYPE_UNSPECIFIED',
    });
  });

  it('fails hard when no explicit wallet selection happened before complete', async () => {
    const { service } = makeService();

    const txBuilder = {
      lucidConfig: () => ({}),
      complete: jest.fn(),
    } as any;

    await expect(
      service.run({
        operationName: 'recvPacket',
        unsignedTx: txBuilder,
        validity: {
          apply: () => txBuilder,
        },
        wallet: {
          mode: 'custom_before_complete',
          run: async () => {},
        },
      }),
    ).rejects.toThrow('recvPacket failed: no explicit address-backed wallet context was selected before complete()');
    expect(txBuilder.complete).not.toHaveBeenCalled();
  });

  it('propagates complete() errors after explicit wallet selection', async () => {
    const { service, lucidService } = makeService();

    const expectedError = new Error('completion failed');
    const txBuilder = {
      lucidConfig: () => ({}),
      complete: jest.fn().mockRejectedValue(expectedError),
    } as any;

    await expect(
      service.run({
        operationName: 'recvPacket',
        unsignedTx: txBuilder,
        validity: {
          apply: () => txBuilder,
        },
        wallet: {
          mode: 'custom_before_complete',
          run: async () => {
            lucidService.selectWalletFromAddress();
          },
        },
      }),
    ).rejects.toBe(expectedError);
  });

  it('rebuilds a fresh unsigned tx for retry attempts when configured', async () => {
    const { service, lucidService } = makeService();

    const transientError = new Error('kupmios transport error');
    const completedTx = {
      toCBOR: jest.fn().mockReturnValue('84a30081825820deadbeef'),
      toHash: jest.fn().mockReturnValue('txhash-connection-open-ack'),
    };

    const txBuilderFirst = {
      lucidConfig: () => ({}),
      complete: jest.fn().mockRejectedValue(transientError),
    } as any;
    const txBuilderSecond = {
      lucidConfig: () => ({}),
      complete: jest.fn().mockResolvedValue(completedTx),
    } as any;
    const rebuildUnsignedTx = jest.fn().mockResolvedValue(txBuilderSecond);
    const validityApply = jest.fn().mockImplementation((builder) => builder);

    const result = await service.run({
      operationName: 'connectionOpenAck',
      unsignedTx: txBuilderFirst,
      rebuildUnsignedTx,
      validity: {
        apply: validityApply,
      },
      wallet: {
        mode: 'custom_before_complete',
        run: async () => {
          lucidService.selectWalletFromAddress();
        },
      },
      completeRetry: {
        maxAttempts: 2,
        isRetryable: (error) => error === transientError,
        getDelayMs: () => 0,
      },
    });

    expect(txBuilderFirst.complete).toHaveBeenCalledTimes(1);
    expect(txBuilderSecond.complete).toHaveBeenCalledTimes(1);
    expect(rebuildUnsignedTx).toHaveBeenCalledTimes(1);
    expect(validityApply).toHaveBeenNthCalledWith(1, txBuilderFirst);
    expect(validityApply).toHaveBeenNthCalledWith(2, txBuilderSecond);
    expect(result.unsignedTxHash).toBe('txhash-connection-open-ack');
  });

  it('does not retry a mutable tx builder without a fresh rebuild callback', async () => {
    const { service, lucidService } = makeService();

    const retryableError = new Error('completion timeout');
    const txBuilder = {
      lucidConfig: () => ({}),
      complete: jest.fn().mockRejectedValue(retryableError),
    } as any;
    const onRetry = jest.fn();

    await expect(
      service.run({
        operationName: 'timeoutPacket',
        unsignedTx: txBuilder,
        validity: {
          apply: () => txBuilder,
        },
        wallet: {
          mode: 'custom_before_complete',
          run: async () => {
            lucidService.selectWalletFromAddress();
          },
        },
        completeRetry: {
          maxAttempts: 2,
          isRetryable: () => true,
          getDelayMs: () => 0,
          onRetry,
        },
      }),
    ).rejects.toBe(retryableError);

    expect(txBuilder.complete).toHaveBeenCalledTimes(1);
    expect(onRetry).not.toHaveBeenCalled();
  });

  it('registers the pending tree update from the successful rebuilt attempt', async () => {
    const { service, lucidService, ibcTreePendingUpdatesService } = makeService();

    const transientError = new Error('kupmios timeout');
    const pendingTreeUpdateFirst = {
      expectedNewRoot: 'first-root',
      commit: jest.fn(),
    };
    const pendingTreeUpdateSecond = {
      expectedNewRoot: 'second-root',
      commit: jest.fn(),
    };
    let currentPendingTreeUpdate = pendingTreeUpdateFirst;
    const completedTx = {
      toCBOR: jest.fn().mockReturnValue('84a30081825820feedface'),
      toHash: jest.fn().mockReturnValue('txhash-timeout-packet'),
    };
    const txBuilderFirst = {
      lucidConfig: () => ({}),
      complete: jest.fn().mockRejectedValue(transientError),
    } as any;
    const txBuilderSecond = {
      lucidConfig: () => ({}),
      complete: jest.fn().mockResolvedValue(completedTx),
    } as any;
    const rebuildUnsignedTx = jest.fn().mockImplementation(async () => {
      currentPendingTreeUpdate = pendingTreeUpdateSecond;
      return txBuilderSecond;
    });

    await service.run({
      operationName: 'timeoutPacket',
      unsignedTx: txBuilderFirst,
      rebuildUnsignedTx,
      validity: {
        apply: (builder) => builder,
      },
      wallet: {
        mode: 'custom_before_complete',
        run: async () => {
          lucidService.selectWalletFromAddress();
        },
      },
      completeRetry: {
        maxAttempts: 2,
        isRetryable: (error) => error === transientError,
        getDelayMs: () => 0,
      },
      pendingTreeUpdate: () => currentPendingTreeUpdate,
    });

    expect(rebuildUnsignedTx).toHaveBeenCalledTimes(1);
    expect(ibcTreePendingUpdatesService.register).toHaveBeenCalledWith(
      'txhash-timeout-packet',
      pendingTreeUpdateSecond,
    );
  });

  it.each([
    ['refresh_from_address', false], ['custom_before_complete', false],
    ['refresh_from_address', true], ['custom_before_complete', true],
  ] as const)('releases an abandoned packet lease for an idle-period client update at ledger expiry (%s, staged=%s)', async (mode, staged) => {
    const { service, lucidService, walletContextService } = makeService();
    const spendHash = '11'.repeat(32);
    const collateralHash = '22'.repeat(32);
    const cbor = `84a50081825820${spendHash}000180021a000f4240031903e80d81825820${collateralHash}00a0f5f6`;
    const funding = { txHash: spendHash, outputIndex: 0, address: 'signer', assets: { lovelace: 30_000_000n } };
    const collateral = { ...funding, txHash: collateralHash, assets: { lovelace: 10_000_000n } };
    const unspent = [funding, collateral];
    let selected = unspent;
    let ledgerTime = 100;
    lucidService.getCurrentLedgerTime = jest.fn(async () => ledgerTime);
    lucidService.LucidImporter = { CML };
    lucidService.lucid = {
      wallet: () => ({ getUtxos: async () => selected, address: async () => 'signer' }),
      utxosByOutRef: jest.fn(async (refs: UTxO[]) => unspent.filter((u) => refs.some((r) => r.txHash === u.txHash && r.outputIndex === u.outputIndex))),
    };
    const select = lucidService.selectWalletFromAddress.getMockImplementation();
    lucidService.selectWalletFromAddress.mockImplementation((_address: string, inputs: typeof unspent) => {
      select();
      selected = inputs;
    });
    walletContextService.selectWalletFromAddressWithRetry.mockImplementation(async () => {
      lucidService.selectWalletFromAddress('signer', unspent);
    });
    const wallet = { mode: 'refresh_from_address' as const, address: 'signer', context: 'maintenance' };
    const packetBuilder = {
      chain: jest.fn().mockResolvedValue([[], [], { toCBOR: () => cbor, toHash: () => 'abandoned-packet' }]),
    } as any;
    await service.runChain({
      operationName: 'packetBatch', wallet, reservation: { now: ledgerTime, expiresAt: 1000 },
      build: ({ complete }) => complete({
        operationName: 'packetBatch', unsignedTx: packetBuilder,
        validity: { apply: (tx) => tx },
      }),
    });
    const completed = { toCBOR: () => '00', toHash: () => 'cached-update' };
    const maintenanceBuilder = {
      lucidConfig: () => ({}),
      complete: jest.fn(async () => {
        if (selected.length !== 2) throw new Error('maintenance funding unavailable');
        return completed;
      }),
    } as any;
    const maintenance: Parameters<TxOperationRunnerService['run']>[0] = {
      operationName: 'updateCachedClient',
      wallet: mode === 'refresh_from_address' ? wallet : { mode, run: async () => lucidService.selectWalletFromAddress('signer', unspent) },
      unsignedTx: maintenanceBuilder,
      validity: { apply: (tx) => tx },
    };
    maintenanceBuilder.chain = jest.fn(async () => [[], [], await maintenanceBuilder.complete()]);
    const runMaintenance = () => staged
      ? service.runChain({
          operationName: 'updateClientChain', wallet: maintenance.wallet,
          build: ({ complete }) => complete({
            operationName: 'updateClientStage', unsignedTx: maintenanceBuilder,
            validity: maintenance.validity,
          }),
        }).then((result) => result.links[0])
      : service.run(maintenance);
    const wallClock = jest.spyOn(Date, 'now').mockReturnValue(1_000_000);
    try {
      ledgerTime = 999;
      await expect(runMaintenance()).rejects.toThrow('maintenance funding unavailable');
      // No packet retry or spend occurs between these identical maintenance calls.
      lucidService.getCurrentLedgerTime.mockRejectedValueOnce(new Error('ledger unavailable'));
      const attempts = maintenanceBuilder.complete.mock.calls.length;
      await expect(runMaintenance()).rejects.toThrow('ledger unavailable');
      expect(maintenanceBuilder.complete).toHaveBeenCalledTimes(attempts);
      await expect(runMaintenance()).rejects.toThrow('maintenance funding unavailable');
      ledgerTime = 1000;
      await expect(runMaintenance()).resolves.toMatchObject({ unsignedTxHash: 'cached-update' });
      expect(selected).toEqual(unspent);
      expect(packetBuilder.chain).toHaveBeenCalledTimes(1);
    } finally {
      wallClock.mockRestore();
    }
  });

  it('does not let filtering live reservations mask a missing custom wallet selection', async () => {
    const { service, lucidService } = makeService();
    const funding = { txHash: 'funding', outputIndex: 0 } as UTxO;
    (service as any).inputReservations.reserve('packet', [funding], 1000);
    lucidService.lucid.utxosByOutRef = jest.fn(async () => [funding]);
    const build = jest.fn();
    await expect(service.runChain({
      operationName: 'maintenance', wallet: { mode: 'custom_before_complete', run: async () => {} }, build,
    })).rejects.toThrow('no explicit address-backed wallet context');
    expect(build).not.toHaveBeenCalled();
    expect(lucidService.selectWalletFromAddress).not.toHaveBeenCalled();
  });

  it('offers unreserved script inputs inside the completion lock', async () => {
    const { service, lucidService } = makeService();
    const busy = { txHash: 'busy', outputIndex: 0 } as any;
    const free = { txHash: 'free', outputIndex: 0 } as any;
    (service as any).inputReservations.reserve('outstanding', [busy], 1000);
    lucidService.lucid = {
      utxosByOutRef: jest.fn(async (inputs) => inputs),
      wallet: () => ({ getUtxos: async () => [busy, free], address: async () => 'signer' }),
    } as any;
    await service.runChain({
      operationName: 'selection',
      wallet: { mode: 'custom_before_complete', run: async () => lucidService.selectWalletFromAddress() },
      build: async ({ availableInputs }) => {
        expect(availableInputs([busy, free])).toEqual([free]);
      },
    });
  });

  it.each([true, false])('checks a shared spending and collateral output once, unspent=%s', async (unspent) => {
    const { service, lucidService } = makeService();
    const hash = '11'.repeat(32);
    // Decode both input roles with the native Cardano library. Kupo returns a
    // unique output even when the request contains the same reference twice.
    const cbor = `84a40081825820${hash}000180021a000f42400d81825820${hash}00a0f5f6`;
    const transaction = CML.Transaction.from_cbor_hex(cbor);
    const funding = { txHash: hash, outputIndex: 0, address: 'signer', assets: { lovelace: 30_000_000n } };
    const lookup = jest.fn().mockResolvedValue(unspent ? [funding] : []);
    lucidService.LucidImporter = { CML };
    lucidService.lucid = {
      utxosByOutRef: lookup,
      wallet: () => ({ getUtxos: async () => [funding], address: async () => 'signer' }),
    };
    const builder = {
      chain: jest.fn().mockResolvedValue([[], [], {
        toCBOR: () => cbor,
        toHash: () => CML.hash_transaction(transaction.body()).to_hex(),
      }]),
    } as any;
    const plan: Parameters<TxOperationRunnerService['runChain']>[0] = {
      operationName: 'packetBatch',
      wallet: { mode: 'custom_before_complete' as const, run: async () => lucidService.selectWalletFromAddress() },
      reservation: { now: 100, expiresAt: 1000 },
      build: ({ complete }) => complete({
        operationName: 'packetBatch', unsignedTx: builder, spendingInputs: [funding],
        validity: { apply: (tx) => tx },
      }),
    };
    if (unspent) {
      await expect(service.runChain(plan)).resolves.toBeDefined();
      expect(lookup).toHaveBeenCalledWith([{ txHash: hash, outputIndex: 0 }]);
      await expect(service.runChain({ ...plan, reservation: { now: 200, expiresAt: 1000 } }))
        .rejects.toThrow('Packet inputs are reserved');
      expect(builder.chain).toHaveBeenCalledTimes(1);
    } else {
      await expect(service.runChain(plan)).rejects.toThrow('Packet inputs changed during construction');
    }
  });

  it('holds one completion lock while threading wallet inputs through a transaction chain', async () => {
    const {
      service,
      lucidService,
      walletContextService,
      txEventsService,
      ibcTreePendingUpdatesService,
    } = makeService();
    const firstWalletInputs = [{ txHash: 'wallet-change-1', outputIndex: 0 }];
    const secondWalletInputs = [{ txHash: 'wallet-change-2', outputIndex: 0 }];
    const firstDerived = [{ txHash: 'first', outputIndex: 0 }];
    const secondDerived = [{ txHash: 'second', outputIndex: 0 }];
    const firstCompleted = { toCBOR: () => '01', toHash: () => 'first-hash' };
    const secondCompleted = { toCBOR: () => '02', toHash: () => 'second-hash' };
    const firstBuilder = {
      chain: jest.fn().mockResolvedValue([firstWalletInputs, firstDerived, firstCompleted]),
    } as any;
    const secondBuilder = {
      chain: jest.fn().mockResolvedValue([secondWalletInputs, secondDerived, secondCompleted]),
    } as any;
    const firstPending = { kind: 'tree_neutral' as const, expectedNewRoot: '', commit: jest.fn() };
    const finalPending = { expectedNewRoot: 'final-root', commit: jest.fn() };
    const finalEvents = [{ type: 'update_client', attributes: [] }];

    const result = await service.runChain({
      operationName: 'updateClientChain',
      wallet: {
        mode: 'refresh_from_address',
        address: 'addr_test1chain',
        context: 'updateClientChain',
      },
      build: async ({ complete }) => {
        const first = await complete({
          operationName: 'first',
          unsignedTx: firstBuilder,
          validity: { apply: (builder) => builder },
          pendingTreeUpdate: firstPending,
        });
        expect(first.derivedOutputs).toBe(firstDerived);
        await complete({
          operationName: 'second',
          unsignedTx: secondBuilder,
          validity: { apply: (builder) => builder },
          pendingTreeUpdate: finalPending,
          syntheticEvents: finalEvents,
        });
        return 'built';
      },
    });

    expect(result.value).toBe('built');
    expect(result.links.map((link) => link.unsignedTxHash)).toEqual(['first-hash', 'second-hash']);
    expect(firstBuilder.chain).toHaveBeenCalledWith({
      localUPLCEval: false,
      setCollateral: TRANSACTION_SET_COLLATERAL,
    });
    expect(secondBuilder.chain).toHaveBeenCalledWith({
      localUPLCEval: false,
      setCollateral: TRANSACTION_SET_COLLATERAL,
      presetWalletInputs: firstWalletInputs,
    });
    expect(walletContextService.selectWalletFromAddressWithRetry).toHaveBeenCalledTimes(1);
    expect(lucidService.beginWalletSelectionScope).toHaveBeenCalledTimes(1);
    expect(lucidService.endWalletSelectionScope).toHaveBeenCalledTimes(1);
    expect(lucidService.selectWalletFromAddress).toHaveBeenCalledWith('addr_test1chain', firstWalletInputs);
    expect(ibcTreePendingUpdatesService.register.mock.calls).toEqual([
      ['first-hash', firstPending],
      ['second-hash', finalPending],
    ]);
    expect(txEventsService.register).toHaveBeenCalledWith('second-hash', finalEvents, 'final-root');
  });

  it('collects signer funding for self-funded stages from the current dependency wallet', async () => {
    const { service, lucidService } = makeService();
    const tokenInput = { txHash: 'token', outputIndex: 0, assets: { lovelace: 20_000_000n, token: 1n } };
    const funding = { txHash: 'funding', outputIndex: 0, assets: { lovelace: 20_000_000n } };
    const change = { txHash: 'stage-one', outputIndex: 1, assets: { lovelace: 19_000_000n } };
    const getUtxos = jest.fn().mockResolvedValue([tokenInput, funding]);
    lucidService.lucid = { wallet: () => ({ getUtxos }) };
    const first = {
      collectFrom: jest.fn(),
      chain: jest.fn().mockResolvedValue([[change], [], { toCBOR: () => '01', toHash: () => 'stage-one' }]),
    } as any;
    const second = {
      collectFrom: jest.fn(),
      chain: jest.fn().mockResolvedValue([[], [], { toCBOR: () => '02', toHash: () => 'stage-two' }]),
    } as any;
    await service.runChain({
      operationName: 'selfFundedSessions',
      wallet: { mode: 'refresh_from_address', address: 'signer', context: 'test' },
      build: async ({ complete }) => {
        for (const unsignedTx of [first, second]) {
          await complete({ operationName: 'stage', requireWalletInput: true, unsignedTx,
            validity: { apply: (builder) => builder } });
        }
      },
    });
    expect(first.collectFrom).toHaveBeenCalledWith([funding]);
    expect(second.collectFrom).toHaveBeenCalledWith([change]);
    expect(getUtxos).toHaveBeenCalledTimes(1);
    expect(second.chain).toHaveBeenCalledWith(expect.objectContaining({ presetWalletInputs: [change] }));
  });

  it('refuses a self-funded stage when the signer has no ordinary input', async () => {
    const { service, lucidService, ibcTreePendingUpdatesService } = makeService();
    lucidService.lucid = { wallet: () => ({ getUtxos: async () => [] }) };
    const builder = { collectFrom: jest.fn(), chain: jest.fn() } as any;
    await expect(service.runChain({
      operationName: 'selfFundedSession',
      wallet: { mode: 'refresh_from_address', address: 'signer', context: 'test' },
      build: async ({ complete }) => complete({ operationName: 'finalize', requireWalletInput: true,
        unsignedTx: builder, validity: { apply: (tx) => tx } }),
    })).rejects.toThrow('requires an ordinary signer wallet input');
    expect(builder.chain).not.toHaveBeenCalled();
    expect(ibcTreePendingUpdatesService.register).not.toHaveBeenCalled();
  });

  it('does not register partial chain metadata when a later link fails', async () => {
    const { service, lucidService, ibcTreePendingUpdatesService } = makeService();
    const firstBuilder = {
      chain: jest.fn().mockResolvedValue([
        [],
        [],
        { toCBOR: () => '01', toHash: () => 'first-hash' },
      ]),
    } as any;
    const failure = new Error('second chain link failed');
    const secondBuilder = { chain: jest.fn().mockRejectedValue(failure) } as any;

    await expect(
      service.runChain({
        operationName: 'failedChain',
        wallet: {
          mode: 'custom_before_complete',
          run: async () => lucidService.selectWalletFromAddress(),
        },
        build: async ({ complete }) => {
          await complete({
            operationName: 'first',
            unsignedTx: firstBuilder,
            validity: { apply: (builder) => builder },
            pendingTreeUpdate: { kind: 'tree_neutral', expectedNewRoot: '', commit: jest.fn() },
          });
          await complete({
            operationName: 'second',
            unsignedTx: secondBuilder,
            validity: { apply: (builder) => builder },
          });
        },
      }),
    ).rejects.toBe(failure);

    expect(ibcTreePendingUpdatesService.register).not.toHaveBeenCalled();
    expect(lucidService.endWalletSelectionScope).toHaveBeenCalledTimes(1);
  });
});
