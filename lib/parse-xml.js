'use strict';

const sax = require('sax');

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
 * Parse an XML string into `{ [rootName]: value }`, or null if there is no root element.
 * Elements become strings, or objects with `$` (attributes), `_` (text) and one key per child name.
 * This shape is returned to users as is, so changing it is a breaking change.
 * Throws if the XML is malformed. Anything after the root element is ignored.
 */
function parseXml(xml) {
    if (xml.trim() === '') return null;

    const parser = sax.parser(true);
    const stack = [];
    let result = null;

    parser.onopentag = ({ name, attributes }) => {
        stack.push({ name, attributes: { ...attributes }, children: {}, text: '', hasCdata: false });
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
        } else if (result === null) {
            result = {};
            setOwn(result, element.name, toValue(element));
        }
    };
    parser.onerror = (err) => {
        throw err;
    };

    try {
        // sax rejects an XML declaration after blank lines, which real sitemaps have. This also drops a BOM.
        parser.write(xml.trimStart()).close();
    } catch (err) {
        if (result === null) throw err;
    }
    return result;
}

module.exports = parseXml;
