import {
  getAddressDetails,
  validatorToScriptHash,
} from "@lucid-evolution/lucid";
import {
  buildTransferIntent,
  encode,
  variant,
} from "../src/packet-lane-transactions.ts";
import { packetLaneFixture } from "../src/testing/packet-lane-fixture.ts";

// Only the owner address leaves the local testnet. The node funds this
// output from its own genesis UTxO and later executes the same guard.
const [address, destination] = Deno.args;
const { deployment, lucid } = await packetLaneFixture(1, 1);
const guard = getAddressDetails(deployment.guardAddress).paymentCredential!;
const script = deployment.scripts.find((output) =>
  output.scriptRef && validatorToScriptHash(output.scriptRef) === guard.hash
)?.scriptRef;
if (!script) throw new Error("Missing packet guard");
lucid.selectWallet.fromAddress(address, [{
  address,
  assets: { lovelace: 20_000_000n },
  outputIndex: 0,
  txHash: "00".repeat(32),
}]);
const tx = await buildTransferIntent(lucid, deployment, {
  amount: 2_000_000n,
  receiver: "cosmos1receiver",
  timeoutTimestamp: BigInt(Date.now() + 3_600_000) * 1_000_000n,
});
const [, outputs] = await tx.chain();
const intent = outputs.find((o) => o.address === deployment.guardAddress);
if (!intent?.datum) throw new Error("Missing transfer intent");
await Deno.writeTextFile(
  destination,
  JSON.stringify({
    address: intent.address,
    lovelace: Number(intent.assets.lovelace),
    datum: intent.datum,
    cancel: encode(variant(1)),
    script: script.script,
  }),
);
