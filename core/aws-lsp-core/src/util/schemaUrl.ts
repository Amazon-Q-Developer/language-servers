/**
 * Rules for the built-in schema loaders of the JSON and YAML language services, and for hosts that want the same
 * restriction on their own resolver. A schema URL is loaded only if it is the default schema itself or an https
 * file under the default schema's folder, so a `$schema` or `$ref` written in an edited document cannot make
 * requests to other hosts or to other files on a shared host.
 */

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

export function isAllowedSchemaUrl(url: string, defaultSchemaUri: string | undefined): boolean {
    const allowed = parseHttps(defaultSchemaUri)
    const requested = parseHttps(url)
    if (!allowed || !requested || requested.origin !== allowed.origin) {
        return false
    }
    // Some hosts, raw.githubusercontent.com among them, decode these and resolve the path again.
    if (/%2f|%5c/i.test(requested.pathname)) {
        return false
    }
    const folder = allowed.pathname.slice(0, allowed.pathname.lastIndexOf('/') + 1)
    return requested.pathname === allowed.pathname || requested.pathname.startsWith(folder)
}

export interface SchemaFetchResult {
    ok: boolean
    content: string
}

/**
 * Loads an allowed schema URL without following redirects, with a time and size limit.
 */
export async function fetchAllowedSchema(
    url: string,
    defaultSchemaUri: string | undefined
): Promise<SchemaFetchResult> {
    if (!isAllowedSchemaUrl(url, defaultSchemaUri)) {
        throw new SchemaUrlNotAllowedError(url)
    }
    // AbortSignal.timeout fails on early Node 18 releases and is missing in older browsers, so use a timer instead.
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), SCHEMA_TIMEOUT_MS)
    try {
        const response = await fetch(url, { redirect: 'error', signal: controller.signal })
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
