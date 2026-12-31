/**
 * 플랫폼 카탈로그 — 지원 플랫폼 목록·표시 이름·구성 요소 미제공 여부의 유일한 출처.
 * 플랫폼 추가 = Provider 유니온(schema.ts) + 여기 + regions.ts 리전 코드 + 수집기 + 상품명 맵(EstimateResult).
 */

import type { ResourceType } from './estimator/types';
import type { Provider, Region } from './schema';

/** 화면 표시 순서. 대표 3사(PRIMARY)가 위, 나머지는 아래에 구분해서 */
export const PROVIDERS: Provider[] = ['aws', 'azure', 'gcp', 'oci', 'do', 'linode', 'vultr', 'hetzner', 'ncp', 'scp', 'nhn', 'kt'];

/** 대표 플랫폼 — 결과 화면 위쪽 묶음 */
export const PRIMARY_PROVIDERS: Provider[] = ['aws', 'azure', 'gcp'];

export const PROVIDER_LABEL: Record<Provider, string> = { aws: 'AWS', azure: 'Azure', gcp: 'GCP', oci: 'OCI', ncp: 'NCP', scp: 'Samsung SCP', nhn: 'NHN Cloud', kt: 'KT Cloud', do: 'DigitalOcean', linode: 'Akamai (Linode)', vultr: 'Vultr', hetzner: 'Hetzner' };

/**
 * 플랫폼이 아예 제공하지 않는 구성 요소 — 견적 줄은 "미제공", 총액은 나머지 합계,
 * 최저가 비교에서는 빠진다 (구성 요소를 전부 제공하는 플랫폼끼리만 최저가를 가린다).
 * OCI CDN: 자체 CDN 상품 없음 (2026-10-17 가격 목록 확인)
 * NCP·SCP 서버리스 컨테이너: 상품 없음 — Cloud Functions는 함수형(FaaS)이라 다른 종류 (2026-10-17 요금 페이지 확인)
 * KT: NAT(VPC 요금 미공개)·캐시(DBaaS for Cache 오픈 베타 무료, 정식 요금 없음)·로그(Monitoring 요금 미공개)·서버리스 컨테이너(상품 없음) (2026-10-17)
 * Vultr: 로그(Audit Logs는 계정 활동 기록이라 다른 상품)·서버리스 컨테이너(서버리스 추론뿐) (2026-12-14)
 * Linode: NAT(상품 없음, 프록시 구성 가이드뿐)·CDN(셀프서브 요금 없음)·로그(상품 없음)·컨테이너(App Platform은 LKE 위에서 돌아 별도 요금 없음, Functions는 FaaS) (2026-12-14)
 * Hetzner: K8s·NAT·DB·캐시·컨테이너·CDN·로그 (공식 상품 없음, 2026-12-14 재확인)
 */
export const NOT_OFFERED: Record<Provider, ResourceType[]> = { aws: [], azure: [], gcp: [], oci: ['cdn'], ncp: ['container'], scp: ['container'], nhn: [], kt: ['nat', 'cache', 'logs', 'container'], do: [], linode: ['nat', 'cdn', 'logs', 'container'], vultr: ['logs', 'container'], hetzner: ['k8s', 'nat', 'db', 'cache', 'container', 'cdn', 'logs'] };

/**
 * 리전에 따라 제공하지 않는 구성 요소 — 그 리전에서만 미제공 (처리는 NOT_OFFERED와 같다).
 * NHN 도쿄(JP1): NKS·NAT Gateway·EasyCache·NCS 요금표가 비어 있음 (2026-10-17 요금 페이지 확인)
 * Vultr 서울·프랑크푸르트: 오브젝트 스토리지 등급의 제공 리전에 없음 (2026-12-14 object-storage/tiers — 수집기가 바뀌면 실패로 알린다)
 * Hetzner 싱가포르·미국: 오브젝트 스토리지는 EU 위치만 (2026-12-31 콘솔 확인)
 */
export const NOT_OFFERED_IN: Partial<Record<Provider, Partial<Record<Region, ResourceType[]>>>> = {
  nhn: { tokyo: ['k8s', 'nat', 'cache', 'container'] },
  vultr: { seoul: ['object'], frankfurt: ['object'] },
  hetzner: { singapore: ['object'], 'us-east': ['object'], 'us-west': ['object'] },
};

/** 이 플랫폼·리전에서 구성 요소를 제공하지 않는지 */
export const notOffered = (provider: Provider, region: Region, type: ResourceType): boolean =>
  NOT_OFFERED[provider].includes(type) || (NOT_OFFERED_IN[provider]?.[region]?.includes(type) ?? false);
