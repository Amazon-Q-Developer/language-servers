export { AwsLanguageService } from '../language-service/awsLanguageService'
export { MutuallyExclusiveLanguageService } from '../language-service/mutuallyExclusiveLanguageService'
export { UriResolver } from '../content/uriResolver'
export * as completionItemUtils from '../util/completionItemUtils'
export * as textDocumentUtils from '../util/textDocumentUtils'
export {
    SCHEMA_URL_NOT_ALLOWED,
    SchemaUrlNotAllowedError,
    isAllowedSchemaUrl,
    canonicalSchemaUrl,
    fetchAllowedSchema,
    builtInMetaSchema,
} from '../util/schemaUrl'
export type { SchemaFetchResult } from '../util/schemaUrl'
export { SchemaRefusals, reportRefusedDefaultSchema } from '../util/schemaRefusals'
