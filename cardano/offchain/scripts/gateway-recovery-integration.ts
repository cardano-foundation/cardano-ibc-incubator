import { assertEquals } from "@std/assert";
import { fixture } from "./consensus-history.test.ts";

// Keep the governed script fixture in Deno and run Gateway in its Node runtime.
// Only chain state and indexed history cross the process boundary.
const gateway = new URL("../../gateway/", import.meta.url);
for (const frozen of [false, true]) {
  const context = await fixture(
    1,
    true,
    frozen,
    false,
    false,
    true,
    false,
    true,
    undefined,
    undefined,
    undefined,
    frozen,
  );
  await context.recover(undefined, true, async (input) => {
    const child = new Deno.Command("node", {
      cwd: gateway,
      args: [
        "-r",
        "ts-node/register/transpile-only",
        "-r",
        "tsconfig-paths/register",
        "src/scripts/test/governed-recovery.ts",
      ],
      stdin: "piped",
      stdout: "piped",
      stderr: "inherit",
    }).spawn();
    const writer = child.stdin.getWriter();
    await writer.write(new TextEncoder().encode(JSON.stringify(
      {
        deployment: input.deployment,
        references: input.references,
        client: input.client,
        substitute: input.substitute,
        host: input.host,
        executorAddress: input.executorAddress,
        histories: input.histories,
        insertion: input.insertion,
        emulator: {
          ledger: input.emulator.ledger,
          chain: input.emulator.chain,
          time: input.emulator.time,
          slot: input.emulator.slot,
          blockHeight: input.emulator.blockHeight,
          protocolParameters: input.emulator.protocolParameters,
        },
      },
      function (key, value) {
        const original = this[key];
        return typeof original === "bigint"
          ? { bigint: original.toString() }
          : value;
      },
    )));
    await writer.close();
    const output = await child.output();
    assertEquals(output.code, 0, "Gateway recovery failed");
    const cbor = new TextDecoder().decode(output.stdout).trim();
    // Submission below signs exactly the transaction returned by recoverClient.
    return input.lucid.fromTx(cbor);
  });
}
console.log(
  "Gateway recovery passed compiled evaluation and submission for expired and frozen clients",
);
