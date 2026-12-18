// Energy-system clues from an ICAEN certificate. The register has no "fuel" column, but it publishes the heating energy and
// heating CO₂ separately; their ratio is the emission factor of the fuel. On Barcelona data (3 000 certificates sampled) the
// ratio clusters at 0.21 (natural gas), 0.17 (electricity) and 0.26 (gas oil); 0.18–0.20 is a mix (heat pump + gas, etc.).
// The flags solar_termica / sistema_biomassa / energia_geotermica are explicit "SI"/"NO" columns.
import type { EnergyCert } from "./icaen.js";

export type Fuel = "gas" | "electricity" | "gasoil" | "biomass" | "geothermal" | "mixed";

export interface HeatingClue {
  fuel?: Fuel;
  factor?: number; // kgCO₂ per kWh of primary non-renewable heating energy
  solarThermal: boolean;
  why: string;
}

export function inferHeating(c: Pick<EnergyCert, "heatingKwh" | "heatingCo2" | "solarThermal" | "biomass" | "geothermal">): HeatingClue | undefined {
  let fuel: Fuel | undefined;
  let factor: number | undefined;
  if (c.biomass) fuel = "biomass";
  else if (c.geothermal) fuel = "geothermal";
  else if (c.heatingKwh !== undefined && c.heatingKwh > 20 && c.heatingCo2 !== undefined) {
    factor = Math.round((c.heatingCo2 / c.heatingKwh) * 100) / 100;
    fuel = factor >= 0.245 ? "gasoil" : factor >= 0.205 && factor < 0.235 ? "gas" : factor >= 0.155 && factor <= 0.175 ? "electricity" : "mixed";
  }
  if (!fuel && !c.solarThermal) return undefined;
  const why = fuel === "biomass" || fuel === "geothermal" ? `ICAEN flags ${fuel}` : factor !== undefined ? `heating emission factor ${factor} kg/kWh → ${fuel}` : "solar thermal";
  return { fuel, factor, solarThermal: !!c.solarThermal, why };
}

const WORDS: [RegExp, Fuel | "solar"][] = [
  [/gas\s*(natural)?|natural\s*gas|gasnatural|caldera de gas|calefacci[oó]n de gas/i, "gas"],
  [/electric|el[eè]ctric|bomba de calor|heat\s*pump|aerot[eé]rmi|split/i, "electricity"],
  [/gas[oó]leo|gasoil|di[eé]sel|diesel|gas[- ]?oil|fuel|mazut/i, "gasoil"],
  [/biomasa|biomassa|pellet|le[ñn]a|biomass/i, "biomass"],
  [/geot[eé]rm|geotherm/i, "geothermal"],
  [/solar/i, "solar"],
];

/** Free-text fuel ("gas natural", "calefacció elèctrica", "pellets") -> canonical fuel, or "solar". */
export function normaliseFuel(raw?: string): Fuel | "solar" | undefined {
  if (!raw) return undefined;
  // "gasoil" must win over "gas": test the most specific words first
  for (const [re, f] of [WORDS[2], WORDS[3], WORDS[4], WORDS[0], WORDS[1], WORDS[5]]) if (re.test(raw)) return f;
  return undefined;
}

/** Points + reason for the claimed heating fuel vs one certificate. Pure. */
export function heatingPoints(claimed: string | undefined, c: EnergyCert): { pts: number; why?: string } {
  const want = normaliseFuel(claimed);
  if (!want) return { pts: 0 };
  const h = inferHeating(c);
  if (!h) return { pts: 0 };
  if (want === "solar") return h.solarThermal ? { pts: 4, why: "ICAEN lists solar thermal" } : { pts: 0 };
  if (!h.fuel || h.fuel === "mixed") return { pts: 0 };
  return h.fuel === want ? { pts: 8, why: `heating ${want} (${h.why})` } : { pts: -6 };
}
