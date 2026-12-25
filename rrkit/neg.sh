# the PR's tests against main's source: they have to fail
npm ci --no-audit --no-fund >/tmp/i 2>&1 || exit 9
for f in catalog/listing-links catalog/storelinks prices/slugs prices/types stores/catalog-map stores/ea/index stores/title-variants; do curl -fsS https://raw.githubusercontent.com/TogetherWeOwn/game-data-api/dfa3c697bf7f96c7b040f5fbb38c4a4ea7b2d144/src/$f.ts -o src/$f.ts || exit 9; done
npx vitest run test/stores/map-decisions.test.ts test/stores/catalog-identities.test.ts test/stores/ea-identities.test.ts test/storelinks.test.ts test/stores/reseller-links.test.ts 2>&1 | sed "s/\x1b\[[0-9;]*m//g" | grep -aE "Tests |Test Files"; r=${PIPESTATUS[0]}; echo "vitest exit $r, 1 expected"; [ $r = 1 ]
