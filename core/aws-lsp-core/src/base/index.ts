export { AwsLanguageService } from '../language-service/awsLanguageService'
export { MutuallyExclusiveLanguageService } from '../language-service/mutuallyExclusiveLanguageService'
export { UriResolver } from '../content/uriResolver'
export * as completionItemUtils from '../util/completionItemUtils'
export * as textDocumentUtils from '../util/textDocumentUtils'
export {
    SchemaUrlNotAllowedError,
    isAllowedSchemaUrl,
    canonicalSchemaUrl,
    fetchAllowedSchema,
    builtInMetaSchema,
    warnUnusableAllowedHosts,
} from '../util/schemaUrl'
export type { SchemaFetchResult } from '../util/schemaUrl'
