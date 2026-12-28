import { useEffect, useState } from 'react';
import { useRouter } from 'next/router';
import Link from 'next/link';
import { useQuery } from '@tanstack/react-query';
import { useWallet } from '@meshsdk/react';
import {
  Box,
  Button,
  FormLabel,
  Heading,
  Input,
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
import { safeAssetText } from '@/utils/cardanoAssetPresentation';
import { dappApiPath } from '@/configs/runtime';
import { COLOR } from '@/styles/color';

type Channel = {
  port_id: string;
  channel_id: string;
  state: string;
  counterparty: { port_id: string; channel_id: string };
};

const ada = (amount: string) => new BigNumber(amount).shiftedBy(-6).toFixed();

export default function Register() {
  const { query } = useRouter();
  const { name, connected } = useWallet();
  const address = useSafeCardanoAddress();
  const [selection, setSelection] = useState<string>();
  const [input, setInput] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [quote, setQuote] = useState<{
    trace: string;
    payer: string;
    tx: RegistrationQuote;
  }>();
  const [submitted, setSubmitted] = useState<{ trace: string; hash: string }>();
  const channel =
    selection ?? (typeof query.channel === 'string' ? query.channel : '');
  const denom = input ?? (typeof query.denom === 'string' ? query.denom : '');
  const trace = `transfer/${channel}/${denom}`;
  const channels = useQuery<Channel[]>(['registration-channels'], async () => {
    const response = await fetch(dappApiPath('/api/cardano/channel-ends'));
    if (!response.ok) throw new Error('Channel lookup failed');
    const result = await response.json();
    return result.channels.filter(
      (c: Channel) => c.port_id === 'transfer' && c.state === 'Open',
    );
  });
  const route = channels.data?.find((c) => c.channel_id === channel);
  const returning =
    route &&
    denom.startsWith(
      `${route.counterparty.port_id}/${route.counterparty.channel_id}/`,
    );
  const valid =
    !!route &&
    !!denom &&
    safeAssetText(denom) === denom &&
    !returning &&
    !/^ibc\/[a-f0-9]{64}$/i.test(denom);
  const [checkedTrace, setCheckedTrace] = useState('');
  useEffect(() => {
    const timer = setTimeout(() => setCheckedTrace(trace), 300);
    return () => clearTimeout(timer);
  }, [trace]);
  const pending = submitted?.trace === trace;
  const status = useQuery(['registration', trace], () => registration(trace), {
    enabled: valid && trace === checkedTrace,
    retry: false,
    refetchInterval: (data) => (pending && !data?.registered ? 5000 : false),
  });
  const tx =
    quote?.trace === trace && quote.payer === address ? quote.tx : undefined;

  async function register() {
    if (!address || !name || !valid || busy) return;
    setBusy(true);
    setError('');
    try {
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
          <FormLabel htmlFor="channel">Cardano channel</FormLabel>
          <Select
            id="channel"
            placeholder="Select an open channel"
            value={channel}
            isDisabled={busy}
            onChange={(e) => {
              reset();
              setSelection(e.target.value);
            }}
          >
            {channels.data?.map((c) => (
              <option key={c.channel_id} value={c.channel_id}>
                {c.channel_id} (source {c.counterparty.channel_id})
              </option>
            ))}
          </Select>
          {channels.isError && (
            <Button onClick={() => channels.refetch()}>
              Retry channel lookup
            </Button>
          )}
          {channels.isSuccess && !channels.data.length && (
            <Text>No open transfer channels.</Text>
          )}
        </Box>
        <Box>
          <FormLabel htmlFor="denom">Source denomination</FormLabel>
          <Input
            id="denom"
            placeholder="uatom"
            value={denom}
            maxLength={256}
            isDisabled={busy}
            onChange={(e) => {
              reset();
              setInput(e.target.value);
            }}
          />
          <Text fontSize="sm" mt={2}>
            Use the base denomination or the full source trace for an IBC token.
          </Text>
        </Box>
        {route && denom && !valid && (
          <Text>
            {returning
              ? 'This asset returns from escrow and needs no registration.'
              : 'Enter the full denomination without an IBC hash or surrounding spaces.'}
          </Text>
        )}
        {valid && (
          <Text as="code" overflowWrap="anywhere">
            {trace}
          </Text>
        )}
        <Box aria-live="polite">
          {valid && status.isError && (
            <Button onClick={() => status.refetch()}>
              Registration unavailable. Retry
            </Button>
          )}
          {valid && status.isLoading && <Text>Checking registration…</Text>}
          {pending && (
            <Text overflowWrap="anywhere">
              Submitted transaction {submitted?.hash}
            </Text>
          )}
          {valid && status.data?.registered && (
            <Text>Registered. This asset can now be transferred.</Text>
          )}
          {pending && !status.data?.registered && !status.isError && (
            <Text>Waiting for confirmation…</Text>
          )}
          {error && <Text color="orange.200">{error}</Text>}
        </Box>
        {valid &&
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
