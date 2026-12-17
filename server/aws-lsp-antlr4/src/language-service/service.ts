import {
    Diagnostic,
    Hover,
    DiagnosticSeverity,
    TextDocument,
    CompletionList,
    CompletionItem,
} from '@aws/language-server-runtimes/server-interface'

import { type AwsLanguageService } from '@aws/lsp-core'
import {
    CommonTokenStream,
    Token,
    CharStream,
    ATNSimulator,
    Recognizer,
    BaseErrorListener,
    type ANTLRErrorListener,
    type Lexer,
    type Parser,
} from 'antlr4ng'
import { getPosition, getTokenIndexFromParseTree, getCandidates } from './utils/completion'
import {
    checkParseLimits,
    mayNestTooDeep,
    nestsTooDeep,
    parseLimitNote,
    type CheckedParseLimits,
    type ParseLimits,
} from './utils/parseLimits'
import type { TextEdit } from 'vscode-languageserver-textdocument'

export function normalizeQuery(data: string): string {
    return data != null ? data : ''
}

export function createANTLR4LanguageService(
    supportedLanguageIds: string[],
    antlrLexerConstructor: (charStream: CharStream) => Lexer,
    antlrParserConstructor: (tokenStream: CommonTokenStream) => Parser,
    parserRoot: string,
    ignoredTokens?: number[],
    parseLimits?: ParseLimits
) {
    return new ANTLR4LanguageService(
        supportedLanguageIds,
        antlrLexerConstructor,
        antlrParserConstructor,
        parserRoot,
        ignoredTokens,
        parseLimits
    )
}

// Collector used to give to the ANTLR parser and lexer to store the diagnostics.
class DiagnosticsCollector extends BaseErrorListener {
    private _diagnostics: Diagnostic[] = []

    constructor(private _document: TextDocument) {
        super()
    }

    // We only use the parser for diagnostics, so we're only interested in the syntaxError method for this class.
    override syntaxError(recognizer: Recognizer<ATNSimulator>, offendingSymbol: Token | null) {
        this._diagnostics.push({
            message: `Unexpected token: ${offendingSymbol?.text}`,
            range: {
                start: this._document.positionAt(offendingSymbol?.start ?? 0),
                end: this._document.positionAt(offendingSymbol?.stop ?? 0),
            },
            severity: DiagnosticSeverity.Error,
        })
    }

    get errors() {
        return this._diagnostics
    }
}

export class ANTLR4LanguageService implements AwsLanguageService {
    private lexerConstructor
    private parserConstructor
    protected parserRoot
    protected ignoredTokens
    protected parseLimits: CheckedParseLimits
    // The last text whose nesting was checked, and why it is not parsed. Validation and completion ask about
    // the same text in turn.
    private lastLimitCheck: { text: string; reason: string | undefined } | undefined

    /**
     * @param parseLimits Limits on the documents that are parsed, see ParseLimits. By default, documents longer
     * than 50,000 characters or nesting "(", "[" and "{" deeper than 200 aren't parsed.
     * @throws RangeError or TypeError for limits that can't be meant, see checkParseLimits.
     */
    constructor(
        private supportedLanguageIds: string[],
        lexerConstructor: (charStream: CharStream) => Lexer,
        parserConstructor: (tokenStream: CommonTokenStream) => Parser,
        parserRoot: string,
        ignoredTokens?: number[],
        parseLimits?: ParseLimits
    ) {
        this.lexerConstructor = lexerConstructor
        this.parserConstructor = parserConstructor
        this.parserRoot = parserRoot
        this.ignoredTokens = new Set(ignoredTokens ?? [])
        this.parseLimits = checkParseLimits(parseLimits)
    }
    isSupported(document: TextDocument): boolean {
        return this.supportedLanguageIds.includes(document.languageId)
    }

    /**
     * The tokens of the text for the parser, or the reason why the text is not parsed: it is longer than the
     * length limit, or its tokens nest deeper than the depth limit. The text is read into tokens once: when the
     * nesting has to be counted, it is counted on the tokens that the parser then reads.
     * @param errorListener Gets the errors of the lexer.
     */
    protected tokensWithinLimits(
        text: string,
        errorListener: ANTLRErrorListener = new BaseErrorListener()
    ): { tokenStream: CommonTokenStream } | { reason: string } {
        if (text.length > this.parseLimits.maxDocumentLength) {
            return { reason: 'it is too large' }
        }
        const lexer = this.lexerConstructor(CharStream.fromString(text))
        lexer.removeErrorListeners()
        lexer.addErrorListener(errorListener)
        const tokenStream = new CommonTokenStream(lexer)
        if (this.lastLimitCheck?.text !== text) {
            const isTooDeep = mayNestTooDeep(text, this.parseLimits) && nestsTooDeep(tokenStream, this.parseLimits)
            this.lastLimitCheck = { text, reason: isTooDeep ? 'it is too deeply nested' : undefined }
        }
        return this.lastLimitCheck.reason === undefined ? { tokenStream } : { reason: this.lastLimitCheck.reason }
    }

    /**
     * Why the text is not parsed (see tokensWithinLimits), or undefined when it is. A subclass that overrides
     * doValidation or doComplete can call this to keep the limits.
     */
    protected parseLimitReason(text: string): string | undefined {
        const checked = this.tokensWithinLimits(text)
        return 'reason' in checked ? checked.reason : undefined
    }

    public async doValidation(textDocument: TextDocument): Promise<Diagnostic[]> {
        const text = normalizeQuery(textDocument.getText())
        const diagnosticsCollector = new DiagnosticsCollector(textDocument)
        // The lexer reports to the collector too
        const checked = this.tokensWithinLimits(text, diagnosticsCollector)
        if ('reason' in checked) {
            return [parseLimitNote(checked.reason)]
        }

        const parser = this.createAntlrParser(text, diagnosticsCollector, checked.tokenStream)

        // Try to create the syntax tree, will report errors to collector if encounters errors.
        // @ts-ignore the root name depends on the Parser grammar, we assume what the integrators provides actually exists.
        parser[this.parserRoot]()
        return diagnosticsCollector.errors
    }

    public async doComplete(
        textDocument: TextDocument,
        position: { line: number; character: number }
    ): Promise<CompletionList | null> {
        const text = normalizeQuery(textDocument.getText())
        const checked = this.tokensWithinLimits(text)
        if ('reason' in checked) {
            return null
        }
        position = getPosition(text, position)
        const parser = this.createAntlrParser(text, undefined, checked.tokenStream)
        const tokenIndex = getTokenIndexFromParseTree(parser, this.parserRoot, position)
        const candidates = getCandidates(parser, tokenIndex, this.ignoredTokens)
        const items: CompletionItem[] = []
        candidates.tokens.forEach((_, token) => {
            let symbolicName = parser.vocabulary.getLiteralName(token)
            if (symbolicName) {
                symbolicName = symbolicName.replace(/["']/g, '')
                items.push({
                    label: symbolicName.toUpperCase(),
                })
            }
        })

        return {
            isIncomplete: false,
            items,
        }
    }
    public async doHover(): Promise<Hover | null> {
        // not supported
        return null
    }
    public format(): TextEdit[] {
        // not supported
        return []
    }

    /**
     * A parser for the input.
     * @param tokenStream The tokens of the input, when they are made already (see tokensWithinLimits), so that
     * the input is read into tokens once.
     */
    protected createAntlrParser(
        input: string,
        diagnosticsCollector = new BaseErrorListener(),
        tokenStream?: CommonTokenStream
    ) {
        if (!tokenStream) {
            // Set up ANTLR lexer
            const inputStream = CharStream.fromString(normalizeQuery(input))
            const lexer = this.lexerConstructor(inputStream)
            lexer.removeErrorListeners()
            lexer.addErrorListener(diagnosticsCollector)
            tokenStream = new CommonTokenStream(lexer)
        }

        // Set up ANTLR parser
        const parser = this.parserConstructor(tokenStream)
        parser.removeErrorListeners()
        parser.addErrorListener(diagnosticsCollector)

        return parser
    }
}
