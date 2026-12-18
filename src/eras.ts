// Build-year risk profile. Summarised from the Dec 2026 research report
// ("Buying a Home in Barcelona by Build Year"). Dates are national/Catalan norms.
// Note: the Cadastre year is the completion year; which code applied depends on the
// LICENCE date, which can be 1–3 years earlier.

export type Severity = "red" | "amber" | "green";

export interface EraProfile {
  era: string;
  severity: Severity;
  risks: string[];
  checks: string[];
}

export function eraFor(year: number | undefined, nowYear = new Date().getFullYear()): EraProfile {
  const iteDue = year !== undefined && nowYear - year >= 45;
  const iteCheck = iteDue
    ? "Building is 45+ years old: ITE report and Generalitat 'certificat d'aptitud' must exist — seller must hand both over (Decret 67/2015)."
    : year !== undefined
      ? `ITE not yet mandatory (due around ${year + 45}).`
      : "Build year unknown — check Cadastre manually.";

  if (year === undefined)
    return { era: "Unknown", severity: "amber", risks: ["Build year not found"], checks: [iteCheck] };

  if (year < 1950)
    return {
      era: "Pre-1950 (masonry, timber/steel floors)",
      severity: "amber",
      risks: [
        "Rotten timber or rusted steel beam ends under bathrooms/kitchens/roof",
        "Façade and balcony decay",
        "Lead water pipes, old wiring, no insulation, usually no lift",
        "Poor sound insulation between floors",
      ],
      checks: [iteCheck, "Surveyor inspects beam ends in wet zones", "Community minutes: past structural rehab, lift plans"],
    };

  if (year <= 1975)
    return {
      era: "1950–1975 (desarrollismo, aluminous-cement era)",
      severity: "red",
      risks: [
        "Aluminous-cement floor beams (aluminosis) — damage driven by leaks",
        "Carbonation, spalling balconies, poor-quality concrete",
        "No insulation; fibre-cement (asbestos) downpipes/roofs; lead pipes; 1973-era wiring",
      ],
      checks: [
        iteCheck,
        "Ask property manager for any 1990s aluminosis study",
        "Surveyor opens a 'cala' and lab-tests beams in wet zones; look for 45° cracks at beam ends, rust lines, sagging",
      ],
    };

  if (year <= 1980)
    return {
      era: "1976–1980 (pre-insulation code)",
      severity: "amber",
      risks: ["Likely designed before NBE-CT-79: little/no insulation", "Asbestos possible", "Old wiring, weak soundproofing"],
      checks: [iteCheck, "Energy certificate (expect F–G)", "Licence/project date"],
    };

  if (year <= 1995)
    return {
      era: "1981–1995 (first NBE standards)",
      severity: "amber",
      risks: ["Thin insulation", "Weak soundproofing (impact noise up to 80 dBA allowed)", "Fibre-cement still legal", "650 mA RCDs"],
      checks: [iteCheck, "Energy certificate (often E)", "Listen for neighbour noise at viewings"],
    };

  if (year <= 2005)
    return {
      era: "1996–2005 (pre-CTE; LOE from 2000; asbestos banned 2002)",
      severity: "green",
      risks: ["Asbestos possible up to 2002", "Pre-CTE insulation and acoustics", "10-year structural insurance (licences from May 2000) now expired"],
      checks: [iteCheck, "Licence date", "Community minutes for claims history"],
    };

  if (year <= 2012)
    return {
      era: "2006–2012 (boom peak, CTE transition)",
      severity: "green",
      risks: [
        "Mixed rules — licence date decides (CTE from ~Sept 2006; DB-HR noise from 24 Apr 2009)",
        "Boom-era finishing, waterproofing and garage-leak defects",
        "3-year habitability liability expired; 10-year insurance expired or expiring",
      ],
      checks: [iteCheck, "Actas for claims against developer", "Surveyor checks roof, waterproofing, garage"],
    };

  if (year <= 2020)
    return {
      era: "2013–2020 (DB-HE 2013)",
      severity: "green",
      risks: ["Generally good; check finishes and developer disputes"],
      checks: ["Energy certificate (B–D typical)", "Decennial insurance may still run", "Llibre de l'edifici"],
    };

  return {
    era: "2021+ (nearly-zero-energy, RD 732/2019)",
    severity: "green",
    risks: ["Best energy and acoustic performance"],
    checks: ["Decennial insurance certificate", "Final-works certificate", "First-occupation cèdula (25 yrs)", "Builder liable 1/3/10 years (LOE)"],
  };
}
