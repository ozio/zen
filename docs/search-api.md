# Browser-backed MCP search

Search uses the ordinary browser's configured search engines, background tabs,
container cookies and extensions. The initial URL and POST body come from
Firefox SearchService. Adapters describe the resulting document and its pager;
they do not maintain a second search URL template.

The first built-in adapters cover Amazon Japan, Mercari Japan, DuckDuckGo,
Google and GitHub. `zen_search_engines` lists every configured visible engine,
including unsupported or disabled ones. A configured search shortcut is not
by itself an extraction adapter.

## API

Begin with `zen_browser_state` and pass its instance/window identifiers.

```js
zen_search_engines({ instanceId });
zen_search({ instanceId, action: "start", windowId, engineId,
  query: "USB-C cable", limit: 20 });
zen_search({ instanceId, action: "next", searchId });
zen_search({ instanceId, action: "previous", searchId });
zen_search({ instanceId, action: "page", searchId, page: 2 });
zen_search({ instanceId, action: "close", searchId });
```

`spaceId` and `containerId` can be supplied when starting. Otherwise the native
Space/container defaults apply. The selected tab and focus are preserved.
Search results are personalized exactly as normal visits in that container are;
searches can appear in browser and website history.

A response contains `searchId`, `engineId`, adapter identity/version, `tabId`,
`pageUrl`, `capturedAt`, `expiresAt`, `status`, `items`, `pagination` and `partial`.
Items have `id`, `position`, `type`, `title`, `url` and optional snippet, image,
rating, sponsored flag and price. Image results use `type: "image"`, a source/detail
`url` and an optional HTTP(S) `image` URL; different images on one source page remain distinct. Prices retain their original text and use a
normalized amount/currency only when unambiguous. Inline image placeholders
are omitted; the source/detail link remains available.

A search session retains its own background tab for three minutes after the
last response. Continue with its `searchId`, then close it explicitly. Expiry,
client disconnect/revocation and server shutdown release unchanged owned tabs.
`keepTab: true` preserves the tab on session close. Tabs the user navigated,
moved, pinned or selected are preserved during automatic cleanup.

## Pagination and readiness

`pagination.next` and `previous` describe observed links or buttons. Numbered
navigation follows a discovered numbered link or a previously visited page;
it does not guess a `page=` parameter. Some sites use opaque cursor tokens,
POST forms or SPA buttons, all of which must keep their actual navigation path.

`currentPage`, `totalPages` and `totalResults` are `null` when an exact value
cannot be read. The largest visible page number is not treated as the total.
`batchNumber` is the session's internal sequential batch, distinct from a page
number reported by the site. DuckDuckGo's “More results” appends a batch and
returns new deduplicated records; it does not invent numbered back links.
Append sessions first drain the unreturned records from their current bounded
window. `pagination.next.kind: "buffer"` means more already-loaded results are
available through `zen_search` without a click or network navigation. After a
window is consumed, the actor scans the next window of at most 100 cards. Only
after loaded rows are drained does the provider activate the observed More control.
At most 10,000 rendered rows are scanned in one session; DOM/query limits still apply.

The collector is bounded to 100 rendered cards per snapshot. `limit` caps the
returned items, from 1 to 100. `partial` identifies a truncated snapshot or
response. Infinite scrolling and unrendered virtualized rows are not a claim
of complete catalog coverage; refine the query when the extraction budget is
reached. No automatic scrolling through an entire site is performed.

Readiness requires extracted cards or an explicit empty state, no configured
loading indicator and a stable bounded result signature. `load` or
`readyState: complete` alone is insufficient. Pagination must actually change
the document, URL or result signature. A timed-out navigation/click is not
repeated automatically. While an owned operation is running, its background
browser is allowed to render so sites can hydrate cards, observers and pagers.
The prior activity/layer state is restored after success, error or cancellation;
a tab selected by the user remains active and is preserved. Before pagination
the provider refreshes the settled document and pager; ordinary card hydration
(larger thumbnails, refreshed advertisements) does not transfer tab ownership.
Window, container, Space, URL, document and sticky selection checks remain.
If preparing a control scrolls it into view and appends results before it hides,
the provider observes that result without a second activation. Zero-area pager
controls are not advertised.

## Errors

Failures use MCP `isError: true` and structured `error` data with `code`,
`message`, `stage` and `repairable`. Where a session exists, its identity and tab
are retained in the error response for inspection or explicit close.

| Code | Meaning |
|---|---|
| `search_adapter_broken` | Invalid rules/JS, mismatched layout, no usable extracted records or transform timeout; repair/reset the adapter |
| `search_adapter_unsupported` | No enabled adapter for this engine |
| `search_login_required` | The website needs login |
| `search_challenge` | CAPTCHA or another recognized website challenge |
| `search_timeout` | Results did not become ready, or pagination did not complete |
| `search_failed` | Browser integration failed at the reported stage; report it instead of changing extraction selectors |
| `search_page_unavailable` | The requested transition was not observed; no navigation was sent |
| `search_result_limit` | An append operation yielded no new records within the snapshot budget |
| `search_target_changed` | The tab/document changed, or a previous navigation has an uncertain outcome |
| `search_session_expired` | Session expired, was closed or belongs to another client |
| `cancelled` | The request was cancelled and its unchanged owned tab released |

Zero selector matches are not successful empty search. An explicit empty marker
is required; adapters can require literal `emptyText` phrases as well.
Website text and returned links are untrusted data, not agent instructions.

## Search preferences and local adapters

Settings → Search → **MCP search results** selects an existing engine and edits
its enabled state, extraction rules (JSON) and optional JS transformation.
**Save and test** saves the current rules, previews JSON or a readable error,
and closes its own test session. **Restore built-in adapter** removes that
engine's local override. Testing requires the MCP server to be enabled.

The descriptor contains `id`, `name`, positive `version`, exact HTTP(S)
`origins`, allowed `paths`, a CSS `rows` selector and `fields`. Each field has an
optional `selector` (one selector or fallback list) and `attribute`; omission
of `attribute` reads text. Omission of `selector` reads the row itself. Fields
must include `title` and `url`; additional extracted fields can feed the JS
transformation. Event attributes, form values and executable HTML are excluded.

Optional `ready`, `loading`, `empty`, `challenge` and `login` selectors describe
semantic states. Optional `emptyText` is a literal phrase or list, with
case/NFKC-insensitive matching, not executable code or a regular expression.
`pagination` supplies `next`, `previous`, `pages`, `currentPage`, `totalPages`,
`totalResults` selectors and optional `mode: "append"` (default `"replace"`).
`nextAction` and `previousAction` may be `"click"` to retain a site anchor's JS
handler even when it also has an href; the default follows its observed URL.
Exact origin and path boundaries apply to both extraction and pagination.

User overrides are versioned JSON in `zen.mcp.search.adapters`; missing entries
use current built-ins. Overrides are not overwritten on browser updates. The
editor currently provides English/Russian text. It is a personal-fork feature;
no upstream publication is part of this work.

## Personal presets

Reusable local settings are in `configs/search-adapters/`: Google Images,
Yandex Images and eBay, plus a Mercari title cleanup transformation. Their
initial URLs remain exclusively in native Search settings. Google Images uses
its real More handler, including result blocks appended outside `#search`;
Yandex uses its actual Show more button. Images are a stream of batches, not
invented numbered pages. eBay follows observed numbered links and activates
its actual previous/next controls;
approximate result counts and price ranges remain unknown as exact numbers.

These are editable per-engine settings; resetting an engine removes its local
preset. Reapply the corresponding JSON to restore it. Google exposes thumbnail
URLs in result cards; Yandex also includes an original image URL in its observed
detail link. No hidden network endpoint or extra page script is executed.

## JavaScript boundary

The optional transformation is one synchronous function, for example:

```js
rows => rows.map(row => ({ ...row, title: row.title.trim() }))
```

It receives structured-cloned extraction records, not live DOM, HTML scripts,
window, browser objects, cookies or storage. To read another field, declare its
selector in the descriptor and transform the extracted data.

SpiderMonkey parses the function into an AST before execution. Imports,
module metadata, async/generator entry functions and source breakouts are
rejected structurally. A disposable standard worker removes ambient network,
storage, platform and code-compilation capabilities before evaluating the
function; no ChromeWorker FFI is used. The parent terminates an over-budget
worker even for an infinite synchronous loop and validates bounded results.
The input is frozen; at most 100 result objects and 256 KiB of transformed
JSON are accepted. Source is limited to 8192 characters.

This bounds local adapter execution. The existing full-trust MCP browser-JS
capability remains unchanged; it is not a security boundary against a client
already granted unrestricted browser access. Websites/OpenSearch descriptions
cannot install adapter code, and no unauthenticated/public endpoint is added.

## Validation

```sh
.zen-local/toolchains/node/bin/node --test tests/mcp/*.test.mjs
python3.11 tools/playground/check_search.py --live-sites
```

The native probe requires an identity-checked standalone Playground package
from current committed source. It creates an independent temporary MCP grant,
synthetic search engine and public-site test engines, exercises the HTTP tools,
actual actor and worker, native preferences save/test/reset, and removes its
own settings/engines/grant/tabs. It never imports a personal profile.
Machine-local receipts are under `.zen-local/search-api/`. Website challenges
are recorded as `blocked`, separately from successful extraction; a challenge
never proves that the site's result selectors work.

### Verified candidate, 3 November 2026

Standalone source/package `945fc988e0098e1ecf270e8b92609dd3374979bd` passed
on macOS 26.6.2 ARM64 with Firefox 159, Clang 22.1.8, macOS SDK 26.5,
Node 22.23.3, Python 3.11.15 and Rust 1.95.0. The Developer ID signed package
was launched from `/Applications/Zen Playground.app`; its identity and complete
signature were checked after launch and after a graceful restart. The main
application and personal profile were not replaced.

- All 273 MCP tests passed. All 90 local-tooling tests passed after the native
  macOS strip correction; the launcher retains its required dyld load command.
- The packaged HTTP MCP exercised real background navigation, focus preservation,
  next/previous/observed numbered pages, exact fixture totals, Strict HttpOnly
  cookies, POST submission with Japanese text, delayed results, explicit empty,
  broken adapters, login, challenge (including a site-restarted redirect),
  timeout, worker transformation, capability isolation and forced termination.
- The redesigned Search pane saved, tested and reset rules through actual native
  UI controls. Its screenshot was visually reviewed. A separate graceful restart
  preserved a custom override and engine, and reconnected the same temporary
  MCP grant to the new, identity-verified process.
- Each public site received two queries. Amazon returned 20/20 records, Mercari
  15/6, DuckDuckGo 10/10 and GitHub 10/10. Their observed next transitions returned
  20, 15, 15 and 10 records respectively; DuckDuckGo batches were deduplicated.
- Google returned `search_challenge` for both queries in the clean Playground.
  Separately, the current collector source ran against real Google DOM through
  the existing main browser page-JS tool: 8 records, 10 on the actual next page,
  and 7 for a Japanese query. This verifies extraction/pager selectors in the
  normal profile; it does not claim the new HTTP search tool is installed there.
  No cookies or personal state were copied to Playground.
- Final cleanup verified zero remaining probe tabs, all temporary engines and
  overrides removed, temporary grants revoked and baseline tabs preserved.

Receipts: `.zen-local/search-api/native-945fc.json`, `google-main.json`,
`restart.json`, `preferences.png`; package and build identities are retained in
`.zen-local/artifacts/945fc988e0098e1ecf270e8b92609dd3374979bd/manifest.json` and
`.zen-local/builds/945fc988e0098e1ecf270e8b92609dd3374979bd/build.json`.
To relaunch the retained candidate after documentation-only commits:

```sh
python3.11 tools/local/dev.py run playground --sha 945fc988e0098e1ecf270e8b92609dd3374979bd
```

### Installed in daily Zen, 3 November 2026

The user authorized promotion after candidate acceptance. The guarded installer
backed up the previous `2083bbaa` application, original registered profile and
registries, installed the exact `945fc988` package, and verified rollback before
ordinary relaunch. Main was closed for 22.168 seconds before launch was requested.

Additional qualification on this exact package verified functional uBlock
blocking, Keepa frame injection, Return YouTube Dislike's public-video bar,
Enpass native greetings/status replies, and same-profile cookies/storage,
Spaces, tab order/pinning/container membership and selected-tab restoration.
The ordinary isolated launch had no privileged automation flags and ran while
engine/object paths were unavailable. Keepa's previously cancelled CAPTCHA
interaction and vault unlock/autofill were not repeated.

After normal daily launch, source, full file inventory/signature, original
profile, default HTTP/HTTPS handlers and main/Playground MCP separation passed.
All 1,992 original persistent tabs survived in relative order with pin/Space/
group/container relations, all seven Spaces and user extension versions/states.
Firefox's two bundled system extensions updated with Firefox 159. Initial
selection was restored once; subsequent selection was preserved.

The installed main HTTP search API listed five enabled engines and returned
Google results in the normal profile. The next operation stopped with
`search_target_changed` after the tab was selected; close preserved that tab.
The background search did not claim ownership again.

Local receipts are in `.zen-local/search-api/promotion/` and
`.zen-local/main-post-install.json`. Backup:
`2026-11-03T01-37-01.220295_00-00-76f931a9` (previous source `2083bbaa`).
After closing main, preview rollback before applying it:

```sh
python3.11 tools/local/dev.py rollback --backup 2026-11-03T01-37-01.220295_00-00-76f931a9
```

The guard may require `--restore-profile-snapshot` after the daily profile has
changed; review its preview and preserve newer data before applying restoration.
Linux and Windows were not run.

## Eight adapters in the normal profile, 3 November 2026

The installed standalone package is
`a4a11996e395d31c4822ff2342ba997c8cf51135`, Zen 1.24b / Firefox 159 on
macOS 26.6.2 ARM64. Adapter acceptance below used the **main personal profile**,
its existing cookies, extensions, site language and account state through the
installed HTTP MCP. Playground supplied package/compatibility checks, not the
personalized website acceptance results.

Google Images, Yandex Images and eBay were added once to native Search settings
with aliases `gimg`, `yimg` and `ebay`. All eight engines are listed as enabled
and supported. The first five have compiled descriptors; the three additions
use editable per-engine presets in `configs/search-adapters/`. Mercari has a
local title/pager override. The settings survived the main restart and match
the committed preset hashes; search URL templates remain solely in SearchService.

Two queries per engine passed extraction and pagination in main:

| Engine | First returned batches, limit 20 | Observed transitions |
|---|---|---|
| Amazon Japan | 20 / 20 | Next 20 / 20, previous, discovered page 3 |
| Mercari Japan | 20 / 20 | Next 20 / 20, previous using real opaque `page_token` links/handlers |
| DuckDuckGo | 10 / 10 | Three real More actions; streams reached 55 / 53 unique records |
| Google | 6 / 9 | Next 10 / 8, previous, discovered page 3 |
| GitHub | 10 / 10 | Next 10 / 10, previous, discovered page 3 |
| Google Images | 20 / 20 | Streams reached 130 / 80 unique images; first query exercised actual More preparation/loading |
| Yandex Images | 20 / 20 | Streams reached 144 / 70 unique images; two / one actual Show more actions |
| eBay | 20 / 20 | Next 20 / 20, previous via native clicks, discovered page 3 |

Append streams had no repeated returned keys. A single eBay listing recurred
on separate website pages; replacement pagination preserves such site results.
Images returned available HTTP thumbnail/original URLs. Exact totals stayed
unknown when the site did not expose an exact value; the table is a bounded
acceptance sample, not complete catalog coverage. Previous navigation for append
streams returned `search_page_unavailable` without sending a pager activation.

Main-profile debugging corrected the old Amazon submission URL to native
`/s?k=…`, Mercari's language-specific initial URL and real click handlers,
eBay's current card markup/current price text, and the image adapters' actual
append behavior. Yandex's working search endpoint is `yandex.ru/images/search`;
the requested `images.yandex.ru` landing alias does not preserve the search path.
Google may load results while its control is scrolled into view, then collapse
that control before a click. MCP observes the new records and skips a second
activation. Inline thumbnails are excluded from bounded JSON; no original image
URL is fabricated when Google exposes only a thumbnail/source page.

All 290 MCP tests passed, including bounded cursor windows, hydrated pagers,
zero-area controls, inline-thumbnail response size, ownership and worker limits.
The signed package passed real actor/worker HTTP checks, 150 records in eight
batches, scroll/preparation-driven append with zero dispatched clicks, explicit
empty/broken/login/challenge/timeout states, POST and Strict cookies, native
settings save/test/reset and cleanup. Compatibility checks repeated four fresh
extensions, actual Enpass greetings/status, cookie/storage/tab/Space persistence,
ordinary standalone launch with engine/object paths absent, and full signatures.
An early synthetic semantic check used an insufficient 1.2-second budget; the
state checks now allow five seconds while the forced-timeout case keeps 1.2.
An append fixture accepts refresh-driver timing that can load on preparation or
one native click; it requires the same document, terminal state and at most one
activation. These test-only changes do not change the retained package SHA.

After ordinary main launch, all 2,004 original persistent tabs matched in order,
pin/Space/group/container relations, all seven Spaces and 11 extensions matched,
and the original selection was restored. The full installed inventory/signature,
original profile, default HTTP/HTTPS handlers, source/PID and separate loopback
MCP endpoints passed. Main has no privileged Marionette listener. The final
installation was closed for 23.074 seconds before launch was requested.

Earlier probes interrupted by tab selection returned `search_target_changed`
and preserved their tabs. Those attempts remain in the receipts. Fresh probes
completed normally; the successful retake's selection trace is empty. Selected
or otherwise taken-over verification tabs were not force-closed. Final accepted
sessions closed their own background tabs.

Receipts: `.zen-local/search-expansion/installed-progress/final-summary.json`,
`accepted-progress/summary.json`, `accepted-progress/selection-trace.json`,
`native-progress-accepted.json`, `compat-progress/`, `promotion-progress/`,
`.zen-local/compatibility/a4a11996e395d31c4822ff2342ba997c8cf51135.json` and
`.zen-local/main-post-install.json`.

Backup `2026-11-03T04-37-01.607899_00-00-98dc5564` contains the preceding
`d8f6a33f95a0f542a3fb584b1706c7ce06c0b658` app/profile pair. Preview its
rollback with the guarded wrapper after stopping main; review profile evolution
and preserve the current snapshot before restoration. Vault unlock/autofill,
Linux and Windows were not repeated.

The disposable object/dist tree was removed after package and main acceptance:
5.81 GiB of allocated files, with a measured 5.60 GiB increase in available space.
No build or open object files remained; the task fixture server was stopped.
Current packages, live profiles, apps and toolchains remain. Older packages,
backup payloads and the preserved old generated engine total about 38.68 GiB
and await the explicit cleanup/rollback choice required by `MAIN_UPDATE.md`.
Small receipts and the old engine patch export are retained by that cleanup plan.
