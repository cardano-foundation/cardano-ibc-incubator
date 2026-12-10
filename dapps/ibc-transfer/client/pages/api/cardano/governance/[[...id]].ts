import type { NextApiRequest, NextApiResponse } from 'next';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  createTxBuilderRuntime,
  type MintLockAction,
} from '@cardano-ibc/tx-builder-runtime';
import {
  CARDANO_BRIDGE_MANIFEST_URL,
  KUPMIOS_URL,
  KUPMIOS_AUTH_HEADERS,
} from '@/configs/runtime';
import { fetchCardanoResource } from '@/services/validatedBridgeManifestFetch';
import { GovernanceSessions } from '@/services/governanceSessions';
import { governanceActions, matchesBridgeState } from '@/types/governance';

const runtime = createTxBuilderRuntime({
  bridgeManifestUrl: CARDANO_BRIDGE_MANIFEST_URL,
  kupmiosUrl: KUPMIOS_URL,
  kupmiosHeaders: KUPMIOS_AUTH_HEADERS,
  fetchImpl: fetchCardanoResource,
});

let store: GovernanceSessions;
function sessions() {
  if (!store) {
    const directory = process.env.IBC_TRANSFER_GOVERNANCE_DIR || '.governance';
    mkdirSync(directory, { recursive: true });
    store = new GovernanceSessions(
      new DatabaseSync(join(directory, 'sessions.sqlite')),
    );
  }
  return store;
}

export default async function handler(
  req: NextApiRequest,
  res: NextApiResponse,
) {
  res.setHeader('Cache-Control', 'no-store');
  const path = req.query.id ?? [];
  if (
    !Array.isArray(path) ||
    path.length > 2 ||
    (path.length && !/^[a-f0-9]{64}$/.test(path[0]))
  ) {
    return res.status(404).end();
  }
  const [hash, operation] = path;
  try {
    if (req.method === 'GET' && !operation) {
      return res.json(
        hash ? sessions().read(hash) : await runtime.getGovernance(),
      );
    }
    if (req.method !== 'POST') {
      res.setHeader('Allow', operation ? 'POST' : 'GET, POST');
      return res.status(405).end();
    }
    if (!req.headers['content-type']?.startsWith('application/json'))
      return res.status(415).end();
    if (!hash) {
      const { action, feeAddress, signers } = req.body ?? {};
      if (
        typeof action !== 'string' ||
        !Object.hasOwn(governanceActions, action) ||
        typeof feeAddress !== 'string' ||
        !Array.isArray(signers) ||
        signers.length > 7 ||
        !signers.every(
          (key) => typeof key === 'string' && /^[a-f0-9]{56}$/.test(key),
        )
      ) {
        return res.status(400).json({
          message: 'Invalid governance action, fee address or signers',
        });
      }
      const draft = await runtime.buildGovernanceTransaction(
        action as MintLockAction,
        feeAddress,
        signers,
      );
      return res.status(201).json(sessions().save(draft));
    }
    if (operation === 'sign' && typeof req.body?.witness === 'string') {
      const session = sessions().read(hash);
      if (
        !session.submitted &&
        !matchesBridgeState(session, await runtime.getGovernance())
      ) {
        return res
          .status(409)
          .json({
            message: 'Bridge state changed. Prepare a new transaction.',
          });
      }
      return res.json(sessions().sign(hash, req.body.witness));
    }
    if (operation === 'submit')
      return res.json(
        await sessions().submit(hash, async (cbor) => {
          const state = await runtime.getGovernance();
          // A lost broadcast response may be retried after the transaction landed.
          if (state.hostRef.split('#')[0] === hash) return hash;
          if (!matchesBridgeState(sessions().read(hash), state))
            throw new Error(
              'Bridge state changed. Check the transaction hash on chain before preparing another vote.',
            );
          const { txHash } = await runtime.submitSignedTransaction({
            signed_tx_cbor: cbor,
            description: 'Bridge governance',
          });
          return txHash;
        }),
      );
    return res.status(404).end();
  } catch (error) {
    return res.status(400).json({
      message:
        error instanceof Error ? error.message : 'Governance request failed',
    });
  }
}
