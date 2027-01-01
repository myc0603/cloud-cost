/**
 * 리전별 비교 — 같은 구성을 리전마다 estimate()로 계산해 플랫폼 × 리전 표를 만든다. 순수 함수.
 * 최저가 후보 = 그 리전에서 구성 요소를 전부 제공하고 총액이 나온 칸만 ("일부 미제공"은 빠진 만큼 싸 보이는 착시라 제외,
 * 고정한 인스턴스가 없어 "다른 타입으로 계산"한 칸도 같은 이유로 제외).
 * 상세: docs/ARCHITECTURE.md §5
 */

import { estimate, type MatchOptions, type Overrides, type ProviderEstimate, type Scenario } from './estimator';
import { PROVIDERS } from './providers';
import { REGIONS } from './regions';
import type { Provider, ProviderPricing, Region } from './schema';

export type RegionPricing = Record<Provider, ProviderPricing>;

/** 표 한 칸 = 그 리전의 견적. estimate.available false = 이 리전 미제공(요금 데이터 없음) */
export interface RegionCell {
  estimate: ProviderEstimate;
  /** 고정한 인스턴스(pick)가 이 리전에 없어 다른 타입(자동 최저가)으로 계산됨 */
  otherType: boolean;
}

/** 플랫폼 → 리전 → 칸. 요금을 아직 못 받은 리전은 키가 없다 */
export type RegionTable = Record<Provider, Partial<Record<Region, RegionCell>>>;

/** pick이 있는 줄(VM·K8s 노드·DB·캐시)이 그 SKU가 아닌 다른 타입으로 매칭됐는지 */
function usesOtherType(e: ProviderEstimate, overrides: Overrides): boolean {
  return e.lines.some((l) => {
    const pick = overrides[e.provider]?.[l.resourceIndex];
    return pick !== undefined && (l.kind === 'vm' || l.kind === 'db' || l.kind === 'cache') && l.matched !== null && l.matched.sku !== pick;
  });
}

export function compareRegions(
  scenario: Scenario,
  pricingByRegion: Partial<Record<Region, RegionPricing>>,
  opts: MatchOptions,
  overrides: Overrides = {},
): RegionTable {
  const table = Object.fromEntries(PROVIDERS.map((p) => [p, {}])) as RegionTable;
  for (const region of REGIONS) {
    const pricing = pricingByRegion[region];
    if (!pricing) continue;
    for (const e of estimate({ ...scenario, region }, pricing, opts, overrides)) {
      table[e.provider][region] = { estimate: e, otherType: usesOtherType(e, overrides) };
    }
  }
  return table;
}

/**
 * 최저가 비교에 쓸 수 있는 총액 — 제공·전부 제공·금액 있음·고정한 타입 그대로일 때만.
 * 다른 타입으로 계산한 칸은 고정한 타입과 다른 인스턴스 값이라, 넣으면 "그 리전이 싸다"로 잘못 읽힌다
 */
export const comparableTotal = (cell: RegionCell | undefined): number | null =>
  cell && cell.estimate.available && !cell.estimate.partial && !cell.otherType ? cell.estimate.totalMonthlyUsd : null;

/** 그 플랫폼에서 제일 싼 리전 (일부 미제공·다른 타입으로 계산 제외). 동률이면 prefer(지금 리전) 우선, 그다음 리전 목록 순. 후보가 없으면 null */
export function bestRegion(row: Partial<Record<Region, RegionCell>>, prefer?: Region): Region | null {
  let best: Region | null = null;
  for (const r of prefer ? [prefer, ...REGIONS.filter((x) => x !== prefer)] : REGIONS) {
    const total = comparableTotal(row[r]);
    if (total !== null && (best === null || total < comparableTotal(row[best])!)) best = r;
  }
  return best;
}

/**
 * "최저가 리전" 보기 — 플랫폼마다 제일 싼 리전의 견적. 전부 제공하는 리전이 없으면 일부 미제공 리전 중 최저
 * (partial 그대로라 최저가 후보에선 빠진다), 그것도 없으면 fallback 리전(화면의 기준 리전) 견적.
 */
export function cheapestRegionEstimates(
  table: RegionTable,
  fallback: Region,
): { estimates: ProviderEstimate[]; regionOf: Record<Provider, Region> } {
  const regionOf = {} as Record<Provider, Region>;
  const estimates: ProviderEstimate[] = [];
  for (const p of PROVIDERS) {
    const row = table[p];
    const partialBest = REGIONS.filter((r) => row[r]?.estimate.available && row[r]!.estimate.totalMonthlyUsd !== null).sort(
      (a, b) => row[a]!.estimate.totalMonthlyUsd! - row[b]!.estimate.totalMonthlyUsd!,
    )[0];
    const region = bestRegion(row) ?? partialBest ?? fallback;
    const cell = row[region];
    if (!cell) continue;
    regionOf[p] = region;
    estimates.push(cell.estimate);
  }
  return { estimates, regionOf };
}
