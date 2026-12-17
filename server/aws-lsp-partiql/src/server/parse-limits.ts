import { Diagnostic, DiagnosticSeverity } from '@aws/language-server-runtimes/server-interface'
import { type ANTLRErrorListener, CharStream, CommonTokenStream } from 'antlr4ng'
import { PartiQLTokens } from '../antlr-generated/PartiQLTokens'

/** Longest document, in characters, that is parsed for diagnostics, highlighting, hover and completions */
export const MAX_PARSED_DOCUMENT_LENGTH = 50_000

/**
 * Deepest nesting of parentheses, brackets, braces and bags (<< >>) in a document that is parsed. Brackets in
 * strings, quoted identifiers, Ion values and comments don't count.
 */
export const MAX_PARSED_NESTING_DEPTH = 200

const OPENING_TOKENS = new Set([
    PartiQLTokens.PAREN_LEFT,
    PartiQLTokens.BRACKET_LEFT,
    PartiQLTokens.BRACE_LEFT,
    PartiQLTokens.ANGLE_DOUBLE_LEFT,
])
const CLOSING_TOKENS = new Set([
    PartiQLTokens.PAREN_RIGHT,
    PartiQLTokens.BRACKET_RIGHT,
    PartiQLTokens.BRACE_RIGHT,
    PartiQLTokens.ANGLE_DOUBLE_RIGHT,
])

// The last text whose nesting was checked, and why it is not parsed. Validation, highlighting, hover and
// completion ask about the same text in turn.
let lastCheck: { text: string; reason: string | undefined } | undefined

/**
 * Whether the text has more characters that open a nesting level than MAX_PARSED_NESTING_DEPTH. Its tokens
 * can nest deeper than that only if it has, so that most documents need no count of their tokens.
 */
function hasManyOpeningCharacters(text: string): boolean {
    let count = 0
    for (let i = 0; i < text.length; i++) {
        const character = text[i]
        const opens = character === '(' || character === '[' || character === '{' || text.startsWith('<<', i)
        if (opens && ++count > MAX_PARSED_NESTING_DEPTH) {
            return true
        }
    }
    return false
}

/** How deep the tokens of the stream nest, up to just past MAX_PARSED_NESTING_DEPTH. It reads all of them. */
function nestingDepth(tokenStream: CommonTokenStream): number {
    tokenStream.fill()
    let depth = 0
    let deepest = 0
    for (const token of tokenStream.getTokens()) {
        if (OPENING_TOKENS.has(token.type)) {
            depth++
            deepest = Math.max(deepest, depth)
            if (deepest > MAX_PARSED_NESTING_DEPTH) {
                break
            }
        } else if (CLOSING_TOKENS.has(token.type) && depth > 0) {
            depth--
        }
    }
    return deepest
}

/**
 * The tokens of a document for the parser, or the reason why the document is not parsed: a document is parsed
 * when it is no longer than MAX_PARSED_DOCUMENT_LENGTH and its tokens nest no deeper than
 * MAX_PARSED_NESTING_DEPTH. The document is read into tokens once: when the nesting has to be counted, it is
 * counted on the tokens that the parser then reads.
 * @param errorListener Gets the errors of the lexer.
 */
export function tokensWithinLimits(
    text: string,
    errorListener?: ANTLRErrorListener
): { tokenStream: CommonTokenStream } | { reason: string } {
    if (text.length > MAX_PARSED_DOCUMENT_LENGTH) {
        return { reason: 'it is too large' }
    }
    const lexer = new PartiQLTokens(CharStream.fromString(text))
    lexer.removeErrorListeners()
    if (errorListener) {
        lexer.addErrorListener(errorListener)
    }
    const tokenStream = new CommonTokenStream(lexer)
    if (lastCheck?.text !== text) {
        const isTooDeep = hasManyOpeningCharacters(text) && nestingDepth(tokenStream) > MAX_PARSED_NESTING_DEPTH
        lastCheck = { text, reason: isTooDeep ? 'it is too deeply nested' : undefined }
    }
    return lastCheck.reason === undefined ? { tokenStream } : { reason: lastCheck.reason }
}

/** Why the document is not parsed (see tokensWithinLimits), or undefined when it is */
export function parseLimitReason(text: string): string | undefined {
    const checked = tokensWithinLimits(text)
    return 'reason' in checked ? checked.reason : undefined
}

/** An information diagnostic at the start of the document */
function note(message: string): Diagnostic {
    return {
        message,
        range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } },
        severity: DiagnosticSeverity.Information,
    }
}

/** The note for a document that is not parsed, for the reason that parseLimitReason gives */
export function parseLimitNote(reason: string): Diagnostic {
    return note(
        `Syntax errors, highlighting, hover and completions are not available for this document because ${reason}.`
    )
}

/** The note for a document whose check for syntax errors failed */
export function validationFailedNote(): Diagnostic {
    return note('Syntax errors are not available for this document because checking it failed.')
}
