import type { FeeData } from "ethers";

export type PublicTxFees = {
  gasPrice: bigint;
  overrides: { gasPrice: bigint } | { maxFeePerGas: bigint; maxPriorityFeePerGas: bigint };
};

// Price the opportunity at the same fee cap that the executor will sign.
export function publicTxFees(
  feeData: FeeData, priority: bigint, cap: bigint,
): PublicTxFees | null {
  const suggestedPriority = feeData.maxPriorityFeePerGas ?? 0n;
  const suggestedMaxFee = feeData.maxFeePerGas ?? 0n;
  if (suggestedMaxFee > suggestedPriority) {
    const maxFeePerGas = suggestedMaxFee - suggestedPriority + priority;
    if (maxFeePerGas > cap) return null;
    return {
      gasPrice: maxFeePerGas,
      overrides: { maxFeePerGas, maxPriorityFeePerGas: priority },
    };
  }
  const gasPrice = feeData.gasPrice;
  if (gasPrice === null || gasPrice <= 0n || gasPrice > cap) return null;
  return { gasPrice, overrides: { gasPrice } };
}
