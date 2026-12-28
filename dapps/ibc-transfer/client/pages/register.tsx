import { useState } from 'react';
import { useRouter } from 'next/router';
import Link from 'next/link';
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { useWallet } from '@meshsdk/react';
import {
  Box,
  Button,
  FormLabel,
  Heading,
  Select,
  Stack,
  Text,
} from '@chakra-ui/react';
import BigNumber from 'bignumber.js';
import {
  registration,
  type RegistrationQuote,
} from '@/apis/restapi/registration';
import { useSafeCardanoAddress } from '@/hooks/useSafeCardanoAddress';
import { signAndSubmitCardanoTxWithCip30 } from '@/utils/cardanoWalletTx';
import { planTransferRoute } from '@/apis/restapi/cardano';
import { CARDANO_IBC_CHAIN_ID } from '@/configs/runtime';
import {
  activeRuntimeConfig,
  cosmosRuntimeChains,
  isRuntimeRouteEnabled,
} from '@/configs/runtimeConfig';
import {
  sourceAssets,
  linkedAsset,
  registrationRoute,
} from '@/utils/voucherRegistration';
import { COLOR } from '@/styles/color';

const sources = cosmosRuntimeChains.filter(
  (chain) =>
    activeRuntimeConfig.enabled &&
    chain.visibleInSelector &&
    !chain.disabledReason &&
    chain.restEndpoint &&
    isRuntimeRouteEnabled(chain.id, CARDANO_IBC_CHAIN_ID),
);

const ada = (amount: string) => new BigNumber(amount).shiftedBy(-6).toFixed();

export default function Register() {
  const { query } = useRouter();
  const { name, connected } = useWallet();
  const address = useSafeCardanoAddress();
  const [selection, setSelection] = useState<{
    source: string;
    asset: string;
  }>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [quote, setQuote] = useState<{
    trace: string;
    payer: string;
    tx: RegistrationQuote;
  }>();
  const [submitted, setSubmitted] = useState<{ trace: string; hash: string }>();
  const sourceId =
    selection?.source ??
    query.source ??
    (sources.length === 1 ? sources[0].id : '');
  const source = sources.find((chain) => chain.id === sourceId);
  const endpoint = source?.restEndpoint || '';
  const requested =
    selection?.asset ?? (typeof query.asset === 'string' ? query.asset : '');
  const expectedChannel =
    !selection && typeof query.channel === 'string' ? query.channel : undefined;

  const bank = useInfiniteQuery(
    ['registration-assets', source?.id],
    ({ pageParam, signal }) => sourceAssets(endpoint, pageParam, signal),
    { enabled: !!source, retry: false, getNextPageParam: (page) => page.next },
  );
  const choices = new Map(
    source?.assets?.map(({ base, symbol }) => [
      base,
      symbol === base ? base : `${symbol} (${base})`,
    ]),
  );
  bank.data?.pages.forEach(({ denoms }) =>
    denoms.forEach((denom) => {
      if (!choices.has(denom)) choices.set(denom, denom);
    }),
  );
  const linked = useQuery(
    ['linked-asset', source?.id, requested],
    ({ signal }) => linkedAsset(endpoint, requested, signal),
    {
      enabled: !!source && !selection && !!requested && !choices.has(requested),
      retry: false,
    },
  );
  if (linked.data && !choices.has(linked.data))
    choices.set(linked.data, linked.data);
  const asset = choices.has(requested) ? requested : '';

  async function resolveRoute() {
    if (!source || !asset) throw new Error('Select a source chain and asset.');
    const plan = await planTransferRoute({
      fromChainId: source.ibcChainId,
      toChainId: CARDANO_IBC_CHAIN_ID,
      tokenDenom: asset,
      expectedChainPath: [source.ibcChainId, CARDANO_IBC_CHAIN_ID],
    });
    return registrationRoute(plan, asset, endpoint, expectedChannel);
  }
  const route = useQuery(
    ['registration-route', source?.id, asset, expectedChannel],
    resolveRoute,
    { enabled: !!asset, retry: false },
  );
  const trace = route.isSuccess ? route.data.trace || '' : '';
  const pending = submitted?.trace === trace;
  const status = useQuery(['registration', trace], () => registration(trace), {
    enabled: !!trace,
    retry: false,
    refetchInterval: (data) => (pending && !data?.registered ? 5000 : false),
  });
  const tx =
    quote?.trace === trace && quote.payer === address ? quote.tx : undefined;

  async function register() {
    if (!address || !name || !trace || busy) return;
    setBusy(true);
    setError('');
    try {
      const current = await resolveRoute();
      if (current.trace !== trace || current.source !== route.data?.source) {
        throw new Error(
          'The route changed. Review the asset and channel again.',
        );
      }
      if (!tx) {
        const result = await registration(trace, address);
        if (result.registered) await status.refetch();
        else if (result.quote)
          setQuote({ trace, payer: address, tx: result.quote });
        return;
      }
      // A competing registration invalidates the bucket input. Recheck
      // before prompting the user and never automatically retry a signature.
      if (!(await registration(trace)).registered) {
        const hash = await signAndSubmitCardanoTxWithCip30(tx.cbor, name);
        setSubmitted({ trace, hash });
      }
      setQuote(undefined);
      await status.refetch();
    } catch (e) {
      setQuote(undefined);
      setError(e instanceof Error ? e.message : 'Registration failed.');
      await route.refetch();
      await status.refetch();
    } finally {
      setBusy(false);
    }
  }

  function reset() {
    setQuote(undefined);
    setError('');
  }

  return (
    <Box maxW="500px" mx="auto" mt="44px" px="16px" pb="32px">
      <Stack bg={COLOR.neutral_6} borderRadius="16px" p={6} spacing={4}>
        <Heading size="md">Register an asset</Heading>
        <Text fontSize="sm">
          Anyone can fund the one-time Cardano registration for this asset and
          channel. Registration creates a permanent metadata NFT. It does not
          transfer tokens or verify the issuer.
        </Text>
        <Box>
          <FormLabel htmlFor="source">Source chain</FormLabel>
          <Select
            id="source"
            placeholder="Select a chain"
            value={source?.id || ''}
            isDisabled={busy}
            onChange={(e) => {
              reset();
              setSelection({ source: e.target.value, asset: '' });
            }}
          >
            {sources.map((chain) => (
              <option key={chain.id} value={chain.id}>
                {chain.prettyName} ({chain.ibcChainId})
              </option>
            ))}
          </Select>
          {!sources.length && <Text>No source chains are enabled.</Text>}
        </Box>
        <Box>
          <FormLabel htmlFor="asset">Asset</FormLabel>
          <Select
            id="asset"
            placeholder="Select an asset"
            value={asset}
            isDisabled={busy || !source}
            onChange={(e) => {
              reset();
              setSelection({ source: source!.id, asset: e.target.value });
            }}
          >
            {Array.from(choices, ([denom, label]) => (
              <option key={denom} value={denom}>
                {label}
              </option>
            ))}
          </Select>
          {source && bank.isLoading && <Text>Loading assets…</Text>}
          {bank.isError && (
            <Button onClick={() => bank.refetch()}>Retry asset lookup</Button>
          )}
          {bank.hasNextPage && (
            <Button
              isLoading={bank.isFetchingNextPage}
              onClick={() => bank.fetchNextPage()}
            >
              Load more assets
            </Button>
          )}
          {source && requested && !asset && !linked.isFetching && (
            <Text>The linked asset is unavailable. Select a listed asset.</Text>
          )}
        </Box>
        {asset && route.isLoading && <Text>Checking transfer channel…</Text>}
        {asset && route.isError && (
          <Box>
            <Text>
              {route.error instanceof Error
                ? route.error.message
                : 'Could not verify the route.'}
            </Text>
            <Button onClick={() => route.refetch()}>Retry route lookup</Button>
          </Box>
        )}
        {route.isSuccess && (
          <Box>
            <Text>
              {source?.prettyName} {route.data.source} → Cardano{' '}
              {route.data.destination}
            </Text>
            {trace ? (
              <Text as="code" overflowWrap="anywhere">
                {trace}
              </Text>
            ) : (
              <Text>
                This asset returns from escrow and needs no registration.
              </Text>
            )}
          </Box>
        )}
        <Box aria-live="polite">
          {trace && status.isError && (
            <Button onClick={() => status.refetch()}>
              Registration unavailable. Retry
            </Button>
          )}
          {trace && status.isLoading && <Text>Checking registration…</Text>}
          {pending && (
            <Text overflowWrap="anywhere">
              Submitted transaction {submitted?.hash}
            </Text>
          )}
          {trace && status.data?.registered && (
            <Text>Registered. This asset can now be transferred.</Text>
          )}
          {pending && !status.data?.registered && !status.isError && (
            <Text>Waiting for confirmation…</Text>
          )}
          {error && <Text color="orange.200">{error}</Text>}
        </Box>
        {trace &&
          status.isSuccess &&
          !status.data.registered &&
          !pending &&
          (!connected || !address ? (
            <Text>Connect a funded Cardano wallet to review the cost.</Text>
          ) : (
            <>
              {tx && (
                <Stack>
                  <Text>
                    Registration locks {ada(tx.lockedLovelace)} ADA permanently.
                  </Text>
                  <Text>Network fee {ada(tx.feeLovelace)} ADA</Text>
                  <Text fontWeight={700}>
                    Total{' '}
                    {ada(
                      new BigNumber(tx.lockedLovelace)
                        .plus(tx.feeLovelace)
                        .toFixed(),
                    )}{' '}
                    ADA
                  </Text>
                </Stack>
              )}
              <Button
                isLoading={busy}
                colorScheme="blue"
                onClick={() => register()}
              >
                {tx ? 'Sign and register' : 'Review registration cost'}
              </Button>
            </>
          ))}
        <Link href="/transfer">Back to transfer</Link>
      </Stack>
    </Box>
  );
}
