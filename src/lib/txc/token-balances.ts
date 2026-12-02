/** Complete, bounded Omni balance reads shared by wallet totals and sends. */

export interface OmniAddressBalance {
  propertyid: number;
  name?: string;
  divisible?: boolean;
  balance: string;
  reserved?: string;
  frozen?: string;
}

export type AddressBalanceReader = (address: string) => Promise<OmniAddressBalance[]>;

/** Avoid flooding the node, and never turn an RPC outage into a zero balance. */
export const ADDRESS_RPC_BATCH = 8;

function isUnknownAddressError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /address not found|does not exist/i.test(msg);
}

async function forEachAddressBatched(
  addresses: string[],
  fn: (address: string) => Promise<void>,
): Promise<void> {
  for (let i = 0; i < addresses.length; i += ADDRESS_RPC_BATCH) {
    await Promise.all(addresses.slice(i, i + ADDRESS_RPC_BATCH).map(fn));
  }
}

async function readAddressBalances(
  address: string,
  propertyIds: number[],
  divis: Map<number, boolean>,
  read: AddressBalanceReader,
): Promise<Record<number, bigint>> {
  const out: Record<number, bigint> = {};
  try {
    const rows = await read(address);
    for (const row of rows) {
      if (!propertyIds.includes(row.propertyid)) continue;
      out[row.propertyid] = toUnits(row.balance, divis.get(row.propertyid) ?? true);
    }
  } catch (err) {
    // Omni reports a genuinely unseen address this way. Every other failure
    // (timeout, refused connection, malformed reply) must fail the whole read.
    if (!isUnknownAddressError(err)) throw err;
  }
  return out;
}

export async function tokenTotalsForAddresses(
  addresses: string[],
  propertyIds: number[],
  divis: Map<number, boolean>,
  read: AddressBalanceReader,
): Promise<Record<number, string>> {
  const totals: Record<number, bigint> = {};
  await forEachAddressBatched(addresses, async (address) => {
    const balances = await readAddressBalances(address, propertyIds, divis, read);
    for (const [id, units] of Object.entries(balances)) {
      const propertyId = Number(id);
      totals[propertyId] = (totals[propertyId] ?? 0n) + units;
    }
  });
  const out: Record<number, string> = {};
  for (const id of propertyIds) out[id] = (totals[id] ?? 0n).toString();
  return out;
}

export async function tokenBalancesPerAddress(
  addresses: string[],
  propertyIds: number[],
  divis: Map<number, boolean>,
  read: AddressBalanceReader,
): Promise<Record<string, Record<number, string>>> {
  const out: Record<string, Record<number, string>> = {};
  await forEachAddressBatched(addresses, async (address) => {
    const balances = await readAddressBalances(address, propertyIds, divis, read);
    const asStrings: Record<number, string> = {};
    for (const id of propertyIds) asStrings[id] = (balances[id] ?? 0n).toString();
    out[address] = asStrings;
  });
  return out;
}

function toUnits(raw: string, divisible: boolean): bigint {
  if (!divisible) return BigInt(raw);
  const [whole, frac = ""] = raw.split(".");
  const padded = (frac + "00000000").slice(0, 8);
  return BigInt(whole) * 100000000n + BigInt(padded);
}
