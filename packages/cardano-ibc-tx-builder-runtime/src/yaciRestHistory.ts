import { Buffer } from "node:buffer";
import { blake2b } from "@noble/hashes/blake2b";
import {
  Cbor,
  CborArray,
  CborMap,
  CborUInt,
  CborTag,
  CborBytes,
  LazyCborArray,
  LazyCborMap,
  type CborObj,
} from "@harmoniclabs/cbor";
import { CML } from "@lucid-evolution/lucid";
import { YaciRestClient, type YaciRestBlock } from "./yaciRest.ts";
import { YaciRestHistoryChangedError } from "./yaciRest.ts";
type IbcTreeHostStateRef = { txHash: string; outputIndex: number };
const MAX_HISTORY_PAGES = 100_000;

export type RestOutput = {
  tx_hash: string;
  output_index: number;
  block: number;
  tx_index: number;
  address: string;
  inline_datum: string | null;
  data_hash: string | null;
  amounts: Array<{ unit: string; quantity: string }>;
};
export type RestEpochBlock = Pick<
  YaciRestBlock,
  "number" | "slot" | "epoch" | "time" | "slot_leader" | "tx_count"
>;
export type RestTransaction = {
  hash: string;
  block: YaciRestBlock;
  index: number;
  valid: boolean;
  body: CML.TransactionBody;
  bodyCborHex: string;
  cborHex: string;
  transaction: CML.Transaction;
  outputs: RestOutput[];
  inputs: Array<{ txHash: string; outputIndex: number }>;
};
export type RestOutputFilter = {
  policy: string;
  address?: string;
  unit?: string;
  outRef?: IbcTreeHostStateRef;
  unspent: boolean;
};

function hash(value: unknown): string {
  if (typeof value !== "string" || !/^[0-9a-f]{64}$/i.test(value))
    throw new Error("Invalid Yaci transaction hash");
  return value.toLowerCase();
}
function height(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)
    throw new Error("Invalid Yaci transaction height");
  return value;
}
const ref = (output: { txHash: string; outputIndex: number }) =>
  `${output.txHash}#${output.outputIndex}`;

function epochSummary(row: any, epoch: number): RestEpochBlock {
  if (height(row.epoch) !== epoch || typeof row.slot_leader !== "string")
    throw new Error("Invalid Yaci epoch block summary");
  return {
    number: height(row.number ?? row.height),
    slot: height(row.slot),
    epoch,
    time: height(row.time),
    slot_leader: row.slot_leader,
    tx_count: height(row.tx_count),
  };
}

function epochPageRows(data: any, epoch: number): any[] {
  if (!data || !Array.isArray(data.blocks) || data.blocks.length > 100)
    throw new Error("Invalid Yaci epoch block page");
  // Yaci indexes genesis distribution as an empty row at -1. It has no
  // producer or raw block and cannot contribute stability evidence.
  return data.blocks.filter(
    (row: any) =>
      !(
        epoch === 0 &&
        row.epoch === 0 &&
        row.number === -1 &&
        row.slot === -1 &&
        row.tx_count === 0 &&
        row.slot_leader === null &&
        row.issuer_vkey === null &&
        row.size === 0
      ),
  );
}

function mapValue(value: CborObj, key: bigint): CborObj | undefined {
  return value instanceof CborMap
    ? value.map.find(
        (entry) => entry.k instanceof CborUInt && entry.k.num === key,
      )?.v
    : undefined;
}

// CML getters return owned WebAssembly objects. Free them in reverse order
// when the decode scope exits, including on malformed input.
class CmlScope {
  private readonly objects: Array<{ free(): void }> = [];

  own<T extends { free(): void } | undefined>(object: T): T {
    if (object) this.objects.push(object);
    return object;
  }

  transferOwnership(): void {
    this.objects.length = 0;
  }

  [Symbol.dispose](): void {
    while (this.objects.length) this.objects.pop()!.free();
  }
}

class YaciRestPageDriftError extends YaciRestHistoryChangedError {}

/** Request-scoped reads from native REST indexes. No chain database or persistent raw cache. */
export class YaciRestHistory {
  private readonly blocks = new Map<number, Promise<RestTransaction[]>>();
  constructor(readonly api: YaciRestClient) {}

  reset(): void {
    this.blocks.clear();
  }

  async snapshot<T>(
    at: number | bigint | "latest",
    read: (block: YaciRestBlock) => Promise<T>,
  ): Promise<T> {
    this.api.signal?.throwIfAborted();
    const block = await this.api.block(at);
    if (!block) throw new Error(`Yaci does not retain required block ${at}`);
    try {
      let result: T;
      try {
        result = await read(block);
      } catch (error) {
        // A rollback can break an intermediate range read before its final
        // canonicality check. Classify it only if this anchor actually changed.
        this.api.signal?.throwIfAborted();
        await this.assertCanonical(block);
        throw error;
      }
      this.api.signal?.throwIfAborted();
      await this.assertCanonical(block);
      return result;
    } finally {
      this.reset();
    }
  }

  private async assertCanonical(block: YaciRestBlock): Promise<void> {
    const canonical = await this.api.block(block.number);
    if (!canonical || canonical.hash !== block.hash)
      throw new YaciRestHistoryChangedError(
        "Yaci history changed during the REST read, retry",
      );
  }

  async *pages(
    path: string,
    order: "asc" | "desc" = "asc",
  ): AsyncGenerator<any> {
    yield* this.readPages(path, order);
  }

  private async readPage(
    path: string,
    order: "asc" | "desc",
    page: number,
  ): Promise<any[]> {
    const rows = await this.api.json(
      `${path}${path.includes("?") ? "&" : "?"}count=100&page=${page}&order=${order}`,
    );
    if (!Array.isArray(rows) || rows.length > 100)
      throw new Error(`Invalid or unavailable Yaci history page: ${path}`);
    if (new Set(rows.map((row) => JSON.stringify(row))).size !== rows.length)
      throw new Error(`Yaci history pagination repeated a row: ${path}`);
    return rows;
  }

  private async *readPages(
    path: string,
    order: "asc" | "desc",
    options: {
      startPage?: number;
      firstPage?: any[];
      bounded?: boolean;
      allowDuplicate?: (row: any) => boolean;
    } = {},
  ): AsyncGenerator<any> {
    const seen = new Set<string>();
    const start = options.startPage ?? 1;
    for (let page = start; page <= MAX_HISTORY_PAGES; page++) {
      const rows =
        page === start && options.firstPage !== undefined
          ? options.firstPage
          : await this.readPage(path, order, page);
      for (const row of rows) {
        const identity = JSON.stringify(row);
        if (seen.has(identity) && !options.allowDuplicate?.(row))
          throw new YaciRestPageDriftError(
            `Yaci history pagination repeated a row: ${path}`,
          );
        seen.add(identity);
        yield row;
      }
      // Streaming readers also check block order. Retain just the last page
      // for overlap detection instead of growing a history-sized identity set.
      if (options.bounded) {
        seen.clear();
        for (const row of rows) seen.add(JSON.stringify(row));
      }
      if (rows.length < 100) return;
    }
    throw new Error(`Yaci history pagination exceeded its limit: ${path}`);
  }

  private async firstTransactionPage(
    path: string,
    fromHeight: number,
  ): Promise<{ page: number; rows: any[] }> {
    let low = 1;
    let high = 1;
    let rows = await this.readPage(path, "asc", high);
    const lastHeight = (page: any[]) =>
      page.length
        ? height(page.at(-1).block_height ?? page.at(-1).block_number)
        : Infinity;
    // Ascending offsets stay stable under appends. Locate the checkpoint page
    // with bounded probes instead of enumerating every older index page.
    while (lastHeight(rows) < fromHeight) {
      if (rows.length < 100) return { page: high + 1, rows: [] };
      if (high === MAX_HISTORY_PAGES)
        throw new Error(`Yaci history pagination exceeded its limit: ${path}`);
      low = high + 1;
      high = Math.min(high * 2, MAX_HISTORY_PAGES);
      rows = await this.readPage(path, "asc", high);
    }
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      const candidate = await this.readPage(path, "asc", middle);
      if (lastHeight(candidate) < fromHeight) low = middle + 1;
      else {
        high = middle;
        rows = candidate;
      }
    }
    return { page: high, rows };
  }

  async *transactionBlocksFor(
    path: string,
    at: number,
    fromHeight = 0,
  ): AsyncGenerator<RestTransaction[]> {
    const first =
      fromHeight > 0
        ? await this.firstTransactionPage(path, fromHeight)
        : undefined;
    let previous: number | undefined;
    let blockHeight: number | undefined;
    let transactions: RestTransaction[] = [];
    let blockRows = 0;
    for await (const row of this.readPages(path, "asc", {
      startPage: first?.page,
      firstPage: first?.rows,
      bounded: true,
      // Same-slot ordering can shuffle rows across pages. The complete raw
      // block already supplied its transactions, so those overlaps are safe.
      allowDuplicate: (row) =>
        (row.block_height ?? row.block_number) === blockHeight,
    })) {
      const number = height(row.block_height ?? row.block_number);
      if (previous !== undefined && number < previous)
        throw new YaciRestPageDriftError(
          "Yaci transaction history moved backwards during pagination",
        );
      previous = number;
      if (number < fromHeight) continue;
      if (number > at) return;
      const txHash = hash(row.tx_hash);
      const newBlock = number !== blockHeight;
      if (newBlock) {
        transactions = await this.blockTransactions(number);
        blockHeight = number;
        blockRows = 0;
      }
      if (++blockRows > transactions.length)
        throw new YaciRestPageDriftError(
          "Yaci history repeated more rows than its raw block contains",
        );
      if (!transactions.some((tx) => tx.hash === txHash))
        throw new Error(
          "Yaci history transaction is missing from its raw block",
        );
      // A block can span index pages with unspecified same-slot row order.
      // Yield its canonical transactions once as soon as its first row arrives.
      if (newBlock) yield transactions;
    }
  }

  async firstBlockInEpoch(epoch: number): Promise<RestEpochBlock | null> {
    return this.snapshot("latest", async (tip) => {
      let page = 1;
      for (let attempt = 0; attempt < 4; attempt++) {
        const data = await this.api.json(
          `blocks/epoch/${epoch}?count=100&page=${page}`,
        );
        const summaries = epochPageRows(data, epoch);
        if (!summaries.length) return null;
        const lastPage = height(data.total_pages);
        if (lastPage > page) {
          page = lastPage;
          continue;
        }
        const rows = summaries.filter(
          (row: any) => height(row.number) <= tip.number,
        );
        const first = rows.sort(
          (left: any, right: any) => left.number - right.number,
        )[0];
        if (!first || height(first.epoch) !== epoch)
          throw new Error("Yaci epoch boundary is unavailable or changed");
        return epochSummary(first, epoch);
      }
      throw new Error(
        "Yaci epoch pagination changed while finding its boundary, retry",
      );
    });
  }

  async latestBlockInEpoch(epoch: number): Promise<RestEpochBlock | null> {
    return this.snapshot("latest", async (tip) => {
      const data = await this.api.json(
        `blocks/epoch/${epoch}?count=100&page=1`,
      );
      const rows = epochPageRows(data, epoch).filter(
        (row: any) => height(row.number) <= tip.number,
      );
      const last = rows.sort(
        (left: any, right: any) => right.number - left.number,
      )[0];
      if (!last) return null;
      if (height(last.epoch) !== epoch)
        throw new Error("Yaci returned a different epoch");
      return epochSummary(last, epoch);
    });
  }

  async epochBlocks(
    epoch: number,
    at: number | bigint | "latest" = "latest",
  ): Promise<RestEpochBlock[]> {
    if (!Number.isSafeInteger(epoch) || epoch < 0)
      throw new Error("Invalid Yaci epoch");
    return this.snapshot(at, (tip) => this.readEpochBlocks(epoch, tip.number));
  }

  private async readEpochBlocks(
    epoch: number,
    tip: number,
  ): Promise<RestEpochBlock[]> {
    const result: RestEpochBlock[] = [];
    const seen = new Map<number, RestEpochBlock>();
    let oldest: number | undefined;
    for (let page = 1; page <= MAX_HISTORY_PAGES; page++) {
      const data = await this.api.json(
        `blocks/epoch/${epoch}?count=100&page=${page}`,
      );
      let previous: number | undefined;
      let added = 0;
      for (const summary of epochPageRows(data, epoch)) {
        const row = epochSummary(summary, epoch);
        if (previous !== undefined && row.number !== previous - 1)
          throw new YaciRestPageDriftError("Yaci epoch page is not contiguous");
        previous = row.number;
        const existing = seen.get(row.number);
        if (existing) {
          // This endpoint always returns newest first. New blocks shift later
          // offset pages, so an unchanged prefix may overlap the previous page.
          if (added || JSON.stringify(existing) !== JSON.stringify(row))
            throw new YaciRestPageDriftError(
              "Yaci epoch overlap changed a block",
            );
          continue;
        }
        if (oldest !== undefined && row.number !== oldest - 1)
          throw new YaciRestPageDriftError(
            "Yaci epoch pagination skipped a block",
          );
        oldest = row.number;
        seen.set(row.number, row);
        added++;
        if (row.number <= tip) result.push(row);
      }
      if (data.blocks.length === 100 && added === 0)
        throw new YaciRestPageDriftError(
          "Yaci epoch pagination made no progress",
        );
      if (data.blocks.length < 100)
        return result.sort((a, b) => a.number - b.number);
    }
    throw new Error("Yaci epoch block pagination exceeded its limit");
  }

  async blockTransactions(number: number): Promise<RestTransaction[]> {
    let pending = this.blocks.get(number);
    if (!pending) {
      pending = this.readBlockTransactions(number);
      // Only share bytes while this request runs. Bound requests with many historical blocks.
      if (this.blocks.size >= 128)
        this.blocks.delete(this.blocks.keys().next().value!);
      this.blocks.set(number, pending);
    }
    return pending;
  }

  private async readBlockTransactions(
    number: number,
  ): Promise<RestTransaction[]> {
    const metadata = await this.api.block(number);
    if (!metadata)
      throw new Error(`Yaci does not retain required block ${number}`);
    const bytes = await this.api.blockCbor(metadata.hash);
    // Only a successful canonical read transfers the bodies and transactions
    // to the caller. A rollback or failed lookup must release them too.
    using result = new CmlScope();
    const transactions = this.decodeBlockTransactions(
      number,
      metadata,
      bytes,
      result,
    );
    const canonical = await this.api.block(number);
    if (!canonical || canonical.hash !== metadata.hash)
      throw new YaciRestHistoryChangedError(
        "Yaci block changed during transaction lookup",
      );
    result.transferOwnership();
    return transactions;
  }

  private decodeBlockTransactions(
    number: number,
    metadata: YaciRestBlock,
    bytes: Buffer,
    result: CmlScope,
  ): RestTransaction[] {
    using block = new CmlScope();
    const raw = block.own(CML.Block.from_cbor_bytes(bytes));
    const encoded = Cbor.parseLazy(bytes);
    if (!(encoded instanceof LazyCborArray))
      throw new Error("Invalid raw block array");
    const encodedBodies = Cbor.parseLazy(encoded.array[1]);
    const encodedWitnesses = Cbor.parseLazy(encoded.array[2]);
    const encodedAuxiliary = Cbor.parseLazy(encoded.array[3]);
    if (
      !(encodedBodies instanceof LazyCborArray) ||
      !(encodedWitnesses instanceof LazyCborArray) ||
      !(encodedAuxiliary instanceof LazyCborMap)
    )
      throw new Error("Invalid raw block transaction components");
    const rawHeader = block.own(raw.header());
    const header = block.own(rawHeader.header_body());
    const bodies = block.own(raw.transaction_bodies());
    const witnesses = block.own(raw.transaction_witness_sets());
    if (
      header.block_number() !== BigInt(number) ||
      header.slot() !== BigInt(metadata.slot) ||
      (block.own(header.prev_hash())?.to_hex() ?? null) !==
        metadata.previous_block ||
      bodies.len() !== metadata.tx_count ||
      witnesses.len() !== bodies.len()
    )
      throw new Error("Yaci raw block does not match its REST metadata");
    const invalidIndices = raw.invalid_transactions();
    const invalid = new Set(invalidIndices);
    if (
      invalid.size !== invalidIndices.length ||
      [...invalid].some((index) => index >= bodies.len())
    )
      throw new Error("Invalid Yaci block validity list");
    const auxiliaryData = block.own(raw.auxiliary_data_set());
    const transactions: RestTransaction[] = [];
    for (let index = 0; index < bodies.len(); index++) {
      using tx = new CmlScope();
      const body = result.own(bodies.get(index));
      // CML may normalize inline bignums. Hash and retain the original body bytes.
      const bodyBytes = encodedBodies.array[index];
      const bodyCborHex = Buffer.from(bodyBytes).toString("hex");
      const txHash = Buffer.from(blake2b(bodyBytes, { dkLen: 32 })).toString(
        "hex",
      );
      const rawOutputs = mapValue(Cbor.parse(bodyBytes), 1n);
      if (!(rawOutputs instanceof CborArray))
        throw new Error("Missing original transaction outputs");
      const valid = !invalid.has(index);
      const outputs: RestOutput[] = [];
      const inputs: RestTransaction["inputs"] = [];
      if (valid) {
        const list = tx.own(body.outputs());
        for (let outputIndex = 0; outputIndex < list.len(); outputIndex++) {
          const output = tx.own(list.get(outputIndex));
          const value = tx.own(output.amount());
          const amounts = [
            { unit: "lovelace", quantity: value.coin().toString() },
          ];
          const multiAsset = tx.own(value.multi_asset());
          const policies = tx.own(multiAsset.keys());
          for (let p = 0; p < policies.len(); p++) {
            const policy = tx.own(policies.get(p));
            const assets = tx.own(multiAsset.get_assets(policy)!);
            const names = tx.own(assets.keys());
            for (let n = 0; n < names.len(); n++) {
              const name = tx.own(names.get(n));
              amounts.push({
                unit: policy.to_hex() + name.to_hex(),
                quantity: assets.get(name)!.toString(),
              });
            }
          }
          const datum = mapValue(rawOutputs.array[outputIndex], 2n);
          const inline =
            datum instanceof CborArray &&
            datum.array[0] instanceof CborUInt &&
            datum.array[0].num === 1n &&
            datum.array[1] instanceof CborTag &&
            datum.array[1].tag === 24n &&
            datum.array[1].data instanceof CborBytes
              ? datum.array[1].data.bytes
              : null;
          const outputDatum = tx.own(output.datum());
          if (!inline && tx.own(outputDatum?.as_datum()))
            throw new Error("Missing original inline datum bytes");
          const address = tx.own(output.address());
          outputs.push({
            tx_hash: txHash,
            output_index: outputIndex,
            block: number,
            tx_index: index,
            address:
              tx.own(CML.ByronAddress.from_address(address))?.to_base58() ??
              address.to_bech32(),
            inline_datum: inline ? Buffer.from(inline).toString("hex") : null,
            data_hash: inline
              ? Buffer.from(blake2b(inline, { dkLen: 32 })).toString("hex")
              : (tx.own(outputDatum?.as_hash())?.to_hex() ?? null),
            amounts,
          });
        }
        const inputList = tx.own(body.inputs());
        for (let i = 0; i < inputList.len(); i++) {
          const input = tx.own(inputList.get(i));
          inputs.push({
            txHash: tx.own(input.transaction_id()).to_hex(),
            outputIndex: Number(input.index()),
          });
        }
      }
      // cbor 1.6.6 exposes lazy maps as `array` despite declaring `map`.
      const auxiliaryEntries = (Reflect.get(encodedAuxiliary, "array") ??
        encodedAuxiliary.map) as Array<{ k: Uint8Array; v: Uint8Array }>;
      if (!Array.isArray(auxiliaryEntries))
        throw new Error("Invalid raw auxiliary data map");
      const auxiliary = auxiliaryEntries.find((entry) => {
        const key = Cbor.parse(entry.k);
        return key instanceof CborUInt && key.num === BigInt(index);
      });
      const cborHex =
        "84" +
        bodyCborHex +
        Buffer.from(encodedWitnesses.array[index]).toString("hex") +
        (valid ? "f5" : "f4") +
        (auxiliary ? Buffer.from(auxiliary.v).toString("hex") : "f6");
      transactions.push({
        bodyCborHex,
        cborHex,
        hash: txHash,
        block: metadata,
        index,
        valid,
        body,
        outputs,
        inputs,
        // Transaction.new borrows the witnesses but consumes the auxiliary data.
        transaction: result.own(
          CML.Transaction.new(
            body,
            tx.own(witnesses.get(index)),
            valid,
            auxiliaryData.get(index),
          ),
        ),
      });
    }
    return transactions;
  }

  async transaction(txHash: string): Promise<RestTransaction | null> {
    txHash = hash(txHash);
    const details = await this.api.json(`txs/${txHash}`);
    if (!details) return null;
    if (hash(details.hash) !== txHash)
      throw new Error("Yaci returned a different transaction");
    const number = height(details.block_height);
    const transaction = (await this.blockTransactions(number)).find(
      (tx) => tx.hash === txHash,
    );
    if (!transaction || transaction.block.slot !== details.slot)
      throw new Error("Yaci transaction index disagrees with its raw block");
    return transaction;
  }

  // Yaci orders address history by slot only. A page boundary can repeat
  // one transaction and hide a spend in the same block. Inspect every valid
  // transaction in each indexed block. Callers must match the exact input.
  async *spendCandidates(
    address: string,
    at: number,
    fromHeight: number,
  ): AsyncGenerator<RestTransaction> {
    for await (const block of this.transactionBlocksFor(
      `addresses/${encodeURIComponent(address)}/transactions`,
      at,
      fromHeight,
    )) {
      for (const tx of block) if (tx.valid) yield tx;
    }
  }

  async transactionsFor(
    path: string,
    at: number,
    fromHeight = 0,
  ): Promise<RestTransaction[]> {
    if (fromHeight === 0)
      return this.readTransactionsFor(path, at, fromHeight, "asc");
    const anchor = await this.api.block(at);
    if (!anchor) throw new Error(`Yaci does not retain required block ${at}`);
    try {
      return await this.readTransactionsFor(path, at, fromHeight, "desc");
    } catch (error) {
      if (!(error instanceof YaciRestPageDriftError)) throw error;
      // New rows shift descending LIMIT/OFFSET pages. Discard that scan and
      // restart forwards, where appends leave existing offsets unchanged.
      this.reset();
      try {
        await this.assertCanonical(anchor);
        const transactions = await this.readTransactionsFor(
          path,
          at,
          fromHeight,
          "asc",
        );
        await this.assertCanonical(anchor);
        return transactions;
      } finally {
        this.reset();
      }
    }
  }

  private async readTransactionsFor(
    path: string,
    at: number,
    fromHeight: number,
    order: "asc" | "desc",
  ): Promise<RestTransaction[]> {
    const transactions = new Map<string, RestTransaction>();
    let previous: number | undefined;
    for await (const row of this.pages(path, order)) {
      const number = height(row.block_height ?? row.block_number);
      if (
        previous !== undefined &&
        (order === "desc" ? number > previous : number < previous)
      )
        throw new Error("Yaci transaction history is not ordered");
      previous = number;
      if (number < fromHeight) {
        if (order === "desc") break;
        continue;
      }
      if (number > at) {
        if (order === "asc") break;
        continue;
      }
      const txHash = hash(row.tx_hash);
      const tx = (await this.blockTransactions(number)).find(
        (candidate) => candidate.hash === txHash,
      );
      if (!tx)
        throw new Error(
          "Yaci history transaction is missing from its raw block",
        );
      if (tx.valid) transactions.set(txHash, tx);
    }
    return [...transactions.values()].sort(
      (a, b) => a.block.number - b.block.number || a.index - b.index,
    );
  }

  async policyUnits(policy: string): Promise<string[]> {
    if (!/^[0-9a-f]{56}$/i.test(policy))
      throw new Error("Invalid history policy");
    const units = new Set<string>();
    for await (const row of this.pages(`assets/policy/${policy}/history`)) {
      const unit = row.unit;
      if (
        typeof unit !== "string" ||
        !unit.startsWith(policy) ||
        !/^(?:[0-9a-f]{2}){28,60}$/.test(unit)
      )
        throw new Error("Invalid Yaci policy asset");
      units.add(unit);
    }
    return [...units];
  }

  async outputs(
    filter: RestOutputFilter,
    at: number,
    fromHeight = 0,
  ): Promise<RestOutput[]> {
    if (
      !/^[0-9a-f]{56}$/i.test(filter.policy) ||
      (filter.unit &&
        (!/^(?:[0-9a-f]{2}){28,60}$/i.test(filter.unit) ||
          !filter.unit.startsWith(filter.policy)))
    )
      throw new Error("Invalid history asset filter");
    const units = filter.unit
      ? [filter.unit]
      : await this.policyUnits(filter.policy);
    const found = new Map<string, RestOutput>();
    for (const unit of units)
      for (const tx of await this.transactionsFor(
        `assets/${unit}/transactions`,
        at,
        fromHeight,
      )) {
        for (const output of tx.outputs) {
          if (filter.address && output.address !== filter.address) continue;
          if (
            filter.outRef &&
            (output.tx_hash !== filter.outRef.txHash ||
              output.output_index !== filter.outRef.outputIndex)
          )
            continue;
          if (
            output.amounts.some(
              (amount) => amount.unit === unit && amount.quantity === "1",
            )
          )
            found.set(`${output.tx_hash}#${output.output_index}`, output);
        }
      }
    if (filter.unspent) {
      // Asset history lists producing transactions. Address history also includes
      // consumers with no replacement NFT output, including burns and cancellation.
      // A consumer cannot precede the output it spends. Keep the creation
      // block itself because a later transaction in that block can consume it.
      const addresses = new Map<string, number>();
      for (const output of found.values())
        addresses.set(
          output.address,
          Math.min(addresses.get(output.address) ?? output.block, output.block),
        );
      for (const [address, firstOutputHeight] of addresses)
        for await (const tx of this.spendCandidates(
          address,
          at,
          firstOutputHeight,
        )) {
          for (const input of tx.inputs) found.delete(ref(input));
        }
    }
    return [...found.values()].sort(
      (a, b) =>
        a.block - b.block ||
        a.tx_index - b.tx_index ||
        a.output_index - b.output_index,
    );
  }
}
