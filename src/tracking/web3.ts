/** What a page says about a wallet and what was done with it. Nothing is read from the wallet. */
export interface WalletDetails {
  /** The wallet app, as your connector names it: "MetaMask", "Rabby", "io.metamask". */
  app?: string;
  /** Chain id (`1`, `"0x2105"`), its name (`"base"`) or its CAIP-2 id (`"eip155:8453"`). */
  chain?: string | number;
}

export interface SignatureDetails extends WalletDetails {
  status: "signed" | "rejected";
}

export interface TransactionDetails extends WalletDetails {
  /**
   * How it ended: `confirmed` on-chain, `reverted` on-chain, or `rejected` in
   * the wallet. Report a transaction once, when you know.
   */
  status: "confirmed" | "reverted" | "rejected";
  /** The contract it called. Sent only with `method`: a plain transfer's address is a person's wallet. */
  contract?: string;
  /** The function it called, e.g. `"swapExactTokensForTokens"`. */
  method?: string;
}

export const SIGNATURE_STATUS: readonly string[] = ["signed", "rejected"];
export const TRANSACTION_STATUS: readonly string[] = ["confirmed", "reverted", "rejected"];

export interface Web3Fields {
  app?: string;
  chain?: string;
  contract?: string;
  method?: string;
}

/** Longest text sent: the server refuses a whole batch over one long field. */
const MAX_TEXT = 100;

/** The details that were given, as short text. Empty ones are left out. */
export function web3Fields(details: WalletDetails & { contract?: string; method?: string }): Web3Fields {
  const out: Web3Fields = {};
  for (const key of ["app", "chain", "contract", "method"] as const) {
    const text = String(details?.[key] ?? "").trim().slice(0, MAX_TEXT);
    if (text) out[key] = text;
  }
  if (!out.method) delete out.contract;
  return out;
}
