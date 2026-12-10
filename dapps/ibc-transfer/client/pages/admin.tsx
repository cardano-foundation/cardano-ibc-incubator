import { useState } from 'react';
import { useRouter } from 'next/router';
import Head from 'next/head';
import { useQuery } from '@tanstack/react-query';
import { useWallet } from '@meshsdk/react';
import {
  Alert,
  Box,
  Button,
  Checkbox,
  Code,
  Container,
  DarkMode,
  FormLabel,
  Heading,
  Select,
  Stack,
  Text,
} from '@chakra-ui/react';
import { dappApiPath } from '@/configs/runtime';
import {
  governanceActions,
  matchesBridgeState,
  type GovernanceState,
  type GovernanceSession,
} from '@/types/governance';
import { resolveCardanoProvider } from '@/utils/cardanoWalletTx';
import type { MintLockAction } from '@cardano-ibc/tx-builder-runtime';

async function governance<T>(path = '', body?: unknown): Promise<T> {
  const response = await fetch(
    dappApiPath(`/api/cardano/governance${path}`),
    body === undefined
      ? {}
      : {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        },
  );
  const result = await response.json();
  if (!response.ok)
    throw new Error(result.message || 'Governance request failed');
  return result;
}

const states: Record<string, string> = {
  Active: 'Voucher issuance is open',
  MintLocked: 'New voucher issuance is locked',
  MintUnlockPending: 'Reopening vote approved',
  ShuttingDown: 'Bridge shutdown is permanent',
};

async function walletPayments(name: string, network: string) {
  const api = await resolveCardanoProvider(name).enable();
  const CML = await import('@anastasia-labs/cardano-multiplatform-lib-browser');
  const [used, unused, change] = await Promise.all([
    api.getUsedAddresses?.(),
    api.getUnusedAddresses?.(),
    api.getChangeAddress?.(),
  ]);
  const payments = [];
  for (const hex of new Set([
    ...(used ?? []),
    ...(unused ?? []),
    ...(change ? [change] : []),
  ])) {
    const address = CML.Address.from_hex(hex);
    if (address.network_id() !== (network === 'Mainnet' ? 1 : 0))
      throw new Error('Switch your wallet to the bridge network.');
    const key = address.payment_cred()?.as_pub_key()?.to_hex();
    if (key) payments.push({ key, address: address.to_bech32() });
  }
  return payments;
}

async function signReviewed(
  session: GovernanceSession,
  walletName: string,
  hash: string,
) {
  const CML = await import('@anastasia-labs/cardano-multiplatform-lib-browser');
  const tx = CML.Transaction.from_cbor_hex(session.cbor);
  if (
    CML.hash_transaction(tx.body()).to_hex() !== hash ||
    tx.body().fee().toString() !== session.fee
  ) {
    throw new Error(
      'The transaction does not match the link or displayed fee.',
    );
  }
  const required = tx.body().required_signers();
  const keys = Array.from({ length: required?.len() ?? 0 }, (_, i) =>
    required!.get(i).to_hex(),
  );
  const feeKey = CML.Address.from_bech32(session.feeAddress)
    .payment_cred()
    ?.as_pub_key()
    ?.to_hex();
  if (
    !feeKey ||
    !keys.includes(feeKey) ||
    keys.length !== session.required.length ||
    keys.some((key) => !session.required.includes(key))
  ) {
    throw new Error('The required signers do not match the review.');
  }
  const inputs = tx.body().inputs();
  const spends = tx.witness_set().redeemers()?.to_flat_format();
  const tags = {
    'mint-lock': 14n,
    'propose-mint-unlock': 15n,
    'apply-mint-unlock': 16n,
  };
  let matched = false;
  for (let i = 0; spends && i < spends.len(); i += 1) {
    const entry = spends.get(i);
    if (entry.tag() !== CML.RedeemerTag.Spend) continue;
    const input = inputs.get(Number(entry.index()));
    matched ||=
      `${input.transaction_id().to_hex()}#${input.index()}` ===
        session.hostRef &&
      entry.data().as_constr_plutus_data()?.alternative() ===
        tags[session.action];
  }
  if (!matched)
    throw new Error(
      'The HostState transaction does not perform the displayed action.',
    );
  const api = await resolveCardanoProvider(walletName).enable();
  const witness = await api.signTx(session.cbor, true);
  return governance<GovernanceSession>(`/${hash}/sign`, { witness });
}

function GovernancePanel() {
  const router = useRouter();
  const { connected, name } = useWallet();
  const hash = typeof router.query.tx === 'string' ? router.query.tx : '';
  const [action, setAction] = useState<MintLockAction>('mint-lock');
  const [selected, setSelected] = useState<string[]>([]);
  const [payFrom, setPayFrom] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const live = useQuery<GovernanceState, Error>(
    ['governance'],
    () => governance(),
    { refetchInterval: 10000, retry: false },
  );
  const proposal = useQuery<GovernanceSession, Error>(
    ['governance-tx', hash],
    () => governance(`/${hash}`),
    {
      enabled: !!hash,
      refetchInterval: (data) => (data?.submitted ? false : 3000),
      retry: false,
    },
  );
  const wallet = useQuery(
    ['governance-wallet', name, connected, live.data?.network],
    () => walletPayments(name!, live.data!.network),
    {
      enabled: !!(connected && name && live.data),
      retry: false,
      refetchInterval: 10000,
    },
  );
  const state = live.data;
  const session = proposal.data;
  const payments = connected ? wallet.data ?? [] : [];
  const mine = payments.filter((p) => state?.signers.includes(p.key));
  const payer = mine.find((p) => p.address === payFrom) ?? mine[0];
  const voters =
    state?.signers.filter(
      (key) => key === payer?.key || selected.includes(key),
    ) ?? [];
  const stale = session && state && !matchesBridgeState(session, state);
  const expired = session && Date.now() >= session.expiresAt;
  const available: MintLockAction[] = [];
  if (state && state.state !== 'ShuttingDown') {
    if (state.state !== 'MintLocked') available.push('mint-lock');
    if (state.ready && state.state !== 'Active')
      available.push('propose-mint-unlock');
    if (
      state.ready &&
      state.unlockValid &&
      state.unlockAt !== null &&
      Date.now() >= state.unlockAt
    )
      available.push('apply-mint-unlock');
  }
  const chosen = available.includes(action) ? action : available[0];
  const vote = chosen !== 'apply-mint-unlock';
  const run = async (work: () => Promise<void>) => {
    setBusy(true);
    setMessage('');
    try {
      await work();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  };
  const error = live.error || proposal.error || wallet.error;
  return (
    <Container maxW="3xl" py={10}>
      <Head>
        <title>Bridge governance</title>
      </Head>
      <Stack spacing={5}>
        <Heading>Bridge governance</Heading>
        {error instanceof Error && (
          <Alert status="error">{error.message}</Alert>
        )}
        {message && <Alert role="status">{message}</Alert>}
        {!state && live.isLoading && <Text>Loading bridge registry…</Text>}
        {state && (
          <>
            <Box>
              <Heading size="md">{states[state.state]}</Heading>
              <Text>
                {state.network} · {state.quorum} of {state.signers.length}{' '}
                governors required for a vote
              </Text>
              {state.unlockAt !== null && (
                <Text>
                  Reopening delay ends{' '}
                  {new Date(state.unlockAt).toLocaleString()}.
                </Text>
              )}
            </Box>
            {!hash && (
              <Stack>
                <Heading size="sm">Governors</Heading>
                {state.signers.map((key) => (
                  <Code key={key} overflowWrap="anywhere">
                    {key}
                    {mine.some((p) => p.key === key) ? ' (your wallet)' : ''}
                  </Code>
                ))}
                {!payer && (
                  <Text>
                    {connected
                      ? 'This wallet has no matching governor payment key.'
                      : 'Connect a governor wallet to prepare a transaction.'}
                  </Text>
                )}
                {payer && chosen && (
                  <>
                    <FormLabel htmlFor="action">Governance action</FormLabel>
                    <Select
                      id="action"
                      value={chosen}
                      onChange={(e) =>
                        setAction(e.target.value as MintLockAction)
                      }
                    >
                      {available.map((a) => (
                        <option key={a} value={a}>
                          {governanceActions[a]}
                        </option>
                      ))}
                    </Select>
                    <FormLabel htmlFor="payer">
                      Your fee and collateral address
                    </FormLabel>
                    <Select
                      id="payer"
                      value={payer.address}
                      onChange={(e) => setPayFrom(e.target.value)}
                    >
                      {mine.map((p) => (
                        <option key={p.address}>{p.address}</option>
                      ))}
                    </Select>
                    {vote && (
                      <>
                        <Text>
                          Choose the governors who will sign this transaction.
                        </Text>
                        {state.signers.map((key) => (
                          <Checkbox
                            key={key}
                            isChecked={voters.includes(key)}
                            isDisabled={key === payer.key}
                            onChange={(e) =>
                              setSelected(
                                e.target.checked
                                  ? [...selected, key]
                                  : selected.filter((k) => k !== key),
                              )
                            }
                          >
                            <Code overflowWrap="anywhere">{key}</Code>
                          </Checkbox>
                        ))}
                      </>
                    )}
                    <Button
                      isLoading={busy}
                      isDisabled={vote && voters.length < state.quorum}
                      onClick={() =>
                        run(async () => {
                          const draft = await governance<GovernanceSession>(
                            '',
                            {
                              action: chosen,
                              feeAddress: payer.address,
                              signers: vote ? voters : [],
                            },
                          );
                          await router.push({
                            pathname: '/admin',
                            query: { tx: draft.hash },
                          });
                        })
                      }
                    >
                      Prepare transaction
                    </Button>
                  </>
                )}
              </Stack>
            )}
          </>
        )}
        {hash && !session && proposal.isLoading && (
          <Text>Loading transaction…</Text>
        )}
        {hash && session && (
          <Stack spacing={3}>
            <Heading size="md">{governanceActions[session.action]}</Heading>
            <Text>Transaction hash</Text>
            <Code overflowWrap="anywhere">{session.hash}</Code>
            <Text>
              Fee: {session.fee} lovelace · Expires{' '}
              {new Date(session.expiresAt).toLocaleString()}
            </Text>
            <Text overflowWrap="anywhere">Paid by {session.feeAddress}</Text>
            <Heading size="sm">
              {session.signed.length} of {session.required.length} required keys
              signed
            </Heading>
            {session.required.map((key) => (
              <Text key={key} overflowWrap="anywhere">
                {session.signed.includes(key) ? 'Signed' : 'Waiting'} ·{' '}
                <Code overflowWrap="anywhere">{key}</Code>
              </Text>
            ))}
            {session.submitted ||
            state?.hostRef.split('#')[0] === session.hash ? (
              <Alert status="success">Transaction submitted.</Alert>
            ) : expired || stale ? (
              <Alert status="warning">
                {expired
                  ? 'This transaction expired.'
                  : 'Bridge state changed.'}{' '}
                Prepare a new transaction and collect fresh signatures.
              </Alert>
            ) : (
              <>
                <Button
                  onClick={() =>
                    run(async () => {
                      await navigator.clipboard.writeText(window.location.href);
                      setMessage('Signing link copied.');
                    })
                  }
                >
                  Copy signing link
                </Button>
                {state &&
                  !live.isError &&
                  payments.some(
                    (p) =>
                      session.required.includes(p.key) &&
                      !session.signed.includes(p.key),
                  ) && (
                    <Button
                      isLoading={busy}
                      onClick={() =>
                        run(async () => {
                          await signReviewed(session, name!, hash);
                          await proposal.refetch();
                        })
                      }
                    >
                      Sign with wallet
                    </Button>
                  )}
                {!connected && <Text>Connect your wallet to sign.</Text>}
                {session.signed.length === session.required.length && (
                  <Button
                    isLoading={busy || session.submitting}
                    onClick={() =>
                      run(async () => {
                        await governance(`/${hash}/submit`, {});
                        await proposal.refetch();
                      })
                    }
                  >
                    Submit signed transaction
                  </Button>
                )}
              </>
            )}
          </Stack>
        )}
        {hash && (
          <Button
            variant="link"
            onClick={() => {
              setMessage('');
              void router.push('/admin');
            }}
          >
            Back to bridge governance
          </Button>
        )}
      </Stack>
    </Container>
  );
}

export default function Admin() {
  return (
    <DarkMode>
      <GovernancePanel />
    </DarkMode>
  );
}
