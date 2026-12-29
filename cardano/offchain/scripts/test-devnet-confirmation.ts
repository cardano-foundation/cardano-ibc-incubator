// Run with the registration signer's actual Deno permissions. No wallet key
// or node is needed to confirm an already submitted transaction through Kupo.
import type { LucidEvolution } from "@lucid-evolution/lucid";
import { assertEquals } from "@std/assert";
import { awaitWalletTx } from "../src/utils.ts";

const txHash = "ab".repeat(32);
const requests: string[] = [];
const kupo = Deno.serve(
  { hostname: "127.0.0.1", port: 0, onListen() {} },
  (request) => {
    const url = new URL(request.url);
    requests.push(url.pathname + url.search);
    return Response.json([{ transaction_id: txHash }]);
  },
);
try {
  Deno.env.set("KUPO_URL", `http://127.0.0.1:${kupo.addr.port}`);
  Deno.env.delete("KUPO_API_KEY");
  const lucid = {
    wallet: () => ({ address: () => Promise.resolve("fixture") }),
  } as unknown as LucidEvolution;
  await awaitWalletTx(lucid, txHash, 10, 3000);
  assertEquals(requests, [`/matches/*@${txHash}?unspent`]);
} finally {
  await kupo.shutdown();
}
