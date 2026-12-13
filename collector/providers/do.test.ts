import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildDoSnapshot, pageData, parseInsightsLogs, type DoPages } from './do';

/** 페이지 데이터 조각을 RSC push 형식으로 감싼 HTML (실제 페이지처럼 JSON 문자열로 이스케이프) */
const rscHtml = (data: unknown) => `<script>self.__next_f.push([1,${JSON.stringify(`18:["$","$L2b",null,{"data":${JSON.stringify(data)}}]\n`)}])</script>`;

test('DO 페이지 데이터: RSC 조각에서 {"data": …} 객체를 꺼낸다, 0개·2개면 개편 의심으로 실패', () => {
  assert.deepEqual(pageData(rscHtml({ a: { b: '}{' } }), 'x'), { a: { b: '}{' } });
  assert.throws(() => pageData('<html></html>', 'x'), /0개/);
  assert.throws(() => pageData(rscHtml({ a: 1 }) + rscHtml({ b: 2 }), 'x'), /2개/);
});

test('DO Insights: 본문 문구에서 수집·보관 단가와 기본 보관 일수', () => {
  const html = 'Logs cost $0.50/GB after a monthly allowance. Kept past the default 30 days … $0.025/GB/month until it ages out.';
  assert.deepEqual(parseInsightsLogs(html), { ingestPerGb: 0.5, storagePerGbMonth: 0.025, includedDays: 30 });
  assert.throws(() => parseInsightsLogs('nothing'), /문구/);
});

const droplet = (slug: string, cpus: number, memory: number, monthly: number, transferQuota: number, hourly = 0) => ({ slug, cpus, memory, price: { monthly, hourly, transferQuota } });
const dbEntry = (slug: string, cpus: number, memory: number, monthly: number, standby: number[], disk: unknown = { min: 60, max: 120 }) => ({
  slug,
  cpus,
  memory,
  disk,
  standby,
  price: { primary: { monthly }, standby: { monthly } },
});

const ALL_DC = ['sgp1', 'nyc3', 'sfo3'];
const fixture = (v5In: string[] = []): DoPages => ({
  data: {
    droplets: {
      basic: { regular: [droplet('s-2vcpu-4gb', 2, 4, 24, 4000)] },
      generalPurpose: { regular: [droplet('g-2vcpu-8gb', 2, 8, 63, 4000)] },
      cpuOptimized: { regular: [] },
      memoryOptimized: { regular: [] },
      storageOptimized: { regular: [] },
      v5: [droplet('g5-2vcpu-8gb-50gb', 2, 8, 70.81, 4000, 0.09517), droplet('s5-2vcpu-4gb', 2, 4, 30, 4000, 0.04)],
      extras: { bandwidth: { transfer: 1, price: 0.01 } },
    },
    kubernetes: { kubernetes: { extras: { highAvailability: { price: { monthly: 40 } } } } },
    'load-balancers': { regional: { price: { monthly: 12 } } },
    'managed-databases': {
      mySQL: { standard: { basic: { regular: [dbEntry('2-4-80-dd', 2, 4, 48, [1, 2])] } } },
      postgreSQL: { standard: { basic: { regular: [dbEntry('1-1-8-dd', 1, 1, 13, [], { min: 10, max: 30 })] }, generalPurpose: { regular: [dbEntry('g-2-8', 2, 8, 107, [1])] } } },
      valkey: { standard: { basic: { regular: [dbEntry('2-4-80', 2, 4, 60, [1, 2], 60)] } } },
      extras: { storage: { mySQL: { standard: { price: { primary: { monthly: 0.215 }, standby: { monthly: 0.215 } } } }, postgreSQL: { standard: { price: { primary: { monthly: 0.215 }, standby: { monthly: 0.215 } } } } } },
    },
    'spaces-object-storage': { subscription: { price: { monthly: 5 } }, storage: { price: { price: 0.02, allowance: 250 } }, bandwidth: { price: { price: 0.01, allowance: 1024 } } },
    volumes: { price: { monthly: 0.1 } },
    'app-platform': { dedicated: [{ slug: 'apps-d-1vcpu-0.5gb', cpus: 1, memory: 0.5, price: { monthly: 29 } }] },
    'virtual-private-cloud': { dropletBandwidthOverage: '0.01', natGateway: { maxAmount: '40.00', bandwidth: '100' }, natGatewayBandwidth: { bandwidth: '0.01' } },
  },
  insightsHtml: '$0.50/GB after a monthly allowance … past the default 30 days … $0.025/GB/month until it ages out',
  availability: {
    ...Object.fromEntries(
      [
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
      ].map((id) => [id, ALL_DC]),
    ),
    'app-platform/dynamic': ['sgp', 'nyc', 'sfo'],
    'droplets/v5': v5In,
  },
});

test('DO 스냅샷: 월 요금 ÷ 730, Basic = 버스트, 포함 트래픽, v5는 제공 데이터센터에서만 시간 요금 그대로', () => {
  const s = buildDoSnapshot(fixture(['sfo3']), 'singapore', 'sgp1');
  assert.deepEqual(s.vms.map((v) => [v.sku, v.pricePerHour, v.burstable, v.includedEgressGb]), [
    ['s-2vcpu-4gb', 0.032877, true, 4000],
    ['g-2vcpu-8gb', 0.086301, false, 4000],
  ]);
  const west = buildDoSnapshot(fixture(['sfo3']), 'us-west', 'sfo3');
  assert.deepEqual(west.vms.slice(2).map((v) => [v.sku, v.pricePerHour, v.burstable, v.generation]), [
    ['g5-2vcpu-8gb-50gb', 0.09517, false, 'v5'],
    ['s5-2vcpu-4gb', 0.04, true, 'v5'],
  ]);
});

test('DO 스냅샷: 트래픽 합산·Spaces·NAT 포함량·HA 컨트롤 플레인·LB 처리 요금 0', () => {
  const s = buildDoSnapshot(fixture(), 'singapore', 'sgp1');
  assert.deepEqual(s.egress, { provider: 'do', region: 'singapore', freeGb: 0, tiers: [{ upToGb: null, pricePerGb: 0.01 }], pooledFromVms: true });
  assert.deepEqual(s.storage[1], { provider: 'do', region: 'singapore', kind: 'object-standard', pricePerGbMonth: 0.02, monthlyBase: 5, includedGb: 250 });
  assert.deepEqual(s.nat, { provider: 'do', region: 'singapore', hourly: { per: 'gateway', usd: 0.054795 }, perGb: 0.01, includedGbPerGateway: 100 });
  assert.equal(s.k8s!.clusterPerHour, 0.054795);
  assert.equal(s.lb!.perGb, 0);
  assert.deepEqual(s.cdn!.gbTiers, [{ upTo: 1024, price: 0 }, { upTo: null, price: 0.01 }]);
  assert.equal(s.cdn!.baseSharedWithObject, true);
});

test('DO 스냅샷: DB 이중화 = primary + standby, standby 없는 플랜은 이중화 미지원, 디스크 범위, 스토리지 이중화 2배', () => {
  const s = buildDoSnapshot(fixture(), 'singapore', 'sgp1');
  assert.deepEqual(s.db!.engines.mysql!.instances[0], { sku: '2-4-80-dd', vcpu: 2, ramGb: 4, burstable: true, perHour: 0.065753, haPerHour: 0.131507, minStorageGb: 60, maxStorageGb: 120 });
  const pg = s.db!.engines.postgres!;
  assert.equal(pg.instances[0].haPerHour, null);
  assert.equal(pg.instances[1].burstable, false);
  assert.equal(pg.haStorageGbMonth, 0.43);
  assert.deepEqual(s.cache!.nodes[0], { sku: '2-4-80', memoryGb: 4, burstable: true, perHour: 0.082192, haPerHour: 0.164384 });
  assert.deepEqual(s.container!.plans, [{ sku: 'apps-d-1vcpu-0.5gb', vcpu: 1, ramGb: 0.5, perHour: 0.039726 }]);
});

test('DO 스냅샷: 매핑한 데이터센터에서 상품이 빠지면 실패 (NOT_OFFERED_IN 검토 신호)', () => {
  const p = fixture();
  p.availability['vpc/nat-gateway'] = ['nyc3'];
  assert.throws(() => buildDoSnapshot(p, 'singapore', 'sgp1'), /vpc\/nat-gateway/);
});
