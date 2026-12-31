#!/bin/bash
# 야간 작업 러너 — launchd(~/Library/LaunchAgents/com.cloud-cost.nightly.plist)가 매일 22:17 실행
#
# 사용자 작업 폴더를 건드리지 않도록 전용 worktree(origin/main 기준)에서 claude -p를 돌리고,
# 리포트는 메인 폴더 .nightly/reports/, 로그는 .nightly/logs/에 남긴다. push는 하지 않는다
# (머지·태그·push는 /nightly-review에서 사용자 승인 후).
#
# 수동 실행: scripts/nightly/run.sh [--date YYYY-MM-DD] [--schedule-only]
set -uo pipefail

REPO=/Users/chnn/IdeaProjects/cloud-cost
WT=/Users/chnn/IdeaProjects/cloud-cost-nightly
OUT=$REPO/.nightly
HERE=$REPO/scripts/nightly

# launchd는 PATH가 최소라 직접 잡는다 (claude·gh는 homebrew, node는 nvm)
export PATH=/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin
# shellcheck disable=SC1091
. "$HOME/.nvm/nvm.sh" >/dev/null

DATE=$(TZ=Asia/Seoul date +%Y-%m-%d)
MODE=all
while [ $# -gt 0 ]; do
  case $1 in
    --date) DATE=$2; shift 2 ;;
    --schedule-only) MODE=schedule-only; shift ;;
    *) echo "알 수 없는 인자: $1" >&2; exit 2 ;;
  esac
done

mkdir -p "$OUT/reports" "$OUT/logs"
LOG=$OUT/logs/$DATE.log
exec >>"$LOG" 2>&1
echo "=== $(date '+%F %T') 시작 (DATE=$DATE MODE=$MODE)"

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

# --- claude 실행 (허용 목록 방식, push·태그·PR 금지, 1시간 제한)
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

run_job() { # $1 = 작업 이름, $2 = 프롬프트 파일, $3 = 리포트 경로
  local name=$1 prompt_file=$2 report=$3
  echo "--- $name 시작 $(date '+%T')"
  rm -f "$report"
  (cd "$WT" && perl -e 'alarm 3600; exec @ARGV' claude -p \
    "$(cat "$prompt_file")

DATE=$DATE
REPORT=$report
MODE=$MODE" \
    --permission-mode acceptEdits \
    --add-dir "$OUT/reports" \
    --allowedTools "${ALLOWED[@]}" \
    --disallowedTools "${DENIED[@]}")
  echo "--- $name 끝 $(date '+%T') (exit $?)"
  if [ -f "$report" ]; then
    grep -m1 '^요약:' "$report" | sed 's/^요약: *//'
  else
    echo "$name: 리포트 없음 — 로그 확인"
  fi
}

SUMMARY=$(run_job "수집 확인" "$HERE/collect-check.md" "$OUT/reports/$DATE-collect.md" | tee /dev/stderr | tail -1)

notify "수집: $SUMMARY"
echo "=== $(date '+%F %T') 끝"
