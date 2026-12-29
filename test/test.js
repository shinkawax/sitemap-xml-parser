'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { spawn } = require('child_process');
const SitemapXMLParser = require('../index.js');

const CLI_PATH = path.join(__dirname, '../bin/cli.js');

function runCLI(args) {
    return new Promise((resolve) => {
        const child = spawn(process.execPath, [CLI_PATH, ...args]);
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', d => { stdout += d; });
        child.stderr.on('data', d => { stderr += d; });
        child.on('close', code => resolve({ code, stdout, stderr }));
    });
}

// Mock HTTP server
const MOCK_DIR = path.join(__dirname, 'mock');
let BASE_URL;

function startServer() {
    return new Promise((resolve) => {
        const server = http.createServer((req, res) => {
            const filePath = path.join(MOCK_DIR, req.url.replace(/^\//, ''));
            console.log(`  [server] GET ${req.url}`);

            if (!fs.existsSync(filePath)) {
                res.writeHead(404);
                res.end('Not found');
                return;
            }

            const ext = path.extname(filePath);
            if (ext === '.gz') {
                res.setHeader('Content-Type', 'application/x-gzip');
            } else {
                res.setHeader('Content-Type', 'application/xml');
            }
            fs.createReadStream(filePath).pipe(res);
        });

        server.listen(0, '127.0.0.1', () => {
            BASE_URL = `http://127.0.0.1:${server.address().port}`;
            resolve(server);
        });
    });
}

// Inject BASE_URL into the index XML template
function prepareIndexXml() {
    const src = path.join(MOCK_DIR, 'sitemap_index.xml');
    let xml = fs.readFileSync(src, 'utf8');
    xml = xml.replace(/PLACEHOLDER/g, BASE_URL);
    const dest = path.join(MOCK_DIR, 'sitemap_index_resolved.xml');
    fs.writeFileSync(dest, xml);
}

async function runTests(server) {
    let passed = 0;
    let failed = 0;

    function assert(label, condition, detail = '') {
        if (condition) {
            console.log(`  PASS ${label}`);
            passed++;
        } else {
            console.log(`  FAIL ${label}${detail ? ' : ' + detail : ''}`);
            failed++;
        }
    }

    // --- Test 1: Plain sitemap (single XML) ---
    console.log('\nTest 1: Single sitemap (sitemap_1.xml)');
    {
        const parser = new SitemapXMLParser(`${BASE_URL}/sitemap_1.xml`, { delay: 0, limit: 5 });
        const result = await parser.fetch();
        assert('retrieves URLs', result.length === 2, `length=${result.length}`);
        assert('first loc is correct', result[0].loc === 'https://example.com/page1');
        assert('lastmod is present', result[0].lastmod === '2024-01-01');
        assert('changefreq is present', result[0].changefreq === 'weekly');
        assert('priority is present', result[0].priority === '0.8');
    }

    // --- Test 2: Sitemap index (multiple XMLs) ---
    console.log('\nTest 2: Sitemap index (sitemap_index.xml -> 2 files)');
    {
        prepareIndexXml();
        const parser = new SitemapXMLParser(`${BASE_URL}/sitemap_index_resolved.xml`, { delay: 0, limit: 5 });
        const result = await parser.fetch();
        assert('total URL count from child sitemaps', result.length === 3, `length=${result.length}`);
        const locs = result.map(r => r.loc);
        assert('page1 is included', locs.includes('https://example.com/page1'));
        assert('page2 is included', locs.includes('https://example.com/page2'));
        assert('page3 is included', locs.includes('https://example.com/page3'));
    }

    // --- Test 3: Gzipped sitemap ---
    console.log('\nTest 3: Gzipped sitemap (sitemap_2.xml.gz)');
    {
        const parser = new SitemapXMLParser(`${BASE_URL}/sitemap_2.xml.gz`, { delay: 0, limit: 5 });
        const result = await parser.fetch();
        assert('decompresses gz and retrieves URLs', result.length === 1, `length=${result.length}`);
        assert('page3 loc is correct', result[0].loc === 'https://example.com/page3');
    }

    // --- Test 3b: Content-Encoding: gzip decompression ---
    console.log('\nTest 3b: Content-Encoding: gzip decompression');
    {
        const gzipServer = await new Promise((resolve) => {
            const xml = fs.readFileSync(path.join(MOCK_DIR, 'sitemap_1.xml'));
            const srv = http.createServer((req, res) => {
                zlib.gzip(xml, (err, buf) => {
                    if (err) { res.writeHead(500); res.end(); return; }
                    res.writeHead(200, {
                        'Content-Type': 'application/xml',
                        'Content-Encoding': 'gzip',
                    });
                    res.end(buf);
                });
            });
            srv.listen(0, '127.0.0.1', () => resolve(srv));
        });

        const { port } = gzipServer.address();
        const parser = new SitemapXMLParser(`http://127.0.0.1:${port}/sitemap.xml`, { delay: 0 });
        const result = await parser.fetch();
        gzipServer.close();
        assert('decompresses Content-Encoding: gzip and retrieves URLs', result.length === 2, `length=${result.length}`);
        assert('page1 loc is correct', result[0].loc === 'https://example.com/page1');
    }

    // --- Test 4: Default option values ---
    console.log('\nTest 4: Default option values');
    {
        const parser = new SitemapXMLParser(`${BASE_URL}/sitemap_1.xml`, {});
        assert('delayTime defaults to 1000', parser.delayTime === 1000);
        assert('limit defaults to 10', parser.limit === 10);
        assert('timeout defaults to 30000', parser.timeout === 30000);
    }

    // --- Test 5: onError callback on bad URL ---
    console.log('\nTest 5: onError callback on unreachable URL');
    {
        const errors = [];
        const parser = new SitemapXMLParser(`${BASE_URL}/does_not_exist.xml`, {
            delay: 0,
            onError: (url, err) => errors.push({ url, err }),
        });
        const result = await parser.fetch();
        assert('returns empty array on error', result.length === 0, `length=${result.length}`);
        assert('onError is called with the URL', errors.length === 1 && errors[0].url === `${BASE_URL}/does_not_exist.xml`);
    }

    // --- Test 6: delay:0 and limit:1 are not treated as falsy ---
    console.log('\nTest 6: Falsy option values (delay:0, limit:1) are respected');
    {
        const parser = new SitemapXMLParser(`${BASE_URL}/sitemap_1.xml`, { delay: 0, limit: 1 });
        assert('delay:0 sets delayTime to 0', parser.delayTime === 0);
        assert('limit:1 sets limit to 1', parser.limit === 1);
    }

    // --- Test 7: Malformed XML calls onError and returns empty array ---
    console.log('\nTest 7: Malformed XML triggers onError');
    {
        const errors = [];
        const parser = new SitemapXMLParser(`${BASE_URL}/sitemap_bad.xml`, {
            delay: 0,
            onError: (url, err) => errors.push({ url, err }),
        });
        const result = await parser.fetch();
        assert('returns empty array on parse error', result.length === 0, `length=${result.length}`);
        assert('onError is called', errors.length === 1);
        assert('onError receives the URL', errors[0].url === `${BASE_URL}/sitemap_bad.xml`);
    }

    // --- Test 8: limit smaller than the number of child sitemaps ---
    console.log('\nTest 8: limit:1 with 2 child sitemaps');
    {
        prepareIndexXml();
        const parser = new SitemapXMLParser(`${BASE_URL}/sitemap_index_resolved.xml`, { delay: 0, limit: 1 });
        const result = await parser.fetch();
        assert('collects all URLs across multiple batches', result.length === 3, `length=${result.length}`);
        const locs = result.map(r => r.loc);
        assert('page1 is included', locs.includes('https://example.com/page1'));
        assert('page2 is included', locs.includes('https://example.com/page2'));
        assert('page3 is included', locs.includes('https://example.com/page3'));
    }

    // --- Test 9: CLI no args prints usage to stdout ---
    console.log('\nTest 9: CLI - no args prints usage to stdout');
    {
        const { code, stdout } = await runCLI([]);
        assert('exits with non-zero code', code !== 0, `code=${code}`);
        assert('usage is printed to stdout', stdout.includes('Usage: sitemap-xml-parser'));
        assert('options are listed in stdout', stdout.includes('--delay') && stdout.includes('--limit'));
    }

    // --- Test 10: CLI prints URLs one per line ---
    console.log('\nTest 10: CLI - valid URL prints URLs to stdout');
    {
        const { code, stdout, stderr } = await runCLI([`${BASE_URL}/sitemap_1.xml`, '--delay', '0']);
        assert('exits with code 0', code === 0, `code=${code}`);
        assert('no errors on stderr', !stderr.includes('Error:'), `stderr=${stderr}`);
        const lines = stdout.trim().split('\n');
        assert('outputs 2 lines', lines.length === 2, `lines=${lines.length}`);
        assert('page1 is in stdout', lines.includes('https://example.com/page1'));
        assert('page2 is in stdout', lines.includes('https://example.com/page2'));
    }

    // --- Test 11: CLI prints error to stderr for non-existent URL ---
    console.log('\nTest 11: CLI - non-existent URL prints error to stderr');
    {
        const { code, stdout, stderr } = await runCLI([`${BASE_URL}/does_not_exist.xml`, '--delay', '0']);
        assert('exits with non-zero code', code !== 0, `code=${code}`);
        assert('stdout is empty', stdout === '', `stdout=${stdout}`);
        assert('error is printed to stderr', stderr.includes(`${BASE_URL}/does_not_exist.xml`));
    }

    // --- Test 12: CLI accepts --delay and --limit ---
    console.log('\nTest 12: CLI - --delay and --limit options are accepted');
    {
        prepareIndexXml();
        const { code, stdout, stderr } = await runCLI([
            `${BASE_URL}/sitemap_index_resolved.xml`,
            '--delay', '0',
            '--limit', '2',
        ]);
        assert('exits with code 0', code === 0, `code=${code}`);
        assert('no errors on stderr', !stderr.includes('Error:'), `stderr=${stderr}`);
        const lines = stdout.trim().split('\n');
        assert('outputs 3 URLs', lines.length === 3, `lines=${lines.length}`);
    }

    // --- Test 13: CLI --help prints usage to stdout and exits 0 ---
    console.log('\nTest 13: CLI - --help prints usage to stdout');
    {
        const { code, stdout } = await runCLI(['--help']);
        assert('exits with code 0', code === 0, `code=${code}`);
        assert('usage is printed to stdout', stdout.includes('Usage: sitemap-xml-parser'));
        assert('options are listed in stdout', stdout.includes('--delay') && stdout.includes('--limit'));
    }

    // --- Test 14: CLI --delay with invalid value exits non-zero with stderr message ---
    console.log('\nTest 14: CLI - invalid --delay value');
    {
        const { code, stderr } = await runCLI([`${BASE_URL}/sitemap_1.xml`, '--delay', 'abc']);
        assert('exits with non-zero code', code !== 0, `code=${code}`);
        assert('error message mentions --delay', stderr.includes('--delay'));
    }

    // --- Test 15: No onError - errors are silently skipped ---
    console.log('\nTest 15: No onError - errors are silently skipped');
    {
        const parser = new SitemapXMLParser(`${BASE_URL}/does_not_exist.xml`, { delay: 0 });
        let threw = false;
        let result;
        try {
            result = await parser.fetch();
        } catch (e) {
            threw = true;
        }
        assert('does not throw', !threw);
        assert('returns empty array', result !== undefined && result.length === 0, `length=${result?.length}`);
    }

    // --- Test 16: URL entry without <loc> is skipped ---
    console.log('\nTest 16: URL entry without <loc> is skipped');
    {
        const parser = new SitemapXMLParser(`${BASE_URL}/sitemap_no_loc.xml`, { delay: 0 });
        const result = await parser.fetch();
        assert('only entry with loc is returned', result.length === 1, `length=${result.length}`);
        assert('returned entry has correct loc', result[0].loc === 'https://example.com/page1');
    }

    // --- Test 17: CLI --timeout option is accepted ---
    console.log('\nTest 17: CLI - --timeout option is accepted');
    {
        const { code, stdout, stderr } = await runCLI([
            `${BASE_URL}/sitemap_1.xml`,
            '--delay', '0',
            '--timeout', '10000',
        ]);
        assert('exits with code 0', code === 0, `code=${code}`);
        assert('no errors on stderr', !stderr.includes('Error:'), `stderr=${stderr}`);
        const lines = stdout.trim().split('\n');
        assert('outputs 2 URLs', lines.length === 2, `lines=${lines.length}`);
    }

    // --- Test 18: CLI --timeout with invalid value exits non-zero ---
    console.log('\nTest 18: CLI - invalid --timeout value');
    {
        const { code, stderr } = await runCLI([`${BASE_URL}/sitemap_1.xml`, '--timeout', 'abc']);
        assert('exits with non-zero code', code !== 0, `code=${code}`);
        assert('error message mentions --timeout', stderr.includes('--timeout'));
    }

    // --- Test 19: fetch() called twice on same instance does not accumulate results ---
    console.log('\nTest 19: fetch() called twice returns same result (no accumulation)');
    {
        const parser = new SitemapXMLParser(`${BASE_URL}/sitemap_1.xml`, { delay: 0 });
        const first = await parser.fetch();
        const second = await parser.fetch();
        assert('first call returns 2 URLs', first.length === 2, `length=${first.length}`);
        assert('second call also returns 2 URLs', second.length === 2, `length=${second.length}`);
    }

    // --- Test 20: CLI --delay / --limit / --timeout without value show specific error ---
    console.log('\nTest 20: CLI - missing value for --delay / --limit / --timeout');
    {
        const { code: c1, stderr: e1 } = await runCLI([`${BASE_URL}/sitemap_1.xml`, '--delay']);
        assert('--delay without value exits non-zero', c1 !== 0, `code=${c1}`);
        assert('--delay error says "requires a value"', e1.includes('requires a value'), `stderr=${e1}`);

        const { code: c2, stderr: e2 } = await runCLI([`${BASE_URL}/sitemap_1.xml`, '--limit']);
        assert('--limit without value exits non-zero', c2 !== 0, `code=${c2}`);
        assert('--limit error says "requires a value"', e2.includes('requires a value'), `stderr=${e2}`);

        const { code: c3, stderr: e3 } = await runCLI([`${BASE_URL}/sitemap_1.xml`, '--timeout']);
        assert('--timeout without value exits non-zero', c3 !== 0, `code=${c3}`);
        assert('--timeout error says "requires a value"', e3.includes('requires a value'), `stderr=${e3}`);
    }

    // --- Test 22: Single redirect (301) is followed ---
    console.log('\nTest 22: Single redirect (301) is followed');
    {
        const redirectServer = await new Promise((resolve) => {
            let target;
            const srv = http.createServer((req, res) => {
                if (req.url === '/redirect') {
                    res.writeHead(301, { Location: target });
                    res.end();
                } else {
                    res.writeHead(200, { 'Content-Type': 'application/xml' });
                    res.end(fs.readFileSync(path.join(MOCK_DIR, 'sitemap_1.xml')));
                }
            });
            srv.listen(0, '127.0.0.1', () => {
                const { port } = srv.address();
                target = `http://127.0.0.1:${port}/sitemap_1.xml`;
                resolve(srv);
            });
        });

        const { port } = redirectServer.address();
        const parser = new SitemapXMLParser(`http://127.0.0.1:${port}/redirect`, { delay: 0 });
        const result = await parser.fetch();
        redirectServer.close();
        assert('follows 301 redirect and retrieves URLs', result.length === 2, `length=${result.length}`);
        assert('page1 is present after redirect', result[0].loc === 'https://example.com/page1');
    }

    // --- Test 23: Too many redirects triggers onError ---
    console.log('\nTest 23: Too many redirects (> 5) triggers onError');
    {
        const loopServer = await new Promise((resolve) => {
            const srv = http.createServer((req, res) => {
                const { port } = srv.address();
                res.writeHead(302, { Location: `http://127.0.0.1:${port}/loop` });
                res.end();
            });
            srv.listen(0, '127.0.0.1', () => resolve(srv));
        });

        const { port } = loopServer.address();
        const errors = [];
        const parser = new SitemapXMLParser(`http://127.0.0.1:${port}/loop`, {
            delay: 0,
            onError: (url, err) => errors.push({ url, err }),
        });
        const result = await parser.fetch();
        loopServer.close();
        assert('returns empty array on too many redirects', result.length === 0, `length=${result.length}`);
        assert('onError is called', errors.length === 1);
        assert('error message mentions max 5', errors[0].err.message.includes('max 5'));
    }

    // --- Test 24: Relative Location header is resolved correctly ---
    console.log('\nTest 24: Relative Location header in redirect');
    {
        const relServer = await new Promise((resolve) => {
            const srv = http.createServer((req, res) => {
                if (req.url === '/old/sitemap') {
                    res.writeHead(302, { Location: '/sitemap_1.xml' });
                    res.end();
                } else {
                    res.writeHead(200, { 'Content-Type': 'application/xml' });
                    res.end(fs.readFileSync(path.join(MOCK_DIR, 'sitemap_1.xml')));
                }
            });
            srv.listen(0, '127.0.0.1', () => resolve(srv));
        });

        const { port } = relServer.address();
        const parser = new SitemapXMLParser(`http://127.0.0.1:${port}/old/sitemap`, { delay: 0 });
        const result = await parser.fetch();
        relServer.close();
        assert('resolves relative Location and retrieves URLs', result.length === 2, `length=${result.length}`);
    }

    // --- Test 25: onEntry is called for each parsed entry ---
    console.log('\nTest 25: onEntry is called for each parsed entry');
    {
        const seen = [];
        const parser = new SitemapXMLParser(`${BASE_URL}/sitemap_1.xml`, {
            delay: 0,
            onEntry: (entry) => seen.push(entry),
        });
        const result = await parser.fetch();
        assert('onEntry called twice for 2 entries', seen.length === 2, `count=${seen.length}`);
        assert('onEntry entry matches fetch() result', seen[0] === result[0]);
        assert('fetch() still returns full array', result.length === 2, `length=${result.length}`);
    }

    // --- Test 26: onEntry receives entries in order across sitemap index ---
    console.log('\nTest 26: onEntry fires in order across sitemap index');
    {
        prepareIndexXml();
        const locs = [];
        const parser = new SitemapXMLParser(`${BASE_URL}/sitemap_index_resolved.xml`, {
            delay: 0,
            onEntry: (entry) => locs.push(entry.loc),
        });
        const result = await parser.fetch();
        assert('onEntry called for all 3 entries', locs.length === 3, `count=${locs.length}`);
        assert('fetch() still returns 3 entries', result.length === 3, `length=${result.length}`);
        assert('page1 received via onEntry', locs.includes('https://example.com/page1'));
        assert('page3 received via onEntry', locs.includes('https://example.com/page3'));
    }

    // --- Test 27: onEntry not set — no error, fetch() works normally ---
    console.log('\nTest 27: onEntry omitted — fetch() works unchanged');
    {
        const parser = new SitemapXMLParser(`${BASE_URL}/sitemap_1.xml`, { delay: 0 });
        const result = await parser.fetch();
        assert('returns 2 entries without onEntry', result.length === 2, `length=${result.length}`);
    }

    // --- Test 28: entries skipped by loc filter are NOT passed to onEntry ---
    console.log('\nTest 28: Entries without <loc> are not passed to onEntry');
    {
        const seen = [];
        const parser = new SitemapXMLParser(`${BASE_URL}/sitemap_no_loc.xml`, {
            delay: 0,
            onEntry: (entry) => seen.push(entry),
        });
        const result = await parser.fetch();
        assert('only 1 entry passed to onEntry', seen.length === 1, `count=${seen.length}`);
        assert('fetch() returns 1 entry', result.length === 1, `length=${result.length}`);
    }

    // --- Test 29: CLI --format tsv outputs header and tab-separated entries ---
    console.log('\nTest 29: CLI - --format tsv outputs header and entries as TSV');
    {
        const { code, stdout, stderr } = await runCLI([`${BASE_URL}/sitemap_1.xml`, '--delay', '0', '--format', 'tsv']);
        assert('exits with code 0', code === 0, `code=${code}`);
        assert('no errors on stderr', !stderr.includes('Error:'), `stderr=${stderr}`);
        const lines = stdout.split('\n').slice(0, -1);
        assert('outputs 3 lines (header + 2 entries)', lines.length === 3, `lines=${lines.length}`);
        assert('first line is header', lines[0] === 'loc\tlastmod\tchangefreq\tpriority', `header=${JSON.stringify(lines[0])}`);
        const [loc1, lastmod1, changefreq1, priority1] = lines[1].split('\t');
        assert('entry loc is correct', loc1 === 'https://example.com/page1', `loc=${loc1}`);
        assert('entry lastmod is correct', lastmod1 === '2024-01-01', `lastmod=${lastmod1}`);
        assert('entry changefreq is correct', changefreq1 === 'weekly', `changefreq=${changefreq1}`);
        assert('entry priority is correct', priority1 === '0.8', `priority=${priority1}`);
    }

    // --- Test 30: CLI --format tsv uses empty string for missing fields ---
    console.log('\nTest 30: CLI - --format tsv uses empty string for missing fields');
    {
        const { code, stdout } = await runCLI([`${BASE_URL}/sitemap_minimal.xml`, '--delay', '0', '--format', 'tsv']);
        assert('exits with code 0', code === 0, `code=${code}`);
        const lines = stdout.split('\n').slice(0, -1);
        assert('outputs 2 lines (header + 1 entry)', lines.length === 2, `lines=${lines.length}`);
        const fields = lines[1].split('\t');
        assert('loc is present', fields[0] === 'https://example.com/minimal', `loc=${fields[0]}`);
        assert('lastmod is empty', fields[1] === '', `lastmod=${JSON.stringify(fields[1])}`);
        assert('changefreq is empty', fields[2] === '', `changefreq=${JSON.stringify(fields[2])}`);
        assert('priority is empty', fields[3] === '', `priority=${JSON.stringify(fields[3])}`);
    }

    // --- Test 30b: CLI error is compressed to one line ---
    console.log('\nTest 30b: CLI - multiline error message is compressed to one line');
    {
        const { code, stderr } = await runCLI([`${BASE_URL}/sitemap_bad.xml`, '--delay', '0']);
        assert('exits with non-zero code', code !== 0, `code=${code}`);
        const errorLines = stderr.split('\n').filter(l => l.startsWith('Error:'));
        assert('error fits on one line', errorLines.length === 1, `errorLines=${JSON.stringify(errorLines)}`);
        assert('error line has no internal newlines', !errorLines[0].includes('\n'));
    }

    // --- Test 31: CLI --filter matches substring of loc ---
    console.log('\nTest 31: CLI - --filter returns only matching URLs');
    {
        const { code, stdout, stderr } = await runCLI([`${BASE_URL}/sitemap_1.xml`, '--delay', '0', '--filter', 'page1']);
        assert('exits with code 0', code === 0, `code=${code}`);
        assert('no errors on stderr', !stderr.includes('Error:'), `stderr=${stderr}`);
        const lines = stdout.trim().split('\n');
        assert('outputs 1 line', lines.length === 1, `lines=${lines.length}`);
        assert('matched URL is page1', lines[0] === 'https://example.com/page1', `line=${lines[0]}`);
    }

    // --- Test 32: CLI --filter with no matches exits 0 and outputs nothing ---
    console.log('\nTest 32: CLI - --filter with no matches outputs nothing');
    {
        const { code, stdout, stderr } = await runCLI([`${BASE_URL}/sitemap_1.xml`, '--delay', '0', '--filter', 'blog']);
        assert('exits with code 0', code === 0, `code=${code}`);
        assert('stdout is empty', stdout === '', `stdout=${JSON.stringify(stdout)}`);
        assert('no errors on stderr', !stderr.includes('Error:'), `stderr=${stderr}`);
    }

    // --- Test 33: CLI --filter matches multiple URLs ---
    console.log('\nTest 33: CLI - --filter matching multiple URLs');
    {
        const { code, stdout } = await runCLI([`${BASE_URL}/sitemap_1.xml`, '--delay', '0', '--filter', 'page']);
        assert('exits with code 0', code === 0, `code=${code}`);
        const lines = stdout.trim().split('\n');
        assert('outputs 2 lines', lines.length === 2, `lines=${lines.length}`);
        assert('page1 is included', lines.includes('https://example.com/page1'));
        assert('page2 is included', lines.includes('https://example.com/page2'));
    }

    // --- Test 34: CLI --filter --count returns filtered count ---
    console.log('\nTest 34: CLI - --filter --count returns filtered count');
    {
        const { code, stdout } = await runCLI([`${BASE_URL}/sitemap_1.xml`, '--delay', '0', '--filter', 'page1', '--count']);
        assert('exits with code 0', code === 0, `code=${code}`);
        assert('outputs count of 1', stdout.trim() === '1', `stdout=${JSON.stringify(stdout)}`);
    }

    // --- Test 35: CLI --filter --format tsv outputs header and filtered entries ---
    console.log('\nTest 35: CLI - --filter --format tsv outputs filtered entries as TSV');
    {
        const { code, stdout } = await runCLI([`${BASE_URL}/sitemap_1.xml`, '--delay', '0', '--filter', 'page1', '--format', 'tsv']);
        assert('exits with code 0', code === 0, `code=${code}`);
        const lines = stdout.split('\n').slice(0, -1);
        assert('outputs 2 lines (header + 1 entry)', lines.length === 2, `lines=${lines.length}`);
        assert('first line is header', lines[0] === 'loc\tlastmod\tchangefreq\tpriority', `header=${JSON.stringify(lines[0])}`);
        assert('entry loc is page1', lines[1].split('\t')[0] === 'https://example.com/page1');
    }

    // --- Test 36: CLI --filter without value exits non-zero ---
    console.log('\nTest 36: CLI - --filter without value exits non-zero');
    {
        const { code, stderr } = await runCLI([`${BASE_URL}/sitemap_1.xml`, '--filter']);
        assert('exits with non-zero code', code !== 0, `code=${code}`);
        assert('error message mentions --filter', stderr.includes('--filter'), `stderr=${stderr}`);
        assert('error says "requires a value"', stderr.includes('requires a value'), `stderr=${stderr}`);
    }

    // --- Test 37: CLI --filter-regex matches by regex ---
    console.log('\nTest 37: CLI - --filter-regex returns only matching URLs');
    {
        const { code, stdout, stderr } = await runCLI([`${BASE_URL}/sitemap_1.xml`, '--delay', '0', '--filter-regex', 'page[12]']);
        assert('exits with code 0', code === 0, `code=${code}`);
        assert('no errors on stderr', !stderr.includes('Error:'), `stderr=${stderr}`);
        const lines = stdout.trim().split('\n');
        assert('outputs 2 lines', lines.length === 2, `lines=${lines.length}`);
        assert('page1 is included', lines.includes('https://example.com/page1'));
        assert('page2 is included', lines.includes('https://example.com/page2'));
    }

    // --- Test 38: CLI --filter-regex with no matches outputs nothing ---
    console.log('\nTest 38: CLI - --filter-regex with no matches outputs nothing');
    {
        const { code, stdout, stderr } = await runCLI([`${BASE_URL}/sitemap_1.xml`, '--delay', '0', '--filter-regex', '^https://other']);
        assert('exits with code 0', code === 0, `code=${code}`);
        assert('stdout is empty', stdout === '', `stdout=${JSON.stringify(stdout)}`);
        assert('no errors on stderr', !stderr.includes('Error:'), `stderr=${stderr}`);
    }

    // --- Test 39: CLI --filter-regex with invalid regex exits non-zero ---
    console.log('\nTest 39: CLI - --filter-regex with invalid regex exits non-zero');
    {
        const { code, stderr } = await runCLI([`${BASE_URL}/sitemap_1.xml`, '--filter-regex', '[invalid']);
        assert('exits with non-zero code', code !== 0, `code=${code}`);
        assert('error mentions --filter-regex', stderr.includes('--filter-regex'), `stderr=${stderr}`);
    }

    // --- Test 40: CLI --filter-regex without value exits non-zero ---
    console.log('\nTest 40: CLI - --filter-regex without value exits non-zero');
    {
        const { code, stderr } = await runCLI([`${BASE_URL}/sitemap_1.xml`, '--filter-regex']);
        assert('exits with non-zero code', code !== 0, `code=${code}`);
        assert('error says "requires a value"', stderr.includes('requires a value'), `stderr=${stderr}`);
    }

    // --- Test 41: CLI --filter-regex --count returns filtered count ---
    console.log('\nTest 41: CLI - --filter-regex --count returns filtered count');
    {
        const { code, stdout } = await runCLI([`${BASE_URL}/sitemap_1.xml`, '--delay', '0', '--filter-regex', 'page1', '--count']);
        assert('exits with code 0', code === 0, `code=${code}`);
        assert('outputs count of 1', stdout.trim() === '1', `stdout=${JSON.stringify(stdout)}`);
    }

    // --- Test 42: CLI --filter-regex --count with no matches returns 0 ---
    console.log('\nTest 42: CLI - --filter-regex --count with no matches returns 0');
    {
        const { code, stdout } = await runCLI([`${BASE_URL}/sitemap_1.xml`, '--delay', '0', '--filter-regex', '^https://other', '--count']);
        assert('exits with code 0', code === 0, `code=${code}`);
        assert('outputs count of 0', stdout.trim() === '0', `stdout=${JSON.stringify(stdout)}`);
    }

    // --- Test 43: headers option — custom User-Agent is sent ---
    console.log('\nTest 43: headers option - custom User-Agent is sent');
    {
        let receivedUA;
        const uaServer = await new Promise((resolve) => {
            const xml = fs.readFileSync(path.join(MOCK_DIR, 'sitemap_1.xml'));
            const srv = http.createServer((req, res) => {
                receivedUA = req.headers['user-agent'];
                res.writeHead(200, { 'Content-Type': 'application/xml' });
                res.end(xml);
            });
            srv.listen(0, '127.0.0.1', () => resolve(srv));
        });

        const { port } = uaServer.address();
        const parser = new SitemapXMLParser(`http://127.0.0.1:${port}/sitemap.xml`, {
            delay: 0,
            headers: { 'User-Agent': 'TestBot/9.9' },
        });
        await parser.fetch();
        uaServer.close();
        assert('custom User-Agent is sent', receivedUA === 'TestBot/9.9', `ua=${receivedUA}`);
    }

    // --- Test 44: headers option — no User-Agent is sent by default ---
    console.log('\nTest 44: headers option - no User-Agent sent when not specified');
    {
        let receivedUA;
        const uaServer = await new Promise((resolve) => {
            const xml = fs.readFileSync(path.join(MOCK_DIR, 'sitemap_1.xml'));
            const srv = http.createServer((req, res) => {
                receivedUA = req.headers['user-agent'];
                res.writeHead(200, { 'Content-Type': 'application/xml' });
                res.end(xml);
            });
            srv.listen(0, '127.0.0.1', () => resolve(srv));
        });

        const { port } = uaServer.address();
        const parser = new SitemapXMLParser(`http://127.0.0.1:${port}/sitemap.xml`, { delay: 0 });
        await parser.fetch();
        uaServer.close();
        assert('no default User-Agent is added', receivedUA === undefined, `ua=${receivedUA}`);
    }

    // --- Test 45: headers option — only user-specified headers are sent ---
    console.log('\nTest 45: headers option - only user-specified headers are sent');
    {
        let received = {};
        const hdrServer = await new Promise((resolve) => {
            const xml = fs.readFileSync(path.join(MOCK_DIR, 'sitemap_1.xml'));
            const srv = http.createServer((req, res) => {
                received = req.headers;
                res.writeHead(200, { 'Content-Type': 'application/xml' });
                res.end(xml);
            });
            srv.listen(0, '127.0.0.1', () => resolve(srv));
        });

        const { port } = hdrServer.address();
        const parser = new SitemapXMLParser(`http://127.0.0.1:${port}/sitemap.xml`, {
            delay: 0,
            headers: { 'User-Agent': 'MyBot/1.0', 'X-Custom': 'hello' },
        });
        await parser.fetch();
        hdrServer.close();
        assert('specified User-Agent is sent', received['user-agent'] === 'MyBot/1.0', `ua=${received['user-agent']}`);
        assert('extra header is sent', received['x-custom'] === 'hello', `x-custom=${received['x-custom']}`);
    }

    // --- Test 46: cap — limits entries from a single urlset ---
    console.log('\nTest 46: cap - limits entries from a single urlset');
    {
        const parser = new SitemapXMLParser(`${BASE_URL}/sitemap_1.xml`, { delay: 0, cap: 1 });
        const result = await parser.fetch();
        assert('returns at most 1 entry', result.length === 1, `length=${result.length}`);
        assert('first entry is correct', result[0].loc === 'https://example.com/page1');
    }

    // --- Test 47: cap — limits entries across sitemap index ---
    console.log('\nTest 47: cap - limits entries across sitemap index');
    {
        prepareIndexXml();
        const parser = new SitemapXMLParser(`${BASE_URL}/sitemap_index_resolved.xml`, { delay: 0, cap: 2 });
        const result = await parser.fetch();
        assert('returns at most 2 entries', result.length <= 2, `length=${result.length}`);
    }

    // --- Test 48: cap — onEntry only fires for collected entries ---
    console.log('\nTest 48: cap - onEntry only fires for collected entries');
    {
        const seen = [];
        const parser = new SitemapXMLParser(`${BASE_URL}/sitemap_1.xml`, {
            delay: 0,
            cap: 1,
            onEntry: (entry) => seen.push(entry),
        });
        const result = await parser.fetch();
        assert('onEntry fired only once', seen.length === 1, `count=${seen.length}`);
        assert('fetch() result matches onEntry count', result.length === 1, `length=${result.length}`);
    }

    // --- Test 49: CLI --format json outputs valid JSON array ---
    console.log('\nTest 49: CLI - --format json outputs valid JSON array');
    {
        const { code, stdout, stderr } = await runCLI([`${BASE_URL}/sitemap_1.xml`, '--delay', '0', '--format', 'json']);
        assert('exits with code 0', code === 0, `code=${code}`);
        assert('no errors on stderr', !stderr.includes('Error:'), `stderr=${stderr}`);
        let parsed;
        try { parsed = JSON.parse(stdout); } catch (e) { parsed = null; }
        assert('stdout is valid JSON', parsed !== null);
        assert('JSON is an array of 2 entries', Array.isArray(parsed) && parsed.length === 2, `length=${parsed?.length}`);
        assert('first entry has loc', parsed?.[0]?.loc === 'https://example.com/page1');
        assert('first entry has lastmod', parsed?.[0]?.lastmod === '2024-01-01');
    }

    // --- Test 50: CLI --format json respects --filter ---
    console.log('\nTest 50: CLI - --format json respects --filter');
    {
        const { code, stdout } = await runCLI([`${BASE_URL}/sitemap_1.xml`, '--delay', '0', '--format', 'json', '--filter', 'page1']);
        assert('exits with code 0', code === 0, `code=${code}`);
        const parsed = JSON.parse(stdout);
        assert('filtered JSON has 1 entry', parsed.length === 1, `length=${parsed.length}`);
        assert('entry is page1', parsed[0].loc === 'https://example.com/page1');
    }

    // --- Test 51: CLI --format with invalid value exits non-zero ---
    console.log('\nTest 51: CLI - --format with invalid value exits non-zero');
    {
        const { code, stderr } = await runCLI([`${BASE_URL}/sitemap_1.xml`, '--format', 'xml']);
        assert('exits with non-zero code', code !== 0, `code=${code}`);
        assert('error mentions --format', stderr.includes('--format'), `stderr=${stderr}`);
    }

    // --- Test 52: CLI --cap limits output ---
    console.log('\nTest 52: CLI - --cap limits output');
    {
        const { code, stdout, stderr } = await runCLI([`${BASE_URL}/sitemap_1.xml`, '--delay', '0', '--cap', '1']);
        assert('exits with code 0', code === 0, `code=${code}`);
        assert('no errors on stderr', !stderr.includes('Error:'), `stderr=${stderr}`);
        const lines = stdout.trim().split('\n');
        assert('outputs at most 1 URL', lines.length === 1, `lines=${lines.length}`);
    }

    // --- Test 53: CLI --cap with invalid value exits non-zero ---
    console.log('\nTest 53: CLI - invalid --cap value');
    {
        const { code, stderr } = await runCLI([`${BASE_URL}/sitemap_1.xml`, '--cap', '0']);
        assert('exits with non-zero code', code !== 0, `code=${code}`);
        assert('error message mentions --cap', stderr.includes('--cap'), `stderr=${stderr}`);
    }

    // --- Test 54: CLI --cap without value exits non-zero ---
    console.log('\nTest 54: CLI - --cap without value exits non-zero');
    {
        const { code, stderr } = await runCLI([`${BASE_URL}/sitemap_1.xml`, '--cap']);
        assert('exits with non-zero code', code !== 0, `code=${code}`);
        assert('error says "requires a value"', stderr.includes('requires a value'), `stderr=${stderr}`);
    }

    // --- Test 55: CLI --header sends custom header ---
    console.log('\nTest 55: CLI - --header sends custom header');
    {
        let receivedUA;
        const hdrServer = await new Promise((resolve) => {
            const xml = fs.readFileSync(path.join(MOCK_DIR, 'sitemap_1.xml'));
            const srv = http.createServer((req, res) => {
                receivedUA = req.headers['user-agent'];
                res.writeHead(200, { 'Content-Type': 'application/xml' });
                res.end(xml);
            });
            srv.listen(0, '127.0.0.1', () => resolve(srv));
        });

        const { port } = hdrServer.address();
        const { code } = await runCLI([
            `http://127.0.0.1:${port}/sitemap.xml`,
            '--header', 'User-Agent: CliBot/1.0',
        ]);
        hdrServer.close();
        assert('exits with code 0', code === 0, `code=${code}`);
        assert('custom User-Agent is sent', receivedUA === 'CliBot/1.0', `ua=${receivedUA}`);
    }

    // --- Test 56: CLI --header is repeatable ---
    console.log('\nTest 56: CLI - --header is repeatable');
    {
        let received = {};
        const hdrServer = await new Promise((resolve) => {
            const xml = fs.readFileSync(path.join(MOCK_DIR, 'sitemap_1.xml'));
            const srv = http.createServer((req, res) => {
                received = req.headers;
                res.writeHead(200, { 'Content-Type': 'application/xml' });
                res.end(xml);
            });
            srv.listen(0, '127.0.0.1', () => resolve(srv));
        });

        const { port } = hdrServer.address();
        await runCLI([
            `http://127.0.0.1:${port}/sitemap.xml`,
            '--header', 'User-Agent: CliBot/1.0',
            '--header', 'X-Custom: hello',
        ]);
        hdrServer.close();
        assert('first header is sent', received['user-agent'] === 'CliBot/1.0', `ua=${received['user-agent']}`);
        assert('second header is sent', received['x-custom'] === 'hello', `x-custom=${received['x-custom']}`);
    }

    // --- Test 57: CLI --header without value exits non-zero ---
    console.log('\nTest 57: CLI - --header without value exits non-zero');
    {
        const { code, stderr } = await runCLI([`${BASE_URL}/sitemap_1.xml`, '--header']);
        assert('exits with non-zero code', code !== 0, `code=${code}`);
        assert('error says "requires a value"', stderr.includes('requires a value'), `stderr=${stderr}`);
    }

    // --- Test 58: CLI --header with invalid format exits non-zero ---
    console.log('\nTest 58: CLI - --header with invalid format exits non-zero');
    {
        const { code, stderr } = await runCLI([`${BASE_URL}/sitemap_1.xml`, '--header', 'InvalidHeader']);
        assert('exits with non-zero code', code !== 0, `code=${code}`);
        assert('error mentions format', stderr.includes('Name: Value'), `stderr=${stderr}`);
    }

    // --- Test 60: CLI --fields without --format exits non-zero ---
    console.log('\nTest 60: CLI - --fields without --format exits non-zero');
    {
        const { code, stderr } = await runCLI([`${BASE_URL}/sitemap_1.xml`, '--fields', 'loc,lastmod']);
        assert('exits with non-zero code', code !== 0, `code=${code}`);
        assert('error mentions --fields requires --format', stderr.includes('--fields') && stderr.includes('--format'), `stderr=${stderr}`);
    }

    // --- Test 61: CLI --fields without value exits non-zero ---
    console.log('\nTest 61: CLI - --fields without value exits non-zero');
    {
        const { code, stderr } = await runCLI([`${BASE_URL}/sitemap_1.xml`, '--format', 'tsv', '--fields']);
        assert('exits with non-zero code', code !== 0, `code=${code}`);
        assert('error says "requires a value"', stderr.includes('requires a value'), `stderr=${stderr}`);
    }

    // --- Test 62: CLI --format tsv --fields selects columns ---
    console.log('\nTest 62: CLI - --format tsv --fields selects columns');
    {
        const { code, stdout } = await runCLI([`${BASE_URL}/sitemap_1.xml`, '--delay', '0', '--format', 'tsv', '--fields', 'loc,lastmod']);
        assert('exits with code 0', code === 0, `code=${code}`);
        const lines = stdout.split('\n').slice(0, -1);
        assert('header has 2 columns', lines[0] === 'loc\tlastmod', `header=${JSON.stringify(lines[0])}`);
        const fields = lines[1].split('\t');
        assert('row has 2 columns', fields.length === 2, `fields=${JSON.stringify(fields)}`);
        assert('loc is correct', fields[0] === 'https://example.com/page1', `loc=${fields[0]}`);
        assert('lastmod is correct', fields[1] === '2024-01-01', `lastmod=${fields[1]}`);
    }

    // --- Test 63: CLI --format tsv --fields with extended attribute (image:image) ---
    console.log('\nTest 63: CLI - --format tsv --fields with image:image');
    {
        const { code, stdout } = await runCLI([`${BASE_URL}/sitemap_image.xml`, '--delay', '0', '--format', 'tsv', '--fields', 'loc,image:image']);
        assert('exits with code 0', code === 0, `code=${code}`);
        const lines = stdout.split('\n').slice(0, -1);
        assert('header has image:image column', lines[0] === 'loc\timage:image', `header=${JSON.stringify(lines[0])}`);
        const fields = lines[1].split('\t');
        assert('loc is correct', fields[0] === 'https://example.com/photo1', `loc=${fields[0]}`);
        let parsed;
        try { parsed = JSON.parse(fields[1]); } catch (e) { parsed = null; }
        assert('image:image is JSON stringified object', parsed !== null && typeof parsed === 'object', `value=${fields[1]}`);
        assert('image:image contains image:loc', parsed?.['image:loc'] === 'https://example.com/img/photo1.jpg');
    }

    // --- Test 64: CLI --format json without --fields outputs all attributes ---
    console.log('\nTest 64: CLI - --format json without --fields outputs all attributes');
    {
        const { code, stdout } = await runCLI([`${BASE_URL}/sitemap_image.xml`, '--delay', '0', '--format', 'json']);
        assert('exits with code 0', code === 0, `code=${code}`);
        const parsed = JSON.parse(stdout);
        assert('JSON has 1 entry', parsed.length === 1, `length=${parsed.length}`);
        assert('loc is present', parsed[0].loc === 'https://example.com/photo1');
        assert('lastmod is present', parsed[0].lastmod === '2024-06-01');
        assert('image:image is present', parsed[0]['image:image'] !== undefined, `keys=${Object.keys(parsed[0])}`);
    }

    // --- Test 65: CLI --format json --fields selects only specified fields ---
    console.log('\nTest 65: CLI - --format json --fields selects specified fields');
    {
        const { code, stdout } = await runCLI([`${BASE_URL}/sitemap_image.xml`, '--delay', '0', '--format', 'json', '--fields', 'loc,lastmod']);
        assert('exits with code 0', code === 0, `code=${code}`);
        const parsed = JSON.parse(stdout);
        assert('JSON has 1 entry', parsed.length === 1, `length=${parsed.length}`);
        assert('loc is present', parsed[0].loc === 'https://example.com/photo1');
        assert('lastmod is present', parsed[0].lastmod === '2024-06-01');
        assert('image:image is absent', !('image:image' in parsed[0]), `keys=${Object.keys(parsed[0])}`);
    }

    // --- Test 66: CLI --list-fields outputs standard fields ---
    console.log('\nTest 66: CLI - --list-fields outputs standard fields');
    {
        const { code, stdout, stderr } = await runCLI([`${BASE_URL}/sitemap_1.xml`, '--delay', '0', '--list-fields']);
        assert('exits with code 0', code === 0, `code=${code}`);
        assert('no errors on stderr', !stderr.includes('Error:'), `stderr=${stderr}`);
        const lines = stdout.trim().split('\n');
        assert('loc is listed', lines.includes('loc'), `lines=${JSON.stringify(lines)}`);
        assert('lastmod is listed', lines.includes('lastmod'), `lines=${JSON.stringify(lines)}`);
        assert('changefreq is listed', lines.includes('changefreq'), `lines=${JSON.stringify(lines)}`);
        assert('priority is listed', lines.includes('priority'), `lines=${JSON.stringify(lines)}`);
    }

    // --- Test 67: CLI --list-fields includes extension fields (image:image) ---
    console.log('\nTest 67: CLI - --list-fields includes extension fields');
    {
        const { code, stdout, stderr } = await runCLI([`${BASE_URL}/sitemap_image.xml`, '--delay', '0', '--list-fields']);
        assert('exits with code 0', code === 0, `code=${code}`);
        assert('no errors on stderr', !stderr.includes('Error:'), `stderr=${stderr}`);
        const lines = stdout.trim().split('\n');
        assert('loc is listed', lines.includes('loc'), `lines=${JSON.stringify(lines)}`);
        assert('image:image is listed', lines.includes('image:image'), `lines=${JSON.stringify(lines)}`);
    }

    // --- Test 68: CLI --list-fields with --filter (no matches) outputs nothing ---
    console.log('\nTest 68: CLI - --list-fields with --filter and no matches outputs nothing');
    {
        const { code, stdout, stderr } = await runCLI([`${BASE_URL}/sitemap_1.xml`, '--delay', '0', '--list-fields', '--filter', 'nomatch']);
        assert('exits with code 0', code === 0, `code=${code}`);
        assert('stdout is empty', stdout === '', `stdout=${JSON.stringify(stdout)}`);
        assert('no errors on stderr', !stderr.includes('Error:'), `stderr=${stderr}`);
    }

    // --- Test 69: CLI --list-fields with --filter (matching) outputs fields from matched entries ---
    console.log('\nTest 69: CLI - --list-fields with --filter outputs fields from matched entries');
    {
        const { code, stdout } = await runCLI([`${BASE_URL}/sitemap_image.xml`, '--delay', '0', '--list-fields', '--filter', 'photo1']);
        assert('exits with code 0', code === 0, `code=${code}`);
        const lines = stdout.trim().split('\n');
        assert('loc is listed', lines.includes('loc'), `lines=${JSON.stringify(lines)}`);
        assert('image:image is listed', lines.includes('image:image'), `lines=${JSON.stringify(lines)}`);
    }

    // --- Test 70: CLI --list-fields cannot be combined with --format ---
    console.log('\nTest 70: CLI - --list-fields + --format exits non-zero');
    {
        const { code, stderr } = await runCLI([`${BASE_URL}/sitemap_1.xml`, '--list-fields', '--format', 'tsv']);
        assert('exits with non-zero code', code !== 0, `code=${code}`);
        assert('error mentions --list-fields and --format', stderr.includes('--list-fields') && stderr.includes('--format'), `stderr=${stderr}`);
    }

    // --- Test 71: CLI --list-fields cannot be combined with --fields ---
    console.log('\nTest 71: CLI - --list-fields + --fields exits non-zero');
    {
        const { code, stderr } = await runCLI([`${BASE_URL}/sitemap_1.xml`, '--list-fields', '--format', 'tsv', '--fields', 'loc']);
        assert('exits with non-zero code', code !== 0, `code=${code}`);
    }

    // --- Test 72: CLI --list-fields cannot be combined with --count ---
    console.log('\nTest 72: CLI - --list-fields + --count exits non-zero');
    {
        const { code, stderr } = await runCLI([`${BASE_URL}/sitemap_1.xml`, '--list-fields', '--count']);
        assert('exits with non-zero code', code !== 0, `code=${code}`);
        assert('error mentions --list-fields and --count', stderr.includes('--list-fields') && stderr.includes('--count'), `stderr=${stderr}`);
    }

    // --- Test 73: CLI --list-fields cannot be combined with --cap ---
    console.log('\nTest 73: CLI - --list-fields + --cap exits non-zero');
    {
        const { code, stderr } = await runCLI([`${BASE_URL}/sitemap_1.xml`, '--list-fields', '--cap', '5']);
        assert('exits with non-zero code', code !== 0, `code=${code}`);
        assert('error mentions --list-fields and --cap', stderr.includes('--list-fields') && stderr.includes('--cap'), `stderr=${stderr}`);
    }

    // --- Test 59: Extra attributes (e.g. image:image) are preserved in fetch() result ---
    console.log('\nTest 59: Extra XML attributes are preserved in SitemapEntry');
    {
        const parser = new SitemapXMLParser(`${BASE_URL}/sitemap_image.xml`, { delay: 0 });
        const result = await parser.fetch();
        assert('returns 1 entry', result.length === 1, `length=${result.length}`);
        assert('loc is correct', result[0].loc === 'https://example.com/photo1');
        assert('lastmod is present', result[0].lastmod === '2024-06-01');
        assert('image:image attribute is preserved', result[0]['image:image'] !== undefined, `image:image=${JSON.stringify(result[0]['image:image'])}`);
    }

    // --- Test 74: robots.txt with 2 Sitemap entries (library API) ---
    console.log('\nTest 74: robots.txt - 2 Sitemap entries via library API');
    {
        const robotsServer = await new Promise((resolve) => {
            const srv = http.createServer((req, res) => {
                if (req.url === '/robots.txt') {
                    const port = srv.address().port;
                    const body = [
                        'User-agent: *',
                        'Disallow: /private/',
                        '',
                        `Sitemap: http://127.0.0.1:${port}/sitemap_1.xml`,
                        `Sitemap: http://127.0.0.1:${port}/sitemap_2.xml`,
                    ].join('\n');
                    res.writeHead(200, { 'Content-Type': 'text/plain' });
                    res.end(body);
                } else {
                    const filePath = path.join(MOCK_DIR, req.url.slice(1));
                    if (fs.existsSync(filePath)) {
                        res.writeHead(200, { 'Content-Type': 'application/xml' });
                        fs.createReadStream(filePath).pipe(res);
                    } else {
                        res.writeHead(404); res.end('Not found');
                    }
                }
            });
            srv.listen(0, '127.0.0.1', () => resolve(srv));
        });

        const { port } = robotsServer.address();
        const parser = new SitemapXMLParser(`http://127.0.0.1:${port}/robots.txt`, { delay: 0 });
        const result = await parser.fetch();
        robotsServer.close();
        assert('collects URLs from both sitemaps listed in robots.txt', result.length === 3, `length=${result.length}`);
        const locs = result.map(r => r.loc);
        assert('page1 from sitemap_1 is included', locs.includes('https://example.com/page1'));
        assert('page2 from sitemap_1 is included', locs.includes('https://example.com/page2'));
        assert('page3 from sitemap_2 is included', locs.includes('https://example.com/page3'));
    }

    // --- Test 75: robots.txt with no Sitemap directives returns no URLs ---
    console.log('\nTest 75: robots.txt - no Sitemap directives returns no URLs');
    {
        const noSitemapServer = await new Promise((resolve) => {
            const srv = http.createServer((req, res) => {
                const body = 'User-agent: *\nDisallow: /\n';
                res.writeHead(200, { 'Content-Type': 'text/plain' });
                res.end(body);
            });
            srv.listen(0, '127.0.0.1', () => resolve(srv));
        });

        const { port } = noSitemapServer.address();
        for (const strict of [false, true]) {
            const errors = [];
            const result = await new SitemapXMLParser(`http://127.0.0.1:${port}/robots.txt`, { delay: 0, strict, onError: (url, err) => errors.push(err.message) }).fetch();
            assert(`resolves to an empty array (strict: ${strict})`, result.length === 0);
            assert(`onError is called only with strict (strict: ${strict})`, errors.join() === (strict ? 'No Sitemap directives found in robots.txt' : ''), errors.join());
        }
        noSitemapServer.close();
    }

    // --- Test 76: CLI - robots.txt with Sitemap entries outputs URLs ---
    console.log('\nTest 76: CLI - robots.txt with Sitemap entries outputs URLs');
    {
        const robotsCLIServer = await new Promise((resolve) => {
            const srv = http.createServer((req, res) => {
                if (req.url === '/robots.txt') {
                    const port = srv.address().port;
                    const body = [
                        'User-agent: *',
                        '',
                        `Sitemap: http://127.0.0.1:${port}/sitemap_1.xml`,
                        `Sitemap: http://127.0.0.1:${port}/sitemap_2.xml`,
                    ].join('\n');
                    res.writeHead(200, { 'Content-Type': 'text/plain' });
                    res.end(body);
                } else {
                    const filePath = path.join(MOCK_DIR, req.url.slice(1));
                    if (fs.existsSync(filePath)) {
                        res.writeHead(200, { 'Content-Type': 'application/xml' });
                        fs.createReadStream(filePath).pipe(res);
                    } else {
                        res.writeHead(404); res.end('Not found');
                    }
                }
            });
            srv.listen(0, '127.0.0.1', () => resolve(srv));
        });

        const { port } = robotsCLIServer.address();
        const { code, stdout, stderr } = await runCLI([`http://127.0.0.1:${port}/robots.txt`, '--delay', '0']);
        robotsCLIServer.close();
        assert('exits with code 0', code === 0, `code=${code}`);
        assert('no errors on stderr', !stderr.includes('Error:'), `stderr=${stderr}`);
        const lines = stdout.trim().split('\n');
        assert('outputs 3 URLs from 2 sitemaps', lines.length === 3, `lines=${lines.length}`);
        assert('page1 is in output', lines.includes('https://example.com/page1'));
        assert('page3 is in output', lines.includes('https://example.com/page3'));
    }

    // --- Test 77: robots.txt respects cap ---
    console.log('\nTest 77: robots.txt - cap limits collected URLs');
    {
        const capServer = await new Promise((resolve) => {
            const srv = http.createServer((req, res) => {
                if (req.url === '/robots.txt') {
                    const port = srv.address().port;
                    const body = [
                        `Sitemap: http://127.0.0.1:${port}/sitemap_1.xml`,
                        `Sitemap: http://127.0.0.1:${port}/sitemap_2.xml`,
                    ].join('\n');
                    res.writeHead(200, { 'Content-Type': 'text/plain' });
                    res.end(body);
                } else {
                    const filePath = path.join(MOCK_DIR, req.url.slice(1));
                    if (fs.existsSync(filePath)) {
                        res.writeHead(200, { 'Content-Type': 'application/xml' });
                        fs.createReadStream(filePath).pipe(res);
                    } else {
                        res.writeHead(404); res.end('Not found');
                    }
                }
            });
            srv.listen(0, '127.0.0.1', () => resolve(srv));
        });

        const { port } = capServer.address();
        const parser = new SitemapXMLParser(`http://127.0.0.1:${port}/robots.txt`, { delay: 0, cap: 1 });
        const result = await parser.fetch();
        capServer.close();
        assert('cap limits results to 1', result.length <= 1, `length=${result.length}`);
    }

    // --- Test 78: CLI - robots.txt with no Sitemap directives is an error only with --strict ---
    console.log('\nTest 78: CLI - robots.txt with no Sitemap directives is an error only with --strict');
    {
        const noSitemapCLIServer = await new Promise((resolve) => {
            const srv = http.createServer((req, res) => {
                res.writeHead(200, { 'Content-Type': 'text/plain' });
                res.end('User-agent: *\nDisallow: /\n');
            });
            srv.listen(0, '127.0.0.1', () => resolve(srv));
        });

        const { port } = noSitemapCLIServer.address();
        const lenient = await runCLI([`http://127.0.0.1:${port}/robots.txt`, '--delay', '0']);
        const { code, stderr } = await runCLI([`http://127.0.0.1:${port}/robots.txt`, '--delay', '0', '--strict']);
        noSitemapCLIServer.close();
        assert('exits with code 0 and no errors by default', lenient.code === 0 && lenient.stderr === '', `code=${lenient.code}`);
        assert('exits with non-zero code with --strict', code !== 0, `code=${code}`);
        assert('error message mentions robots.txt', stderr.includes('robots.txt'), `stderr=${stderr}`);
    }

    // Serve fixed responses keyed by path; each handler receives (res, baseUrl)
    async function withRoutes(routes, fn) {
        const hits = [];
        const srv = http.createServer((req, res) => {
            hits.push(req.url);
            const handler = routes[req.url];
            if (!handler) { res.writeHead(404); res.end(); return; }
            handler(res, `http://127.0.0.1:${srv.address().port}`);
        });
        await new Promise(resolve => srv.listen(0, '127.0.0.1', resolve));
        try {
            await fn(`http://127.0.0.1:${srv.address().port}`, hits);
        } finally {
            srv.close();
        }
    }
    const indexXml = (...locs) => `<sitemapindex>${locs.map(l => `<sitemap><loc>${l}</loc></sitemap>`).join('')}</sitemapindex>`;
    const urlsetXml = (...locs) => `<urlset>${locs.map(l => `<url><loc>${l}</loc></url>`).join('')}</urlset>`;

    // --- Test 79: circular sitemap indexes ---
    console.log('\nTest 79: circular sitemap indexes terminate');
    await withRoutes({
        '/a.xml': (res, base) => res.end(indexXml(`${base}/a.xml`, `${base}/b.xml`)),
        '/b.xml': (res, base) => res.end(indexXml(`${base}/a.xml`, `${base}/c.xml`)),
        '/c.xml': (res) => res.end(urlsetXml('https://example.com/c')),
    }, async (base, hits) => {
        const parser = new SitemapXMLParser(`${base}/a.xml`, { delay: 0 });
        const timer = setTimeout(() => parser.abort(), 3000);
        const result = await parser.fetch();
        clearTimeout(timer);
        assert('each sitemap is fetched once', hits.length === 3, `hits=${hits.length}`);
        assert('URLs are still collected', result.length === 1 && result[0].loc === 'https://example.com/c');
        const second = await parser.fetch();
        assert('fetch() can be called again', second.length === 1, `length=${second.length}`);
    });

    // --- Test 80: invalid redirect targets ---
    console.log('\nTest 80: invalid redirect targets are reported via onError');
    await withRoutes({
        '/bad': (res) => { res.writeHead(302, { Location: 'http://[bad' }); res.end(); },
        '/ftp': (res) => { res.writeHead(302, { Location: 'ftp://example.com/x' }); res.end(); },
    }, async (base) => {
        for (const [route, message] of [['/bad', 'Invalid redirect location'], ['/ftp', 'Unsupported protocol']]) {
            const errors = [];
            const parser = new SitemapXMLParser(`${base}${route}`, { onError: (url, err) => errors.push({ url, err }) });
            const result = await parser.fetch();
            assert(`${route} resolves to an empty array`, result.length === 0);
            assert(`${route} calls onError once`, errors.length === 1 && errors[0].url === `${base}${route}` && errors[0].err.message.includes(message), errors[0]?.err.message);
        }
    });

    // --- Test 81: whitespace around loc ---
    console.log('\nTest 81: whitespace around <loc> is trimmed');
    await withRoutes({
        '/index.xml': (res, base) => res.end(indexXml(`\n  ${base}/child.xml\n  `)),
        '/child.xml': (res) => res.end(urlsetXml('\n  https://example.com/a\n  ')),
    }, async (base) => {
        const result = await new SitemapXMLParser(`${base}/index.xml`, { delay: 0 }).fetch();
        assert('loc is trimmed in index and urlset', result.length === 1 && result[0].loc === 'https://example.com/a', JSON.stringify(result));
    });

    // --- Test 82: .gz URL served uncompressed ---
    console.log('\nTest 82: .gz URL with uncompressed body');
    await withRoutes({
        '/plain.xml.gz': (res) => res.end(urlsetXml('https://example.com/gz')),
    }, async (base) => {
        const result = await new SitemapXMLParser(`${base}/plain.xml.gz`).fetch();
        assert('parses the body as-is', result.length === 1, `length=${result.length}`);
    });

    // --- Test 83: CLI - reader closes the pipe early ---
    console.log('\nTest 83: CLI - closed stdout does not crash');
    await withRoutes({
        '/big.xml': (res) => res.end(urlsetXml(...Array.from({ length: 50000 }, (_, i) => `https://example.com/${i}`))),
    }, async (base) => {
        const { code, stderr } = await new Promise((resolve) => {
            const child = spawn(process.execPath, [CLI_PATH, `${base}/big.xml`]);
            let err = '';
            child.stderr.on('data', d => { err += d; });
            child.stdout.once('data', () => child.stdout.destroy());
            child.on('close', c => resolve({ code: c, stderr: err }));
        });
        assert('exits with code 0', code === 0, `code=${code}`);
        assert('stderr is empty', stderr === '', stderr.slice(0, 200));
    });

    // --- Test 84: stripped headers stay stripped on later redirects ---
    console.log('\nTest 84: custom headers are not restored after a cross-origin redirect');
    {
        const received = [];
        const other = http.createServer((req, res) => {
            received.push(req.headers['authorization']);
            if (req.url === '/hop') { res.writeHead(302, { Location: '/final.xml' }); res.end(); return; }
            res.end(urlsetXml('https://example.com/a'));
        });
        await new Promise(resolve => other.listen(0, '127.0.0.1', resolve));
        await withRoutes({
            '/start': (res) => { res.writeHead(302, { Location: `http://127.0.0.1:${other.address().port}/hop` }); res.end(); },
        }, async (base) => {
            const result = await new SitemapXMLParser(`${base}/start`, { headers: { Authorization: 'Bearer test' } }).fetch();
            assert('follows both redirects', result.length === 1 && received.length === 2, `requests=${received.length}`);
            assert('Authorization never reaches the other origin', received.every(h => h === undefined), JSON.stringify(received));
        });
        other.close();
    }

    // --- Test 85: responses that are not sitemaps ---
    console.log('\nTest 85: empty and non-sitemap responses are errors only with strict');
    await withRoutes({
        '/html': (res) => res.end('<html><body>login</body></html>'),
        '/empty': (res) => res.end(),
        '/no-urls.xml': (res) => res.end('<urlset></urlset>'),
    }, async (base) => {
        for (const [route, message] of [['/html', 'Not a sitemap: unexpected root element <html>'], ['/empty', 'Empty response']]) {
            const errors = [];
            const result = await new SitemapXMLParser(`${base}${route}`, { strict: true, onError: (url, err) => errors.push(err.message) }).fetch();
            assert(`${route} is reported with strict`, result.length === 0 && errors.length === 1 && errors[0] === message, errors.join());
            const ignored = [];
            const urls = await new SitemapXMLParser(`${base}${route}`, { onError: (url, err) => ignored.push(err.message) }).fetch();
            assert(`${route} is ignored by default`, urls.length === 0 && ignored.length === 0, ignored.join());
        }
        const errors = [];
        await new SitemapXMLParser(`${base}/no-urls.xml`, { strict: true, onError: (url, err) => errors.push(err.message) }).fetch();
        assert('an empty urlset is not an error', errors.length === 0, errors.join());
        const lenient = await runCLI([`${base}/html`]);
        assert('CLI exits with code 0 by default', lenient.code === 0 && lenient.stderr === '', `code=${lenient.code}`);
        const strict = await runCLI([`${base}/html`, '--strict']);
        assert('CLI exits with code 1 with --strict', strict.code === 1 && strict.stderr.includes('Not a sitemap'), `code=${strict.code}`);
    });

    // --- Test 86: option validation ---
    console.log('\nTest 86: invalid options throw RangeError');
    {
        const construct = (options) => {
            try { new SitemapXMLParser('https://example.com/sitemap.xml', options); return null; } catch (err) { return err; }
        };
        for (const options of [{ limit: 0 }, { limit: 1.5 }, { limit: '5' }, { delay: -1 }, { delay: NaN }, { timeout: -1 }, { cap: -1 }]) {
            const [name] = Object.keys(options);
            const err = construct(options);
            assert(`${name}: ${JSON.stringify(options[name])} is rejected`, err instanceof RangeError && err.message.includes(`"${name}"`), err?.message);
        }
        assert('boundary values are accepted', construct({ limit: Infinity, delay: 0, timeout: 0, cap: 0 }) === null);
    }

    // --- Test 87: index depth limit ---
    console.log('\nTest 87: sitemap index nesting is limited to 10 levels');
    {
        // /1.xml .. /<levels>.xml are nested indexes; the last one points to a urlset
        const chain = (levels) => Object.fromEntries([
            ...Array.from({ length: levels }, (_, i) => [`/${i + 1}.xml`, (res, base) => res.end(indexXml(`${base}/${i + 2}.xml`))]),
            [`/${levels + 1}.xml`, (res) => res.end(urlsetXml('https://example.com/deep'))],
        ]);
        for (const [levels, strict, urls, errorCount] of [[10, true, 1, 0], [11, true, 0, 1], [11, false, 0, 0]]) {
            await withRoutes(chain(levels), async (base) => {
                const errors = [];
                const result = await new SitemapXMLParser(`${base}/1.xml`, { delay: 0, strict, onError: (url, err) => errors.push(`${url} ${err.message}`) }).fetch();
                assert(`${levels} levels (strict: ${strict})`, result.length === urls && errors.length === errorCount, errors.join());
                if (errorCount) assert('error names the offending index', errors[0].startsWith(`${base}/11.xml`) && errors[0].includes('too deeply'), errors[0]);
            });
        }
    }

    // Routes for an index (or robots.txt) whose children answer after `ms(i)`; records concurrency and start times
    function trackedChildren(count, ms, respond = (res, i) => res.end(urlsetXml(`https://example.com/${i}`))) {
        const stats = { active: 0, max: 0, starts: [] };
        const routes = Object.fromEntries(Array.from({ length: count }, (_, i) => [`/c${i}`, (res) => {
            stats.active++;
            stats.max = Math.max(stats.max, stats.active);
            stats.starts.push(Date.now());
            setTimeout(() => { stats.active--; respond(res, i); }, ms(i));
        }]));
        const locs = (base, from = 0, to = count) => Array.from({ length: to - from }, (_, i) => `${base}/c${from + i}`);
        return { stats, routes, locs };
    }

    // --- Test 88: a slow sitemap does not hold up the others ---
    console.log('\nTest 88: a free slot fetches the next sitemap without waiting for slow ones');
    for (const root of ['/index.xml', '/robots.txt']) {
        const { stats, routes, locs } = trackedChildren(9, i => (i === 0 ? 600 : 20));
        routes['/index.xml'] = (res, base) => res.end(indexXml(...locs(base)));
        routes['/robots.txt'] = (res, base) => res.end(locs(base).map(l => `Sitemap: ${l}`).join('\n'));
        await withRoutes(routes, async (base) => {
            const result = await new SitemapXMLParser(`${base}${root}`, { delay: 0, limit: 3 }).fetch();
            assert(`${root}: all URLs are collected`, result.length === 9, `length=${result.length}`);
            assert(`${root}: limit is reached but not exceeded`, stats.max === 3, `max=${stats.max}`);
            assert(`${root}: others finish while the slow one is running`, stats.starts.at(-1) - stats.starts[0] < 500, `last start=${stats.starts.at(-1) - stats.starts[0]}ms`);
        });
    }

    // --- Test 89: limit applies across nested indexes ---
    console.log('\nTest 89: limit applies across nested indexes');
    {
        const { stats, routes, locs } = trackedChildren(12, () => 30);
        routes['/index.xml'] = (res, base) => res.end(indexXml(`${base}/n0`, `${base}/n1`, `${base}/n2`));
        for (const n of [0, 1, 2]) routes[`/n${n}`] = (res, base) => res.end(indexXml(...locs(base, n * 4, n * 4 + 4)));
        await withRoutes(routes, async (base) => {
            const result = await new SitemapXMLParser(`${base}/index.xml`, { delay: 0, limit: 3 }).fetch();
            assert('all URLs are collected', result.length === 12, `length=${result.length}`);
            assert('concurrency never exceeds limit', stats.max === 3, `max=${stats.max}`);
        });
    }

    // --- Test 90: delay ---
    console.log('\nTest 90: each slot rests for delay ms after a fetch');
    {
        const { stats, routes, locs } = trackedChildren(3, () => 0);
        routes['/index.xml'] = (res, base) => res.end(indexXml(...locs(base)));
        await withRoutes(routes, async (base) => {
            const result = await new SitemapXMLParser(`${base}/index.xml`, { delay: 200, limit: 1 }).fetch();
            const done = Date.now();
            const gaps = stats.starts.slice(1).map((t, i) => t - stats.starts[i]);
            assert('requests are spaced by delay', result.length === 3 && gaps.every(gap => gap >= 195), `gaps=${gaps}`);
            assert('no delay after the last fetch', done - stats.starts.at(-1) < 150, `${done - stats.starts.at(-1)}ms`);
        });
        const cli = trackedChildren(3, () => 0);
        cli.routes['/index.xml'] = (res, base) => res.end(indexXml(...cli.locs(base)));
        await withRoutes(cli.routes, async (base) => {
            const { code, stdout } = await runCLI([`${base}/index.xml`, '--delay', '50', '--limit', '1']);
            assert('CLI does not exit while a slot is resting', code === 0 && stdout.trim().split('\n').length === 3, `code=${code} stdout=${stdout}`);
        });
    }

    // --- Test 91: cap, abort() and a throwing callback stop the remaining fetches ---
    console.log('\nTest 91: cap, abort() and a throwing callback stop the remaining fetches at once');
    for (const name of ['cap', 'abort', 'throw']) {
        const { stats, routes, locs } = trackedChildren(10, () => 0);
        routes['/index.xml'] = (res, base) => res.end(indexXml(...locs(base)));
        await withRoutes(routes, async (base) => {
            let parser;
            const options = {
                cap: { cap: 1 },
                abort: { onEntry: () => parser.abort() },
                throw: { onEntry: () => { throw new Error('callback failed'); } },
            }[name];
            parser = new SitemapXMLParser(`${base}/index.xml`, { delay: 300, limit: 2, ...options });
            const start = Date.now();
            const outcome = await parser.fetch().catch(err => err);
            const elapsed = Date.now() - start;
            await new Promise(resolve => setTimeout(resolve, 700));
            assert(`${name}: fetch() settles with the expected result`, name === 'throw' ? outcome.message === 'callback failed' : outcome.length === 1, String(outcome));
            assert(`${name}: does not wait for delay`, elapsed < 250, `${elapsed}ms`);
            assert(`${name}: no further requests are sent`, stats.starts.length <= 2, `requests=${stats.starts.length}`);
        });
    }

    // Respond with 429/503 for the first `times` requests, then with a urlset
    function throttledRoute(times, headers = {}, status = 429) {
        const at = [];
        const route = (res) => {
            at.push(Date.now());
            if (at.length <= times) { res.writeHead(status, headers); res.end(); return; }
            res.end(urlsetXml('https://example.com/ok'));
        };
        return { at, route };
    }

    // --- Test 92: retry on 429 / 503 ---
    console.log('\nTest 92: 429 / 503 responses are retried after Retry-After');
    for (const [status, retryAfter, min, max] of [
        [429, () => '1', 990, 1500],
        [503, () => new Date(Date.now() + 2000).toUTCString(), 900, 2500],
        [503, () => 'invalid', 990, 1500],
    ]) {
        const header = retryAfter();
        const { at, route } = throttledRoute(1, { 'Retry-After': header }, status);
        await withRoutes({ '/s.xml': route }, async (base) => {
            const errors = [];
            const result = await new SitemapXMLParser(`${base}/s.xml`, { delay: 0, onError: (url, err) => errors.push(err.message) }).fetch();
            assert(`${status} (Retry-After: ${header}) succeeds without onError`, result.length === 1 && errors.length === 0 && at.length === 2, errors.join());
            assert('waits before retrying', at[1] - at[0] >= min && at[1] - at[0] <= max, `${at[1] - at[0]}ms`);
        });
    }

    // --- Test 93: giving up ---
    console.log('\nTest 93: gives up after 3 retries, or when Retry-After exceeds 60 seconds');
    for (const [headers, requests, waits] of [[{}, 4, [1000, 2000, 4000]], [{ 'Retry-After': '61' }, 1, []]]) {
        const { at, route } = throttledRoute(Infinity, headers, 503);
        await withRoutes({ '/s.xml': route }, async (base) => {
            const errors = [];
            const result = await new SitemapXMLParser(`${base}/s.xml`, { delay: 0, onError: (url, err) => errors.push(err.message) }).fetch();
            const gaps = at.slice(1).map((t, i) => t - at[i]);
            assert(`${JSON.stringify(headers)}: sends ${requests} request(s)`, at.length === requests, `requests=${at.length}`);
            assert('waits 1, 2, then 4 seconds', gaps.every((gap, i) => gap >= waits[i] - 10 && gap < waits[i] + 500), `gaps=${gaps}`);
            assert('onError is called once', result.length === 0 && errors.join() === 'HTTP 503', errors.join());
        });
    }

    // --- Test 94: slowing down ---
    console.log('\nTest 94: throttling pauses all fetches and halves the concurrency');
    for (const limit of [4, Infinity]) {
        let rejecting = true;
        let resumedMax = 0;
        const { stats, routes, locs } = trackedChildren(12, () => 30, (res, i) => {
            if (rejecting) { res.writeHead(429, { 'Retry-After': '1' }); res.end(); return; }
            resumedMax = Math.max(resumedMax, stats.active + 1);
            res.end(urlsetXml(`https://example.com/${i}`));
        });
        routes['/index.xml'] = (res, base) => res.end(indexXml(...locs(base)));
        await withRoutes(routes, async (base) => {
            const timer = setTimeout(() => { rejecting = false; }, 500);
            const result = await new SitemapXMLParser(`${base}/index.xml`, { delay: 0, limit }).fetch();
            clearTimeout(timer);
            const burst = limit === Infinity ? 12 : limit;
            const sorted = stats.starts;
            assert(`limit ${limit}: every sitemap is eventually fetched`, result.length === 12, `length=${result.length}`);
            assert('nothing is sent during the pause', sorted[burst] - sorted[burst - 1] >= 900, `gap=${sorted[burst] - sorted[burst - 1]}ms`);
            assert('a burst of rejections halves the concurrency once', resumedMax === burst / 2, `max=${resumedMax}`);
        });
    }

    // --- Test 95: retries stop when they keep failing ---
    console.log('\nTest 95: retries stop after 3 sitemaps in a row failed despite them');
    for (const [label, ok, requests] of [
        ['all fail', [], 3 * 4 + 4],
        ['a success in between starts the count over', [2, 5], 5 * 4 + 2],
    ]) {
        const { stats, routes, locs } = trackedChildren(7, () => 0, (res, i) => {
            if (ok.includes(i)) { res.end(urlsetXml(`https://example.com/${i}`)); return; }
            res.writeHead(503, { 'Retry-After': '0' });
            res.end();
        });
        routes['/index.xml'] = (res, base) => res.end(indexXml(...locs(base)));
        await withRoutes(routes, async (base) => {
            const errors = [];
            const result = await new SitemapXMLParser(`${base}/index.xml`, { delay: 0, limit: 1, onError: (url) => errors.push(url) }).fetch();
            assert(`${label}: sends ${requests} requests`, stats.starts.length === requests, `requests=${stats.starts.length}`);
            assert('every failure is reported once', result.length === ok.length && new Set(errors).size === 7 - ok.length && errors.length === 7 - ok.length, errors.join());
        });
    }

    // --- Test 96: abort() during a throttling pause ---
    console.log('\nTest 96: abort() ends a throttling pause');
    {
        const { at, route } = throttledRoute(Infinity, { 'Retry-After': '30' });
        await withRoutes({ '/s.xml': route }, async (base) => {
            const parser = new SitemapXMLParser(`${base}/s.xml`);
            const start = Date.now();
            setTimeout(() => parser.abort(), 200);
            const result = await parser.fetch();
            assert('fetch() resolves right away', result.length === 0 && at.length === 1 && Date.now() - start < 1000, `${Date.now() - start}ms`);
        });
    }

    // --- Test 97: structure of parsed entries ---
    console.log('\nTest 97: entries keep the documented structure');
    for (const [label, fields, expected] of [
        ['text is trimmed and entities are decoded', '<a> x &amp; y </a>', { a: 'x & y' }],
        ['CDATA is joined with text', '<a>p<![CDATA[<q>]]>r</a>', { a: 'p<q>r' }],
        ['empty elements are empty strings', '<a/><b></b>', { a: '', b: '' }],
        ['attributes go to $', '<a k="1"/>', { a: { $: { k: '1' } } }],
        ['text next to attributes goes to _', '<a k="1"> x </a>', { a: { _: 'x', $: { k: '1' } } }],
        ['children are nested', '<n:a><n:b>1</n:b><n:c>2</n:c></n:a>', { 'n:a': { 'n:b': '1', 'n:c': '2' } }],
        ['repeated names become an array', '<a>1</a><b>2</b><a>3</a><a k="4"/>', { a: ['1', '3', { $: { k: '4' } }], b: '2' }],
        ['names of built-in properties are plain data', '<toString>x</toString><__proto__>y</__proto__>', JSON.parse('{"toString":"x","__proto__":"y"}')],
    ]) {
        const xml = `<urlset><url><loc>https://example.com/</loc>${fields}</url></urlset>`;
        await withRoutes({ '/s.xml': (res) => res.end(xml) }, async (base) => {
            const result = await new SitemapXMLParser(`${base}/s.xml`, { delay: 0 }).fetch();
            const actual = JSON.stringify(result);
            const { loc, ...rest } = result[0] ?? {};
            assert(label, loc === 'https://example.com/' && JSON.stringify(rest) === JSON.stringify(expected), actual);
        });
    }

    // --- Test 98: tolerated and malformed documents ---
    console.log('\nTest 98: content around the root element is tolerated, malformed XML is reported');
    {
        const bodies = [
            `\n \n<?xml version="1.0"?>${urlsetXml('https://example.com/blank').replace(/^<\?xml[^>]*\?>\s*/, '')}`,
            `\uFEFF${urlsetXml('https://example.com/bom')}`,
            `${urlsetXml('https://example.com/junk')}junk`,
            '<urlset><url><loc>https://example.com/broken</loc></urlset>',
            '<urlset><url><loc>https://example.com/cut',
        ];
        const { routes, locs } = trackedChildren(bodies.length, () => 0, (res, i) => res.end(bodies[i]));
        routes['/index.xml'] = (res, base) => res.end(indexXml(...locs(base)));
        await withRoutes(routes, async (base) => {
            const errors = [];
            const result = await new SitemapXMLParser(`${base}/index.xml`, { delay: 0, limit: 1, onError: (url) => errors.push(url) }).fetch();
            const found = result.map(entry => entry.loc).join();
            assert('blank lines, a BOM and trailing content are tolerated', found === ['blank', 'bom', 'junk'].map(name => `https://example.com/${name}`).join(), found);
            assert('each malformed sitemap is reported once', errors.join() === locs(base).slice(3).join(), errors.join());
        });
    }

    // --- Test 99: unusual sitemaps ---
    console.log('\nTest 99: unusual sitemaps are read');
    const NS = 'http://www.sitemaps.org/schemas/sitemap/0.9';
    for (const [label, xml, expected, errorCount] of [
        ['attributes on <loc> are dropped', '<urlset><url><loc a="1"> https://e.com/1 </loc><b>x</b></url></urlset>', [{ loc: 'https://e.com/1', b: 'x' }], 0],
        ['repeated <loc> yields one entry each', '<urlset><url><loc>https://e.com/1</loc><loc a="1">https://e.com/2</loc><b>x</b></url></urlset>', [{ loc: 'https://e.com/1', b: 'x' }, { loc: 'https://e.com/2', b: 'x' }], 0],
        ['blank <loc> is skipped', '<urlset><url><loc> </loc></url><url><loc a="1"/></url></urlset>', [], 0],
        ['prefix of the sitemap namespace is dropped, others are kept', `<s:urlset xmlns:s="${NS}" xmlns:i="urn:i"><s:url><s:loc>https://e.com/1</s:loc><i:loc>x</i:loc></s:url></s:urlset>`, [{ loc: 'https://e.com/1', 'i:loc': 'x' }], 0],
        ['prefix of another namespace is not a sitemap', '<s:urlset xmlns:s="urn:s"><s:url><s:loc>https://e.com/1</s:loc></s:url></s:urlset>', [], 0],
        ['bare "&" is accepted, entities and CDATA are unchanged', '<urlset><url><loc>https://e.com/?a=1&b=2&amp;c=3&#38;d&</loc><b><![CDATA[x&y&amp;z]]></b><c>&nbsp;</c></url></urlset>', [{ loc: 'https://e.com/?a=1&b=2&c=3&d&', b: 'x&y&amp;z', c: '&nbsp;' }], 0],
        ['entries before a cut are returned', '<urlset><url><loc>https://e.com/1</loc></url><url><loc>https://e.com/2</loc>', [{ loc: 'https://e.com/1' }], 1],
        ['entries before a syntax error are returned', '<urlset><url><loc>https://e.com/1</loc></url><url><loc>https://e.com/2</url></urlset>', [{ loc: 'https://e.com/1' }], 1],
        ['malformed non-sitemap is reported once', '<html><p></html>', [], 1],
    ]) {
        await withRoutes({ '/s.xml': (res) => res.end(xml) }, async (base) => {
            const errors = [];
            const strict = errorCount > 0;
            const result = await new SitemapXMLParser(`${base}/s.xml`, { delay: 0, strict, onError: (url, err) => errors.push(err.message) }).fetch();
            assert(label, JSON.stringify(result) === JSON.stringify(expected) && errors.length === errorCount, JSON.stringify({ result, errors }));
        });
    }

    // --- Test 100: unusual sitemap indexes ---
    console.log('\nTest 100: unusual sitemap indexes are followed');
    for (const [label, index] of [
        ['attributes on <loc>', base => `<sitemapindex><sitemap><loc a="1">${base}/1.xml</loc></sitemap><sitemap><loc>${base}/2.xml</loc></sitemap></sitemapindex>`],
        ['repeated <loc>', base => `<sitemapindex><sitemap><loc>${base}/1.xml</loc><loc>${base}/2.xml</loc></sitemap></sitemapindex>`],
        ['namespace prefix', base => `<s:sitemapindex xmlns:s="${NS}"><s:sitemap><s:loc>${base}/1.xml</s:loc></s:sitemap><s:sitemap><s:loc>${base}/2.xml</s:loc></s:sitemap></s:sitemapindex>`],
        ['cut in the middle', base => `<sitemapindex><sitemap><loc>${base}/1.xml</loc></sitemap><sitemap><loc>${base}/2.xml</loc></sitemap><sitemap>`],
    ]) {
        await withRoutes({
            '/index.xml': (res, base) => res.end(index(base)),
            '/1.xml': (res) => res.end(urlsetXml('https://e.com/1')),
            '/2.xml': (res) => res.end(urlsetXml('https://e.com/2')),
        }, async (base) => {
            const result = await new SitemapXMLParser(`${base}/index.xml`, { delay: 0 }).fetch();
            const found = result.map(entry => entry.loc).sort().join();
            assert(label, found === 'https://e.com/1,https://e.com/2', found);
        });
    }

    // --- Test 101: running requests are dropped ---
    console.log('\nTest 101: abort() and cap drop running requests');
    for (const [label, start, count] of [
        ['abort() before the response', '', 0],
        ['abort() during the response', '<urlset>', 0],
        ['cap', '<urlset>', 1],
    ]) {
        await withRoutes({
            '/index.xml': (res, base) => res.end(indexXml(`${base}/hang.xml`, `${base}/ok.xml`)),
            '/hang.xml': (res) => { if (start) res.write(start); },
            '/ok.xml': (res) => setTimeout(() => res.end(urlsetXml('https://e.com/1')), 200),
        }, async (base) => {
            const errors = [];
            const parser = new SitemapXMLParser(`${base}/${count ? 'index' : 'hang'}.xml`, { delay: 0, timeout: 5000, cap: count || undefined, onError: (url, err) => errors.push(err.message) });
            const startedAt = Date.now();
            if (!count) setTimeout(() => parser.abort(), 200);
            const result = await parser.fetch();
            const elapsed = Date.now() - startedAt;
            assert(`${label}: fetch() resolves right away without errors`, result.length === count && errors.length === 0 && elapsed < 2000, `${elapsed}ms ${errors}`);
        });
    }

    // --- Summary ---
    console.log(`\n${'─'.repeat(40)}`);
    console.log(`Results: ${passed + failed} tests, ${passed} passed, ${failed} failed`);
    if (failed === 0) {
        console.log('All tests passed!');
    }
    return failed;
}

(async () => {
    const server = await startServer();
    console.log(`Mock server started: ${BASE_URL}`);
    try {
        const failures = await runTests(server);
        process.exit(failures > 0 ? 1 : 0);
    } finally {
        server.close();
        const tmp = path.join(MOCK_DIR, 'sitemap_index_resolved.xml');
        if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
    }
})();
