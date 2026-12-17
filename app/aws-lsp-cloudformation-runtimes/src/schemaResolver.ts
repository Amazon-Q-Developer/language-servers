import {
    CachedContentHandler,
    HttpHandler,
    NoRedirectHttpRequester,
    SchemaUrlNotAllowedError,
    UriCacheRepository,
    UriResolver,
    UriResolverBuilder,
    builtInMetaSchema,
    canonicalSchemaUrl,
} from '@aws/lsp-core'

/**
 * Loads only the default schema and files under its folder (and the hosts in `allowedSchemaHosts`), like the built-in
 * JSON and YAML loaders, so a `$schema` written in an edited template cannot read local files or reach other hosts.
 * Only https URLs can pass that rule, so there is no file handler (a `file:` schema no longer loads), and nothing
 * loads if the default schema is not an https URL. Redirects are not followed (Node only). A refused URL is not
 * requested: the resolver throws SchemaUrlNotAllowedError, and the JSON and YAML services answer the library with an
 * empty schema and show a warning with the code SCHEMA_URL_NOT_ALLOWED. The draft-04 and draft-07 meta-schemas load
 * from the library's copy.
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
        // The JSON Schema meta-schemas the JSON library ships are served from its copy, with no request, like the JSON
        // service does. The YAML service shares this resolver and asks for the alias target again without the `#`, so the
        // target's own forms (`http://json-schema.org/draft-0N/schema`, with or without `#`) are never aliased: that
        // would loop. The JSON library serves the form with `#` itself; the form without it gets an empty schema here,
        // which is not a refusal: the URL is a known meta-schema, so no warning is shown for it.
        const metaSchema = builtInMetaSchema(uri)
        if (metaSchema) {
            return JSON.parse(metaSchema).$ref.replace(/#$/, '') !== uri.replace(/#$/, '') ? metaSchema : '{}'
        }
        // Request the canonical URL the check approved, not the raw string: the pipeline below parses it again.
        const canonicalUri = canonicalSchemaUrl(uri, defaultSchemaUri, allowedSchemaHosts)
        if (!canonicalUri) {
            // Same as the built-in loaders: the service turns the error into an empty schema and a warning on the
            // document, and the reason is written to the console once.
            if (!warned) {
                warned = true
                console.warn(
                    `[@aws/lsp-cloudformation-runtimes] ${new SchemaUrlNotAllowedError(JSON.stringify(uri)).message}`
                )
            }
            throw new SchemaUrlNotAllowedError(uri)
        }
        return resolve(canonicalUri)
    }
}
