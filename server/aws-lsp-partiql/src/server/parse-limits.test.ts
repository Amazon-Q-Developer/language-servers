import { DiagnosticSeverity } from '@aws/language-server-runtimes/server-interface'
import { TextDocument } from 'vscode-languageserver-textdocument'
import { CharStream, Token } from 'antlr4ng'
import { MAX_PARSED_DOCUMENT_LENGTH, MAX_PARSED_NESTING_DEPTH, parseLimitNote, parseLimitReason } from './parse-limits'
import { createPartiQLLanguageService, semanticTokensLegend } from './language-service'
import { PartiQLTokens } from '../antlr-generated/PartiQLTokens'
import { string2TokenTypes } from './syntax-highlighting/parser-tokens'
import { ensureParserInitialized, globalParser } from './tree-sitter-parser/parserUtil'

describe('parse limits', () => {
    it('should parse a document within the limits', () => {
        expect(parseLimitReason('SELECT a FROM t WHERE (b = 1)')).toBeUndefined()
    })

    it('should parse a document at the length limit', () => {
        expect(parseLimitReason('a'.repeat(MAX_PARSED_DOCUMENT_LENGTH))).toBeUndefined()
    })

    it('should not parse a document over the length limit', () => {
        expect(parseLimitReason('a'.repeat(MAX_PARSED_DOCUMENT_LENGTH + 1))).toBe('it is too large')
    })

    it('should parse a document nested to the depth limit', () => {
        for (const [open, close] of [
            ['(', ')'],
            ['[', ']'],
            ['{', '}'],
        ]) {
            const text = open.repeat(MAX_PARSED_NESTING_DEPTH) + close.repeat(MAX_PARSED_NESTING_DEPTH)
            expect(parseLimitReason(text)).toBeUndefined()
        }
    })

    it('should not parse a document nested deeper than the depth limit', () => {
        for (const open of ['(', '[', '{']) {
            expect(parseLimitReason(open.repeat(MAX_PARSED_NESTING_DEPTH + 1))).toBe('it is too deeply nested')
        }
    })

    it('should count nesting across bracket kinds', () => {
        const text = '([{'.repeat(Math.ceil((MAX_PARSED_NESTING_DEPTH + 1) / 3))
        expect(parseLimitReason(text)).toBe('it is too deeply nested')
    })

    it('should count sibling groups separately', () => {
        const text = '(1), '.repeat(MAX_PARSED_NESTING_DEPTH * 2)
        expect(parseLimitReason(text)).toBeUndefined()
    })

    it('should not let unmatched closing brackets lower the depth', () => {
        const text = ')'.repeat(MAX_PARSED_NESTING_DEPTH) + '('.repeat(MAX_PARSED_NESTING_DEPTH)
        expect(parseLimitReason(text)).toBeUndefined()
    })

    it('should count bags as nesting', () => {
        const atLimit = '<<'.repeat(MAX_PARSED_NESTING_DEPTH) + '>>'.repeat(MAX_PARSED_NESTING_DEPTH)
        expect(parseLimitReason(atLimit)).toBeUndefined()
        expect(parseLimitReason('<<'.repeat(MAX_PARSED_NESTING_DEPTH + 1))).toBe('it is too deeply nested')
        expect(parseLimitReason('<<(['.repeat(Math.ceil((MAX_PARSED_NESTING_DEPTH + 1) / 3)))).toBe(
            'it is too deeply nested'
        )
    })

    it('should not count brackets in strings, quoted identifiers, Ion values and comments', () => {
        const brackets = '(<<[{'.repeat(MAX_PARSED_NESTING_DEPTH)
        for (const text of [
            `SELECT '${brackets}' FROM t`,
            `SELECT "${brackets}" FROM t`,
            `SELECT \`"${brackets}"\` FROM t`,
            `SELECT a FROM t -- ${brackets}`,
            `SELECT a /* ${brackets} */ FROM t`,
        ]) {
            expect(parseLimitReason(text)).toBeUndefined()
        }
    })

    it('should count brackets after a string or a comment that is not closed, as the parser reads them', () => {
        const deep = '('.repeat(MAX_PARSED_NESTING_DEPTH + 1)
        for (const text of [`SELECT '${deep}`, `SELECT "${deep}`, `SELECT /* ${deep}`]) {
            expect(parseLimitReason(text)).toBe('it is too deeply nested')
        }
        // An Ion value that is not closed takes the rest of the text
        expect(parseLimitReason(`SELECT \`${deep}`)).toBeUndefined()
    })

    it('should check each text, and not answer with the check of the text before', () => {
        const deep = 'SELECT ' + '('.repeat(MAX_PARSED_NESTING_DEPTH + 1)
        expect(parseLimitReason(deep)).toBe('it is too deeply nested')
        expect(parseLimitReason('SELECT 1')).toBeUndefined()
        expect(parseLimitReason(deep)).toBe('it is too deeply nested')
    })

    it('should not read a document with few opening brackets into tokens to check its nesting', () => {
        // Slow to read into tokens: each "/*" that is not closed is read to the end of the text
        const text = '/* '.repeat(16_000)
        const nextToken = jest.spyOn(PartiQLTokens.prototype, 'nextToken')
        try {
            expect(parseLimitReason(text)).toBeUndefined()
            expect(nextToken).not.toHaveBeenCalled()
        } finally {
            nextToken.mockRestore()
        }
    })

    it('should describe a document that is not parsed with an information diagnostic', () => {
        expect(parseLimitNote('it is too deeply nested')).toEqual({
            message:
                'Syntax errors, highlighting, hover and completions are not available for this document because it is too deeply nested.',
            range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } },
            severity: DiagnosticSeverity.Information,
        })
    })
})

describe('PartiQL language service beyond the parse limits', () => {
    const service = createPartiQLLanguageService()
    const depth = MAX_PARSED_NESTING_DEPTH + 1
    const nested = TextDocument.create(
        'file:///nested.partiql',
        'language-id',
        1,
        'SELECT ' + '('.repeat(depth) + '1' + ')'.repeat(depth)
    )

    it('should return only the note from validation', async () => {
        const diagnostics = await service.doValidation(nested)
        expect(diagnostics).toEqual([parseLimitNote('it is too deeply nested')])
    })

    it('should return no completions', async () => {
        expect(await service.doComplete(nested, { line: 0, character: 3 })).toBeNull()
    })

    // These use the tree-sitter parser, which takes seconds for a large document and whose WebAssembly module
    // can abort
    it('should return no semantic tokens or hover for a large or deeply nested document', async () => {
        const large = TextDocument.create(
            'file:///large.partiql',
            'language-id',
            1,
            'SELECT a, b FROM t WHERE c = 1\n'.repeat(Math.ceil((MAX_PARSED_DOCUMENT_LENGTH + 1) / 31))
        )
        for (const document of [large, nested]) {
            expect(await service.doSemanticTokens(document)).toBeNull()
            expect(await service.doHover(document, { line: 0, character: 1 }, false)).toBeNull()
        }
    })

    it('should still give semantic tokens and hover for a document within the limits', async () => {
        const document = TextDocument.create('file:///small.partiql', 'language-id', 1, 'SELECT a FROM t')
        expect(await service.doSemanticTokens(document)).not.toBeNull()
        expect(await service.doHover(document, { line: 0, character: 1 }, false)).not.toBeNull()
    })

    it('should still report syntax errors in a document within the limits', async () => {
        const document = TextDocument.create('file:///small.partiql', 'language-id', 1, 'SELECT FROM env')
        const diagnostics = await service.doValidation(document)
        expect(diagnostics.length).toBeGreaterThan(0)
        expect(diagnostics.every(d => d.severity === DiagnosticSeverity.Error)).toBe(true)
    })

    it('should read a document into tokens once for validation and once for completion', () => {
        // More opening brackets than the depth limit and none nested, so the nesting is counted on the tokens
        const text = `SELECT ${'(1), '.repeat(MAX_PARSED_NESTING_DEPTH + 1)}1 FROM t`
        const document = TextDocument.create('file:///flat.partiql', 'language-id', 1, text)
        const lexer = new PartiQLTokens(CharStream.fromString(text))
        let tokens = 1
        while (lexer.nextToken().type !== Token.EOF) {
            tokens++
        }

        const nextToken = jest.spyOn(PartiQLTokens.prototype, 'nextToken')
        try {
            expect(service.doValidation(document)).toEqual([])
            expect(nextToken).toHaveBeenCalledTimes(tokens)

            nextToken.mockClear()
            expect(service.doComplete(document, { line: 0, character: 3 })).not.toBeNull()
            expect(nextToken.mock.calls.length).toBeGreaterThan(0)
            expect(nextToken.mock.calls.length).toBeLessThanOrEqual(tokens)
        } finally {
            nextToken.mockRestore()
        }
    })
})

// The syntax trees and queries of the tree-sitter parser are in the memory of its WebAssembly module. When they
// were not freed, and a document was parsed once for each kind of token, the module ran out of memory in the
// tenth request for the semantic tokens of a document of 50,000 characters, and stopped working.
describe('PartiQL language service and the memory of the tree-sitter parser', () => {
    const service = createPartiQLLanguageService()
    const document = TextDocument.create(
        'file:///long.partiql',
        'language-id',
        1,
        'SELECT a, b FROM t WHERE c = 1\n'.repeat(100)
    )

    it('should free the syntax tree and the queries that it makes for semantic tokens and hover', async () => {
        await ensureParserInitialized()
        const tree = globalParser!.parse('SELECT 1')
        const query = globalParser!.getLanguage().query('(keyword) @keyword')
        const deleteTree = jest.spyOn(Object.getPrototypeOf(tree), 'delete')
        const deleteQuery = jest.spyOn(Object.getPrototypeOf(query), 'delete')
        try {
            query.delete()
            tree.delete()
            deleteTree.mockClear()
            deleteQuery.mockClear()

            // One syntax tree for all the kinds of tokens, and one query for each kind
            expect(await service.doSemanticTokens(document)).not.toBeNull()
            expect(deleteTree).toHaveBeenCalledTimes(1)
            expect(deleteQuery).toHaveBeenCalledTimes(
                semanticTokensLegend.tokenTypes.length + Object.keys(string2TokenTypes).length
            )

            expect(await service.doHover(document, { line: 10, character: 1 }, false)).not.toBeNull()
            expect(deleteTree).toHaveBeenCalledTimes(2)
        } finally {
            deleteTree.mockRestore()
            deleteQuery.mockRestore()
        }
    })
})
