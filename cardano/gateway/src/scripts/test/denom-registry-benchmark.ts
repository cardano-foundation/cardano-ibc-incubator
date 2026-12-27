import * as fs from 'fs';
import { Logger, Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';
import configuration from '../../config';
import { loadBridgeConfigFromEnv } from '../../config/bridge-manifest';
import { DenomTraceService } from '../../query/services/denom-trace.service';
import { registrationBucket, VoucherRegistrations } from '@cardano-ibc/tx-builder-runtime/voucherRegistration';
import { ICS23MerkleTree } from '@cardano-ibc/tx-builder-runtime/ics23MerkleTree';
import { buildVoucherDenomHashFromFullDenom } from '@cardano-ibc/trace-registry';
import { encodeTraceRegistryRedeemer } from '../../shared/types/trace-registry';
import * as Lucid from '@lucid-evolution/lucid';
import { LucidModule } from '../../shared/modules/lucid/lucid.module';

type BenchmarkArgs = {
  bucket?: number;
  json: boolean;
  summaryOnly: boolean;
  simulatedInserts: number;
};

const bridgeConfigFileReader = {
  readFileSync(path: string, _encoding: string) {
    return fs.readFileSync(path, 'utf8');
  },
};

@Module({
  imports: [
    ConfigModule.forRoot({
      load: [configuration, () => loadBridgeConfigFromEnv(process.env, bridgeConfigFileReader)],
      ignoreEnvFile: true,
      isGlobal: true,
    }),
    LucidModule,
  ],
  providers: [Logger, DenomTraceService],
})
class DenomRegistryBenchmarkModule {}

function parseArgs(argv: string[]): BenchmarkArgs {
  let bucket: number | undefined;
  let json = false;
  let summaryOnly = false;
  let simulatedInserts = 256;

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--bucket') {
      const raw = argv[index + 1];
      if (!raw) {
        throw new Error('Missing value for --bucket');
      }
      bucket = Number(raw);
      index += 1;
      continue;
    }

    if (arg === '--simulated-inserts') {
      const raw = argv[index + 1];
      if (!raw) {
        throw new Error('Missing value for --simulated-inserts');
      }
      simulatedInserts = Number(raw);
      index += 1;
      continue;
    }

    if (arg === '--json') {
      json = true;
      continue;
    }

    if (arg === '--summary-only') {
      summaryOnly = true;
      continue;
    }

    if (arg === '--help' || arg === '-h') {
      printUsage();
      process.exit(0);
    }

    throw new Error(`Unknown argument: ${arg}`);
  }

  if (bucket !== undefined && (!Number.isInteger(bucket) || bucket < 0 || bucket > 15)) {
    throw new Error(`--bucket must be an integer between 0 and 15, received ${String(bucket)}`);
  }
  if (!Number.isInteger(simulatedInserts) || simulatedInserts < 0) {
    throw new Error(`--simulated-inserts must be a non-negative integer, received ${String(simulatedInserts)}`);
  }

  return { bucket, json, summaryOnly, simulatedInserts };
}

function printUsage(): void {
  console.log(`Usage: npm run benchmark:denom-registry -- [--bucket 0-15] [--simulated-inserts N] [--summary-only] [--json]

Runs a live on-chain registry summary plus a registration proof size simulation for one bucket.
This mode does not submit voucher-mint transactions; it projects the fixed shard entry/CBOR
limits and reports when the bucket's archived-shard admission limit is exhausted.`);
}

async function simulate(hashes: string[], bucket: number, count: number) {
  const tree = new ICS23MerkleTree();
  for (const hash of hashes) {
    if (registrationBucket(hash) === bucket) tree.set(hash.toUpperCase(), '01');
  }
  const index = new VoucherRegistrations();
  let root = tree.getRoot();
  let peakRedeemerBytes = 0;
  let candidate = 0;
  for (let i = 0; i < count; i++) {
    let fullDenom: string;
    let hash: string;
    do {
      fullDenom = `transfer/channel-${bucket}/simulation-${candidate++}`;
      hash = buildVoucherDenomHashFromFullDenom(fullDenom);
    } while (registrationBucket(hash) !== bucket || tree.get(hash.toUpperCase()));
    const proof = await index.prepare(hash, root, async () => hashes);
    root = proof.root;
    const redeemer = encodeTraceRegistryRedeemer({ voucher_hash: hash, full_denom: fullDenom, ...proof }, Lucid);
    peakRedeemerBytes = Math.max(peakRedeemerBytes, redeemer.length / 2);
  }
  return { bucket, simulatedInserts: count, peakRedeemerBytes, root };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const app = await NestFactory.createApplicationContext(DenomRegistryBenchmarkModule, {
    logger: args.json ? false : ['error', 'warn', 'log'],
  });

  try {
    const denomTraceService = app.get(DenomTraceService);
    const hashes = await denomTraceService.registrationHashes();
    const buckets = Array.from({ length: 16 }, (_, bucketIndex) => ({ bucketIndex, totalEntries: 0 }));
    for (const hash of hashes) buckets[registrationBucket(hash)].totalEntries++;
    const summary = { totalEntries: hashes.length, buckets };
    const target = args.bucket ?? buckets.reduce((a, b) => (a.totalEntries >= b.totalEntries ? a : b)).bucketIndex;
    const simulation = args.summaryOnly ? null : await simulate(hashes, target, args.simulatedInserts);
    if (args.json) console.log(JSON.stringify({ summary, simulation }, null, 2));
    else {
      console.table(buckets);
      if (simulation) console.log(simulation);
    }
  } finally {
    await app.close();
  }
}

main().catch((error) => {
  console.error(`Denom-registry benchmark failed: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
