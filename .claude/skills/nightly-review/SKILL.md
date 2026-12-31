---
name: nightly-review
description: 야간 작업(scripts/nightly/run.sh)이 만든 nightly/* 브랜치를 하나씩 보여주고 승인·거절·보류를 받아, 승인분은 main에 머지하고 (원하면) 태그·push로 배포한다. 사용자가 /nightly-review를 칠 때만.
disable-model-invocation: true
---

# /nightly-review — 야간 작업 리뷰

메인 폴더(`/Users/chnn/IdeaProjects/cloud-cost`)에서 실행한다. 야간 작업 구조는 `scripts/nightly/run.sh` 머리 주석 참고.
리포트: `.nightly/reports/<날짜>-collect.md`(수집 확인), `<날짜>-backlog.md` + `<날짜>-backlog/`(백로그 작업·스크린샷).

## 1. 모으기
- `git fetch origin --prune`, `git branch --list 'nightly/*'` — 남아 있는 브랜치 = 리뷰 대기 (feat·fix-collect 모두)
- 브랜치마다 리포트 찾기: `nightly/feat-<번호>-<YYYYMMDD>[-HHMM]` → `<YYYY-MM-DD>-backlog.md`, `nightly/fix-collect-<YYYYMMDD>[-N]` → `<YYYY-MM-DD>-collect.md`. 리포트의 `브랜치:` 줄로 맞는지 확인
- `.nightly/last-review`(ISO 시각, 없으면 전부) 이후 수집 리포트 중 `상태: 실패-조치 필요`·`실행 없음`은 사용자가 할 일이므로 맨 앞에 정보로 보여준다 (묻지 않음)
- 대기 브랜치가 없으면 그 정보만 보여주고 7번(last-review 기록)으로

## 2. 항목마다 보여주기 (한 번에 하나씩)
- 리포트의 요약·계획·판단이 갈린 부분·제안 버전 (리포트를 그대로 붙이지 말고 추려서)
- `git diff --stat origin/main...<브랜치>`와 핵심 diff (작으면 전부)
- **전/후 화면 비교** (사용자가 꼭 보고 싶어함 — 묻기 전에 먼저 띄운다): `scripts/nightly/compare.sh <SHOTS 폴더>`로 `compare.html`을 만들어 `open`으로 브라우저에 띄운다. 그리고 리포트 "화면에서 달라진 곳"을 바탕으로, 전/후 스크린샷을 직접 Read로 보고 "어디가 어떻게 바뀌었는지"를 사용자 눈높이로 한두 줄 설명한다 (CSS 클래스명 말고 화면에서 보이는 말로). 차이가 미세하면 미세하다고 솔직히
  - SHOTS 폴더는 `.nightly/reports/<YYYY-MM-DD>-backlog/`. `before/`가 없으면(전/후 도입 전 작업) 후 화면만 보여준다
- 머지 전 확인 결과도 함께: 그 브랜치가 지금 main과 충돌하는지(`git merge-tree --write-tree main <브랜치>` 종료 코드)

## 3. 묻기
AskUserQuestion으로 항목마다: **승인** / **거절** (이유는 Other나 후속 질문으로 받기) / **보류**.

## 4. 승인
1. 메인 폴더가 `main` 브랜치인지 확인 (아니면 멈추고 알린다). 커밋 안 한 변경은 그대로 둔다 — 겹치면 git이 머지를 거부한다
2. `git merge --no-ff <브랜치> -m "Merge <브랜치>: <리포트 요약>"` — 충돌·거부면 `git merge --abort` 하고 그 항목은 보류로 처리, 이유를 보고
3. main에서 `npm run test` · `npm run typecheck` — 실패하면 `git reset --hard ORIG_HEAD`(머지 직전으로; 커밋 안 한 사용자 변경이 있으면 reset 대신 `git revert -m 1 HEAD`)로 되돌리고 보류 처리
4. `todo.md` "야간 작업 백로그": `- [ ] 🔄 진행 중 → <브랜치> · N. …` → `- [x] N. … — <YYYY-MM-DD> 야간 작업, 머지 <머지 커밋 짧은 해시>`. 아래 원래 섹션에 같은 항목이 있으면 그것도 `[x]` + "야간 백로그 N번으로 완료". fix-collect는 todo 변경 없음
5. `git branch -d <브랜치>`

## 5. 거절
- `git branch -D <브랜치>`
- todo: `- [ ] 🔄 진행 중 → <브랜치> · N. …` → `- [ ] N. … (거절 <YYYY-MM-DD>: <이유>)` — 대기 목록으로 돌아가서 다음 밤에 다시 꺼내진다. 이유가 "하지 말자"면 사용자에게 물어 항목을 지우거나 `[x] ~~…~~`로
- fix-collect 거절은 todo 변경 없음

## 6. 보류
브랜치·todo 그대로. 리뷰 대기 브랜치가 3개 이상이면 야간 백로그 작업이 멈춘다는 것만 알린다.

## 7. 태그·push (승인한 항목이 있을 때만)
1. `git log --oneline origin/main..main`으로 **push될 커밋 전부**를 보여준다 — 야간 작업 외 커밋(다른 세션 작업)이 섞여 있으면 그것도 같이 배포된다고 짚는다
2. AskUserQuestion: **지금 push** / **나중에** (다른 작업과 같이)
3. 지금 push:
   - 태그: `git tag --sort=-creatordate | head -3`의 최신 태그에서 semver 올림 — 승인한 항목 제안 버전 중 가장 큰 단계(minor > patch), 야간 외 커밋이 섞였으면 그 성격도 반영해 사용자에게 버전 확인
   - `git tag -a vX.Y.Z -m "vX.Y.Z: <요약>"` → `git push && git push origin vX.Y.Z` (push가 Vercel 배포를 트리거)
   - todo 완료 줄에 버전 덧붙이기
4. 나중에: 머지만 로컬에 둔다. 태그는 붙이지 않는다 (다른 세션의 태그와 겹치지 않게 — push할 때 붙인다)

## 8. 마무리
- `.nightly/last-review`에 현재 시각 기록 (`date -Iseconds > .nightly/last-review`)
- todo.md는 gitignore라 git diff에 안 나오므로, 바꾼 줄을 `diff -u`로 보여준다 (리뷰 시작 때 스크래치패드에 백업)
- 한 줄 요약: 승인 N(머지 해시) · 거절 N · 보류 N · push 여부/태그
