import {
    CachedContentHandler,
    HttpHandler,
    SchemaUrlNotAllowedError,
    UriCacheRepository,
    UriResolver,
    UriResolverBuilder,
    isAllowedSchemaUrl,
} from '@aws/lsp-core'

/**
 * Loads only the default schema and files under its folder, like the built-in JSON and YAML loaders, so a `$schema`
 * written in an edited template cannot read local files or reach other hosts. Only https URLs can pass that rule, so
 * there is no file handler, and nothing loads if the default schema is not an https URL.
 */
export function createJsonSchemaResolver(defaultSchemaUri: string): UriResolver {
    const builder = new UriResolverBuilder()

    const cacheRepository = new UriCacheRepository()

    builder
        .addHandler(
            new CachedContentHandler({
                cacheRepository: cacheRepository,
            })
        )
        .addHandler(new HttpHandler())

    const resolve = builder.build()
    return async (uri: string) => {
        if (!isAllowedSchemaUrl(uri, defaultSchemaUri)) {
            throw new SchemaUrlNotAllowedError(uri)
        }
        return resolve(uri)
    }
}
