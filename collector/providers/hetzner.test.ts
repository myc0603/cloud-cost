import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildHetznerSnapshot, type HetznerApi } from './hetzner';

const TB = 2 ** 40;
const m = (x: number) => ({ net: String(x) });
const lp = (location: string, monthly: number, includedTb: number, perTb = 1.2) => ({
  location,
  price_hourly: m(monthly / 600), // 시간 요금 × 730 > 월 상한 — 월 상한을 써야 함
  price_monthly: m(monthly),
  included_traffic: includedTb * TB,
  price_per_tb_traffic: m(perTb),
});
const loc = (name: string, available = true, deprecated = false) => ({ name, available, deprecation: deprecated ? { announced: '2025-10-16T06:00:00Z' } : null });
const st = (name: string, cores: number, memory: number, cpu: 'shared' | 'dedicated', arch: 'x86' | 'arm', locations: ReturnType<typeof loc>[]) => ({
  name,
  cores,
  memory,
  cpu_type: cpu,
  architecture: arch,
  deprecation: null,
  locations,
});

const fixture = (currency = 'USD'): HetznerApi => ({
  pricing: {
    currency,
    volume: { price_per_gb_month: m(0.0767) },
    server_types: [
      { name: 'cpx11', prices: [lp('nbg1', 5.99, 20), lp('ash', 20.49, 1)] },
      { name: 'cpx22', prices: [lp('nbg1', 22.99, 20), lp('sin', 30.99, 1, 8.3)] },
      { name: 'cax11', prices: [lp('nbg1', 6.99, 20)] },
      { name: 'cx23', prices: [lp('nbg1', 6.49, 20)] },
      { name: 'ccx13', prices: [lp('nbg1', 50.49, 20), lp('ash', 50.99, 1), lp('sin', 63.49, 1, 8.3)] },
      { name: 'cx22', prices: [lp('nbg1', 5.49, 20)] }, // 가격표에만 남은 단종 타입
    ],
    load_balancer_types: [{ name: 'lb11', prices: [lp('nbg1', 7.89, 20), lp('ash', 7.89, 1), lp('sin', 7.89, 1, 8.3)] }],
  },
  serverTypes: [
    st('cpx11', 2, 2, 'shared', 'x86', [loc('nbg1', false, true), loc('ash')]),
    st('cpx22', 2, 4, 'shared', 'x86', [loc('nbg1'), loc('sin')]),
    st('cax11', 2, 4, 'shared', 'arm', [loc('nbg1')]),
    st('cx23', 2, 4, 'shared', 'x86', [loc('nbg1', false)]),
    st('ccx13', 2, 8, 'dedicated', 'x86', [loc('nbg1'), loc('ash'), loc('sin')]),
  ],
});

test('Hetzner VM: 월 상한 ÷ 730, 공유 vCPU만 버스트, CAX는 arm, 위치별 단종 제외·재고 없음 표시, 포함 트래픽 이진 GB', () => {
  const s = buildHetznerSnapshot(fixture(), 'frankfurt', 'nbg1');
  assert.deepEqual(
    s.vms.map((v) => [v.sku, v.pricePerHour, v.burstable, v.arch, v.generation, v.includedEgressGb, v.outOfStock]),
    [
      ['cpx22', 0.031493, true, 'x86', 'cpx2', 20480, undefined],
      ['cax11', 0.009575, true, 'arm', 'cax1', 20480, undefined],
      ['cx23', 0.008890, true, 'x86', 'cx3', 20480, true],
      ['ccx13', 0.069164, false, 'x86', 'ccx3', 20480, undefined],
    ],
  );
});

test('Hetzner VM: 미국은 EU에서 단종된 cpx11이 남는다', () => {
  const s = buildHetznerSnapshot(fixture(), 'us-east', 'ash');
  assert.deepEqual(s.vms.map((v) => [v.sku, v.includedEgressGb]), [['cpx11', 1024], ['ccx13', 1024]]);
});

test('Hetzner 트래픽·블록·LB·오브젝트: 초과 TB당 ÷ 1024 합산 방식, 오브젝트는 EU만', () => {
  const eu = buildHetznerSnapshot(fixture(), 'frankfurt', 'nbg1');
  assert.deepEqual(eu.egress, { provider: 'hetzner', region: 'frankfurt', freeGb: 0, tiers: [{ upToGb: null, pricePerGb: 1.2 / 1024 }], pooledFromVms: true });
  assert.deepEqual(eu.lb, { provider: 'hetzner', region: 'frankfurt', perHour: 0.010808, perGb: 0 });
  assert.deepEqual(eu.storage, [
    { provider: 'hetzner', region: 'frankfurt', kind: 'block-ssd', pricePerGbMonth: 0.0767 },
    { provider: 'hetzner', region: 'frankfurt', kind: 'object-standard', pricePerGbMonth: 0.008769, monthlyBase: 7.99, includedGb: 1024, includedEgressGb: 1095 },
  ]);
  const sin = buildHetznerSnapshot(fixture(), 'singapore', 'sin');
  assert.equal(sin.egress?.tiers[0].pricePerGb, 8.3 / 1024);
  assert.deepEqual(sin.storage.map((x) => x.kind), ['block-ssd']);
  assert.equal(sin.k8s, null);
});

test('Hetzner: 계정 통화가 USD가 아니면 실패', () => {
  assert.throws(() => buildHetznerSnapshot(fixture('EUR'), 'frankfurt', 'nbg1'), /EUR/);
});

test('Hetzner: 위치 안에서 초과 트래픽 단가가 다르면 실패', () => {
  const api = fixture();
  api.pricing.server_types[1].prices[0] = lp('nbg1', 22.99, 20, 1.0);
  assert.throws(() => buildHetznerSnapshot(api, 'frankfurt', 'nbg1'), /초과 트래픽 단가/);
});
