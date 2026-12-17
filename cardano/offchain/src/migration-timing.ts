import type { LucidEvolution } from "@lucid-evolution/lucid";
import { queryLedgerValidityWindow } from "./external_cardano.ts";

// The on-chain governance delay is measured in ledger time.
export function migrationTiming(lucid: LucidEvolution, ogmiosUrl: string) {
  return queryLedgerValidityWindow(lucid, ogmiosUrl, 300_000);
}
