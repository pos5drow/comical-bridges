# comical-bridges

Various comical bridges, published as a registry the app can source.

## Use this registry in the app

**One-click (if you already have the Comical app installed):**
[Add the registry](https://porksphere.github.io/comical-app/add-registry?url=https%3A%2F%2Fraw.githubusercontent.com%2Fpos5drow%2Fcomical-bridges%2Fmain%2Findex.json)

Or point the app at the `index.json` manually:

```
https://raw.githubusercontent.com/pos5drow/comical-bridges/main/index.json
```

Set it as `EXPO_PUBLIC_COMICAL_REGISTRY` in the app's gitignored `apps/mobile/.env.local` (dev
pre-adds a single registry). For the desktop CLI:
`comical registry add https://raw.githubusercontent.com/pos5drow/comical-bridges/main/index.json`.

## Status

Live conformance + cover-size metrics, refreshed nightly by [`audit.ts`](audit.ts) (the shared
`@comical/testkit` evaluator run against each real backend). ⚠ = warnings only or a tolerated
flaky/blocked site; ✗ = a real regression; ⊘ = skipped (auth-gated with no credentials, or an
inconclusive sort/filter probe — never counted against a bridge). Per-check results are in
**[`AUDIT.md`](AUDIT.md)**; flaky tags are in [`audit.config.ts`](audit.config.ts).

<!-- BRIDGE-STATUS:START -->
| Bridge | Status | Capabilities | Avg cover | Notes |
|---|---|---|---|---|
| `atsumaru` | ⚠ (5✓ 6⚠ 0✗) | 6/7 | — | — |
| `weebcentral` | ⚠ (4✓ 5⚠ 0✗) | 4/4 | — | — |
| `mangadex` | ⚠ (10✓ 1⚠ 0✗) | 3/3 | 49 KB (256×377) | Cloudflare challenges datacenter (runner) IPs |
| `mangakakalot` | ⚠ (5✓ 4⚠ 1✗) | 5/5 | — | flaky (tolerated): search is challenged by Cloudflare bot scoring |
| `manganato` | ⚠ (8✓ 4⚠ 0✗) | 5/5 | 33 KB (289×415) | search is challenged by Cloudflare bot scoring |
| `mangabat` | ✓ (13✓ 0⚠ 0✗ 2⊘) | 5/5 | 33 KB (289×415) | search is challenged by Cloudflare bot scoring |
| `asurascans` | ✓ (14✓ 0⚠ 0✗) | 4/5 | 217 KB (1003×1427) | — |
| `olympus` | ⚠ (4✓ 5⚠ 0✗) | 5/5 | — | — |
| `manhwaweb` | ✗ (13✓ 1⚠ 1✗) | 4/5 | 120 KB (710×1032) | — |
| `mangak` | ✓ (13✓ 0⚠ 0✗ 1⊘) | 4/5 | 12 KB (198×248) | — |
| `toonilyme` | ✓ (13✓ 0⚠ 0✗ 1⊘) | 4/5 | 14 KB (206×300) | — |
| `mangataro` | ⚠ (10✓ 1⚠ 0✗ 2⊘) | 4/4 | 702 KB (1337×1765) | — |
| `roliascan` | ⚠ (12✓ 1⚠ 0✗) | 4/4 | 652 KB (1027×1430) | — |
| `kingofshojo` | ⚠ (13✓ 1⚠ 0✗ 1⊘) | 4/4 | 135 KB (600×1000) | — |
| `flamecomics` | ⚠ (2✓ 4⚠ 0✗) | 3/3 | — | — |
| `mangaball` | ⚠ (5✓ 5⚠ 0✗) | 5/6 | — | — |
| `dynasty` | ⚠ (12✓ 2⚠ 0✗) | 3/3 | — | — |
| `webtoons` | ✓ (13✓ 0⚠ 0✗) | 4/5 | 139 KB (480×623) | — |
| `zonatmo` | ⚠ (4✓ 5⚠ 0✗) | 4/5 | — | — |
| `batcave` | ⚠ (4✓ 5⚠ 0✗) | 4/4 | — | DLE Guard wants a browser check first |
| `kagane` | ⚠ (5✓ 5⚠ 0✗) | 5/6 | — | Cloudflare check needs a browser |
| `onisaga` | ⚠ (5✓ 5⚠ 0✗) | 5/6 | — | Cloudflare check needs a browser |
| `mangadot` | ✓ (15✓ 0⚠ 0✗) | 5/6 | 226 KB (1157×1656) | Cloudflare check needs a browser |
| `lectorxd` | ⚠ (10✓ 3⚠ 0✗ 1⊘) | 4/4 | — | Cloudflare check on series and reader pages needs a browser |
| `mangaplus` | ✓ (13✓ 0⚠ 0✗) | 4/4 | 32 KB (352×528) | — |
| `toonkotsu` | ⚠ (4✓ 5⚠ 0✗) | 4/5 | — | Cloudflare challenges the Bun/Node TLS fingerprint |
| `mangago` | ⚠ (5✓ 5⚠ 0✗) | 5/6 | — | Cloudflare challenges the Bun/Node TLS fingerprint |
| `mangafire` | ⚠ (5✓ 5⚠ 0✗) | 5/6 | — | — |
| `cubari` | ⚠ (6✓ 1⚠ 0✗) | 1/1 | 30 KB (400×600) | — |

_Updated 2027-01-01 by the nightly live audit ([`audit.ts`](audit.ts))._
<!-- BRIDGE-STATUS:END -->

## Develop

Builds against a **sibling checkout of the Comical monorepo** (`../comical`), resolved via
`tsconfig.json` `paths` — keep the two repos side by side:

```
../
├── comical/           # the runtime monorepo (provides @comical/sdk, CLI, testkit)
└── comical-bridges/   # this repo
```

```sh
bun install
bun run build       # build every bridge → .build/<id>/dist/bridge.js  (CJS bundles)
bun test            # unit tests (test/*.test.ts)
bun run evaluate    # load the atsumaru bundle through @comical/core + run the coverage evaluator (hits live atsu.moe)
ATSU_USER=you ATSU_PASS=… bun run evaluate   # also exercise atsumaru favorites
```

Publishing is CI's job (`.github/workflows/publish.yml`, on any push touching `src/`) — it holds the
signing key as a repo secret and refuses to publish unsigned. **Don't commit a locally built
registry.** Bun stamps each module's path into the bundle as a comment, so the bytes (and therefore
the SHA-256 clients verify) depend on where the repo sits on disk — a local publish and CI's publish
of identical sources disagree, and the next CI run refuses to overwrite its own bundles. Let CI do
it; the runner's Bun version is pinned so its output only moves when someone means it to.

Regenerating locally is still fine for *inspecting* the output — you need the key at
`registry.key.json` (gitignored) — just don't commit the result:

```sh
COMICAL_KEY=registry.key.json bun run publish:registry
```
