import { assert, assertEquals, assertRejects } from "@std/assert";
import {
  Constr,
  credentialToAddress,
  Data,
  fromText,
  getAddressDetails,
  toText,
  validatorToRewardAddress,
} from "@lucid-evolution/lucid";
import { deploymentScenario } from "./testing/shutdown-model.ts";
import {
  authorizeMigration,
  nextMigrationStep,
  prepareMigration,
} from "./migration.ts";
import { readRegistry } from "./migration-transactions.ts";
import {
  publishMigration,
  verifyAndInstallMigration,
} from "./migration-operations.ts";
import {
  type CacheLeaf,
  cacheLeafData,
  cacheRecord,
  compactStateSiblings,
  decodeCachedUpdate,
  encodeValidatorCache,
  prepareCachedHeader,
  readValidatorCache,
  validatorCacheToken,
} from "./tendermint-cache.ts";
import {
  HostStateDatum,
  ModuleRegistration,
} from "../types/plutus/HostState.ts";
import { HostStateRedeemer } from "../types/plutus/HostStateRedeemer.ts";
import {
  ConsensusHistoryCommitment,
  recordFromConstr,
} from "./consensus_history_commitment.ts";
import { serialisePlutusData } from "./plutus_serialise.ts";
import adjacent from "../scripts/fixtures/tendermint-adjacent.json" with {
  type: "json",
};

const record = (...fields: Data[]) => new Constr(0, fields);
const encode = (data: Data) => Data.to(data);

async function migratePopulatedClient(stakedCache: boolean) {
  const legacy = Data.from(adjacent.spend_client_redeemer_cbor) as Constr<
    Data
  >;
  const header = (legacy.fields[0] as Constr<Data>).fields[0] as Constr<Data>;
  const signed = header.fields[0] as Constr<Data>;
  const tm = signed.fields[0] as Constr<Data>;
  const validators = (header.fields[1] as Constr<Data>).fields[0] as Constr<
    Data
  >[];
  const leaves: CacheLeaf[] = validators.map((v, index) => ({
    index,
    pubkey: v.fields[1] as string,
    power: v.fields[2] as bigint,
  }));
  assertEquals(cacheRecord(leaves).root, tm.fields[7]);
  const f = await deploymentScenario({
    now: adjacent.recommended_emulator_time_ms,
  });
  const { lucid, emulator, deployment, tree } = f;
  emulator.evaluateTx = () => {
    throw new Error("Actual compiled evaluation is required");
  };
  try {
    // This helper submits client/cache minting, connection init/ack and channel
    // init. No protocol UTxO is inserted into the emulator ledger by this test.
    await f.createChannel(2, true, {
      chainId: toText(tm.fields[1] as string),
      timestamp: BigInt(adjacent.trusted_timestamp_override_ns),
      nextValidatorsHash: tm.fields[7] as string,
      cacheLeaves: leaves,
      cacheAddress: stakedCache
        ? credentialToAddress("Custom", {
          type: "Script",
          hash: deployment.cachedTendermint!.validators.cacheSpend.scriptHash,
        }, { type: "Key", hash: "cd".repeat(28) })
        : undefined,
    });
    const hostUnit = deployment.hostStateNFT!.policyId +
      deployment.hostStateNFT!.name;
    const host = Data.from(
      (await lucid.utxoByUnit(hostUnit)).datum!,
      HostStateDatum,
    );
    assertEquals([
      host.state.next_client_sequence,
      host.state.next_connection_sequence,
      host.state.next_channel_sequence,
    ], [1n, 1n, 1n]);
    const clientToken = await f.token(
      "ibc_client",
      0n,
      deployment.validators.mintClientStt.scriptHash,
    );
    const clientUnit = clientToken.policy_id + clientToken.name;
    const cachePolicy =
      deployment.cachedTendermint!.validators.cacheMint.scriptHash;
    const cacheToken = validatorCacheToken({
      policyId: clientToken.policy_id,
      name: clientToken.name,
    }, cachePolicy);
    const cacheUnit = cacheToken.policyId + cacheToken.name;
    const beforeCache = await lucid.utxoByUnit(cacheUnit);
    const cache = readValidatorCache(
      beforeCache,
      { policyId: clientToken.policy_id, name: clientToken.name },
      cachePolicy,
      deployment.validators.spendClient.address,
    );
    assertEquals(cache.records, [cacheRecord(leaves)]);
    const originals = await Promise.all([
      ["ibc_client", deployment.validators.mintClientStt.scriptHash],
      ["connection", deployment.validators.mintConnectionStt.scriptHash],
      ["channel", deployment.validators.mintChannelStt.scriptHash],
    ].map(async ([prefix, policy]) => {
      const token = await f.token(prefix, 0n, policy);
      const unit = token.policy_id + token.name;
      return { unit, utxo: await lucid.utxoByUnit(unit) };
    }));
    await f.useRegistryReference(false);
    const timing = () => ({
      validFrom: emulator.now(),
      validTo: emulator.now() + 10_000,
    });
    const artifact = await prepareMigration(lucid, deployment);
    await publishMigration(
      lucid,
      deployment,
      artifact,
      async (request) => {
        const anchor = "build" in request && request.anchor
          ? (await lucid.utxosByOutRef([request.anchor]))[0]
          : undefined;
        const signed = "build" in request
          ? await request.build(anchor)
          : request;
        const hash = await signed.submit();
        lucid.clearUTxOOverride();
        return hash;
      },
      () => Promise.resolve(timing()),
      () => {},
    );
    const approved = await authorizeMigration(lucid, deployment, artifact, {
      ...timing(),
      expiresAt: BigInt(emulator.now() + 3 * 86_400_000),
    }, [getAddressDetails(f.address).paymentCredential!.hash]);
    await f.submit(approved.tx, "authorize migration");
    emulator.awaitSlot(86_500);
    if (stakedCache) {
      const entry =
        emulator.ledger[beforeCache.txHash + beforeCache.outputIndex];
      const registryUnit = deployment.migration!.registryUnit;
      const expectBeforeBeginFailure = async (message?: string) => {
        lucid.clearUTxOOverride();
        await assertRejects(
          () => nextMigrationStep(lucid, deployment, artifact, timing()),
          Error,
          message,
        );
        const registry = readRegistry(
          await lucid.utxoByUnit(registryUnit),
          registryUnit,
        );
        assert(
          typeof registry.phase === "object" && "Proposed" in registry.phase,
        );
        assertEquals(
          (await lucid.utxoByUnit(hostUnit)).address,
          deployment.validators.hostStateStt.address,
        );
      };
      entry.spent = true;
      await expectBeforeBeginFailure();
      entry.spent = false;
      entry.utxo = { ...beforeCache, address: f.address };
      await expectBeforeBeginFailure(
        "Migrating client cache is at an unauthenticated address",
      );
      entry.utxo = {
        ...beforeCache,
        address: credentialToAddress("Custom", {
          type: "Script",
          hash: "ef".repeat(28),
        }),
      };
      await expectBeforeBeginFailure(
        "Migrating client cache is at an unauthenticated address",
      );
      entry.utxo = {
        ...beforeCache,
        datum: encodeValidatorCache({ ...cache, clientAddress: f.address }),
      };
      await expectBeforeBeginFailure(
        "Validator cache identity does not match the subject client",
      );
      entry.utxo = beforeCache;
      const cacheReference =
        deployment.cachedTendermint!.validators.cacheSpend.refUtxo;
      const referenceEntry =
        emulator.ledger[cacheReference.txHash + cacheReference.outputIndex];
      const originalReference = referenceEntry.utxo;
      referenceEntry.utxo = { ...originalReference, scriptRef: undefined };
      await expectBeforeBeginFailure("Missing canonical reference script");
      referenceEntry.utxo = originalReference;
    }
    const moves: string[] = [];
    for (;;) {
      lucid.clearUTxOOverride();
      const step = await nextMigrationStep(
        lucid,
        deployment,
        artifact,
        timing(),
        await tree.getSiblings("ports/transfer"),
      );
      if (step.complete) break;
      moves.push(
        typeof step.action === "string"
          ? step.action
          : "MoveCore" in step.action
          ? `MoveCore:${step.action.MoveCore.role}`
          : Object.keys(step.action)[0],
      );
      assert(moves.length <= 6);
      await f.submit(step.tx, moves.at(-1));
    }
    assertEquals(moves, [
      "Begin",
      "MoveCore:1",
      "MoveCore:2",
      "MoveCore:3",
      "MoveTransferRoot",
      "Activate",
    ]);
    const installed = await verifyAndInstallMigration(
      lucid,
      deployment,
      artifact,
    );
    Object.assign(deployment, installed.deployment);
    await f.useRegistryReference(true);
    for (const [index, original] of originals.entries()) {
      const moved = await lucid.utxoByUnit(original.unit);
      assertEquals(moved.address, artifact.validators[index + 1].address);
      assertEquals(moved.datum, original.utxo.datum);
      assertEquals(moved.assets, original.utxo.assets);
    }
    const movedClient = await lucid.utxoByUnit(clientUnit);
    const movedCache = await lucid.utxoByUnit(cacheUnit);
    assertEquals(movedCache.address, beforeCache.address);
    assertEquals(movedCache.assets, beforeCache.assets);
    assertEquals(
      readValidatorCache(
        movedCache,
        cache.clientToken,
        cachePolicy,
        movedClient.address,
      ),
      { ...cache, clientAddress: movedClient.address },
    );
    const migratedHost = Data.from(
      (await lucid.utxoByUnit(hostUnit)).datum!,
      HostStateDatum,
    );
    tree.set(
      "ports/transfer",
      Data.to(
        migratedHost.control.port_registry.get(fromText("transfer"))!,
        ModuleRegistration,
      ),
    );
    assertEquals(await tree.getRoot(), migratedHost.state.ibc_state_root);

    // Use the same migrated client and cache in a real signed cached update.
    const old = Data.from(movedClient.datum!) as Constr<Data>;
    const state = old.fields[0] as Constr<Data>;
    const clientState = state.fields[0] as Constr<Data>;
    const height = clientState.fields[6] as Constr<Data>;
    const consensus = [...(state.fields[1] as Map<Data, Data>).values()][0];
    const history = new ConsensusHistoryCommitment();
    const archived = recordFromConstr(record(
      old.fields[1],
      height,
      consensus,
      [...(state.fields[2] as Map<Data, Data>).values()][0],
      [...(state.fields[3] as Map<Data, Data>).values()][0],
    ));
    const witness = await history.insertionWitness(archived);
    history.append(archived);
    const decoded = decodeCachedUpdate(encode(
      new Constr(6, [record(
        record(cacheToken.policyId, cacheToken.name),
        signed,
        height,
        leaves.map(cacheLeafData),
        [],
        [],
        [],
        [],
        [],
      )]),
    ))!;
    const set = validators.map((v) => ({
      address: v.fields[0] as string,
      pubkey: v.fields[1] as string,
      votingPower: v.fields[2] as bigint,
    }));
    const prepared = prepareCachedHeader({
      header: {
        signedHeader: decoded.signedHeader,
        trustedHeight: decoded.trustedHeight,
        validatorSet: { validators: set },
        trustedValidators: { validators: set },
      },
      cache: { ...cache, clientAddress: movedClient.address },
      trustedRoot: tm.fields[7] as string,
      latestHeight: decoded.trustedHeight,
      trustLevel: { numerator: 1n, denominator: 3n },
      historySiblings: witness.siblings,
    });
    const nextHeight = record(1n, tm.fields[2]);
    const nextState = record(
      ...clientState.fields.slice(0, 6),
      nextHeight,
      ...clientState.fields.slice(7),
    );
    const nextConsensus = record(
      tm.fields[3],
      tm.fields[8],
      record(tm.fields[10]),
    );
    const validTo = BigInt(timing().validTo) * 1_000_000n;
    const nextClient = record(
      record(
        nextState,
        new Map([[nextHeight, nextConsensus]]),
        new Map([[nextHeight, validTo]]),
        new Map([[nextHeight, validTo / 4_000_000_000n]]),
      ),
      old.fields[1],
      await history.getRoot(),
    );
    const clientKey = "clients/07-tendermint-0/clientState";
    const clientSiblings = await tree.getSiblings(clientKey);
    tree.set(clientKey, serialisePlutusData(encode(nextState)));
    const consensusKey = `clients/07-tendermint-0/consensusStates/1-${
      tm.fields[2]
    }`;
    const consensusSiblings = await tree.getSiblings(consensusKey);
    tree.set(consensusKey, serialisePlutusData(encode(nextConsensus)));
    const cached = deployment.cachedTendermint!.validators;
    const hostUtxo = await lucid.utxoByUnit(hostUnit);
    const nextHost = Data.from(hostUtxo.datum!, HostStateDatum);
    nextHost.state.version++;
    nextHost.state.ibc_state_root = await tree.getRoot();
    await f.submit(
      lucid.newTx().readFrom([
        deployment.validators.hostStateStt.refUtxo,
        deployment.validators.spendClient.refUtxo,
        cached.cacheSpend.refUtxo,
        cached.update.refUtxo,
        cached.updateCore.refUtxo,
      ]).collectFrom(
        [hostUtxo],
        Data.to({
          UpdateClient: {
            client_state_siblings: compactStateSiblings(clientSiblings),
            consensus_state_siblings: compactStateSiblings(consensusSiblings),
          },
        }, HostStateRedeemer),
      ).collectFrom([movedClient], prepared.redeemer)
        .collectFrom([movedCache], Data.void())
        .withdraw(
          validatorToRewardAddress(
            "Custom",
            cached.update.refUtxo.scriptRef!,
          ),
          0n,
          encode(old.fields[1]),
        )
        .withdraw(
          validatorToRewardAddress(
            "Custom",
            cached.updateCore.refUtxo.scriptRef!,
          ),
          0n,
          encode(old.fields[1]),
        )
        .pay.ToContract(hostUtxo.address, {
          kind: "inline",
          value: Data.to(nextHost, HostStateDatum, { canonical: true }),
        }, hostUtxo.assets)
        .pay.ToContract(movedClient.address, {
          kind: "inline",
          value: encode(nextClient),
        }, movedClient.assets)
        .pay.ToContract(movedCache.address, {
          kind: "inline",
          value: prepared.nextCacheDatum,
        }, movedCache.assets)
        .validFrom(timing().validFrom).validTo(timing().validTo),
      "update migrated client",
    );
    assertEquals(
      (await lucid.utxoByUnit(clientUnit)).datum,
      encode(nextClient),
    );
    assertEquals(
      (await lucid.utxoByUnit(cacheUnit)).datum,
      prepared.nextCacheDatum,
    );
    assertEquals(
      Data.from((await lucid.utxoByUnit(hostUnit)).datum!, HostStateDatum)
        .state
        .ibc_state_root,
      await tree.getRoot(),
    );
  } finally {
    f.dispose();
  }
}

Deno.test("production operator migrates a created client, populated cache, connection and channel before a signed client update", () =>
  migratePopulatedClient(false));

Deno.test("production operator preflights and migrates a created client with a staked cache before a signed client update", () =>
  migratePopulatedClient(true));
