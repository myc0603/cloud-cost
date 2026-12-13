/**
 * DigitalOcean 수집기 — 공식 요금 페이지(www.digitalocean.com/pricing/*)가 화면을 그릴 때 쓰는 가격 데이터를 읽는다 (인증 없음).
 * 페이지는 Next.js라 가격이 페이지 데이터(`self.__next_f.push`)에 `{"data": {...}}` 객체로 들어 있다 — 코드는 실행하지 않고 JSON만 꺼낸다.
 * 가격 API(/v2/sizes)는 토큰이 필요하고 Droplet만 있어 쓰지 않는다. 로그(Insights)만 페이지 데이터가 없어 본문 문구에서 숫자를 읽는다.
 * 리전 차이 없음(문서: 대역폭·Volume 지역 무관) → 리전별로 다른 건 제공 여부뿐. 제공 여부는 공식 availability JSON으로 확인한다.
 *
 * 비교 기준(ARCHITECTURE §7 "DigitalOcean 비교 기준"):
 * - VM: Droplet 전 계열, 월 요금(672시간 상한) ÷ 730. v5는 상한 없는 시간 요금. Basic(공유 vCPU) = 버스트. 부트 디스크 포함 가격
 * - 트래픽: 플랜 포함량을 팀 단위로 합산(pooledFromVms) + 초과 GB당
 * - DB·캐시: Standard 에디션, 이중화 = standby 1대(같은 가격). DB 스토리지는 플랜 최소 디스크부터 과금
 * - 컨테이너: App Platform Dedicated, CDN: Spaces CDN(Spaces 구독에 포함), K8s: HA 컨트롤 플레인
 *
 * 파이프라인: fetchDoPages → buildDoSnapshot(리전별)
 */

import type {
  CachePrice,
  CdnPrice,
  ContainerPrice,
  DbEngine,
  DbEnginePricing,
  DbPrice,
  EgressTier,
  K8sClusterPrice,
  LbPrice,
  LogPrice,
  NatPrice,
  Region,
  StorageSku,
  VmSku,
} from '../../src/lib/schema';
import { HOURS_PER_MONTH } from '../../src/lib/estimator/types';
import type { Snapshot } from '../validate';

const PAGES = ['droplets', 'kubernetes', 'load-balancers', 'managed-databases', 'spaces-object-storage', 'volumes', 'app-platform', 'virtual-private-cloud', 'insights'] as const;
type Page = (typeof PAGES)[number];
const AVAILABILITY_URL = 'https://docs.digitalocean.com/facts/v1/availability.json';

export interface DoPages {
  /** 페이지별 가격 데이터 객체 (insights는 페이지 데이터가 없어 본문 HTML) */
  data: Partial<Record<Page, any>>;
  insightsHtml: string;
  /** 상품 id(droplets/v5 등) → 제공 데이터센터 */
  availability: Record<string, string[]>;
}

export async function fetchDoPages(): Promise<DoPages> {
  const data: DoPages['data'] = {};
  let insightsHtml = '';
  for (const page of PAGES) {
    const res = await fetch(`https://www.digitalocean.com/pricing/${page}`, { headers: { 'User-Agent': 'Mozilla/5.0' } });
    if (!res.ok) throw new Error(`DO 요금 페이지 ${page} 응답 ${res.status}`);
    const html = await res.text();
    if (page === 'insights') insightsHtml = html;
    else data[page] = pageData(html, page);
  }
  const res = await fetch(AVAILABILITY_URL);
  if (!res.ok) throw new Error(`DO availability 응답 ${res.status}`);
  const body = (await res.json()) as { rows?: { id: string; locations?: { location: string; status: string }[] | null }[] };
  if (!body.rows?.length) throw new Error('DO availability가 비어 있음');
  const availability = Object.fromEntries(body.rows.map((r) => [r.id, (r.locations ?? []).filter((l) => l.status !== 'none').map((l) => l.location)]));
  return { data, insightsHtml, availability };
}

/** 페이지 데이터(RSC 조각들)를 이어 붙인 문자열 */
export function rscPayload(html: string): string {
  return [...html.matchAll(/self\.__next_f\.push\(\[1,"((?:[^"\\]|\\.)*)"\]\)/g)].map((m) => JSON.parse(`"${m[1]}"`) as string).join('');
}

/** 페이지 데이터의 가격 객체 — `{"data": {...}}`가 정확히 하나여야 한다 (개편으로 바뀌면 실패) */
export function pageData(html: string, page: string): any {
  const payload = rscPayload(html);
  const found: any[] = [];
  for (const m of payload.matchAll(/\{"data":/g)) {
    const end = matchBrace(payload, m.index!);
    if (end < 0) continue;
    try {
      found.push(JSON.parse(payload.slice(m.index!, end + 1)).data);
    } catch {
      // JSON이 아닌 조각은 건너뜀
    }
  }
  if (found.length !== 1) throw new Error(`DO ${page}: 가격 데이터 객체 ${found.length}개 (1개 기대) — 페이지 개편 의심`);
  return found[0];
}

/** start의 `{`와 짝이 맞는 `}` 위치 (문자열 안의 괄호는 무시). 없으면 -1 */
function matchBrace(s: string, start: number): number {
  let depth = 0;
  let inStr = false;
  for (let i = start; i < s.length; i++) {
    const c = s[i];
    if (inStr) {
      if (c === '\\') i++;
      else if (c === '"') inStr = false;
    } else if (c === '"') inStr = true;
    else if (c === '{') depth++;
    else if (c === '}' && --depth === 0) return i;
  }
  return -1;
}

const r6 = (x: number) => +x.toFixed(6);
const perHour = (monthly: number) => r6(monthly / HOURS_PER_MONTH);
const num = (x: unknown, what: string): number => {
  const n = typeof x === 'string' ? Number(x) : x;
  if (typeof n !== 'number' || !Number.isFinite(n) || n < 0) throw new Error(`DO ${what}: 숫자가 아님 (${JSON.stringify(x)})`);
  return n;
};

/** Droplet 계열 키 → generation. basic = 공유 vCPU(버스트로 분류, ARCHITECTURE §7 "공유 vCPU") */
const DROPLET_FAMILIES = ['basic', 'generalPurpose', 'cpuOptimized', 'memoryOptimized', 'storageOptimized'] as const;

interface DropletEntry {
  slug: string;
  cpus: number;
  memory: number;
  price: { monthly: number; hourly: number; transferQuota: number };
}

export function buildDoVms(pages: DoPages, region: Region, dc: string): VmSku[] {
  const d = pages.data.droplets;
  const toSku = (e: DropletEntry, generation: string, burstable: boolean, hourlyOnly: boolean): VmSku => ({
    provider: 'do',
    region,
    sku: e.slug,
    vcpu: num(e.cpus, `${e.slug} cpus`),
    ramGb: num(e.memory, `${e.slug} memory`),
    burstable,
    arch: 'x86',
    generation,
    // 월 상한이 있는 플랜은 한 달 내내 쓰면 월 요금 (ARCHITECTURE §7 "월 요금제가 싼 곳은 월 요금 ÷ 730"), v5는 상한 없음
    pricePerHour: hourlyOnly ? r6(num(e.price.hourly, `${e.slug} hourly`)) : perHour(num(e.price.monthly, `${e.slug} monthly`)),
    includedEgressGb: num(e.price.transferQuota, `${e.slug} transferQuota`),
  });
  const vms: VmSku[] = [];
  for (const family of DROPLET_FAMILIES) {
    if (!d[family]) throw new Error(`DO droplets: 계열 ${family} 없음`);
    for (const [cls, entries] of Object.entries(d[family] as Record<string, DropletEntry[]>)) {
      for (const e of entries) vms.push(toSku(e, `${family}-${cls}`, family === 'basic', false));
    }
  }
  // v5는 일부 데이터센터에만 있다 (availability droplets/v5). 공유(s5)는 버스트
  if (pages.availability['droplets/v5']?.includes(dc)) {
    for (const e of d.v5 as DropletEntry[]) vms.push(toSku(e, 'v5', e.slug.startsWith('s5-'), true));
  }
  // 같은 slug가 여러 계열에 실리면 하나만
  const seen = new Set<string>();
  return vms.filter((v) => !seen.has(v.sku) && !!seen.add(v.sku));
}

interface DbEntry {
  slug: string;
  cpus: number;
  memory: number;
  disk: { min: number; max: number } | number;
  standby: number[];
  price: { primary: { monthly: number }; standby: { monthly: number } | null };
}

const DB_KEY: Record<DbEngine, string> = { mysql: 'mySQL', postgres: 'postgreSQL' };

function buildDbEngine(pages: DoPages, engine: DbEngine): DbEnginePricing {
  const db = pages.data['managed-databases'];
  const std = db[DB_KEY[engine]]?.standard as Record<string, Record<string, DbEntry[]>> | undefined;
  const storage = db.extras?.storage?.[DB_KEY[engine]]?.standard?.price;
  if (!std || !storage) throw new Error(`DO DB ${engine}: Standard 요금 없음`);
  const instances = Object.entries(std).flatMap(([family, classes]) =>
    Object.values(classes).flatMap((entries) =>
      entries.map((e) => {
        if (typeof e.disk !== 'object') throw new Error(`DO DB ${e.slug}: 디스크 범위 없음`);
        const primary = num(e.price.primary.monthly, `${e.slug} primary`);
        const standby = e.standby.length > 0 && e.price.standby ? num(e.price.standby.monthly, `${e.slug} standby`) : null;
        return {
          sku: e.slug,
          vcpu: num(e.cpus, `${e.slug} cpus`),
          ramGb: num(e.memory, `${e.slug} memory`),
          burstable: family === 'basic', // 공유 vCPU
          perHour: perHour(primary),
          haPerHour: standby === null ? null : perHour(primary + standby),
          minStorageGb: num(e.disk.min, `${e.slug} disk.min`),
          maxStorageGb: num(e.disk.max, `${e.slug} disk.max`),
        };
      }),
    ),
  );
  const perGb = num(storage.primary.monthly, `${engine} storage`);
  return { instances, custom: null, storageGbMonth: perGb, haStorageGbMonth: r6(perGb + num(storage.standby.monthly, `${engine} standby storage`)) };
}

function buildCache(pages: DoPages, region: Region): CachePrice {
  const std = pages.data['managed-databases'].valkey?.standard as Record<string, Record<string, DbEntry[]>> | undefined;
  if (!std) throw new Error('DO Valkey 요금 없음');
  const nodes = Object.entries(std).flatMap(([family, classes]) =>
    Object.values(classes).flatMap((entries) =>
      entries.map((e) => {
        const primary = num(e.price.primary.monthly, `${e.slug} primary`);
        const standby = e.standby.length > 0 && e.price.standby ? num(e.price.standby.monthly, `${e.slug} standby`) : null;
        return {
          sku: e.slug,
          memoryGb: num(e.memory, `${e.slug} memory`),
          burstable: family === 'basic',
          perHour: perHour(primary),
          haPerHour: standby === null ? null : perHour(primary + standby),
        };
      }),
    ),
  );
  return { provider: 'do', region, engine: 'Valkey', nodes, gbTiers: null };
}

/** Insights 로그 — 페이지 데이터가 없어 본문 문구의 숫자를 읽는다 (문구가 바뀌면 실패) */
export function parseInsightsLogs(html: string): { ingestPerGb: number; storagePerGbMonth: number; includedDays: number } {
  const ingest = html.match(/\$([\d.]+)\/GB after a monthly allowance/);
  const retention = html.match(/\$([\d.]+)\/GB\/month until it ages out/);
  const days = html.match(/past the default (\d+) days/);
  if (!ingest || !retention || !days) throw new Error('DO Insights: 로그 요금 문구를 찾지 못함 — 페이지 개편 의심');
  return { ingestPerGb: Number(ingest[1]), storagePerGbMonth: Number(retention[1]), includedDays: Number(days[1]) };
}

/** 리전에 상품이 있는지 (availability) — 없으면 실패: 지금은 매핑한 5개 데이터센터에 전부 있어 NOT_OFFERED_IN을 두지 않았다 */
function requireOffered(pages: DoPages, id: string, dc: string) {
  if (!pages.availability[id]?.includes(dc)) throw new Error(`DO ${dc}: ${id} 미제공으로 바뀜 — providers.ts NOT_OFFERED_IN 검토 필요`);
}

const REQUIRED = [
  'droplets/basic',
  'droplets/general-purpose',
  'kubernetes/doks-clusters',
  'load-balancers/regional',
  'vpc/nat-gateway',
  'databases/mysql',
  'databases/postgresql',
  'databases/valkey',
  'volumes/standard-volumes',
  'spaces/spaces-standard-storage',
  'insights/log-ingestion-and-search',
];
/** App Platform은 데이터센터가 아니라 지역(nyc·sfo …) 단위 */
const appRegion = (dc: string) => dc.replace(/\d+$/, '');

export function buildDoSnapshot(pages: DoPages, region: Region, dc: string): Snapshot {
  for (const id of REQUIRED) requireOffered(pages, id, dc);
  requireOffered(pages, 'app-platform/dynamic', appRegion(dc));
  const d = pages.data;

  const spaces = d['spaces-object-storage'];
  const storage: StorageSku[] = [
    { provider: 'do', region, kind: 'block-ssd', pricePerGbMonth: num(d.volumes.price.monthly, 'volume') },
    {
      provider: 'do',
      region,
      kind: 'object-standard',
      pricePerGbMonth: num(spaces.storage.price.price, 'spaces storage'),
      monthlyBase: num(spaces.subscription.price.monthly, 'spaces subscription'),
      includedGb: num(spaces.storage.price.allowance, 'spaces storage allowance'),
    },
  ];

  const overage = num(d.droplets.extras.bandwidth.price, 'bandwidth overage');
  if (overage !== num(d['virtual-private-cloud'].dropletBandwidthOverage, 'vpc bandwidth overage')) throw new Error('DO 대역폭 초과 단가가 페이지마다 다름');
  const egress: EgressTier = { provider: 'do', region, freeGb: 0, tiers: [{ upToGb: null, pricePerGb: overage }], pooledFromVms: true };

  const k8s: K8sClusterPrice = { provider: 'do', region, clusterPerHour: perHour(num(d.kubernetes.kubernetes.extras.highAvailability.price.monthly, 'DOKS HA')) };
  const lb: LbPrice = { provider: 'do', region, perHour: perHour(num(d['load-balancers'].regional.price.monthly, 'LB')), perGb: 0 };

  const natData = d['virtual-private-cloud'];
  const nat: NatPrice = {
    provider: 'do',
    region,
    hourly: { per: 'gateway', usd: perHour(num(natData.natGateway.maxAmount, 'NAT')) },
    perGb: num(natData.natGatewayBandwidth.bandwidth, 'NAT GB'),
    includedGbPerGateway: num(natData.natGateway.bandwidth, 'NAT included'),
  };

  const db: DbPrice = { provider: 'do', region, engines: { mysql: buildDbEngine(pages, 'mysql'), postgres: buildDbEngine(pages, 'postgres') } };

  const container: ContainerPrice = {
    provider: 'do',
    region,
    rates: {},
    plans: (d['app-platform'].dedicated as { slug: string; cpus: number; memory: number; price: { monthly: number } }[]).map((p) => ({
      sku: p.slug,
      vcpu: num(p.cpus, `${p.slug} cpus`),
      ramGb: num(p.memory, `${p.slug} memory`),
      perHour: perHour(num(p.price.monthly, `${p.slug} monthly`)),
    })),
  };

  const cdn: CdnPrice = {
    provider: 'do',
    region,
    gbTiers: [
      { upTo: num(spaces.bandwidth.price.allowance, 'spaces transfer allowance'), price: 0 },
      { upTo: null, price: num(spaces.bandwidth.price.price, 'spaces transfer') },
    ],
    requestTiers: [{ upTo: null, price: 0 }],
    monthlyBase: num(spaces.subscription.price.monthly, 'spaces subscription'),
    fillPerGb: 0,
    plans: [],
    baseSharedWithObject: true,
  };

  const l = parseInsightsLogs(pages.insightsHtml);
  const logs: LogPrice = { provider: 'do', region, ingestPerGb: l.ingestPerGb, storagePerGbMonth: l.storagePerGbMonth, includedDays: l.includedDays, storedRatio: 1, commitmentTiers: [] };

  return { vms: buildDoVms(pages, region, dc), storage, egress, k8s, lb, nat, db, cache: buildCache(pages, region), container, cdn, logs };
}
