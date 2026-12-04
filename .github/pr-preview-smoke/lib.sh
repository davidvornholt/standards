# Functions for a pull request preview smoke hook, which sources this file:
#
#   source .github/pr-preview-smoke/lib.sh
#
# They run the preview image the way the preview host does: under the preview
# UID 200000 with a read-only root, no capabilities and the host's limits for
# each container, the migrations and the sample-data seed without a network,
# and all of them against the build's preview database when it has one. Unlike
# on the host, the app runs on Docker's default bridge, which can reach the
# internet, and its memory isn't shared with the database. Sourcing it sets an
# EXIT trap that removes the containers it starts.
#
# Synced from davidvornholt/standards as part of the pr-preview add-on; the
# declarative-infra skill's pull request previews reference describes it.

: "${PR_PREVIEW_APP_IMAGE:?}" "${PR_PREVIEW_MIGRATION_IMAGE:?}" "${PR_PREVIEW_HEALTH_PATH:?}"

# The host overrides the image's user with the UID and GID 200000 plus the
# preview's slot, so every file the image needs must work for a UID it doesn't
# name.
pr_preview_constraints=(
  --user=200000:200000
  --read-only
  '--tmpfs=/tmp:rw,noexec,nosuid,nodev,size=64m'
  --cap-drop=ALL
  --security-opt=no-new-privileges
  --pids-limit=128
  # The host decides readiness by requesting the health path, and Docker's
  # --health-cmd=none would run a command named none.
  --no-healthcheck
  --env=HOME=/tmp
)
# The host mounts the database socket's directory at the same path and gives
# the owner's socket URL as DATABASE_URL.
pr_preview_database=()
if [ -n "${PR_PREVIEW_DATABASE_SOCKET:-}" ]; then
  pr_preview_database=(
    "--volume=$PR_PREVIEW_DATABASE_SOCKET:$PR_PREVIEW_DATABASE_SOCKET:ro"
    "--env=DATABASE_URL=${PR_PREVIEW_DATABASE_URL:?}"
  )
fi
pr_preview_one_shot_container=pr-preview-smoke-one-shot
pr_preview_app_container=pr-preview-smoke-app
pr_preview_app_url=
pr_preview_health_response=

pr_preview_cleanup() {
  docker rm --force "$pr_preview_one_shot_container" "$pr_preview_app_container" >/dev/null 2>&1 || true
}
trap pr_preview_cleanup EXIT

pr_preview_fail() {
  echo "::error::$1"
  docker logs "$pr_preview_app_container" 2>&1 || true
  exit 1
}

# pr_preview_one_shot <seconds> [docker run options...] -- <command...>
#
# Runs a command in the migration image the way the host runs migrations and
# the seed, and stops it after the given time. The options add the app's
# migration environment, such as --env=TZ=Europe/Berlin.
pr_preview_one_shot() {
  local seconds=$1
  shift
  local options=()
  while [ "$#" -gt 0 ] && [ "$1" != -- ]; do
    options+=("$1")
    shift
  done
  if [ "$#" -lt 2 ]; then
    echo "pr_preview_one_shot needs -- and a command" >&2
    return 2
  fi
  shift
  docker rm --force "$pr_preview_one_shot_container" >/dev/null 2>&1 || true
  # docker run passes timeout's SIGTERM on to the container.
  timeout --signal=TERM --kill-after=15s "$seconds" \
    docker run --rm --name "$pr_preview_one_shot_container" --network=none \
    "${pr_preview_constraints[@]}" --memory=384m --cpus=0.5 \
    "${pr_preview_database[@]}" "${options[@]}" \
    "$PR_PREVIEW_MIGRATION_IMAGE" "$@"
}

# pr_preview_migrate_and_seed [docker run options...] -- <migrate command...>
#
# Runs the migrations and then the sample-data seed twice, within the host's
# deadlines, because every redeploy runs both again and the second migration
# meets seeded rows. The command is the app's database.migrate on the host.
pr_preview_migrate_and_seed() {
  local options=() _
  while [ "$#" -gt 0 ] && [ "$1" != -- ]; do
    options+=("$1")
    shift
  done
  # A hook that calls this in a condition turns errexit off inside it.
  for _ in 1 2; do
    pr_preview_one_shot 300s "${options[@]}" "$@" || return
    pr_preview_one_shot 120s "${options[@]}" -- bun run --if-present db:seed:preview || return
  done
}

# pr_preview_start_app <memory limit> [docker run options...]
#
# Starts the app image the way the host does, with the app's memory limit from
# the host's preview configuration, such as 768m. The options add the app's
# environment. The app listens on port 3000 on its own network, which Docker
# publishes on a loopback port; pr_preview_app_url names it.
pr_preview_start_app() {
  local memory=$1
  shift
  docker rm --force "$pr_preview_app_container" >/dev/null 2>&1 || true
  docker run --detach --name "$pr_preview_app_container" \
    --publish 127.0.0.1::3000 \
    "${pr_preview_constraints[@]}" --memory="$memory" --cpus=0.75 \
    --sysctl=net.ipv6.conf.all.disable_ipv6=1 \
    --env=NODE_ENV=production --env=PORT=3000 \
    "${pr_preview_database[@]}" "$@" \
    "$PR_PREVIEW_APP_IMAGE" >/dev/null
  local address
  address=$(docker port "$pr_preview_app_container" 3000/tcp | grep --max-count=1 '^127\.0\.0\.1:') ||
    pr_preview_fail "Docker published no loopback port for the preview app, which may have stopped"
  pr_preview_app_url="http://$address"
}

# Waits up to a minute for the started app to answer its health path with a
# success, as the host does, and keeps the answer in
# pr_preview_health_response.
pr_preview_wait_healthy() {
  local deadline=$((SECONDS + 60)) left
  while :; do
    if [ "$(docker inspect "$pr_preview_app_container" --format '{{.State.Running}}')" != true ]; then
      pr_preview_fail "The preview app stopped before it answered $PR_PREVIEW_HEALTH_PATH"
    fi
    left=$((deadline - SECONDS))
    if [ "$left" -le 0 ]; then
      pr_preview_fail "The preview app didn't answer $PR_PREVIEW_HEALTH_PATH within a minute"
    fi
    # shellcheck disable=SC2034 # The sourcing hook reads the answer.
    if pr_preview_health_response=$(curl --fail --silent --max-time "$((left < 5 ? left : 5))" \
      "$pr_preview_app_url$PR_PREVIEW_HEALTH_PATH"); then
      return 0
    fi
    sleep 0.25
  done
}
