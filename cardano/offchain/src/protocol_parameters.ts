import {
  Lucid,
  type LucidEvolution,
  type Network,
  type ProtocolParameters,
  type Provider,
  SLOT_CONFIG_NETWORK,
} from "@lucid-evolution/lucid";
import {
  guardLiveSubmissions,
  queryLocalSlotConfig,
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
  const network = parseNetwork(networkMagic);
  const slotConfig = await queryLocalSlotConfig(
    ogmiosUrl,
    network === "Custom" ? undefined : SLOT_CONFIG_NETWORK[network],
  );
  if (network === "Custom") SLOT_CONFIG_NETWORK.Custom = slotConfig;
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
      slotConfig,
    },
  );
}

export { operationalSlotConfig as customOperationalSlotConfig } from "../../../packages/cardano-ibc-tx-builder-runtime/src/slotTiming.ts";
