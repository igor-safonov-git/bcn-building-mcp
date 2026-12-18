// Listing energy figures that are not real measurements: portal placeholders (999/99, 500/75, 0/0 …), and the
// bookkeeping for figures that were ignored. Pure.

export interface IgnoredEnergy {
  energy_kwh_m2?: number; // only the value(s) that were ignored are present
  co2_kg_m2?: number;
  reason: string;
}

/** (kWh/m², CO₂) pairs portals and agencies type when they have no certificate. Both values are ignored. */
const PLACEHOLDER_PAIRS: [number, number][] = [
  [999, 99], [999, 999], [999.9, 99.9], [999, 0], [500, 75], [100, 100], [99, 99], [1, 1], [0, 0],
];
/** Values no real certificate carries, whatever the other figure is. */
const isSentinel = (v: number) => v === 999 || v === 999.9 || v >= 9999;

/** A kilowatt-hour of any fuel emits well under this many kg of CO₂ (typically about a fifth): a higher figure is a typing error. */
const MAX_CO2_PER_KWH = 0.5;

/** Which of the listing's energy figures are dummies? Undefined when they look like real values. */
export function detectPlaceholderEnergy(energy: number | undefined, co2: number | undefined): IgnoredEnergy | undefined {
  if (energy !== undefined && co2 !== undefined && PLACEHOLDER_PAIRS.some(([e, c]) => e === energy && c === co2))
    return { energy_kwh_m2: energy, co2_kg_m2: co2, reason: `${energy}/${co2} is a known placeholder pair` };
  const bad = (v: number | undefined): v is number => v !== undefined && (!Number.isFinite(v) || v <= 0 || isSentinel(v));
  if (!bad(energy) && !bad(co2)) {
    if (energy === undefined || co2 === undefined || co2 <= energy * MAX_CO2_PER_KWH) return undefined;
    return { co2_kg_m2: co2, reason: `${co2} kg CO₂ is impossible next to ${energy} kWh/m² (a typing error)` };
  }
  return {
    ...(bad(energy) ? { energy_kwh_m2: energy } : {}),
    ...(bad(co2) ? { co2_kg_m2: co2 } : {}),
    reason: "a zero, negative or 999-style value is a placeholder, not a measurement",
  };
}

export const describeEnergy = (e: { energy_kwh_m2?: number; co2_kg_m2?: number }) =>
  [e.energy_kwh_m2 !== undefined ? `energy_kwh_m2 ${e.energy_kwh_m2}` : "", e.co2_kg_m2 !== undefined ? `co2_kg_m2 ${e.co2_kg_m2}` : ""].filter(Boolean).join(", ");

export function mergeIgnored(a: IgnoredEnergy | undefined, b: IgnoredEnergy | undefined): IgnoredEnergy | undefined {
  if (!a || !b) return a ?? b;
  return { ...a, ...b, reason: `${a.reason}; ${b.reason}` };
}
