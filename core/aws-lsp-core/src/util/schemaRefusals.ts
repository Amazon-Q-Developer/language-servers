/**
 * Shows a refused schema URL to the user without changing how the schema libraries validate.
 *
 * The built-in loaders refuse a URL (see schemaUrl.ts) by throwing SchemaUrlNotAllowedError before any request. A
 * library that gets a throw from its loader reports the load error and skips every other check of that schema, so a
 * refused `$ref` in a schema that did load would turn off the rest of that schema's validation. So the services wrap
 * their loader with `SchemaRefusals.wrap`: a refusal is recorded and the loader answers '{}', as before the warning
 * existed, and the library validates as it always did. A resolver of the host that throws an error with the code
 * SCHEMA_URL_NOT_ALLOWED is handled the same way. After the library has validated, the service asks
 * `diagnostics(rootUrl)` for one warning per refused URL that the document's own schema chain reached.
 *
 * The chain is built from what the loader returned, not from the library: each loaded schema's external `$ref` targets
 * are recorded (url -> targets), and `diagnostics` walks them from the document's schema URL. The records live as long
 * as the service, so a schema the library serves from its own cache still warns, and a refusal reached by one
 * document's schema does not warn on a document whose chain does not contain it.
 *
 * shortcut: the records are never dropped, like the libraries' own schema caches. Add eviction if a host keeps one
 * service alive while documents name an unbounded set of different refused `$schema` URLs.
 */

import { Diagnostic, DiagnosticSeverity } from 'vscode-languageserver-types'
import { URI } from 'vscode-uri'
import { SCHEMA_URL_NOT_ALLOWED, SchemaUrlNotAllowedError, canonicalSchemaUrl } from './schemaUrl'

/**
 * One spelling of a URL for comparing, without the fragment. The JSON library passes the loader vscode-uri's spelling
 * (`(` as `%28`), while a document or a schema writes `(`, so both go through vscode-uri.
 */
function urlKey(url: string, base?: string): string {
    for (const resolveAgainst of [undefined, base]) {
        try {
            const parsed = new URL(url, resolveAgainst)
            parsed.hash = ''
            return URI.parse(parsed.href).toString()
        } catch {
            // An absolute URL needs no base; a relative one needs a valid base. Try the next.
        }
    }
    return url.split('#')[0]
}

// The code check also covers a copy of the error class from a second install of @aws/lsp-core.
function isRefusal(error: unknown): boolean {
    return (
        error instanceof SchemaUrlNotAllowedError ||
        (error as { code?: unknown } | undefined)?.code === SCHEMA_URL_NOT_ALLOWED
    )
}

/** The external `$ref` targets of a schema (same-document `#...` refs are not external), as absolute URL keys. */
function externalRefs(baseUrl: string, content: string): string[] {
    let schema: unknown
    try {
        schema = JSON.parse(content)
    } catch {
        return []
    }
    const targets = new Set<string>()
    const pending: unknown[] = [schema]
    while (pending.length) {
        const node = pending.pop()
        if (Array.isArray(node)) {
            pending.push(...node)
        } else if (node && typeof node === 'object') {
            for (const [key, value] of Object.entries(node)) {
                if (key === '$ref' && typeof value === 'string' && !value.startsWith('#')) {
                    try {
                        targets.add(urlKey(new URL(value, baseUrl).href))
                    } catch {
                        // Not a URL: the library reports it itself.
                    }
                } else {
                    pending.push(value)
                }
            }
        }
    }
    return [...targets]
}

export class SchemaRefusals {
    private readonly refused = new Map<string, string>()
    private readonly refs = new Map<string, string[]>()

    /** `load`, with a refusal answered as an empty schema (and recorded) and the `$ref` targets of a result recorded. */
    wrap(load: (url: string) => Promise<string>): (url: string) => Promise<string> {
        return async (url: string) => {
            try {
                const content = await load(url)
                this.refs.set(urlKey(url), externalRefs(url, content))
                return content
            } catch (error) {
                if (!isRefusal(error)) {
                    throw error
                }
                this.refused.set(urlKey(url), url)
                return '{}'
            }
        }
    }

    /**
     * One warning for each refused URL in the schema chain that starts at `rootUrl` (the document's own `$schema`, or the
     * default schema). `ignoreUrl`, the default schema, is never shown: a default that is refused is a host setting
     * the user cannot change, and `reportRefusedDefaultSchema` tells the host developer once. A relative `rootUrl`
     * is read against `documentUri`, as the libraries do.
     */
    diagnostics(rootUrl: string | undefined, ignoreUrl?: string, documentUri?: string): Diagnostic[] {
        const diagnostics: Diagnostic[] = []
        if (!rootUrl) {
            return diagnostics
        }
        const ignored = ignoreUrl ? urlKey(ignoreUrl) : undefined
        const seen = new Set<string>()
        const pending = [urlKey(rootUrl, documentUri)]
        while (pending.length) {
            const key = pending.pop()!
            if (seen.has(key)) {
                continue
            }
            seen.add(key)
            const refusedUrl = this.refused.get(key)
            if (refusedUrl !== undefined) {
                if (key !== ignored) {
                    diagnostics.push({
                        severity: DiagnosticSeverity.Warning,
                        // The libraries give no position for a schema chain; the start of the document is where they
                        // put the "$ref can not be resolved" warning too.
                        range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } },
                        message: new SchemaUrlNotAllowedError(refusedUrl).message,
                        code: SCHEMA_URL_NOT_ALLOWED,
                        source: 'aws-lsp-schema',
                    })
                }
                continue
            }
            pending.push(...(this.refs.get(key) ?? []))
        }
        return diagnostics
    }
}

/**
 * A default schema that the built-in loader cannot load (not an https URL) is a setting of the host, so the host
 * developer is told once, in the console, and no document shows a warning for it. An empty default means none is set.
 */
export function reportRefusedDefaultSchema(
    service: string,
    defaultSchemaUri: string | undefined,
    allowedSchemaHosts?: string[]
): void {
    if (defaultSchemaUri && !canonicalSchemaUrl(defaultSchemaUri, defaultSchemaUri, allowedSchemaHosts)) {
        console.error(
            `[${service}] The default schema ${JSON.stringify(defaultSchemaUri)} is not an https URL, so the built-in ` +
                'schema loader will not load it and documents are not validated against it. Set an https defaultSchemaUri ' +
                'or pass a uriResolver.'
        )
    }
}
