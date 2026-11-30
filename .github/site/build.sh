#!/bin/sh
# Builds the site at beckon.openyard.cloud into <folder>: the page, with the current version
# filled in, the install script, and the images the page uses. The Pages workflow runs it;
# nothing else is published.
#
#   sh .github/site/build.sh <folder>
set -eu
root="$(cd "$(dirname "$0")/../.." && pwd)"
out="$1"
v="$(node -p 'require(process.argv[1]).version' "$root/package.json")"
rm -rf "$out"
mkdir -p "$out"
sed "s/{{VERSION}}/$v/g" "$root/site/index.html" > "$out/index.html"
cp "$root/site/install.sh" "$root/assets/logo.svg" "$root/assets/hero.webp" "$out/"
printf 'beckon.openyard.cloud\n' > "$out/CNAME"
if grep -q '{{' "$out/index.html"; then echo "a placeholder was left in index.html" >&2; exit 1; fi
sh -n "$out/install.sh"
echo "site for beckon $v in $out"
