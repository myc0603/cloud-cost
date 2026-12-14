/**
 * Akamai Cloud(Linode) 수집기 — 공개 API(api.linode.com/v4/{상품}/types, 인증 없음)로 전 상품 가격을 받는다.
 * 가격은 기본가 + 리전 예외가(region_prices)라, 매핑한 리전의 예외가가 있으면 그걸 쓴다 (2026-12-14 기준 예외는 자카르타·상파울루뿐).
 * akamai.com 요금 페이지는 봇 차단(403)이라 쓰지 않는다. API에 없는 값(오브젝트 포함 저장 용량)만 문서값 상수.
 *
 * 비교 기준(ARCHITECTURE §7 "Akamai(Linode) 비교 기준"):
 * - VM: Shared(Nanode·Linode) = 버스트, Dedicated·Premium·High Memory = 일반. 월 상한 요금 ÷ 730, G8은 상한·포함 트래픽 없음 → 시간 요금
 * - 트래픽: 플랜 포함량 + 오브젝트 1TB를 계정 단위로 합산(pooledFromVms) + 초과 GB당
 * - DB: 스토리지는 플랜 디스크에 포함(별도 요금 0, 디스크보다 큰 요구는 큰 플랜). 이중화 = 3노드 클러스터(공식 HA 정의)
 * - 캐시: 관리형 Valkey, 노드 RAM = 캐시 용량(추정), 이중화 = 2노드
 *
 * 파이프라인: fetchLinodeApi → buildLinodeSnapshot(리전별)
 */

import type { CachePrice, DbEngine, DbEnginePricing, DbInstance, EgressTier, Region, StorageSku, VmSku } from '../../src/lib/schema';
import { HOURS_PER_MONTH } from '../../src/lib/estimator/types';
import type { Snapshot } from '../validate';

const API = 'https://api.linode.com/v4';
const ENDPOINTS = ['linode/types', 'lke/types', 'databases/types', 'nodebalancers/types', 'volumes/types', 'object-storage/types', 'network-transfer/prices', 'regions'] as const;
type Endpoint = (typeof ENDPOINTS)[number];

/**
 * 오브젝트 스토리지 월 $5에 포함된 저장 용량 — API에 없어 공식 요금 페이지 문구 (2026-12-14 확인)
 * "Object Storage costs a flat rate of $5 a month, and includes 250 GB of storage." — akamai.com/cloud/pricing/object-storage
 */
const OBJECT_INCLUDED_GB = 250;

/** 매핑한 리전이 갖춰야 할 기능 (regions API capabilities) — 빠지면 실패해서 NOT_OFFERED_IN 검토 신호 */
const REQUIRED_CAPABILITIES = ['Linodes', 'Kubernetes', 'Managed Databases', 'NodeBalancers', 'Block Storage', 'Object Storage'];

interface Price {
  hourly: number | null;
  monthly: number | null;
}
interface Priced {
  id: string;
  price: Price;
  region_prices: ({ id: string } & Price)[];
  transfer?: number;
}

export type LinodeApi = Record<Endpoint, any[]>;

export async function fetchLinodeApi(): Promise<LinodeApi> {
  const out = {} as LinodeApi;
  for (const e of ENDPOINTS) {
    const res = await fetch(`${API}/${e}?page_size=500`);
    if (!res.ok) throw new Error(`Linode ${e} 응답 ${res.status}`);
    const body = (await res.json()) as { data?: any[]; pages?: number };
    if (!body.data?.length) throw new Error(`Linode ${e}가 비어 있음`);
    if ((body.pages ?? 1) > 1) throw new Error(`Linode ${e}: 페이지가 여러 개 — 페이지네이션 필요`);
    out[e] = body.data;
  }
  return out;
}

const r6 = (x: number) => +x.toFixed(6);

/** 리전 예외가가 있으면 그것, 없으면 기본가 */
function priceIn(item: Priced | { price: Price; region_prices?: ({ id: string } & Price)[] }, region: string): Price {
  return item.region_prices?.find((p) => p.id === region) ?? item.price;
}

/** 월 상한이 있으면 월 요금 ÷ 730(한 달 내내 쓰면 상한), 없으면(G8) 시간 요금 */
function perHour(p: Price, what: string): number {
  if (p.monthly !== null && p.monthly !== undefined) return r6(p.monthly / HOURS_PER_MONTH);
  if (p.hourly !== null && p.hourly !== undefined) return r6(p.hourly);
  throw new Error(`Linode ${what}: 가격 없음`);
}

function byId(list: Priced[], id: string, what: string): Priced {
  const x = list.find((i) => i.id === id);
  if (!x) throw new Error(`Linode ${what}: ${id} 없음`);
  return x;
}

/** 공유 CPU 계열 — 버스트로 분류 (ARCHITECTURE §7 "공유 vCPU"). High Memory는 공식 문서상 전용 CPU */
const SHARED = new Set(['nanode', 'standard']);
const VM_CLASSES = new Set(['nanode', 'standard', 'dedicated', 'premium', 'highmem']); // gpu·accelerated 제외

export function buildLinodeVms(api: LinodeApi, region: Region, code: string): VmSku[] {
  return api['linode/types']
    .filter((t) => VM_CLASSES.has(t.class))
    .map((t) => ({
      provider: 'linode' as const,
      region,
      sku: t.id,
      vcpu: t.vcpus,
      ramGb: t.memory / 1024,
      burstable: SHARED.has(t.class),
      arch: 'x86' as const,
      generation: `${t.id.split('-')[0]}-${t.class}`,
      pricePerHour: perHour(priceIn(t, code), t.id),
      includedEgressGb: t.transfer,
    }));
}

interface DbEnginePrice {
  quantity: number;
  price: Price;
  region_prices?: ({ id: string } & Price)[];
}

/** 노드 수별 가격 중 하나 (없으면 null) */
function nodesPrice(entries: DbEnginePrice[] | undefined, quantity: number, code: string, what: string): number | null {
  const e = entries?.find((x) => x.quantity === quantity);
  return e ? perHour(priceIn(e, code), what) : null;
}

function buildDbEngine(api: LinodeApi, code: string, engine: DbEngine): DbEnginePricing {
  const key = engine === 'postgres' ? 'postgresql' : 'mysql';
  const instances: DbInstance[] = api['databases/types']
    .filter((t) => t.engines?.[key]?.length)
    .map((t) => ({
      sku: t.id,
      vcpu: t.vcpus,
      ramGb: t.memory / 1024,
      burstable: SHARED.has(t.class),
      perHour: nodesPrice(t.engines[key], 1, code, `${t.id} ${key}`)!,
      haPerHour: nodesPrice(t.engines[key], 3, code, `${t.id} ${key} ×3`), // 공식 HA 정의 = 3노드 클러스터
      maxStorageGb: Math.floor(t.disk / 1024), // 스토리지는 플랜 디스크에 포함
    }));
  if (instances.length === 0 || instances.some((i) => !i.perHour)) throw new Error(`Linode DB ${key}: 1노드 가격 없음`);
  return { instances, custom: null, storageGbMonth: 0, haStorageGbMonth: 0 };
}

function buildCache(api: LinodeApi, region: Region, code: string): CachePrice {
  const nodes = api['databases/types']
    .filter((t) => t.engines?.valkey?.length)
    .map((t) => ({
      sku: t.id,
      memoryGb: t.memory / 1024, // 노드 RAM = 캐시 용량 (추정 — API에 사용 가능 메모리 없음)
      burstable: SHARED.has(t.class),
      perHour: nodesPrice(t.engines.valkey, 1, code, `${t.id} valkey`)!,
      haPerHour: nodesPrice(t.engines.valkey, 2, code, `${t.id} valkey ×2`), // 이중화 = 주 + 복제 노드
    }));
  if (nodes.length === 0) throw new Error('Linode Valkey 요금 없음');
  return { provider: 'linode', region, engine: 'Valkey', nodes, gbTiers: null };
}

export function buildLinodeSnapshot(api: LinodeApi, region: Region, code: string): Snapshot {
  const r = api.regions.find((x) => x.id === code);
  if (!r) throw new Error(`Linode 리전 ${code} 없음`);
  const missing = REQUIRED_CAPABILITIES.filter((c) => !r.capabilities.includes(c));
  if (missing.length) throw new Error(`Linode ${code}: ${missing.join(', ')} 미제공으로 바뀜 — providers.ts NOT_OFFERED_IN 검토 필요`);

  const object = byId(api['object-storage/types'], 'objectstorage', 'object storage');
  const objectOverage = byId(api['object-storage/types'], 'objectstorage-overage', 'object storage overage');
  const storage: StorageSku[] = [
    { provider: 'linode', region, kind: 'block-ssd', pricePerGbMonth: priceIn(byId(api['volumes/types'], 'volume', 'volume'), code).monthly! },
    {
      provider: 'linode',
      region,
      kind: 'object-standard',
      // API의 overage 품목은 hourly 칸에 GB당 월 단가를 둔다 ($0.02 — 요금 페이지 "cost of storage per GB over the first 250 GB is $0.02")
      pricePerGbMonth: priceIn(objectOverage, code).hourly!,
      monthlyBase: priceIn(object, code).monthly!,
      includedGb: OBJECT_INCLUDED_GB,
      includedEgressGb: object.transfer,
    },
  ];

  // 인터넷 전송 초과 — network_transfer 품목도 hourly 칸이 GB당 단가 ($0.005)
  const transfer = priceIn(byId(api['network-transfer/prices'], 'network_transfer', 'network transfer'), code).hourly!;
  const egress: EgressTier = { provider: 'linode', region, freeGb: 0, tiers: [{ upToGb: null, pricePerGb: transfer }], pooledFromVms: true };

  return {
    vms: buildLinodeVms(api, region, code),
    storage,
    egress,
    k8s: { provider: 'linode', region, clusterPerHour: perHour(priceIn(byId(api['lke/types'], 'lke-ha', 'LKE HA'), code), 'lke-ha') },
    lb: { provider: 'linode', region, perHour: perHour(priceIn(byId(api['nodebalancers/types'], 'nodebalancer', 'NodeBalancer'), code), 'nodebalancer'), perGb: 0 },
    nat: null,
    db: { provider: 'linode', region, engines: { mysql: buildDbEngine(api, code, 'mysql'), postgres: buildDbEngine(api, code, 'postgres') } },
    cache: buildCache(api, region, code),
    container: null,
    cdn: null,
    logs: null,
  };
}
