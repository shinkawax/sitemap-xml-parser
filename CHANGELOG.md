## [1.5.3] - 2026-12-29

### Fixed
- Crash on sitemap indexes whose `loc` has attributes or is repeated
- `loc` not being a string when it has attributes or is repeated. A repeated `loc` now yields one entry each.
- Sitemaps with a namespace prefix (e.g. `<ns0:urlset>`) returning no URLs
- Unescaped `&` causing the whole sitemap to be rejected
- Malformed sitemaps now yield the entries before the error, which is still reported
- `abort()` and `cap` now cancel requests in progress instead of waiting for them

---

## [1.5.2] - 2026-12-29

### Changed
- Replaced `xml2js` with `sax`

### Fixed
- Parse errors on blank lines before the XML declaration
- Some malformed sitemaps not being reported

---

## [1.5.1] - 2026-12-29

### Changed
- Child sitemaps are now fetched as soon as a slot is free, so a slow sitemap no longer holds up the others
- `delay` is now the time each slot rests after a fetch (previously the wait between batches). Defaults are unchanged.
- `limit` now applies across nested indexes. Nested indexes may load more slowly than before; lower `delay` or raise `limit` to speed them up.

### Added
- 429 and 503 responses are retried up to 3 times, respecting `Retry-After`, and concurrency is reduced for the rest of the run

---

## [1.5.0] - 2026-12-29

### Breaking Changes
- Node.js 22 or later is now required (Node.js 20 has reached end-of-life)
- Invalid `delay`, `limit`, `timeout`, or `cap` values now throw a `RangeError` in the library
- Type definitions now use `export =`. `import SitemapXMLParser from` requires `esModuleInterop`.

### Added
- `robots.txt` URLs are accepted. Every sitemap listed in a `Sitemap:` directive is fetched.
- `--strict` CLI option and `strict` library option to report empty or non-sitemap responses as errors (ignored by default)

### Fixed
- Endless loop on circular sitemap indexes. Each sitemap is now fetched only once, and indexes are followed up to 10 levels deep.
- Custom headers being re-sent to another origin after multiple redirects
- Crashes on invalid redirect targets and when CLI output is closed early (e.g. `| head`)
- Whitespace around `loc` and uncompressed `.gz` responses are now handled

---

## [1.4.1] - 2026-04-11

### Breaking Changes
- `--format json` now outputs all fields from the source XML (previously only `loc`, `lastmod`, `changefreq`, `priority` were included)

### Added
- `--fields <f1,f2,...>` CLI option to select output columns (requires `--format`). Defaults to `loc,lastmod,changefreq,priority` for TSV and all fields for JSON. Nested values are serialized as JSON strings in TSV output.
- `--list-fields` CLI option to print all field names found across every entry, one per line. Scans the entire sitemap and outputs the union of all keys. Compatible with `--filter` and `--filter-regex`. Cannot be combined with `--format`, `--fields`, `--cap`, or `--count`.
- `SitemapEntry` now typed with `[key: string]: unknown` to reflect that sitemap extension fields (e.g. `image:image`, `news:news`) are passed through as-is from the XML parser.

---

## [1.4.0] - 2026-04-09

### Breaking Changes
- `--tsv` flag removed. Use `--format tsv` and `--format json` instead.

### Added
- `headers` library option to pass custom HTTP headers with every request
- `cap` library option to stop collecting after a given number of entries
- `--format <tsv|json>` CLI option unifying output format selection
- `--cap <n>` CLI option corresponding to `cap`

---

## [1.3.0] - 2026-04-08

### Breaking Changes
- `loc` changed from `string[]` to `string`

### Added
- `--filter-regex` CLI option for regex-based URL filtering
