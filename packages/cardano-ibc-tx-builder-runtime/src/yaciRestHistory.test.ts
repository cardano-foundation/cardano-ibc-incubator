import { strict as assert } from "node:assert";
import { test } from "node:test";
import { Cbor, CborArray, CborBytes, CborMap, CborUInt } from "@harmoniclabs/cbor";
import { CML } from "@lucid-evolution/lucid";
import { YaciRestClient, YaciRestHistoryChangedError } from "./yaciRest.ts";
import {
  YaciRestHistory,
  type RestOutput,
  type RestTransaction,
} from "./yaciRestHistory.ts";

const anchor = {
  number: 100,
  hash: "aa".repeat(32),
  previous_block: null,
  slot: 1000,
  epoch: 2,
  time: 1000,
  slot_leader: "pool",
  tx_count: 0,
};
const page = { blocks: [{ ...anchor, number: 101, slot: 1001 }, anchor] };

// Structural block with one transaction and auxiliary data. The decoder
// borrows some CML objects and transfers others into the transaction.
function singleTransactionBlock() {
  const uint = (n: number) => new CborUInt(n);
  const bytes = (n: number) => new CborBytes(Buffer.alloc(n));
  const header = new CborArray([
    new CborArray([
      uint(anchor.number), uint(anchor.slot), bytes(32), bytes(32), bytes(32),
      new CborArray([bytes(64), bytes(80)]), uint(0), bytes(32),
      new CborArray([bytes(32), uint(0), uint(0), bytes(64)]),
      new CborArray([uint(8), uint(0)]),
    ]),
    bytes(448),
  ]);
  const body = new CborMap([
    { k: uint(0), v: new CborArray([]) },
    { k: uint(1), v: new CborArray([]) },
    { k: uint(2), v: uint(1) },
  ]);
  const block = new CborArray([
    header,
    new CborArray([body]),
    new CborArray([new CborMap([])]),
    new CborMap([{ k: uint(0), v: new CborMap([]) }]),
    new CborArray([]),
  ]);
  return {
    metadata: { ...anchor, previous_block: "00".repeat(32), tx_count: 1 },
    blockCbor: async () => Buffer.from(Cbor.encode(block).toString(), "hex"),
  };
}

test("block decoding frees temporaries before checking the chain and preserves the result", async (t) => {
  const { metadata, blockCbor } = singleTransactionBlock();
  const blockFree = t.mock.method(CML.Block.prototype, "free");
  const witnessFree = t.mock.method(CML.TransactionWitnessSet.prototype, "free");
  let reads = 0;
  const history = new YaciRestHistory({
    blockCbor,
    block: async () => {
      if (++reads === 2) {
        assert.equal(blockFree.mock.callCount(), 1);
        assert.equal(witnessFree.mock.callCount(), 1);
      }
      return metadata;
    },
  } as unknown as YaciRestClient);

  const [tx] = await history.blockTransactions(anchor.number);
  assert.equal(reads, 2);
  assert.equal(tx.body.to_cbor_hex(), tx.bodyCborHex);
  assert.equal(tx.transaction.to_cbor_hex(), tx.cborHex);
});

for (const failure of ["rollback", "cancellation"]) {
  test(`a ${failure} during the final lookup releases the decoded result`, async (t) => {
    const { metadata, blockCbor } = singleTransactionBlock();
    const bodyFree = t.mock.method(CML.TransactionBody.prototype, "free");
    const txFree = t.mock.method(CML.Transaction.prototype, "free");
    const cancelled = new Error("Request cancelled");
    let reads = 0;
    const history = new YaciRestHistory({
      blockCbor,
      block: async () => {
        if (++reads === 1) return metadata;
        if (failure === "cancellation") throw cancelled;
        return null;
      },
    } as unknown as YaciRestClient);

    await assert.rejects(
      history.blockTransactions(anchor.number),
      failure === "rollback" ? YaciRestHistoryChangedError : cancelled,
    );
    assert.equal(bodyFree.mock.callCount(), 1);
    assert.equal(txFree.mock.callCount(), 1);
  });
}

test("a metadata mismatch releases the raw block", async (t) => {
  const { metadata, blockCbor } = singleTransactionBlock();
  const blockFree = t.mock.method(CML.Block.prototype, "free");
  const history = new YaciRestHistory({
    blockCbor,
    block: async () => ({ ...metadata, tx_count: 2 }),
  } as unknown as YaciRestClient);

  await assert.rejects(history.blockTransactions(anchor.number), /does not match/);
  assert.equal(blockFree.mock.callCount(), 1);
});

test("a failed range read is classified as changed history when its anchor rolled back", async () => {
  let reads = 0;
  const api = {
    block: async () => ++reads === 1 ? anchor : null,
  } as unknown as YaciRestClient;
  await assert.rejects(
    new YaciRestHistory(api).snapshot("latest", async () => {
      throw new Error("Yaci REST block range is incomplete or changed");
    }),
    YaciRestHistoryChangedError,
  );
  assert.equal(reads, 2);
});

test("a failed range read keeps its original error when the anchor remains canonical", async () => {
  const api = { block: async () => anchor } as unknown as YaciRestClient;
  const missing = new Error("Missing retained block");
  await assert.rejects(
    new YaciRestHistory(api).snapshot("latest", async () => { throw missing; }),
    (error) => error === missing,
  );
});

test("an aborted snapshot does not make another canonicality request", async () => {
  const controller = new AbortController();
  let reads = 0;
  const api = {
    signal: controller.signal,
    block: async () => { reads++; return anchor; },
  } as unknown as YaciRestClient;
  const aborted = new Error("Request cancelled");
  await assert.rejects(
    new YaciRestHistory(api).snapshot("latest", async () => {
      controller.abort(aborted);
      throw new Error("Interrupted read");
    }),
    (error) => error === aborted,
  );
  assert.equal(reads, 1);
});

test("epoch history uses its requested anchor even when the latest tip changes", async () => {
  const requested: unknown[] = [];
  const api = {
    block: async (height: unknown) => {
      requested.push(height);
      assert.equal(height, 100);
      return anchor;
    },
    json: async () => page,
  } as unknown as YaciRestClient;
  const rows = await new YaciRestHistory(api).epochBlocks(2, 100);
  assert.deepEqual(
    rows.map((row) => row.number),
    [100],
  );
  assert.deepEqual(requested, [100, 100]);
});

test("epoch history still rejects a rollback of the requested anchor", async () => {
  let reads = 0;
  const api = {
    block: async () =>
      ++reads === 1 ? anchor : { ...anchor, hash: "bb".repeat(32) },
    json: async () => page,
  } as unknown as YaciRestClient;
  await assert.rejects(
    new YaciRestHistory(api).epochBlocks(2, 100),
    YaciRestHistoryChangedError,
  );
});

test("epoch history keeps the latest-tip default for callers without an anchor", async () => {
  const requested: unknown[] = [];
  const api = {
    block: async (height: unknown) => {
      requested.push(height);
      return anchor;
    },
    json: async () => page,
  } as unknown as YaciRestClient;
  await new YaciRestHistory(api).epochBlocks(2);
  assert.deepEqual(requested, ["latest", 100]);
});

function epochPages(second: number[], alter = false) {
  const row = (number: number) => ({ ...anchor, number, slot: number + 900 });
  return {
    block: async () => anchor,
    json: async (path: string) => ({
      blocks: path.endsWith("page=1")
        ? Array.from({ length: 100 }, (_, i) => row(200 - i))
        : second.map((number) => ({
            ...row(number),
            ...(alter && number === 101 ? { slot_leader: "changed" } : {}),
          })),
    }),
  } as unknown as YaciRestClient;
}

test("epoch pagination accepts unchanged overlap as the live tip advances", async () => {
  const rows = await new YaciRestHistory(
    epochPages([102, 101, 100, 99]),
  ).epochBlocks(2, 100);
  assert.deepEqual(
    rows.map((row) => row.number),
    [99, 100],
  );
});

test("epoch pagination rejects changed overlapping evidence", async () => {
  await assert.rejects(
    new YaciRestHistory(epochPages([101, 100], true)).epochBlocks(2, 100),
    /overlap changed/,
  );
});

test("epoch pagination rejects a gap between pages", async () => {
  await assert.rejects(
    new YaciRestHistory(epochPages([99, 98])).epochBlocks(2, 100),
    /skipped a block/,
  );
});

test("epoch pagination rejects duplicates within a page", async () => {
  await assert.rejects(
    new YaciRestHistory(epochPages([101, 101, 100])).epochBlocks(2, 100),
    /not contiguous/,
  );
});

test("epoch pagination rejects a repeated full page", async () => {
  await assert.rejects(
    new YaciRestHistory(
      epochPages(Array.from({ length: 100 }, (_, i) => 200 - i)),
    ).epochBlocks(2, 100),
    /no progress/,
  );
});

test("output spend scans skip older blocks but retain same-block and later burns", async () => {
  const policy = "ab".repeat(28);
  const unit = policy + "01";
  const output = (
    index: number,
    block: number,
    address: string,
  ): RestOutput => ({
    tx_hash: String(index).padStart(64, "0"),
    output_index: 0,
    block,
    tx_index: index,
    address,
    inline_datum: null,
    data_hash: null,
    amounts: [{ unit, quantity: "1" }],
  });
  const outputs = [
    output(1, 80, "first"),
    output(2, 70, "first"),
    output(3, 90, "second"),
  ];
  const transaction = (
    hash: string,
    block: number,
    index: number,
    produced: RestOutput[],
    inputs: RestTransaction["inputs"] = [],
  ): RestTransaction =>
    ({
      hash,
      block: { ...anchor, number: block },
      index,
      valid: true,
      outputs: produced,
      inputs,
    }) as RestTransaction;
  const creation = outputs.map((row, index) =>
    transaction(row.tx_hash, row.block, index, [row]),
  );
  const burns = [
    transaction(
      "bb".repeat(32),
      85,
      4,
      [],
      [{ txHash: outputs[1].tx_hash, outputIndex: 0 }],
    ),
    transaction(
      "cc".repeat(32),
      90,
      5,
      [],
      [{ txHash: outputs[2].tx_hash, outputIndex: 0 }],
    ),
  ];
  const summary = (tx: RestTransaction) => ({
    tx_hash: tx.hash,
    block_height: tx.block.number,
  });
  const api = {
    block: async () => anchor,
    json: async (path: string) => {
      if (path.startsWith("assets/"))
        return [...creation]
          .sort((a, b) => a.block.number - b.block.number)
          .map(summary);
      assert.ok(path.includes("order=desc"));
      const rows = path.includes("addresses/first/")
        ? [burns[0], creation[0], creation[1]]
        : [burns[1], creation[2]];
      return [
        ...rows.map(summary),
        { tx_hash: "dd".repeat(32), block_height: 1 },
      ];
    },
  } as unknown as YaciRestClient;
  const source = new YaciRestHistory(api);
  const scanned: number[] = [];
  source.blockTransactions = async (height) => {
    assert.notEqual(height, 1, "unrelated old blocks must not be fetched");
    scanned.push(height);
    return [...creation, ...burns].filter((tx) => tx.block.number === height);
  };
  const found = await source.outputs({ policy, unit, unspent: true }, 100);
  assert.deepEqual(
    found.map((row) => row.tx_hash),
    [outputs[0].tx_hash],
  );
  assert.ok(scanned.includes(85));
  assert.ok(scanned.includes(90));
});
