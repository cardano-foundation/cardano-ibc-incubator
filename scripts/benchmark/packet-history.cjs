// Run from a checkout with the local TypeScript packages built. The generator
// runs in a separate process so its reference tree is absent from peak RSS.
const assert = require('node:assert/strict')
const { createHash } = require('node:crypto')
const { execFileSync } = require('node:child_process')
const { mkdtempSync, rmSync, statSync } = require('node:fs')
const { createRequire } = require('node:module')
const { tmpdir } = require('node:os')
const { join, resolve } = require('node:path')
const { setImmediate: yieldTurn } = require('node:timers/promises')
const { deserialize, serialize } = require('node:v8')

const runtime = createRequire(resolve('packages/cardano-ibc-tx-builder-runtime/package.json'))
const { PacketLaneHistoryStore, PacketLaneTree } = runtime('./dist/packetLaneTransactions.js')
const { packetLaneTokenName } = runtime('@cardano-ibc/tx-builder/dist/packet-lanes')
const { Constr, Data, fromText } = runtime('@lucid-evolution/lucid')
const ack = createHash('sha256').update('{"result":"AQ=="}').digest('hex')
const statePolicy = '11'.repeat(28)
const batchPolicy = '22'.repeat(28)
const unit = statePolicy + packetLaneTokenName('transfer', 'channel-0', 0, 1)
const key = (kind, sequence) => `${kind}/ports/transfer/channels/channel-0/sequences/${sequence}`
const record = (...fields) => new Constr(0, fields)

function generate(count) {
  const tree = new PacketLaneTree()
  const txs = []
  for (let i = 0; i <= count; i++) {
    const n = BigInt(i)
    const txHash = (n + 1n).toString(16).padStart(64, '0')
    const inputs = []
    const redeemers = []
    if (i) {
      const previous = txs[i - 1].txHash
      inputs.push({ txHash: previous, outputIndex: 0 })
      tree.set(key('receipts', n), '01')
      tree.set(key('acks', n), ack)
      const packet = record(n, fromText('transfer'), fromText('channel-7'), fromText('transfer'),
        fromText('channel-0'), fromText('{"denom":"inj","amount":"1","sender":"alice","receiver":"bob"}'), record(0n, 0n), 1n)
      const update = record(record(previous, 0n), [record(0n, [])])
      const operation = new Constr(5, [packet, record(), record(1n, n), record(), update, []])
      redeemers.push({ type: 'mint', index: 0, data: Data.to(record(record('', ''), operation, record())) })
    }
    const datum = Data.to(record(fromText('transfer'), fromText('channel-0'), 0n, 1n, n,
      tree.getRoot(), new Map(), [], new Map(), record(0n, 0n), record(0n, 0n), new Map()))
    const output = { txHash, outputIndex: 0, address: 'lane', assets: { lovelace: 5000000n, [unit]: 1n }, datum }
    txs.push({ txHash, inputs, outputs: [output], mint: new Map(i ? [] : [[unit, 1n]]),
      mintPolicies: [i ? batchPolicy : statePolicy], redeemers })
  }
  return txs
}

async function benchmark(directory, txs, mode, memory) {
  const path = memory ? ':memory:' : join(directory, 'history.db')
  const store = new PacketLaneHistoryStore(path)
  let history = store.empty(unit, batchPolicy)
  const readers = []
  const staged = []
  const start = performance.now()
  for (const [blockNo, tx] of txs.entries()) {
    history.apply(tx)
    if (staged.length === store.maxVersions) staged.shift()
    const checkpoint = { unit, batchPolicy, history: history.clone(), blockNo, blockHash: 'aa'.repeat(32), txIndex: 0 }
    staged.push(checkpoint)
    if (mode !== 'cold' || blockNo === txs.length - 1) {
      store.publish(staged)
      staged.length = 0
    }
    if (mode === 'mixed' && blockNo > 0) {
      // Roll back the latest block, then include its receive under a different anchor.
      if (blockNo % 128 === 0) {
        store.discard(checkpoint)
        history = store.find(unit, batchPolicy, txs[blockNo - 1].outputs[0]).history
        history.apply(tx)
        store.publish([{ ...checkpoint, history, blockHash: 'bb'.repeat(32) }])
      }
      const reader = history.at(tx.outputs[0])
      const proposal = reader.clone()
      proposal.set(key('receipts', blockNo + 1), '01')
      proposal.set(key('acks', blockNo + 1), ack)
      assert.equal(reader.get(key('acks', blockNo + 1)), undefined)
      // Hold one root beyond eviction and issue overlapping proof requests.
      if (blockNo === 1) readers.push(reader)
      if (blockNo % 64 === 0) {
        readers.push(reader)
        if (readers.length > 4) readers.splice(1, 1)
        await Promise.all(readers.map(async ({ tree }) => {
          await yieldTurn()
          assert.ok(tree.verifyProof(tree.generateProof(key('acks', 1))))
        }))
      }
    }
    await yieldTurn()
  }
  const replaySeconds = (performance.now() - start) / 1000
  const peakRssMiB = process.resourceUsage().maxRSS / 1024
  const target = txs.at(-1).outputs[0]
  const db = history.at(target).tree.store.db
  const checkpoints = db.prepare('SELECT count(*) AS n FROM packet_lane_versions').get().n
  assert.equal(checkpoints, Math.min(txs.length, store.maxVersions ?? Infinity))
  const closeStart = performance.now()
  store.close()
  const closeMs = performance.now() - closeStart
  const result = { receives: txs.length - 1, mode, memory, replaySeconds, peakRssMiB, checkpoints, closeMs }
  if (!memory) {
    const reopen = performance.now()
    const next = new PacketLaneHistoryStore(path)
    const tree = next.find(unit, batchPolicy, target).history.at(target).tree
    assert.ok(tree.verifyProof(tree.generateProof(key('acks', 1))))
    result.reopenAndProofMs = performance.now() - reopen
    const db = tree.store.db
    const cleanup = performance.now()
    if (db.prepare("SELECT 1 FROM pragma_table_info('ibc_versioned_nodes') WHERE name='refs'").get()) {
      const pending = db.prepare('SELECT 1 FROM ibc_versioned_nodes WHERE refs = 0 LIMIT 1')
      while (pending.get()) {
        if (performance.now() - cleanup > 300000) throw new Error('Cleanup did not finish')
        await yieldTurn()
      }
    }
    result.cleanupSeconds = (performance.now() - cleanup) / 1000
    assert.ok(tree.verifyProof(tree.generateProof(key('acks', txs.length - 1))))
    result.reusableMiB = db.prepare('PRAGMA freelist_count').get().freelist_count *
      db.prepare('PRAGMA page_size').get().page_size / 1048576
    next.close()
    result.fileMiB = statSync(path).size / 1048576
  }
  console.log(JSON.stringify(result, (_, value) => typeof value === 'number' ? +value.toFixed(2) : value))
}

async function main() {
  const [, , count = '2000', mode = 'live', storage = 'disk'] = process.argv
  assert.ok(Number.isSafeInteger(+count) && +count > 0)
  if (mode === 'generate') return process.stdout.write(serialize(generate(+count)))
  assert.ok(['live', 'cold', 'mixed'].includes(mode) && ['memory', 'disk'].includes(storage))
  const dir = mkdtempSync(join(tmpdir(), 'packet-history-'))
  try {
    const data = execFileSync(process.execPath, [__filename, count, 'generate'], { maxBuffer: 256 * 1024 * 1024 })
    await benchmark(dir, deserialize(data), mode, storage === 'memory')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}
main().catch(error => {
  console.error(error)
  process.exitCode = 1
})
