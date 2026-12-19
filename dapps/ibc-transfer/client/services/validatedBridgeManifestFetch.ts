import { readFile } from 'node:fs/promises';
import {
  assertBridgeManifestMatchesIdentity,
  resolveRuntimeIdentity,
} from '@/configs/runtimeIdentity';
import {
  CARDANO_BRIDGE_MANIFEST_URL,
  CARDANO_CHAIN_ID,
  CARDANO_IBC_CHAIN_ID,
  CARDANO_NETWORK,
  IBC_TRANSFER_MODE,
} from '@/configs/runtime';

const configuredIdentity = resolveRuntimeIdentity({
  NEXT_PUBLIC_IBC_TRANSFER_MODE: IBC_TRANSFER_MODE,
  NEXT_PUBLIC_CARDANO_NETWORK: CARDANO_NETWORK,
  NEXT_PUBLIC_CARDANO_CHAIN_ID: CARDANO_CHAIN_ID,
  NEXT_PUBLIC_CARDANO_IBC_CHAIN_ID: CARDANO_IBC_CHAIN_ID,
});

type FetchInput = Parameters<typeof fetch>[0];
type FetchInit = Parameters<typeof fetch>[1];

function requestUrl(input: FetchInput): string {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.toString();
  return input.url;
}

export async function fetchCardanoResource(
  input: FetchInput,
  init?: FetchInit,
): Promise<Response> {
  if (requestUrl(input) !== CARDANO_BRIDGE_MANIFEST_URL) {
    return fetch(input, init);
  }
  const file = process.env.IBC_TRANSFER_CARDANO_BRIDGE_MANIFEST_FILE;
  if (!file && !CARDANO_BRIDGE_MANIFEST_URL) {
    throw new Error('Configure a trusted bridge manifest file or URL.');
  }
  const response = file
    ? new Response(await readFile(file, 'utf8'))
    : await fetch(input, { ...init, cache: 'no-store' });
  if (response.ok) {
    const manifest = (await response.clone().json()) as unknown;
    assertBridgeManifestMatchesIdentity(manifest, configuredIdentity);
  }
  return response;
}
