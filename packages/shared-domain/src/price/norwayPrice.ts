export const VAT_MULTIPLIER_STANDARD = 1.25;
export const VAT_MULTIPLIER_EXEMPT = 1;
export const NORWAY_2027_POLICY_EFFECTIVE_AT_MS = Date.parse('2026-12-31T23:00:00.000Z');
const NORGESPRIS_TARGET_2026_EX_VAT = 40;
const NORGESPRIS_TARGET_2027_EX_VAT = 45;

export const getVatMultiplier = (priceArea: string): number => (
  priceArea === 'NO4' ? VAT_MULTIPLIER_EXEMPT : VAT_MULTIPLIER_STANDARD
);

export const getNorgesprisTarget = (vatMultiplier: number, atMs: number): number => {
  const target = atMs >= NORWAY_2027_POLICY_EFFECTIVE_AT_MS
    ? NORGESPRIS_TARGET_2027_EX_VAT
    : NORGESPRIS_TARGET_2026_EX_VAT;
  return target * vatMultiplier;
};
