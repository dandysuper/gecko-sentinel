import { Connection, PublicKey } from "@solana/web3.js";
import type { Sourced } from "../types.js";

export interface MintAuthorities {
  mint: string;
  isInitialized: boolean;
  decimals: number;
  supply: string; // raw base units
  /**
   * string = active authority; null = explicitly revoked (RPC returned `null`);
   * undefined = the field was absent/malformed in the RPC response, i.e. UNKNOWN (never treat as revoked).
   */
  mintAuthority: string | null | undefined;
  freezeAuthority: string | null | undefined;
  program: string;
}

/** Minimal RPC surface so tests can inject a stub. */
export interface MintRpc {
  getParsedAccountInfo(pk: PublicKey): Promise<{ value: { owner: PublicKey; data: unknown } | null }>;
}

export class SolanaClient {
  private readonly rpc: MintRpc;
  constructor(
    private readonly rpcUrl: string,
    rpc?: MintRpc,
  ) {
    this.rpc = rpc ?? (new Connection(rpcUrl, "confirmed") as unknown as MintRpc);
  }

  /** Read mint/freeze authority straight from the chain (SPL Token / Token-2022 mint account). */
  async getMintAuthorities(mint: string): Promise<Sourced<MintAuthorities>> {
    const pk = new PublicKey(mint);
    const res = await this.rpc.getParsedAccountInfo(pk);
    const value = res.value;
    const data = value?.data as { parsed?: { type?: string; info?: Record<string, unknown> } } | undefined;
    if (!value || !data?.parsed || data.parsed.type !== "mint" || !data.parsed.info) {
      throw new Error(`${mint} is not a parsed SPL mint account on this RPC`);
    }
    const i = data.parsed.info;
    return {
      data: {
        mint,
        isInitialized: Boolean(i.isInitialized),
        decimals: Number(i.decimals),
        supply: String(i.supply),
        mintAuthority: authority(i, "mintAuthority"),
        freezeAuthority: authority(i, "freezeAuthority"),
        program: value.owner.toBase58(),
      },
      source: {
        kind: "solana-rpc",
        label: "Solana RPC getAccountInfo (jsonParsed)",
        endpoint: "getAccountInfo",
        url: `solana-rpc:getAccountInfo/${mint}`,
        fetchedAt: new Date().toISOString(),
      },
    };
  }
}

/** Only an explicit `null` means revoked; a missing or non-string field is unknown. */
function authority(info: Record<string, unknown>, key: string): string | null | undefined {
  const v = info[key];
  if (v === null) return null;
  return typeof v === "string" && v.length > 0 ? v : undefined;
}

const BASE58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
export function isSolanaAddress(s: string): boolean {
  if (!BASE58.test(s)) return false;
  try {
    return new PublicKey(s).toBytes().length === 32;
  } catch {
    return false;
  }
}
