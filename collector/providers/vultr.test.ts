import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildVultrSnapshot, type VultrApi } from './vultr';

const plan = (id: string, type: string, vcpu: number, ramGb: number, monthly: number, hourly: number, bandwidth: number, extra: object = {}) => ({
  id,
  type,
  vcpu_count: vcpu,
  ram: ramGb * 1024,
  monthly_cost: monthly,
  hourly_cost: hourly,
  bandwidth,
  invoice_type: type === 'vx1' ? 'hourly' : 'monthly',
  gpu_brand: 'none',
  deploy_ondemand: true,
  locations: ['icn', 'nrt'],
  location_cost: {},
  ...extra,
});
const dbPlan = (id: string, type: string, nodes: number, monthly: number, engines: object, disk?: number) => ({
  id,
  type,
  vcpu_count: 2,
  ram: 4096,
  ...(disk !== undefined && { disk }),
  number_of_nodes: nodes,
  monthly_cost: monthly,
  supported_engines: engines,
  locations: ['ICN', 'NRT'],
});
const tier = (name: string, price: string, regions: string[]) => ({ name, price, locations: regions.map((region) => ({ region })) });
const objTier = (sales_name: string, price: number, disk: number, regions: string[]) => ({ sales_name, price, disk_gb_price: disk, locations: regions.map((region) => ({ region })) });

const fixture = (): VultrApi => ({
  plans: [
    plan('vc2-2c-4gb', 'vc2', 2, 4, 20, 0.03, 3072),
    plan('voc-g-2c-8gb-50s-amd', 'voc', 2, 8, 60, 0.082, 5120),
    plan('vx1-c-2c-4g', 'vx1', 2, 4, 29.2, 0.04, 5120),
    plan('vc2-1c-0.5gb-free', 'vc2', 1, 0.5, 0, 0, 0),
    plan('vc2-1c-0.5gb-v6', 'vc2', 1, 0.5, 2.5, 0.003, 512),
    plan('vcg-a16-6c-60g-16vram', 'vdm', 6, 60, 500, 0.7, 1000, { gpu_brand: 'NVIDIA' }),
    plan('vhp-2c-4gb-amd', 'vhp', 2, 4, 24, 0.036, 4096, { locations: ['nrt'] }),
  ],
  dbPlans: [
    dbPlan('startup-cc-2-80-4', 'vc2', 1, 60, { mysql: true, pg: true }, 80),
    dbPlan('business-cc-2-80-4', 'vc2', 2, 100, { mysql: true, pg: true }, 80),
    dbPlan('startup-occ-2-80-4', 'occ_gp', 1, 90, { mysql: true, pg: true }, 80),
    dbPlan('startup-valkey-2-4', 'vc2', 1, 30, { valkey: true }),
    dbPlan('business-valkey-2-4', 'vc2', 2, 60, { valkey: true }),
  ],
  blockTiers: [tier('performance', '0.0500', ['nrt']), tier('premium', '0.0360', ['icn', 'nrt'])],
  objectTiers: [objTier('Archival', 6, 0.018, ['nrt']), objTier('Standard', 18, 0.018, []), objTier('Performance', 50, 0.05, ['nrt'])],
  overagePerGb: 0.01,
});

test('Vultr VM: 월 청구는 월 ÷ 730, VX1은 시간 요금, Cloud Compute = 버스트, 무료·IPv6 전용·GPU·다른 리전 플랜 제외', () => {
  const s = buildVultrSnapshot(fixture(), 'seoul', 'icn');
  assert.deepEqual(s.vms.map((v) => [v.sku, v.pricePerHour, v.burstable, v.includedEgressGb]), [
    ['vc2-2c-4gb', 0.027397, true, 3072],
    ['voc-g-2c-8gb-50s-amd', 0.082192, false, 5120],
    ['vx1-c-2c-4g', 0.04, false, 5120],
  ]);
});

test('Vultr 스토리지: 블록은 performance, 없는 리전은 premium. 오브젝트는 리전에서 가장 싼 일반 등급(Archival 제외), 1TB 포함', () => {
  const tokyo = buildVultrSnapshot(fixture(), 'tokyo', 'nrt');
  assert.deepEqual(tokyo.storage, [
    { provider: 'vultr', region: 'tokyo', kind: 'block-ssd', pricePerGbMonth: 0.05 },
    { provider: 'vultr', region: 'tokyo', kind: 'object-standard', pricePerGbMonth: 0.05, monthlyBase: 50, includedGb: 1000 },
  ]);
  const seoul = buildVultrSnapshot(fixture(), 'seoul', 'icn'); // 서울은 NOT_OFFERED_IN에 오브젝트 미제공으로 등록돼 있다
  assert.deepEqual(seoul.storage, [{ provider: 'vultr', region: 'seoul', kind: 'block-ssd', pricePerGbMonth: 0.036 }]);
});

test('Vultr 오브젝트 제공 여부가 NOT_OFFERED_IN과 어긋나면 실패', () => {
  const api = fixture();
  api.objectTiers.push(objTier('Premium', 36, 0.036, ['icn']));
  assert.throws(() => buildVultrSnapshot(api, 'seoul', 'icn'), /NOT_OFFERED_IN/);
});

test('Vultr DB·캐시: 1노드 플랜 + 같은 사양 2노드 플랜이 이중화, 짝이 없으면 이중화 미지원, 스토리지는 플랜 디스크 포함', () => {
  const s = buildVultrSnapshot(fixture(), 'tokyo', 'nrt');
  assert.deepEqual(s.db!.engines.postgres!.instances, [
    { sku: 'startup-cc-2-80-4', vcpu: 2, ramGb: 4, burstable: true, perHour: 0.082192, haPerHour: 0.136986, maxStorageGb: 80 },
    { sku: 'startup-occ-2-80-4', vcpu: 2, ramGb: 4, burstable: false, perHour: 0.123288, haPerHour: null, maxStorageGb: 80 },
  ]);
  assert.equal(s.db!.engines.mysql!.storageGbMonth, 0);
  assert.deepEqual(s.cache!.nodes, [{ sku: 'startup-valkey-2-4', memoryGb: 4, burstable: true, perHour: 0.041096, haPerHour: 0.082192 }]);
});

test('Vultr 정액 상품(요금 페이지 상수): LB $10/월·NAT $0.03/h·CDN $10/월 처리 요금 없음, K8s 컨트롤 플레인 무료, 트래픽 합산', () => {
  const s = buildVultrSnapshot(fixture(), 'tokyo', 'nrt');
  assert.deepEqual(s.lb, { provider: 'vultr', region: 'tokyo', perHour: 0.013699, perGb: 0 });
  assert.deepEqual(s.nat, { provider: 'vultr', region: 'tokyo', hourly: { per: 'gateway', usd: 0.03 }, perGb: 0 });
  assert.equal(s.cdn!.monthlyBase, 10);
  assert.equal(s.k8s!.clusterPerHour, 0);
  assert.deepEqual(s.egress, { provider: 'vultr', region: 'tokyo', freeGb: 0, tiers: [{ upToGb: null, pricePerGb: 0.01 }], pooledFromVms: true });
});
