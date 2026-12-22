import assert from "node:assert/strict";
import { test } from "node:test";
import { fromText, type LucidEvolution, type UTxO } from "@lucid-evolution/lucid";
import {
  buildPacketAcknowledgement,
  buildPacketTimeout,
  encode,
  PacketAlreadyClearedError,
  PacketLaneTree,
  type PacketLaneDeployment,
  record,
  SpentInputError,
} from "./packetLaneTransactions";

function fixture(spent = false) {
  const port = fromText("transfer");
  const channel = fromText("channel-0");
  const output = (txHash: string, datum: string) =>
    ({ txHash, outputIndex: 0, datum }) as UTxO;
  const deployment = {
    channel: output("channel", encode(record(
      record(record(0n, 0n, record())), port, record("", "00".repeat(24) + fromText("0")),
    ))),
    statePolicy: "ab".repeat(28),
    laneCount: 16,
  } as PacketLaneDeployment;
  const lane = output("lane", encode(record(
    port, channel, 0n, 0n, 0n, new PacketLaneTree().getRoot(), new Map(), [], new Map(),
  )));
  const sequencer = output("sequencer", encode(record(port, channel, 0n, 3n)));
  let reads = 0;
  const lucid = {
    utxoByUnit: async () => ++reads === 1 ? lane : sequencer,
    utxosByOutRef: async () => spent ? [sequencer] : [lane, sequencer],
  } as unknown as LucidEvolution;
  return { lucid, deployment };
}

test("an absent acknowledgement commitment is a no-op only for a previously sent packet", async () => {
  const build = (sequence: bigint, spent = false) => {
    const { lucid, deployment } = fixture(spent);
    return buildPacketAcknowledgement(lucid, deployment, record(sequence), record(), record(), 0, 1);
  };
  await assert.rejects(build(2n), PacketAlreadyClearedError);
  await assert.rejects(build(3n), /Packet commitment is absent/);
  await assert.rejects(build(2n, true), SpentInputError);
});

test("missing commitments still fail timeout refunds", async () => {
  const { lucid, deployment } = fixture();
  await assert.rejects(
    buildPacketTimeout(lucid, deployment, record(2n), record(), record(), [], 0, 1),
    /Packet commitment is absent/,
  );
});
