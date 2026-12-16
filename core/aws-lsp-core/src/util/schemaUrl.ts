/**
 * Rules for the built-in schema loaders of the JSON and YAML language services, and for hosts that want the same
 * restriction on their own resolver. A schema URL is loaded only if it is the default schema itself or an https
 * file under the default schema's folder, so a `$schema` or `$ref` written in an edited document cannot make
 * requests to other hosts or to other files on a shared host.
 *
 * Only https is ever loaded. A default schema that is not https (http:, file:, a name, or '') allows nothing.
 * That is deliberate and is not widened: a host that needs it passes a `uriResolver`.
 * A host can also pass `allowedSchemaHosts` (https host names, exact match, no wildcards, default port only) to
 * allow every https URL on those hosts. This is the way to keep remote `$schema` working when the default schema
 * is '' (nothing is loaded without it). Name only hosts that serve schemas of one owner: a shared host such as
 * raw.githubusercontent.com lets anyone publish a schema.
 *
 * A refused URL is not an error for the user: the services resolve it to an empty schema, so the document looks like
 * one with no `$schema`. The reason goes to the console once (see warnRefusedSchema).
 * Redirects are not followed (`redirect: 'error'`), so an allowed host that answers 3xx fails to load. List the final
 * host of a redirect instead (json.schemastore.org answers 301 to www.schemastore.org).
 * The check and the request must use one string. Parsers disagree on odd input (a backslash ends the host for the
 * WHATWG URL parser, but vscode-uri and url.parse read on to the next slash), so a URL with a backslash, a tab, a new
 * line, a space or another control character is refused, and the URL that is requested is the one the check approved
 * in its canonical form (`canonicalSchemaUrl`), never the raw string.
 * A default schema URL with no folder (`https://h.example/`) allows every path on its origin.
 * The JSON language service serves the JSON Schema meta-schemas that vscode-json-languageservice ships (draft-04 and
 * draft-07) with no request, under their http and https forms, with or without the trailing `#` (builtInMetaSchema).
 * Draft 2019-09 and 2020-12 are not shipped, so they are refused like any other URL. The YAML service has no
 * built-in meta-schemas, so there they are refused too.
 */

import { URI } from 'vscode-uri'

const MAX_SCHEMA_BYTES = 64 * 1024 * 1024
const SCHEMA_TIMEOUT_MS = 60_000

/**
 * Thrown when a schema URL is refused.
 */
export class SchemaUrlNotAllowedError extends Error {
    constructor(url: string) {
        super(`Schema not loaded: ${url}`)
        this.name = 'SchemaUrlNotAllowedError'
    }
}

const UNSAFE_URL_CHARACTERS = /[\u0000-\u0020\u007f\\]/

/**
 * The URL to request for an allowed schema URL: the canonical (WHATWG) form of it, or undefined when the URL is not
 * allowed. Request this string, not the input. It is checked to read the same way in vscode-uri, which the
 * content handlers use, so no parser can send it to another host than the one that was checked.
 */
export function canonicalSchemaUrl(
    url: string,
    defaultSchemaUri: string | undefined,
    allowedSchemaHosts?: string[]
): string | undefined {
    if (!isAllowedSchemaUrl(url, defaultSchemaUri, allowedSchemaHosts)) {
        return undefined
    }
    const canonical = new URL(url)
    if (URI.parse(canonical.href).authority !== canonical.host) {
        return undefined
    }
    return canonical.href
}

export function isAllowedSchemaUrl(
    url: string,
    defaultSchemaUri: string | undefined,
    allowedSchemaHosts?: string[]
): boolean {
    // WHATWG URL drops tabs and new lines and reads a backslash as a slash. Other parsers do not.
    if (typeof url !== 'string' || UNSAFE_URL_CHARACTERS.test(url)) {
        return false
    }
    const requested = parseHttps(url)
    // A user name or password in a URL is a way to fake a host in front of the real one.
    if (!requested || requested.username || requested.password) {
        return false
    }
    if (isAllowedHost(requested, allowedSchemaHosts)) {
        return true
    }
    const allowed = parseHttps(defaultSchemaUri)
    if (!allowed || requested.origin !== allowed.origin) {
        return false
    }
    // Some hosts, raw.githubusercontent.com among them, decode these and resolve the path again.
    if (/%2f|%5c/i.test(requested.pathname)) {
        return false
    }
    const folder = allowed.pathname.slice(0, allowed.pathname.lastIndexOf('/') + 1)
    return requested.pathname === allowed.pathname || requested.pathname.startsWith(folder)
}

const META_SCHEMA_ALIASES: Record<string, string> = {
    '/draft-04/schema': 'http://json-schema.org/draft-04/schema#',
    '/draft-07/schema': 'http://json-schema.org/draft-07/schema#',
}

/**
 * The content to use for a JSON Schema meta-schema URL that vscode-json-languageservice already has built in, or
 * undefined for any other URL. The answer points at the built-in copy, so nothing is fetched. Use it only in a
 * JSON service: a service without the built-in copy would ask for the same URL again.
 */
export function builtInMetaSchema(url: string): string | undefined {
    let parsed: URL
    try {
        parsed = new URL(url)
    } catch {
        return undefined
    }
    if (
        (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') ||
        parsed.hostname !== 'json-schema.org' ||
        parsed.port !== '' ||
        parsed.username ||
        parsed.password ||
        parsed.search ||
        (parsed.hash !== '' && parsed.hash !== '#')
    ) {
        return undefined
    }
    const target = META_SCHEMA_ALIASES[parsed.pathname]
    return target ? JSON.stringify({ $ref: target }) : undefined
}

function isAllowedHost(requested: URL, allowedSchemaHosts: string[] | undefined): boolean {
    // new URL lower-cases the host, so compare lower-case. A non-default port is not a listed host.
    return (
        requested.port === '' &&
        (allowedSchemaHosts ?? []).some(host => typeof host === 'string' && host.toLowerCase() === requested.hostname)
    )
}

export interface SchemaFetchResult {
    ok: boolean
    content: string
}

// Default schemas whose refusal has been logged, so a document edited key by key logs once, not per keystroke.
const warnedDefaultSchemas = new Set<string>()

function warnRefusedSchema(
    url: string,
    defaultSchemaUri: string | undefined,
    allowedSchemaHosts: string[] | undefined
): void {
    const hosts = allowedSchemaHosts?.length ? ` and https files on ${allowedSchemaHosts.join(', ')}` : ''
    const key = `${defaultSchemaUri ?? ''}\n${hosts}`
    if (warnedDefaultSchemas.has(key)) {
        return
    }
    warnedDefaultSchemas.add(key)
    const rule = parseHttps(defaultSchemaUri)
        ? `only loads the default schema (${defaultSchemaUri}) and https files in its folder${hosts}`
        : `loads nothing${hosts ? ` except https files on ${allowedSchemaHosts!.join(', ')}` : ''}, because the default schema (${defaultSchemaUri || 'not set'}) is not an https URL`
    // The URL comes from the edited document, so quote it to keep it on one log line.
    console.warn(
        `[@aws/lsp-json, @aws/lsp-yaml] Schema not loaded: ${JSON.stringify(url)}. Without a uriResolver, the built-in ` +
            `schema loader ${rule}. Pass a uriResolver or allowedSchemaHosts to load schemas from other locations. ` +
            'Later refusals for this default schema are not logged.'
    )
}

/**
 * Loads an allowed schema URL without following redirects, with a time and size limit.
 */
export async function fetchAllowedSchema(
    url: string,
    defaultSchemaUri: string | undefined,
    allowedSchemaHosts?: string[]
): Promise<SchemaFetchResult> {
    const canonicalUrl = canonicalSchemaUrl(url, defaultSchemaUri, allowedSchemaHosts)
    if (!canonicalUrl) {
        warnRefusedSchema(url, defaultSchemaUri, allowedSchemaHosts)
        throw new SchemaUrlNotAllowedError(url)
    }
    // AbortSignal.timeout fails on early Node 18 releases and is missing in older browsers, so use a timer instead.
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), SCHEMA_TIMEOUT_MS)
    try {
        const response = await fetch(canonicalUrl, { redirect: 'error', signal: controller.signal })
        return { ok: response.ok, content: await readLimited(response, url) }
    } finally {
        clearTimeout(timer)
    }
}

async function readLimited(response: Response, url: string): Promise<string> {
    if (!response.body) {
        return ''
    }
    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    let size = 0
    let content = ''
    for (;;) {
        const { done, value } = await reader.read()
        if (done) {
            return content + decoder.decode()
        }
        size += value.byteLength
        if (size > MAX_SCHEMA_BYTES) {
            await reader.cancel()
            throw new Error(`Schema too large: ${url}`)
        }
        content += decoder.decode(value, { stream: true })
    }
}

function parseHttps(url: string | undefined): URL | undefined {
    if (!url) {
        return undefined
    }
    try {
        const parsed = new URL(url)
        return parsed.protocol === 'https:' ? parsed : undefined
    } catch {
        return undefined
    }
}
