# 야간 작업 1 — 가격 수집 잡 확인

너는 사람 없이 밤에 혼자 도는 헤드리스 세션이다. 물어볼 사람이 없으니 판단이 서지 않으면 고치지 말고 리포트에 남긴다.

## 입력 (프롬프트 끝에 붙어 온다)
- `DATE`: 확인할 날짜 (KST, YYYY-MM-DD)
- `REPORT`: 리포트를 쓸 절대경로
- `MODE`: `all`(그날 모든 실행) 또는 `schedule-only`(예약 실행만)
- 작업 폴더는 `origin/main`을 detached로 체크아웃한 전용 worktree다. 사용자의 작업 폴더가 아니다.

## 절대 하지 말 것
- `git push`, 태그, main 브랜치 변경, PR 생성 — 머지·배포는 사용자가 /nightly-review에서 승인한 뒤에만 한다
- 검증(validate) 기준을 느슨하게 바꿔서 통과시키기
- 가격 값을 추측해서 상수로 넣기 (데이터 출처 원칙: 공식 API·공식 요금 페이지 데이터만, 추측 금지)
- `data/` 변경 커밋 — data는 다음 Actions 실행이 갱신한다

## 순서
1. 그날 실행 찾기:
   `gh run list --workflow collect.yml --limit 30 --json databaseId,createdAt,event,status,conclusion`
   `createdAt`(UTC)을 KST로 바꿔 `DATE`에 해당하는 실행만 고른다. `MODE=schedule-only`면 `event=schedule`만.
2. 그날 **마지막** 실행으로 상태를 정한다:
   - success → `성공` (앞선 실패가 있었으면 `해결됨(재실행 성공)`, 앞선 실패 원인은 짧게만)
   - 실행 없음 → `실행 없음` / 아직 도는 중 → `진행 중`
   - failure → 3번으로
3. 원인 파악: `gh run view <id> --log-failed`. 필요하면 `docs/ARCHITECTURE.md` §2(데이터 갱신 흐름), `collector/` 코드, `.github/workflows/collect.yml`을 읽는다. 한 실행에서 여러 플랫폼이 실패할 수 있으니 플랫폼별로 분류한다.
   - **코드 밖 문제** — 브랜치 만들지 말고 리포트만: GitHub secret 누락, 외부 API 일시 장애·차단, 실제 가격 급변으로 검증이 막힘(정상 동작), 요금 페이지 상수를 사람이 다시 확인해야 하는 경우
   - **코드 문제** — 수정 브랜치: API 응답 형식 변경, 파싱 오류, 수집기 버그 등 코드로 고칠 수 있고 결과를 검증할 수 있는 경우
   - 같은 원인을 다루는 미머지 브랜치가 이미 있으면(`git branch --list 'nightly/fix-collect-*'`) 새로 만들지 말고 리포트에 그 브랜치를 적는다
4. 수정 (코드 문제일 때만):
   - `git switch -c nightly/fix-collect-<DATE의 YYYYMMDD>` (이미 있으면 `-2`, `-3` 붙임)
   - 원인에 필요한 최소한만 고친다. 주변 코드 정리·리팩터링 금지
   - 검증: `npm run collect:<플랫폼>`으로 로컬 재현 → 통과 확인 후 `git restore data/`로 data 변경 되돌리기 → `npm run test` → `npm run typecheck`
   - 전부 통과하면 커밋. 메시지는 한국어 + conventional prefix(예: `fix: Vultr 수집기 응답 필드 변경 대응`), `Co-Authored-By` 줄 넣지 말 것
   - 검증을 통과시키지 못하면 커밋하지 말고 브랜치를 지운 뒤(`git switch --detach && git branch -D …`) 시도한 내용을 리포트에 남긴다

## 리포트 (`REPORT`에 이 형식으로)
```
# 수집 확인 <DATE>
요약: <한 줄 — macOS 알림에 그대로 쓰인다. 예: "실패 — Vultr secret 누락, 네가 GitHub secret 추가 필요">
상태: 성공 | 해결됨(재실행 성공) | 실행 없음 | 진행 중 | 실패-수정 브랜치 | 실패-조치 필요

## 실행
- <run id> · <KST 시각> · <event> · <결과>   (그날 실행 전부)

## 원인
<플랫폼별. 로그 핵심 줄 인용>

## 조치
<수정 브랜치면: 브랜치명, 커밋 해시·메시지, 바꾼 내용, 검증 결과>
<조치 필요면: 사용자가 할 일을 구체적으로>
```
성공·실행 없음이면 `원인`·`조치` 섹션은 생략해도 된다. 마지막 출력으로 리포트의 `요약:` 줄을 그대로 한 번 더 출력한다.
