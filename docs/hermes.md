# Configuring Hermes for Cardano

For the managed bridge, run [`caribic start`](../caribic/README.md#caribic-start-target). Caribic generates `~/.hermes/config.toml` from the [Hermes configuration template](../caribic/config/hermes-config.example.toml) and the active Cardano network profile. If you run Hermes separately, use the Cardano `[[chains]]` entry in that template as a reference.

## Before funding the relayer

> [!CAUTION]
> **Verify the address Hermes derives before sending funds to it.** Hermes uses SLIP-0010 Ed25519 derivation. A Cardano wallet using Ed25519-BIP32 with CIP-1852 can derive a different address from the same mnemonic.

Use absolute paths in the Cardano chain entry. Hermes may treat `~` in `key_store_folder` as a literal directory name. This example shows only the relevant path settings.

```toml
[[chains]]
type = 'Cardano'
id = 'cardano-devnet'
key_store_folder = '/home/relayer/.hermes/keys'
bridge_manifest_path = '/home/relayer/.hermes/signing-security/bridge-manifest.json'
```

## Pin a trusted deployment manifest

Hermes uses `bridge_manifest_path` to check transactions built by the Gateway before signing them. **Obtain the manifest independently of the Gateway.** It must describe the same deployment as the Gateway's `BRIDGE_MANIFEST_PATH`. The [Gateway container](../cardano/gateway/docker-compose.yml) mounts deployment artifacts read-only.

Caribic copies the selected manifest into the owner-only `~/.hermes/signing-security` directory and points Hermes at that snapshot. If the manifest is missing, Caribic stops before starting Hermes. After changing the manifest or redeploying the bridge, check the active profile's manifest path and restart Hermes. For a managed relayer, run `caribic stop relayer` followed by `caribic start relayer` to refresh the snapshot.

## Configure transaction signing

Set both endpoints in the Cardano chain entry to services you trust.

- `signing_utxo_kupo_url` lets Hermes look up regular and collateral inputs independently of the Gateway.
- `signing_ogmios_url` lets Hermes evaluate the unsigned transaction before loading its signing key. For a transfer request that uses only payment keys, Hermes checks the transaction locally and skips script evaluation.

Hermes submits the signed transaction directly to Ogmios. It sends only the transaction hash to the Gateway so the Gateway can confirm inclusion and finalize the corresponding IBC state update.

For hosted Demeter endpoints, Caribic reads the active Gateway `.env` profile and writes any required API key files with owner-only permissions.

Set the signing limits to match how much the relayer wallet should spend. In particular, `max_wallet_lovelace_top_up` limits how much extra lovelace the wallet can contribute beyond the transaction fee and any explicitly requested outbound lovelace transfer.

The relayer never sponsors [voucher registration](cardano-trace-registry.md).
If the Gateway reports `VOUCHER_UNREGISTERED`, Hermes defers that receive
and retries it while other packets proceed. Its signing policy also rejects
a packet transaction that would create a reference NFT.

## Packet execution

Set `mode.packets.enabled = true` to execute funded requests. The Cardano chain’s `packet_filter` selects eligible channels. Subscribing to events alone leaves execution disabled.

By default `packet_executor_concurrency = 4` allows four channels to make progress independently. Each channel has at most one batch in flight and each send transaction includes at most two requests. Set concurrency to `1` for serial execution. Higher concurrency needs separate fee and collateral inputs. Shared wallet or initialization inputs can still cause retries.

Idle and failed attempts back off for five seconds. If submission times out, Hermes retains the signed transaction and checks whether it landed before building another batch on that channel.

## Connect to a remote Gateway

Hermes allows plaintext connections only on loopback. Use `https://` for a remote Gateway. If it uses a private certificate authority, set `gateway_tls_ca_file` to the CA certificate. For bearer authentication, configure `gateway_auth_token_file` in Hermes and `GRPC_AUTH_TOKEN_FILE` in the Gateway with files containing the same token. See [Securing the Hermes gRPC connection](../cardano/gateway/README.md#securing-the-hermes-grpc-connection).

The same rules apply to an independent witness Gateway configured with `misbehaviour_witness_gateway_url`. Use `misbehaviour_witness_gateway_tls_ca_file` and `misbehaviour_witness_gateway_auth_token_file` for its certificate and token as needed.
