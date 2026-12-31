/**
 * Hetzner Cloud 수집기 — 공식 API(api.hetzner.cloud/v1, 읽기 토큰 HETZNER_API_TOKEN)의 pricing + server_types.
 * 가격은 계정 통화로 오며 우리 계정은 USD (Hetzner가 유로와 별도로 둔 USD 가격표, 환율 환산 아님).
 * API에 없는 값(오브젝트 스토리지)만 콘솔 요금 안내 문구 상수.
 *
 * 비교 기준(ARCHITECTURE §7 "Hetzner 비교 기준"):
 * - VM: server_types에 그 위치 항목이 있고 단종(deprecation) 표시가 없는 타입만. 공유 vCPU(CX·CPX·CAX) = 버스트, CCX = 전용.
 *   월 상한 요금 ÷ 730. 위치 항목의 available=false면 outOfStock (매칭은 재고 있는 타입 우선 — estimator/vm.ts)
 * - 트래픽: 타입·위치별 포함량을 계정 단위로 합산(pooledFromVms) + 초과 TB당. API 바이트는 이진 단위(20TB = 20×2⁴⁰)라 GB = 2³⁰바이트
 * - 오브젝트: nbg1만 (미국·싱가포르는 providers.ts NOT_OFFERED_IN)
 *
 * 파이프라인: fetchHetznerApi → buildHetznerSnapshot(리전별)
 */

import type { EgressTier, Region, StorageSku, VmSku } from '../../src/lib/schema';
import { HOURS_PER_MONTH } from '../../src/lib/estimator/types';
import type { Snapshot } from '../validate';

const API = 'https://api.hetzner.cloud/v1';
const GB = 2 ** 30;
const GB_PER_TB = 1024;

/**
 * 오브젝트 스토리지 — API에 없어 Cloud Console 버킷 생성 화면의 요금 안내 문구 (2026-12-31 확인, USD 계정):
 * "base price of max. $7.99/month … billed per hour … at $0.0128/h. You receive 1 TB-hour of included storage and
 *  1.5 GB included traffic per hour … additional storage will be billed at $0.0123/TB-hour, and additional traffic at $1.20/TB."
 * 한 달 내내 쓰면 기본료는 상한($0.0128 × 730 = $9.34 > $7.99). 1TB = 1024GB는 API 트래픽 단위와 같은 이진 단위로 본 추정
 */
const OBJECT = { monthlyMax: 7.99, includedTb: 1, includedEgressGbPerHour: 1.5, perTbHour: 0.0123 };
/** 오브젝트 스토리지 제공 위치 (콘솔 기준 EU만) */
const OBJECT_LOCATIONS = new Set(['fsn1', 'nbg1', 'hel1']);

interface Money {
  net: string;
}
interface LocationPrice {
  location: string;
  price_hourly: Money;
  price_monthly: Money;
  included_traffic: number;
  price_per_tb_traffic: Money;
}
interface ServerTypeLocation {
  name: string;
  available: boolean;
  deprecation: object | null;
}
interface ServerType {
  name: string;
  cores: number;
  memory: number;
  cpu_type: 'shared' | 'dedicated';
  architecture: 'x86' | 'arm';
  deprecation: object | null;
  locations: ServerTypeLocation[];
}

export interface HetznerApi {
  pricing: {
    currency: string;
    volume: { price_per_gb_month: Money };
    server_types: { name: string; prices: LocationPrice[] }[];
    load_balancer_types: { name: string; prices: LocationPrice[] }[];
  };
  serverTypes: ServerType[];
}

async function get(path: string, token: string): Promise<any> {
  const res = await fetch(`${API}/${path}`, { headers: { Authorization: `Bearer ${token}` } });
  if (!res.ok) throw new Error(`Hetzner ${path} 응답 ${res.status}`);
  return res.json();
}

export async function fetchHetznerApi(token: string | undefined): Promise<HetznerApi> {
  if (!token) throw new Error('HETZNER_API_TOKEN이 없음 — .env 또는 GitHub secret에 설정');
  const [pricing, types] = await Promise.all([get('pricing', token), get('server_types?per_page=50', token)]);
  if (types.meta?.pagination?.next_page) throw new Error('Hetzner server_types: 페이지가 여러 개 — 페이지네이션 필요');
  if (!pricing.pricing?.server_types?.length || !types.server_types?.length) throw new Error('Hetzner 응답이 비어 있음');
  return { pricing: pricing.pricing, serverTypes: types.server_types };
}

const r6 = (x: number) => +x.toFixed(6);
const num = (m: Money) => Number(m.net);

function priceAt(item: { name: string; prices: LocationPrice[] } | undefined, code: string, what: string): LocationPrice {
  const p = item?.prices.find((x) => x.location === code);
  if (!p) throw new Error(`Hetzner ${what}: ${code} 가격 없음`);
  return p;
}

export function buildHetznerVms(api: HetznerApi, region: Region, code: string): VmSku[] {
  const vms: VmSku[] = [];
  for (const t of api.serverTypes) {
    const loc = t.locations.find((l) => l.name === code);
    if (!loc || loc.deprecation || t.deprecation) continue; // 그 위치에 없거나 단종
    const p = priceAt(api.pricing.server_types.find((s) => s.name === t.name), code, t.name);
    vms.push({
      provider: 'hetzner',
      region,
      sku: t.name,
      vcpu: t.cores,
      ramGb: t.memory,
      burstable: t.cpu_type === 'shared',
      arch: t.architecture,
      generation: t.name.replace(/\d+$/, '') + t.name.slice(-1), // cpx22 → cpx2 (이름 끝자리 = 세대)
      pricePerHour: r6(num(p.price_monthly) / HOURS_PER_MONTH),
      includedEgressGb: p.included_traffic / GB,
      ...(loc.available ? {} : { outOfStock: true as const }),
    });
  }
  if (vms.length === 0) throw new Error(`Hetzner ${code}: VM 없음`);
  return vms;
}

export function buildHetznerSnapshot(api: HetznerApi, region: Region, code: string): Snapshot {
  if (api.pricing.currency !== 'USD') throw new Error(`Hetzner 가격 통화가 ${api.pricing.currency} — 계정 통화가 바뀜 (USD 기준)`);

  const lb = priceAt(api.pricing.load_balancer_types.find((l) => l.name === 'lb11'), code, 'lb11');
  const storage: StorageSku[] = [{ provider: 'hetzner', region, kind: 'block-ssd', pricePerGbMonth: num(api.pricing.volume.price_per_gb_month) }];
  if (OBJECT_LOCATIONS.has(code)) {
    storage.push({
      provider: 'hetzner',
      region,
      kind: 'object-standard',
      pricePerGbMonth: r6((OBJECT.perTbHour * HOURS_PER_MONTH) / GB_PER_TB),
      monthlyBase: OBJECT.monthlyMax,
      includedGb: OBJECT.includedTb * GB_PER_TB,
      includedEgressGb: OBJECT.includedEgressGbPerHour * HOURS_PER_MONTH,
    });
  }

  // 초과 트래픽 단가는 위치별 — 그 위치의 모든 서버 타입·LB가 같은 값이어야 한다 (다르면 계산 방식을 다시 봐야 함)
  const perTb = num(lb.price_per_tb_traffic);
  const vms = buildHetznerVms(api, region, code);
  for (const v of vms) {
    const p = priceAt(api.pricing.server_types.find((s) => s.name === v.sku), code, v.sku);
    if (num(p.price_per_tb_traffic) !== perTb) throw new Error(`Hetzner ${code}: ${v.sku} 초과 트래픽 단가가 LB와 다름`);
  }
  const egress: EgressTier = { provider: 'hetzner', region, freeGb: 0, tiers: [{ upToGb: null, pricePerGb: perTb / GB_PER_TB }], pooledFromVms: true };

  return {
    vms,
    storage,
    egress,
    k8s: null,
    lb: { provider: 'hetzner', region, perHour: r6(num(lb.price_monthly) / HOURS_PER_MONTH), perGb: 0 },
    nat: null,
    db: null,
    cache: null,
    container: null,
    cdn: null,
    logs: null,
  };
}
