import { assertEquals } from "@std/assert";
import { runOperatorPopulation } from "./testing/migration-operator.ts";

Deno.test("one activation preserves every populated output and survives an interrupted build", async () => {
  const small = await runOperatorPopulation(2, 1, 2);
  const large = await runOperatorPopulation(32, 4, 16);
  assertEquals(small.unchangedOutputs, 5);
  assertEquals(large.unchangedOutputs, 38);
  assertEquals(large.activation.memory, small.activation.memory);
  assertEquals(large.activation.cpu, small.activation.cpu);
});
