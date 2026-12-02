import { useCallback } from "react";
import { useServerFn } from "@tanstack/react-start";
import {
  getTxcTokenBalancesForAddresses,
  getTxcTokenBalancesPerAddress,
} from "@/lib/txc/tokens.functions";
import { chunkedPerAddress, chunkedTotals } from "@/lib/txc/token-chunks";

type Req = { data: { addresses: string[]; propertyIds: number[] } };

/** Same call shape as the server function, but splits more than 200 addresses. */
export function useTxcTokenTotals() {
  const fn = useServerFn(getTxcTokenBalancesForAddresses);
  return useCallback((r: Req) => chunkedTotals(fn, r), [fn]);
}

export function useTxcTokenPerAddress() {
  const fn = useServerFn(getTxcTokenBalancesPerAddress);
  return useCallback((r: Req) => chunkedPerAddress(fn, r), [fn]);
}
