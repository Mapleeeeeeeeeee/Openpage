#!/bin/sh
set -eu

if [ "$#" -ne 6 ]; then
  printf '%s\n' "Usage: workflow-bootstrap-upgrade-smoke.sh ASSETS TAG WORK PREFIX HOME INSTALLER_ASSET" >&2
  exit 2
fi

assets=$1
tag=$2
work=$3
prefix=$4
client_home=$5
installer_asset=$6

case "$installer_asset" in
  *[!A-Za-z0-9._-]*|'') printf '%s\n' "installer asset name is invalid" >&2; exit 2 ;;
esac

case "$tag" in
  v0.0.0) printf '%s\n' "candidate must be newer than bootstrap" >&2; exit 2 ;;
  v[0-9]*.[0-9]*.[0-9]*) ;;
  *) printf '%s\n' "tag must be vX.Y.Z" >&2; exit 2 ;;
esac

mkdir -p "$work" "$client_home"
node scripts/release/materialize-bootstrap.mjs --prefix "$prefix"
HOME="$client_home" "$prefix/bin/page" --version | grep -Fx 0.0.0

openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj '/CN=Openpage test CA' -keyout "$work/ca.key" -out "$work/ca.pem"
openssl req -newkey rsa:2048 -nodes -subj '/CN=github.com' -keyout "$work/server.key" -out "$work/server.csr"
printf '%s\n' 'subjectAltName=DNS:github.com,DNS:api.github.com' > "$work/ext.cnf"
openssl x509 -req -days 1 -in "$work/server.csr" -CA "$work/ca.pem" -CAkey "$work/ca.key" -CAcreateserial -extfile "$work/ext.cnf" -out "$work/server.pem"

runner_user=$(id -un)
node_path=$(command -v node)
sudo "$node_path" scripts/release/github-origin-harness.mjs \
  --assets "$assets" --tag "$tag" \
  --certificate "$work/server.pem" --key "$work/server.key" --ca "$work/ca.pem" -- \
  sudo -u "$runner_user" env HOME="$client_home" PATH="$PATH" NODE_EXTRA_CA_CERTS="$work/ca.pem" CURL_CA_BUNDLE="$work/ca.pem" \
  sh "$assets/$installer_asset" --version "$tag" --prefix "$prefix" --non-interactive

test "$(HOME="$client_home" "$prefix/bin/page" --version)" = "${tag#v}"
test "$(readlink "$prefix/share/openpage/current")" = "versions/${tag#v}"
test -f "$prefix/share/openpage/versions/0.0.0/manifest.json"
test -f "$prefix/share/openpage/versions/${tag#v}/manifest.json"
printf '%s\n' "bootstrap exact-candidate upgrade passed: 0.0.0 -> ${tag#v}"
