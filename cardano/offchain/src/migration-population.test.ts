import { createBridgeManifest } from "../../../packages/cardano-ibc-tx-builder-runtime/src/bridgeManifest.ts";
import { deploymentFromManifest } from "./deployment-artifacts.ts";
import { canonicalMigrationJson } from "./migration-plan.ts";
import { assert, assertEquals, assertRejects } from "@std/assert";
import {
  Constr,
  credentialToAddress,
  Data,
  getAddressDetails,
  toText,
  validatorToRewardAddress,
} from "@lucid-evolution/lucid";
import { deploymentScenario } from "./testing/shutdown-model.ts";
import {
  authorizeMigration,
  inspectMigration,
  type MigrationArtifact,
  nextMigrationStep,
} from "./migration.ts";
import { Proposal } from "../types/plutus/Migration.ts";
import { readValidator } from "./utils.ts";
import { forwardRoles } from "../../../packages/cardano-ibc-tx-builder-runtime/src/migrationRuntime.ts";
import { heartbeatScheduleData } from "./heartbeat-schedule.ts";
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
  prepareCachedHeader,
  readValidatorCache,
  validatorCacheToken,
} from "./tendermint-cache.ts";
import { HostStateDatum } from "../types/plutus/HostState.ts";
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

async function upgradePopulatedClient(stakedCache: boolean) {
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
    const timing = () => ({
      validFrom: emulator.now(),
      validTo: emulator.now() + 10_000,
    });
    const initialHost = deployment.migration!.implementations[0];
    const hostLogic = (broken = false) => {
      const [script, scriptHash] = readValidator(initialHost.title, lucid, [
        deployment.validators.recoverClient!.scriptHash,
        broken
          ? "ab".repeat(28)
          : deployment.migration!.registryUnit.slice(0, 56),
        heartbeatScheduleData({
          ...deployment.heartbeatSchedule!,
          epochOriginMs: 3_600_000,
        }),
      ]);
      return { ...initialHost, script: script.script, scriptHash };
    };
    const switchHost = async (logic: typeof initialHost) => {
      await f.useRegistryReference(false);
      const { registry, baseline } = await inspectMigration(lucid, deployment);
      const validators = baseline.implementations.map((v, i) =>
        i === 0
          ? {
            ...v,
            script: { type: "PlutusV3" as const, script: logic.script },
            hash: logic.scriptHash,
            address: credentialToAddress("Custom", {
              type: "Script",
              hash: logic.scriptHash,
            }),
          }
          : v
      );
      const target = {
        ...registry.current,
        generation: registry.current.generation + 1n,
        implementations: validators.map((v) => v.hash),
      };
      const artifact: MigrationArtifact = {
        format: "cardano-ibc-upgrade-v1",
        registryUnit: deployment.migration!.registryUnit,
        proposal: Data.to({
          Replace: {
            source_generation: registry.current.generation,
            nonce: registry.nonce + 1n,
            target,
          },
        }, Proposal),
        validators,
      };
      const publish = () =>
        publishMigration(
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
      await publish();
      if (registry.current.generation === 1n && !stakedCache) {
        // A reference may be published independently of the reward account.
        const reward = validatorToRewardAddress("Custom", validators[0].script);
        assert((await emulator.getRewardAccount(reward)).registered);
        delete emulator.chain[reward];
        await publish();
        assert((await emulator.getRewardAccount(reward)).registered);
      }
      const approved = await authorizeMigration(lucid, deployment, artifact, {
        ...timing(),
        expiresAt: BigInt(emulator.now() + 3 * 86_400_000),
      }, [getAddressDetails(f.address).paymentCredential!.hash]);
      await f.submit(approved.tx, "authorize migration");
      await assertRejects(
        () => nextMigrationStep(lucid, deployment, artifact, timing()),
        Error,
        "delayed",
      );
      emulator.awaitSlot(86_500);
      const hostBefore = await lucid.utxoByUnit(hostUnit);
      const snapshot = Object.values(emulator.ledger).filter((
        { spent, utxo },
      ) =>
        !spent && utxo.address !== f.address &&
        utxo.address !== deployment.migration!.registryAddress
      ).map(({ utxo }) => utxo);
      const step = await nextMigrationStep(
        lucid,
        deployment,
        artifact,
        timing(),
      );
      assert(!step.complete);
      const activation = await f.submit(step.tx, "activate");
      assertEquals(activation.withdrawals(), undefined);
      assertEquals(await lucid.utxoByUnit(hostUnit), hostBefore);
      assertEquals(
        Object.values(emulator.ledger).filter(({ spent, utxo }) =>
          !spent && utxo.address !== f.address &&
          utxo.address !== deployment.migration!.registryAddress
        ).map(({ utxo }) => utxo),
        snapshot,
      );
      assert(
        (await nextMigrationStep(lucid, deployment, artifact, timing()))
          .complete,
      );
      const installed = await verifyAndInstallMigration(
        lucid,
        deployment,
        artifact,
      );
      const manifest = createBridgeManifest(installed.deployment, {
        chain_id: "cardano-test",
        network_magic: 42,
        network: "Custom",
      });
      const restored = deploymentFromManifest(
        JSON.parse(canonicalMigrationJson(manifest)),
      );
      assertEquals(
        restored.migration!.implementations.map((v) => v.scriptHash),
        target.implementations,
      );
      assertEquals(
        (await inspectMigration(lucid, restored)).registry.current,
        target,
      );
      assertEquals(
        canonicalMigrationJson(restored.migration!.retiredImplementations),
        canonicalMigrationJson(
          installed.deployment.migration!.retiredImplementations,
        ),
      );
      Object.assign(deployment, installed.deployment);
      await f.useRegistryReference(true);
      for (const original of originals) {
        assertEquals(await lucid.utxoByUnit(original.unit), original.utxo);
      }
      assertEquals(await lucid.utxoByUnit(cacheUnit), beforeCache);
      assertEquals(
        deployment.migration!.generation,
        target.generation.toString(),
      );
    };
    await f.topUp(0n);
    await switchHost(hostLogic());
    const currentHost = deployment.migration!.implementations[0];
    assert(currentHost.scriptHash !== initialHost.scriptHash);
    deployment.migration!.implementations[0] = initialHost;
    await assertRejects(() => f.topUp(0n), Error, "top up HostState failed");
    deployment.migration!.implementations[0] = currentHost;
    await f.topUp(0n);
    if (stakedCache) {
      // A misconfigured implementation cannot locate the registry and
      // rejects all operational spends. Governance can still replace it.
      const broken = hostLogic(true);
      await switchHost(broken);
      await assertRejects(() => f.topUp(0n), Error, "top up HostState failed");
      await switchHost(initialHost);
      // Shutdown must reclaim each superseded deposit once and leave the
      // reactivated account in the active set.
      assertEquals(
        deployment.migration!.retiredImplementations!.map((v) => v.scriptHash)
          .sort(),
        [currentHost.scriptHash, broken.scriptHash].sort(),
      );
      await f.topUp(0n);
    }
    const liveClient = await lucid.utxoByUnit(clientUnit);
    const liveCache = await lucid.utxoByUnit(cacheUnit);
    assertEquals(liveCache.address, beforeCache.address);
    assertEquals(liveCache.assets, beforeCache.assets);
    assertEquals(
      readValidatorCache(
        liveCache,
        cache.clientToken,
        cachePolicy,
        liveClient.address,
      ),
      { ...cache, clientAddress: liveClient.address },
    );
    const liveHost = Data.from(
      (await lucid.utxoByUnit(hostUnit)).datum!,
      HostStateDatum,
    );
    assertEquals(await tree.getRoot(), liveHost.state.ibc_state_root);

    // Use the same upgraded client and cache in a real signed cached update.
    const old = Data.from(liveClient.datum!) as Constr<Data>;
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
      cache: { ...cache, clientAddress: liveClient.address },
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
    const updateTx = await forwardRoles(
      lucid,
      lucid.newTx(),
      await lucid.utxoByUnit(deployment.migration!.registryUnit),
      [hostUtxo, liveClient],
    );
    await f.submit(
      updateTx.readFrom([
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
      ).collectFrom([liveClient], prepared.redeemer)
        .collectFrom([liveCache], Data.void())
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
        .pay.ToContract(liveClient.address, {
          kind: "inline",
          value: encode(nextClient),
        }, liveClient.assets)
        .pay.ToContract(liveCache.address, {
          kind: "inline",
          value: prepared.nextCacheDatum,
        }, liveCache.assets)
        .validFrom(timing().validFrom).validTo(timing().validTo),
      "update upgraded client",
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

Deno.test("one activation preserves all bridge outputs before a signed cached client update", () =>
  upgradePopulatedClient(false));
Deno.test("governance replaces broken logic without moving a staked cache or its client", () =>
  upgradePopulatedClient(true));
