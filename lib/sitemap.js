'use strict';

const http = require('http');
const https = require('https');
const xml2js = require('xml2js');
const zlib = require('zlib');
const { URL } = require('url');

const MAX_INDEX_DEPTH = 10;

function assertOption(name, valid, expected) {
    if (!valid) throw new RangeError(`Invalid option "${name}": must be ${expected}`);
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
        this.parser = new xml2js.Parser({ explicitArray: false, trim: true });
    }

    abort() {
        this._aborted = true;
    }

    async fetch() {
        this._aborted = false;
        this.urlArray = [];
        this._visited = new Set();
        this._markVisited(this.siteMapUrl);
        if (this._isRobotsTxt(this.siteMapUrl)) {
            await this._fetchFromRobotsTxt(this.siteMapUrl);
        } else {
            const indexBody = await this.getBodyFromURL(this.siteMapUrl);
            if (indexBody === null) return this.urlArray;
            const indexXML = await this.executeParseXml(this.siteMapUrl, indexBody);
            if (indexXML === null) return this.urlArray;
            await this.getURLFromXML(indexXML, this.siteMapUrl);
        }
        if (this.urlArray.length > this.cap) this.urlArray.length = this.cap;
        return this.urlArray;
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
        for (let i = 0; i < sitemapUrls.length; i += this.limit) {
            if (this.urlArray.length >= this.cap || this._aborted) break;
            const chunk = sitemapUrls.slice(i, i + this.limit);
            await Promise.all(
                chunk.map(async (sitemapUrl) => {
                    if (!this._markVisited(sitemapUrl)) return;
                    const sitemapBody = await this.getBodyFromURL(sitemapUrl);
                    if (sitemapBody === null) return;
                    if (this.urlArray.length >= this.cap || this._aborted) return;
                    const xml = await this.executeParseXml(sitemapUrl, sitemapBody);
                    if (xml === null) return;
                    if (this.urlArray.length >= this.cap || this._aborted) return;
                    await this.getURLFromXML(xml, sitemapUrl);
                })
            );
            if (this._aborted) break;
            if (i + this.limit < sitemapUrls.length) {
                await this._delay(this.delayTime);
            }
        }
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
            const urls = sitemapList.map(s => s.loc).filter(Boolean);

            for (let i = 0; i < urls.length; i += this.limit) {
                if (this.urlArray.length >= this.cap || this._aborted) break;
                const chunk = urls.slice(i, i + this.limit);
                await Promise.all(
                    chunk.map(async (url) => {
                        if (!this._markVisited(url)) return;
                        const body = await this.getBodyFromURL(url);
                        if (body === null) return;
                        if (this.urlArray.length >= this.cap || this._aborted) return;
                        const sitemapData = await this.executeParseXml(url, body);
                        if (sitemapData === null) return;
                        if (this.urlArray.length >= this.cap || this._aborted) return;
                        await this.getURLFromXML(sitemapData, url, depth + 1);
                    })
                );
                if (this._aborted) break;
                if (i + this.limit < urls.length) {
                    await this._delay(this.delayTime);
                }
            }
        }

        if (xml.urlset && xml.urlset.url) {
            const urlList = [].concat(xml.urlset.url);
            for (const entry of urlList) {
                if (entry && entry.loc) {
                    if (this.urlArray.length >= this.cap || this._aborted) break;
                    this.urlArray.push(entry);
                    if (this.onEntry) this.onEntry(entry);
                }
            }
        }
    }

    /**
     * Fetch body from a URL.
     * Only http:// and https:// are supported.
     * Follows redirects up to 5 times, decompresses gzip automatically.
     * Returns null and calls onError on failure.
     */
    getBodyFromURL(url) {
        if (!url.startsWith('http://') && !url.startsWith('https://')) {
            this._handleError(url, new Error(`Unsupported protocol: ${url}`));
            return Promise.resolve(null);
        }
        return this._fetchWithRedirect(url, url, 0);
    }

    _fetchWithRedirect(originalUrl, currentUrl, redirectCount, headers = this.headers) {
        return new Promise((resolve) => {
            let settled = false;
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

            const req = transport.get(currentUrl, { headers }, (res) => {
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
                    resolve(this._fetchWithRedirect(originalUrl, nextUrl.href, redirectCount + 1, sameOrigin ? headers : {}));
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

            req.setTimeout(this.timeout, () => {
                req.destroy(new Error(`Timeout after ${this.timeout}ms`));
            });

            req.on('error', (err) => {
                failOnce(originalUrl, err);
            });
        });
    }

    /**
     * Parse XML string. Returns null and calls onError on parse failure.
     * Also returns null when the document is not a sitemap.
     */
    executeParseXml(url, xml) {
        return new Promise((resolve) => {
            this.parser.parseString(xml, (err, result) => {
                if (err) {
                    this._handleError(url, err);
                    resolve(null);
                } else if (!result) {
                    this._handleStrictError(url, new Error('Empty response'));
                    resolve(null);
                } else if (!('urlset' in result) && !('sitemapindex' in result)) {
                    this._handleStrictError(url, new Error(`Not a sitemap: unexpected root element <${Object.keys(result)[0]}>`));
                    resolve(null);
                } else {
                    resolve(result);
                }
            });
        });
    }

    _handleError(url, err) {
        if (this.onError) this.onError(url, err);
    }

    /** Report content that yields no URLs but did not fail; silent unless strict. */
    _handleStrictError(url, err) {
        if (this.strict) this._handleError(url, err);
    }

    _delay(ms) {
        return new Promise(resolve => setTimeout(resolve, ms));
    }
}

module.exports = SitemapXMLParser;
