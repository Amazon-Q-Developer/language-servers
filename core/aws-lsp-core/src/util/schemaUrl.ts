/**
 * Rules for the built-in schema loaders of the JSON and YAML language services, and for hosts that want the same
 * restriction on their own resolver. A schema URL is loaded only if it is the default schema itself or an https
 * file under the default schema's folder (subfolders included), so a `$schema` or `$ref` written in an edited
 * document cannot make requests to other hosts or to other files on a shared host.
 *
 * Only https is ever loaded. A default schema that is not https (http:, file:, a name, or '') allows nothing, except
 * the hosts in `allowedSchemaHosts` and the built-in meta-schemas. That is deliberate and is not widened: a host that
 * needs more passes a `uriResolver`.
 * A host can also pass `allowedSchemaHosts` (https host names, exact match, no wildcards, default port only) to
 * allow every https URL on those hosts. This is the way to keep remote `$schema` working when the default schema
 * is '' (nothing is loaded without it). Name only hosts that serve schemas of one owner: a shared host such as
 * raw.githubusercontent.com lets anyone publish a schema.
 *
 * A refused URL makes no request. The services answer it to the library with an empty schema, so every other check of
 * the schema that named it still runs, and show a warning on the document for it, with the code SCHEMA_URL_NOT_ALLOWED
 * and the URL (see SchemaRefusals). The exception is a refused `$ref` with a `#/...` fragment: the library reports it
 * as unresolved and skips the rest of that schema's checks, as it did before the warning existed; the warning is still
 * added. A host `uriResolver` that throws an error with `code` SCHEMA_URL_NOT_ALLOWED gets the same answer (an empty
 * schema and the warning), not the library's load error. Some unusual URL spellings, relative schema paths and uncommon
 * YAML modeline forms may be refused without a warning; they are never fetched. A document whose own `$schema` is
 * refused is not validated against any schema (syntax is still checked): the libraries let a document's `$schema`
 * replace the default schema, so it does not fall back to the default. The reason is also written to the console once
 * (see warnRefusedSchema).
 * Redirects are not followed (`redirect: 'error'`), so an allowed URL that answers 3xx fails to load. Writing the
 * redirecting host in the list does not help: write the final URL in `$schema` or `defaultSchemaUri` and list that
 * host (json.schemastore.org answers 301 to www.schemastore.org).
 * The check and the request must use one string, because URL parsers do not all read unusual input the same way. Such
 * input is refused, and the URL that is requested is the one the check approved, in its canonical form.
 * `isAllowedSchemaUrl` only answers yes or no: a host that writes its own resolver must call `canonicalSchemaUrl` and
 * request the string it returns, never the raw input.
 * A default schema at the root of its site (`https://h.example/schema.json`, or just `https://h.example/`) allows
 * every path on that site.
 * The JSON language service serves the JSON Schema meta-schemas that vscode-json-languageservice ships (draft-04 and
 * draft-07) with no request, under their http and https forms, with or without the trailing `#` (builtInMetaSchema).
 * Draft 2019-09 and 2020-12 are not shipped, so they are refused like any other URL (with the warning above). The YAML
 * service has no built-in meta-schemas, so there they are refused too.
 */

import { URI } from 'vscode-uri'

const MAX_SCHEMA_BYTES = 64 * 1024 * 1024
const SCHEMA_TIMEOUT_MS = 60_000

/** Stable code of a refused schema URL. It is on `SchemaUrlNotAllowedError.code` and in the message the user sees. */
export const SCHEMA_URL_NOT_ALLOWED = 'SCHEMA_URL_NOT_ALLOWED'

/**
 * Thrown when a schema URL is refused, before any request. The message is shown to the user as a warning on the
 * document (see SchemaRefusals), so it names the URL and the code and holds no detail about the rule.
 */
export class SchemaUrlNotAllowedError extends Error {
    readonly code = SCHEMA_URL_NOT_ALLOWED

    constructor(url: string) {
        super(
            `${SCHEMA_URL_NOT_ALLOWED}: ${url} is not allowed by this server's schema rules, so the schema was not loaded.`
        )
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

/**
 * Whether a schema URL may be loaded. This only answers yes or no. A caller that makes the request itself must request
 * the string `canonicalSchemaUrl` returns for the same input, not the input.
 */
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
    // The language services pass `$ref` and `$schema` URLs through vscode-uri, which writes `@ + : = , ; ! $ & ( ) * '`
    // in a path as %XX. Compare both sides in one spelling, so a default whose folder holds one of these still matches.
    const requestedPath = comparablePath(requested.pathname)
    const allowedPath = comparablePath(allowed.pathname)
    // The default schema itself always loads, even if its own path holds an encoded separator.
    if (requestedPath === allowedPath) {
        return true
    }
    // Some hosts, raw.githubusercontent.com among them, decode these and resolve the path again.
    if (/%2f|%5c/i.test(requested.pathname)) {
        return false
    }
    const folder = allowedPath.slice(0, allowedPath.lastIndexOf('/') + 1)
    return requestedPath.startsWith(folder)
}

// Characters that vscode-uri percent-encodes in a path although they do not change its meaning.
const EQUIVALENT_ESCAPES = "!$&'()*+,:;=@"

/** One spelling of a path: the escapes above are written as the character, every other escape in upper case. */
function comparablePath(pathname: string): string {
    return pathname.replace(/%[0-9a-f]{2}/gi, escape => {
        const character = String.fromCharCode(parseInt(escape.slice(1), 16))
        return EQUIVALENT_ESCAPES.includes(character) ? character : escape.toUpperCase()
    })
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
