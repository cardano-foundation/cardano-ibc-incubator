import {
  Constr,
  Data,
  fromText,
  type LucidEvolution,
  toText,
  type UTxO,
} from "@lucid-evolution/lucid";
import { packetLaneTokenName } from "@cardano-ibc/tx-builder/dist/packet-lanes";
import type { Registry } from "../types/plutus/Migration.ts";
import { generateTokenName } from "./utils.ts";

function fields(input: UTxO, unit: string) {
  if (!input.datum || input.assets[unit] !== 1n) {
    throw new Error("Missing authenticated packet state " + unit);
  }
  const datum = Data.from(input.datum);
  if (!(datum instanceof Constr) || datum.index !== 0) {
    throw new Error("Invalid packet datum");
  }
  return datum.fields;
}

// Re-read the packet registry for every check and for activation. A channel
// initialized between checks extends the scan. It cannot add earlier lanes.
export async function nextDrainCheck(
  lucid: LucidEvolution,
  registry: Registry,
  configPolicy: string,
  checked: bigint,
) {
  const configUnit = configPolicy + fromText("ibc_packet_config");
  const config = await lucid.utxoByUnit(configUnit);
  const [policy, , , count, , host] = fields(config, configUnit);
  if (
    host !== registry.host_policy || typeof policy !== "string" ||
    typeof count !== "bigint" || count < 1n || count > 64n
  ) {
    throw new Error("Invalid packet configuration");
  }
  const registryUnit = policy + fromText("ibc_packet_registry");
  const packetRegistry = await lucid.utxoByUnit(registryUnit);
  const [channels] = fields(packetRegistry, registryUnit);
  if (
    typeof channels !== "bigint" || checked < 0n || checked > channels * count
  ) {
    throw new Error("Invalid packet drain progress");
  }
  const total = channels * count;
  const references = [config, packetRegistry];
  if (checked === total) return { total, references, action: undefined };

  const index = checked / count;
  const channel = `channel-${index}`;
  const unit = registry.identity.channel_policy + await generateTokenName(
    { policy_id: host, name: fromText("ibc_host_state") },
    fromText("channel"),
    index,
  );
  const port = fields(await lucid.utxoByUnit(unit), unit)[1];
  if (typeof port !== "string") throw new Error("Invalid packet channel port");
  const start = Number(checked % count);
  const length = Math.min(16, Number(count) - start);
  const lanes = await Promise.all(Array.from({ length }, async (_, offset) => {
    const lane = start + offset;
    const laneUnit = policy +
      packetLaneTokenName(toText(port), channel, lane, Number(count));
    const input = await lucid.utxoByUnit(laneUnit);
    const commitments = fields(input, laneUnit)[6];
    if (!(commitments instanceof Map)) {
      throw new Error("Invalid packet commitments");
    }
    if (commitments.size) {
      throw new Error(
        `Waiting for ${
          toText(port)
        }/${channel} lane ${lane} to settle ${commitments.size} outbound packet(s). Relay acknowledgements or timeouts and retry activation.`,
      );
    }
    return input;
  }));
  return {
    total,
    references: [...references, ...lanes],
    action: {
      CheckLanes: { port, count: BigInt(length) },
    },
  };
}
