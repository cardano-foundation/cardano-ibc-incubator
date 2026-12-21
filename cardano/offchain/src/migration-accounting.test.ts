import { assert, assertEquals, assertThrows } from "@std/assert";
import { AccountingOracle } from "./testing/migration-accounting.ts";
function random(seed: number) {
  let state = seed | 0;
  return () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return state >>> 0;
  };
}

Deno.test("independent economic oracle preserves pending liabilities across an upgrade and rejects duplicate settlement", () => {
  for (const seed of [408, 462, 631, 681, 737, 0x12345678]) {
    const next = random(seed);
    const model = new AccountingOracle();
    // Both transfer directions, native success/refund and remote burn/return.
    for (let n = 0; n < 20; n++) {
      const amount = BigInt(1 + next() % 1000);
      const id = `${seed}/native/${n}`;
      model.sendNative(id, amount);
      if (n % 3 !== 0) {
        const success = n % 2 === 0;
        model.settle(id, success);
        assertThrows(
          () => model.settle(id, !success),
          Error,
          "already settled",
        );
        if (success) {
          model.burnRemoteNative(`${id}/return`, amount);
          if (n % 4 === 0) model.settle(`${id}/return`, n % 8 === 0);
        }
      }
      model.receiveForeign(`${seed}/foreign/${n}`, amount);
      assertThrows(
        () => model.receiveForeign(`${seed}/foreign/${n}`, amount),
        Error,
        "duplicate",
      );
    }
    // A second burn with the same packet ID must fail even with ample balance.
    model.burnForeign(`${seed}/duplicate-burn`, 1n);
    assertThrows(
      () => model.burnForeign(`${seed}/duplicate-burn`, 1n),
      Error,
      "duplicate",
    );
    model.settle(`${seed}/duplicate-burn`, false);
    assertThrows(
      () => model.settle(`${seed}/duplicate-burn`, false),
      Error,
      "already settled",
    );
    // Zero circulating supply still leaves a refund obligation for a pending burn.
    const burned = model.cardanoForeignVouchers;
    model.burnForeign(`${seed}/return-all`, burned);
    assertEquals(model.cardanoForeignVouchers, 0n);
    assert(model.foreignBacking > 0n);
    assertThrows(
      () => model.burnForeign(`${seed}/return-all`, 1n),
      Error,
      "insufficient",
    );
    const frozen = model.economicSnapshot();
    model.activate();
    assertEquals(model.generation, 2);
    assertEquals(model.economicSnapshot(), frozen);
    model.settle(`${seed}/return-all`, false);
    assertEquals(model.cardanoForeignVouchers, burned);
    assertThrows(
      () => model.settle(`${seed}/return-all`, false),
      Error,
      "already settled",
    );
    for (const id of [...model.pending.keys()]) {
      model.settle(id, (next() & 1) === 0);
    }
    model.check();
    const saved = model.nativeEscrow;
    model.nativeEscrow--;
    assertThrows(() => model.check(), Error, "backing mismatch");
    model.nativeEscrow = saved;
    model.check();
  }
});
