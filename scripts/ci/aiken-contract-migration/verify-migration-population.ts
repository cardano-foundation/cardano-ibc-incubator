/** Independent snapshot comparison of a quiescent handover, not a proof of
 * governance quality, ledger finality, or post-activation packet correctness. */
import { assert, assertEquals } from "@std/assert";
import { canonicalMigrationJson } from "../../../cardano/offchain/src/migration-plan.ts";

const [sourcePath, beforePath, afterPath] = Deno.args;
if (!sourcePath || !beforePath || !afterPath) {
  throw new Error(
    "Usage: verify-migration-population.ts SOURCE_JSON DRAINED_JSON AFTER_JSON",
  );
}
const source = JSON.parse(await Deno.readTextFile(sourcePath));
const before = JSON.parse(await Deno.readTextFile(beforePath));
const after = JSON.parse(await Deno.readTextFile(afterPath));
assertEquals(source.format, before.format);
assertEquals(source.genesisSha256, before.genesisSha256);
assertEquals(source.registry.phase, "Ready");
const approval = before.registry.phase.Proposed;
assertEquals(approval.proposal.Replace.mode, "Standard");
assertEquals(approval.proposal.Replace.target, after.registry.current);
assertEquals(BigInt(approval.checked_lanes), 0n);
assertEquals(before.registry, {
  ...source.registry,
  phase: before.registry.phase,
  nonce: String(BigInt(source.registry.nonce) + 1n),
});
assertEquals(before.format, "migration-rehearsal-population-v1");
assertEquals(after.format, before.format);
assertEquals(after.registry.phase, "Ready");
assertEquals(after.registry.host_policy, before.registry.host_policy);
assertEquals(after.registry.token, before.registry.token);
assertEquals(after.registry.identity, before.registry.identity);
assertEquals(after.registry.governance, before.registry.governance);
assertEquals(
  after.registry.current.compatibility,
  before.registry.current.compatibility,
);
assertEquals(
  BigInt(after.registry.current.generation),
  BigInt(before.registry.current.generation) + 1n,
);
assertEquals(after.registry.nonce, before.registry.nonce);
assertEquals(after.objects.length, before.objects.length);
assertEquals(
  new Set(after.objects.map((o: any) => o.unit)).size,
  after.objects.length,
);
assertEquals(
  after.registry.current.addresses,
  before.registry.current.addresses,
);
assertEquals(after.registry.emergency, before.registry.emergency);
assertEquals(
  after.registry.approval_authority,
  before.registry.approval_authority,
);
assert(after.registry.current.implementations.length === 5);
assert(
  after.registry.current.implementations.some((hash: string, i: number) =>
    hash !== before.registry.current.implementations[i]
  ),
);
for (const old of before.objects) {
  const next = after.objects.find((o: { unit: string }) => o.unit === old.unit);
  assertEquals(next, old, "Activation moved or modified " + old.unit);
}
function walletAssets(wallet: any) {
  const total: Record<string, bigint> = {};
  for (const utxo of wallet.utxos) {
    for (const [unit, quantity] of Object.entries(utxo.assets)) {
      if (unit !== "lovelace") {
        total[unit] = (total[unit] ?? 0n) + BigInt(quantity as string);
      }
    }
  }
  return total;
}
assertEquals(after.wallets.length, before.wallets.length);
for (const wallet of before.wallets) {
  const next = after.wallets.find((w: any) => w.address === wallet.address);
  assert(next, "Holder missing");
  assertEquals(
    walletAssets(next),
    walletAssets(wallet),
    "Existing holder asset identity/quantity changed",
  );
}
assertEquals(after.counterparty.chain, before.counterparty.chain);
assertEquals(after.counterparty.address, before.counterparty.address);
assertEquals(
  after.genesisSha256,
  before.genesisSha256,
  "Genesis provenance changed",
);
assertEquals(
  after.counterparty.escrows,
  before.counterparty.escrows,
  "Remote escrow backing changed",
);
assertEquals(
  after.counterparty.balances,
  before.counterparty.balances,
  "Counterparty voucher balances changed during handover",
);
console.log(canonicalMigrationJson({
  verified: true,
  sourceGeneration: before.registry.current.generation,
  successorGeneration: after.registry.current.generation,
  objects: after.objects.length,
  holders: after.wallets.length,
  check:
    "Identical state output references, addresses, assets, datums and outstanding claims",
}));
