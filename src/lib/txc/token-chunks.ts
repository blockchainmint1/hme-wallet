/**
 * Token-balance lookups accept at most TOKEN_CHUNK addresses per call. Wallets
 * that went through many addresses (store sales, deep rescans) can hold more,
 * so split, call one chunk at a time, and merge. Any failed chunk fails the
 * whole read so a partial total is never shown as the balance.
 */
export const TOKEN_CHUNK = 200;

type Req = { data: { addresses: string[]; propertyIds: number[] } };

export function chunkAddresses(addresses: string[], size = TOKEN_CHUNK): string[][] {
  const unique = [...new Set(addresses)];
  const out: string[][] = [];
  for (let i = 0; i < unique.length; i += size) out.push(unique.slice(i, i + size));
  return out;
}

export async function chunkedTotals(
  call: (r: Req) => Promise<Record<number, string>>,
  req: Req,
): Promise<Record<number, string>> {
  const chunks = chunkAddresses(req.data.addresses);
  if (chunks.length <= 1) return call(req);
  const totals: Record<number, bigint> = {};
  for (const addresses of chunks) {
    const r = await call({ data: { addresses, propertyIds: req.data.propertyIds } });
    for (const id of req.data.propertyIds) totals[id] = (totals[id] ?? 0n) + BigInt(r[id] ?? "0");
  }
  const out: Record<number, string> = {};
  for (const id of req.data.propertyIds) out[id] = (totals[id] ?? 0n).toString();
  return out;
}

export async function chunkedPerAddress(
  call: (r: Req) => Promise<Record<string, Record<number, string>>>,
  req: Req,
): Promise<Record<string, Record<number, string>>> {
  const chunks = chunkAddresses(req.data.addresses);
  if (chunks.length <= 1) return call(req);
  const out: Record<string, Record<number, string>> = {};
  for (const addresses of chunks) {
    Object.assign(out, await call({ data: { addresses, propertyIds: req.data.propertyIds } }));
  }
  return out;
}
