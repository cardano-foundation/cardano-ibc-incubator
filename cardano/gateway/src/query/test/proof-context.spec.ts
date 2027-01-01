import * as stabilityEvidence from '../services/stability-evidence';
import { Logger } from '@nestjs/common';
import { StaleImplementationRegistryError } from '@cardano-ibc/tx-builder-runtime/migrationRuntime';
import { GrpcFailedPreconditionException } from '../../exception/grpc_exceptions';
import { ICS23MerkleTree } from '../../shared/helpers/ics23-merkle-tree';
import { ibcTreeCacheIdForRoot } from '../../shared/services/ibc-tree-cache.service';
import { assertProofContextHostState, resolveProofContextForQuery, resolveProofHeightForCurrentRoot } from '../services/proof-context';
import {
  IbcTreeStateStore,
  StaleIbcTreeStateError,
  type IbcTreeStateSnapshot,
} from '../../shared/helpers/ibc-state-root';
import * as settledHeight from '../services/settled-proof-height';
import { createTestTreeContext } from '../../shared/testing/ibc-tree-test-store';

function makeTree(seed: string): ICS23MerkleTree {
  const tree = new ICS23MerkleTree();
  tree.set(`clients/${seed}/clientState`, Buffer.from(seed, 'utf8'));
  return tree;
}

function makeDeps(tree: ICS23MerkleTree, cached?: { tree: ICS23MerkleTree; root: string }) {
  const root = tree.getRoot();
  const logger = {
    log: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  } as unknown as Logger;

  const lucidService = {
    findUtxoAtHostStateNFT: jest.fn().mockResolvedValue({
      txHash: 'live-host-state',
      outputIndex: 0,
      datum: 'live-datum',
    }),
    decodeDatum: jest.fn().mockResolvedValue({
      state: {
        ibc_state_root: root,
      },
    }),
  };

  const historyService = {
    findBlockByHeight: jest.fn().mockImplementation(async (height: bigint) => ({
      height: Number(height),
      hash: `anchor-${height}`,
    })),
    rebuildIbcStateTreeAtBlock: jest.fn(async () => ({
      tree: tree.clone(),
      root,
      hostState: { txHash: 'historical-host-state', outputIndex: 0 },
    })),
    findHostStateUtxoAtOrBeforeBlockNo: jest.fn().mockImplementation(async (height: bigint) => ({
      txHash: height === 200n ? 'live-host-state' : 'historical-host-state',
      outputIndex: 0,
      blockNo: Number(height),
      datum: height === 200n ? 'live-datum' : 'historical-datum',
    })),
  };

  const ibcTreeCacheService = {
    saveAliases: jest.fn(async () => ({ root })),
    load: jest.fn().mockResolvedValue(cached ?? null),
  };
  const ibcTreeStore = {
    getAlignedSnapshot: jest.fn(
      async (): Promise<IbcTreeStateSnapshot> => ({
        version: 1,
        root,
        tree: tree.clone(),
        hostState: { txHash: 'live-host-state', outputIndex: 0 },
      }),
    ),
  };

  return {
    logger,
    lucidService: lucidService as any,
    historyService: historyService as any,
    ibcTreeCacheService: ibcTreeCacheService as any,
    ibcTreeStore: ibcTreeStore as unknown as IbcTreeStateStore,
    mocks: {
      lucidService,
      ibcTreeStore,
      historyService,
      ibcTreeCacheService,
    },
  };
}

describe('proof-context stability acceptance', () => {
  it.each(['none', 'anchor', 'descendant'])('loads accepted evidence once and checks for rollback before returning (rollback=%s)', async (rollback) => {
    const deps = makeDeps(makeTree('ready'));
    deps.historyService.findLatestBlock = jest.fn().mockResolvedValue({ height: 224 });
    const evidence = jest.spyOn(stabilityEvidence, 'loadStakeWeightedStabilityEvidenceByHeight')
      .mockResolvedValue({ anchorHeight: 200n, anchorBlock: { hash: 'anchor-200' }, descendantBlocks: [{ height: 224, hash: 'anchor-224' }] } as never);
    if (rollback !== 'none') {
      deps.mocks.historyService.findHostStateUtxoAtOrBeforeBlockNo.mockImplementationOnce(async () => {
        deps.mocks.historyService.findBlockByHeight.mockImplementation(async (height: bigint) => ({
          height: Number(height),
          hash: height === (rollback === 'anchor' ? 200n : 224n) ? 'replacement' : `anchor-${height}`,
        }));
        return { txHash: 'live-host-state', outputIndex: 0, blockNo: 200, datum: 'live-datum' };
      });
    }
    try {
      const result = resolveProofHeightForCurrentRoot({
        ...deps,
        context: 'health/ready',
        liveHostState: { txHash: 'live-host-state', outputIndex: 0 },
        maxAttempts: 1,
      });
      if (rollback !== 'none') await expect(result).rejects.toThrow('Canonical');
      else await expect(result).resolves.toBe(200n);
      expect(deps.mocks.lucidService.findUtxoAtHostStateNFT).not.toHaveBeenCalled();
      expect(evidence).toHaveBeenCalledTimes(1);
      expect(deps.mocks.historyService.findBlockByHeight).toHaveBeenCalledWith(200n);
    } finally {
      evidence.mockRestore();
    }
  });

  it('does not advertise a live HostState tx height when the root was not accepted by stability policy', async () => {
    const logger = {
      debug: jest.fn(),
      warn: jest.fn(),
    } as unknown as Logger;
    const findUtxoAtHostStateNFT = jest.fn().mockResolvedValue({
      txHash: 'live-host-state-tx',
      outputIndex: 0,
    });

    await expect(
      resolveProofHeightForCurrentRoot({
        logger,
        lucidService: {
          findUtxoAtHostStateNFT,
        } as any,
        historyService: {
          findTransactionEvidenceByHash: jest.fn().mockResolvedValue({
            txHash: 'live-host-state-tx',
            blockNo: 1228,
          }),
          findTxByHash: jest.fn(),
          findBlockByHeight: jest.fn().mockResolvedValue({
            height: 1228,
            hash: 'anchor-hash',
            prevHash: 'prev-hash',
            slotNo: 1228n,
            epochNo: 0,
            timestampUnixNs: 1228n,
            slotLeader: 'pool1',
          }),
          findDescendantBlocks: jest.fn().mockResolvedValue([]),
          findEpochContextAtBlock: jest
            .fn()
            .mockRejectedValue(new Error('Failed to acquire requested point. Target point is too old.')),
          findLatestBlock: jest.fn().mockResolvedValue({
            height: 2000,
            hash: 'latest-hash',
            prevHash: 'prev-hash',
            slotNo: 2000n,
            epochNo: 1,
            timestampUnixNs: 2000n,
            slotLeader: 'pool1',
          }),
        } as any,
        context: 'queryChannel',
        maxAttempts: 1,
        delayMs: 0,
      }),
    ).rejects.toThrow(/stability|accepted/i);
    expect(findUtxoAtHostStateNFT).toHaveBeenCalledWith(0n);
  });
});

describe('resolveProofContextForQuery', () => {
  beforeEach(() => {
    jest.spyOn(settledHeight, 'latestPacketProofAnchor').mockResolvedValue({ proofHeight: 200n, anchorBlockHash: 'anchor-200', lastDescendant: { height: 224, hash: 'anchor-224' } });
    jest
      .spyOn(stabilityEvidence, 'loadStakeWeightedStabilityEvidenceByHeight')
      .mockImplementation(
        async ({ height }) => ({ anchorHeight: height, anchorBlock: { hash: `anchor-${height}` } }) as never,
      );
  });
  afterEach(() => jest.restoreAllMocks());

  it('reports a stale implementation registry as an actionable RPC precondition failure', async () => {
    const deps = makeDeps(makeTree('stale'));
    deps.mocks.ibcTreeStore.getAlignedSnapshot.mockRejectedValue(new StaleImplementationRegistryError());
    await expect(resolveProofContextForQuery({ ...deps, context: 'packet-list' })).rejects.toThrow(
      GrpcFailedPreconditionException,
    );
    expect(deps.mocks.historyService.findHostStateUtxoAtOrBeforeBlockNo).not.toHaveBeenCalled();
  });
  const historical = (deps: ReturnType<typeof makeDeps>) =>
    resolveProofContextForQuery({
      ...deps,
      context: 'test',
      requestedHeight: 123n,
      maxAttempts: 1,
      delayMs: 0,
    });

  it.each(['Registry predates the installed implementation manifest', 'Stale implementation manifest', 'Current root is not yet accepted'])(
    'serves an independently accepted historical anchor while the live path rejects: %s',
    async (reason) => {
      const tree = makeTree('before-migration');
      const deps = makeDeps(tree);
      deps.mocks.lucidService.findUtxoAtHostStateNFT.mockRejectedValue(new Error(reason));
      deps.mocks.ibcTreeStore.getAlignedSnapshot.mockRejectedValue(new Error(reason));
      const acceptance = jest
        .spyOn(stabilityEvidence, 'loadStakeWeightedStabilityEvidenceByHeight')
        .mockResolvedValue({ anchorHeight: 123n, anchorBlock: { hash: 'anchor-123' } } as never);
      try {
        const context = await resolveProofContextForQuery({
          ...deps,
          context: 'historical-settlement',
          requestedHeight: 123n,
          maxAttempts: 1,
          delayMs: 0,
        });
        expect(acceptance).toHaveBeenCalledWith(expect.objectContaining({ height: 123n }));
        expect(context.tree.verifyProof(context.tree.generateProof('clients/before-migration/clientState'))).toBe(true);
        expect(context.proofHeight).toBe(123n);
        expect(deps.mocks.lucidService.findUtxoAtHostStateNFT).not.toHaveBeenCalled();
        expect(deps.mocks.ibcTreeStore.getAlignedSnapshot).not.toHaveBeenCalled();
      } finally {
        acceptance.mockRestore();
      }
    },
  );

  it('rejects an unstable historical anchor before loading a cached proof even when current state is unavailable', async () => {
    const tree = makeTree('old');
    const deps = makeDeps(tree, { tree, root: tree.getRoot() });
    deps.mocks.lucidService.findUtxoAtHostStateNFT.mockRejectedValue(new Error('Registry predates the installed implementation manifest'));
    const acceptance = jest
      .spyOn(stabilityEvidence, 'loadStakeWeightedStabilityEvidenceByHeight')
      .mockRejectedValue(new Error('stability thresholds not met at requested height'));
    try {
      await expect(
        resolveProofContextForQuery({
          ...deps,
          context: 'historical-settlement',
          requestedHeight: 123n,
          maxAttempts: 1,
          delayMs: 0,
        }),
      ).rejects.toThrow('stability thresholds not met');
      expect(deps.mocks.ibcTreeCacheService.load).not.toHaveBeenCalled();
      expect(deps.mocks.historyService.findHostStateUtxoAtOrBeforeBlockNo).not.toHaveBeenCalled();
    } finally {
      acceptance.mockRestore();
    }
  });

  it('proves an unchanged HostState root at a later stable anchor', async () => {
    const tree = makeTree('old');
    const deps = makeDeps(tree, { tree, root: tree.getRoot() });
    deps.mocks.historyService.findHostStateUtxoAtOrBeforeBlockNo.mockResolvedValue({
      txHash: 'older-host',
      outputIndex: 0,
      blockNo: 122,
      datum: 'older-datum',
    });
    const acceptance = jest
      .spyOn(stabilityEvidence, 'loadStakeWeightedStabilityEvidenceByHeight')
      .mockResolvedValue({ anchorHeight: 123n, anchorBlock: { hash: 'anchor-123' } } as never);
    try {
      await expect(
        resolveProofContextForQuery({
          ...deps,
          context: 'historical-settlement',
          requestedHeight: 123n,
          maxAttempts: 1,
          delayMs: 0,
        }),
      ).resolves.toMatchObject({ proofHeight: 123n, anchorBlockHash: 'anchor-123' });
      expect(deps.mocks.ibcTreeCacheService.load).toHaveBeenCalled();
    } finally {
      acceptance.mockRestore();
    }
  });

  it('rejects a warm historical cache when its accepted anchor is rolled back during the query', async () => {
    const tree = makeTree('old');
    const deps = makeDeps(tree, { tree, root: tree.getRoot() });
    deps.mocks.historyService.findBlockByHeight.mockResolvedValue({ height: 123, hash: 'replacement-anchor' });
    const acceptance = jest
      .spyOn(stabilityEvidence, 'loadStakeWeightedStabilityEvidenceByHeight')
      .mockResolvedValue({ anchorHeight: 123n, anchorBlock: { hash: 'anchor-123' } } as never);
    try {
      await expect(
        resolveProofContextForQuery({
          ...deps,
          context: 'historical-settlement',
          requestedHeight: 123n,
          maxAttempts: 1,
          delayMs: 0,
        }),
      ).rejects.toThrow('Canonical anchor changed');
      expect(deps.mocks.historyService.rebuildIbcStateTreeAtBlock).not.toHaveBeenCalled();
    } finally {
      acceptance.mockRestore();
    }
  });

  it('reconstructs a missing snapshot, serves a valid proof and caches only historical aliases', async () => {
    const tree = makeTree('old');
    const deps = makeDeps(tree);
    const context = await historical(deps);
    expect(context.tree.verifyProof(context.tree.generateProof('clients/old/clientState'))).toBe(true);
    expect(context.root).toBe(tree.getRoot());
    expect(deps.mocks.ibcTreeStore.getAlignedSnapshot).not.toHaveBeenCalled();
    expect(deps.mocks.ibcTreeCacheService.saveAliases).toHaveBeenCalledWith(
      expect.anything(),
      [ibcTreeCacheIdForRoot(tree.getRoot()), 'host-state:historical-host-state#0'],
      { txHash: 'historical-host-state', outputIndex: 0 },
    );
    deps.mocks.ibcTreeCacheService.load.mockResolvedValue({ tree: context.tree, root: context.root });
    await historical(deps);
    expect(deps.mocks.historyService.rebuildIbcStateTreeAtBlock).toHaveBeenCalledTimes(1);
  });

  it.each([true, false])('reuses construction evidence but refreshes HostState before serving (cached=%s)', async (warm) => {
    const tree = makeTree('fixed-height');
    const deps = makeDeps(tree, warm ? { tree, root: tree.getRoot() } : undefined);
    const context = await historical(deps);
    const constructionReads = warm ? 1 : 2;
    expect(deps.mocks.historyService.findHostStateUtxoAtOrBeforeBlockNo).toHaveBeenCalledTimes(constructionReads);
    expect(deps.mocks.historyService.findHostStateUtxoAtOrBeforeBlockNo).toHaveBeenCalledWith(123n);
    const proof = context.tree.generateProof('clients/fixed-height/clientState');
    expect(proof).toEqual(tree.generateProof('clients/fixed-height/clientState'));
    await assertProofContextHostState(context, deps.historyService, deps.lucidService);
    expect(deps.mocks.historyService.findHostStateUtxoAtOrBeforeBlockNo).toHaveBeenCalledTimes(constructionReads + 1);
    expect(deps.mocks.historyService.findBlockByHeight.mock.calls.at(-1)).toEqual([123n]);
  });

  it.each(['output', 'root', 'anchor', 'missing-datum'])('rejects changed %s evidence at the final check', async (change) => {
    const tree = makeTree('fixed-height');
    const deps = makeDeps(tree, { tree, root: tree.getRoot() });
    const context = await historical(deps);
    if (change === 'output')
      deps.mocks.historyService.findHostStateUtxoAtOrBeforeBlockNo.mockResolvedValue({
        txHash: 'replacement', outputIndex: 1, datum: 'same-root',
      });
    if (change === 'root')
      deps.mocks.lucidService.decodeDatum.mockResolvedValue({ state: { ibc_state_root: makeTree('changed').getRoot() } });
    if (change === 'anchor')
      deps.mocks.historyService.findBlockByHeight.mockResolvedValue({ height: 123, hash: 'replacement' });
    if (change === 'missing-datum')
      deps.mocks.historyService.findHostStateUtxoAtOrBeforeBlockNo.mockResolvedValue({
        txHash: 'historical-host-state', outputIndex: 0,
      });
    await expect(assertProofContextHostState(context, deps.historyService, deps.lucidService)).rejects.toThrow();
  });

  it('does not reuse HostState across separate queries at the same height', async () => {
    const tree = makeTree('fixed-height');
    const deps = makeDeps(tree, { tree, root: tree.getRoot() });
    await historical(deps);
    deps.mocks.historyService.findHostStateUtxoAtOrBeforeBlockNo.mockRejectedValue(new Error('history unavailable'));
    await expect(historical(deps)).rejects.toThrow('history unavailable');
    expect(deps.mocks.historyService.findHostStateUtxoAtOrBeforeBlockNo).toHaveBeenCalledTimes(2);
  });

  it('fails on incomplete history without caching or using the current tree', async () => {
    const deps = makeDeps(makeTree('old'));
    deps.mocks.historyService.rebuildIbcStateTreeAtBlock.mockRejectedValue(new Error('required history is missing'));
    await expect(historical(deps)).rejects.toThrow('required history is missing');
    expect(deps.mocks.ibcTreeCacheService.saveAliases).not.toHaveBeenCalled();
    expect(deps.mocks.ibcTreeStore.getAlignedSnapshot).not.toHaveBeenCalled();
  });

  it('rejects a reconstructed tree whose contents disagree with the claimed root', async () => {
    const deps = makeDeps(makeTree('old'));
    deps.mocks.historyService.rebuildIbcStateTreeAtBlock.mockResolvedValue({
      root: makeTree('old').getRoot(),
      tree: makeTree('wrong'),
      hostState: { txHash: 'historical-host-state', outputIndex: 0 },
    });
    await expect(historical(deps)).rejects.toThrow('Reconstructed IBC tree does not match');
    expect(deps.mocks.ibcTreeCacheService.saveAliases).not.toHaveBeenCalled();
  });

  it('rejects rollback of the historical HostState before caching the rebuilt tree', async () => {
    const tree = makeTree('old');
    const deps = makeDeps(tree);
    deps.mocks.historyService.rebuildIbcStateTreeAtBlock.mockImplementation(async () => {
      deps.mocks.historyService.findHostStateUtxoAtOrBeforeBlockNo.mockResolvedValue({
        txHash: 'replacement',
        outputIndex: 0,
        datum: 'same-root',
      });
      return { root: tree.getRoot(), tree, hostState: { txHash: 'historical-host-state', outputIndex: 0 } };
    });
    await expect(historical(deps)).rejects.toThrow(StaleIbcTreeStateError);
    expect(deps.mocks.ibcTreeCacheService.saveAliases).not.toHaveBeenCalled();
  });

  it('can serve the authenticated proof if saving its disposable snapshot fails', async () => {
    const tree = makeTree('old');
    const deps = makeDeps(tree);
    deps.mocks.ibcTreeCacheService.saveAliases.mockRejectedValue(new Error('cache unavailable'));
    expect((await historical(deps)).root).toBe(tree.getRoot());
    expect(deps.logger.warn).toHaveBeenCalled();
  });

  it('loads an exact-height proof tree by the historical HostState root', async () => {
    const tree = makeTree('client-0');
    const root = tree.getRoot();
    const deps = makeDeps(tree, { tree, root });
    deps.mocks.ibcTreeStore.getAlignedSnapshot.mockRejectedValue(new Error('latest tree rebuild unavailable'));

    const context = await resolveProofContextForQuery({
      ...deps,
      context: 'test',
      requestedHeight: 123n,
      maxAttempts: 1,
      delayMs: 0,
    });

    expect(context).toMatchObject({
      historical: true,
      proofHeight: 123n,
      root,
    });
    expect(deps.mocks.ibcTreeCacheService.load).toHaveBeenCalledWith(ibcTreeCacheIdForRoot(root));
    expect(deps.mocks.ibcTreeStore.getAlignedSnapshot).not.toHaveBeenCalled();
    expect(context.tree).not.toBe(tree);
  });

  it('rebuilds when a height alias belongs to another historical root', async () => {
    const expectedTree = makeTree('client-0');
    const cachedTree = makeTree('client-1');
    const deps = makeDeps(expectedTree, {
      tree: cachedTree,
      root: cachedTree.getRoot(),
    });

    const context = await resolveProofContextForQuery({
      ...deps,
      context: 'test',
      requestedHeight: 123n,
      maxAttempts: 1,
      delayMs: 0,
    });
    expect(context.root).toBe(expectedTree.getRoot());
    expect(deps.mocks.historyService.rebuildIbcStateTreeAtBlock).toHaveBeenCalledTimes(1);
  });

  it('keeps the captured tree and height together when a newer snapshot is published while stability acceptance waits', async () => {
    const firstTree = makeTree('first');
    const laterTree = makeTree('later');
    const deps = makeDeps(firstTree);
    const treeContext = createTestTreeContext();
    const firstRef = { txHash: 'aa'.repeat(32), outputIndex: 0 };
    await treeContext.restore(firstTree, firstRef);
    const capture = jest.spyOn(treeContext.store, 'getAlignedSnapshot');
    deps.mocks.historyService.findHostStateUtxoAtOrBeforeBlockNo.mockResolvedValue({
      ...firstRef,
      datum: 'first-datum',
    });
    let releaseAcceptance!: () => void;
    let markWaiting!: () => void;
    const waiting = new Promise<void>((resolve) => {
      markWaiting = resolve;
    });
    jest.spyOn(settledHeight, 'latestPacketProofAnchor').mockImplementationOnce(async () => {
      markWaiting();
      await new Promise<void>((resolve) => {
        releaseAcceptance = resolve;
      });
      return { proofHeight: 200n, anchorBlockHash: 'anchor-200', lastDescendant: { height: 224, hash: 'anchor-224' } };
    });

    const pending = resolveProofContextForQuery({
      ...deps,
      ibcTreeStore: treeContext.store,
      context: 'test',
      maxAttempts: 1,
      delayMs: 0,
    });
    await waiting;
    await treeContext.restore(laterTree, { txHash: 'bb'.repeat(32), outputIndex: 1 });
    releaseAcceptance();

    const context = await pending;
    expect(context.proofHeight).toBe(200n);
    expect(context.root).toBe(firstTree.getRoot());
    expect(context.hostState).toEqual(firstRef);
    expect(context.tree.getRoot()).toBe(firstTree.getRoot());
    expect(context.tree.generateProof('clients/first/clientState').value).toEqual(Buffer.from('first'));
    expect(context.tree).not.toBe(firstTree);
    expect(treeContext.store.getSnapshot().root).toBe(laterTree.getRoot());
    expect(capture).toHaveBeenCalledTimes(1);
    expect(deps.mocks.lucidService.findUtxoAtHostStateNFT).not.toHaveBeenCalled();
  });

  it('rejects a different HostState output at the accepted height even when a heartbeat leaves the root unchanged', async () => {
    const deps = makeDeps(makeTree('first'));
    deps.mocks.historyService.findHostStateUtxoAtOrBeforeBlockNo
      .mockResolvedValueOnce({ txHash: 'live-host-state', outputIndex: 0, datum: 'first-datum' })
      .mockResolvedValueOnce({ txHash: 'heartbeat', outputIndex: 1, datum: 'same-root-datum' });

    await expect(
      resolveProofContextForQuery({
        ...deps,
        context: 'test',
        maxAttempts: 1,
        delayMs: 0,
      }),
    ).rejects.toThrow(StaleIbcTreeStateError);
  });

  it('proves the captured HostState at a later settled height without requiring a new HostState output', async () => {
    const tree = makeTree('first');
    const deps = makeDeps(tree);
    deps.mocks.historyService.findBlockByHeight.mockImplementation(async (height: bigint) => ({ height: Number(height), hash: `anchor-${height}` }));
    const evidence = jest
      .spyOn(stabilityEvidence, 'loadStakeWeightedStabilityEvidenceByHeight')
      .mockResolvedValue({ anchorHeight: 200n, anchorBlock: { hash: 'anchor-200' } } as never);
    const acceptance = jest.spyOn(settledHeight, 'latestPacketProofAnchor').mockResolvedValue({ proofHeight: 200n, anchorBlockHash: 'anchor-200', lastDescendant: { height: 224, hash: 'anchor-224' } });
    try {
      const context = await resolveProofContextForQuery({
        ...deps,
        context: 'test',
        maxAttempts: 1,
        delayMs: 0,
      });
      expect(deps.mocks.historyService.findHostStateUtxoAtOrBeforeBlockNo).toHaveBeenCalledWith(200n);
      expect(context.tree.getRoot()).toBe(tree.getRoot());
      expect(context.proofHeight).toBe(200n);
      expect(context.anchorBlockHash).toBe('anchor-200');
      expect(deps.mocks.lucidService.findUtxoAtHostStateNFT).not.toHaveBeenCalled();
    } finally {
      acceptance.mockRestore();
      evidence.mockRestore();
    }
  });

  it('rejects an accepted HostState datum whose root differs from the captured tree', async () => {
    const deps = makeDeps(makeTree('first'));
    deps.mocks.lucidService.decodeDatum.mockResolvedValue({ state: { ibc_state_root: makeTree('other').getRoot() } });
    await expect(
      resolveProofContextForQuery({
        ...deps,
        context: 'test',
        maxAttempts: 1,
        delayMs: 0,
      }),
    ).rejects.toThrow(/does not match the captured tree/);
  });
});
