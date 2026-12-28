#!/usr/bin/env bash
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"
[[ "${B6A_EVENT_NAME:-}" == pull_request ]]
[[ "${B6A_REPOSITORY:-}" == amirhossein-k/siteai ]]
[[ "${B6A_HEAD_REPOSITORY:-}" == "$B6A_REPOSITORY" ]]
[[ "${B6A_HEAD_BRANCH:-}" == fix/image-storage-public-access ]]
[[ "${B6A_BASE_BRANCH:-}" == fix/image-storage-public-access ]]
[[ "${B6A_HEAD_SHA:-}" =~ ^[0-9a-f]{40}$ ]]
[[ "$(git rev-parse HEAD)" == "$B6A_HEAD_SHA" ]]
run_id="${GITHUB_RUN_ID:?}-${GITHUB_RUN_ATTEMPT:?}"
[[ "$run_id" =~ ^[0-9]+-[0-9]+$ ]]
snapshot="$(mktemp -d)"
node_id='' mongo_id='' s3_id=''
cleanup() {
  status=$?
  for id in "$s3_id" "$mongo_id" "$node_id"; do
    if [[ -n "$id" ]]; then docker rm -f "$id" >/dev/null 2>&1 || true; fi
  done
  rm -rf -- "$snapshot"
  exit "$status"
}
trap cleanup EXIT

# Copy approved tracked source only, excluding dotenv names before any read.
while IFS= read -r -d '' file; do
  base="${file##*/}"
  [[ "$base" == .env* ]] && continue
  case "$file" in
    package.json|package-lock.json|next.config.ts|tsconfig.json|postcss.config.mjs|src/*|public/*) ;;
    *) continue ;;
  esac
  mkdir -p "$snapshot/$(dirname "$file")"
  cp -- "$file" "$snapshot/$file"
done < <(git ls-files -z)
mkdir -p "$snapshot/scripts/b6a"
cp -- scripts/verify-b6a-local.js "$snapshot/scripts/verify-b6a-local.js"
cp -- scripts/b6a/app-flow.cjs scripts/b6a/Dockerfile "$snapshot/scripts/b6a/"
mkdir -p "$snapshot/scripts/lib"
cp -- scripts/lib/storage-cleanup.js "$snapshot/scripts/lib/storage-cleanup.js"
if find "$snapshot" -type f -name '.env*' -print -quit | grep -q .; then exit 1; fi
for required in package.json package-lock.json next.config.ts tsconfig.json postcss.config.mjs src/app/layout.tsx src/lib/dbConnect.js src/app/api/upload/route.ts src/app/api/health/route.ts scripts/verify-b6a-local.js scripts/b6a/app-flow.cjs scripts/b6a/Dockerfile scripts/lib/storage-cleanup.js; do
  [[ -f "$snapshot/$required" ]]
done
while IFS= read -r -d '' copied; do
  relative="${copied#"$snapshot"/}"
  case "$relative" in
    package.json|package-lock.json|next.config.ts|tsconfig.json|postcss.config.mjs|src/*|public/*|scripts/verify-b6a-local.js|scripts/b6a/app-flow.cjs|scripts/b6a/Dockerfile|scripts/lib/storage-cleanup.js) ;;
    *) echo "unexpected snapshot path: $relative"; exit 1 ;;
  esac
done < <(find "$snapshot" -type f -print0)
if [[ "${B6A_PREFLIGHT_ONLY:-0}" == 1 ]]; then
  echo 'B6A preflight and snapshot PASS'
  exit 0
fi

image="b6a-node:$run_id"
docker build --pull -f "$snapshot/scripts/b6a/Dockerfile" -t "$image" "$snapshot"
node_id="$(docker run -d --network none --label "b6a.run=$run_id" --name "b6a-node-$run_id" "$image")"
[[ "$(docker inspect -f '{{.HostConfig.NetworkMode}}' "$node_id")" == none ]]
mongo_id="$(docker run -d --network "container:$node_id" --label "b6a.run=$run_id" --name "b6a-mongo-$run_id" mongo:7 --bind_ip 127.0.0.1 --port 27018)"
s3_id="$(docker run -d --network "container:$node_id" --label "b6a.run=$run_id" --name "b6a-s3-$run_id" -e COM_ADOBE_TESTING_S3MOCK_STORE_REGION=us-east-1 adobe/s3mock:5.2@sha256:ab01a6946750f451ca215a47e91030695b260e4003b8a5a6201d25029b8fca92)"
for id in "$node_id" "$mongo_id" "$s3_id"; do
  [[ "$(docker inspect -f '{{ index .Config.Labels "b6a.run" }}' "$id")" == "$run_id" ]]
done
node_pid="$(docker inspect -f '{{.State.Pid}}' "$node_id")"
for id in "$mongo_id" "$s3_id"; do
  [[ "$(docker inspect -f '{{.HostConfig.NetworkMode}}' "$id")" == "container:$node_id" ]]
  service_pid="$(docker inspect -f '{{.State.Pid}}' "$id")"
  [[ "$(readlink "/proc/$node_pid/ns/net")" == "$(readlink "/proc/$service_pid/ns/net")" ]]
done
docker exec "$node_id" sh -ec 'test "$(ls /sys/class/net | tr "\n" " ")" = "lo " && ! grep -q "^00000000" /proc/net/route'
for attempt in $(seq 1 30); do
  if docker exec "$mongo_id" mongosh --quiet --host 127.0.0.1 --port 27018 --eval 'db.adminCommand({ping:1}).ok' | grep -q '^1$' && docker exec "$node_id" node -e 'fetch("http://127.0.0.1:9090").then(()=>process.exit(0),()=>process.exit(1))'; then break; fi
  [[ "$attempt" -lt 30 ]] || exit 1
  sleep 1
done
bucket="b6-${GITHUB_RUN_ID}-${GITHUB_RUN_ATTEMPT}"
common=(--env B6A_INVOCATION_PROVENANCE=ci-b6a-local --env B6A_RUN_ID="$run_id" --env B6A_S3_ENDPOINT=http://127.0.0.1:9090 --env B6A_BUCKET="$bucket" --env B6A_ACCESS_KEY="b6-access-$run_id" --env B6A_SECRET_KEY="b6-secret-$run_id" --env B6A_REGION=us-east-1 --env B6A_MONGO_URI='mongodb://127.0.0.1:27018/marlooai?directConnection=true' --env LIARA_ENDPOINT=http://127.0.0.1:9090 --env LIARA_BUCKET_NAME="$bucket" --env LIARA_ACCESS_KEY="b6-access-$run_id" --env LIARA_SECRET_KEY="b6-secret-$run_id" --env LIARA_REGION=us-east-1 --env MONGODB_URI='mongodb://127.0.0.1:27018/marlooai?directConnection=true' --env NEXTAUTH_URL=http://127.0.0.1:3000 --env NEXTAUTH_SECRET="b6-nextauth-$run_id" --env NEXT_PUBLIC_APP_URL=http://127.0.0.1:3000 --env NODE_ENV=development --env NEXT_TELEMETRY_DISABLED=1 --env SMS_MOCK=1 --env ZARINPAL_MOCK=1 --env SMS_BUSINESS_ENABLED=0)
docker exec "${common[@]}" "$node_id" node scripts/verify-b6a-local.js
docker exec -d "${common[@]}" "$node_id" ./node_modules/.bin/next dev --hostname 127.0.0.1 --port 3000
docker exec "${common[@]}" "$node_id" node scripts/b6a/app-flow.cjs
