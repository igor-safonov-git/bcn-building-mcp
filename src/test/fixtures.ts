// Shared network stub + builders for the quick-win / medium test files (not a test file itself).
import { clearMemoryCache } from "../cache.js";
import { HUT_RESOURCE, LOCALS_RESOURCE } from "../openData.js";

export type Row = Record<string, string>;
let seq = 0;
export const icaenRow = (o: Record<string, string | number> = {}): Row => ({
  num_cas: "T" + String(++seq).padStart(6, "0"),
  adre_a: "Carrer de HUELVA", numero: "70", pis: "3", porta: "1", codi_postal: "08020", poblacio: "Barcelona",
  referencia_cadastral: "1111111DF3811A0001AA", any_construccio: "1965", metres_cadastre: "98",
  us_edifici: "Habitatge individual en bloc d'habitatges", qualificaci_de_consum_d: "E",
  energia_prim_ria_no_renovable: "145.00", emissions_de_co2: "30.00", latitud: "41.4", longitud: "2.1",
  ...Object.fromEntries(Object.entries(o).map(([k, v]) => [k, String(v)])),
});

export const feature = (ref: string, lat: number, lon: number, year: number, dwellings = 24, use = "1_residential") =>
  `<gml:featureMember><bu-ext2d:Building gml:id="ES.SDGC.BU.${ref}"><gml:boundedBy><gml:Envelope srsName="urn:ogc:def:crs:EPSG::4326">` +
  `<gml:lowerCorner>${lat - 0.0001} ${lon - 0.0001}</gml:lowerCorner><gml:upperCorner>${lat + 0.0001} ${lon + 0.0001}</gml:upperCorner></gml:Envelope></gml:boundedBy>` +
  `<bu-core2d:dateOfConstruction><bu-core2d:DateOfEvent><bu-core2d:beginning>${year}-01-01T00:00:00</bu-core2d:beginning><bu-core2d:end>${year}-01-01T00:00:00</bu-core2d:end></bu-core2d:DateOfEvent></bu-core2d:dateOfConstruction>` +
  `<bu-ext2d:currentUse>${use}</bu-ext2d:currentUse><bu-ext2d:numberOfBuildingUnits>${dwellings + 10}</bu-ext2d:numberOfBuildingUnits><bu-ext2d:numberOfDwellings>${dwellings}</bu-ext2d:numberOfDwellings>` +
  `<bu-ext2d:officialArea><bu-ext2d:OfficialArea><bu-ext2d:value uom="m2">${dwellings * 110}</bu-ext2d:value></bu-ext2d:OfficialArea></bu-ext2d:officialArea></bu-ext2d:Building></gml:featureMember>`;
/** A cadastral parcel of the INSPIRE "CP" layer (EPSG:4326, lat lon). */
export const plot = (ref: string, lat: number, lon: number, m2: number) =>
  `<gml:featureMember><cp:CadastralParcel gml:id="ES.SDGC.CP.${ref}"><cp:areaValue uom="m2">${m2}</cp:areaValue>` +
  `<cp:geometry><gml:MultiSurface><gml:surfaceMember><gml:Surface><gml:patches><gml:PolygonPatch><gml:exterior><gml:LinearRing><gml:posList srsDimension="2">${lat - 0.0001} ${lon - 0.0001} ${lat + 0.0001} ${lon - 0.0001} ${lat + 0.0001} ${lon + 0.0001} ${lat - 0.0001} ${lon - 0.0001}</gml:posList></gml:LinearRing></gml:exterior></gml:PolygonPatch></gml:patches></gml:Surface></gml:surfaceMember></gml:MultiSurface></cp:geometry>` +
  `<cp:nationalCadastralReference>${ref}</cp:nationalCadastralReference><cp:referencePoint><gml:Point><gml:pos>${lat} ${lon}</gml:pos></gml:Point></cp:referencePoint></cp:CadastralParcel></gml:featureMember>`;
export const gml = (...f: string[]) => `<?xml version="1.0"?><gml:FeatureCollection>${f.join("")}</gml:FeatureCollection>`;

export interface U { floor: string; m2: number; use?: string }
export const dnprc = (ref: string, street: string, portal: string, units: U[]) =>
  `<?xml version="1.0"?><consulta_dnp xmlns="http://www.catastro.meh.es/"><control><cudnp>${units.length}</cudnp></control><lrcdnp>` +
  units.map((u, i) =>
    `<rcdnp><rc><pc1>${ref.slice(0, 7)}</pc1><pc2>${ref.slice(7, 14)}</pc2><car>${String(i + 1).padStart(4, "0")}</car><cc1>X</cc1><cc2>Y</cc2></rc>` +
    `<dt><locs><lous><lourb><dir><tv>CL</tv><nv>${street}</nv><pnp>${portal}</pnp></dir><loint><pt>${u.floor}</pt><pu>01</pu></loint></lourb></lous></locs></dt>` +
    `<debi><luso>${u.use ?? "Residencial"}</luso><sfc>${u.m2}</sfc><ant>1965</ant></debi></rcdnp>`).join("") + `</lrcdnp></consulta_dnp>`;
export const flatsTo = (top: number, m2: number): U[] => Array.from({ length: top }, (_, i) => ({ floor: String(i + 1).padStart(2, "0"), m2 }));

export const adGml = (points: { ref: string; portal: string; street: string; lat: number; lon: number }[]) =>
  `<gml:FeatureCollection xmlns:ad="x" xmlns:gml="y" xmlns:base="z" xmlns:gn="g">` +
  points.map((p, i) => `<gml:featureMember><ad:Address gml:id="ES.SDGC.AD.08.900.${i}.${p.portal}.${p.ref}"><ad:inspireId><base:Identifier><base:localId>08.900.${i}.${p.portal}.${p.ref}</base:localId></base:Identifier></ad:inspireId>` +
    `<ad:position><ad:GeographicPosition><ad:geometry><gml:Point><gml:pos>${p.lat} ${p.lon}</gml:pos></gml:Point></ad:geometry><ad:specification>Entrance</ad:specification></ad:GeographicPosition></ad:position>` +
    `<ad:locator><ad:AddressLocator><ad:designator><ad:LocatorDesignator><ad:designator>${p.portal}</ad:designator></ad:LocatorDesignator></ad:designator></ad:AddressLocator></ad:locator>` +
    `<ad:component xlink:href="#ES.SDGC.TN.08.900.${i}" /><ad:component xlink:href="#ES.SDGC.PD.08.900.8020" /></ad:Address></gml:featureMember>` +
    `<gml:featureMember><ad:ThoroughfareName gml:id="ES.SDGC.TN.08.900.${i}"><ad:name><gn:GeographicalName><gn:text>${p.street}</gn:text></gn:GeographicalName></ad:name></ad:ThoroughfareName></gml:featureMember>`).join("") +
  `<gml:featureMember><ad:PostalDescriptor gml:id="ES.SDGC.PD.08.900.8020"><ad:postCode>8020</ad:postCode></ad:PostalDescriptor></gml:featureMember></gml:FeatureCollection>`;

export interface World {
  icaen: Row[]; bu: string; cp: string; dnprc: Record<string, string>; ad: string; hut: Record<string, unknown>[]; locals: Record<string, unknown>[];
  calls: string[]; icaenUrls: string[]; ckanFails: boolean; photos: Record<string, Uint8Array>;
}
export let world: World;
const realFetch = globalThis.fetch;
export function install(w: Partial<World> = {}) {
  clearMemoryCache();
  world = { icaen: [], bu: gml(), cp: gml(), dnprc: {}, ad: gml(), hut: [], locals: [], calls: [], icaenUrls: [], ckanFails: false, photos: {}, ...w };
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    world.calls.push(url);
    const ok = (body: string) => new Response(body, { status: 200 });
    if (url.includes("analisi.transparenciacatalunya.cat")) { world.icaenUrls.push(decodeURIComponent(url.replace(/\+/g, " "))); return ok(JSON.stringify(world.icaen)); }
    if (url.includes("wfsBU.aspx")) return ok(world.bu);
    if (url.includes("wfsCP.aspx")) return ok(world.cp);
    if (url.includes("wfsAD.aspx")) return ok(world.ad);
    if (url.includes("opendata-ajuntament.barcelona.cat")) {
      if (world.ckanFails) return new Response("down", { status: 503 });
      const sql = new URL(url).searchParams.get("sql") ?? "";
      const records = sql.includes(HUT_RESOURCE) ? world.hut : sql.includes(LOCALS_RESOURCE) ? world.locals : [];
      return ok(JSON.stringify({ success: true, result: { records } }));
    }
    if (url.includes("OVCFotoFachada")) {
      const photo = world.photos[new URL(url).searchParams.get("ReferenciaCatastral") ?? ""];
      return photo ? new Response(new Blob([photo as BlobPart]), { status: 200, headers: { "content-type": "image/jpeg" } }) : new Response("", { status: 404 });
    }
    if (url.includes("Consulta_DNPRC")) {
      const ref = new URL(url).searchParams.get("RefCat")!;
      return ok(world.dnprc[ref] ?? `<consulta_dnp xmlns="http://www.catastro.meh.es/"><control><cudnp>0</cudnp></control></consulta_dnp>`);
    }
    return new Response("unexpected " + url, { status: 500 });
  }) as typeof fetch;
}
export const restoreFetch = () => { globalThis.fetch = realFetch; };
export const callsTo = (needle: string) => world.calls.filter((u) => u.includes(needle)).length;
