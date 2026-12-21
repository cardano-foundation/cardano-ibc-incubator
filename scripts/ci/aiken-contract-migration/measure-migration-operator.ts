import { runOperatorPopulation } from "../../../cardano/offchain/src/testing/migration-operator.ts";
const results = [];
for (const shards of [2, 8, 32, 128, 512]) {
  const result = await runOperatorPopulation(
    shards,
    shards === 512 ? 8 : 1,
  );
  console.log(JSON.stringify(result));
  results.push(result);
}
await Deno.writeTextFile(
  Deno.args[0],
  JSON.stringify(
    {
      scope:
        "Compiled approval, drain checks and activation with seeded bridge state and published scripts. Excludes publication costs and network confirmation time.",
      results,
    },
    null,
    2,
  ) + "\n",
);
