import {
  operationalSlotConfig,
  type SlotConfig,
  validityWindow,
} from "../../../packages/cardano-ibc-tx-builder-runtime/src/slotTiming.ts";
import WebSocket, { type RawData } from "ws";
import {
  CML,
  type LucidEvolution,
  type ProtocolParameters,
  type Provider,
} from "@lucid-evolution/lucid";

import {
  assertCurrentParameters,
  assertTransactionLimits,
  mapOgmiosProtocolParameters,
  requireBridgeParameters,
} from "../../../packages/cardano-ibc-tx-builder-runtime/src/protocolParameters.ts";

export function parseNetwork(networkMagic: string) {
  switch (networkMagic) {
    case "1":
      return "Preprod" as const;
    case "2":
      return "Preview" as const;
    case "764824073":
      return "Mainnet" as const;
    default:
      return "Custom" as const;
  }
}

export function resolveOgmiosHttpUrl(ogmiosUrl: string): string {
  const explicitHttpUrl = Deno.env.get("OGMIOS_HTTP_URL")?.trim();
  if (explicitHttpUrl) {
    return explicitHttpUrl.replace(/\/$/, "");
  }

  try {
    const parsedUrl = new URL(ogmiosUrl);
    if (parsedUrl.protocol === "wss:") {
      parsedUrl.protocol = "https:";
      return parsedUrl.toString().replace(/\/$/, "");
    }
    if (parsedUrl.protocol === "ws:") {
      parsedUrl.protocol = "http:";
      return parsedUrl.toString().replace(/\/$/, "");
    }
  } catch {
    // Fall through and let the caller surface the original URL in errors.
  }

  return ogmiosUrl.replace(/\/$/, "");
}

function resolveOgmiosWsUrl(ogmiosUrl: string): string {
  const explicitWsUrl = Deno.env.get("OGMIOS_WS_URL")?.trim();
  const apiKey = Deno.env.get("OGMIOS_API_KEY")?.trim();
  const rawUrl = explicitWsUrl || ogmiosUrl;

  try {
    const parsedUrl = new URL(rawUrl);
    if (parsedUrl.protocol === "https:") {
      parsedUrl.protocol = "wss:";
    } else if (parsedUrl.protocol === "http:") {
      parsedUrl.protocol = "ws:";
    }

    if (apiKey && parsedUrl.host.startsWith(`${apiKey}.`)) {
      parsedUrl.host = parsedUrl.host.replace(`${apiKey}.`, "");
    }

    return parsedUrl.toString();
  } catch {
    return rawUrl;
  }
}

function resolveOgmiosWsHeaders(): Record<string, string> | undefined {
  const apiKey = Deno.env.get("OGMIOS_API_KEY")?.trim();
  if (!apiKey) {
    return undefined;
  }

  return {
    "dmtr-api-key": apiKey,
  };
}

function resolveOgmiosWsVariants(ogmiosUrl: string): Array<{
  url: string;
  headers?: Record<string, string>;
}> {
  const rawUrl = resolveOgmiosWsUrl(ogmiosUrl);
  const apiKey = Deno.env.get("OGMIOS_API_KEY")?.trim();
  const defaultHeaders = resolveOgmiosWsHeaders();
  const variants: Array<{
    url: string;
    headers?: Record<string, string>;
  }> = [];
  const seen = new Set<string>();

  const pushVariant = (
    url: string,
    headers?: Record<string, string>,
  ) => {
    const dedupeKey = `${url}|${JSON.stringify(headers ?? {})}`;
    if (seen.has(dedupeKey)) {
      return;
    }
    seen.add(dedupeKey);
    variants.push({ url, headers });
  };

  pushVariant(rawUrl);
  pushVariant(rawUrl, defaultHeaders);

  if (apiKey) {
    try {
      const parsedUrl = new URL(rawUrl);
      if (parsedUrl.host.startsWith(`${apiKey}.`)) {
        parsedUrl.host = parsedUrl.host.replace(`${apiKey}.`, "");
        pushVariant(parsedUrl.toString(), defaultHeaders);
      }
    } catch {
      // Keep the direct variants when the managed websocket URL cannot be parsed.
    }
  }

  return variants;
}

export async function queryProtocolParametersCompat(
  ogmiosUrl: string,
): Promise<ProtocolParameters> {
  const { result } = await queryOgmiosJsonRpc(
    ogmiosUrl,
    "queryLedgerState/protocolParameters",
    {},
    20000,
    15,
  );
  return requireBridgeParameters(mapOgmiosProtocolParameters(result));
}

// A deployment or migration can run across a parameter update. Recheck the
// signed bytes just before sending, including transactions built in a batch.
export function guardLiveSubmissions(
  provider: Pick<Provider, "submitTx">,
  snapshot: ProtocolParameters,
  readParameters: () => Promise<ProtocolParameters>,
) {
  const submit = provider.submitTx.bind(provider);
  provider.submitTx = async (cbor: string) => {
    const current = await readParameters();
    assertCurrentParameters(snapshot, current);
    assertTransactionLimits(CML, cbor, current);
    return await submit(cbor);
  };
}

export async function queryOgmiosJsonRpc(
  ogmiosUrl: string,
  method: string,
  params: Record<string, unknown>,
  timeoutMs = 10000,
  attempts = 1,
): Promise<any> {
  let lastError: unknown = null;
  const wsVariants = resolveOgmiosWsVariants(ogmiosUrl);

  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    for (const wsVariant of wsVariants) {
      const client = new WebSocket(wsVariant.url, {
        headers: wsVariant.headers,
      });

      try {
        return await new Promise<any>((resolve, reject) => {
          let settled = false;
          const timeoutHandle = setTimeout(() => {
            settled = true;
            client.close();
            reject(new Error(`Timed out waiting for ${method} response`));
          }, timeoutMs);

          client.on("open", () => {
            client.send(
              JSON.stringify({
                jsonrpc: "2.0",
                method,
                params,
                id: null,
              }),
            );
          });

          client.on("message", (msg: RawData) => {
            settled = true;
            clearTimeout(timeoutHandle);
            const messageText = typeof msg === "string" ? msg : msg.toString();
            try {
              const payload = JSON.parse(messageText);
              if (payload.error) {
                const errorCode = payload.error.code ?? "unknown";
                const errorMessage = payload.error.message ?? messageText;
                const errorData = payload.error.data === undefined
                  ? ""
                  : ` data=${JSON.stringify(payload.error.data)}`;
                reject(
                  new Error(
                    `${method} JSON-RPC error ${errorCode}: ${errorMessage}${errorData}`,
                  ),
                );
                return;
              }
              resolve(payload);
            } catch (error) {
              reject(error);
            } finally {
              client.close();
            }
          });

          client.on("error", (error: Error) => {
            if (settled) {
              return;
            }
            settled = true;
            clearTimeout(timeoutHandle);
            reject(error);
          });

          client.on("close", (code: number, reason: unknown) => {
            if (settled) {
              return;
            }
            settled = true;
            clearTimeout(timeoutHandle);
            const reasonText = Array.isArray(reason)
              ? reason.map((chunk) => String(chunk)).join("")
              : String(reason);
            reject(
              new Error(
                `WebSocket closed before ${method} returned a response (code=${code}, reason=${reasonText})`,
              ),
            );
          });
        });
      } catch (error) {
        lastError = error;
      } finally {
        if (
          client.readyState === WebSocket.OPEN ||
          client.readyState === WebSocket.CONNECTING
        ) {
          client.close();
        }
      }
    }

    if (attempt < attempts) {
      await new Promise((resolve) => setTimeout(resolve, 2000));
    }
  }

  throw lastError ?? new Error(`Failed to query ${method}`);
}

export const querySystemStart = async (ogmiosUrl: string) => {
  const { result: systemStart } = await queryOgmiosJsonRpc(
    ogmiosUrl,
    "queryNetwork/startTime",
    {},
    20000,
    15,
  );

  return Date.parse(systemStart);
};

export async function queryLocalSlotConfig(
  ogmiosUrl: string,
  networkClock?: SlotConfig,
) {
  const [systemStart, { result }] = await Promise.all([
    querySystemStart(ogmiosUrl),
    queryOgmiosJsonRpc(ogmiosUrl, "queryLedgerState/eraSummaries", {}),
  ]);
  return operationalSlotConfig(systemStart, result, networkClock);
}

export async function queryLedgerValidityWindow(
  lucid: LucidEvolution,
  ogmiosUrl: string,
  ttlMs: number,
) {
  const { result } = await queryOgmiosJsonRpc(
    ogmiosUrl,
    "queryNetwork/tip",
    {},
  );
  if (
    !result || !Number.isSafeInteger(result.slot) || result.slot < 0 ||
    !/^[0-9a-f]{64}$/.test(result.id)
  ) {
    throw new Error(
      "Ogmios has no valid canonical chain tip for validity bounds",
    );
  }
  const clock = lucid.config().slotConfig;
  if (!clock) throw new Error("Missing Cardano slot clock");
  const { result: eras } = await queryOgmiosJsonRpc(
    ogmiosUrl,
    "queryLedgerState/eraSummaries",
    {},
  );
  const window = validityWindow(clock, result.slot, ttlMs, eras);
  return {
    validFrom: window.validFromTime,
    validTo: window.validToTime,
    slot: window.currentSlot,
  };
}
