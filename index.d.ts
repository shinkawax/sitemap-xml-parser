declare class SitemapXMLParser {
    constructor(url: string, options?: SitemapXMLParser.SitemapOptions);
    fetch(): Promise<SitemapXMLParser.SitemapEntry[]>;
    abort(): void;
}

declare namespace SitemapXMLParser {
    interface SitemapEntry {
        loc: string;
        lastmod?: string;
        changefreq?: string;
        priority?: string;
        [key: string]: unknown;
    }

    interface SitemapOptions {
        delay?: number;
        limit?: number;
        timeout?: number;
        cap?: number;
        strict?: boolean;
        headers?: Record<string, string>;
        onError?: (url: string, error: Error) => void;
        onEntry?: (entry: SitemapEntry) => void;
    }
}

export = SitemapXMLParser;
