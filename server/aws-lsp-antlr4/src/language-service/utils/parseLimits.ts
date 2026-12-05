import { Diagnostic, DiagnosticSeverity } from '@aws/language-server-runtimes/server-interface'
import type { CommonTokenStream } from 'antlr4ng'

/** Default longest document, in characters, that is parsed for diagnostics and completions */
export const MAX_PARSED_DOCUMENT_LENGTH = 50_000

/** Default deepest nesting of the opening tokens in a document that is parsed for diagnostics and completions */
export const MAX_PARSED_NESTING_DEPTH = 200

/**
 * Limits on the documents that the language service parses. A document past them gets one information diagnostic
 * instead of syntax errors, and no completions, because parsing it can take long or overflow the stack.
 */
export interface ParseLimits {
    /** Longest document, in characters, that is parsed. Default MAX_PARSED_DOCUMENT_LENGTH; Infinity turns it off. */
    maxDocumentLength?: number
    /** Deepest nesting that is parsed. Default MAX_PARSED_NESTING_DEPTH; Infinity turns it off. */
    maxNestingDepth?: number
    /**
     * The tokens that open a nesting level, each given by its text or by its type in the lexer. Default "(",
     * "[" and "{". A text is compared with the text of a token as the document has it, so give the type of a
     * token that can be written in more than one way, such as a keyword in a language that ignores case.
     * Nesting is counted on the tokens of the grammar's lexer, so brackets in strings and comments don't count.
     * Must be given together with closingTokens.
     */
    openingTokens?: (string | number)[]
    /** The tokens that close a nesting level, given as in openingTokens. Default ")", "]" and "}". */
    closingTokens?: (string | number)[]
}

/** ParseLimits with the defaults filled in */
export interface CheckedParseLimits {
    maxDocumentLength: number
    maxNestingDepth: number
    openingTokens: ReadonlySet<string | number>
    closingTokens: ReadonlySet<string | number>
}

const DEFAULT_OPENING_TOKENS = ['(', '[', '{']
const DEFAULT_CLOSING_TOKENS = [')', ']', '}']

/**
 * The limits with the defaults filled in.
 * @throws RangeError or TypeError for limits that can't be meant: a length or a depth that is not a number
 * from 0 up, only one of openingTokens and closingTokens, or a token in both of them.
 */
export function checkParseLimits(limits: ParseLimits = {}): CheckedParseLimits {
    for (const name of ['maxDocumentLength', 'maxNestingDepth'] as const) {
        const value = limits[name]
        if (value !== undefined && !(typeof value === 'number' && value >= 0)) {
            throw new RangeError(`ParseLimits.${name} must be a number from 0 up, or Infinity, and is ${value}`)
        }
    }
    if ((limits.openingTokens === undefined) !== (limits.closingTokens === undefined)) {
        throw new TypeError('ParseLimits.openingTokens and closingTokens must be given together')
    }
    const openingTokens = new Set(limits.openingTokens ?? DEFAULT_OPENING_TOKENS)
    const closingTokens = new Set(limits.closingTokens ?? DEFAULT_CLOSING_TOKENS)
    for (const token of openingTokens) {
        if (closingTokens.has(token)) {
            throw new TypeError(`ParseLimits.openingTokens and closingTokens both have ${JSON.stringify(token)}`)
        }
    }
    return {
        maxDocumentLength: limits.maxDocumentLength ?? MAX_PARSED_DOCUMENT_LENGTH,
        maxNestingDepth: limits.maxNestingDepth ?? MAX_PARSED_NESTING_DEPTH,
        openingTokens,
        closingTokens,
    }
}

/**
 * Whether the tokens of the text can nest deeper than the limit, so that they have to be counted. They can't
 * when every opening token is given by its text and the text has no more of those texts than the limit, which
 * holds for most documents.
 */
export function mayNestTooDeep(text: string, limits: CheckedParseLimits): boolean {
    if (limits.maxNestingDepth === Infinity) {
        return false
    }
    let count = 0
    for (const token of limits.openingTokens) {
        if (typeof token !== 'string') {
            return true
        }
        for (let at = text.indexOf(token); at !== -1; at = text.indexOf(token, at + 1)) {
            if (++count > limits.maxNestingDepth) {
                return true
            }
        }
    }
    return false
}

/** Whether the tokens of the stream nest deeper than the limit. It reads all of them. */
export function nestsTooDeep(tokenStream: CommonTokenStream, limits: CheckedParseLimits): boolean {
    tokenStream.fill()
    const isOneOf = (tokens: ReadonlySet<string | number>, type: number, text: string | undefined) =>
        tokens.has(type) || (text !== undefined && tokens.has(text))
    let depth = 0
    for (const token of tokenStream.getTokens()) {
        const text = token.text
        if (isOneOf(limits.openingTokens, token.type, text)) {
            if (++depth > limits.maxNestingDepth) {
                return true
            }
        } else if (depth > 0 && isOneOf(limits.closingTokens, token.type, text)) {
            depth--
        }
    }
    return false
}

/** An information diagnostic at the start of the document */
function note(message: string): Diagnostic {
    return {
        message,
        range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } },
        severity: DiagnosticSeverity.Information,
    }
}

/** The note for a document that is not parsed, for the reason that the language service gives */
export function parseLimitNote(reason: string): Diagnostic {
    return note(`Syntax errors and completions are not available for this document because ${reason}.`)
}

/** The note for a document whose check for syntax errors failed */
export function validationFailedNote(): Diagnostic {
    return note('Syntax errors are not available for this document because checking it failed.')
}
