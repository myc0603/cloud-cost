/**
 * 수집기 진입점 — 플랫폼별 수집을 오케스트레이션한다.
 * 실행: tsx collector/main.ts [all|gcp|aws|azure|oci|ncp|scp|nhn|kt|do|linode|vultr|hetzner] [--force]
 *   - gcp: GCP_API_KEY 환경변수 또는 .env 필요
 *   - vultr: VULTR_API_KEY 환경변수 또는 .env 필요 (없으면 vultr만 실패)
 *   - hetzner: HETZNER_API_TOKEN 환경변수 또는 .env 필요 (없으면 hetzner만 실패)
 *   - --force: 검증 실패를 무시하고 기록 (실제 대규모 가격 개편일 때만)
 * 산출: data/{provider}/{region}/vm.json · storage.json · egress.json · k8s.json · lb.json · nat.json · db.json · cache.json · container.json · cdn.json · logs.json + data/meta.json
 *
 * 흐름: 전부 수집 → 기존 스냅샷과 검증 → 기록. 수집이 실패했거나(응답 오류·응답 형식 변경)
 * 검증에 걸린 플랫폼은 그 플랫폼만 쓰지 않고(기존 데이터 유지) 나머지를 기록한 뒤
 * 실패 종료(exit 1) → CI가 실패하면 GitHub이 알림을 보낸다.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { REGIONS, REGION_CODES, offeredIn } from '../src/lib/regions';
import type { Meta, Provider, Region } from '../src/lib/schema';
import { collectAws } from './providers/aws';
import {
  collectAzureCache,
  collectAzureCdn,
  collectAzureContainer,
  collectAzureDb,
  collectAzureEgress,
  collectAzureK8s,
  collectAzureLb,
  collectAzureLogs,
  collectAzureNat,
  collectAzureStorage,
  collectAzureVm,
} from './providers/azure';
import {
  GCP_REGION,
  buildVmSkus,
  fetchCloudLoggingSkus,
  fetchCloudRunSkus,
  fetchCloudSqlSkus,
  fetchComputeSkus,
  fetchGcsSkus,
  fetchMemorystoreSkus,
  fetchGkeSkus,
  fetchNetworkingSkus,
  parseCloudCdn,
  parseCloudLogging,
  parseCloudRun,
  parseCloudSql,
  parseGcpEgress,
  parseGcpLb,
  parseGcpNat,
  parseGcpStorage,
  parseGkeCluster,
  parseMemorystore,
  parseCommitUnitPrices,
  parseUnitPrices,
} from './providers/gcp';
import { buildNcpSnapshot, fetchNcpPriceList, NCP_REGION } from './providers/ncp';
import { buildKtSnapshot, fetchKtDocs } from './providers/kt';
import { buildNhnSnapshot, fetchNhnContentIds, fetchNhnPages, NHN_REGION } from './providers/nhn';
import { buildDoSnapshot, fetchDoPages } from './providers/do';
import { buildLinodeSnapshot, fetchLinodeApi } from './providers/linode';
import { buildVultrSnapshot, fetchVultrApi } from './providers/vultr';
import { buildHetznerSnapshot, fetchHetznerApi } from './providers/hetzner';
import { buildOciSnapshot, fetchOciPriceList } from './providers/oci';
import { buildScpSnapshot, fetchScpPriceFiles } from './providers/scp';
import { validateSnapshot, type Snapshot } from './validate';

// 최소 .env 로더 (의존성 없이)
if (existsSync('.env')) {
  for (const line of readFileSync('.env', 'utf8').split('\n')) {
    const m = line.match(/^([A-Z_]+)=(.*)$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].trim();
  }
}

/** 플랫폼이 제공하는 리전만 수집 (미제공 리전은 데이터 파일이 없고 화면은 "이 리전 미제공") */
const regionsOf = (provider: Provider) => REGIONS.filter((r) => offeredIn(r, provider));

interface Job {
  provider: string;
  region: Region;
  snap: Snapshot;
  vmSamples: string[];
}

function readOldSnapshot(provider: string, region: Region): Snapshot | null {
  const dir = `data/${provider}/${region}`;
  if (!existsSync(`${dir}/vm.json`)) return null;
  const read = <T>(file: string, fallback: T): T =>
    existsSync(`${dir}/${file}`) ? JSON.parse(readFileSync(`${dir}/${file}`, 'utf8')) : fallback;
  return { vms: read('vm.json', []), storage: read('storage.json', []), egress: read('egress.json', null), k8s: read('k8s.json', null), lb: read('lb.json', null), nat: read('nat.json', null), db: read('db.json', null), cache: read('cache.json', null), container: read('container.json', null), cdn: read('cdn.json', null), logs: read('logs.json', null) };
}

function writeSnapshot({ provider, region, snap, vmSamples }: Job) {
  const dir = `data/${provider}/${region}`;
  mkdirSync(dir, { recursive: true });
  writeFileSync(`${dir}/vm.json`, JSON.stringify(snap.vms, null, 2) + '\n');
  writeFileSync(`${dir}/storage.json`, JSON.stringify(snap.storage, null, 2) + '\n');
  writeFileSync(`${dir}/egress.json`, JSON.stringify(snap.egress, null, 2) + '\n');
  writeFileSync(`${dir}/k8s.json`, JSON.stringify(snap.k8s, null, 2) + '\n');
  writeFileSync(`${dir}/lb.json`, JSON.stringify(snap.lb, null, 2) + '\n');
  writeFileSync(`${dir}/nat.json`, JSON.stringify(snap.nat, null, 2) + '\n');
  writeFileSync(`${dir}/db.json`, JSON.stringify(snap.db, null, 2) + '\n');
  writeFileSync(`${dir}/cache.json`, JSON.stringify(snap.cache, null, 2) + '\n');
  writeFileSync(`${dir}/container.json`, JSON.stringify(snap.container, null, 2) + '\n');
  writeFileSync(`${dir}/cdn.json`, JSON.stringify(snap.cdn, null, 2) + '\n');
  writeFileSync(`${dir}/logs.json`, JSON.stringify(snap.logs, null, 2) + '\n');

  console.log(`\n━━━ ${provider} / ${region} ━━━`);
  console.log(`VmSku ${snap.vms.length}건 · 스토리지 ${snap.storage.length}종 · egress ${snap.egress ? `구간 ${snap.egress.tiers.length}개(무료 ${snap.egress.freeGb}GB)` : '없음'} → ${dir}/`);
  for (const name of vmSamples) {
    const vm = snap.vms.find((v) => v.sku === name);
    if (vm) console.log(`  ${name.padEnd(16)} $${vm.pricePerHour}/h (${vm.vcpu}vCPU/${vm.ramGb}GB)`);
  }
  for (const s of snap.storage) console.log(`  ${s.kind.padEnd(16)} $${s.pricePerGbMonth}/GB·월`);
  console.log(`  ${'k8s-cluster'.padEnd(16)} ${snap.k8s ? `$${snap.k8s.clusterPerHour}/h` : '없음'}`);
  console.log(`  ${'lb'.padEnd(16)} ${snap.lb ? `$${snap.lb.perHour}/h + $${snap.lb.perGb}/GB` : '없음'}`);
  console.log(`  ${'nat'.padEnd(16)} ${snap.nat ? `$${snap.nat.hourly.usd}/h(${snap.nat.hourly.per}) + $${snap.nat.perGb}/GB` : '없음'}`);
  for (const e of ['mysql', 'postgres'] as const) {
    const p = snap.db?.engines[e];
    const compute = !p ? '' : p.custom ? `vCPU $${p.custom.vcpuPerHour}/h + RAM $${p.custom.ramGbPerHour}/GB·h` : `인스턴스 ${p.instances.length}종`;
    console.log(`  ${`db-${e}`.padEnd(16)} ${p ? `${compute} · 스토리지 $${p.storageGbMonth}/GB·월` : '없음'}`);
  }
  const c = snap.cache;
  console.log(`  ${'cache'.padEnd(16)} ${!c ? '없음' : c.gbTiers ? `${c.engine} GB 구간 ${c.gbTiers.length}개 (첫 구간 $${c.gbTiers[0].perGbHour}/GB·h)` : `${c.engine} 노드 ${c.nodes.length}종`}`);
  const x86 = snap.container?.rates.x86;
  const plans = snap.container?.plans;
  console.log(`  ${'container'.padEnd(16)} ${plans ? `플랜 ${plans.length}종` : x86 ? `vCPU $${x86.vcpuPerHour}/h + $${x86.gbPerHour}/GB·h${snap.container?.rates.arm ? ' (+ARM)' : ''}` : '없음'}`);
  const cdn = snap.cdn;
  const logs = snap.logs;
  console.log(`  ${'logs'.padEnd(16)} ${logs ? `수집 $${logs.ingestPerGb}/GB + 보관 $${logs.storagePerGbMonth}/GB·월(${logs.includedDays}일 포함)${logs.commitmentTiers.length ? ` · 약정 등급 ${logs.commitmentTiers.length}종` : ''}` : '없음'}`);
  console.log(`  ${'cdn'.padEnd(16)} ${cdn ? `첫 구간 $${cdn.gbTiers[0].price}/GB + 요청 $${cdn.requestTiers[0].price}/1만 건${cdn.monthlyBase ? ` + 월 $${cdn.monthlyBase}` : ''}${cdn.plans.length ? ` · 정액제 ${cdn.plans.length}종` : ''}` : '없음'}`);
}

/** 환율(USD→KRW) — 무료 API, 실패해도 수집을 막지 않는다 (기존 값 유지) */
async function fetchUsdKrw(): Promise<Meta['usdKrw']> {
  try {
    const res = await fetch('https://open.er-api.com/v6/latest/USD');
    const body = (await res.json()) as { rates?: { KRW?: number }; time_last_update_utc?: string };
    if (body.rates?.KRW) {
      return { rate: +body.rates.KRW.toFixed(2), at: new Date(body.time_last_update_utc ?? Date.now()).toISOString() };
    }
  } catch {
    // 무시 — 아래에서 기존 값 유지
  }
  console.warn('⚠ 환율 조회 실패 — 기존 값 유지');
  const old = existsSync('data/meta.json') ? (JSON.parse(readFileSync('data/meta.json', 'utf8')) as Meta) : null;
  return old?.usdKrw ?? null;
}

async function collectGcpJobs(): Promise<Job[]> {
  const apiKey = process.env.GCP_API_KEY;
  if (!apiKey) {
    console.error('GCP_API_KEY가 없습니다. .env에 GCP_API_KEY=<키>를 설정하세요.');
    process.exit(1);
  }
  console.log('[gcp] Compute Engine + Cloud Storage + GKE + Networking + Cloud SQL + Memorystore + Cloud Run + Cloud Logging SKU 수집 중... (수만 건, 수십 초 소요)');
  const [compute, gcs, gke, net, sql, redis, run, logging] = await Promise.all([
    fetchComputeSkus(apiKey),
    fetchGcsSkus(apiKey),
    fetchGkeSkus(apiKey),
    fetchNetworkingSkus(apiKey),
    fetchCloudSqlSkus(apiKey),
    fetchMemorystoreSkus(apiKey),
    fetchCloudRunSkus(apiKey),
    fetchCloudLoggingSkus(apiKey),
  ]);
  const total = compute.length + gcs.length + gke.length + net.length + sql.length + redis.length + run.length + logging.length;
  console.log(`[gcp] 원본 SKU ${total.toLocaleString()}건 수신`);

  return regionsOf('gcp').map((region) => {
    const gcpRegion = GCP_REGION[region];
    const { unitPrices, unmatched } = parseUnitPrices(compute, gcpRegion);
    if (unmatched.length > 0) console.log(`[gcp/${region}] 매핑 안 된 VM 단가 라벨 ${unmatched.length}종`);
    const commit = parseCommitUnitPrices(compute, gcpRegion);
    if (commit.unmatched.length > 0) console.log(`[gcp/${region}] 매핑 안 된 CUD 라벨 ${commit.unmatched.length}종`);
    return {
      provider: 'gcp',
      region,
      snap: {
        vms: buildVmSkus(unitPrices, region, commit.commitPrices),
        storage: parseGcpStorage(compute, gcs, gcpRegion, region),
        egress: parseGcpEgress(compute, gcpRegion, region),
        k8s: parseGkeCluster(gke, region),
        lb: parseGcpLb(net, gcpRegion, region),
        nat: parseGcpNat(net, region),
        db: parseCloudSql(sql, gcpRegion, region),
        cache: parseMemorystore(redis, gcpRegion, region),
        container: parseCloudRun(run, gcpRegion, region),
        cdn: parseCloudCdn(net, region),
        logs: parseCloudLogging(logging, gcpRegion, region),
      },
      vmSamples: ['e2-micro', 'e2-standard-2', 'n2-standard-4'],
    };
  });
}

async function collectAwsJobs(): Promise<Job[]> {
  const jobs: Job[] = [];
  for (const region of regionsOf('aws')) {
    console.log(`[aws/${region}] EC2 + Savings Plans + S3 + DataTransfer + EKS + ELB + RDS + ElastiCache + ECS(Fargate) + CloudFront + CloudWatch 오퍼 CSV 스트리밍 파싱 중... (수백 MB)`);
    jobs.push({ provider: 'aws', region, snap: await collectAws(region), vmSamples: ['t3.medium', 'm5.large', 'c5.xlarge'] });
  }
  return jobs;
}

async function collectAzureJobs(): Promise<Job[]> {
  const jobs: Job[] = [];
  for (const region of regionsOf('azure')) {
    console.log(`[azure/${region}] Retail Prices API 수집 중...`);
    const [vms, storage, egress, k8s, lb, nat, db, cache, container, cdn, logs] = await Promise.all([
      collectAzureVm(region),
      collectAzureStorage(region),
      collectAzureEgress(region),
      collectAzureK8s(region),
      collectAzureLb(region),
      collectAzureNat(region),
      collectAzureDb(region),
      collectAzureCache(region),
      collectAzureContainer(region),
      collectAzureCdn(region),
      collectAzureLogs(region),
    ]);
    jobs.push({ provider: 'azure', region, snap: { vms, storage, egress, k8s, lb, nat, db, cache, container, cdn, logs }, vmSamples: ['Standard_B2s', 'Standard_D2s_v5', 'Standard_F4s_v2'] });
  }
  return jobs;
}

/** DigitalOcean — 공식 요금 페이지의 가격 데이터(USD, 리전 무관) + 상품별 제공 데이터센터(availability JSON) */
async function collectDoJobs(): Promise<Job[]> {
  console.log('[do] 요금 페이지 9개 + availability JSON 수집 중...');
  const pages = await fetchDoPages();
  return regionsOf('do').map((region) => ({
    provider: 'do',
    region,
    snap: buildDoSnapshot(pages, region, REGION_CODES[region].do!),
    vmSamples: ['s-2vcpu-4gb', 'g-2vcpu-8gb', 'c-4'],
  }));
}

/** Akamai(Linode) — 공개 API(인증 없음) 한 벌로 전 리전. 리전 예외가만 리전별로 다르다 */
async function collectLinodeJobs(): Promise<Job[]> {
  console.log('[linode] 공개 API 8개 엔드포인트 수집 중...');
  const api = await fetchLinodeApi();
  return regionsOf('linode').map((region) => ({
    provider: 'linode',
    region,
    snap: buildLinodeSnapshot(api, region, REGION_CODES[region].linode!),
    vmSamples: ['g6-standard-2', 'g6-dedicated-2', 'g7-highmem-1'],
  }));
}

/** Vultr — 공식 API(VM은 공개, DB·스토리지 등급·트래픽 단가는 API 키) + 요금표 없는 상품은 요금 페이지 상수 */
async function collectVultrJobs(): Promise<Job[]> {
  console.log('[vultr] API 수집 중... (plans 공개 + databases·blocks·object-storage·bandwidth 키 필요)');
  const api = await fetchVultrApi(process.env.VULTR_API_KEY);
  return regionsOf('vultr').map((region) => ({
    provider: 'vultr',
    region,
    snap: buildVultrSnapshot(api, region, REGION_CODES[region].vultr!),
    vmSamples: ['vc2-2c-4gb', 'vhp-2c-4gb-amd', 'voc-g-2c-8gb-50s-amd'],
  }));
}

/** Hetzner — 공식 API(읽기 토큰) 한 벌로 전 위치. 가격은 계정 통화(USD) */
async function collectHetznerJobs(): Promise<Job[]> {
  console.log('[hetzner] API 수집 중... (pricing + server_types, 토큰 필요)');
  const api = await fetchHetznerApi(process.env.HETZNER_API_TOKEN);
  return regionsOf('hetzner').map((region) => ({
    provider: 'hetzner',
    region,
    snap: buildHetznerSnapshot(api, region, REGION_CODES[region].hetzner!),
    vmSamples: ['cpx22', 'cax11', 'ccx13'],
  }));
}

async function collectOciJobs(): Promise<Job[]> {
  console.log('[oci] 가격 목록 API 수집 중...');
  const items = await fetchOciPriceList();
  console.log(`[oci] 품목 ${items.length.toLocaleString()}건 수신 — 리전 무관 단일가, 트래픽만 지역별`);
  return regionsOf('oci').map((region) => ({
    provider: 'oci',
    region,
    snap: buildOciSnapshot(items, region),
    vmSamples: ['VM.Standard.E4.Flex.1OCPU.8GB', 'VM.Standard.E5.Flex.2OCPU.16GB', 'VM.Standard.A1.Flex.2OCPU.8GB'],
  }));
}

/** NCP는 원화 요금이라 수집 시점 환율로 USD 환산 (화면은 같은 환율로 되돌린다) */
async function collectNcpJobs(usdKrw: Meta['usdKrw']): Promise<Job[]> {
  if (!usdKrw) throw new Error('환율이 없어 NCP 원화 요금을 환산할 수 없음');
  const jobs: Job[] = [];
  for (const region of regionsOf('ncp')) {
    console.log(`[ncp/${region}] 요금 계산기 API 수집 중... (원화 → USD, $1 = ₩${usdKrw.rate})`);
    const list = await fetchNcpPriceList(NCP_REGION[region]);
    jobs.push({ provider: 'ncp', region, snap: buildNcpSnapshot(list, region, usdKrw.rate), vmSamples: ['STAND.C002.M008.G003', 'HICPU.C004.M008.G003', 'HIMEM.C002.M016.G003'] });
  }
  return jobs;
}

/** 삼성 SCP — 요금 페이지의 정적 데이터 파일(원화) → 수집 시점 환율로 USD 환산 */
async function collectScpJobs(usdKrw: Meta['usdKrw']): Promise<Job[]> {
  if (!usdKrw) throw new Error('환율이 없어 SCP 원화 요금을 환산할 수 없음');
  console.log(`[scp] 요금 데이터 파일 수집 중... (원화 → USD, $1 = ₩${usdKrw.rate})`);
  const files = await fetchScpPriceFiles();
  return regionsOf('scp').map((region) => ({
    provider: 'scp',
    region,
    snap: buildScpSnapshot(files, region, usdKrw.rate),
    vmSamples: ['s3v2m8', 's3v4m16', 'h3v24m96'],
  }));
}

/** NHN Cloud — 요금 페이지의 서비스별 요금표 HTML(원화) → 수집 시점 환율로 USD 환산 */
async function collectNhnJobs(usdKrw: Meta['usdKrw']): Promise<Job[]> {
  if (!usdKrw) throw new Error('환율이 없어 NHN 원화 요금을 환산할 수 없음');
  const ids = await fetchNhnContentIds();
  const jobs: Job[] = [];
  for (const region of regionsOf('nhn')) {
    console.log(`[nhn/${region}] 요금표 HTML 수집 중... (원화 → USD, $1 = ₩${usdKrw.rate})`);
    const pages = await fetchNhnPages(ids, NHN_REGION[region]);
    jobs.push({ provider: 'nhn', region, snap: buildNhnSnapshot(pages, region, usdKrw.rate), vmSamples: ['m2.c2m4', 'c2.c4m4', 'r2.c2m8'] });
  }
  return jobs;
}

/** KT Cloud — 상품 페이지 API의 요금 문서(HTML 표, 원화) → 수집 시점 환율로 USD. 서울(D1 플랫폼)만 */
async function collectKtJobs(usdKrw: Meta['usdKrw']): Promise<Job[]> {
  if (!usdKrw) throw new Error('환율이 없어 KT 원화 요금을 환산할 수 없음');
  console.log(`[kt] 상품 요금 문서 수집 중... (원화 → USD, $1 = ₩${usdKrw.rate})`);
  const docs = await fetchKtDocs();
  return regionsOf('kt').map((region) => ({ provider: 'kt', region, snap: buildKtSnapshot(docs, region, usdKrw.rate), vmSamples: ['d1.std.2c4g', 'd1.std.4c8g', 'd1.hm.2c8g'] }));
}

const args = process.argv.slice(2);
const force = args.includes('--force');
const target = args.find((a) => !a.startsWith('--')) ?? 'all';
if (!['gcp', 'aws', 'azure', 'oci', 'ncp', 'scp', 'nhn', 'kt', 'do', 'linode', 'vultr', 'hetzner', 'all'].includes(target)) {
  console.error(`알 수 없는 대상: ${target} (all | gcp | aws | azure | oci | ncp | scp | nhn | kt | do | linode | vultr | hetzner)`);
  process.exit(1);
}

// 1) 수집 (메모리) — 환율을 먼저 받는다 (원화 플랫폼 환산 + meta.json 기록에 같은 값)
//    플랫폼 하나의 수집 실패(응답 오류·페이지 개편)는 그 플랫폼만 건너뛴다 — 기존 데이터를 유지하고 나머지는 갱신,
//    끝에 실패로 종료해 CI 알림은 그대로 간다 (워크플로우의 커밋 단계는 always라 성공한 플랫폼 데이터는 커밋된다)
const usdKrw = await fetchUsdKrw();
const COLLECTORS: [name: string, run: () => Promise<Job[]>][] = [
  ['gcp', collectGcpJobs],
  ['aws', collectAwsJobs],
  ['azure', collectAzureJobs],
  ['oci', collectOciJobs],
  ['ncp', () => collectNcpJobs(usdKrw)],
  ['scp', () => collectScpJobs(usdKrw)],
  ['nhn', () => collectNhnJobs(usdKrw)],
  ['kt', () => collectKtJobs(usdKrw)],
  ['do', collectDoJobs],
  ['linode', collectLinodeJobs],
  ['vultr', collectVultrJobs],
  ['hetzner', collectHetznerJobs],
];
/** 오류 메시지 + cause — fetch의 "fetch failed"는 진짜 원인(ETIMEDOUT·ECONNRESET 등)이 cause에만 있다 */
function errorText(e: unknown): string {
  if (!(e instanceof Error)) return String(e);
  const c = e.cause;
  if (c === undefined) return e.message;
  const code = c instanceof Error && 'code' in c ? `${c.code} ` : '';
  return `${e.message} (원인: ${code}${c instanceof Error ? c.message : String(c)})`;
}

const jobs: Job[] = [];
const failed: string[] = [];
for (const [name, run] of COLLECTORS) {
  if (target !== name && target !== 'all') continue;
  try {
    jobs.push(...(await run()));
  } catch (e) {
    failed.push(name);
    console.error(`\n✖ ${name} 수집 실패 — 이 플랫폼은 기존 데이터를 유지합니다: ${errorText(e)}`);
  }
}

// 2) 검증 — 플랫폼 단위: 리전 하나라도 이상하면 그 플랫폼은 아무것도 쓰지 않는다 (나머지 플랫폼은 기록)
const invalid = new Set<string>();
for (const j of jobs) {
  const errors = validateSnapshot(`${j.provider}/${j.region}`, readOldSnapshot(j.provider, j.region), j.snap);
  if (errors.length === 0) continue;
  if (!invalid.has(j.provider)) console.error(`\n✖ ${j.provider} 검증 실패 — 수집기 버그 가능성. 이 플랫폼은 기존 데이터를 유지합니다.`);
  invalid.add(j.provider);
  for (const e of errors) console.error(`  - ${e}`);
}
if (invalid.size > 0) {
  if (force) console.warn('--force 지정됨 — 검증 실패를 무시하고 기록합니다.');
  else {
    console.error('실제 가격 개편이 맞다면 --force로 재실행하세요.');
    failed.push(...invalid);
  }
}

// 3) 기록
for (const job of jobs) if (force || !invalid.has(job.provider)) writeSnapshot(job);
const meta: Meta = { collectedAt: new Date().toISOString(), usdKrw };
writeFileSync('data/meta.json', JSON.stringify(meta, null, 2) + '\n');
console.log(`\nmeta.json 갱신 — 수집 시각 ${meta.collectedAt}, USD/KRW ${meta.usdKrw?.rate ?? '없음'}`);
if (failed.length > 0) {
  console.error(`\n✖ 수집 실패 플랫폼: ${failed.join(', ')} — 나머지는 기록했습니다.`);
  process.exit(1);
}
