import type {
  createTxBuilderRuntime,
  MintLockAction,
} from '@cardano-ibc/tx-builder-runtime';

type Runtime = ReturnType<typeof createTxBuilderRuntime>;
export type GovernanceState = Awaited<ReturnType<Runtime['getGovernance']>>;
export type GovernanceDraft = Awaited<
  ReturnType<Runtime['buildGovernanceTransaction']>
>;
export type GovernanceSession = GovernanceDraft & {
  signed: string[];
  submitted: boolean;
  submitting: boolean;
};
export const governanceActions: Record<MintLockAction, string> = {
  'mint-lock': 'Stop new voucher issuance',
  'propose-mint-unlock': 'Vote to reopen issuance',
  'apply-mint-unlock': 'Reopen issuance after the delay',
};

export function matchesBridgeState(
  session: GovernanceDraft,
  state: GovernanceState,
) {
  return (
    session.network === state.network &&
    session.bridge === state.bridge &&
    session.hostRef === state.hostRef &&
    session.registryRef === state.registryRef
  );
}
