import { test } from 'node:test';
import assert from 'node:assert/strict';
import { estimate, type MatchOptions, type ProviderEstimate, type Resource, type Scenario } from './estimator';
import { loadPricing } from './pricing';
import { bestRegion, cheapestRegionEstimates, comparableTotal, compareRegions, type RegionCell, type RegionPricing } from './region-compare';
import { REGIONS } from './regions';
import type { Region } from './schema';

// 실데이터로 검증 — 금액을 고정하지 않고 estimate()·규칙과의 관계만 본다 (스냅샷 갱신에 안 깨지게)
const ALL = Object.fromEntries(REGIONS.map((r) => [r, loadPricing(r)])) as Record<Region, RegionPricing>;
const OPTS: MatchOptions = { includeBurstable: true };
const scenario = (resources: Resource[]): Scenario => ({ region: 'seoul', resources });
const VM_OBJ = scenario([
  { type: 'vm', vcpu: 8, ramGb: 32, count: 4 },
  { type: 'object', gb: 5120 },
]);

test('compareRegions: 칸 = 그 리전의 estimate() 그대로, 못 받은 리전은 비어 있다', () => {
  const table = compareRegions(VM_OBJ, { seoul: ALL.seoul, tokyo: ALL.tokyo }, OPTS);
  const tokyo = estimate({ ...VM_OBJ, region: 'tokyo' }, ALL.tokyo, OPTS);
  for (const e of tokyo) assert.deepEqual(table[e.provider].tokyo?.estimate, e);
  assert.equal(table.aws.london, undefined);
});

test('bestRegion: 일부 미제공 리전은 후보에서 빠진다 (Hetzner 오브젝트 = EU만)', () => {
  const table = compareRegions(VM_OBJ, ALL, OPTS);
  // Hetzner는 싱가포르·미국에서 오브젝트 미제공(partial) — 합계가 싸 보여도 최저가 리전은 프랑크푸르트(뉘른베르크)
  assert.ok(REGIONS.some((r) => table.hetzner[r]?.estimate.partial));
  assert.equal(bestRegion(table.hetzner), 'frankfurt');
  // 일반: 최저가 리전의 총액은 전부 제공하는 다른 리전 총액보다 크지 않다
  for (const p of ['aws', 'azure', 'gcp', 'vultr'] as const) {
    const best = bestRegion(table[p])!;
    assert.equal(table[p][best]!.estimate.partial, false);
    for (const r of REGIONS) {
      const t = comparableTotal(table[p][r]);
      if (t !== null) assert.ok(comparableTotal(table[p][best])! <= t, `${p} ${best} vs ${r}`);
    }
  }
});

test('bestRegion: 동률이면 지금 리전 우선, 후보가 없으면 null', () => {
  const cell = (total: number | null, partial = false): RegionCell => ({
    estimate: { provider: 'aws', available: true, lines: [], totalMonthlyUsd: total, partial },
    otherType: false,
  });
  assert.equal(bestRegion({ seoul: cell(10), tokyo: cell(10) }), 'seoul');
  assert.equal(bestRegion({ seoul: cell(10), tokyo: cell(10) }, 'tokyo'), 'tokyo');
  assert.equal(bestRegion({ seoul: cell(10), tokyo: cell(5, true), london: cell(null) }), 'seoul');
  assert.equal(bestRegion({ tokyo: cell(5, true) }), null);
});

test('compareRegions: 고정한 인스턴스가 없는 리전은 자동 최저가로 계산하고 otherType 표시', () => {
  const s = scenario([{ type: 'vm', vcpu: 2, ramGb: 8, count: 1 }]);
  const seoulAws = estimate(s, ALL.seoul, OPTS).find((e) => e.provider === 'aws')!;
  const vmLine = seoulAws.lines.find((l) => l.kind === 'vm')!;
  assert.ok(vmLine.kind === 'vm' && vmLine.candidates.length > 1);
  // 자동 최저가가 아닌 타입을 고정 — 일부 리전에 없는 타입이 있으면 그걸로 (없으면 otherType은 전부 false로 검증)
  const pick = vmLine.candidates.find((c) => REGIONS.some((r) => !ALL[r].aws.vm.some((v) => v.sku === c.sku)))?.sku ?? vmLine.candidates[1].sku;
  const table = compareRegions(s, ALL, OPTS, { aws: { 0: pick } });
  for (const r of REGIONS) {
    const exists = ALL[r].aws.vm.some((v) => v.sku === pick);
    assert.equal(table.aws[r]!.otherType, !exists, r);
  }
  assert.equal(table.aws.seoul!.otherType, false);
  // 다른 타입으로 계산한 칸은 최저가 리전 후보가 아니다 (고정한 타입끼리만 비교)
  const best = bestRegion(table.aws);
  assert.ok(best !== null && !table.aws[best]!.otherType);
  for (const r of REGIONS) if (table.aws[r]!.otherType) assert.equal(comparableTotal(table.aws[r]), null);
  // 없는 이름을 고정하면 모든 리전에서 다른 타입
  const missing = compareRegions(s, ALL, OPTS, { aws: { 0: 'no-such-type' } });
  assert.ok(REGIONS.every((r) => missing.aws[r]!.otherType));
  assert.ok(REGIONS.every((r) => !missing.azure[r]!.otherType)); // pick 없는 플랫폼은 해당 없음
});

test('cheapestRegionEstimates: 플랫폼마다 최저가 리전 견적, 전부 제공하는 리전이 없으면 일부 미제공 중 최저', () => {
  const table = compareRegions(VM_OBJ, ALL, OPTS);
  const { estimates, regionOf } = cheapestRegionEstimates(table, 'seoul');
  const byP = (p: string) => estimates.find((e) => e.provider === p) as ProviderEstimate;
  assert.equal(regionOf.aws, bestRegion(table.aws));
  assert.deepEqual(byP('aws'), table.aws[regionOf.aws]!.estimate);
  assert.equal(regionOf.hetzner, 'frankfurt');

  // DB 카드 → Hetzner는 모든 리전에서 partial: 그중 최저 합계 리전, partial 그대로(최저가 후보 아님)
  const withDb = compareRegions(
    scenario([...VM_OBJ.resources, { type: 'db', engine: 'mysql', vcpu: 2, ramGb: 8, storageGb: 100, ha: false, count: 1 }]),
    ALL,
    OPTS,
  );
  const r = cheapestRegionEstimates(withDb, 'seoul');
  const h = r.estimates.find((e) => e.provider === 'hetzner')!;
  assert.equal(h.partial, true);
  const partialTotals = REGIONS.flatMap((x) => (withDb.hetzner[x]?.estimate.available ? [withDb.hetzner[x]!.estimate.totalMonthlyUsd!] : []));
  assert.equal(h.totalMonthlyUsd, Math.min(...partialTotals));

  // 서울 전용 플랫폼(SCP)은 서울
  assert.equal(regionOf.scp, 'seoul');
});
