'use strict';

const sax = require('sax');

const SITEMAP_NAMESPACE = /^https?:\/\/(www\.sitemaps\.org\/schemas\/sitemap\/0\.9|www\.google\.com\/schemas\/sitemap\/0\.(84|9))\/?$/;

// CDATA sections and comments are matched first so that an "&" inside them is left alone.
const CDATA_COMMENT_OR_BARE_AMPERSAND = /<!\[CDATA\[[\s\S]*?(?:\]\]>|$)|<!--[\s\S]*?(?:-->|$)|&(?!(?:amp|lt|gt|quot|apos|#\d+|#[xX][\da-fA-F]+);)/g;

/** Escape each "&" that does not start an entity, as in `?a=1&b=2`. */
function escapeBareAmpersands(xml) {
    return xml.replace(CDATA_COMMENT_OR_BARE_AMPERSAND, match => (match === '&' ? '&amp;' : match));
}

/** Prefixes bound to the sitemap namespace within an element, given those of its parent. */
function sitemapPrefixes(attributes, inherited) {
    const declared = Object.keys(attributes).filter(name => name.startsWith('xmlns:'));
    if (declared.length === 0) return inherited;
    const prefixes = new Set(inherited);
    for (const name of declared) {
        const prefix = name.slice('xmlns:'.length);
        if (SITEMAP_NAMESPACE.test(attributes[name].trim())) prefixes.add(prefix);
        else prefixes.delete(prefix);
    }
    return prefixes;
}

/** `ns0:url` becomes `url` if `ns0` is bound to the sitemap namespace. Other names are kept as is. */
function withoutSitemapPrefix(name, prefixes) {
    const colon = name.indexOf(':');
    return colon !== -1 && prefixes.has(name.slice(0, colon)) ? name.slice(colon + 1) : name;
}

/** Set a property as plain data, even for names such as `__proto__`. */
function setOwn(target, name, value) {
    Object.defineProperty(target, name, { value, writable: true, enumerable: true, configurable: true });
}

/** Repeated names are collected into an array. */
function addChild(children, name, value) {
    if (!Object.hasOwn(children, name)) {
        setOwn(children, name, value);
    } else if (Array.isArray(children[name])) {
        children[name].push(value);
    } else {
        setOwn(children, name, [children[name], value]);
    }
}

/** Convert a closed element to a string, or to an object if it has attributes or children. */
function toValue({ attributes, children, text, hasCdata }) {
    const hasAttributes = Object.keys(attributes).length > 0;
    const hasText = hasCdata || text.trim() !== '';
    if (!hasAttributes && Object.keys(children).length === 0) return hasText ? text.trim() : text;

    const value = {};
    if (hasText) value._ = text.trim();
    if (hasAttributes) value.$ = attributes;
    for (const name of Object.keys(children)) setOwn(value, name, children[name]);
    return value;
}

/**
 * Parse an XML string into `{ document, error }`.
 * `document` is `{ [rootName]: value }`, or null if there is no root element.
 * Elements become strings, or objects with `$` (attributes), `_` (text) and one key per child name.
 * This shape is returned to users as is, so changing it is a breaking change.
 * `error` is null unless the XML is malformed. `document` then holds the children of the root
 * that were complete before the error. Anything after the root element is ignored.
 */
function parseXml(xml) {
    if (xml.trim() === '') return { document: null, error: null };

    const parser = sax.parser(true);
    const stack = [];
    let document = null;

    const setDocument = (root) => {
        document = {};
        setOwn(document, root.name, toValue(root));
    };

    parser.onopentag = ({ name, attributes }) => {
        const prefixes = sitemapPrefixes(attributes, stack.at(-1)?.prefixes ?? new Set());
        stack.push({ name: withoutSitemapPrefix(name, prefixes), prefixes, attributes: { ...attributes }, children: {}, text: '', hasCdata: false });
    };
    parser.ontext = (text) => {
        if (stack.length > 0) stack.at(-1).text += text;
    };
    parser.oncdata = (text) => {
        if (stack.length === 0) return;
        stack.at(-1).text += text;
        stack.at(-1).hasCdata = true;
    };
    parser.onclosetag = () => {
        const element = stack.pop();
        if (stack.length > 0) {
            addChild(stack.at(-1).children, element.name, toValue(element));
        } else if (document === null) {
            setDocument(element);
        }
    };
    parser.onerror = (err) => {
        throw err;
    };

    try {
        // sax rejects an XML declaration after blank lines, which real sitemaps have. This also drops a BOM.
        parser.write(escapeBareAmpersands(xml.trimStart())).close();
    } catch (error) {
        if (document === null) {
            if (stack.length > 0) setDocument(stack[0]);
            return { document, error };
        }
    }
    return { document, error: null };
}

module.exports = parseXml;
