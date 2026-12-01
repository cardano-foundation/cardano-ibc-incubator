import { assertEquals, assertRejects } from "@std/assert";
import type { LucidEvolution } from "@lucid-evolution/lucid";
import { DeploymentJournal } from "./deployment-journal.ts";

Deno.test("journal preserves bigint values and rejects a changed deployment identity", async () => {
  const directory = await Deno.makeTempDir();
  const lucid = {} as LucidEvolution;
  const identity = { wallet: "first", quorum: 1n };
  const journal = await DeploymentJournal.open(directory, identity);
  try {
    await journal.value(
      "plan",
      () =>
        Promise.resolve({ amount: 42n, ports: new Map([["transfer", 1n]]) }),
    );
  } finally {
    journal.close(lucid);
  }
  try {
    await assertRejects(
      () => DeploymentJournal.open(directory, { wallet: "second", quorum: 1n }),
      Error,
      "different code, wallet",
    );
    const resumed = await DeploymentJournal.open(directory, identity);
    try {
      const value = await resumed.value(
        "plan",
        () => Promise.reject(new Error("must not replace plan")),
      );
      assertEquals(value, { amount: 42n, ports: new Map([["transfer", 1n]]) });
    } finally {
      resumed.close(lucid);
    }
  } finally {
    await Deno.remove(directory, { recursive: true });
  }
});

Deno.test("corrupt journal is not replaced with a new deployment", async () => {
  const directory = await Deno.makeTempDir();
  try {
    await Deno.writeTextFile(`${directory}/journal.json`, "{partial");
    await assertRejects(
      () => DeploymentJournal.open(directory, {}),
      SyntaxError,
    );
    assertEquals(
      await Deno.readTextFile(`${directory}/journal.json`),
      "{partial",
    );
  } finally {
    await Deno.remove(directory, { recursive: true });
  }
});

Deno.test("saved confirmations must reconcile before a completed deployment is reused", async () => {
  const directory = await Deno.makeTempDir();
  const lucid = {} as LucidEvolution;
  const journal = await DeploymentJournal.open(directory, {});
  try {
    await journal.saveTransaction("funding", {
      toHash: () => "ab".repeat(32),
      toCBOR: () => "deadbeef",
    } as any);
    await journal.confirm("ab".repeat(32));
  } finally {
    journal.close(lucid);
  }
  const resumed = await DeploymentJournal.open(directory, {});
  try {
    let checked = 0;
    await assertRejects(
      () =>
        resumed.reconcile((hash) => {
          checked++;
          assertEquals(hash, "ab".repeat(32));
          return Promise.reject(
            new Error("recorded transaction is no longer canonical"),
          );
        }),
      Error,
      "no longer canonical",
    );
    assertEquals(checked, 1);
  } finally {
    resumed.close(lucid);
    await Deno.remove(directory, { recursive: true });
  }
});
