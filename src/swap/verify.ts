import { createHash } from "node:crypto";
import { WSOL_MINT } from "../jupiter/client.js";
import { PublicKey, VersionedTransaction, type AddressLookupTableAccount } from "@solana/web3.js";

export const JUPITER_V6_PROGRAM = "JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4";
export const TOKEN_PROGRAM = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
export const TOKEN_2022_PROGRAM = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";
export const ATA_PROGRAM = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";
export const SYSTEM_PROGRAM = "11111111111111111111111111111111";
export const COMPUTE_BUDGET_PROGRAM = "ComputeBudget111111111111111111111111111111";

export const MAX_ATA_CREATIONS = 3;

export interface TxIntent {
  wallet: string;
  /** Output (bought) mint, classic SPL Token only. */
  mint: string;
  wsolMint: string;
  /** Exact SOL debit in lamports. */
  lamportsIn: bigint;
}

export function deriveAta(owner: string, mint: string, tokenProgram = TOKEN_PROGRAM): string {
  return PublicKey.findProgramAddressSync([new PublicKey(owner).toBuffer(), new PublicKey(tokenProgram).toBuffer(), new PublicKey(mint).toBuffer()], new PublicKey(ATA_PROGRAM))[0].toBase58();
}

export interface VerifyResult {
  ok: boolean;
  /** Human-readable reasons when !ok. */
  problems: string[];
  /** Hex-free stable id of the message for binding (base64 of serialized message). */
  messageB64?: string;
  userOutAta?: string;
}

/**
 * Structural allowlist check of an UNSIGNED v0 swap transaction before it is released to the wallet.
 * Rejects anything but: compute-budget, idempotent ATA creation for the user, a SOL wrap transfer from the user
 * to the user's own wSOL account, syncNative, the Jupiter route, and closing the user's wSOL account back to the user.
 */
export function verifyUnsignedSwap(txB64: string, intent: TxIntent, lookupTables: AddressLookupTableAccount[] = []): VerifyResult {
  return verifyTransaction(txB64, intent, lookupTables);
}

interface ExitIntent {
  wallet: string;
  mint: string;
  tokenProgram: string;
  inAmount: bigint;
  quotedOut?: bigint;
  slippageBps?: number;
}

export function verifyExitSwap(txB64: string, intent: ExitIntent, lookupTables: AddressLookupTableAccount[] = []): VerifyResult {
  return verifyTransaction(txB64, intent, lookupTables);
}

const exitRoutes = ["route", "shared_accounts_route"].map(name =>
  createHash("sha256").update("global:" + name).digest().subarray(0, 8));

function verifyTransaction(txB64: string, intent: ExitIntent | TxIntent, lookupTables: AddressLookupTableAccount[]): VerifyResult {
  const exit = "inAmount" in intent;
  const problems: string[] = [];
  let tx: VersionedTransaction;
  try {
    tx = VersionedTransaction.deserialize(Buffer.from(txB64, "base64"));
  } catch (e) {
    return { ok: false, problems: [`transaction does not decode: ${e instanceof Error ? e.message : String(e)}`] };
  }
  const msg = tx.message;
  if (msg.version !== 0) problems.push("only v0 transactions are accepted");
  if (msg.header.numRequiredSignatures !== 1) problems.push(`expected exactly 1 required signer, got ${msg.header.numRequiredSignatures}`);
  if (msg.staticAccountKeys[0]?.toBase58() !== intent.wallet) problems.push("fee payer / signer is not the user's wallet");
  if (tx.signatures.some((s) => s.some((b) => b !== 0))) problems.push("transaction is already signed by someone");

  let keys: PublicKey[] = [];
  try {
    const all = msg.getAccountKeys({ addressLookupTableAccounts: lookupTables });
    keys = [...all.staticAccountKeys, ...(all.accountKeysFromLookups?.writable ?? []), ...(all.accountKeysFromLookups?.readonly ?? [])];
  } catch {
    problems.push("address lookup tables could not be resolved");
    return { ok: false, problems };
  }
  const userWsol = deriveAta(intent.wallet, exit ? WSOL_MINT : intent.wsolMint);
  const userOut = deriveAta(intent.wallet, intent.mint, exit ? intent.tokenProgram : TOKEN_PROGRAM);
  let sawJupiter = false;
  let ataCreations = 0;
  msg.compiledInstructions.forEach((ix, n) => {
    const prog = keys[ix.programIdIndex]?.toBase58();
    const acc = ix.accountKeyIndexes.map((i) => keys[i]?.toBase58());
    const d = Buffer.from(ix.data);
    const bad = (why: string) => problems.push(`instruction ${n}: ${why}`);
    switch (prog) {
      case COMPUTE_BUDGET_PROGRAM:
        break;
      case ATA_PROGRAM: {
        // idempotent create: data [1]; accounts [payer, ata, owner, mint, system, token].
        // Jupiter may also create the user's ATA for an extra mint a route needs (seen live, Token-2022): allowed only
        // when owner and payer are the user (cost = rent, bounded by MAX_ATA_CREATIONS); anything owned by others is rejected.
        ataCreations++;
        if (d.length !== 1 || d[0] !== 1) bad("only idempotent ATA creation is allowed");
        else if (acc[0] !== intent.wallet || acc[2] !== intent.wallet) bad("ATA creation is not for the user's own token accounts");
        else if (ataCreations > MAX_ATA_CREATIONS) bad(`more than ${MAX_ATA_CREATIONS} ATA creations`);
        break;
      }
      case SYSTEM_PROGRAM: {
        if (exit) { bad("System instructions are forbidden on exit"); break; }
        const kind = d.length >= 4 ? d.readUInt32LE(0) : -1;
        if (kind !== 2 || d.length !== 12) bad("only a SOL wrap transfer is allowed from System Program");
        else if (acc[0] !== intent.wallet || acc[1] !== userWsol) bad("SOL transfer must go from the user to the user's own wSOL account");
        else if (d.readBigUInt64LE(4) !== intent.lamportsIn) bad("SOL transfer amount differs from the approved amount");
        break;
      }
      case TOKEN_2022_PROGRAM:
      case TOKEN_PROGRAM: {
        if ((!exit && prog !== TOKEN_PROGRAM) || (exit && d.length !== 1)) { bad("unsupported token instruction"); break; }
        const t = d[0];
        if (t === 17 && acc[0] === userWsol) break; // syncNative
        if (t === 9 && (acc[0] === userWsol || (exit && acc[0] === userOut)) && acc[1] === intent.wallet && acc[2] === intent.wallet) break; // closeAccount -> user
        bad(`token instruction ${t} is not allowed (approve/transfer/authority changes are rejected)`);
        break;
      }
      case JUPITER_V6_PROGRAM:
        if (exit && (sawJupiter || d.length < 27 || !exitRoutes.some(prefix => prefix.equals(d.subarray(0,8)))
          || d.readBigUInt64LE(d.length - 19) !== intent.inAmount || (intent.quotedOut !== undefined && d.readBigUInt64LE(d.length - 11) !== intent.quotedOut)
          || (intent.slippageBps !== undefined && d.readUInt16LE(d.length - 3) !== intent.slippageBps)
          || !acc.includes(userOut))) bad("unexpected Jupiter exit route or input amount");
        sawJupiter = true;
        break;
      default:
        bad(`unknown program ${prog}`);
    }
  });
  if (!sawJupiter) problems.push("no Jupiter route instruction found");
  return { ok: problems.length === 0, problems, messageB64: Buffer.from(msg.serialize()).toString("base64"), userOutAta: userOut };
}
