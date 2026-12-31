# 플랫폼 추가 후보 조사 (2026-10-17)

AWS·Azure·GCP 외 플랫폼을 넣기 위한 조사 기록. 결정은 [ARCHITECTURE §7](ARCHITECTURE.md#7-설계-결정-요약)에 있다.

**순서(합의)**: OCI → NCP → (KT·NHN·삼성 SCP 등 다시 논의).

**해외 플랫폼(2026-12-14 합의)**: Hetzner → DigitalOcean → Vultr·Akamai(Linode). 아래 Hetzner·DO 행은 2026-12-14 공식 페이지로 다시 확인했다.

## 1. 가격 데이터 수집 방법

수집기는 GitHub Actions(미국 러너)에서 매일 돈다. 그래서 "해외 IP에서, 사람 손 없이" 받을 수 있는지가 기준이다.

| 후보 | 방법 | 인증 | 비고 |
|---|---|---|---|
| OCI | 공개 API `apexapps.oracle.com/pls/apex/cetools/api/v1/products/?currencyCode=USD` | 없음 | 668개 품목. **리전 무관 단일가**(트래픽만 지역별) |
| Akamai(Linode) | **사용 중**: 공개 API `api.linode.com/v4/{linode,lke,databases,nodebalancers,volumes,object-storage}/types`·`network-transfer/prices`·`regions` | 없음 | 리전 예외가(`region_prices`)만 따로. Valkey도 `databases/types`에 있음. 오브젝트 포함 저장 용량만 요금 페이지(봇 차단) 문구 상수 |
| Vultr | **사용 중**: `api.vultr.com/v2/plans`(공개) + `databases/plans`·`blocks/tiers`·`object-storage/tiers`·`account/bandwidth`(키) + LB·K8s·NAT·CDN 요금 페이지 상수 | API 키 (`VULTR_API_KEY`) | 요금 페이지·API 문서는 Cloudflare 봇 차단(403). LB·K8s·NAT·CDN은 API에 요금표 없음 |
| Hetzner | `api.hetzner.cloud/v1/pricing` + `/v1/server_types` | 읽기 토큰 (인증 없이 401 확인) | 계정 통화(USD 확인, 2026-12-31). 서버 타입·위치별 월 상한·포함 트래픽·초과 단가, Volume·LB. 재고·단종은 server_types. **오브젝트 스토리지는 API에 없음**(콘솔 안내 문구) |
| DigitalOcean | **사용 중**: 공식 요금 페이지의 Next.js 페이지 데이터(`{"data": …}`) + `docs.digitalocean.com/facts/v1/availability.json`(리전별 제공) | 없음 | `/v2/sizes`는 토큰이 필요하고 Droplet만 있어 미사용. 로그(Insights)만 본문 문구. 요청 10건/일 |
| NCP | ① 공식: List Price API `billingapi.apigw.ntruss.com/billing/v1/product/getProductPriceList?regionCode=` ② **사용 중**: 요금 계산기 API `www.ncloud.com/api-usage/charge/price/{1 KR·7 SGN·8 JPN}` | ① Access/Secret 키 + HMAC 서명 ② 없음 | ②는 미문서화 내부 경로, 원화. 막히면 ①로 전환 |
| NHN Cloud | ① 공식: 프레임워크 API "종량제 서비스 가격 조회"(User Access Key) ② **사용 중**: 가격 페이지가 부르는 `www.nhncloud.com/xcms-api/v1/contents/{id}?languageCode=KO&countryCode=KR&templateContext={"isPricingPage":true,"tab":"pricing","pricingRegionCode":"KR1"}` | ② 없음 | ②는 서비스별 HTML 표 조각(예: m2.c2m4 93원/시간), 콘텐츠 ID는 `homepage/v2/content-maps`로 찾음. 리전 목록 API 기준 KR1·KR2·KR3·JP1(US1 없음). robots.txt 전체 허용 |
| 삼성 SCP | **사용 중**: 가격 페이지가 import하는 정적 JS `cloud.samsungsds.com/serviceportal/assets/js/data/price/{서비스}Price.js` | 없음 | `[리전][표][통화] = [[사이즈, vCPU, GB, 원/시간…]]` 배열 — 코드 실행 없이 배열 리터럴만 파싱. KRW·USD(USD는 고정 환율), 약정형(`*CostSavings`·`*PlannedCompute`) 별도 파일. 리전 데이터는 KR_WEST·KR_WEST_2·KR_SOUTH(US_WEST 데이터 없음) |
| KT Cloud | **사용 중**: 상품 페이지 API `api.cloud.kt.com/api/menu/ctgryProdList`(상품 ID) + `/api/prod/prodDetail`(요금 문서 HTML) — POST, 인증 없음 | 없음 | 요금 문서는 편집기로 쓴 HTML 표(상품마다 형식 다름). 첫 조사 때의 차단은 헤드리스 브라우저 요청 과다로 인한 일시 차단이었음(이후 정상). GitHub Actions(해외 IP)에서 막히면 그 플랫폼만 건너뜀 |

크롤링 공통 위험: 사이트 개편 시 수집 깨짐(validate가 잡아야 함), 내부 경로라 예고 없이 바뀜. 하루 1회·수십 요청 수준으로 제한.

## 2. 리전 (지원 7개 기준)

| 후보 | 서울 | 도쿄 | 싱가포르 | 미국 동부 | 미국 서부 | 프랑크푸르트 | 런던 |
|---|---|---|---|---|---|---|---|
| OCI | ✓ | ✓ | ✓ | ✓ Ashburn | ✓ San Jose | ✓ | ✓ |
| Vultr | ✓ icn | ✓ nrt | ✓ sgp | ✓ ewr(뉴저지) | ✓ sea | ✓ fra | ✓ lhr |
| Linode | ✗ | ✓ jp-tyo-3 | ✓ sg-sin-2 | ✓ us-iad-2 | ✓ us-sea | ✓ de-fra-2 | ✓ gb-lon |
| DigitalOcean | ✗ | ✗ | ✓ | ✓ | ✓ | ✓ | ✓ |
| NCP | ✓ | ✓ | ✓ | ✗ | ✗ | ✗ | ✗ |
| NHN | ✓ | ✓ | ✗ | ✗ | ✗ | ✗ | ✗ |
| 삼성 SCP | ✓ | ✗ | ✗ | ✗ | ✗ | ✗ | ✗ |
| KT | ✓ | ✗ | ✗ | ✗ | ✗ | ✗ | ✗ |
| Hetzner | ✗ | ✗ | ✓ sin | ✓ ash(애시번) | ✓ hil(힐스버러) | △ 뉘른베르크 nbg1 (팔켄슈타인·헬싱키도 있음) | ✗ |

NCP 미국 서부·독일·홍콩은 리전별 요금 페이지에 VPC 서버 요금표가 없어 미제공으로 봤다 (2026-10-17).

## 3. 구성 요소 커버리지 · 약정

| 후보 | 없는 구성 요소 | 약정 |
|---|---|---|
| OCI | CDN | 리소스별 약정 없음(계정 단위 크레딧뿐) |
| NCP | 서버리스 컨테이너 (Cloud Functions는 FaaS) | 공개 상품 없음 (요금 API의 약정 필드 비어 있음) |
| NHN | 서울은 없음. 도쿄는 NKS·NAT·EasyCache·NCS·PostgreSQL 요금표가 비어 있음 | 고객센터 문의(공개 약정 없음) |
| 삼성 SCP | 서버리스 컨테이너 (로그는 ServiceWatch, 보관 요금 미공개) | 있음 — Planned Compute(인스턴스 타입 고정)를 사용, Cost Savings(금액 약정)는 미사용 |
| DigitalOcean | 없음 — 2026-12-14 재확인: NAT Gateway($40/노드)·Insights 로그($0.50/GB)·Valkey·App Platform·Spaces CDN 있음 | 없음 (GPU만) |
| Vultr | 로그, 서버리스 컨테이너, 오브젝트(서울·프랑크푸르트) (2026-12-14 재확인: NAT Gateway·CDN 있음, 정액) | 없음 |
| Linode | NAT, CDN(셀프서브 없음), 로그, 컨테이너 (2026-12-14 재확인: 관리형 Valkey 캐시 생김) | 없음 |
| Hetzner | K8s, DB, 캐시, NAT, CDN, 로그, 컨테이너 (2026-12-14 재확인: 공식 상품 페이지 없음). 오브젝트는 EU만 | 없음 |

Vultr·Linode·DO는 VM 요금에 트래픽 무료량이 들어 있고 계정 단위로 합산(pool)된다 → egress 계산 방식을 따로 정해야 한다. → 결정: ARCHITECTURE §7 "VM별 포함 트래픽"(2026-12-14). Hetzner도 서버 타입·위치별 포함량이 있다.
