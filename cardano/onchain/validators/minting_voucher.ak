use aiken/collection/dict
use aiken/collection/list
use aiken/collection/pairs
use aiken/crypto
use aiken/primitive/bytearray
use aiken/primitive/int
use cardano/address.{Script, from_script}
use cardano/assets.{PolicyId, quantity_of, tokens}
use cardano/transaction.{InlineDatum, Input, Spend, Transaction}
use ibc/apps/transfer/mint_voucher_redeemer.{
  MintVoucherRedeemer, PacketBatch, ReclaimMetadata, RegisterMetadata,
}
use ibc/apps/transfer/packet_batch
use ibc/apps/transfer/trace_registry.{InsertTrace, TraceRegistryRedeemer}
use ibc/apps/transfer/types/coin as transfer_coin
use ibc/apps/transfer/voucher_asset_name
use ibc/apps/transfer/voucher_metadata as voucher_metadata_datum
use ibc/auth.{AuthToken}
use ibc/core/ics_004/packet_config
use ibc/utils/shutdown
use ibc/utils/validator_utils

validator mint_voucher(
  _module_token: AuthToken,
  _directory_auth_token: AuthToken,
  voucher_metadata_script_hash: crypto.ScriptHash,
  _channel_minting_policy_id: PolicyId,
  host_state_nft_policy_id: PolicyId,
  config_token: AuthToken,
) {
  mint(
    redeemer: MintVoucherRedeemer,
    voucher_minting_policy_id: PolicyId,
    transaction: Transaction,
  ) {
    let Transaction { inputs, reference_inputs, outputs, mint, redeemers, .. } =
      transaction

    when redeemer is {
      PacketBatch -> {
        let config = packet_config.reference(transaction, config_token)
        let op = packet_batch.operation(transaction, config.batch_policy)
        when op is {
          packet_batch.SendBatch { intents, .. } -> {
            let burns =
              list.foldl(
                intents,
                dict.empty,
                fn(ref, burns) {
                  let input = packet_batch.input_at(transaction, ref)
                  expect intent: packet_batch.TransferIntent =
                    validator_utils.get_inline_datum(input.output)
                  if transfer_coin.sender_chain_is_source(
                    intent.port_id,
                    intent.channel_id,
                    intent.data.denom,
                  ) {
                    burns
                  } else {
                    expect Some(amount) = int.from_utf8(intent.data.amount)
                    // Each packet must fit a positive mint if refunded separately.
                    expect amount > 0 && amount <= packet_batch.max_voucher_mint
                    let name =
                      voucher_asset_name.voucher_user_token_name(
                        intent.data.denom,
                      )
                    let previous =
                      when dict.get(burns, name) is {
                        Some(value) -> value
                        None -> 0
                      }
                    dict.insert(burns, name, previous - amount)
                  }
                },
              )
            expect !dict.is_empty(burns)
            tokens(mint, voucher_minting_policy_id) == burns
          }
          _ -> {
            let (full_denom, data) =
              when op is {
                packet_batch.Receive { packet, data, .. } -> {
                  expect
                    !transfer_coin.receiver_chain_is_source(
                      packet.source_port,
                      packet.source_channel,
                      data.denom,
                    )
                  (
                    bytearray.concat(
                      transfer_coin.get_denom_prefix(
                        packet.destination_port,
                        packet.destination_channel,
                      ),
                      data.denom,
                    ),
                    data,
                  )
                }
                packet_batch.Timeout { packet, data, .. } |
                packet_batch.TimeoutOnClose { packet, data, .. } |
                packet_batch.Reject { packet, data, .. } -> {
                  expect
                    !transfer_coin.sender_chain_is_source(
                      packet.source_port,
                      packet.source_channel,
                      data.denom,
                    )
                  (data.denom, data)
                }
                _ -> fail
              }
            let hash = voucher_asset_name.voucher_denom_hash(full_denom)
            let user_name =
              voucher_asset_name.voucher_user_token_name_from_denom_hash(hash)
            expect Some(amount) = int.from_utf8(data.amount)
            and {
              amount > 0,
              tokens(mint, voucher_minting_policy_id) == dict.insert(
                dict.empty,
                user_name,
                amount,
              ),
              existing_metadata_mapping_present(
                reference_inputs,
                voucher_minting_policy_id,
                voucher_metadata_script_hash,
                hash,
                full_denom,
              ),
            }
          }
        }
      }
      RegisterMetadata -> {
        let config = packet_config.reference(transaction, config_token)
        expect
          packet_config.issuance_open(transaction, host_state_nft_policy_id)
        // Only a successful insertion at the pinned registry can authorize
        // registration. The registry checks the hash and proof of absence.
        expect [shard] =
          list.filter(
            inputs,
            fn(i) {
              i.output.address.payment_credential == Script(
                config.trace_registry_hash,
              )
            },
          )
        expect Some(raw) =
          pairs.get_first(redeemers, Spend(shard.output_reference))
        expect action: TraceRegistryRedeemer = raw
        expect InsertTrace { voucher_hash, full_denom, .. } = action
        let reference =
          voucher_asset_name.voucher_reference_token_name_from_denom_hash(
            voucher_hash,
          )
        let user =
          voucher_asset_name.voucher_user_token_name_from_denom_hash(
            voucher_hash,
          )
        let policy = voucher_minting_policy_id
        let asset = assets.from_asset(policy, reference, 1)
        and {
          tokens(mint, policy) == dict.insert(dict.empty, reference, 1),
          list.any(
            outputs,
            fn(output) {
              and {
                output.address == from_script(voucher_metadata_script_hash),
                assets.without_lovelace(output.value) == asset,
                output.datum == InlineDatum(
                  voucher_metadata_datum.build_datum(full_denom, user, policy),
                ),
              }
            },
          ),
        }
      }
      ReclaimMetadata -> {
        expect _ = shutdown.authority(transaction, host_state_nft_policy_id)
        expect
          shutdown.voucher_dependencies_drained(
            transaction,
            host_state_nft_policy_id,
          )
        expect shutdown.burns_only(mint, voucher_minting_policy_id)
        list.all(
          tokens(mint, voucher_minting_policy_id) |> dict.to_pairs,
          fn(entry) {
            let Pair(name, quantity) = entry
            and {
              voucher_asset_name.is_voucher_reference_token_name(name),
              quantity == -1,
              list.any(
                inputs,
                fn(input) {
                  input.output.address.payment_credential == Script(
                    voucher_metadata_script_hash,
                  ) && quantity_of(
                    input.output.value,
                    voucher_minting_policy_id,
                    name,
                  ) == 1
                },
              ),
            }
          },
        )
      }

      _ -> False
    }
  }

  else(_) {
    fail
  }
}

fn existing_metadata_mapping_present(
  reference_inputs: List<Input>,
  voucher_minting_policy_id: PolicyId,
  voucher_metadata_script_hash: crypto.ScriptHash,
  voucher_hash: ByteArray,
  full_denom: ByteArray,
) -> Bool {
  let reference_token_name =
    voucher_asset_name.voucher_reference_token_name_from_denom_hash(
      voucher_hash,
    )
  let expected_value =
    assets.from_asset(voucher_minting_policy_id, reference_token_name, 1)
  let metadata_address = from_script(voucher_metadata_script_hash)

  list.length(
    list.filter(
      reference_inputs,
      fn(input) {
        let output = input.output

        if output.address != metadata_address || assets.without_lovelace(
          output.value,
        ) != expected_value {
          False
        } else {
          when output.datum is {
            InlineDatum(datum) ->
              datum == voucher_metadata_datum.build_datum(
                full_denom,
                voucher_asset_name.voucher_user_token_name_from_denom_hash(
                  voucher_hash,
                ),
                voucher_minting_policy_id,
              )
            _ -> False
          }
        }
      },
    ),
  ) == 1
}
