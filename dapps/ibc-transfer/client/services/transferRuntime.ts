import { createTxBuilderRuntime } from '@cardano-ibc/tx-builder-runtime';
import {
  CARDANO_BRIDGE_MANIFEST_URL,
  KUPMIOS_AUTH_HEADERS,
  KUPMIOS_URL,
} from '@/configs/runtime';
import { fetchCardanoResource } from '@/services/validatedBridgeManifestFetch';

export const transferBuilderRuntime = createTxBuilderRuntime({
  bridgeManifestUrl: CARDANO_BRIDGE_MANIFEST_URL,
  kupmiosUrl: KUPMIOS_URL,
  kupmiosHeaders: KUPMIOS_AUTH_HEADERS,
  fetchImpl: fetchCardanoResource,
});
