import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildLinodeSnapshot, type LinodeApi } from './linode';

const p = (monthly: number | null, hourly: number | null = null) => ({ monthly, hourly });
const t = (id: string, cls: string, vcpus: number, memGb: number, monthly: number | null, transfer: number, hourly: number | null = null, extra: object = {}) => ({
  id,
  class: cls,
  vcpus,
  memory: memGb * 1024,
  transfer,
  price: p(monthly, hourly),
  region_prices: [{ id: 'id-cgk', ...p(monthly && monthly * 1.2, hourly && hourly * 1.2) }],
  ...extra,
});
const engine = (prices: [number, number][]) => prices.map(([quantity, monthly]) => ({ quantity, price: p(monthly), region_prices: [] }));

const fixture = (capabilities = ['Linodes', 'Kubernetes', 'Managed Databases', 'NodeBalancers', 'Block Storage', 'Object Storage']): LinodeApi => ({
  'linode/types': [
    t('g6-standard-2', 'standard', 2, 4, 24, 4000),
    t('g6-dedicated-2', 'dedicated', 2, 4, 36, 4000),
    t('g7-highmem-1', 'highmem', 2, 24, 60, 5000),
    t('g8-dedicated-4-2', 'dedicated', 2, 4, null, 0, 0.07),
    t('g1-gpu-rtx6000-1', 'gpu', 8, 32, 1000, 16000),
  ],
  'lke/types': [{ id: 'lke-sa', price: p(0), region_prices: [] }, { id: 'lke-ha', price: p(60), region_prices: [] }],
  'databases/types': [
    { id: 'g6-standard-1', class: 'standard', vcpus: 1, memory: 2048, disk: 30720, engines: { mysql: engine([[1, 32], [3, 74]]), postgresql: engine([[1, 32], [3, 74]]) } },
    { id: 'g6-dedicated-2', class: 'dedicated', vcpus: 2, memory: 4096, disk: 59392, engines: { mysql: engine([[1, 68], [2, 143], [3, 206]]), postgresql: engine([[1, 68], [2, 143], [3, 206]]) } },
    { id: 'g7-dedicated-4-2', class: 'dedicated', vcpus: 2, memory: 4096, disk: 59392, engines: { valkey: engine([[1, 59], [2, 117], [3, 176]]) } },
  ],
  'nodebalancers/types': [{ id: 'nodebalancer', price: p(10), region_prices: [] }],
  'volumes/types': [{ id: 'volume', price: p(0.1), region_prices: [] }],
  'object-storage/types': [
    { id: 'objectstorage', price: p(5), region_prices: [], transfer: 1000 },
    { id: 'objectstorage-overage', price: p(null, 0.02), region_prices: [] },
  ],
  'network-transfer/prices': [{ id: 'network_transfer', price: p(null, 0.005), region_prices: [{ id: 'id-cgk', ...p(null, 0.015) }] }],
  regions: [{ id: 'jp-tyo-3', capabilities }],
});

test('Linode VM: 월 상한 ÷ 730, G8은 시간 요금·포함 트래픽 0, 공유 CPU만 버스트(High Memory는 전용), GPU 제외', () => {
  const s = buildLinodeSnapshot(fixture(), 'tokyo', 'jp-tyo-3');
  assert.deepEqual(s.vms.map((v) => [v.sku, v.pricePerHour, v.burstable, v.includedEgressGb]), [
    ['g6-standard-2', 0.032877, true, 4000],
    ['g6-dedicated-2', 0.049315, false, 4000],
    ['g7-highmem-1', 0.082192, false, 5000],
    ['g8-dedicated-4-2', 0.07, false, 0],
  ]);
});

test('Linode 리전 예외가: region_prices에 매핑 리전이 있으면 그 값', () => {
  const s = buildLinodeSnapshot({ ...fixture(), regions: [{ id: 'id-cgk', capabilities: fixture().regions[0].capabilities }] }, 'tokyo', 'id-cgk');
  assert.equal(s.vms[0].pricePerHour, +((24 * 1.2) / 730).toFixed(6));
  assert.equal(s.egress!.tiers[0].pricePerGb, 0.015);
});

test('Linode 스냅샷: 오브젝트 $5·250GB·트래픽 1TB, 트래픽 합산, LKE HA, NodeBalancer 처리 요금 0, NAT·CDN·로그·컨테이너 없음', () => {
  const s = buildLinodeSnapshot(fixture(), 'tokyo', 'jp-tyo-3');
  assert.deepEqual(s.storage[1], { provider: 'linode', region: 'tokyo', kind: 'object-standard', pricePerGbMonth: 0.02, monthlyBase: 5, includedGb: 250, includedEgressGb: 1000 });
  assert.deepEqual(s.egress, { provider: 'linode', region: 'tokyo', freeGb: 0, tiers: [{ upToGb: null, pricePerGb: 0.005 }], pooledFromVms: true });
  assert.equal(s.k8s!.clusterPerHour, 0.082192);
  assert.equal(s.lb!.perGb, 0);
  assert.deepEqual([s.nat, s.cdn, s.logs, s.container], [null, null, null, null]);
});

test('Linode DB·캐시: 스토리지는 플랜 디스크에 포함(0원·최대치), 이중화 DB = 3노드, 캐시 = 2노드', () => {
  const s = buildLinodeSnapshot(fixture(), 'tokyo', 'jp-tyo-3');
  const pg = s.db!.engines.postgres!;
  assert.deepEqual(pg.instances[1], { sku: 'g6-dedicated-2', vcpu: 2, ramGb: 4, burstable: false, perHour: 0.093151, haPerHour: 0.282192, maxStorageGb: 58 });
  assert.equal(pg.instances[0].burstable, true);
  assert.equal(pg.storageGbMonth, 0);
  assert.deepEqual(s.cache!.nodes, [{ sku: 'g7-dedicated-4-2', memoryGb: 4, burstable: false, perHour: 0.080822, haPerHour: 0.160274 }]);
});

test('Linode 리전 기능이 빠지면 실패 (NOT_OFFERED_IN 검토 신호)', () => {
  assert.throws(() => buildLinodeSnapshot(fixture(['Linodes']), 'tokyo', 'jp-tyo-3'), /Kubernetes/);
});
