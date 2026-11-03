# Personal search presets

These JSON files are local Search settings, not extra search URL templates.
The initial URL, alias, cookies and container come from the configured native
search engine. Use its ID from `zen_search_engines` when applying a preset.

Each file contains `enabled`, optional `adapter`, and `transformSource`.
In Settings → Search → MCP search results, put `adapter` in the extraction
rules editor and `transformSource` in the JS editor, then save and test.
A preset without `adapter` retains the built-in descriptor for that engine.
Reset removes the per-engine override; reapply this file to restore it.

- Google Images: available HTTP thumbnails and source-page links; its actual
  More handler,
  including result blocks appended outside the initial search container. Inline
  image placeholders are omitted from JSON to keep the response bounded.
  Scrolling the control into view may already load its next batch.
- Yandex Images: observed detail and original-image URLs; the real Show more
  button. The canonical search URL is on `yandex.ru/images/search`; the
  `images.yandex.ru` landing alias does not preserve the requested search path.
- eBay: item URLs without tracking parameters, current price text, numbered
  and actual previous/next controls. Approximate counts and ranges are not
  exact totals or single prices.
- Mercari: removes the English/Japanese thumbnail label from product titles
  and clicks the actual pager. Its localized site handler can correct an
  observed href whose language prefix is duplicated. Use the native search
  URL matching the site language in this profile (English here).

Image/append presets require the browser search API with bounded cursor
windows and `nextAction: "click"`. They return batches rather than fabricated
website page numbers. Follow `pagination.next` through `zen_search` even when
it says `kind: "buffer"`; that batch is already loaded and needs no navigation.
