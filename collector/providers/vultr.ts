/**
 * Vultr 수집기 — 공식 API(api.vultr.com/v2). VM 플랜·리전은 공개, DB·블록·오브젝트 등급·트래픽 초과 단가는 API 키(VULTR_API_KEY)가 필요하다
 * (OpenAPI 명세엔 블록·오브젝트 등급이 인증 없음으로 적혀 있지만 실제로는 401 — 2026-12-14 확인).
 * LB·K8s·NAT·CDN은 API에 요금표가 없어 공식 요금 페이지 값을 상수로 둔다 (요금 페이지는 봇 차단이라 사용자가 브라우저로 확인, 아래 상수 주석).
 *
 * 비교 기준(ARCHITECTURE §7 "Vultr 비교 기준"):
 * - VM: Cloud Compute(vc2·vhf·vhp, 공유 vCPU = 버스트) · Optimized Cloud(voc)·VX1(전용). 월 청구 플랜은 월 요금 ÷ 730, VX1은 시간 요금
 * - 트래픽: 플랜 포함량을 계정 단위로 합산(pooledFromVms) + 초과 GB당. 계정 무료 크레딧(2TB)은 계정당 무료분이라 미반영
 * - 블록: performance 등급(gp3급 3,200 IOPS), 없는 리전은 premium. 오브젝트: 리전에서 가장 싼 등급(1TB 저장 포함), 없는 리전은 미제공
 * - DB·캐시: 1노드 플랜, 이중화 = 같은 사양 2노드 플랜. DB 스토리지는 플랜 디스크에 포함
 *
 * 파이프라인: fetchVultrApi → buildVultrSnapshot(리전별)
 */

import type { CachePrice, DbEngine, DbEnginePricing, EgressTier, Region, StorageSku, VmSku } from '../../src/lib/schema';
import { HOURS_PER_MONTH } from '../../src/lib/estimator/types';
import { NOT_OFFERED_IN } from '../../src/lib/providers';
import type { Snapshot } from '../validate';

const API = 'https://api.vultr.com/v2';

/**
 * API에 요금표가 없는 상품 — vultr.com/pricing "Networking & Flat-rate Add-ons" 섹션·/pricing/kubernetes (2026-12-14, 사용자가 브라우저로 확인).
 * 정액 부가 상품 섹션이라 처리량(GB) 요금은 없는 것으로 본다. CDN은 "Starting at $10.00 / month"뿐이라 대역폭 요금은 확인되지 않음(고지)
 */
export const VULTR_FLAT = {
  lbMonthly: 10, // "Load Balancer — Managed L4/L7 load balancing with health checks. $10 /mo"
  cdnMonthly: 10, // "CDN — Global edge caching and delivery. $10 /mo"
  natHourly: 0.03, // "NAT Gateways — Managed outbound connectivity for private networks. $0.03 /hr"
  k8sControlPlane: 0, // "A free managed control plane" — 공개된 HA 티어 요금 없음
} as const;

/** 오브젝트 스토리지 등급 기본료에 포함된 저장 용량 — 요금 페이지 "incl. 1 TB + 1 TB egress" (전 등급, 2026-12-14) */
const OBJECT_INCLUDED_GB = 1000;

/** 블록 스토리지 등급 — gp3 기본 성능(3,000 IOPS)에 가까운 performance, 없는 리전은 premium (ARCHITECTURE §7) */
const BLOCK_TIERS = ['performance', 'premium'] as const;

export interface VultrApi {
  plans: any[];
  dbPlans: any[];
  blockTiers: any[];
  objectTiers: any[];
  overagePerGb: number;
}

async function get(path: string, key?: string): Promise<any> {
  const res = await fetch(`${API}/${path}`, key ? { headers: { Authorization: `Bearer ${key}` } } : undefined);
  if (!res.ok) throw new Error(`Vultr ${path} 응답 ${res.status}`);
  return res.json();
}

export async function fetchVultrApi(key: string | undefined): Promise<VultrApi> {
  if (!key) throw new Error('VULTR_API_KEY가 없음 — .env 또는 GitHub secret에 설정');
  const [plans, db, blocks, objects, bw] = await Promise.all([
    get('plans?per_page=500'),
    get('databases/plans', key),
    get('blocks/tiers', key),
    get('object-storage/tiers', key),
    get('account/bandwidth', key),
  ]);
  if (plans.meta?.links?.next) throw new Error('Vultr plans: 다음 페이지가 있음 — 페이지네이션 필요');
  const overage = bw.bandwidth?.current_month_to_date?.overage_unit_cost;
  if (typeof overage !== 'number') throw new Error('Vultr 트래픽 초과 단가 없음');
  return { plans: plans.plans, dbPlans: db.plans, blockTiers: blocks.tiers, objectTiers: objects.tiers, overagePerGb: overage };
}

const r6 = (x: number) => +x.toFixed(6);
/** 공유 vCPU 계열 (Cloud Compute) — 요금 페이지 "Burstable vCPU shared across tenants" */
const SHARED_VM = new Set(['vc2', 'vhf', 'vhp']);
const VM_TYPES = new Set(['vc2', 'vhf', 'vhp', 'voc', 'vx1']);
const SHARED_DB = new Set(['vc2', 'cc_hp_amd', 'cc_hp_intel']);

export function buildVultrVms(api: VultrApi, region: Region, code: string): VmSku[] {
  return api.plans
    .filter(
      (p) =>
        VM_TYPES.has(p.type) &&
        p.gpu_brand === 'none' &&
        p.deploy_ondemand &&
        p.locations.includes(code) &&
        !p.id.endsWith('-free') && // 계정당 무료
        !p.id.endsWith('-v6'), // IPv6 전용(공인 IPv4 없음)
    )
    .map((p) => {
      const local = p.location_cost?.[code];
      const monthly = local?.monthly_cost ?? p.monthly_cost;
      const hourly = local?.hourly_cost ?? p.hourly_cost;
      return {
        provider: 'vultr' as const,
        region,
        sku: p.id,
        vcpu: p.vcpu_count,
        ramGb: p.ram / 1024,
        burstable: SHARED_VM.has(p.type),
        arch: 'x86' as const,
        generation: p.type,
        // 월 청구(invoice monthly) 플랜은 월 상한 → 월 요금 ÷ 730, 시간 청구(VX1)는 시간 요금
        pricePerHour: p.invoice_type === 'monthly' ? r6(monthly / HOURS_PER_MONTH) : r6(hourly),
        includedEgressGb: p.bandwidth,
      };
    });
}

/** 1노드 플랜과 같은 사양의 2노드 플랜을 짝지어 이중화 가격 — 키 = 계열·vCPU·RAM·디스크 */
function pairNodes(plans: any[], engineKey: string, code: string) {
  const offered = plans.filter((p) => p.supported_engines?.[engineKey] && p.locations.includes(code.toUpperCase()));
  const key = (p: any) => `${p.type}|${p.vcpu_count ?? ''}|${p.ram}|${p.disk ?? ''}`;
  const two = new Map(offered.filter((p) => p.number_of_nodes === 2).map((p) => [key(p), p]));
  return offered.filter((p) => p.number_of_nodes === 1).map((p) => ({ one: p, two: two.get(key(p)) ?? null }));
}

function buildDbEngine(api: VultrApi, code: string, engine: DbEngine): DbEnginePricing {
  const pairs = pairNodes(api.dbPlans, engine === 'postgres' ? 'pg' : 'mysql', code);
  if (pairs.length === 0) throw new Error(`Vultr DB ${engine}: ${code} 플랜 없음`);
  return {
    instances: pairs.map(({ one, two }) => ({
      sku: one.id,
      vcpu: one.vcpu_count,
      ramGb: one.ram / 1024,
      burstable: SHARED_DB.has(one.type),
      perHour: r6(one.monthly_cost / HOURS_PER_MONTH),
      haPerHour: two ? r6(two.monthly_cost / HOURS_PER_MONTH) : null,
      maxStorageGb: one.disk, // 스토리지는 플랜 디스크에 포함
    })),
    custom: null,
    storageGbMonth: 0,
    haStorageGbMonth: 0,
  };
}

function buildCache(api: VultrApi, region: Region, code: string): CachePrice {
  const pairs = pairNodes(api.dbPlans, 'valkey', code);
  if (pairs.length === 0) throw new Error(`Vultr Valkey: ${code} 플랜 없음`);
  return {
    provider: 'vultr',
    region,
    engine: 'Valkey',
    nodes: pairs.map(({ one, two }) => ({
      sku: one.id,
      memoryGb: one.ram / 1024, // 노드 RAM = 캐시 용량 (추정 — 가용 메모리 값 없음)
      burstable: SHARED_DB.has(one.type),
      perHour: r6(one.monthly_cost / HOURS_PER_MONTH),
      haPerHour: two ? r6(two.monthly_cost / HOURS_PER_MONTH) : null,
    })),
    gbTiers: null,
  };
}

const inRegion = (tier: any, code: string) => (tier.locations ?? []).some((l: any) => l.region === code);

function buildStorage(api: VultrApi, region: Region, code: string): StorageSku[] {
  const blockName = BLOCK_TIERS.find((n) => api.blockTiers.some((t) => t.name === n && inRegion(t, code)));
  const block = api.blockTiers.find((t) => t.name === blockName);
  if (!block) throw new Error(`Vultr 블록 스토리지: ${code}에 ${BLOCK_TIERS.join('·')} 등급 없음`);
  const out: StorageSku[] = [{ provider: 'vultr', region, kind: 'block-ssd', pricePerGbMonth: Number(block.price) }];

  // 오브젝트: 리전에서 가장 싼 일반 등급 (Archival은 보관 전용, Legacy는 신규 제공 리전 없음)
  const object = api.objectTiers
    .filter((t) => t.sales_name !== 'Archival' && inRegion(t, code))
    .sort((a, b) => a.price - b.price)[0];
  const listedNotOffered = NOT_OFFERED_IN.vultr?.[region]?.includes('object') ?? false;
  if (!object !== listedNotOffered) throw new Error(`Vultr 오브젝트 스토리지 제공 여부가 ${code}에서 바뀜 — providers.ts NOT_OFFERED_IN 갱신 필요`);
  if (object) {
    out.push({ provider: 'vultr', region, kind: 'object-standard', pricePerGbMonth: object.disk_gb_price, monthlyBase: object.price, includedGb: OBJECT_INCLUDED_GB });
  }
  return out;
}

export function buildVultrSnapshot(api: VultrApi, region: Region, code: string): Snapshot {
  const egress: EgressTier = { provider: 'vultr', region, freeGb: 0, tiers: [{ upToGb: null, pricePerGb: api.overagePerGb }], pooledFromVms: true };
  return {
    vms: buildVultrVms(api, region, code),
    storage: buildStorage(api, region, code),
    egress,
    k8s: { provider: 'vultr', region, clusterPerHour: VULTR_FLAT.k8sControlPlane },
    lb: { provider: 'vultr', region, perHour: r6(VULTR_FLAT.lbMonthly / HOURS_PER_MONTH), perGb: 0 },
    nat: { provider: 'vultr', region, hourly: { per: 'gateway', usd: VULTR_FLAT.natHourly }, perGb: 0 },
    db: { provider: 'vultr', region, engines: { mysql: buildDbEngine(api, code, 'mysql'), postgres: buildDbEngine(api, code, 'postgres') } },
    cache: buildCache(api, region, code),
    container: null,
    cdn: { provider: 'vultr', region, gbTiers: [{ upTo: null, price: 0 }], requestTiers: [{ upTo: null, price: 0 }], monthlyBase: VULTR_FLAT.cdnMonthly, fillPerGb: 0, plans: [] },
    logs: null,
  };
}
