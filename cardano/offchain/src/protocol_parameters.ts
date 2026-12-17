import {
  Lucid,
  type LucidEvolution,
  type Network,
  type ProtocolParameters,
  type Provider,
  SLOT_CONFIG_NETWORK,
} from "@lucid-evolution/lucid";
import { querySystemStart } from "./utils.ts";
import {
  guardLiveSubmissions,
  queryOgmiosJsonRpc,
} from "./external_cardano.ts";
import { createCardanoScalusEvaluator } from "./scalus-evaluator.ts";

import {
  mapOgmiosProtocolParameters,
  requireBridgeParameters,
} from "../../../packages/cardano-ibc-tx-builder-runtime/src/protocolParameters.ts";

export function parseNetwork(networkMagic: string): Network {
  switch (networkMagic) {
    case "1":
      return "Preprod";
    case "2":
      return "Preview";
    case "764824073":
      return "Mainnet";
    default:
      return "Custom";
  }
}

function resolveOgmiosHttpRequestConfig(ogmiosUrl: string): {
  url: string;
  headers: Record<string, string>;
} {
  const apiKey = Deno.env.get("OGMIOS_API_KEY")?.trim();
  let httpUrl = Deno.env.get("OGMIOS_HTTP_URL")?.trim() || ogmiosUrl;
  const headers: Record<string, string> = {
    "content-type": "application/json",
  };

  try {
    const parsedUrl = new URL(httpUrl);
    parsedUrl.protocol = parsedUrl.protocol === "wss:"
      ? "https:"
      : parsedUrl.protocol === "ws:"
      ? "http:"
      : parsedUrl.protocol;
    httpUrl = parsedUrl.toString();
    // DMTR authenticated hosts already carry the credential in the subdomain.
    if (apiKey && !parsedUrl.host.startsWith(`${apiKey}.`)) {
      headers["Dmtr-api-key"] = apiKey;
    }
  } catch {
    // Keep the original URL if it cannot be parsed; the later fetch error
    // will report the actual failing endpoint.
    if (apiKey) {
      headers["Dmtr-api-key"] = apiKey;
    }
  }

  return { url: httpUrl, headers };
}

export async function queryProtocolParametersCompat(
  ogmiosUrl: string,
): Promise<ProtocolParameters> {
  const requestConfig = resolveOgmiosHttpRequestConfig(ogmiosUrl);
  const response = await fetch(requestConfig.url, {
    method: "POST",
    headers: requestConfig.headers,
    body: JSON.stringify({
      jsonrpc: "2.0",
      method: "queryLedgerState/protocolParameters",
      params: {},
      id: null,
    }),
  });

  const responseText = await response.text();
  if (!response.ok) {
    throw new Error(
      `queryLedgerState/protocolParameters HTTP ${response.status} at ${requestConfig.url}: ${responseText}`,
    );
  }

  let parsedResponse: any;
  try {
    parsedResponse = JSON.parse(responseText);
  } catch (_error) {
    throw new Error(
      `queryLedgerState/protocolParameters returned non-JSON response: ${responseText}`,
    );
  }

  if (parsedResponse.error) {
    const errorCode = parsedResponse.error.code ?? "unknown";
    const errorMessage = parsedResponse.error.message ?? responseText;
    throw new Error(
      `queryLedgerState/protocolParameters JSON-RPC error ${errorCode}: ${errorMessage}`,
    );
  }

  return requireBridgeParameters(
    mapOgmiosProtocolParameters(parsedResponse.result),
  );
}

export async function buildLucidWithCompatibleProtocolParameters(
  provider: Provider,
  ogmiosUrl: string,
  networkMagic: string,
): Promise<LucidEvolution> {
  const chainZeroTime = await querySystemStart(ogmiosUrl);
  const network = parseNetwork(networkMagic);
  if (network === "Custom") {
    const { result } = await queryOgmiosJsonRpc(
      ogmiosUrl,
      "queryLedgerState/eraSummaries",
      {},
    );
    SLOT_CONFIG_NETWORK.Custom = customOperationalSlotConfig(
      chainZeroTime,
      result,
    );
  }
  const protocolParameters = await queryProtocolParametersCompat(ogmiosUrl);
  guardLiveSubmissions(
    provider,
    protocolParameters,
    () => queryProtocolParametersCompat(ogmiosUrl),
  );

  return await Lucid(
    provider as Parameters<typeof Lucid>[0],
    network,
    {
      presetProtocolParameters: protocolParameters,
      evaluator: createCardanoScalusEvaluator(
        protocolParameters.protocolMajorVersion,
      ),
      slotConfig: SLOT_CONFIG_NETWORK[network],
    },
  );
}

/** Custom networks have no built-in Lucid slot clock (its default length is
 * zero). Support the repository's constant-slot devnet and reject time models
 * that cannot be represented by Lucid's single affine slot configuration.
 * Public networks retain their established era-aware constants.
 */
export function customOperationalSlotConfig(
  systemStart: number,
  summaries: unknown,
) {
  if (
    !Number.isSafeInteger(systemStart) || systemStart < 0 ||
    !Array.isArray(summaries)
  ) {
    throw new Error("Invalid Custom network era/time configuration");
  }
  if (
    summaries.some((era) =>
      !era ||
      !Number.isSafeInteger(era.start?.slot) || era.start.slot < 0 ||
      !Number.isSafeInteger(era.start?.time?.seconds * 1000) ||
      !Number.isSafeInteger(era.parameters?.slotLength?.milliseconds) ||
      era.parameters.slotLength.milliseconds <= 0 ||
      (era.end !== undefined && era.end !== null &&
        (!Number.isSafeInteger(era.end.slot) || era.end.slot < era.start.slot))
    )
  ) throw new Error("Invalid Custom network era summary");
  const populated = summaries.filter((era) =>
    era.end?.slot !== era.start?.slot
  );
  if (
    !populated.length || populated[0].start?.slot !== 0 ||
    populated[0].start?.time?.seconds !== 0
  ) {
    throw new Error(
      "Custom operational tooling requires retained era history from slot zero",
    );
  }
  const slotLength = populated[0].parameters?.slotLength?.milliseconds;
  if (
    !Number.isSafeInteger(slotLength) || slotLength <= 0 ||
    populated.some((era) =>
      era.parameters?.slotLength?.milliseconds !== slotLength ||
      !Number.isSafeInteger(era.start?.slot) || era.start.slot < 0 ||
      !Number.isSafeInteger(era.start?.time?.seconds * 1000) ||
      era.start.time.seconds * 1000 !== era.start.slot * slotLength
    )
  ) {
    throw new Error(
      "Unsupported Custom network slot-length transition; configure an era-aware transaction builder",
    );
  }
  return { zeroTime: systemStart, zeroSlot: 0, slotLength };
}
