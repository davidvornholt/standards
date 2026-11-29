#!/usr/bin/env bash
# Reads image blobs from an OCI registry for app-release units with
# imageDelivery = "ssh", whose releases bring their images over SSH. release.sh
# and the app-release VM test both run it.
#
#   image-blobs.sh layers <repository>@<digest>...
#     Prints the layer digests of each image, one per line. An image the
#     registry no longer has adds nothing.
#   image-blobs.sh fetch <directory> <skip-file> <repository>@<digest>...
#     Stores the manifest, config, and layers of each image in <directory>,
#     each named by the hex of its sha256 digest, and verifies every blob
#     against its digest. It leaves out the layers <skip-file> lists, one
#     digest per line, which the host already has.
#
# Stdin holds one line with the registry token, which may be empty. The script
# trades it for each repository's pull token through the registry's bearer
# challenge, as the password of GITHUB_ACTOR like docker login, and passes
# every credential to curl on stdin or in a private header file, never in argv.
# The repositories come from the host's status, so the token goes only to
# GHCR's own token endpoint; other registries get anonymous requests.
# localhost registries are reached over plain HTTP.
set -euo pipefail
set +x
umask 077

readonly reference_pattern='^([a-z0-9.-]+(:[0-9]+)?)/([a-z0-9._/-]+)@sha256:([0-9a-f]{64})$'
readonly manifest_types='application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.v2+json, application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.list.v2+json'

die() {
  printf 'image-blobs: %s\n' "$1" >&2
  exit 1
}

registry_token=""
IFS= read -r registry_token || true
private=$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/image-blobs.XXXXXXXX")
trap 'rm -rf -- "$private"' EXIT

# Sets registry, repository, hex, base, and auth for one reference, fetching a
# pull token on the first 401 for its repository.
resolve() {
  if ! [[ $1 =~ $reference_pattern ]]; then
    die "'$1' is not <registry>/<repository>@sha256:<64 hex>"
  fi
  registry=${BASH_REMATCH[1]}
  repository=${BASH_REMATCH[3]}
  hex=${BASH_REMATCH[4]}
  case "$registry" in
    localhost | localhost:* | 127.0.0.1 | 127.0.0.1:*) base="http://$registry" ;;
    *) base="https://$registry" ;;
  esac
  auth="$private/$(printf '%s/%s' "$registry" "$repository" | sha256sum | cut -c1-64)"
  if [ ! -e "$auth" ]; then
    login "$base/v2/$repository/manifests/sha256:$hex"
  fi
}

# Writes the Authorization header for the current repository to $auth: none
# when the registry answers without a challenge, else a bearer token from the
# challenge's realm, requested with the registry token when there is one.
login() {
  local headers="$private/challenge" status challenge realm service scope
  status=$(curl -sS -o /dev/null -D "$headers" -w '%{http_code}' --retry 3 -I \
    -H "Accept: $manifest_types" "$1") || die "cannot reach $registry"
  : >"$auth"
  if [ "$status" != 401 ]; then
    return
  fi
  challenge=$(tr -d '\r' <"$headers" | sed -n 's/^[Ww][Ww][Ww]-[Aa]uthenticate: *[Bb]earer //p' | tail -n 1)
  realm=$(sed -n 's/.*realm="\([^"]*\)".*/\1/p' <<<"$challenge")
  service=$(sed -n 's/.*service="\([^"]*\)".*/\1/p' <<<"$challenge")
  scope=$(sed -n 's/.*scope="\([^"]*\)".*/\1/p' <<<"$challenge")
  if [[ $realm != https://* ]]; then
    die "$registry asks for credentials without a bearer realm over HTTPS"
  fi
  local query=(--data-urlencode "service=$service" --data-urlencode "scope=${scope:-repository:$repository:pull}")
  local response
  if [ -n "$registry_token" ] && [ "$registry" = ghcr.io ] && [ "$realm" = https://ghcr.io/token ]; then
    response=$(printf 'Authorization: Basic %s\n' "$(printf '%s:%s' "${GITHUB_ACTOR:-app-release}" "$registry_token" | base64 -w0)" |
      curl -fsS --retry 3 -G -H @- "${query[@]}" "$realm") || die "$registry refused a pull token for $repository"
  else
    response=$(curl -fsS --retry 3 -G "${query[@]}" "$realm") || die "$registry refused an anonymous pull token for $repository"
  fi
  local token
  token=$(jq -r '(.token // .access_token) | strings' <<<"$response") || token=""
  if [ -z "$token" ]; then
    die "$registry returned no pull token for $repository"
  fi
  printf 'Authorization: Bearer %s\n' "$token" >"$auth"
}

# Downloads one blob or manifest to $2 and verifies it against the hex $3.
download() {
  local url=$1 target=$2 expected=$3 actual
  shift 3
  curl -fsSL --retry 3 --connect-timeout 15 -H @"$auth" "$@" -o "$target.partial" "$url" ||
    die "downloading $url failed"
  actual=$(sha256sum "$target.partial")
  if [ "${actual%% *}" != "$expected" ]; then
    rm -f -- "$target.partial"
    die "$url does not match its digest"
  fi
  mv -- "$target.partial" "$target"
}

# Downloads the manifest of the current reference to $1 and checks that it
# describes one image, not an index of several platforms.
manifest() {
  download "$base/v2/$repository/manifests/sha256:$hex" "$1" "$hex" -H "Accept: $manifest_types"
  if ! jq -e '(.manifests | not) and (.config.digest | strings | test("^sha256:[0-9a-f]{64}$"))' "$1" >/dev/null; then
    die "$registry/$repository@sha256:$hex is not a single-platform image manifest; release the digest of the manifest for the host's platform"
  fi
}

case "${1-}" in
  layers)
    shift
    for reference; do
      resolve "$reference"
      if (manifest "$private/manifest") 2>/dev/null; then
        jq -r '.layers[].digest' "$private/manifest"
      fi
    done
    ;;
  fetch)
    [ "$#" -ge 4 ] || die "usage: image-blobs.sh fetch <directory> <skip-file> <repository>@<digest>..."
    directory=$2 skip=$3
    shift 3
    mkdir -p -- "$directory"
    for reference; do
      resolve "$reference"
      target="$directory/$hex"
      if [ ! -e "$target" ]; then
        manifest "$target"
      fi
      while IFS= read -r digest; do
        if [ -e "$directory/${digest#sha256:}" ] || grep -qxF -- "$digest" "$skip"; then
          continue
        fi
        download "$base/v2/$repository/blobs/$digest" "$directory/${digest#sha256:}" "${digest#sha256:}"
      done < <(jq -r '.config.digest, (.layers[].digest | select(test("^sha256:[0-9a-f]{64}$")))' "$target")
      config=$(jq -r '.config.digest' "$target")
      if [ ! -e "$directory/${config#sha256:}" ]; then
        die "the config of $reference is missing"
      fi
    done
    ;;
  *) die "usage: image-blobs.sh layers|fetch ..." ;;
esac
