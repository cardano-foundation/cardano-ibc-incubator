import { createStore, get, update } from 'idb-keyval';
import type { NetworkItemProps } from '@/components/NetworkItem/NetworkItem';
import type { TransferTokenItemProps } from '@/components/TransferTokenItem/TransferTokenItem';
import type { FundedIntent } from './cardanoIntent';

const RESUMABLE_TRANSFER_STORAGE_KEY = 'ibc-swap:resumable-transfer:v1';

export type ResumableTransferRecord = {
  version: 1;
  cardanoSubmission?: {
    signedTxCbor: string;
    status: 'pending' | 'submitted';
  };
  intent?: FundedIntent;
  sourceTxHash: string;
  sourceChainId: string;
  destinationChainId: string;
  sourceWalletAddress?: string;
  destinationAddress?: string;
  sendAmount?: string;
  estReceiveAmount?: string;
  estTime?: string;
  estFee?: string;
  fromNetwork?: NetworkItemProps;
  toNetwork?: NetworkItemProps;
  selectedToken?: TransferTokenItemProps;
  createdAt: string;
};

const canUseBrowserStorage = (): boolean => typeof window !== 'undefined';

const recoveryKeys = createStore('ibc-swap-recovery', 'keys');
const keyName = 'transfer-record';

async function encryptTransferRecord(record: ResumableTransferRecord) {
  let key = await get<CryptoKey>(keyName, recoveryKeys);
  if (!key) {
    const candidate = await crypto.subtle.generateKey(
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt', 'decrypt'],
    );
    // Tabs creating their first record must agree on the same persisted key.
    await update<CryptoKey>(
      keyName,
      (existing) => existing ?? candidate,
      recoveryKeys,
    );
    key = await get<CryptoKey>(keyName, recoveryKeys);
  }
  if (!key) throw new Error('Transfer recovery key was not saved.');
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv },
    key,
    new TextEncoder().encode(JSON.stringify(record)),
  );
  return JSON.stringify({
    version: 2,
    iv: Array.from(iv),
    ciphertext: Array.from(new Uint8Array(ciphertext)),
  });
}

async function decodeStoredRecord(
  value: string,
): Promise<Partial<ResumableTransferRecord>> {
  const saved = JSON.parse(value);
  if (saved.version !== 2) return saved;
  const key = await get<CryptoKey>(keyName, recoveryKeys);
  if (!key) throw new Error('Transfer recovery key is unavailable.');
  const data = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: new Uint8Array(saved.iv) },
    key,
    new Uint8Array(saved.ciphertext),
  );
  return JSON.parse(new TextDecoder().decode(data));
}

const readStoredRecord = async (): Promise<ResumableTransferRecord | null> => {
  if (!canUseBrowserStorage()) return null;
  try {
    const value = window.localStorage.getItem(RESUMABLE_TRANSFER_STORAGE_KEY);
    if (!value) return null;
    const record = await decodeStoredRecord(value);
    if (
      record.version !== 1 ||
      !record.sourceTxHash ||
      !record.sourceChainId ||
      !record.destinationChainId
    ) {
      return null;
    }
    return record as ResumableTransferRecord;
  } catch {
    return null;
  }
};

type ResumableTransferUrlRecord = Pick<
  ResumableTransferRecord,
  'version' | 'sourceTxHash' | 'sourceChainId' | 'destinationChainId'
>;

const readUrlRecord = (): ResumableTransferUrlRecord | null => {
  if (!canUseBrowserStorage()) return null;
  const params = new URLSearchParams(window.location.search);
  const sourceTxHash = params.get('sourceTxHash')?.trim();
  const sourceChainId = params.get('sourceChainId')?.trim();
  const destinationChainId = params.get('destinationChainId')?.trim();
  if (!sourceTxHash || !sourceChainId || !destinationChainId) return null;
  return {
    version: 1,
    sourceTxHash,
    sourceChainId,
    destinationChainId,
  };
};

export const readResumableTransfer =
  async (): Promise<ResumableTransferRecord | null> => {
    const urlRecord = readUrlRecord();
    const storedRecord = await readStoredRecord();
    if (!urlRecord) return storedRecord;
    if (storedRecord?.sourceTxHash === urlRecord.sourceTxHash) {
      return {
        ...storedRecord,
        ...urlRecord,
        version: 1,
      };
    }
    return {
      version: 1,
      sourceTxHash: urlRecord.sourceTxHash,
      sourceChainId: urlRecord.sourceChainId,
      destinationChainId: urlRecord.destinationChainId,
      createdAt: new Date().toISOString(),
    };
  };

export type PersistResumableTransferResult = {
  stored: boolean;
  urlUpdated: boolean;
};

// Storage can be full or blocked; that must never fail a submitted transfer.
const tryBrowserUpdate = (operation: () => void): boolean => {
  try {
    operation();
    return true;
  } catch {
    return false;
  }
};

export const persistResumableTransfer = async (
  record: ResumableTransferRecord,
  requireStorage = false,
): Promise<PersistResumableTransferResult> => {
  let stored = false;
  try {
    const storage = window.localStorage;
    const previous = storage.getItem(RESUMABLE_TRANSFER_STORAGE_KEY);
    const encrypted = await encryptTransferRecord(record);
    // Preserve a newer transfer or a clear while the encryption was pending.
    if (storage.getItem(RESUMABLE_TRANSFER_STORAGE_KEY) === previous) {
      storage.setItem(RESUMABLE_TRANSFER_STORAGE_KEY, encrypted);
      stored = storage.getItem(RESUMABLE_TRANSFER_STORAGE_KEY) === encrypted;
    } else if (!requireStorage) {
      return { stored: false, urlUpdated: false };
    }
  } catch {
    // A submitted Cosmos transfer can still be tracked by its URL.
  }
  if (requireStorage && !stored) {
    throw new Error(
      'Unable to save transfer recovery information. Transfer was not broadcast.',
    );
  }

  // Keep the source tx in the URL so a hard refresh can resume polling.
  const urlUpdated = tryBrowserUpdate(() => {
    const url = new URL(window.location.href);
    url.searchParams.set('sourceTxHash', record.sourceTxHash);
    url.searchParams.set('sourceChainId', record.sourceChainId);
    url.searchParams.set('destinationChainId', record.destinationChainId);
    window.history.replaceState(null, '', url.toString());
  });
  return { stored, urlUpdated };
};

export const clearResumableTransfer = (): void => {
  if (!canUseBrowserStorage()) return;
  tryBrowserUpdate(() =>
    window.localStorage.removeItem(RESUMABLE_TRANSFER_STORAGE_KEY),
  );
  tryBrowserUpdate(() => {
    const url = new URL(window.location.href);
    url.searchParams.delete('sourceTxHash');
    url.searchParams.delete('sourceChainId');
    url.searchParams.delete('destinationChainId');
    window.history.replaceState(null, '', url.toString());
  });
};
