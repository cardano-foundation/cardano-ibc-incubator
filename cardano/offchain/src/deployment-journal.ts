import type { LucidEvolution, TxSigned } from "@lucid-evolution/lucid";

// Normalize before JSON.stringify because deployment.ts installs BigInt.toJSON.
function tagged(value: any): any {
  if (typeof value === "bigint") return { $deploymentBigInt: value.toString() };
  if (value instanceof Map) return { $deploymentMap: tagged([...value]) };
  if (Array.isArray(value)) return value.map(tagged);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, tagged(item)]),
    );
  }
  return value;
}
const encode = (value: unknown): string => JSON.stringify(tagged(value));
const decode = (text: string): any =>
  JSON.parse(
    text,
    (_, item) =>
      item?.$deploymentBigInt !== undefined
        ? BigInt(item.$deploymentBigInt)
        : item?.$deploymentMap !== undefined
        ? new Map(item.$deploymentMap)
        : item,
  );

export async function atomicDeploymentWrite(path: string, text: string) {
  const parent = path.slice(0, path.lastIndexOf("/")) || ".";
  await Deno.mkdir(parent, { recursive: true });
  const temporary = await Deno.makeTempFile({
    dir: parent,
    prefix: ".deployment-",
  });
  try {
    const file = await Deno.open(temporary, { write: true, truncate: true });
    try {
      const bytes = new TextEncoder().encode(text);
      let offset = 0;
      while (offset < bytes.length) {
        offset += await file.write(bytes.subarray(offset));
      }
      await file.sync();
    } finally {
      file.close();
    }
    await Deno.rename(temporary, path);
  } finally {
    await Deno.remove(temporary).catch((error) => {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
    });
  }
}

type SavedTransaction = {
  name: string;
  cbor: string;
  hash: string;
  confirmed: boolean;
};
type State = {
  version: 1;
  identity: string;
  values: Record<string, unknown>;
  transactions: Record<string, SavedTransaction>;
};
const journals = new WeakMap<LucidEvolution, DeploymentJournal>();
export const deploymentJournal = (lucid: LucidEvolution) => journals.get(lucid);

export class DeploymentJournal {
  private scope = "initial";
  private constructor(
    private path: string,
    private lock: Deno.FsFile,
    private state: State,
    readonly resumed: boolean,
  ) {}

  static async open(
    directory: string,
    identity: unknown,
  ): Promise<DeploymentJournal> {
    await Deno.mkdir(directory, { recursive: true, mode: 0o700 });
    const lock = await Deno.open(`${directory}/lock`, {
      create: true,
      write: true,
      mode: 0o600,
    });
    await lock.lock(true);
    try {
      const path = `${directory}/journal.json`;
      let state: State;
      let resumed = true;
      try {
        state = decode(await Deno.readTextFile(path));
      } catch (error) {
        if (!(error instanceof Deno.errors.NotFound)) throw error;
        resumed = false;
        state = {
          version: 1,
          identity: encode(identity),
          values: {},
          transactions: {},
        };
      }
      if (state.version !== 1 || state.identity !== encode(identity)) {
        throw new Error(
          "Deployment journal belongs to different code, wallet, network or governance. Use the original deployment configuration to resume.",
        );
      }
      const journal = new DeploymentJournal(path, lock, state, resumed);
      await journal.flush();
      return journal;
    } catch (error) {
      lock.close();
      throw error;
    }
  }

  attach(lucid: LucidEvolution) {
    journals.set(lucid, this);
  }
  close(lucid: LucidEvolution) {
    journals.delete(lucid);
    this.lock.close();
  }
  private key(name: string) {
    return `${this.scope}/${name}`;
  }
  private flush() {
    return atomicDeploymentWrite(this.path, encode(this.state) + "\n");
  }

  async value<T>(name: string, produce: () => Promise<T>): Promise<T> {
    const key = this.key(name);
    if (Object.hasOwn(this.state.values, key)) {
      return this.state.values[key] as T;
    }
    const value = await produce();
    this.state.values[key] = decode(encode(value === undefined ? null : value));
    await this.flush();
    return value;
  }

  async phase<T>(name: string, run: () => Promise<T>): Promise<T> {
    const previous = this.scope;
    this.scope = name;
    try {
      return await this.value("result", run);
    } finally {
      this.scope = previous;
    }
  }

  async savedTransaction(
    name: string,
    lucid: LucidEvolution,
  ): Promise<TxSigned | undefined> {
    const saved = this.state.transactions[this.key(name)];
    if (!saved) return undefined;
    const signed = await lucid.fromTx(saved.cbor).complete();
    if (signed.toHash() !== saved.hash) {
      throw new Error("Deployment journal transaction hash mismatch");
    }
    return signed;
  }

  async saveTransaction(name: string, signed: TxSigned) {
    const key = this.key(name);
    const existing = this.state.transactions[key];
    if (existing && existing.hash !== signed.toHash()) {
      throw new Error(
        `Refusing to replace signed deployment transaction ${key}`,
      );
    }
    this.state.transactions[key] = existing ?? {
      name,
      cbor: signed.toCBOR(),
      hash: signed.toHash(),
      confirmed: false,
    };
    await this.flush();
  }

  isConfirmed(hash: string): boolean {
    return Object.values(this.state.transactions).some((tx) =>
      tx.hash === hash && tx.confirmed
    );
  }

  async confirm(hash: string) {
    const saved = Object.values(this.state.transactions).find((tx) =>
      tx.hash === hash
    );
    if (!saved) {
      throw new Error(
        "Deployment transaction was not journaled before submission",
      );
    }
    saved.confirmed = true;
    await this.flush();
  }

  async reconcile(verify: (hash: string) => Promise<void>) {
    for (const tx of Object.values(this.state.transactions)) {
      if (tx.confirmed) await verify(tx.hash);
    }
  }
}
