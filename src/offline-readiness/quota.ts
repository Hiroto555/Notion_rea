/** Decimal bytes, not MiB/GiB. Hosts can replace any limit with the actual allowance. */
export const supabaseFreeLimits = {
  database: 500_000_000,
  storage: 1_000_000_000,
  transfer: 5_000_000_000,
} as const;

export type QuotaMeter = Readonly<{
  kind: keyof typeof supabaseFreeLimits | "browser";
  usedBytes: number;
  limitBytes: number;
  /** Increment against this budget, not necessarily the full size of the transfer. */
  additionalBytes?: number;
}>;

export type QuotaInput = Readonly<{
  enabled?: boolean;
  meters: readonly QuotaMeter[];
  /** The host classifies large transfers. Never interrupt an existing operation at 90%. */
  transfer: "new-large" | "new-small" | "resume" | "none";
  hasVerifiedExternalBackup?: boolean;
}>;

function measure({ kind, limitBytes, usedBytes, additionalBytes = 0 }: QuotaMeter) {
  if (![limitBytes, usedBytes, additionalBytes].every(n => Number.isSafeInteger(n) && n >= 0))
    throw new RangeError("Invalid quota measurement");

  // Compare exact tenths even near MAX_SAFE_INTEGER. Zero allowance is exhausted.
  const projected = (BigInt(usedBytes) + BigInt(additionalBytes)) * 10n;
  const limit = BigInt(limitBytes);
  return {
    kind,
    warning: projected >= limit * 7n,
    holdNewLargeTransfer: projected >= limit * 9n,
  };
}

/** Evaluate the independent budgets applicable to this operation; never pool free space. */
export function evaluateQuota(input: QuotaInput) {
  if (input.enabled !== true) return null;
  const meters = input.meters.map(measure);
  if (!meters.length || new Set(meters.map(meter => meter.kind)).size !== meters.length)
    throw new Error("Missing or duplicate quota meter");
  const warning = meters.some(meter => meter.warning);
  return {
    meters, warning,
    holdTransfer: input.transfer === "new-large" && meters.some(meter => meter.holdNewLargeTransfer),
    // Cloud sync alone isn't a backup, even below the warning threshold.
    recommendExternalBackup: warning || input.hasVerifiedExternalBackup !== true,
  };
}
