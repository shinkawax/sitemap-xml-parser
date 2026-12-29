'use strict';

const http = require('http');
const https = require('https');
const zlib = require('zlib');
const { URL } = require('url');
const Pacer = require('./pacer');
const parseXml = require('./parse-xml');

const MAX_INDEX_DEPTH = 10;
const THROTTLE_CODES = [429, 503];
const MAX_RETRIES = 3;
const FIRST_RETRY_WAIT_MS = 1000;
const MAX_RETRY_AFTER_MS = 60000;
const MAX_FAILED_RETRIES_IN_A_ROW = 3;

function assertOption(name, valid, expected) {
    if (!valid) throw new RangeError(`Invalid option "${name}": must be ${expected}`);
}

/** Milliseconds requested by a Retry-After header (seconds or HTTP date), or null if absent or invalid. */
function parseRetryAfter(value) {
    if (value === undefined) return null;
    if (/^\d+$/.test(value.trim())) return Number(value) * 1000;
    const time = Date.parse(value);
    return Number.isNaN(time) ? null : Math.max(0, time - Date.now());
}

/** URLs in a parsed <loc>, which is an object if it has attributes and an array if it is repeated. */
function locsOf(value) {
    return [value].flat()
        .map(loc => (typeof loc === 'string' ? loc : loc?._ ?? '').trim())
        .filter(Boolean);
}

class SitemapXMLParser {
    constructor(url, options = {}) {
        this.siteMapUrl = url;
        this.delayTime = options.delay ?? 1000;
        this.limit = options.limit ?? 10;
        this.timeout = options.timeout ?? 30000;
        this.cap = options.cap ?? Infinity;
        assertOption('delay', Number.isFinite(this.delayTime) && this.delayTime >= 0, 'a non-negative number');
        assertOption('limit', this.limit === Infinity || (Number.isInteger(this.limit) && this.limit >= 1), 'a positive integer');
        assertOption('timeout', Number.isFinite(this.timeout) && this.timeout >= 0, 'a non-negative number');
        assertOption('cap', this.cap === Infinity || (Number.isInteger(this.cap) && this.cap >= 0), 'a non-negative integer');
        this.headers = options.headers ?? {};
        this.strict = options.strict ?? false;
        this.onError = options.onError || null;
        this.onEntry = options.onEntry || null;
        this.urlArray = [];
        this._aborted = false;
        this._visited = new Set();
        this._failedRetriesInARow = 0;
        this._pacer = new Pacer(this.limit, this.delayTime);
        this._cancelRequests = new Set();
    }

    abort() {
        this._aborted = true;
        this._stop();
    }

    /** Drop the waiting and running requests. They are not reported as errors. */
    _stop() {
        this._pacer.stop();
        this._cancelRequests.forEach(cancel => cancel());
    }

    async fetch() {
        this._aborted = false;
        this.urlArray = [];
        this._visited = new Set();
        this._failedRetriesInARow = 0;
        this._pacer = new Pacer(this.limit, this.delayTime);
        this._markVisited(this.siteMapUrl);
        try {
            await this._fetchRoot();
        } finally {
            // If a callback threw, do not keep requesting the remaining sitemaps.
            this._stop();
        }
        if (this.urlArray.length > this.cap) this.urlArray.length = this.cap;
        return this.urlArray;
    }

    async _fetchRoot() {
        if (this._isRobotsTxt(this.siteMapUrl)) {
            await this._fetchFromRobotsTxt(this.siteMapUrl);
        } else {
            const indexBody = await this.getBodyFromURL(this.siteMapUrl);
            if (indexBody === null || this._isDone()) return;
            const indexXML = await this.executeParseXml(this.siteMapUrl, indexBody);
            if (indexXML === null) return;
            await this.getURLFromXML(indexXML, this.siteMapUrl);
        }
    }

    _isDone() {
        return this._aborted || this.urlArray.length >= this.cap;
    }

    /**
     * Record a sitemap URL as visited.
     * Returns false if it was already visited during this fetch(), which
     * prevents endless loops when sitemap indexes reference each other.
     */
    _markVisited(url) {
        const key = URL.canParse(url) ? new URL(url).href : url;
        if (this._visited.has(key)) return false;
        this._visited.add(key);
        return true;
    }

    _isRobotsTxt(url) {
        try {
            return new URL(url).pathname.endsWith('/robots.txt');
        } catch {
            return false;
        }
    }

    _parseRobotsTxtSitemaps(body) {
        const urls = [];
        for (const line of body.split(/\r?\n/)) {
            const match = line.match(/^Sitemap:\s*(\S+)/i);
            if (match) urls.push(match[1]);
        }
        return urls;
    }

    async _fetchFromRobotsTxt(url) {
        const body = await this.getBodyFromURL(url);
        if (body === null) return;
        const sitemapUrls = this._parseRobotsTxtSitemaps(body);
        if (sitemapUrls.length === 0) {
            this._handleStrictError(url, new Error('No Sitemap directives found in robots.txt'));
            return;
        }
        await this._fetchSitemaps(sitemapUrls, 0);
    }

    /** Fetch the given sitemaps and collect their URLs. The pacer limits how many run at once. */
    async _fetchSitemaps(urls, depth) {
        if (this._isDone()) return;
        await Promise.all(
            urls.filter(url => this._markVisited(url)).map(async (url) => {
                const body = await this.getBodyFromURL(url);
                if (body === null || this._isDone()) return;
                const xml = await this.executeParseXml(url, body);
                if (xml === null || this._isDone()) return;
                await this.getURLFromXML(xml, url, depth);
            })
        );
    }

    /**
     * Collect URLs from parsed XML.
     * If the XML is a sitemap index, follow each child sitemap.
     * Indexes nested deeper than MAX_INDEX_DEPTH are skipped.
     */
    async getURLFromXML(xml, sourceUrl = this.siteMapUrl, depth = 0) {
        if (xml.sitemapindex && xml.sitemapindex.sitemap) {
            if (depth >= MAX_INDEX_DEPTH) {
                this._handleStrictError(sourceUrl, new Error(`Sitemap indexes nested too deeply (max ${MAX_INDEX_DEPTH})`));
                return;
            }
            const sitemapList = [].concat(xml.sitemapindex.sitemap);
            const urls = sitemapList.flatMap(s => locsOf(s.loc));
            await this._fetchSitemaps(urls, depth + 1);
        }

        if (xml.urlset && xml.urlset.url) {
            const urlList = [].concat(xml.urlset.url);
            for (const entry of urlList) {
                // A <url> with several <loc> yields one entry for each.
                for (const loc of locsOf(entry.loc)) {
                    if (this._isDone()) break;
                    const result = { ...entry, loc };
                    this.urlArray.push(result);
                    if (this.onEntry) this.onEntry(result);
                }
                if (this._isDone()) break;
            }
            if (this._isDone()) this._stop();
        }
    }

    /**
     * Fetch body from a URL.
     * Only http:// and https:// are supported.
     * Follows redirects up to 5 times, decompresses gzip automatically.
     * Waits for a free request slot, and retries when the server is throttling.
     * Returns null and calls onError on failure.
     * Also returns null when the fetch was stopped while waiting.
     */
    async getBodyFromURL(url) {
        if (!url.startsWith('http://') && !url.startsWith('https://')) {
            this._handleError(url, new Error(`Unsupported protocol: ${url}`));
            return null;
        }
        const pacer = this._pacer;
        let turn = pacer.acquire();
        for (let attempt = 0; ; attempt++) {
            const ticket = await turn;
            if (ticket === null || pacer.stopped) return null;
            let throttled = null;
            const body = await this._fetchWithRedirect(url, url, 0, this.headers, (retryAfter) => {
                const waitMs = parseRetryAfter(retryAfter) ?? FIRST_RETRY_WAIT_MS * 2 ** attempt;
                const retry = attempt < MAX_RETRIES && waitMs <= MAX_RETRY_AFTER_MS && !this._isRetryPointless();
                throttled = { waitMs, retry };
                return throttled.retry;
            });
            if (throttled) {
                // Only the first rejection slows down, so one broken URL cannot do it repeatedly.
                if (attempt === 0) pacer.slowDown(ticket);
                if (throttled.retry) pacer.pause(throttled.waitMs);
                if (attempt === MAX_RETRIES) this._failedRetriesInARow++;
            } else if (!this._isRetryPointless()) {
                this._failedRetriesInARow = 0;
            }
            // Queue the retry before giving the slot back, so that it goes ahead of the other sitemaps.
            if (throttled?.retry) turn = pacer.acquire(true);
            pacer.release();
            if (!throttled?.retry) return body;
        }
    }

    /** Once several sitemaps in a row failed despite retries, the rest of the run does without them. */
    _isRetryPointless() {
        return this._failedRetriesInARow >= MAX_FAILED_RETRIES_IN_A_ROW;
    }

    /**
     * `onThrottle` receives the Retry-After header of a 429/503 response.
     * If it returns true, null is returned without calling onError.
     */
    _fetchWithRedirect(originalUrl, currentUrl, redirectCount, headers, onThrottle) {
        return new Promise((resolve) => {
            let settled = false;
            let req = null;
            const cancel = () => {
                settled = true;
                resolve(null);
                req.destroy();
            };
            const failOnce = (url, err) => {
                if (settled) return;
                settled = true;
                this._handleError(url, err);
                resolve(null);
            };

            let parsedUrl;
            try {
                parsedUrl = new URL(currentUrl);
            } catch (err) {
                failOnce(originalUrl, err);
                return;
            }

            const transport = parsedUrl.protocol === 'https:' ? https : http;

            req = transport.get(currentUrl, { headers }, (res) => {
                const REDIRECT_CODES = [301, 302, 303, 307, 308];
                if (REDIRECT_CODES.includes(res.statusCode)) {
                    res.resume();
                    const location = res.headers['location'];
                    if (!location) {
                        failOnce(originalUrl, new Error(`HTTP ${res.statusCode} with no Location header`));
                        return;
                    }
                    if (redirectCount >= 5) {
                        failOnce(originalUrl, new Error('Too many redirects (max 5)'));
                        return;
                    }
                    if (!URL.canParse(location, currentUrl)) {
                        failOnce(originalUrl, new Error(`Invalid redirect location: ${location}`));
                        return;
                    }
                    const nextUrl = new URL(location, currentUrl);
                    if (nextUrl.protocol !== 'http:' && nextUrl.protocol !== 'https:') {
                        failOnce(originalUrl, new Error(`Unsupported protocol in redirect: ${nextUrl.href}`));
                        return;
                    }
                    settled = true;
                    const sameOrigin = nextUrl.origin === parsedUrl.origin;
                    resolve(this._fetchWithRedirect(originalUrl, nextUrl.href, redirectCount + 1, sameOrigin ? headers : {}, onThrottle));
                    return;
                }

                if (THROTTLE_CODES.includes(res.statusCode) && onThrottle(res.headers['retry-after'])) {
                    res.resume();
                    settled = true;
                    resolve(null);
                    return;
                }

                if (res.statusCode < 200 || res.statusCode >= 300) {
                    res.resume();
                    failOnce(originalUrl, new Error(`HTTP ${res.statusCode}`));
                    return;
                }
                const chunks = [];
                res.on('data', chunk => chunks.push(chunk));
                res.on('end', () => {
                    const buf = Buffer.concat(chunks);
                    // Detect gzip by magic bytes: a .gz URL may be served already decompressed.
                    if (buf[0] === 0x1f && buf[1] === 0x8b) {
                        zlib.gunzip(buf, (err, result) => {
                            if (err) {
                                failOnce(originalUrl, err);
                            } else {
                                settled = true;
                                resolve(result.toString());
                            }
                        });
                    } else {
                        settled = true;
                        resolve(buf.toString());
                    }
                });
                res.on('error', (err) => {
                    failOnce(originalUrl, err);
                });
            });

            this._cancelRequests.add(cancel);
            req.on('close', () => this._cancelRequests.delete(cancel));

            req.setTimeout(this.timeout, () => {
                req.destroy(new Error(`Timeout after ${this.timeout}ms`));
            });

            req.on('error', (err) => {
                failOnce(originalUrl, err);
            });
        });
    }

    /**
     * Parse XML string. Calls onError if it is malformed, and returns what precedes the error.
     * Returns null when there is nothing to read or the document is not a sitemap.
     */
    async executeParseXml(url, xml) {
        const { document: result, error } = parseXml(xml);
        if (error) this._handleError(url, error);
        if (!result) {
            if (!error) this._handleStrictError(url, new Error('Empty response'));
            return null;
        }
        if (!('urlset' in result) && !('sitemapindex' in result)) {
            if (!error) this._handleStrictError(url, new Error(`Not a sitemap: unexpected root element <${Object.keys(result)[0]}>`));
            return null;
        }
        return result;
    }

    _handleError(url, err) {
        if (this.onError) this.onError(url, err);
    }

    /** Report content that yields no URLs but did not fail; silent unless strict. */
    _handleStrictError(url, err) {
        if (this.strict) this._handleError(url, err);
    }
}

module.exports = SitemapXMLParser;
