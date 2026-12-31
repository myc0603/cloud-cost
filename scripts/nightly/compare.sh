#!/bin/bash
# 야간 작업 전/후 화면 비교 페이지 — <SHOTS>/before·after의 같은 이름 스크린샷을 나란히 놓은 compare.html을 만든다.
# /nightly-review가 만들어서 브라우저로 연다 (클릭하면 원본 크기).
#
# 사용: compare.sh <SHOTS 폴더>   → <SHOTS>/compare.html 경로 출력
set -euo pipefail

SHOTS=$1
OUT=$SHOTS/compare.html
[ -d "$SHOTS/after" ] || { echo "after 스크린샷 없음: $SHOTS/after" >&2; exit 1; }

{
  cat <<'EOF'
<!doctype html><meta charset="utf-8"><title>야간 작업 전/후</title>
<style>
body{margin:0;padding:24px;font-family:-apple-system,sans-serif;background:#f1f5f9;color:#0f172a}
h2{font-size:18px;margin:32px 0 8px} .pair{display:flex;gap:16px;align-items:flex-start}
.col{flex:1;min-width:0} .lab{font-size:14px;font-weight:700;margin-bottom:4px}
img{width:100%;border:1px solid #cbd5e1;background:#fff} .none{padding:40px;border:1px dashed #94a3b8;color:#64748b}
.mobile .col{flex:0 0 390px}
</style>
<h1 style="font-size:22px">야간 작업 전(origin/main) / 후(브랜치)</h1>
EOF
  for after in "$SHOTS"/after/*.png; do
    name=$(basename "$after" .png)
    cls=; [[ $name == *mobile* ]] && cls=mobile
    echo "<h2>$name</h2><div class=\"pair $cls\">"
    if [ -f "$SHOTS/before/$name.png" ]; then
      echo "<div class=col><div class=lab>전</div><a href=\"before/$name.png\"><img src=\"before/$name.png\"></a></div>"
    else
      echo "<div class=col><div class=lab>전</div><div class=none>전 화면 없음 (새 경로)</div></div>"
    fi
    echo "<div class=col><div class=lab>후</div><a href=\"after/$name.png\"><img src=\"after/$name.png\"></a></div></div>"
  done
} >"$OUT"
echo "$OUT"
