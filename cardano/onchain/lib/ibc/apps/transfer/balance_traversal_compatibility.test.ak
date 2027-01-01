use aiken/builtin
use aiken/collection/list
use aiken/collection/pairs
use aiken/crypto
use aiken/fuzz
use aiken/primitive/bytearray
use aiken/primitive/int
use cardano/address
use cardano/assets
use cardano/transaction.{
  InlineDatum, Input, Output, OutputReference, Transaction,
}
use ibc/apps/transfer/packet_accounting as accounting
use ibc/apps/transfer/packet_batch.{
  Acknowledge, BatchOperation, LaneInputUpdate, Receive, Reject, SendBatch,
  Timeout, TimeoutOnClose, TransferIntent,
}
use ibc/apps/transfer/types/fungible_token_packet_data.{FungibleTokenPacketData}
use ibc/client/ics_007_tendermint_client/height.{Height}
use ibc/core/ics_004/packet_balances
use ibc/core/ics_004/packet_lane_datum.{PacketLaneDatum}
use ibc/core/ics_004/packet_lanes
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
  let lower_count =
    position % (
      count + if present {
        0
      } else {
        1
      }
    )
  let lower =
    list.map(
      list.range(1, lower_count),
      fn(i) { Pair(builtin.integer_to_bytearray(True, 32, i), 100) },
    )
  let upper =
    list.map(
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
  let fits =
    when expected is {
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
  let (
    count,
    position,
    requested_present,
    returning,
    old_amount,
    amount,
    outstanding,
    cancel,
  ) = inputs
  let denom =
    if returning {
      "transfer/channel-7/coin"
    } else {
      "coin"
    }
  let target =
    crypto.sha2_256(
      if returning {
        "coin"
      } else {
        "transfer/channel-0/coin"
      },
    )
  let present = requested_present && count > 0
  let delta =
    if returning {
      -amount
    } else if amount > max_mint {
      0
    } else {
      amount
    }
  let value =
    if cancel && delta != 0 {
      -delta
    } else if old_amount == 0 {
      1
    } else {
      old_amount
    }
  let entries =
    balances(
      count,
      position,
      target,
      if present {
        Some(value)
      } else {
        None
      },
    )
  let old =
    PacketLaneDatum {
      ..lane,
      balances: entries,
      commitments: when outstanding is {
        0 -> []
        1 -> [Pair(1, #"ab")]
        _ -> [Pair(1, #"ab"), Pair(17, #"ab")]
      },
    }
  let op =
    Receive {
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
  let final_amount =
    if present {
      value + delta
    } else {
      delta
    }
  let expected =
    if final_amount == 0 && ( !present || outstanding == 0 ) {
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

type Outgoing {
  amount: Int,
  data: FungibleTokenPacketData,
  packet: Packet,
}

fn outgoing(sequence: Int, denom: ByteArray, amount: Int) -> Outgoing {
  let data =
    FungibleTokenPacketData {
      denom,
      amount: builtin.encode_utf8(int.to_string(amount)),
      sender: "alice",
      receiver: "bob",
      memo: "",
    }
  Outgoing {
    amount,
    data,
    packet: Packet {
      ..packet,
      sequence,
      source_channel: "channel-0",
      destination_channel: "channel-7",
      data: fungible_token_packet_data.get_v10_bytes(data),
    },
  }
}

// These are the inputs read by balance_after. Lane witnesses and payment
// authorization are checked separately by the batch and spending validators.
fn send_batch(sent: List<Outgoing>) -> (Transaction, BatchOperation) {
  let inputs =
    list.indexed_map(
      sent,
      fn(i, item) {
        let intent =
          TransferIntent {
            port_id: "transfer",
            channel_id: "channel-0",
            owner: "alice",
            data: item.data,
            timeout_timestamp: item.packet.timeout_timestamp,
          }
        Input {
          output_reference: OutputReference { ..ref, output_index: i + 1 },
          output: Output {
            address: address.from_verification_key(""),
            value: assets.zero,
            datum: InlineDatum(intent),
            reference_script: None,
          },
        }
      },
    )
  (
    Transaction { ..transaction.placeholder, inputs },
    SendBatch {
      sequencer_ref: ref,
      intents: list.map(inputs, fn(input) { input.output_reference }),
      packets: list.map(sent, fn(item) { item.packet }),
      lanes: [],
    },
  )
}

fn total(sent: List<Outgoing>) -> Int {
  list.foldl(sent, 0, fn(item, sum) { sum + item.amount })
}

test batch_sends_conserve_balances_across_lanes(
  sample via fuzz.tuple5(
    fuzz.int_between(1, 65535),
    fuzz.one_of([1, 2, 16]),
    fuzz.bool(),
    fuzz.one_of([0, 7, 8]),
    fuzz.list_between(fuzz.int_between(1, 1000000), 1, 5),
  ),
) {
  let (first, count, voucher, size, amounts) = sample
  let denom =
    if voucher {
      "transfer/channel-0/coin"
    } else {
      "coin"
    }
  let sign =
    if voucher {
      -1
    } else {
      1
    }
  let key = crypto.sha2_256(denom)
  let sent =
    list.indexed_map(amounts, fn(i, n) { outgoing(first + i, denom, n) })
  let (tx, batch) = send_batch(sent)
  let lane_for =
    fn(item: Outgoing) {
      packet_lanes.packet_lane(
        "transfer",
        "channel-0",
        item.packet.sequence,
        count,
      )
    }
  let touched = list.unique(list.map(sent, lane_for))
  let change =
    list.foldl(
      touched,
      0,
      fn(index, sum) {
        let local = list.filter(sent, fn(item) { lane_for(item) == index })
        let initial =
          if size == 8 {
            Some(100)
          } else {
            None
          }
        let old =
          PacketLaneDatum {
            ..packet_lane_datum.empty("transfer", "channel-0", index, count),
            balances: balances(size, first, key, initial),
          }
        let before =
          if size == 8 {
            100
          } else {
            0
          }
        let next =
          check_update(tx, old, batch, key, Some(before + sign * total(local)))
        expect Some(after) = pairs.get_first(next, key)
        sum + after - before
      },
    )
  when list.length(sent) is {
    1 -> fuzz.label(@"fuzz.unit.transfer.send.single")
    5 -> fuzz.label(@"fuzz.unit.transfer.send.max_batch")
    _ -> fuzz.label(@"fuzz.unit.transfer.send.partial_batch")
  }
  if list.length(touched) < list.length(sent) {
    fuzz.label(@"fuzz.unit.transfer.send.shared_lane")
  } else {
    fuzz.label(@"fuzz.unit.transfer.send.distinct_lanes")
  }
  if voucher {
    fuzz.label(@"fuzz.unit.transfer.send.burn")
  } else {
    fuzz.label(@"fuzz.unit.transfer.send.escrow")
  }
  change == sign * total(sent)
}

type Outcome {
  Accepted
  Rejected
  TimedOut
  Closed
}

fn settlement(item: Outgoing, outcome: Outcome) -> BatchOperation {
  let lane = LaneInputUpdate { input_ref: ref, updates: [] }
  let Outgoing { packet, data, .. } = item
  when outcome is {
    Accepted ->
      Acknowledge { packet, proof_height: height, proof_index: 0, lane }
    Rejected ->
      Reject {
        packet,
        data,
        err: "rejected",
        proof_height: height,
        proof_index: 0,
        lane,
        liquidity_refs: [],
      }
    TimedOut ->
      Timeout {
        packet,
        data,
        proof_height: height,
        proof_index: 0,
        lane,
        liquidity_refs: [],
      }
    Closed ->
      TimeoutOnClose {
        packet,
        data,
        proof_height: height,
        proof_index: 0,
        lane,
        liquidity_refs: [],
        proof_close_index: 1,
        counterparty_upgrade_sequence: 0,
      }
  }
}

// A send batch cancels one balance in a full lane. While any commitment
// remains the zero still occupies its slot. Only failed sends restore value.
test settlements_restore_only_refunded_packets(
  sample via fuzz.tuple4(
    fuzz.int_between(0, 3),
    fuzz.bool(),
    fuzz.bool(),
    fuzz.list_between(
      fuzz.tuple(
        fuzz.int_between(1, 1000000),
        fuzz.one_of([Accepted, Rejected, TimedOut, Closed]),
      ),
      2,
      5,
    ),
  ),
) {
  let (mode, voucher, reverse, choices) = sample
  let denom =
    if voucher {
      "transfer/channel-0/coin"
    } else {
      "coin"
    }
  let key = crypto.sha2_256(denom)
  let sign =
    if voucher {
      -1
    } else {
      1
    }
  let sent =
    list.indexed_map(
      choices,
      fn(i, choice) { outgoing(i + 1, denom, choice.1st) },
    )
  let (tx, batch) = send_batch(sent)
  let starting = -sign * total(sent)
  let old =
    PacketLaneDatum {
      ..packet_lane_datum.empty("transfer", "channel-0", 0, 1),
      balances: balances(8, 4, key, Some(starting)),
    }
  let reserved =
    PacketLaneDatum {
      ..old,
      balances: check_update(tx, old, batch, key, Some(0)),
      commitments: list.map(
        sent,
        fn(item) {
          Pair(item.packet.sequence, packet.commit_packet(item.packet))
        },
      ),
    }
  // Explicitly sample all acknowledgements so reaching the final release
  // doesn't depend on drawing a run of up to five successes.
  let outcomes =
    list.map(
      choices,
      fn(choice) {
        if mode == 0 {
          Accepted
        } else {
          choice.2nd
        }
      },
    )
  let steps = list.zip(sent, outcomes)
  let steps =
    if reverse {
      list.reverse(steps)
    } else {
      steps
    }
  expect [(_, first), ..] = steps
  when first is {
    Accepted -> fuzz.label(@"fuzz.model.transfer.settle.ack")
    Rejected -> fuzz.label(@"fuzz.model.transfer.settle.reject")
    TimedOut -> fuzz.label(@"fuzz.model.transfer.settle.timeout")
    Closed -> fuzz.label(@"fuzz.model.transfer.settle.close")
  }
  let (final, _) =
    list.foldl(
      steps,
      (reserved, 0),
      fn(step, state) {
        let (item, result) = step
        let (prior, refunds) = state
        let remaining =
          pairs.delete_first(prior.commitments, item.packet.sequence)
        let refunded =
          if result == Accepted {
            refunds
          } else {
            refunds + item.amount
          }
        let expected =
          if refunded == 0 && remaining == [] {
            None
          } else {
            Some(-sign * refunded)
          }
        let next =
          check_update(
            transaction.placeholder,
            prior,
            settlement(item, result),
            key,
            expected,
          )
        (
          PacketLaneDatum { ..prior, balances: next, commitments: remaining },
          refunded,
        )
      },
    )
  let delivered =
    list.foldl(
      steps,
      0,
      fn(step, sum) {
        let (item, result) = step
        if result == Accepted {
          sum + item.amount
        } else {
          sum
        }
      },
    )
  if reverse {
    fuzz.label(@"fuzz.model.transfer.settle.reverse")
  } else {
    fuzz.label(@"fuzz.model.transfer.settle.forward")
  }
  if delivered == total(sent) {
    fuzz.label(@"fuzz.model.transfer.settle.released_zero")
  } else {
    fuzz.label(@"fuzz.model.transfer.settle.refunded")
  }
  packet_balances.get(final.balances, key) == starting + sign * delivered
}
