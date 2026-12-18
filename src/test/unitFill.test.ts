import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fillingUnitList } from "../unitFill.js";

test("a missing parcel is asked once, stored in its block shard, then served from disk", async () => {
  const dir = mkdtempSync(join(tmpdir(), "units-"));
  const asked: string[] = [];
  const fetch = async (ref: string) => { asked.push(ref); return { units: [{ ref: `${ref}0001AA`, floor: "01", use: "Residencial", areaM2: 70 }], list: [], errors: [] }; };
  const a = fillingUnitList(dir, { gapMs: 0, fetch });
  const [x, y] = await Promise.all([a("1111111AA1111A"), a("1111122AA1111A")]);
  assert.equal(x!.units[0].areaM2, 70);
  assert.equal(y!.units.length, 1);
  const again = fillingUnitList(dir, { gapMs: 0, fetch });
  assert.equal((await again("1111111AA1111A"))!.units[0].areaM2, 70);
  assert.equal((await again("1111122AA1111A"))!.units[0].areaM2, 70);
  assert.equal(asked.length, 2);
  rmSync(dir, { recursive: true, force: true });
});
