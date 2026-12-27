import {
  buildIbcDenomHashFromFullDenom,
  buildVoucherDenomHashFromFullDenom,
  buildVoucherUserTokenNameFromDenomHash,
  decodeVoucherCip68MetadataDatum,
  decodeVerifiedVoucherCip68MetadataDatum,
  deriveVoucherPresentation,
  deriveVoucherReferenceAssetId,
  parseVoucherAssetName,
  splitFullDenomTrace,
  type Cip68VoucherMetadata,
  type LucidDataModule,
  VOUCHER_DENOM_HASH_HEX_LENGTH,
} from './voucher';

export {
  buildIbcDenomHashFromFullDenom,
  buildVoucherAssetId,
  buildVoucherCip68Metadata,
  buildVoucherDenomHashFromFullDenom,
  buildVoucherReferenceTokenNameFromDenomHash,
  buildVoucherReferenceTokenNameFromFullDenom,
  buildVoucherUserTokenNameFromDenomHash,
  buildVoucherUserTokenNameFromFullDenom,
  CIP67_FT_LABEL_HEX,
  CIP67_REFERENCE_NFT_LABEL_HEX,
  decodeVerifiedVoucherCip68MetadataDatum,
  decodeVoucherCip68MetadataDatum,
  deriveVoucherCanonicalLabel,
  deriveVoucherPresentation,
  deriveVoucherReferenceAssetId,
  encodeVoucherCip68MetadataDatum,
  expectVoucherAssetName,
  isVoucherAssetName,
  isVoucherReferenceTokenName,
  isVoucherUserTokenName,
  LABELED_VOUCHER_TOKEN_NAME_HEX_LENGTH,
  parseVoucherAssetName,
  splitFullDenomTrace,
  VOUCHER_DENOM_HASH_HEX_LENGTH,
  VOUCHER_METADATA_VERSION,
  type BuildVoucherMetadataParams,
  type Cip68VoucherMetadata,
  type DenomTraceParts,
  type LucidDataModule,
  type ParsedVoucherAssetName,
  type VoucherLabelKind,
  type VoucherPresentation,
} from './voucher';

export interface CardanoAssetDenomTrace {
  assetId: string;
  kind: 'native' | 'ibc_voucher';
  path: string;
  baseDenom: string;
  fullDenom: string;
  voucherTokenName: string | null;
  cip68ReferenceAssetId?: string | null;
  voucherPolicyId: string | null;
  ibcDenomHash: string | null;
  displayName: string;
  displaySymbol: string;
  displayDescription: string;
  description?: string | null;
  ticker?: string | null;
  decimals?: number | null;
  url?: string | null;
  logo?: string | null;
  metadataVersion?: number | null;
}

type KupmiosAuthHeaders = {
  kupoHeader?: Record<string, string>;
  ogmiosHeader?: Record<string, string>;
};

export type TraceRegistryClientConfig = {
  bridgeManifestUrl: string;
  kupmiosUrl: string;
  kupmiosHeaders?: KupmiosAuthHeaders;
  fetchImpl?: typeof fetch;
};

export type TraceRegistryClient = {
  lookupCardanoAssetDenomTrace: (
    assetId: string,
  ) => Promise<CardanoAssetDenomTrace>;
  lookupIbcDenomTrace: (
    ibcDenomHash: string,
  ) => Promise<CardanoAssetDenomTrace | null>;
  listCardanoIbcAssets: () => Promise<CardanoAssetDenomTrace[]>;
};

type BridgeManifest = {
  validators?: {
    mint_voucher?: { script_hash?: string };
    voucher_metadata?: { address?: string };
  };
};

export type TraceRegistryEntry = {
  voucher_hash: string;
  full_denom: string;
};

type MetadataOutput = {
  address: string;
  assets: Record<string, bigint>;
  datum?: string | null;
  datumHash?: string | null;
};

type KupmiosProvider = {
  getUtxos(address: string): Promise<MetadataOutput[]>;
  getUtxosWithUnit(address: string, unit: string): Promise<MetadataOutput[]>;
};

type LucidModule = LucidDataModule & {
  Kupmios: new (
    kupoUrl: string,
    ogmiosUrl: string,
    headers?: KupmiosAuthHeaders,
  ) => unknown;
};

const LOVELACE = 'lovelace';
const CARDANO_POLICY_ID_HEX_LENGTH = 56;

// Anybody can pay an output to the metadata address. Only the exact reference
// NFT under the configured policy authenticates the datum.
export function voucherReferenceHash(
  output: Pick<MetadataOutput, 'address' | 'assets'>,
  policy: string,
  address: string,
): string | undefined {
  const units = Object.keys(output.assets).filter((unit) => unit !== 'lovelace');
  for (const unit of units) {
    if (!unit.startsWith(policy)) continue;
    const name = parseVoucherAssetName(unit.slice(policy.length));
    if (name?.kind !== 'reference_nft') continue;
    if (output.address !== address || units.length !== 1 || output.assets[unit] !== 1n) {
      throw new Error('Invalid voucher reference NFT output');
    }
    return name.voucherDenomHash;
  }
}

export function readVoucherReferences<T extends MetadataOutput>(
  outputs: readonly T[],
  policy: string,
  address: string,
  Lucid: LucidDataModule,
  expectedHash?: string,
) {
  const result: Array<TraceRegistryEntry & { metadata: Cip68VoucherMetadata; output: T }> = [];
  for (const output of outputs) {
    const hash = voucherReferenceHash(output, policy, address);
    if (!hash) continue;
    if (expectedHash && hash !== expectedHash) throw new Error('Unexpected voucher reference NFT');
    if (!output.datum || output.datumHash) throw new Error('Invalid voucher reference NFT output');
    const fullDenom = decodeVoucherCip68MetadataDatum(output.datum, Lucid).extra.fullDenom;
    if (buildVoucherDenomHashFromFullDenom(fullDenom) !== hash) {
      throw new Error('Voucher trace does not match the reference NFT');
    }
    const metadata = decodeVerifiedVoucherCip68MetadataDatum(output.datum, {
      ...splitFullDenomTrace(fullDenom), fullDenom,
      voucherTokenName: buildVoucherUserTokenNameFromDenomHash(hash),
      voucherPolicyId: policy,
      ibcDenomHash: buildIbcDenomHashFromFullDenom(fullDenom),
    }, Lucid);
    result.push({ voucher_hash: hash, full_denom: fullDenom, metadata, output });
  }
  assertUniqueTraceRegistryEntries(result);
  if (expectedHash && outputs.length !== result.length) throw new Error('Missing voucher reference NFT');
  return result;
}

function buildNativeAssetTrace(
  assetId: string,
  baseDenom: string,
  fullDenom: string,
): CardanoAssetDenomTrace {
  const displayName = fullDenom === LOVELACE ? 'ADA' : baseDenom;
  return {
    assetId,
    kind: 'native',
    path: '',
    baseDenom,
    fullDenom,
    voucherTokenName: null,
    cip68ReferenceAssetId: null,
    voucherPolicyId: null,
    ibcDenomHash: null,
    displayName,
    displaySymbol: displayName,
    displayDescription: `Cardano native asset ${fullDenom}`,
    description: null,
    ticker: null,
    decimals: null,
    url: null,
    logo: null,
    metadataVersion: null,
  };
}

async function mapVoucherTrace(
  assetId: string,
  hash: string,
  fullDenom: string,
  metadata: Cip68VoucherMetadata | null,
  voucherPolicyId: string,
): Promise<CardanoAssetDenomTrace> {
  const trace = splitFullDenomTrace(fullDenom);
  const presentation = deriveVoucherPresentation(fullDenom, trace.baseDenom);
  const voucherTokenName = buildVoucherUserTokenNameFromDenomHash(hash);

  return {
    assetId,
    kind: 'ibc_voucher',
    path: trace.path,
    baseDenom: trace.baseDenom,
    fullDenom,
    voucherTokenName,
    cip68ReferenceAssetId: deriveVoucherReferenceAssetId(voucherPolicyId, hash),
    voucherPolicyId,
    ibcDenomHash: buildIbcDenomHashFromFullDenom(fullDenom),
    displayName: metadata?.name ?? presentation.displayName,
    displaySymbol: metadata?.ticker ?? presentation.displaySymbol,
    displayDescription: metadata?.description ?? presentation.displayDescription,
    description: metadata?.description ?? presentation.displayDescription,
    ticker: metadata?.ticker ?? presentation.displaySymbol,
    decimals: metadata?.decimals ?? null,
    url: metadata?.url ?? null,
    logo: metadata?.logo ?? null,
    metadataVersion: metadata?.version ?? null,
  };
}

function parseCardanoAssetId(assetId: string): {
  assetId: string;
  policyId: string;
  assetNameHex: string;
} {
  const normalized = assetId.trim().toLowerCase();
  if (!normalized) {
    throw new Error('"assetId" is required');
  }

  if (!/^[0-9a-f]+$/i.test(normalized)) {
    throw new Error(
      '"assetId" must be a hex-encoded Cardano asset unit or "lovelace"',
    );
  }

  if (normalized.length < CARDANO_POLICY_ID_HEX_LENGTH) {
    throw new Error('"assetId" must include a 56-character policy id');
  }

  const assetNameHex = normalized.slice(CARDANO_POLICY_ID_HEX_LENGTH);
  if (assetNameHex.length % 2 !== 0) {
    throw new Error('"assetId" token name bytes must be hex encoded');
  }

  return {
    assetId: normalized,
    policyId: normalized.slice(0, CARDANO_POLICY_ID_HEX_LENGTH),
    assetNameHex,
  };
}

function getVoucherPolicyId(manifest: BridgeManifest): string {
  const policyId = manifest.validators?.mint_voucher?.script_hash?.toLowerCase();
  if (!policyId) {
    throw new Error(
      'Bridge manifest does not include the Cardano voucher mint policy',
    );
  }
  return policyId;
}

function unresolvedVoucherTraceError(assetId: string, voucherHash: string): Error {
  return new Error(
    `Cardano asset ${assetId} matches the bridge voucher mint policy and CIP-67 voucher label, but denom trace ${voucherHash} could not be resolved. Refusing to treat it as a native Cardano asset.`,
  );
}

export function assertUniqueTraceRegistryEntries(
  entries: readonly TraceRegistryEntry[],
): void {
  const seen = new Set<string>();
  for (const entry of entries) {
    const normalizedHash = entry.voucher_hash.toLowerCase();
    if (seen.has(normalizedHash)) {
      throw new Error(
        `Duplicate trace-registry entries detected for voucher hash ${normalizedHash}`,
      );
    }
    seen.add(normalizedHash);
  }
}

function getKupmiosEndpoints(kupmiosUrl: string) {
  const [kupoUrl, ogmiosUrl] = kupmiosUrl.split(',').map((value) => value.trim());
  if (!kupoUrl || !ogmiosUrl) {
    throw new Error(
      'kupmiosUrl must be set to "<kupo-url>,<ogmios-url>" for on-chain trace-registry lookups.',
    );
  }

  return { kupoUrl, ogmiosUrl };
}

function isDemeterHost(hostname: string): boolean {
  return hostname.endsWith('.dmtr.host') || hostname.endsWith('.demeter.run');
}

function normalizeDemeterOgmiosEndpoint(
  ogmiosUrl: string,
  headers?: KupmiosAuthHeaders,
): { ogmiosUrl: string; headers?: KupmiosAuthHeaders } {
  const apiKey = headers?.ogmiosHeader?.['dmtr-api-key']?.trim();
  if (!apiKey) {
    return { ogmiosUrl, headers };
  }

  try {
    const parsed = new URL(ogmiosUrl);
    if (!isDemeterHost(parsed.hostname)) {
      return { ogmiosUrl, headers };
    }
    if (!parsed.host.startsWith(`${apiKey}.`)) {
      parsed.host = `${apiKey}.${parsed.host}`;
    }
    const nextHeaders: KupmiosAuthHeaders = { ...headers };
    // Demeter Ogmios uses host-based auth for HTTP JSON-RPC; the same key as a
    // header can leave POST requests waiting until the provider timeout.
    delete nextHeaders.ogmiosHeader;
    return {
      ogmiosUrl: parsed.toString().replace(/\/$/, ''),
      headers:
        nextHeaders.kupoHeader || nextHeaders.ogmiosHeader
          ? nextHeaders
          : undefined,
    };
  } catch {
    return { ogmiosUrl, headers };
  }
}

function describeFetchFailure(error: unknown): string {
  const cause =
    error instanceof Error
      ? (error as Error & { cause?: unknown }).cause
      : undefined;
  const causeRecord =
    typeof cause === 'object' && cause !== null
      ? (cause as Record<string, unknown>)
      : undefined;
  const code =
    typeof causeRecord?.code === 'string' ? causeRecord.code : undefined;
  const address =
    typeof causeRecord?.address === 'string' ? causeRecord.address : undefined;
  const port =
    typeof causeRecord?.port === 'string' || typeof causeRecord?.port === 'number'
      ? String(causeRecord.port)
      : undefined;
  const causeMessage = cause instanceof Error ? cause.message : undefined;

  if (code && address && port) {
    return `${code} while connecting to ${address}:${port}`;
  }

  if (code) {
    return causeMessage ? `${code}: ${causeMessage}` : code;
  }

  if (causeMessage) {
    return causeMessage;
  }

  if (error instanceof Error && error.message.trim()) {
    return error.message;
  }

  return String(error);
}

export function createTraceRegistryClient(
  config: TraceRegistryClientConfig,
): TraceRegistryClient {
  let bridgeManifestPromise: Promise<BridgeManifest> | null = null;
  let kupmiosProviderPromise: Promise<{
    Lucid: LucidModule;
    provider: KupmiosProvider;
  }> | null = null;

  const fetchImpl = config.fetchImpl ?? fetch;

  async function getBridgeManifest(): Promise<BridgeManifest> {
    if (!bridgeManifestPromise) {
      bridgeManifestPromise = (async () => {
        let response: Response;
        try {
          response = await fetchImpl(config.bridgeManifestUrl);
        } catch (error) {
          throw new Error(
            `Failed to load Cardano bridge manifest from ${config.bridgeManifestUrl}: ${describeFetchFailure(error)}`,
            { cause: error },
          );
        }

          if (!response.ok) {
            throw new Error(
              `Failed to load Cardano bridge manifest from ${config.bridgeManifestUrl} (${response.status})`,
            );
          }
          return response.json() as Promise<BridgeManifest>;
      })();
    }

    return bridgeManifestPromise;
  }

  async function getKupmiosProvider() {
    if (!kupmiosProviderPromise) {
      kupmiosProviderPromise = (async () => {
        const Lucid = await (eval(
          `import('@lucid-evolution/lucid')`,
        ) as Promise<LucidModule>);
        const { kupoUrl, ogmiosUrl: rawOgmiosUrl } = getKupmiosEndpoints(config.kupmiosUrl);
        const { ogmiosUrl, headers } = normalizeDemeterOgmiosEndpoint(
          rawOgmiosUrl,
          config.kupmiosHeaders,
        );

        return {
          Lucid,
          provider: new Lucid.Kupmios(
            kupoUrl,
            ogmiosUrl,
            headers,
          ) as unknown as KupmiosProvider,
        };
      })();
    }

    return kupmiosProviderPromise;
  }

  async function references(hash?: string) {
    const manifest = await getBridgeManifest();
    const address = manifest.validators?.voucher_metadata?.address;
    if (!address) throw new Error('Bridge manifest is missing the voucher metadata address');
    const policy = getVoucherPolicyId(manifest);
    const { provider, Lucid } = await getKupmiosProvider();
    const outputs = hash
      ? await provider.getUtxosWithUnit(address, deriveVoucherReferenceAssetId(policy, hash))
      : await provider.getUtxos(address);
    return readVoucherReferences(outputs, policy, address, Lucid, hash);
  }

  async function lookupCardanoAssetDenomTrace(
    assetId: string,
  ): Promise<CardanoAssetDenomTrace> {
    if (assetId.trim().toLowerCase() === LOVELACE) {
      return buildNativeAssetTrace(LOVELACE, LOVELACE, LOVELACE);
    }

    const parsed = parseCardanoAssetId(assetId);
    const manifest = await getBridgeManifest();
    const voucherPolicyId = getVoucherPolicyId(manifest);

    if (parsed.policyId !== voucherPolicyId) {
      return buildNativeAssetTrace(
        parsed.assetId,
        parsed.assetId,
        parsed.assetId,
      );
    }

    const parsedVoucherAssetName = parseVoucherAssetName(parsed.assetNameHex);
    if (parsedVoucherAssetName?.kind !== 'ft') {
      return buildNativeAssetTrace(
        parsed.assetId,
        parsed.assetId,
        parsed.assetId,
      );
    }

    const [entry] = await references(parsedVoucherAssetName.voucherDenomHash);
    if (!entry) {
      throw unresolvedVoucherTraceError(
        parsed.assetId,
        parsedVoucherAssetName.voucherDenomHash,
      );
    }

    return await mapVoucherTrace(
      parsed.assetId,
      entry.voucher_hash,
      entry.full_denom,
      entry.metadata,
      voucherPolicyId,
    );
  }

  async function lookupIbcDenomTrace(
    ibcDenomHash: string,
  ): Promise<CardanoAssetDenomTrace | null> {
    const normalizedHash = ibcDenomHash.trim().toLowerCase();
    if (!normalizedHash) {
      throw new Error('IBC denom hash cannot be empty');
    }

    const manifest = await getBridgeManifest();
    const voucherPolicyId = getVoucherPolicyId(manifest);
    const match = (await references()).find((entry) => entry.metadata.extra.ibcDenomHash === normalizedHash);
    if (!match) return null;
    return mapVoucherTrace(
      `${voucherPolicyId}${buildVoucherUserTokenNameFromDenomHash(match.voucher_hash)}`.toLowerCase(),
      match.voucher_hash,
      match.full_denom,
      match.metadata,
      voucherPolicyId,
    );
  }

  async function listCardanoIbcAssets(): Promise<CardanoAssetDenomTrace[]> {
    const manifest = await getBridgeManifest();
    const voucherPolicyId = getVoucherPolicyId(manifest);
    const entries = await references();

    const traces = await Promise.all(
      entries.map(async (entry) =>
        mapVoucherTrace(
          `${voucherPolicyId}${buildVoucherUserTokenNameFromDenomHash(entry.voucher_hash)}`.toLowerCase(),
          entry.voucher_hash,
          entry.full_denom,
          entry.metadata,
          voucherPolicyId,
        ),
      ),
    );

    return traces.sort(
      (left, right) =>
        left.fullDenom.localeCompare(right.fullDenom) ||
        left.assetId.localeCompare(right.assetId),
    );
  }

  return {
    lookupCardanoAssetDenomTrace,
    lookupIbcDenomTrace,
    listCardanoIbcAssets,
  };
}
