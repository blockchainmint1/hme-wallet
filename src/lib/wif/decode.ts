/**
 * WIF (Wallet Import Format) decoding for TXC and ISK.
 *
 * A WIF is base58check(version || 32-byte scalar || 0x01?).
 *  - TXC version byte: 0xc1
 *  - ISK version byte: 0xad
 * Trailing 0x01 indicates a compressed pubkey. We derive all three address
 * types (P2WPKH bech32, P2SH-P2WPKH, P2PKH) so the user can pick.
 */
import bs58check from "bs58check";
import * as ecc from "@bitcoinerlab/secp256k1";
import { payments, type Network } from "bitcoinjs-lib";
import { TXC_NETWORK } from "@/lib/txc/network";
import { ISK_NETWORK } from "@/lib/isk/network";
import { LTC_NETWORK } from "@/lib/ltc/network";
import { DOGE_NETWORK } from "@/lib/doge/network";

export type WifChain = "txc" | "isk" | "ltc" | "doge";
export type WifAddressKind = "bip84" | "bip49" | "bip44";

/**
 * Ethereum / EVM private keys are handled by a sibling app, not here. The URL
 * is user-facing copy, so keep it in one place.
 */
export const EVM_WALLET_URL = "https://evm.honest.money";
export const EVM_WALLET_LABEL = "EVM Wallet";
/** The same site without its scheme, for copy that reads like a sentence. */
export const EVM_WALLET_HOST = EVM_WALLET_URL.replace(/^https:\/\//, "");

const SUPPORTED_KEY_HINT =
  "This app imports WIF keys for TEXITcoin, IskanderCoin, Litecoin and Dogecoin.";

/**
 * True when the pasted value looks like a raw Ethereum / EVM private key:
 * 63–64 hex characters, optionally 0x-prefixed (a leading zero byte is often
 * dropped when a key is copied). A WIF is base58 and 51–52 characters, so a
 * value this long and this plain cannot be a real WIF.
 */
export function looksLikeEthereumKey(value: string): boolean {
  const bare = value.replace(/\s+/g, "").replace(/^0x/i, "");
  return /^[0-9a-fA-F]{63,64}$/.test(bare);
}

export interface DecodedWif {
  chain: WifChain;
  privateKey: Uint8Array; // 32 bytes
  compressed: boolean;
  publicKey: Uint8Array;
  network: Network;
  addresses: Record<WifAddressKind, string | null>;
}

function networkFor(chain: WifChain): Network {
  switch (chain) {
    case "txc": return TXC_NETWORK;
    case "isk": return ISK_NETWORK;
    case "ltc": return LTC_NETWORK;
    case "doge": return DOGE_NETWORK;
  }
}

function detectChain(versionByte: number): WifChain | null {
  if (versionByte === TXC_NETWORK.wif) return "txc";
  if (versionByte === ISK_NETWORK.wif) return "isk";
  if (versionByte === LTC_NETWORK.wif) return "ltc";
  if (versionByte === DOGE_NETWORK.wif) return "doge";
  return null;
}

function deriveAddressesFor(
  pubkey: Uint8Array,
  compressed: boolean,
  network: Network,
): Record<WifAddressKind, string | null> {
  const out: Record<WifAddressKind, string | null> = { bip84: null, bip49: null, bip44: null };
  try {
    const p = payments.p2pkh({ pubkey, network });
    out.bip44 = p.address ?? null;
  } catch {
    /* noop */
  }
  // Segwit only supported for compressed keys. DOGE mainnet has no segwit.
  if (compressed && network !== DOGE_NETWORK) {
    try {
      const p = payments.p2wpkh({ pubkey, network });
      out.bip84 = p.address ?? null;
    } catch {
      /* noop */
    }
    try {
      const inner = payments.p2wpkh({ pubkey, network });
      const p = payments.p2sh({ redeem: inner, network });
      out.bip49 = p.address ?? null;
    } catch {
      /* noop */
    }
  }
  return out;
}

export function decodeWif(wif: string): DecodedWif {
  const trimmed = wif.trim();
  // Checked first: an Ethereum key pasted in here used to come back as
  // "not a valid WIF", which reads like the key itself is broken.
  if (looksLikeEthereumKey(trimmed)) {
    throw new Error(
      `That looks like an Ethereum private key, not a WIF. ${SUPPORTED_KEY_HINT} For an ETH key, use ${EVM_WALLET_LABEL} at ${EVM_WALLET_HOST}.`,
    );
  }
  let raw: Uint8Array;
  try {
    raw = bs58check.decode(trimmed);
  } catch {
    throw new Error(
      `That doesn't look like a private key we can import. ${SUPPORTED_KEY_HINT} A WIF is 51–52 characters and starts with V, 7, S, 6, T or Q.`,
    );
  }
  if (raw.length !== 33 && raw.length !== 34) {
    throw new Error(
      `That's the wrong length for a private key we can import. ${SUPPORTED_KEY_HINT} A WIF is 51–52 characters.`,
    );
  }
  const version = raw[0];
  const chain = detectChain(version);
  if (!chain) {
    throw new Error(
      `That's a real WIF, but for a coin we don't support yet. ${SUPPORTED_KEY_HINT}`,
    );
  }
  const compressed = raw.length === 34 && raw[33] === 0x01;
  if (raw.length === 34 && !compressed) {
    throw new Error("That key ends in a way we don't recognise — it may be a partial copy. Paste it again.");
  }
  const priv = raw.slice(1, 33);
  const pub = ecc.pointFromScalar(priv, compressed);
  if (!pub) throw new Error("That key isn't usable — it may be a partial copy. Paste it again.");
  const network = networkFor(chain);
  return {
    chain,
    privateKey: new Uint8Array(priv),
    compressed,
    publicKey: new Uint8Array(pub),
    network,
    addresses: deriveAddressesFor(new Uint8Array(pub), compressed, network),
  };
}

/** Choose a sensible default: bech32 if available, else legacy. */
export function defaultKindFor(d: DecodedWif): WifAddressKind {
  if (d.addresses.bip84) return "bip84";
  if (d.addresses.bip49) return "bip49";
  return "bip44";
}
