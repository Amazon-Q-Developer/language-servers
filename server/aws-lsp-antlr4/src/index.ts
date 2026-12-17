import { ANTLR4LanguageServer } from './language-server/server'
import { ANTLR4LanguageService } from './language-service/service'
import {
    MAX_PARSED_DOCUMENT_LENGTH,
    MAX_PARSED_NESTING_DEPTH,
    type ParseLimits,
} from './language-service/utils/parseLimits'
export { ANTLR4LanguageServer, ANTLR4LanguageService, MAX_PARSED_DOCUMENT_LENGTH, MAX_PARSED_NESTING_DEPTH }
export type { ParseLimits }
