# 설계 문서

> 기획: [PLANNING.md](./PLANNING.md) · 스택: Next.js 풀스택 + JSON 스냅샷(DB 없음) + GitHub Actions cron + Vercel

## 1. 시스템 전체 구성

```mermaid
flowchart LR
    subgraph CLOUD["클라우드 공식 가격 API"]
        AWS["AWS Price List"]
        AZ["Azure Retail Prices"]
        GCP["GCP Billing Catalog"]
    end

    subgraph GH["GitHub 레포 (이 레포 하나)"]
        CRON["Actions cron<br/>(일 1회)"] --> COL["collector/<br/>수집·정규화·검증"]
        COL -->|커밋| DATA["data/*.json<br/>정규화 요금 스냅샷"]
        SRC["src/<br/>Next.js 앱"]
    end

    subgraph VC["Vercel"]
        BUILD["next build"]
        CDN["CDN<br/>정적 페이지 + JSON"]
    end

    AWS --> COL
    AZ --> COL
    GCP --> COL
    DATA -->|push 트리거| BUILD
    SRC --> BUILD
    BUILD --> CDN
    CDN --> BR["브라우저<br/>견적 계산은 전부 클라이언트에서"]
```

핵심: **서버·DB 없음.** 데이터 갱신 = 봇 커밋 = 재배포. 가격 이력은 git 히스토리가 대신한다.

## 2. 데이터 갱신 흐름 (일 1회)

```mermaid
sequenceDiagram
    participant GA as GitHub Actions
    participant API as 3사 가격 API
    participant Repo as 레포 (data/)
    participant V as Vercel
    participant U as 브라우저

    GA->>API: 가격 조회 (3사 × 리전)
    API-->>GA: 원본 SKU 데이터
    GA->>GA: 정규화 → 공통 스키마
    GA->>GA: 검증 (전일 대비 급변·건수 급감 감지)
    alt 검증 실패한 플랫폼
        GA->>GA: 그 플랫폼만 기록 안 함 (기존 데이터 유지) + 잡 실패 알림
    end
    GA->>Repo: 통과한 플랫폼의 변경분 data/*.json 커밋 & push
    Repo->>V: push 웹훅
    V->>V: next build (JSON → 정적 페이지)
    V-->>U: CDN에서 최신 가격 서빙
```

- 검증은 갱신 조건이 아니라 **안전장치**다. 가격 ±30% 급변, SKU 건수 급감은 실제 가격 변동이 아니라 수집기 버그(API 응답 형식 변경, 페이지네이션 누락 등)일 확률이 높으므로, 오염된 데이터가 배포되기 전에 차단하고 어제 데이터를 유지한다.
- 실패는 **플랫폼 단위**로 격리한다. 한 플랫폼의 수집 실패·검증 실패가 다른 플랫폼 갱신을 막지 않는다 (2026-12: AWS 검증 실패 하나로 전 플랫폼이 6일간 멈춘 뒤 변경).
- 단가 하나를 고르는 곳은 필터에 걸린 후보가 **정확히 하나**여야 한다(`pickOne`). 가격이 다른 후보가 둘 이상이면 응답 형식이 바뀐 것으로 보고 그 플랫폼 수집을 실패시킨다 — 첫 행을 고르면 결과가 행 순서에 달리고, 급변 검증(±30%)에 안 걸리는 차이는 조용히 배포된다 (2026-12: AWS Multi-AZ gp3 SKU 추가).
- 알림 = 검증 실패 시 Actions 잡을 실패 처리 → **GitHub 기본 실패 알림(이메일)**. 성공 시엔 알림 없음(알림 피로 방지) — 정상 동작은 봇 커밋 히스토리와 사이트의 수집 시각 배지로 확인.

## 3. 레포 구조

```
cloud-cost/
├── .github/workflows/
│   └── collect.yml          # cron 워크플로우 (일 1회 + 수동 실행)
├── collector/               # 수집기 — Next.js와 독립 실행 (npm run collect)
│   ├── providers/
│   │   ├── aws.ts           # 원본 API → 공통 스키마
│   │   ├── azure.ts
│   │   ├── azure-vm-sizes.ts    # Azure 스펙 카탈로그 (API에 vCPU·RAM 없음)
│   │   ├── azure-db-sizes.ts    # Azure Database Flexible Server 사이즈 카탈로그 (같은 사정)
│   │   ├── azure-cache-sizes.ts # Azure Managed Redis SKU 용량 카탈로그 (같은 사정)
│   │   ├── gcp.ts           # VM은 패밀리별 vCPU·RAM 단가 → 머신 타입 카탈로그와 조합
│   │   ├── gcp-machine-types.ts # GCP 머신타입 카탈로그 (SKU는 코어·RAM 단가라 조합 필요)
│   │   ├── oci.ts           # 가격 목록 API 1회 → 전 리전(단일가). Flex 셰이프·DB·캐시는 대표 사이즈 격자로 펼침
│   │   ├── ncp.ts           # 요금 계산기 API(리전별, 원화) → 수집 시점 환율로 USD 환산
│   │   ├── scp.ts           # 요금 페이지 정적 데이터 파일(JS 모듈) → 배열 리터럴만 파싱(코드 실행 없음), 원화 → USD
│   │   ├── nhn.ts           # 서비스 → 콘텐츠 ID 조회 후 리전별 요금표 HTML 파싱(내용 패턴으로 읽음), 원화 → USD
│   │   └── kt.ts            # 상품 페이지 API의 요금 문서(편집기 HTML 표) 파싱, 원화 → USD
│   ├── validate.ts          # 급변·누락 감지
│   ├── pick.ts              # 단가 하나 고르기 — 후보가 여럿이면 실패 (pickOne)
│   └── main.ts
├── data/                    # 봇이 갱신하는 요금 스냅샷 (사람이 편집 금지)
│   ├── meta.json            # 수집 시각, USD/KRW 환율
│   └── {provider}/{region}/
│       ├── vm.json
│       ├── storage.json     # block-ssd + object-standard
│       ├── egress.json
│       ├── k8s.json         # 관리형 K8s 표준 클러스터 시간당 요금
│       ├── lb.json          # L7 로드밸런서 시간당 + 처리 GB당
│       ├── nat.json         # NAT 게이트웨이 시간당(게이트웨이당 또는 VM당) + 처리 GB당
│       ├── db.json          # 관리형 DB — 엔진별 인스턴스 목록(AWS·Azure) 또는 커스텀 단가(GCP) + 스토리지
│       ├── cache.json       # Redis 호환 캐시 — 노드 목록(AWS·Azure) 또는 GB 구간 단가(GCP)
│       ├── container.json   # 서버리스 컨테이너 — vCPU·GB 시간 단가(아키텍처별) + 약정
│       ├── cdn.json         # CDN — 전송·요청 구간 + 기본료·캐시 채움 + 정액 요금제(CloudFront)
│       └── logs.json        # 로그 수집 — 수집·보관 단가 + 포함 일수 + Commitment Tier(Azure)
├── messages/                # UI 문구 (en.json / ko.json) — next-intl
├── src/
│   ├── app/                 # 라우트 (§6)
│   ├── components/
│   ├── i18n/                # 로케일 라우팅 설정
│   ├── proxy.ts             # next-intl 미들웨어 (로케일 감지·리다이렉트)
│   └── lib/
│       ├── schema.ts        # 공통 타입 — collector와 웹이 공유 (§4)
│       ├── pricing.ts       # data/ 로더
│       ├── providers.ts     # 플랫폼 카탈로그 — 목록·표시 이름·대표 3사·구성 요소 미제공(NOT_OFFERED)
│       ├── regions.ts       # 리전 카탈로그 — 리전 목록 + 플랫폼별 리전 코드(null = 미제공), 수집기·화면 공용
│       └── estimator/       # 견적 엔진 — 순수 함수, UI 무관 (§5)
└── docs/
```

- **collector 실행 구조**: 워크플로우는 `npm run collect`(= `collector/main.ts`) 하나만 실행. main.ts가 환율을 먼저 받고 플랫폼 순서대로(GCP → AWS → Azure → OCI → NCP → SCP → NHN → KT, 플랫폼 하나의 수집 실패는 그 플랫폼만 건너뜀, 플랫폼 안에서는 API 요청 병렬) 수집 → validate(검증 실패도 그 플랫폼만 건너뜀) → `data/` 기록. 리전 목록은 `src/lib/regions.ts`. 커밋은 워크플로우의 다음 스텝. 로컬에서도 같은 명령으로 실행 가능(그냥 Node 스크립트).
- **모듈 관계**: `data/*.json` → `pricing.ts`(경로·타입을 아는 유일한 로더) → `estimator/`(순수 함수 계산) → `components/`(표시).
- **요금 데이터 전달**: 페이지에는 기본 리전(서울)만 넣고, 다른 리전은 빌드 시 정적 생성되는 `/pricing/{region}.json`(`app/pricing/[file]/route.ts`, 역시 `loadPricing`)을 고를 때 받는다(`use-region-pricing.ts`, 모듈 캐시). 전 리전을 페이지에 넣으면 리전 수만큼 첫 로딩이 커진다 — 2리전 기준 홈 gzip 91KB → 41KB.

### Next 앱 내부 (src/)

```
src/
├── app/                          # 파일 기반 라우팅 (폴더 = URL)
│   ├── [locale]/                 # 로케일 세그먼트 — en은 프리픽스 없음, ko는 /ko
│   │   ├── layout.tsx            # 공통 셸 (헤더/푸터, 메타데이터, 언어 스위처, 피드백)
│   │   ├── page.tsx              # `/` 시나리오 빌더
│   │   ├── instances/page.tsx    # `/instances` 비교표
│   │   └── methodology/          # `/methodology` 데이터 안내 (content.tsx = 로케일별 본문 JSX)
│   ├── pricing/[file]/route.ts   # `/pricing/{region}.json` — 리전별 요금 스냅샷 (빌드 시 정적 생성)
│   └── api/feedback/route.ts     # POST — 피드백 → GitHub 이슈 생성 + 알림 메일
├── components/
│   ├── scenario/
│   │   ├── ScenarioBuilder.tsx   # 'use client' — 시나리오 상태 + URL 동기화
│   │   ├── ResourceCard.tsx      # 리소스 카드 (공통 틀 + 타입별 입력 필드)
│   │   ├── NumberField.tsx
│   │   ├── EstimateResult.tsx    # 플랫폼별 견적 카드(대표 3사 → "다른 플랫폼") + 비용 분해 + 인스턴스 드롭다운
│   │   └── RegionCompare.tsx     # 리전별 비교표 (플랫폼 × 7리전, 접이식, 입력·결과 그리드 밖)
│   ├── instances/
│   │   └── InstanceTable.tsx     # 필터 가능한 단품 비교표
│   ├── DataFreshness.tsx         # 수집 시각 배지
│   ├── FeedbackWidget.tsx
│   └── LocaleSwitcher.tsx
└── lib/
    ├── schema.ts
    ├── pricing.ts
    ├── providers.ts              # 플랫폼 카탈로그
    ├── regions.ts                # 리전 카탈로그
    ├── use-region-pricing.ts     # 'use client' — 리전 요금 지연 로딩 훅 (고른 리전 / 비교용 전체 리전)
    ├── region-compare.ts         # 리전별 비교 — 리전마다 estimate() → 플랫폼 × 리전 표 + 최저가 리전
    ├── scenario-url.ts           # 시나리오·매칭 옵션·커스텀 선택 ↔ URL 코덱
    ├── display.ts                # 통화(USD/KRW)·기간(시간/일/주/월) 표시 변환
    ├── seo.ts                    # canonical·hreflang
    ├── templates.ts              # 시나리오 템플릿 (프리셋 구성도 = resources 배열)
    └── estimator/
        ├── index.ts              # 리소스 레지스트리(RESOURCES) + estimate() 진입점
        ├── types.ts              # 공통 타입 (Scenario·Resource·EstimateLine·ResourceDef)
        ├── vm.ts                 # VM — 매칭(최저가·후보·실패 이유) + URL 토큰
        ├── storage.ts            # 블록·오브젝트 스토리지
        ├── egress.ts             # 아웃바운드 트래픽 — 구간 요금
        ├── k8s.ts                # 관리형 K8s — 컨트롤 플레인 + 워커 노드(VM 매칭 재사용)
        ├── lb.ts                 # L7 로드밸런서 — 시간당 × 대수 + GB당 × 처리량
        ├── nat.ts                # NAT 게이트웨이 — GCP는 시나리오 VM 수 기준(32대/게이트웨이 상한)
        ├── db.ts                 # 관리형 DB — AWS·Azure 사이즈 목록 매칭 / GCP 커스텀 사이즈 계산 + 스토리지
        ├── cache.ts              # Redis 호환 캐시 — AWS·Azure 노드 매칭 / GCP GB 구간 단가
        ├── container.ts          # 서버리스 컨테이너 — 플랫폼별 허용 vCPU·메모리 조합으로 올림
        ├── cdn.ts                # CDN — 종량제 구간 계산 vs CloudFront 정액 요금제 중 싼 쪽
        ├── logs.ts               # 로그 수집 — 수집 + 포함 기간 넘는 보관, Azure Commitment Tier 비교
        └── estimator.test.ts     # 견적 정확성 = 테스트로 보장
```

- 기본은 서버 컴포넌트(빌드 시 HTML로 구움) — `/instances`, `/methodology`는 순수 SSG로 SEO 대응.
- `ScenarioBuilder`·`InstanceTable`은 `'use client'`: 기본 리전 요금표는 페이지에 들어 있고 다른 리전은 `/pricing/{region}.json`을 받아(§3 요금 데이터 전달), 입력 변경 시 브라우저에서 estimator 즉시 재실행 → 서버 왕복 없는 실시간 견적. 매일 재빌드되므로 페이지·JSON 속 요금표도 항상 최신.

## 4. 데이터 스키마 (`src/lib/schema.ts`)

> **SKU**(Stock Keeping Unit): 과금되는 상품 단위 하나. "서울 리전의 t3.medium, Linux, 온디맨드"가 SKU 1개다. 3사 가격 API가 모두 쓰는 표준 용어.

```ts
type Provider = 'aws' | 'azure' | 'gcp' | 'oci' | 'ncp' | 'scp' | 'nhn' | 'kt';
type Region = 'seoul' | 'tokyo' | 'singapore' | 'us-east' | 'us-west' | 'frankfurt' | 'london'; // 정규화 리전 키 (아래 매핑표)
type Arch = 'x86' | 'arm';                  // arm = Graviton(AWS)·Ampere(Azure/GCP)

/** VM — 가격은 USD, Linux 온디맨드, 시간당 */
interface VmSku {
  provider: Provider;
  region: Region;
  sku: string;              // "t3.medium" | "e2-medium" | "Standard_B2s"
  vcpu: number;
  ramGb: number;
  burstable: boolean;       // 매칭 시 포함/제외 옵션
  arch: Arch;               // 매칭 필터 + 표시 배지 (arch 도입 전 스냅샷은 로더가 x86로 백필)
  generation: string;       // 패밀리 키 (t3·m5·dsv5·e2·n2 …)
  pricePerHour: number;
  commit?: CommitPrices<number>; // 약정 시간당 (아래)
}

/** 약정가 — 기간별, 인스턴스 고정형·선결제 없음 기준 시간당 실효가. 키가 없으면 그 기간 약정 상품 없음 */
type Term = '1y' | '3y';
type CommitPrices<T> = Partial<Record<Term, T>>;

/** 스토리지 — GB·월 단가 */
interface StorageSku {
  provider: Provider;
  region: Region;
  kind: 'block-ssd'          // VM에 붙는 디스크 (EBS/Managed Disk/PD) — v1은 범용 SSD 고정
      | 'object-standard';   // S3류 오브젝트 스토리지 (S3/Blob/GCS) — v1은 표준 티어만
  pricePerGbMonth: number;
}

/** egress = 클라우드 밖(인터넷)으로 나가는 데이터 전송. 들어오는 건(ingress) 3사 모두 무료, 나가는 것만 GB당 과금 */
interface EgressTier {
  provider: Provider;
  region: Region;
  freeGb: number;           // 월 무료 구간
  tiers: { upToGb: number | null; pricePerGb: number }[];  // null = 무제한
}

/** 관리형 K8s 컨트롤 플레인 — 표준(SLA 포함) 티어. EKS 기본 / AKS Standard / GKE Regional */
interface K8sClusterPrice {
  provider: Provider;
  region: Region;
  clusterPerHour: number;
}

/** L7 로드밸런서 — LCU·CU(공식 정의상 시간당 1GB)를 GB당 단가로 환산 */
interface LbPrice {
  provider: Provider;
  region: Region;
  perHour: number;
  perGb: number;
}

/** NAT 게이트웨이 — GCP Cloud NAT만 시간당 요금이 VM 1대당 (maxVms대 상한) */
interface NatPrice {
  provider: Provider;
  region: Region;
  hourly: { per: 'gateway'; usd: number } | { per: 'vm'; usd: number; maxVms: number };
  perGb: number;
}

/** 관리형 DB — 엔진별. instances(AWS RDS 클래스·Azure SKU) 또는 custom(GCP vCPU·RAM 단가) */
type DbEngine = 'mysql' | 'postgres';
interface DbInstance { sku: string; vcpu: number; ramGb: number; burstable: boolean; perHour: number; haPerHour: number | null;
  commit?: CommitPrices<{ perHour: number; haPerHour: number | null }> }
interface DbRateSet { vcpuPerHour: number; ramGbPerHour: number; haVcpuPerHour: number; haRamGbPerHour: number }
interface DbEnginePricing {
  instances: DbInstance[];
  custom: (DbRateSet & { commit?: CommitPrices<DbRateSet> }) | null;
  storageGbMonth: number;
  haStorageGbMonth: number;
}
interface DbPrice { provider: Provider; region: Region; engines: Record<DbEngine, DbEnginePricing | null> }

/** Redis 호환 캐시 — nodes(AWS Valkey 노드·Azure Managed Redis SKU) 또는 gbTiers(GCP, 용량이 속한 구간 단가 × 용량 전체) */
interface CacheNode { sku: string; memoryGb: number; burstable: boolean; perHour: number; haPerHour: number;
  commit?: CommitPrices<{ perHour: number; haPerHour: number }> }
interface CacheGbTier { upToGb: number | null; perGbHour: number; haPerGbHour: number;
  commit?: CommitPrices<{ perGbHour: number; haPerGbHour: number }> } // GCP M1(5GB 미만)은 약정 없음
interface CachePrice { provider: Provider; region: Region; engine: string; nodes: CacheNode[]; gbTiers: CacheGbTier[] | null }

/** 서버리스 컨테이너 — Fargate / Container Apps / Cloud Run 상시 실행 vCPU·GB 시간 단가 (ARM은 Fargate만). 허용 사이즈 규칙은 estimator/container.ts */
interface ContainerRate { vcpuPerHour: number; gbPerHour: number }
interface ContainerPrice { provider: Provider; region: Region; rates: Partial<Record<Arch, ContainerRate & { commit?: CommitPrices<ContainerRate> }>> }

/** CDN — 시청자 방향 GB 구간·요청(1만 건) 구간·월 기본료·캐시 채움 GB당·정액 요금제(CloudFront) */
interface PriceTier { upTo: number | null; price: number }
interface CdnPlan { name: string; monthlyUsd: number; maxGb: number; maxRequests: number }
interface CdnPrice { provider: Provider; region: Region; gbTiers: PriceTier[]; requestTiers: PriceTier[]; monthlyBase: number; fillPerGb: number; plans: CdnPlan[] }

/** 로그 수집 — 수집 GB당 + 보관 GB·월(포함 일수 이후, AWS는 압축 배율) + Azure Commitment Tier */
interface LogPrice { provider: Provider; region: Region; ingestPerGb: number; storagePerGbMonth: number; includedDays: number; storedRatio: number; commitmentTiers: { gbPerDay: number; perDay: number }[] }

/** data/meta.json */
interface Meta {
  collectedAt: string;      // ISO 8601
  usdKrw: { rate: number; at: string } | null;  // 환율 조회 실패 시 null
}
```

**리전 매핑표** (출처: `src/lib/regions.ts`, null = 미제공)

| 정규화 키 | AWS | Azure | GCP | OCI | NCP | SCP | NHN | KT |
|---|---|---|---|---|---|---|---|---|
| `seoul` | ap-northeast-2 | koreacentral | asia-northeast3 | ap-seoul-1 | KR | KR_WEST | KR1 | DX-M1 |
| `tokyo` | ap-northeast-1 | japaneast | asia-northeast1 | ap-tokyo-1 | JPN | — | JP1 | — |
| `singapore` | ap-southeast-1 | southeastasia | asia-southeast1 | ap-singapore-1 | SGN | — | — | — |
| `us-east` | us-east-1 | eastus | us-east1 | us-ashburn-1 | — | — | — | — |
| `us-west` | us-west-2 | westus2 | us-west1 | us-sanjose-1 | — | — | — | — |
| `frankfurt` | eu-central-1 | germanywestcentral | europe-west3 | eu-frankfurt-1 | — | — | — | — |
| `london` | eu-west-2 | uksouth | europe-west2 | uk-london-1 | — | — | — | — |

## 5. 견적 엔진 (`src/lib/estimator/`)

```mermaid
flowchart TD
    S["시나리오 (URL로 인코딩 → 공유 가능)<br/>VM 2vCPU/4GB ×2 · 블록 100GB<br/>오브젝트 500GB · egress 1TB"] --> E{"리소스 타입별 계산<br/>(×3사 각각)"}
    E -->|VM| F["후보 필터<br/>vCPU·RAM 최소 만족<br/>+ 버스트·아키텍처 옵션"] --> M["최저가 인스턴스 선택<br/>(사용자가 다른 후보로 변경 가능)<br/>선택 결과를 반드시 노출"]
    E -->|스토리지| G["용량 × GB·월 단가"]
    E -->|egress| T["무료 구간 차감 →<br/>구간별 누적 계산"]
    M --> SUM["월 총액 + 항목별 분해"]
    G --> SUM
    T --> SUM
    SUM --> OUT["AWS $x · Azure $y · GCP $z<br/>최저가 강조 + KRW 환산"]
```

- 순수 함수로 작성 (`estimate(scenario, pricing, matchOptions, overrides) → ProviderEstimate[]`) — 테스트가 곧 검증 수단
- **시나리오 = 리소스 카드 목록** (`resources: Resource[]`, 카드 순서 그대로). 리소스 타입마다 `ResourceDef`(기본값 · URL 토큰 인코딩/디코딩 · 견적 줄 계산)를 구현한 모듈 하나가 있고, `index.ts`의 `RESOURCES` 레지스트리에 등록한다. `estimate()`는 카드를 돌며 각 정의에 위임하고 합산만 한다
  - 새 리소스 추가 = 모듈 1개 + 레지스트리 1줄 + `Resource` 유니온 1줄 + `EstimateLine` 종류 + `ResourceCard` 입력 필드·`EstimateResult` 줄 + 문구(ko/en) + methodology 고지 + 스키마·수집기 3사·validate·로더 + 테스트 (약정이 있으면 `commit?: CommitPrices`)
  - 견적 줄마다 `resourceIndex`(만든 카드)가 붙는다 — 카드 하나가 여러 줄을 낼 수 있음 (예: K8s = 컨트롤 플레인 + 노드)
  - `singleton` 타입은 시나리오에 하나만: 트래픽은 구간 요금이 전체 전송량 기준이라 카드를 나누면 무료 구간이 중복 적용됨
  - 리소스 모듈은 `types.ts`만 import (`index.ts`를 import하면 순환 참조)
  - 다른 카드를 참조해야 하는 리소스는 `estimate` 컨텍스트의 `scenario`를 쓴다 (NAT: GCP 과금 VM 수 = VM 카드 대수 + K8s 노드 수)
- 구성 요소 미제공: `providers.ts`의 `NOT_OFFERED`(예: OCI CDN·NCP 컨테이너), 리전별 `NOT_OFFERED_IN`(NHN 도쿄 NKS·NAT 등), DB 요금은 있는데 엔진만 없는 경우(NHN 도쿄 PostgreSQL)나 리소스 모듈의 옵션 한도(OCI 로그 보관 180일, NCP 로그 요금제 용량)면 `not-offered` 줄(`limit`에 이유).
- 로그 요금제가 여러 개면(`LogPrice.alternatives`, NCP Standard·Premium) 한도(`maxRetentionDays`·`maxGbPerDay`·`maxStoredGb`) 안에서 가장 싼 쪽. 총액은 미제공 줄을 뺀 합계(`partial: true`), `cheapestTotal()`은 `partial`이 아닌 플랫폼끼리만 비교
- 새 플랫폼 추가 = `Provider` 유니온 + `providers.ts`(목록·라벨·`NOT_OFFERED`, 리전별이면 `NOT_OFFERED_IN`) + `regions.ts` 리전 코드 + 수집기(`collector/providers/*.ts` + main.ts `COLLECTORS` 한 줄 + `package.json` `collect:*`·테스트 목록) + 컴파일러가 알려주는 플랫폼별 맵(컨테이너 허용 조합 `MAX`, `EstimateResult` 상품명, 테스트 픽스처) + 문구(ko/en 플랫폼 나열·약정 안내)·methodology 섹션 + `docs/PLATFORMS.md`·§7 기준 행 + 테스트. 원화 가격이면 수집 시점 환율(`usdKrw`)로 USD 환산, 수집 실패는 COLLECTORS가 그 플랫폼만 건너뛴다
- 월 환산: 시간당 가격 × **730시간** 고정
- 매칭 옵션: 버스트 포함(기본 포함), 아키텍처 `both`(기본) / `x86` / `arm`, 약정 기간 `term`(생략 = 정가 / `1y` / `3y`). 현세대 한정은 수집 단계에서 걸러짐(엔진에 세대 필터 없음)
- 약정 기간이 있으면 VM·K8s 노드·DB·캐시 후보의 가격을 약정가로 바꿔(`priceAt`) 그 기준으로 최저가를 찾는다. 약정가 없는 후보는 정가로 남고 매칭 결과에 `committed: false` — 화면은 "약정가 없음" 배지. 매칭 결과의 `perHour`가 선택한 기준 가격(VM은 `pricePerHour`에 정가 보존)
- 커스텀 선택: 드롭다운 후보 = 조건 충족 SKU 중 사이즈(vCPU·RAM)별 최저가 1개. 고른 SKU가 조건에서 벗어나면 최저가로 self-heal (캐시). 선택은 카드 인덱스 기준으로 저장
  - VM·K8s 노드·DB는 고른 SKU가 목록에 있으면 같은 사이즈에 더 싼 게 있거나 버스트·아키텍처 조건 밖이어도 그대로 쓴다 (후보에 끼워 넣고 맨 앞 = 자동 최저가는 유지). 없는 SKU만 self-heal, 스펙이 바뀌면 화면이 선택을 지운다. DB는 값을 못 매기는 SKU(이중화 켰는데 이중화 미지원, 스토리지가 플랜 한도 초과)도 self-heal
  - VM 카드 "인스턴스 타입으로 채우기": 이 리전 8개 플랫폼 VM 이름(대소문자 무시, Azure `Standard_` 생략 허용 — 플랫폼 간 이름 안 겹침) → vCPU·RAM 채움(1 미만은 1로 올림) + 그 플랫폼 pick 고정. "지금 쓰는 타입 비용 vs 다른 플랫폼 같은 스펙 최저가" 비교용. Terraform 가져오기 대신 택한 가벼운 입력 경로 (2026-10-18)
  - DB 카드도 같은 입력(`findDbSku`): 현재 카드 엔진의 인스턴스 이름(대소문자 무시, Azure `Standard_` 생략 허용) → vCPU·RAM 채움 + pick 고정, 엔진·스토리지·이중화·개수는 유지. GCP Cloud SQL은 커스텀 사이즈라 이름 없음, KT(`2c4g` 등)는 이름이 스펙 표기와 같아 오해를 부르므로 검색·자동완성에서 제외(`DB_NAME_EXCLUDED`) (2026-12-31)
- 매칭 실패 시 이유(`noMatch`)를 함께 반환: `arch`(버스트·아키텍처 조건에 맞는 SKU가 리전에 없음) / `size`(조건 내 최대 vCPU·RAM 안내) — "견적 불가"가 버그로 보이지 않게
- 시나리오 상태는 URL 쿼리에 인코딩 → 저장 기능 없이 공유 가능. 예: `/?r=seoul&res=vm:2c4g:2,blk:100,obj:500,eg:1024&arch=x86&burst=0&term=1y&pick=aws:0:t3.large` — URL 자체가 시나리오 데이터라서 열면 같은 화면이 재구성됨. `res`는 카드 순서대로 `토큰:본문`(본문 형식은 리소스 모듈이 정함), `pick`의 숫자는 카드 인덱스 (`arch`·`burst`·`term`·`pick`은 기본값이면 생략). v0.3 이전 형식(`vm=`·`blk=` …)은 지원 안 함 — 열면 기본 시나리오
- 리전별 비교(`region-compare.ts`): 같은 시나리오를 리전만 바꿔 `estimate()`로 계산한 플랫폼 × 리전 표. 최저가 리전 = `partial`·`otherType`이 아니고 총액이 있는 리전 중 최저(동률이면 지금 리전). 표에서는 동률 리전을 전부 강조하고, 후보가 하나뿐이면 강조 안 함. 고정한 인스턴스(pick)가 그 리전에 없어 다른 SKU로 매칭된 칸은 `otherType`("다른 타입으로 계산") — 고정한 타입과 다른 인스턴스 값이라 최저가 후보에서도 뺀다(비싼 타입을 고정하면 그 타입이 없는 리전만 싸 보이는 착시). "최저가 리전" 보기(`r=any`) = 플랫폼마다 최저가 리전의 견적(전부 제공하는 리전이 없으면 일부 미제공 리전 중 최저, partial 그대로) — `decodeScenario`는 `any`를 모르는 리전으로 읽어 서울(기준 리전)이 되고, 보기 여부는 `decodeAnyRegion`이 따로 읽는다
- 통화·기간 전환은 엔진 밖 표시 계층(`display.ts`)에서 월 USD에 곱셈만 — 엔진 출력은 항상 월 USD

## 6. 라우트

| 경로 | 렌더링 | 내용 |
|---|---|---|
| `/` | SSG + 클라이언트 계산 | 시나리오 빌더 + 실시간 3사 견적 (핵심 화면) |
| `/instances` | SSG | 인스턴스 단품 비교표 — SEO 랜딩 |
| `/methodology` | SSG | 데이터 출처·수집 시각·계산 방식·한계 고지 |
| `/pricing/{region}.json` | 정적 생성 (route handler, `force-static`) | 리전별 요금 스냅샷 — 화면이 고른 리전만 받아온다. 경로에 점이 있어 로케일 미들웨어 제외 |
| `/api/feedback` | 서버리스 함수 (POST) | 피드백 폼 → GitHub 이슈 생성 + 알림 메일(Resend) (허니팟 스팸 방어). Vercel env `FEEDBACK_GITHUB_TOKEN`·`RESEND_API_KEY`·`FEEDBACK_EMAIL_TO` 필요 |
| `/sitemap.xml` · `/robots.txt` | 정적 생성 | 검색 엔진용 페이지 목록(페이지 × 언어 + hreflang, lastmod = 가격 수집 시각) · 크롤링 규칙(/api 제외). 기준 도메인은 www (`seo.ts` SITE_URL) |

- 페이지는 모두 영어가 기본(프리픽스 없음), 한국어는 `/ko` 프리픽스 (`/ko/instances` 등). hreflang·canonical은 `seo.ts`

## 7. 설계 결정 요약

| 결정 | 선택 | 이유 |
|---|---|---|
| 견적 계산 위치 | 클라이언트 | 요금표 몇 MB → 브라우저에서 즉시 재계산, 서버 불필요 |
| 리전 데이터 로딩 (2026-10-17) | 기본 리전만 페이지에 넣고 나머지는 정적 `/pricing/{region}.json` 지연 로딩. 리전 목록·플랫폼별 리전 코드는 `regions.ts` 한 곳(null = 미제공 → 수집 제외, 화면 "이 리전 미제공") | 리전 확대·플랫폼 추가 대비. 요청 시 서버 렌더링은 정적 사이트·CDN 캐시 장점을 잃어 기각 |
| 지원 리전 (2026-10-17) | 서울 · 도쿄 · 싱가포르 · 미국 동부(버지니아) · 미국 서부(오리건) · 프랑크푸르트 · 런던 — 3사 모두 제공하는 수요 큰 리전 | 영어 기본 사이트인데 2리전뿐이던 문제. 리전별 CDN 시청자 지역(CloudFront JP·AP·EU·US / Front Door Zone 1·2·6·8 / Cloud CDN Asia·Europe·North America)은 공식 가격표로 확인 |
| 리전별 비교 (2027-01-01) | ① 리전 선택 "최저가 리전 (플랫폼별)"(URL `r=any`, 기본은 서울 유지) ② 리전을 고르면 플랫폼 금액 밑 "최저 {리전} {금액}" ③ 입력·결과 아래 접이식 표(플랫폼 × 리전, 강조 기준 전환, 금액 누르면 그 리전으로). 일부 미제공·다른 타입으로 계산한 리전은 최저가 후보에서 제외. 첫 화면은 기본 리전만, 나머지 6개는 화면이 뜬 뒤 `/pricing/{region}.json`(같은 모듈 캐시) — "최저가 리전" 보기는 7개를 다 받은 뒤 계산, ②③은 받은 리전만 | 리전 JSON이 이미 있어 같은 구성의 리전 차이를 바로 보여줄 수 있음. 일부 미제공을 후보에 넣으면 빠진 만큼 싸 보이는 착시(구성 요소 미제공 행과 같은 원칙). 표를 sticky 결과 칸이 든 그리드 안에 두면 스크롤 때 덮여서 밖에 둠. 통화·기간은 표도 따라가야 해서 `ScenarioBuilder`가 가짐 |
| 데이터 저장 | git 커밋되는 JSON | DB 오버엔지니어링 회피 + 이력 공짜 |
| 갱신 전략 | 커밋 → 재빌드 (ISR 불사용) | 일 1회 갱신이면 충분, 파이프라인 단순 |
| 수집기 언어 | TypeScript (웹과 동일) | `schema.ts` 타입 공유로 수집↔웹 스키마 불일치 원천 차단 |
| 시나리오 공유 | URL 인코딩 | 계정/DB 없이 공유 가능, v3에서 단축 URL 추가 여지 |
| VM 범위 | x86 + ARM, 기본은 둘 다 통틀어 최저가 (2026-07-20, 이전 결정 "x86만" 대체) | ARM이 대개 더 싸서 빼면 실제 최저가를 놓침. 앱 호환성 문제는 아키텍처 토글(둘 다/x86/ARM) + ARM 배지·안내로 사용자에게 맡김 |
| 버스트 인스턴스 | 기본 포함, 체크박스로 제외 (끄면 URL에 `burst=0`) | 기획 §10-1 미결정 사항을 구현으로 확정 |
| 국제화 | 영어 기본(`/`) + 한국어(`/ko`), next-intl `as-needed` | 언어 스위처는 일반 `<a>` — `Link` 프리페치가 `/`→`/ko` 리다이렉트를 캐시해 전환이 깨지는 문제 회피 |
| 피드백 창구 | 폼 → `/api/feedback` → 원본 레포 GitHub 이슈 + 운영자 메일(Resend) | DB 없는 구조 유지. 레포가 public이라 제출자 이메일은 메일에만. 메일이 실패해도 이슈가 만들어졌으면 성공 |
| 블록 스토리지 지표 | 범용 SSD: gp3 / Balanced PD / **Premium SSD v2** | Azure 관리 디스크는 고정 크기 과금이라 per-GB 모델과 불일치 → 유일한 per-GB 디스크인 SSD v2 사용 |
| egress 지표 | 3사 모두 **인터넷 라우팅** 기준 | GCP Premium 티어는 목적지별 SKU라 단일 가격이 없음 → GCP Standard 티어 / Azure Routing Preference: Internet / AWS 기본으로 통일 |
| K8s 컨트롤 플레인 지표 (2026-10-11) | **표준(SLA 포함) 티어**: EKS 기본 / AKS Standard / GKE Regional (수집 시점 3사 모두 $0.10/h) | 운영 서비스 기준 + 기존 "프리티어 미반영" 원칙. AKS Free 티어·GKE 월 크레딧은 고지만. 연장 지원·Provisioned·AKS Automatic·GKE Autopilot(파드 단위 과금)은 제외 |
| 로드밸런서 지표 (2026-10-11) | **L7(HTTP)**: AWS ALB / Azure Application Gateway Standard v2 / GCP 리전 외부 애플리케이션 LB. 입력 = 대수 + 월 처리 GB | 3사 모두 "시간당 고정 + 처리량" 구조로 정리됨. LCU·CU는 공식 정의상 시간당 1GB라 GB당 단가로 환산 — 연결 수·규칙 평가 차원은 미반영(연결이 아주 많으면 과소 추정). GCP는 인/아웃 처리량을 각각 과금하므로 총 처리 GB × 단가. L4(NLB 등)는 범위 밖 |
| NAT 지표 (2026-10-11) | 게이트웨이 시간당 + 처리 GB당. GCP Cloud NAT는 VM당 시간 요금이라 **시나리오의 VM 대수 + K8s 노드 수**를 과금 VM으로 자동 산정(게이트웨이당 32대 상한, 문서값) | 입력 중복 없이 구성도대로 계산. NAT 처리비는 인터넷 egress 요금과 별개로 더해짐(실제 청구와 동일). 공인 IP 시간 요금(3사 $0.004~0.005/h)은 LB·NAT·VM 공통이라 제외 |
| 관리형 DB 지표 (2026-10-11) | AWS RDS / Azure Database Flexible Server / GCP Cloud SQL Enterprise, MySQL·PostgreSQL. 스펙 만족 최저가(AWS·Azure 사이즈 목록, GCP 커스텀 사이즈 계산). 이중화 = 대기 포함 단가(≈2배) | Aurora(I/O 과금 등 구조 상이)·Enterprise Plus(상위 등급)·Single Server(단종)·공유 코어(SLA 없음) 제외. 엔진별 가격이 AWS·Azure에서 달라 엔진 단위 저장. 아키텍처 토글 미적용(관리형이라 ARM 호환성 무관), 버스트 옵션은 적용. Azure 버스트는 HA 미지원(문서) → HA 시 후보 제외. GCP 사이즈 규칙(vCPU 1·짝수 ≤96, RAM 0.9~6.5GB/vCPU·256MB 단위·최소 3.75GB)은 문서값 상수. 백업·추가 IOPS 제외 |
| 캐시 지표 (2026-10-12) | Redis 호환: **AWS ElastiCache Valkey** / **Azure Managed Redis** / GCP Memorystore for Redis(인스턴스형). 입력 = 메모리 GB · 이중화 · 개수 | AWS는 Redis OSS보다 20% 싼 기본 엔진 Valkey(Redis 호환). Azure Cache for Redis(C0~C6)는 2028-09-30 퇴역 공지 → 대체재인 Managed Redis. Azure 이중화 = API 미터(노드 1개) × 2는 가격 페이지의 1노드/2노드 열 구조로 **추론**(숫자 직접 대조 불가) — methodology 고지. GCP는 용량이 속한 구간 단가가 용량 전체에 적용(누적 아님), 1~300GB. Memcached·노드형 Memorystore(클러스터 전제) 제외. Azure B0 용량은 문서가 엇갈려 0.5GB, 235GB까지만 수록 |
| K8s 노드 버스트 (2026-10-17) | 워커 노드는 버스트 옵션과 무관하게 **항상 버스트 제외** | 파드를 몰아넣어 꾸준히 쓰는 노드엔 CPU 크레딧 방식이 안 맞음. GCP는 4c16g급 버스트가 없어 AWS·Azure만 버스트가 뽑히던 불공정도 해소. 작은 개발 클러스터용 허용 요구가 오면 카드별 옵션으로 확장 |
| 약정 할인 (2026-10-17) | 요금 기준 토글(정가 / 1년 / 3년, URL `term=1y\|3y`). 3사 **인스턴스 고정형 + 선결제 없음**: AWS EC2 Instance SP(VM)·RDS/ElastiCache Standard RI / Azure 예약(VM·DB vCore·Managed Redis) / GCP 리소스 기반 CUD(VM), Cloud SQL·Memorystore는 지출 기반 CUD 문서 할인율(25·52% / 20·40%, M1 제외). 적용 범위 = VM·K8s 노드·DB·캐시 컴퓨트, 나머지는 정가 | 3사가 서로 대응되고 할인 폭이 가장 큰 상품끼리 비교. 유연형(Compute SP·Azure SP)은 할인 폭이 작아 미사용. AWS VM은 RI 대신 SP 파일 — 요율이 같고 8세대 등 RI 없는 신형까지 덮음. 선결제 없음이 없는 상품(RDS 3년 일부)은 부분 선결제 ÷ 기간 시간을 더해 환산. 약정가 기준으로 최저가 재매칭, 약정가 없는 SKU(Azure B·Fsv2, GCP T2A 등)는 정가 + "약정가 없음" 배지. Azure DB·Redis 이중화 약정 = 2배(대기 vCore·노드까지 예약 가정) |
| 서버리스 컨테이너 지표 (2026-10-17) | AWS **ECS Fargate** / Azure **Container Apps**(Consumption, 활성 요금) / GCP **Cloud Run**(인스턴스 기반 과금 = CPU 상시 할당). 입력 = 컨테이너당 vCPU(0.25~16 선택) · 메모리 GB · 컨테이너 수, 24시간 실행 | 시장에서 실제로 비교되는 조합. Azure Container Instances는 Fargate와 단가가 같지만 오토스케일·인그레스·롤링 배포가 없어 운영용으론 덜 쓰여 제외. 허용 vCPU·메모리 조합(Fargate 표 / CA 1:2·최대 4 vCPU / Cloud Run 정수 vCPU·vCPU별 메모리 범위)은 문서값 상수, 요구 이상 최저가 조합으로 올림. Fargate만 인그레스 미포함(ALB 별도) — 고지. 유휴 할인·요청 요금·무료 사용량 제외. 약정: 고정형이 없어 각 사 유일한 약정(Compute SP / Azure SP / Cloud Run 유연 CUD 28·46% 문서값) |
| CDN 지표 (2026-10-17) | AWS **CloudFront** / Azure **Front Door Standard** / GCP **Cloud CDN**. 입력 = 월 전송 GB · 월 요청(백만 건), singleton. 시청자 = 리전과 같은 지역(서울 → CF AP·AFD Zone 8 Korea·GCP Asia, 미국 동부 → 북미). 종량제 = 기본료(AFD $35) + 전송 구간 + 요청 구간 + 캐시 채움(GCP, 적중률 90% 가정, 문서값). CloudFront는 한도 안 최저 정액 요금제(Free·Pro·Business·Premium, 문서값)와 종량제 중 싼 쪽 | CDN 경유 트래픽은 egress 카드와 별개(카드 안내) — AWS·Azure 오리진 → CDN 무료. 정액제는 소·중규모에서 종량제의 1/9 수준이라 미반영 시 오해 → 반영. 약정 없음(AWS만 Security Savings Bundle이 있어 불공정) → 정가. Cloud CDN의 L7 LB는 LB 카드로. Front Door 엣지 → 오리진 요청 바이트는 미미해 제외 |
| 로그 수집 지표 (2026-10-17) | 표준 등급: AWS **CloudWatch Logs Standard** / Azure **Log Analytics Analytics Logs** / GCP **Cloud Logging**. 입력 = 월 수집 GB · 보관 일수(30·90·180·365·730), singleton. 수집 GB당 + 정상 상태 누적량 중 포함 기간(Azure 31일·GCP 30일·AWS 0) 초과분 보관, AWS는 압축 0.15(문서값). Azure Commitment Tier(Azure Monitor 미터, 일 요금, 초과분 실효 단가)는 더 싸면 적용 | 저가 등급(IA·Basic·Auxiliary)은 쿼리 제한·별도 과금이라 조건이 달라 제외. 쿼리 요금·벤더 로그·무료분 제외. Azure가 3~6배 비싼 건 실제 요금 구조 |
| 플랫폼 추가 (2026-10-17) | OCI → NCP 순서로 추가, 이후 KT·NHN·삼성 SCP 등은 다시 논의. API가 없으면 공개 가격 페이지 크롤링도 허용. 조사표는 [PLATFORMS.md](PLATFORMS.md) | 3사 대안으로 가장 많이 비교되는 OCI로 구조를 먼저 검증하고, 다음으로 국내 사용자 가치가 큰 NCP |
| 구성 요소 미제공 (2026-10-17) | 해당 견적 줄은 "미제공"으로 표시하고 나머지 합계를 총액으로 보여줌. **최저가 표시는 구성 요소를 전부 제공하는 플랫폼 중에서만** | 총액을 숨기면 나머지 정보까지 잃음. 빠진 항목이 있는 플랫폼이 싸 보여 최저가로 뽑히는 오해 방지 |
| 플랫폼 배치 (2026-10-17) | 견적 카드는 AWS·Azure·GCP를 위에 고정하고, 추가 플랫폼은 그 아래 "다른 플랫폼" 구분선 밑에 배치 (`PRIMARY_PROVIDERS`) | 대표 3사와 나머지를 구분. 2~3개 추가까지 유지, 더 늘면 재검토 |
| 최저가 요약·플랫폼 선택 (2026-10-17) | 결과 맨 위에 최저가 요약 카드(누르면 그 플랫폼 상세 카드로 스크롤). "다른 플랫폼"은 체크박스로 표시/숨김, 대표 3사는 고정. 숨김은 URL `hide=oci,kt`에 저장하고 최저가 비교에서도 뺀다 | 플랫폼 8개로 늘어 한눈에 최저가를 찾기 어려워짐. 숨김이 최저가를 바꾸므로 공유 링크에 포함 |
| OCI 비교 기준 (2026-10-17) | 공개 가격 목록 API(인증 없음, partNumber로 단가 추출). VM = Flex 셰이프 E4·E5·Standard3·A1을 대표 격자(vCPU 1~128 × GB/vCPU 1·2·4·8·16)로 펼침, x86 1 OCPU = 2 vCPU·A1 1 vCPU. 블록 Balanced 10 VPU, 트래픽 10TB 무료(아시아 $0.025 / 북미·유럽 $0.0085), OKE Enhanced, Flexible LB(최소 10Mbps + 처리 GB → 평균 Mbps 환산), NAT 0원, MySQL HeatWave ECPU 셰이프(이중화 3배), PostgreSQL = E5 컴퓨트 + OCPU 요금(이중화 컴퓨트 2배), OCI Cache 노드(10GB 이하/초과 단가, 이중화 2배), Container Instances = E4·A1 요금, Logging 수집 무료·보관 최대 180일. CDN 미제공. 약정 없음 → 정가 + "약정가 없음" | 리전 무관 단일가라 리전별 파일은 트래픽만 다름. E6·A2·A4는 리전 가용성 미확인으로 제외. 버스트 셰이프(기준 사용률 할인)는 CPU 크레딧 방식과 구조가 달라 미수록 — methodology 고지. NAT 0원 근거 = 과금 품목 전체 목록에 NAT 없음(문서 언급 없음). Container Instances는 오토스케일·인그레스가 없지만 OCI의 유일한 서버리스 컨테이너라 사용(고지) |
| NCP 비교 기준 (2026-10-17) | 공식 요금 계산기가 쓰는 요금 API `ncloud.com/api-usage/charge/price/{리전 번호}`(인증 없음, 미문서화 — 막히면 공식 List Price API + Access Key로 전환). 리전 서울·도쿄·싱가포르(API 번호 1·8·7, 서버 요금으로 대조 확정). 원화 → 수집 시점 환율로 USD(같은 날 meta.json 환율과 같아 원화 표시는 NCP 금액 그대로). VM = 3세대 일반 서버(Standard·High CPU·High Memory·CPU, Intel·AMD), **월 요금 ÷ 730**. 블록 SSD 0.16원/GB·시간, 트래픽 20GB 무료, NKS 100원/h, 애플리케이션 LB Small + 처리 GB, NAT 56원/h + 60원/GB, Cloud DB MySQL·PostgreSQL(이중화 2대 2배, 데이터 스토리지 = 블록 SSD·이중화 2배 추정), Redis 노드(1.5~204.8GB, 이중화 2배), Global CDN, Cloud Log Analytics Standard/Premium 중 싼 쪽(한도 문서값). 컨테이너 미제공, 약정 없음 | 단가 단위가 상품마다 달라(원/시간·원/GB·원/GB·월) 리전별 요금 페이지와 대조해 확정. 2세대 VM은 디스크 50GB 묶음이라 제외, Micro(계정당 1대) 제외. 도쿄·싱가포르는 DB·캐시가 2세대만 있어 리전 최신 세대 사용. CDN+는 요금 페이지에 Deprecated 표시라 Global CDN. 미국 서부·독일은 VPC 서버 요금이 공개돼 있지 않아 미제공. 한 플랫폼만 수집하면 meta.json 환율이 바뀌어 NCP 원화 표시가 환율 차이만큼 어긋날 수 있음(매일 전체 수집에선 같은 값) |
| 삼성 SCP 비교 기준 (2026-10-17) | 요금 페이지가 import하는 정적 데이터 파일 `serviceportal/assets/js/data/price/{서비스}Price.js`(인증 없음) — 원격 코드는 실행하지 않고 리전·표·원화 배열만 파싱. 리전 서울(KR_WEST)만. 원화 → 수집 시점 환율로 USD(공개 USD 표는 고정 환율 약 1,150원이라 미사용). VM = 3세대 일반·대용량, 오픈소스 OS. **약정 = Planned Compute**(인스턴스 타입 1·3년 약정, 월 요금 ÷ 730) — VM·DB·캐시. 블록 SSD 120원/GB·월, 트래픽 20GB 무료, K8s Engine 클러스터 시간, LB 시간 + 인입 GB, NAT 시간만, MySQL·PostgreSQL 3세대(이중화 Active-Standby 2대 → 컴퓨트·스토리지 2배, 데이터 스토리지 = 블록 SSD 추정), CacheStore(서버 메모리 = 캐시 메모리), Global CDN(요청 요금 없음), ServiceWatch 로그(GB당, 보관 요금 미공개). 컨테이너 미제공 | Cost Savings(시간당 금액 약정)는 유연형이라 미사용 — 3사 원칙(고정형)과 맞춤. 단위는 요금 페이지 문구 파일(i18nPricing.js)로 확인. 트래픽·CDN 구간 경계는 데이터 파일에 숫자가 없어 문구값 상수 |
| NHN Cloud 비교 기준 (2026-10-17) | 요금 페이지가 서비스별로 불러오는 요금표 HTML `xcms-api/v1/contents/{id}?…pricingRegionCode=`(인증 없음). 콘텐츠 ID는 매번 `homepage/v2/services/hierarchy`·`content-maps`로 서비스 이름에서 찾는다. 표는 rowspan으로 칸이 밀려 위치가 아닌 내용 패턴(타입 `m2.c2m4`·`N원/시간`)으로 읽음. 리전 서울(KR1)·도쿄(JP1) — 리전 목록 API에 미국 없음. 원화 → 수집 시점 환율로 USD. VM = t2·m2·c2·r2·x1(u2는 로컬 스토리지 묶음이라 제외), 블록 SSD·오브젝트 Standard(10GB당 원/시간), 트래픽 1GB 무료, NKS 100원/h, 일반 LB 20원/h(처리 요금 없음), NAT 50원/h, RDS MySQL·PostgreSQL(HA 2배, 데이터 스토리지 SSD·HA 2배), EasyCache(HA 2배), NCS(초 단위, 요구 스펙 그대로, 최대 16vCPU·225GB), CDN 구간, Log Search Basic 30일/Premium 120일. 약정 없음. **도쿄 미제공**: NKS·NAT·EasyCache·NCS(`NOT_OFFERED_IN`), PostgreSQL(엔진 null → 미제공) | 요금표가 비어 있으면 그 리전 미제공. 리전별 미제공은 정적 목록(`NOT_OFFERED_IN`)으로 관리 — 수집기는 빈 요금표를 null로 두고, 화면 처리는 목록이 정한다. DB 엔진만 없는 경우를 미제공으로 바꾼 대신 3사 엔진 누락(수집 버그)은 validate의 DB 검사가 막는다. EasyCache 데이터 스토리지는 비율 미공개라 제외 |
| KT Cloud 비교 기준 (2026-10-17) | 상품 페이지 API(POST `api.cloud.kt.com/api/menu/ctgryProdList`·`/api/prod/prodDetail`, 인증 없음)의 요금 문서 = 편집기 HTML 표. 표 머리글·행 라벨 패턴으로 찾고 못 찾으면 실패. 서울만, **D1 플랫폼(DX-M1)** 기준(Managed KS·DBaaS가 D1). VM = 표준·High Memory, 월 요금 ÷ 730, 약정 = 온라인 VM 약정 할인율(1년 15%·3년 25%, VM·K8s 노드). 블록 = SSD DISK 140원/GB·월, 오브젝트 Standard 30원, 트래픽 = **서버당 무료량**(16GB 미만 512GB·이상 1TB, `EgressTier.perServerFree`, 시나리오 VM·노드 수로 합산) + 90/80/70원 구간, Managed KS 월 70,000원, LB 42원/h + 20원/GB, DBaaS MySQL·PostgreSQL(스토리지 = 데이터 + 백업 2배 = 3배, 이중화 PG 2대 + Monitor 1대 / MySQL 3노드(추정) + Router 2대), CDN Standard. NAT·캐시(오픈 베타)·로그·컨테이너 미제공 | G2(KOR-Seoul M2)와 D1은 다른 플랫폼이라 섞지 않음. 같은 페이지의 트래픽 예시 문장(1TB + 2TB)은 표(512GB/1TB)와 어긋나 표를 따름. 첫 조사 때 헤드리스 브라우저 요청이 많아 일시 차단 → 수집은 요청 8건만 |
| 해외 플랫폼 추가 (2026-12-14) | Hetzner → DigitalOcean → (Vultr·Akamai Linode). 해외 커뮤니티 홍보 전 최우선 | SO 개발자 설문 2026에서 대형 3사·Cloudflare 다음으로 많이 쓰는 VPS 계열(DO 9.6%·Hetzner 7.8%), Hetzner는 만족도 1위(63.6%). 해외 가격비교 사이트(getdeploying·VPSBenchmarks)에 빠짐없이 들어감. Vultr·Linode는 가격 API가 공개라 다음 순서 |
| 공유 vCPU (2026-12-14) | Hetzner CX·CPX, DO Basic 같은 **공유 vCPU는 `burstable: true`**로 분류 — 기본 화면엔 포함, "버스트 제외"·K8s 노드에선 빠짐 | CPU 크레딧 방식은 아니지만 성능 보장이 없다는 점에서 t계열과 같은 처지. 일반으로 두면 K8s 노드에서 3사 전용 vCPU 노드와 조건이 안 맞음 |
| VM별 포함 트래픽 (2026-12-14) | 플랜마다 무료 전송량이 다른 플랫폼(Hetzner·DO)은 VM SKU에 포함량을 저장하고, 시나리오에서 **매칭된** VM·K8s 노드의 포함량 × 대수를 합쳐 egress 앞 구간을 무료로 둔다 | DO는 팀 단위로 합산(pool)하는 게 실제 과금. KT `perServerFree`(요구 RAM 기준 2단계)로는 플랜별 값을 표현할 수 없음 |
| 재고 표시 (2026-12-14, 2026-12-31 변경) | 공식 데이터에 "구매 가능 여부"가 있는 플랫폼(Hetzner)만 수집. **자동 매칭은 재고 있는 타입 중 최저가**, 스펙을 만족하는 타입이 전부 재고 없으면 그중 최저가로 대신 잡고 "재고 없음" 배지. 재고 없는 타입은 드롭다운 뒤쪽에 남기고(같은 사이즈에 더 싼 재고 있는 타입이 있으면 뺌), 사용자가 직접 고르면 그대로 쓰고 배지 | 처음(12-14)엔 견적 출렁임을 막으려고 매칭에서 빼지 않았는데, 실데이터에서 뉘른베르크 CX 4종이 전부 재고 없어 Hetzner 견적이 "못 사는 가격"으로 잡힘 — 비교 사이트에서 보는 숫자는 지금 실제로 낼 돈이어야 함(사용자 결정 2026-12-31). 출렁임은 재고 데이터가 있는 Hetzner에서만 생김. 공식 재고 데이터가 없는 플랫폼엔 표시하지 않음(추측 금지) |
| Hetzner 비교 기준 (2026-12-14, 2026-12-31 실응답으로 수정) | 공식 API `api.hetzner.cloud/v1/pricing`·`/v1/server_types`(읽기 토큰 `HETZNER_API_TOKEN`). **USD 그대로** — 가격은 계정 통화로 오고(우리 계정 USD, 2026-12-31 확인), Hetzner가 유로와 별도로 USD 가격표를 둔다(환율 환산 아님, EU 초과 트래픽 €1 ↔ $1.20). 리전 = 싱가포르 sin · 미국 동부 ash(버지니아) · 미국 서부 hil(오리건) · **프랑크푸르트 칸 = 뉘른베르크 nbg1**(화면에 도시명 표시). 서울·도쿄·런던 미제공. VM = CX·CPX(공유, 버스트)·CAX(ARM)·CCX(전용), **월 상한 요금 ÷ 730**. 포함 대상 = `server_types`의 그 위치 항목이 있고 `deprecation`이 없는 타입(가격표에만 남은 cx22~52, EU·싱가포르에서 단종된 cpx11~51은 빠지고 미국의 cpx11~51은 남음). 재고 = 같은 항목의 `available`(`VmSku.outOfStock`, 매칭은 위 "재고 표시" 행, `/v1/datacenters`는 2026-06 폐기). 트래픽 = 서버 타입·위치별 포함량(API 바이트 = 이진 단위라 GB = 2³⁰바이트, EU 20TB·미국·싱가포르 타입별) 합산 + 초과 TB당 ÷ 1024(EU·미국 $1.20, 싱가포르 $8.30). 블록 = Volume $0.0767/GB(위치 무관). 오브젝트 = **nbg1만**, API에 없어 콘솔 요금 안내 문구 상수(2026-12-31): 기본료 $0.0128/h·월 상한 $7.99, 시간당 1TB-hour 저장·1.5GB 트래픽 포함 → 한 달 1TB(1024GB, 이진 단위 **추정**)·1,095GB, 초과 저장 $0.0123/TB-hour(= $8.98/TB·월), 오브젝트 포함 트래픽은 계정 풀에 합산(실제로는 따로 계산하지만 초과 단가가 같은 $1.20). LB = LB11 월 상한 ÷ 730, 처리 요금 없음(LB 자체 포함 트래픽은 미반영 — 트래픽 카드 하나로 계산). 공인 IPv4($0.60/월)는 3사와 같이 제외. K8s·NAT·DB·캐시·컨테이너·CDN·로그 미제공(공식 상품 없음). 약정 없음 | 같은 독일이고 Hetzner 핵심 시장이 EU라 프랑크푸르트 칸에서 빼면 의미가 없어짐. 위치별 요금이 달라(HEL이 신형 CPX·CCX 약 15% 저렴, EU vs 미국·싱가포르) 매핑한 위치의 값만 사용. 단종 규칙을 API 표시에 맡겨서 미국 CPX에 단종 표시가 붙으면 자동으로 빠짐(그때 미국은 CCX만 남아 견적이 크게 오름) |
| DigitalOcean 비교 기준 (2026-12-14) | 공식 요금 페이지 9개(`digitalocean.com/pricing/*`, 인증 없음)가 쓰는 Next.js 페이지 데이터의 `{"data": …}` 가격 객체(코드 실행 없이 JSON만, 페이지당 정확히 1개가 아니면 실패). 로그(Insights)만 페이지 데이터가 없어 본문 문구에서 숫자. 리전별 제공 여부는 공식 `docs.digitalocean.com/facts/v1/availability.json` — 매핑한 데이터센터에서 필수 상품이 빠지면 실패(NOT_OFFERED_IN 검토 신호), v5 Droplet은 제공 데이터센터(현재 SFO3)에서만. 리전 = 싱가포르 SGP1 · 미국 동부 NYC3 · 미국 서부 SFO3 · 프랑크푸르트 FRA1 · 런던 LON1, 서울·도쿄 미제공. VM = Basic(공유, 버스트)·General Purpose·CPU/Memory-Optimized, 월 요금(672시간 상한) ÷ 730, ARM 없음. 트래픽 = 플랜 포함량 팀 합산 + $0.01/GB. 블록 $0.10/GB, 오브젝트 = Spaces $5(250GB+1TB 전송) + $0.02/GB, DOKS = **HA 컨트롤 플레인 $40/월** + Droplet 노드, LB $12/노드(처리 요금 없음), NAT $40/노드(100GB 포함)+$0.01/GB, DB MySQL·PG(스토리지 $0.215/GB, 이중화 = standby 노드), 캐시 = Valkey(최소 1GB 플랜은 이중화 미지원 → `haPerHour: null`), DB 스토리지는 **플랜 최소 디스크부터 과금**·최대치 초과 요구는 큰 플랜(`minStorageGb`·`maxStorageGb`, 페이지 표시가 $48 + 60GB × $0.215 = $60.90으로 확인), **컨테이너 = App Platform Dedicated**(`ContainerPrice.plans`), **CDN = Spaces CDN**(별도 요금 없음 → Spaces 포함 1TB 초과분 $0.01/GB, 요청 요금 0, 오브젝트 카드와 기본료 중복 없음), 로그 = Insights 수집 $0.50/GB·30일 초과 보관 $0.025/GB·월. 약정 없음(GPU만) | 가격 API(`/v2/sizes`)는 토큰이 필요하고 Droplet만 있어 미사용. 컨테이너는 vCPU 보장이 있는 Dedicated끼리 비교(Shared는 버스트와 같은 불공정). K8s는 기존 "SLA 있는 티어" 원칙. 모든 Droplet은 부트 디스크 포함 가격(묶이지 않은 대안이 없어 제외 원칙 미적용, methodology 고지). Spaces 버킷에서 나가는 트래픽도 egress 카드는 Droplet 합산분만 빼고 Spaces 포함 1TB는 반영 안 함(출처를 알 수 없어 보수적) |
| Akamai(Linode) 비교 기준 (2026-12-14) | 공개 API `api.linode.com/v4/{linode,lke,databases,nodebalancers,volumes,object-storage}/types`·`network-transfer/prices`·`regions`(인증 없음), 기본가 + 리전 예외가(`region_prices`). 리전 = 도쿄 jp-tyo-3 · 싱가포르 sg-sin-2 · 미국 동부 us-iad-2(워싱턴 DC) · 미국 서부 us-sea(시애틀) · 프랑크푸르트 de-fra-2 · 런던 gb-lon(오브젝트 스토리지까지 되는 신규 데이터센터), 서울 미제공. 매핑 리전의 기능(`capabilities`)이 빠지면 실패. VM = Shared(Nanode·Linode, 버스트)·Dedicated(G6·G7·G8)·High Memory(전용 CPU), 월 상한 ÷ 730, **G8은 상한·포함 트래픽 없음 → 시간 요금**. 트래픽 = 플랜 포함량 + **오브젝트 카드가 있으면 1TB**(공식: 오브젝트가 계정 풀에 1TB 추가, `StorageSku.includedEgressGb`) 합산 + 초과 $0.005/GB. 블록 $0.10, 오브젝트 $5(250GB 포함 — API에 없어 요금 페이지 문구 상수) + $0.02/GB, LKE **HA $60/월**, NodeBalancer $10(처리 요금 없음), DB MySQL·PG = **스토리지 플랜 디스크 포함**(0원, `maxStorageGb`)·**이중화 3노드**, 캐시 = 관리형 Valkey(노드 RAM = 캐시 용량 **추정**, 이중화 2노드). NAT·CDN·로그·컨테이너 미제공. 약정 없음 | API가 전 상품 가격을 인증 없이 줌 — akamai.com 요금 페이지는 봇 차단(403). DB 이중화는 API에 2노드 가격도 있지만 공식 HA 정의가 3노드 클러스터(OCI MySQL 3배 선례). 컨테이너: App Platform은 고객 LKE 위에서 돌아 별도 요금 없음, Functions는 FaaS |
| Vultr 비교 기준 (2026-12-14) | 공식 API `api.vultr.com/v2`: `plans`(공개) + `databases/plans`·`blocks/tiers`·`object-storage/tiers`·`account/bandwidth`(**API 키 `VULTR_API_KEY`** — OpenAPI 명세엔 블록·오브젝트 등급이 인증 없음으로 적혀 있지만 실제 401). LB·K8s·NAT·CDN은 API에 요금표가 없어 **요금 페이지 상수**(`VULTR_FLAT`, vultr.com/pricing은 봇 차단이라 사용자가 브라우저로 확인, 2026-12-14). 리전 = **7개 전부**(서울 icn·도쿄 nrt·싱가포르 sgp·미국 동부 ewr 뉴저지·미국 서부 sea·프랑크푸르트 fra·런던 lhr). VM = Cloud Compute(vc2·vhf·vhp, 공유 vCPU = 버스트 — 요금 페이지 "Burstable vCPU")·Optimized Cloud(voc)·VX1(전용, 시간 청구·부트 디스크 별도), 무료·IPv6 전용·GPU 제외, 월 청구 플랜은 월 ÷ 730. 트래픽 = 플랜 포함량 합산 + 초과 GB당(계정 무료 크레딧 2TB는 미반영). 블록 = **performance 등급**(3,200 IOPS, gp3급), 없는 서울·프랑크푸르트는 premium(1,500 IOPS). 오브젝트 = 리전 최저가 일반 등급(Archival 제외), 기본료에 1TB 저장 포함(요금 페이지), **서울·프랑크푸르트 미제공**(`NOT_OFFERED_IN`, 수집기가 어긋나면 실패). DB·Valkey = 1노드 플랜, 이중화 = 같은 사양 2노드 플랜, DB 스토리지 플랜 디스크 포함, Valkey 노드 RAM = 캐시 용량(추정). LB $10/월·NAT $0.03/h·**CDN $10/월**("Networking & Flat-rate Add-ons" 섹션이라 처리량 요금 없음, CDN 대역폭 요금은 미확인 고지), K8s 컨트롤 플레인 **무료**(공개 HA 티어 요금 없음). 로그·컨테이너 미제공, 약정 없음 | 7개 리전을 전부 커버하는 유일한 해외 플랫폼. 상수 4개는 가격 변경을 자동으로 못 따라감 — 요금 페이지 재확인 필요. 오브젝트 전송 1TB는 계정 풀 합산 근거가 없어 미반영(보수적) |
| 무료 사용량 원칙 (2026-10-17) | 계정당 상시 무료분은 **미반영**, 요금표에 내장된 트래픽 무료 구간과 배포별 정식 요금제(CloudFront Free)는 반영 | 무료분은 계정 전체에서 한 번 — 다른 서비스가 이미 쓰는 실제 계정에선 구성 하나만 빼면 과소 추정. methodology에 명시 |
