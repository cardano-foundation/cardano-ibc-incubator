import { assertEquals } from "@std/assert";
import { runOperatorPopulation } from "./testing/migration-operator.ts";

Deno.test("one activation preserves every populated output and survives an interrupted build", async () => {
  const small = await runOperatorPopulation(2, 1);
  const large = await runOperatorPopulation(32, 4);
  assertEquals(small.checkpoints.length, 1);
  assertEquals(large.checkpoints.length, 4);
  assertEquals(small.unchangedOutputs, 5 + 16);
  assertEquals(large.unchangedOutputs, 38 + 4 * 16);
  assertEquals(large.activation.memory, small.activation.memory);
  assertEquals(large.activation.cpu, small.activation.cpu);
});
