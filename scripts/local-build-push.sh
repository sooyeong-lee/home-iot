#!/usr/bin/env bash
# 로컬 개발 VM(t1-base)에서 이미지를 직접 빌드해 GHCR(ghcr.io/sooyeong-lee/home-iot)에 올리고,
# deploy/overlays/dev/kustomization.yaml 의 이미지 태그를 방금 올린 태그로 바꾼다.
# (Jenkins 없이 로컬 클러스터에 배포할 때 사용. 바뀐 파일을 commit · push 하면 Argo CD가 배포함)
#
# 사용 (저장소 맨 위 폴더 ~/home-iot 에서):
#   bash scripts/local-build-push.sh                 # 8개 전부
#   bash scripts/local-build-push.sh simulator web   # 고른 것만
#
# 먼저 GHCR 로그인 필요:  echo "<토큰>" | docker login ghcr.io -u sooyeong-lee --password-stdin
set -euo pipefail

cd "$(git rev-parse --show-toplevel)"

REG="ghcr.io/sooyeong-lee/home-iot"
OVERLAY="deploy/overlays/dev/kustomization.yaml"
TAG="sha-$(git rev-parse --short=7 HEAD)"

# 이미지 이름 → 빌드 폴더
declare -A DIR=(
  [auth]=services/auth
  [control]=services/control
  [device]=services/device
  [sample]=services/sample
  [simulator]=services/simulator
  [telemetry]=services/telemetry
  [web]=web
  [web-nginx]=nginx
)
ALL=(auth control device sample simulator telemetry web web-nginx)

if [ "$#" -gt 0 ]; then NAMES=("$@"); else NAMES=("${ALL[@]}"); fi

if ! git diff --quiet || ! git diff --cached --quiet; then
  echo "⚠ 커밋 안 된 변경이 있습니다. 태그($TAG)는 마지막 커밋 기준이라, 먼저 commit 하는 것을 권장합니다."
fi

for n in "${NAMES[@]}"; do
  d="${DIR[$n]:-}"
  if [ -z "$d" ]; then echo "모르는 이름: $n (가능: ${ALL[*]})"; exit 1; fi
  echo "=== [$n] 빌드: $d → $REG/$n:$TAG"
  docker build --pull -t "$REG/$n:$TAG" -t "$REG/$n:latest" "$d"
  docker push "$REG/$n:$TAG"
  docker push "$REG/$n:latest"

  # overlay 에서 "- name: <이미지>" 바로 다음 줄의 newTag 를 바꿈
  awk -v name="$REG/$n" -v tag="$TAG" '
    hit && $1 == "newTag:" { sub(/newTag:.*/, "newTag: " tag); hit = 0 }
    $0 == "- name: " name { hit = 1 }
    { print }
  ' "$OVERLAY" > "$OVERLAY.tmp" && mv "$OVERLAY.tmp" "$OVERLAY"
done

echo
echo "완료. 바뀐 태그:"
git diff --stat -- "$OVERLAY" || true
echo
echo "다음: git add $OVERLAY && git commit -m \"deploy(local): $TAG\" && git push"
