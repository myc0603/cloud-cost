#!/bin/bash
# 야간 작업용 화면 확인 — 현재 폴더의 운영 빌드(.next)를 3123번 포트로 띄워 스크린샷을 찍고 서버를 끈다.
# 먼저 `npm run build`가 끝나 있어야 한다.
#
# 사용: preview.sh <출력 폴더> <경로>...   예: preview.sh /…/shots / /ko /ko/methodology
# 경로마다 desktop-light · desktop-dark · mobile(390px)-light 3장
set -uo pipefail

OUT=$1; shift
PORT=3123
CHROME="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
mkdir -p "$OUT"

npx next start -p $PORT >/dev/null 2>&1 &
SERVER=$!
trap 'kill $SERVER 2>/dev/null; wait $SERVER 2>/dev/null' EXIT

for _ in $(seq 1 60); do
  curl -s -o /dev/null "http://localhost:$PORT/" && break
  sleep 1
done

shot() { # $1 = 경로, $2 = 이름 접미사, 나머지 = chrome 추가 인자
  local path=$1 suffix=$2; shift 2
  local slug; slug=$(echo "$path" | sed 's#^/##; s#[/?=&]#_#g'); slug=${slug:-home}
  "$CHROME" --headless --disable-gpu --hide-scrollbars --accept-lang=en-US \
    --virtual-time-budget=5000 "$@" \
    --screenshot="$OUT/$slug-$suffix.png" "http://localhost:$PORT$path" >/dev/null 2>&1
  echo "$OUT/$slug-$suffix.png"
}

# 모바일: 헤드리스 Chrome은 레이아웃 폭이 약 500px 아래로 안 줄어서(--window-size=390이면 500px로 그리고 390에서 잘림)
# 페이지를 390px iframe에 넣어 찍는다
mobile() { # $1 = 경로
  local path=$1 slug wrap
  slug=$(echo "$path" | sed 's#^/##; s#[/?=&]#_#g'); slug=${slug:-home}
  wrap=$(mktemp -t preview).html
  echo "<body style='margin:0'><iframe src='http://localhost:$PORT$path' style='width:390px;height:1600px;border:0'></iframe>" >"$wrap"
  "$CHROME" --headless --disable-gpu --hide-scrollbars --accept-lang=en-US \
    --virtual-time-budget=5000 --window-size=390,1600 \
    --screenshot="$OUT/$slug-mobile-light.png" "file://$wrap" >/dev/null 2>&1
  rm -f "$wrap"
  echo "$OUT/$slug-mobile-light.png"
}

for p in "$@"; do
  shot "$p" desktop-light --window-size=1280,1600
  shot "$p" desktop-dark --window-size=1280,1600 --force-dark-mode
  mobile "$p"
done
