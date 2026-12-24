#!/usr/bin/env bash
# Publishes the images of a release: each platform's tested archive as it is, by its digest, then one tag for all.
# Prints "digest=sha256:…" of that tag. Used by .github/workflows/release.yml.
#
#   scripts/publish-images.sh <image> <version> <archive>...
set -euo pipefail
[ $# -ge 3 ] || { echo 'usage: scripts/publish-images.sh <image> <version> <archive>...' >&2; exit 2; }
image=$1 version=$2; shift 2

sources=()
for archive in "$@"; do
  digest=$(skopeo inspect --raw "oci-archive:$archive" | sha256sum | cut -d ' ' -f 1)
  # All: the image's provenance and software list go with it.
  skopeo copy --all --preserve-digests ${SKOPEO_ARGS:-} "oci-archive:$archive" "docker://$image@sha256:$digest" >&2
  sources+=("$image@sha256:$digest")
done
docker buildx imagetools create --tag "$image:$version" "${sources[@]}" >&2
docker buildx imagetools inspect --raw "$image:$version" | sha256sum | sed 's/^\([0-9a-f]*\).*/digest=sha256:\1/'
