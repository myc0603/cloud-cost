#!/bin/bash
# 야간 작업 러너 — launchd(~/Library/LaunchAgents/com.cloud-cost.nightly.plist)가 매일 22:17 실행
#
# 사용자 작업 폴더를 건드리지 않도록 전용 worktree(origin/main 기준)에서 claude -p를 돌리고,
# 리포트는 메인 폴더 .nightly/reports/, 로그는 .nightly/logs/에 남긴다. push는 하지 않는다
# (머지·태그·push는 /nightly-review에서 사용자 승인 후).
#   1. 수집 확인 (collect-check.md) — 그날 수집 잡 실패 시 원인 파악, 코드 문제면 nightly/fix-collect-* 브랜치
#   2. 백로그 (backlog-work.md) — todo.md "야간 작업 백로그"의 맨 위 대기 항목 하나를 nightly/feat-* 브랜치에 구현
#
# 수동 실행: scripts/nightly/run.sh [--date YYYY-MM-DD] [--schedule-only] [--only collect|backlog]
set -uo pipefail

REPO=/Users/chnn/IdeaProjects/cloud-cost
WT=/Users/chnn/IdeaProjects/cloud-cost-nightly
OUT=$REPO/.nightly
HERE=$REPO/scripts/nightly
TODO=$REPO/todo.md
BACKLOG_SECTION='## 야간 작업 백로그'
MAX_PENDING=3 # 리뷰 안 된 nightly/feat-* 브랜치가 이만큼 쌓이면 백로그 작업은 건너뜀

# launchd는 PATH가 최소라 직접 잡는다 (claude·gh는 homebrew, node는 nvm)
export PATH=/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin
# shellcheck disable=SC1091
. "$HOME/.nvm/nvm.sh" >/dev/null

DATE=$(TZ=Asia/Seoul date +%Y-%m-%d)
MODE=all
ONLY=
while [ $# -gt 0 ]; do
  case $1 in
    --date) DATE=$2; shift 2 ;;
    --schedule-only) MODE=schedule-only; shift ;;
    --only) ONLY=$2; shift 2 ;;
    *) echo "알 수 없는 인자: $1" >&2; exit 2 ;;
  esac
done

mkdir -p "$OUT/reports" "$OUT/logs"
LOG=$OUT/logs/$DATE.log
exec >>"$LOG" 2>&1
echo "=== $(date '+%F %T') 시작 (DATE=$DATE MODE=$MODE ONLY=${ONLY:-전체})"

notify() {
  local msg=${1//\"/\'}
  osascript -e "display notification \"$msg\" with title \"cloud-cost 야간 작업\""
}

# --- worktree 준비: 매번 origin/main으로 초기화 (.env·node_modules 같은 ignore 파일은 유지)
git -C "$REPO" fetch origin --quiet --prune || { notify "git fetch 실패 — 로그 확인"; exit 1; }
if [ ! -d "$WT" ]; then
  git -C "$REPO" worktree add --detach "$WT" origin/main || { notify "worktree 생성 실패"; exit 1; }
fi
git -C "$WT" checkout --force --detach origin/main && git -C "$WT" clean -fd
cp "$REPO/.env" "$WT/.env"

# 의존성: package-lock.json이 바뀌었을 때만 npm ci
LOCK_HASH=$(shasum "$WT/package-lock.json" | cut -d' ' -f1)
if [ "$(cat "$WT/node_modules/.lock-hash" 2>/dev/null)" != "$LOCK_HASH" ]; then
  (cd "$WT" && npm ci --no-audit --no-fund) && echo "$LOCK_HASH" >"$WT/node_modules/.lock-hash"
fi

# --- claude 실행 (허용 목록 방식, push·태그·PR 금지)
ALLOWED=(
  Read Edit Write Glob Grep
  "Bash(git:*)"
  "Bash(gh run list:*)" "Bash(gh run view:*)"
  "Bash(npm run collect:*)" "Bash(npm run test:*)" "Bash(npm run typecheck:*)" "Bash(npm test:*)"
  "Bash(node --import tsx --test:*)"
)
DENIED=(
  "Bash(git push:*)" "Bash(git tag:*)" "Bash(git remote:*)" "Bash(git config:*)"
  "Bash(git worktree:*)" "Bash(gh pr:*)"
)

# $1 = 작업 이름, $2 = 프롬프트 파일, $3 = 리포트 경로, $4 = 제한 시간(초), $5 = 입력 줄들, 나머지 = 추가 허용 도구
# 마지막 줄로 리포트 요약을 출력한다
run_job() {
  local name=$1 prompt_file=$2 report=$3 limit=$4 inputs=$5; shift 5
  echo "--- $name 시작 $(date '+%T')" >&2
  rm -f "$report"
  (cd "$WT" && perl -e 'alarm shift; exec @ARGV' "$limit" claude -p \
    "$(cat "$prompt_file")

$inputs
REPORT=$report" \
    --permission-mode acceptEdits \
    --add-dir "$OUT" \
    --allowedTools "${ALLOWED[@]}" "$@" \
    --disallowedTools "${DENIED[@]}") >&2
  echo "--- $name 끝 $(date '+%T') (exit $?)" >&2
  if [ -f "$report" ]; then
    grep -m1 '^요약:' "$report" | sed 's/^요약: *//'
  else
    echo "리포트 없음 — 로그 확인"
  fi
}

# --- 1. 수집 확인
collect() {
  run_job "수집 확인" "$HERE/collect-check.md" "$OUT/reports/$DATE-collect.md" 3600 \
    "DATE=$DATE
MODE=$MODE"
}

# --- 2. 백로그: 항목 고르기·todo 표시는 스크립트가 (claude에겐 todo 사본만)
backlog() {
  local pending line_no line num branch report shots summary commits
  pending=$(git -C "$REPO" branch --list 'nightly/feat-*' | wc -l | tr -d ' ')
  if [ "$pending" -ge "$MAX_PENDING" ]; then
    echo "건너뜀 — 리뷰 대기 브랜치 ${pending}개 (/nightly-review 먼저)"; return
  fi
  # 섹션 안 첫 대기 항목: '- [ ] N.'로 시작하고 🔄(진행 중)·⚠️(야간 실패, 사람 확인 필요) 표시가 없는 줄
  line_no=$(awk -v s="$BACKLOG_SECTION" 'index($0, s) == 1 { f = 1; next } f && /^## / { exit }
    f && /^- \[ \] [0-9]+\./ && !/🔄|⚠️/ { print NR; exit }' "$TODO")
  if [ -z "$line_no" ]; then
    echo "백로그 비었음"; return
  fi
  line=$(sed -n "${line_no}p" "$TODO")
  num=$(echo "$line" | sed -E 's/^- \[ \] ([0-9]+)\..*/\1/')
  branch=nightly/feat-$num-${DATE//-/}
  git -C "$REPO" show-ref --quiet "refs/heads/$branch" && branch=$branch-$(date +%H%M)
  git -C "$WT" switch -c "$branch" origin/main || { echo "브랜치 생성 실패 — 로그 확인"; return; }

  # 표시: '- [ ] N. …' → '- [ ] 🔄 진행 중 → 브랜치 · N. …' (작업 중 todo가 편집돼도 되게 줄 번호 대신 내용으로 찾는다)
  perl -i -pe 'BEGIN { $n = shift; $b = shift } s/^- \[ \] /- [ ] 🔄 진행 중 → $b · / if $. == $n' \
    "$line_no" "$branch" "$TODO"
  cp "$TODO" "$OUT/todo-snapshot.md"

  report=$OUT/reports/$DATE-backlog.md
  shots=$OUT/reports/$DATE-backlog
  summary=$(run_job "백로그" "$HERE/backlog-work.md" "$report" 7200 \
    "ITEM=${line#- \[ \] }
BRANCH=$branch
TODO=$OUT/todo-snapshot.md
SHOTS=$shots
PREVIEW=$HERE/preview.sh" \
    "Bash(npm run build:*)" "Bash($HERE/preview.sh:*)" | tail -1)

  commits=$(git -C "$REPO" rev-list --count "origin/main..$branch" 2>/dev/null || echo 0)
  git -C "$WT" checkout --quiet --detach # 브랜치를 worktree에서 풀어둬야 리뷰 후 삭제 가능
  if grep -q '^상태: 완료' "$report" 2>/dev/null && [ "$commits" -gt 0 ]; then
    echo "$summary"
  else
    # 실패: 브랜치 삭제, todo는 ⚠️ 표시로 대기 목록에서 빼 둔다(같은 항목을 매일 밤 다시 실패하지 않게)
    git -C "$REPO" branch -D "$branch"
    perl -i -pe 'BEGIN { $b = shift; $d = shift } s/^- \[ \] 🔄 진행 중 → \Q$b\E · /- [ ] ⚠️ $d 야간 실패(.nightly\/reports\/$d-backlog.md) · /' \
      "$branch" "$DATE" "$TODO"
    echo "실패 — $summary"
  fi
}

C=-; B=-
[ "$ONLY" != backlog ] && C=$(collect | tail -1)
[ "$ONLY" != collect ] && B=$(backlog | tail -1)
PENDING=$(git -C "$REPO" branch --list 'nightly/*' | wc -l | tr -d ' ')
MSG="수집: $C / 백로그: $B"
[ "$PENDING" -gt 0 ] && MSG="$MSG / 리뷰 대기 ${PENDING}개 — /nightly-review"
echo "$MSG"

notify "$MSG"
echo "=== $(date '+%F %T') 끝"
