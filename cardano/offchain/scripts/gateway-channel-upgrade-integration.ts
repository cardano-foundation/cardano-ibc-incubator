import { assertEquals } from "@std/assert";
import { SLOT_CONFIG_NETWORK } from "@lucid-evolution/lucid";
import { deploymentScenario } from "../src/testing/shutdown-model.ts";

// Deploy the actual applied scripts once. Node receives an isolated ledger
// snapshot and seeds each upgrade's authenticated pre-existing channel state.
const fixture = await deploymentScenario();
try {
  const child = new Deno.Command("node", {
    cwd: new URL("../../gateway/", import.meta.url),
    args: [
      "-r",
      "ts-node/register/transpile-only",
      "-r",
      "tsconfig-paths/register",
      "src/scripts/test/channel-upgrade-composition.ts",
    ],
    stdin: "piped",
    stdout: "inherit",
    stderr: "inherit",
  }).spawn();
  const writer = child.stdin.getWriter();
  await writer.write(new TextEncoder().encode(JSON.stringify(
    {
      deployment: fixture.deployment,
      signer: fixture.address,
      seedPhrase: fixture.seedPhrase,
      slotConfig: fixture.lucid.config().slotConfig ??
        SLOT_CONFIG_NETWORK.Custom,
      emulator: {
        ledger: fixture.emulator.ledger,
        chain: fixture.emulator.chain,
        time: fixture.emulator.time,
        slot: fixture.emulator.slot,
        blockHeight: fixture.emulator.blockHeight,
        protocolParameters: fixture.emulator.protocolParameters,
      },
    },
    function (key, value) {
      const original = this[key];
      return typeof original === "bigint"
        ? { bigint: String(original) }
        : value;
    },
  )));
  await writer.close();
  assertEquals(
    (await child.status).code,
    0,
    "Composed Gateway channel upgrades failed",
  );
} finally {
  fixture.dispose();
}
