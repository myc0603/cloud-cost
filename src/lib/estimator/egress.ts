/**
 * 아웃바운드 트래픽(egress) 리소스 — 무료 구간을 반영한 구간 요금 누적 계산.
 */

import type { EgressTier, StorageSku } from '../schema';
import { parsePositiveInt, round2, tieredCost, type EstimateLine, type Resource, type ResourceDef, type Scenario } from './types';

/** 구간 요금 누적 계산 — tiers는 0GB부터의 절대 사용량 구간(무료 구간 포함) */
export function calcEgressUsd(egress: EgressTier, gb: number): number {
  return tieredCost(egress.tiers.map((t) => ({ upTo: t.upToGb, price: t.pricePerGb })), gb);
}

/** URL 본문: 월 GB 정수 */
export const EGRESS: ResourceDef<Extract<Resource, { type: 'egress' }>> = {
  token: 'eg',
  singleton: true,
  create: () => ({ type: 'egress', gb: 1024 }),
  encode: (r) => String(r.gb),
  decode: (body) => {
    const gb = parsePositiveInt(body);
    return gb ? { type: 'egress', gb } : null;
  },
  estimate: (r, { index, pricing: { egress }, scenario }) => [
    egressLine(index, r.gb, egress?.perServerFree ? withServerFree(egress, scenario) : egress),
  ],
};

export function egressLine(index: number, gb: number, e: EgressTier | null): EstimateLine {
  return { resourceIndex: index, kind: 'egress', gb, freeGb: e?.freeGb ?? null, monthlyUsd: e ? round2(calcEgressUsd(e, gb)) : null };
}

/**
 * 서버당 무료 전송량(KT) — 시나리오의 서버(VM 카드 대수 + K8s 노드 수)별 무료량 합계를 앞 구간 무료로 붙인 요금표.
 * 서버 메모리는 요구 스펙 기준 (매칭된 인스턴스는 그 이상일 수 있어 무료량을 적게 잡는 쪽)
 */
export function withServerFree(egress: EgressTier, scenario: Scenario): EgressTier {
  const f = egress.perServerFree!;
  const perServer = (ramGb: number) => (ramGb >= f.largeFromRamGb ? f.largeGb : f.gb);
  const pool = scenario.resources.reduce(
    (sum, r) => sum + (r.type === 'vm' ? r.count * perServer(r.ramGb) : r.type === 'k8s' ? r.clusters * r.node.count * perServer(r.node.ramGb) : 0),
    0,
  );
  return withFreePool(egress, pool);
}

/**
 * 플랜별 포함 전송량 합산(Hetzner·DO·Linode) — 매칭된 VM·K8s 노드 줄의 includedEgressGb × 대수 + 오브젝트 카드분(Linode).
 * 매칭은 다른 카드의 결과라 견적 줄을 다 만든 뒤 index.ts에서 egress 줄을 다시 계산한다
 */
export function pooledFromLines(egress: EgressTier, lines: EstimateLine[], storage: StorageSku[]): EgressTier {
  const vms = lines.reduce((sum, l) => sum + (l.kind === 'vm' && l.matched ? (l.matched.includedEgressGb ?? 0) * l.spec.count : 0), 0);
  const hasObject = lines.some((l) => l.kind === 'storage' && l.storageKind === 'object-standard');
  const object = hasObject ? (storage.find((s) => s.kind === 'object-standard')?.includedEgressGb ?? 0) : 0;
  return withFreePool(egress, vms + object);
}

/** 유료 구간 앞에 pool GB 무료 구간을 붙인다 (경계가 pool보다 작은 구간은 pool로 밀어 뒤집히지 않게) */
function withFreePool(egress: EgressTier, pool: number): EgressTier {
  return {
    ...egress,
    freeGb: pool,
    tiers: [{ upToGb: pool, pricePerGb: 0 }, ...egress.tiers.map((t) => ({ upToGb: t.upToGb === null ? null : Math.max(t.upToGb, pool), pricePerGb: t.pricePerGb }))],
  };
}
