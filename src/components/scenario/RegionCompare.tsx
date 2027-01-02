'use client';

import { useState } from 'react';
import { useTranslations } from 'next-intl';
import { ChevronDown, Globe } from 'lucide-react';
import Collapse from '@/components/Collapse';
import { PROVIDER_LABEL, PROVIDERS } from '@/lib/providers';
import { bestRegion, comparableTotal, type RegionTable } from '@/lib/region-compare';
import { offeredIn, REGIONS } from '@/lib/regions';
import type { Provider, Region } from '@/lib/schema';

/** 최저가 강조 기준 — 플랫폼마다 제일 싼 리전(가로) / 리전마다 제일 싼 플랫폼(세로) */
type Mode = 'region' | 'provider';
const MODES: Mode[] = ['region', 'provider'];

/**
 * 리전별 비교표 — 같은 구성을 7개 리전에서 계산한 플랫폼(행) × 리전(열). 기본 접힘.
 * 입력·결과 그리드 밖에 둔다: 안에 두면 sticky 결과 칸이 스크롤 때 표를 덮는다
 */
export default function RegionCompare({
  table,
  region,
  hidden,
  money,
  unit,
  failed,
  onSelectRegion,
}: {
  table: RegionTable;
  /** 지금 보는 리전 — null = "최저가 리전" 보기 */
  region: Region | null;
  /** 화면에서 숨긴 플랫폼 — 행과 강조 비교에서 빠진다 */
  hidden: Provider[];
  /** 월 USD → 선택한 통화·기간 표시 */
  money: (monthlyUsd: number) => string;
  /** 기간 표시 (" /월" 등) */
  unit: string;
  /** 리전 요금을 일부 못 받음 */
  failed: boolean;
  onSelectRegion: (r: Region) => void;
}) {
  const t = useTranslations('regionCompare');
  const ts = useTranslations('scenario');
  const [open, setOpen] = useState(false);
  const [mode, setMode] = useState<Mode>('region');
  const providers = PROVIDERS.filter((p) => !hidden.includes(p));

  // 비교 후보가 둘 이상일 때만 강조 (서울 전용 플랫폼의 서울 칸 같은 "혼자 최저"는 의미 없음)
  const isBest = (p: Provider, r: Region) => {
    const total = comparableTotal(table[p][r]);
    if (total === null) return false;
    if (mode === 'region') {
      return REGIONS.filter((x) => comparableTotal(table[p][x]) !== null).length > 1 && bestRegion(table[p], region ?? undefined) === r;
    }
    const totals = providers.flatMap((x) => {
      const v = comparableTotal(table[x][r]);
      return v === null ? [] : [v];
    });
    return totals.length > 1 && total === Math.min(...totals);
  };

  return (
    <section className="min-w-0 rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900">
      <button type="button" onClick={() => setOpen(!open)} aria-expanded={open} className="flex w-full items-center gap-2 px-4 py-3 text-left">
        <Globe className="size-4 shrink-0 text-slate-500 dark:text-slate-400" aria-hidden />
        <span className="text-sm font-semibold">{t('title')}</span>
        <span className="hidden text-xs text-slate-500 dark:text-slate-400 sm:inline">{t('subtitle', { count: REGIONS.length, unit: unit.trim() })}</span>
        <ChevronDown className={`ml-auto size-4 shrink-0 text-slate-400 transition-transform ${open ? 'rotate-180' : ''}`} aria-hidden />
      </button>
      <Collapse open={open}>
        <div className="border-t border-slate-200 dark:border-slate-800">
          <div className="flex flex-wrap items-center gap-2 px-4 py-3 text-xs text-slate-500 dark:text-slate-400">
            <span>{t('highlight')}</span>
            <div role="group" aria-label={t('highlightLabel')} className="inline-flex rounded-md border border-slate-200 dark:border-slate-800 p-0.5">
              {MODES.map((m) => (
                <button
                  key={m}
                  type="button"
                  onClick={() => setMode(m)}
                  aria-pressed={mode === m}
                  className={`rounded px-2.5 py-1 font-medium ${mode === m ? 'bg-slate-900 dark:bg-slate-100 text-white dark:text-slate-900' : 'hover:text-slate-900 dark:hover:text-slate-100'}`}
                >
                  {t(`mode.${m}`)}
                </button>
              ))}
            </div>
            {failed && <span className="text-red-600 dark:text-red-400">{t('loadError')}</span>}
          </div>
          {/* 좁은 화면: 이름 칸·글자를 줄여 리전이 3개 이상 보이게 (나머지는 가로 스크롤) */}
          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-xs sm:text-sm">
              <thead>
                <tr className="border-y border-slate-200 dark:border-slate-800 text-[11px] text-slate-500 dark:text-slate-400 sm:text-xs">
                  <th scope="col" className="sticky left-0 z-10 bg-white dark:bg-slate-900 px-2 py-2 text-left font-medium sm:px-4">{t('provider')}</th>
                  {REGIONS.map((r) => {
                    const [name, city] = ts(`regionLabel.${r}`).split(' (');
                    const current = r === region;
                    return (
                      <th key={r} scope="col" className={`whitespace-nowrap px-1 py-2 text-right align-top font-medium sm:px-2 ${current ? 'bg-slate-100 dark:bg-slate-800 text-slate-900 dark:text-slate-100' : ''}`}>
                        {name}
                        {(current || city) && <span className="block text-[10px] font-normal">{current ? t('current') : city.replace(')', '')}</span>}
                      </th>
                    );
                  })}
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200 dark:divide-slate-800">
                {providers.map((p) => (
                  <tr key={p}>
                    <th scope="row" className="sticky left-0 z-10 w-20 bg-white dark:bg-slate-900 px-2 py-2 text-left font-semibold sm:w-auto sm:whitespace-nowrap sm:px-4">
                      {PROVIDER_LABEL[p]}
                    </th>
                    {REGIONS.map((r) => {
                      const cell = table[p][r];
                      const e = cell?.estimate;
                      const best = isBest(p, r);
                      return (
                        <td key={r} className={`p-0.5 text-right align-top sm:p-1 ${r === region ? 'bg-slate-100 dark:bg-slate-800' : ''}`}>
                          {!offeredIn(r, p) || (e && !e.available) ? (
                            <span className="block px-1 py-1 text-[11px] text-slate-400 dark:text-slate-500 sm:px-1.5 sm:text-xs">{t('notOffered')}</span>
                          ) : !e ? (
                            <span className="block px-1 py-1 text-slate-400 dark:text-slate-500 sm:px-1.5">{failed ? '—' : '…'}</span>
                          ) : (
                            <button
                              type="button"
                              onClick={() => onSelectRegion(r)}
                              title={t('select', { region: ts(`regionLabel.${r}`) })}
                              className={`w-full whitespace-nowrap rounded px-1 py-1 text-right tabular-nums hover:ring-1 hover:ring-slate-400 sm:px-1.5 ${
                                best ? 'bg-emerald-100 dark:bg-emerald-900/50 font-bold text-emerald-800 dark:text-emerald-300' : e.partial ? 'text-slate-500 dark:text-slate-400' : ''
                              }`}
                            >
                              {e.totalMonthlyUsd === null ? <span className="text-[11px] font-normal text-slate-400 sm:text-xs">{t('unavailable')}</span> : money(e.totalMonthlyUsd)}
                              {e.partial && <span className="block text-[10px] font-normal text-amber-700 dark:text-amber-400">{t('partial')}</span>}
                              {cell?.otherType &&<span className="block text-[10px] font-normal text-slate-500 dark:text-slate-400">{t('otherType')}</span>}
                            </button>
                          )}
                        </td>
                      );
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="border-t border-slate-200 dark:border-slate-800 px-4 py-3 text-xs text-slate-500 dark:text-slate-400">{t('note')}</p>
        </div>
      </Collapse>
    </section>
  );
}
