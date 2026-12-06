# howmuchcloud

**English** | [한국어](README.ko.md)

**Describe a workload, get the estimated monthly cost on AWS · Azure · GCP, plus OCI and four Korean clouds (NAVER Cloud, Samsung Cloud Platform, NHN Cloud, KT Cloud), side by side.**

🔗 **[howmuchcloud.com](https://www.howmuchcloud.com)**

<img src="docs/screenshot.png" alt="Estimate comparison screen" width="720">


## What it does

Enter a scenario like "2 web servers + 1 DB + 500GB storage + 1TB/month egress" and see the monthly cost on every platform on one screen. You only specify vCPU/RAM — for each platform, the cheapest instance that meets the spec is picked automatically.

- 12 resource types: VM · block/object storage · egress · Kubernetes · L7 load balancer · NAT · managed DB · Redis-compatible cache · serverless containers · CDN · log ingestion
- 7 regions (Seoul · Tokyo · Singapore · US East/West · Frankfurt · London), on-demand vs. 1- and 3-year commitments
- 8 platforms: the big three (AWS · Azure · GCP) + others (OCI · NCP · Samsung SCP · NHN Cloud · KT Cloud, toggleable). If a platform doesn't offer a component, it's marked "not offered", and the cheapest price is only compared among platforms that offer everything

Prices are **collected daily** from each provider's official pricing API (for Korean clouds without a public API, from the pricing data their official pricing pages use). No server, no database:

> Data update = bot commit = redeploy. Git history doubles as price history.

- A GitHub Actions cron runs [collector/](collector/) daily to collect, normalize and validate prices
- Results are committed to [data/](data/) as JSON snapshots → the push triggers a Vercel redeploy
- All estimates are computed client-side (static pages + JSON)

## Tech stack

Next.js 16 · React 19 · Tailwind CSS 4 · JSON snapshots (no DB) · GitHub Actions cron · Vercel

## Getting started

```bash
npm install
npm run dev        # http://localhost:3000
```

```bash
npm run collect    # collect prices for all platforms (GCP needs GCP_API_KEY in .env; per platform: npm run collect:oci etc.)
npm test           # estimator and collector tests
npm run typecheck
```

## Docs

- [howmuchcloud.com/methodology](https://www.howmuchcloud.com/methodology) — how estimates are calculated
- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) — system design, data update flow, schema (Korean)
- [docs/PLANNING.md](docs/PLANNING.md) — planning doc: problem, target users, roadmap (Korean)
