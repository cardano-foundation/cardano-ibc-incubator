import assert from "node:assert/strict";
import { test } from "node:test";
import {
  credentialToAddress,
  fromText,
  type LucidEvolution,
  type UTxO,
} from "@lucid-evolution/lucid";
import {
  buildTransferIntent,
  encode,
  localAssetUnit,
  type PacketLaneDeployment,
  record,
  usableTransferIntent,
} from "./packetLaneTransactions.ts";
import {
  addVoucherBurn,
  assertVoucherMint,
  receiveAcknowledgement,
} from "./voucherAmounts.ts";

const max = 9_223_372_036_854_775_807n;

test("a voucher mint or refund must be positive and representable", () => {
  assertVoucherMint(1n);
  assertVoucherMint(max);
  for (const value of [-1n, 0n, max + 1n, 100n * 10n ** 18n]) {
    assert.throws(() => assertVoucherMint(value), RangeError);
  }
});

test("burns are summed per asset and can reach the signed minimum", () => {
  const mint: Record<string, bigint> = {};
  addVoucherBurn(mint, "inj", max);
  addVoucherBurn(mint, "atom", max);
  addVoucherBurn(mint, "inj", 1n);
  assert.throws(() => addVoucherBurn(mint, "inj", 1n), /Combined voucher burn/);
  assert.deepEqual(mint, { inj: -(1n << 63n), atom: -max });
  // A single packet for 2^63 would burn successfully but could never be refunded.
  assert.throws(() => addVoucherBurn({}, "inj", max + 1n), /Voucher mint/);
});

test("funding and discovery exclude unrefundable returns but allow larger native deposits", async () => {
  const owner = "ab".repeat(28);
  const channel = record(
    record(record(0n, 0n, record())),
    fromText("transfer"),
    record("", "00".repeat(24) + fromText("0")),
  );
  const deployment = {
    channel: { datum: encode(channel) },
    batchPolicy: "aa".repeat(28),
    voucherPolicy: "bb".repeat(28),
    guardAddress: "guard",
  } as PacketLaneDeployment;
  const lucid = {
    wallet: () => ({
      address: () =>
        credentialToAddress("Preview", { type: "Key", hash: owner }),
    }),
    newTx: () => ({
      pay: {
        ToContract: (
          address: string,
          inline: { value: string },
          assets: UTxO["assets"],
        ) => ({ address, datum: inline.value, assets }),
      },
    }),
  } as unknown as LucidEvolution;
  const fund = (amount: bigint, fullDenom = "transfer/channel-0/inj") =>
    buildTransferIntent(lucid, deployment, {
      amount,
      fullDenom,
      assetUnit: localAssetUnit(fullDenom, deployment),
      receiver: "inj1receiver",
      timeoutTimestamp: 100n,
    }) as unknown as Promise<UTxO>;
  const input = await fund(max);
  assert.ok(usableTransferIntent(input, deployment, 0));
  await assert.rejects(fund(max + 1n), /Voucher mint/);
  // A wallet can create an intent without using the builder.
  const unit = localAssetUnit("transfer/channel-0/inj", deployment);
  const oversized = {
    ...input,
    datum: input.datum!.replace(
      fromText(String(max)),
      fromText(String(max + 1n)),
    ),
    assets: { ...input.assets, [unit]: max + 1n },
  };
  assert.equal(usableTransferIntent(oversized, deployment, 0), false);
  const native = await fund(max + 1n, "dd".repeat(28));
  assert.ok(usableTransferIntent(native, deployment, 0));
  await assert.rejects(fund(1n << 64n, "dd".repeat(28)), /output quantity/);
});

test("only a mint above the limit produces the error acknowledgement", () => {
  const ack = (denom: string, value: bigint) =>
    receiveAcknowledgement("transfer", "channel-7", {
      denom,
      amount: value.toString(),
    });
  assert.equal(ack("inj", max), '{"result":"AQ=="}');
  assert.equal(ack("transfer/channel-7/asset", max + 1n), '{"result":"AQ=="}');
  assert.equal(
    ack("transfer/channel-70/inj", max + 1n),
    '{"error":"Cardano voucher mint limit exceeded"}',
  );
});
