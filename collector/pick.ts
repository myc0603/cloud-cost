/**
 * 단가 하나를 고르는 곳의 후보 선택 — 필터에 걸린 후보가 정확히 하나(같은 가격 중복은 허용)여야 한다.
 * 가격이 다른 후보가 둘 이상이면 응답 형식이 바뀐 것(새 SKU 변형 등)으로 보고 throw → 그 플랫폼 수집 실패.
 * 첫 후보를 고르면 결과가 행 순서에 달리고, 급변 검증(±30%)에 안 걸리는 차이는 조용히 배포된다.
 * 상세: docs/ARCHITECTURE.md §2
 */
export interface Candidate {
  price: number;
  /** 에러 메시지에 보일 후보 식별자 (usageType, 미터명 등) */
  source: string;
}

export function pickOne<T extends Candidate>(label: string, candidates: T[]): T | undefined {
  const distinct = [...new Map(candidates.map((c) => [c.price, c])).values()];
  if (distinct.length > 1) {
    throw new Error(`${label} 후보 ${distinct.length}개 — 응답 형식 변경 의심: ${distinct.map((c) => `${c.source}=$${c.price}`).join(', ')}`);
  }
  return candidates[0];
}
