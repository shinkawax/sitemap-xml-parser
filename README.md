# sitemap-xml-parser

Parses sitemap XML files and returns all listed URLs. Can be used as a CLI tool or a Node.js library.

- Follows sitemap index files recursively and decompresses gzip automatically
- Accepts a `robots.txt` URL and fetches every sitemap listed in it
- Supports custom request headers, concurrency control, and request timeouts
- **CLI:** outputs plain URLs, TSV, or JSON with configurable field selection (`--fields`)
- **CLI:** filters URLs by substring or regular expression

## Installation

```
npm install sitemap-xml-parser
```

## CLI

Run without installing via `npx`:

```sh
npx sitemap-xml-parser <url> [options]
```

Or, after installing globally (`npm install -g sitemap-xml-parser`):

```sh
sitemap-xml-parser <url> [options]
```

Fetched URLs are printed to stdout, one per line. Errors are printed to stderr. See [Options](#options) for available flags.

## Examples

```sh
# Print all URLs
npx sitemap-xml-parser https://example.com/sitemap.xml

# Print all URLs from every sitemap listed in robots.txt
npx sitemap-xml-parser https://example.com/robots.txt

# Save URLs to a file, errors to a log
npx sitemap-xml-parser https://example.com/sitemap.xml > urls.txt 2> errors.log

# Count URLs
npx sitemap-xml-parser https://example.com/sitemap.xml --count

# Stop after 100 entries
npx sitemap-xml-parser https://example.com/sitemap.xml --cap 100

# Filter and count
npx sitemap-xml-parser https://example.com/sitemap.xml --filter "blog" --count

# Filter by regular expression
npx sitemap-xml-parser https://example.com/sitemap.xml --filter-regex "blog/[0-9]{4}/"

# Output as TSV (loc, lastmod, changefreq, priority)
npx sitemap-xml-parser https://example.com/sitemap.xml --format tsv

# List all fields in the sitemap, then output the ones you need
npx sitemap-xml-parser https://example.com/sitemap.xml --list-fields
npx sitemap-xml-parser https://example.com/sitemap.xml --format tsv --fields loc,image:image
```

## Options

### CLI

| Flag                    | Default | Description                                                                 |
|-------------------------|---------|-----------------------------------------------------------------------------|
| `--delay <ms>`          | `1000`  | Milliseconds each slot rests after a fetch. `0` disables it. See [Speed and server load](#speed-and-server-load). |
| `--limit <n>`           | `10`    | Maximum number of concurrent fetches. |
| `--timeout <ms>`        | `30000` | Milliseconds before a request is aborted. |
| `--cap <n>`             | —       | Stop after collecting this many URL entries. |
| `--header <Name: Value>`| —       | Add a request header, e.g. `--header "User-Agent: MyBot/1.0"`. Repeatable. |
| `--filter <str>`        | —       | Only output URLs whose `loc` contains the given string. |
| `--filter-regex <regex>`| —       | Only output URLs whose `loc` matches the given regular expression. |
| `--format <fmt>`        | —       | `tsv` (with a header row) or `json` (an array of entry objects). |
| `--fields <f1,f2,...>`  | —       | Fields to output. Requires `--format`. Defaults to `loc,lastmod,changefreq,priority` for `tsv` and all fields for `json`. Nested values are written as JSON in TSV. |
| `--list-fields`         | —       | Print all field names found in the sitemap, one per line. Cannot be combined with `--format`, `--fields`, `--cap`, or `--count`. |
| `--count`               | —       | Print only the total number of URLs. |
| `--strict`              | —       | Treat empty or non-sitemap responses, `robots.txt` without `Sitemap:` directives, and indexes nested more than 10 levels deep as errors (exit code 1). Ignored by default. |

### Library

| Option    | Type       | Default | Description                        |
|-----------|------------|---------|------------------------------------|
| `delay`   | `number`   | `1000`  | Same as `--delay`.                 |
| `limit`   | `number`   | `10`    | Same as `--limit`.                 |
| `timeout` | `number`   | `30000` | Same as `--timeout`.               |
| `cap`     | `number`   | —       | Same as `--cap`. |
| `headers` | `object`   | —       | Key-value map of request headers. Same as repeated `--header`. |
| `strict`  | `boolean`  | `false` | Same as `--strict`, but reported via `onError`. |
| `onError` | `function` | —       | Called as `onError(url, error)` when a fetch or parse fails. The entry is skipped regardless. |
| `onEntry` | `function` | —       | Called as `onEntry(entry)` each time a URL entry is parsed. `entry` has the same shape as the objects returned by `fetch()`. |

## Features

- Follows nested sitemap indexes up to 10 levels deep. Each sitemap is fetched only once, so circular references are safe
- Detects gzip from the response content, whatever the file extension
- Follows up to 5 redirects. Custom headers are not sent to other origins

## Speed and server load

At most `limit` sitemaps are fetched at once, and each slot rests for `delay` ms after a fetch: about 10 requests per second at most by default. To go faster, lower `delay` first (e.g. `--delay 200`), then raise `limit`.

On a 429 or 503 response, all fetches pause for `Retry-After` (or 1, 2, then 4 seconds) and concurrency is halved for the rest of the run. Each sitemap is retried up to 3 times. There is no retry if `Retry-After` exceeds 60 seconds, or once 3 sitemaps in a row have failed despite retries.

Entries are returned in the order their sitemaps finish loading.

## Usage

```js
const SitemapXMLParser = require('sitemap-xml-parser');

const parser = new SitemapXMLParser('https://example.com/sitemap.xml');

(async () => {
    const urls = await parser.fetch();
    urls.forEach(entry => {
        console.log(entry.loc);
    });
})();
```

### Error handling with `onError`

Failed URLs are skipped. Use `onError` to inspect them:

```js
const parser = new SitemapXMLParser('https://example.com/sitemap.xml', {
    onError: (url, err) => {
        console.error(`Skipped ${url}: ${err.message}`);
    },
});
```

Responses that are not sitemaps yield no URLs and no error unless `strict` is `true`.

Invalid option values (e.g. `limit: 0`) throw a `RangeError` from the constructor.

### TypeScript

```ts
import SitemapXMLParser = require('sitemap-xml-parser');
// or, with esModuleInterop:
// import SitemapXMLParser from 'sitemap-xml-parser';
```

## Return value

`fetch()` resolves to an array of entries with all fields present in the source XML:

```js
[
  {
    loc:        'https://example.com/page1',
    lastmod:    '2024-01-01',
    changefreq: 'weekly',
    priority:   '0.8',
  },
  // ...
]
```

`loc` is always a string; other fields are `undefined` when absent. Extension fields such as `image:image` are included as parsed, with nested elements as objects.
