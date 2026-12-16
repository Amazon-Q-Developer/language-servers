import {
    CachedContentHandler,
    HttpHandler,
    NoRedirectHttpRequester,
    SchemaUrlNotAllowedError,
    UriCacheRepository,
    UriResolver,
    UriResolverBuilder,
    canonicalSchemaUrl,
} from '@aws/lsp-core'

/**
 * Loads only the default schema and files under its folder (and the hosts in `allowedSchemaHosts`), like the built-in
 * JSON and YAML loaders, so a `$schema` written in an edited template cannot read local files or reach other hosts.
 * Only https URLs can pass that rule, so there is no file handler (a `file:` schema no longer loads), and nothing
 * loads if the default schema is not an https URL. Redirects are not followed. A refused URL resolves to an empty
 * schema, so the template looks like one with no `$schema`.
 */
export function createJsonSchemaResolver(defaultSchemaUri: string, allowedSchemaHosts?: string[]): UriResolver {
    const builder = new UriResolverBuilder()

    const cacheRepository = new UriCacheRepository()

    builder
        .addHandler(
            new CachedContentHandler({
                cacheRepository: cacheRepository,
                httpRequester: new NoRedirectHttpRequester(),
            })
        )
        .addHandler(new HttpHandler(new NoRedirectHttpRequester()))

    const resolve = builder.build()
    let warned = false
    return async (uri: string) => {
        // Request the canonical URL the check approved, not the raw string: the pipeline below parses it again.
        const canonicalUri = canonicalSchemaUrl(uri, defaultSchemaUri, allowedSchemaHosts)
        if (!canonicalUri) {
            // Same quiet result as the built-in loaders; the reason is written to the console once.
            if (!warned) {
                warned = true
                console.warn(
                    `[@aws/lsp-cloudformation-runtimes] ${new SchemaUrlNotAllowedError(JSON.stringify(uri)).message}`
                )
            }
            return '{}'
        }
        return resolve(canonicalUri)
    }
}
