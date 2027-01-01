use aiken/builtin
use aiken/collection/list
use aiken/collection/pairs
use aiken/crypto
use aiken/fuzz
use aiken/primitive/bytearray
use aiken/primitive/int
use cardano/transaction.{OutputReference, Transaction}
use ibc/apps/transfer/packet_accounting as accounting
use ibc/apps/transfer/packet_batch.{BatchOperation, LaneInputUpdate, Receive}
use ibc/apps/transfer/types/fungible_token_packet_data.{FungibleTokenPacketData}
use ibc/client/ics_007_tendermint_client/height.{Height}
use ibc/core/ics_004/packet_balances
use ibc/core/ics_004/packet_lane_datum.{PacketLaneDatum}
use ibc/core/ics_004/types/packet.{Packet}
use ibc/testing/packet_accounting_reference as reference

const ref =
  OutputReference {
    transaction_id: #"abababababababababababababababababababababababababababababababab",
    output_index: 0,
  }

const height = Height { revision_number: 0, revision_height: 1 }

const packet =
  Packet {
    sequence: 1,
    source_port: "transfer",
    source_channel: "channel-7",
    destination_port: "transfer",
    destination_channel: "channel-0",
    data: #"",
    timeout_height: height,
    timeout_timestamp: 1,
  }

const lane = packet_lane_datum.empty("transfer", "channel-0", 1, 16)

// Keep the protocol limits independent of the implementation under test.
const max_balance = 18_446_744_073_709_551_615

const max_mint = 9_223_372_036_854_775_807

fn balances(
  count: Int,
  position: Int,
  target: ByteArray,
  initial: Option<Int>,
) -> Pairs<ByteArray, Int> {
  let present = initial != None
  let lower_count = position % (
    count + if present {
      0
    } else {
      1
    }
  )
  let lower = list.map(
    list.range(1, lower_count),
    fn(i) { Pair(builtin.integer_to_bytearray(True, 32, i), 100) },
  )
  let upper = list.map(
    list.range(
      1,
      count - lower_count - if present {
        1
      } else {
        0
      },
    ),
    fn(i) {
      Pair(
        builtin.cons_bytearray(255, builtin.integer_to_bytearray(True, 31, i)),
        -100,
      )
    },
  )
  when initial is {
    Some(value) -> list.concat(lower, [Pair(target, value), ..upper])
    None -> list.concat(lower, upper)
  }
}

// The expected amount comes from the packet history. Check the rest of the map
// separately so a change to another asset cannot offset an incorrect delta.
fn check_update(
  tx: Transaction,
  old: PacketLaneDatum,
  op: BatchOperation,
  target: ByteArray,
  expected: Option<Int>,
) -> Pairs<ByteArray, Int> {
  let actual = accounting.balance_after(tx, old, op)
  expect actual == reference.balance_after(tx, old, op)
  expect pairs.get_first(actual, target) == expected
  expect
    pairs.delete_first(actual, target) == pairs.delete_first(
      old.balances,
      target,
    )
  let keys = pairs.keys(actual)
  expect keys == list.sort(list.unique(keys), bytearray.compare)
  let fits = when expected is {
    None -> True
    Some(n) -> n >= -max_balance && n <= max_balance
  }
  expect
    packet_balances.within_capacity(actual) == (
      list.length(keys) <= 8 && fits
    )
  actual
}

// Canonical maps of up to eight keys with a chosen hit or insertion position.
test sorted_updates_match_reference(
  inputs via fuzz.tuple8(
    fuzz.either(fuzz.int_between(0, 8), fuzz.one_of([0, 7, 8])),
    fuzz.int_between(0, 8),
    fuzz.bool(),
    fuzz.bool(),
    fuzz.int_between(-10000, 10000),
    fuzz.either(
      fuzz.int_between(1, 10000),
      fuzz.one_of([1, max_mint, 9_223_372_036_854_775_808, max_balance]),
    ),
    fuzz.int_between(0, 2),
    fuzz.bool(),
  ),
) {
  let
      (
        count,
        position,
        requested_present,
        returning,
        old_amount,
        amount,
        outstanding,
        cancel,
      )
    = inputs
  let denom = if returning {
    "transfer/channel-7/coin"
  } else {
    "coin"
  }
  let target = crypto.sha2_256(
    if returning {
      "coin"
    } else {
      "transfer/channel-0/coin"
    },
  )
  let present = requested_present && count > 0
  let delta = if returning {
    -amount
  } else if amount > max_mint {
    0
  } else {
    amount
  }
  let value = if cancel && delta != 0 {
    -delta
  } else if old_amount == 0 {
    1
  } else {
    old_amount
  }
  let entries = balances(
    count,
    position,
    target,
    if present {
      Some(value)
    } else {
      None
    },
  )
  let old = PacketLaneDatum {
    ..lane,
    balances: entries,
    commitments: when outstanding is {
      0 -> []
      1 -> [Pair(1, #"ab")]
      _ -> [Pair(1, #"ab"), Pair(17, #"ab")]
    },
  }
  let op = Receive {
    packet,
    data: FungibleTokenPacketData {
      denom,
      amount: builtin.encode_utf8(int.to_string(amount)),
      sender: "alice",
      receiver: "bob",
      memo: #"",
    },
    proof_height: height,
    proof_index: 0,
    lane: LaneInputUpdate { input_ref: ref, updates: [] },
    liquidity_refs: [],
  }
  let final_amount = if present {
    value + delta
  } else {
    delta
  }
  let expected = if final_amount == 0 && ( !present || outstanding == 0 ) {
    None
  } else {
    Some(final_amount)
  }
  let actual = check_update(transaction.placeholder, old, op, target, expected)
  when count is {
    0 -> fuzz.label(@"fuzz.unit.transfer.balance_update.empty")
    7 -> fuzz.label(@"fuzz.unit.transfer.balance_update.nearly_full")
    8 -> fuzz.label(@"fuzz.unit.transfer.balance_update.full")
    _ -> fuzz.label(@"fuzz.unit.transfer.balance_update.partial")
  }
  if amount == max_mint {
    fuzz.label(@"fuzz.unit.transfer.balance_update.mint_limit")
  } else if amount > max_mint {
    fuzz.label(@"fuzz.unit.transfer.balance_update.above_mint_limit")
  } else {
    fuzz.label(@"fuzz.unit.transfer.balance_update.below_mint_limit")
  }
  if present {
    fuzz.label(@"fuzz.unit.transfer.balance_update.existing_key")
  } else {
    fuzz.label(@"fuzz.unit.transfer.balance_update.new_key")
  }
  if present && final_amount == 0 {
    if outstanding > 0 {
      fuzz.label(@"fuzz.unit.transfer.balance_update.reserved_zero")
    } else {
      fuzz.label(@"fuzz.unit.transfer.balance_update.released_zero")
    }
  } else {
    fuzz.label(@"fuzz.unit.transfer.balance_update.ordinary_delta")
  }
  list.length(entries) == count && (
    outstanding > 0 || list.all(actual, fn(entry) { entry.2nd != 0 })
  )
}
