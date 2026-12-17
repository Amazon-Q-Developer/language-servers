import { DiagnosticSeverity } from '@aws/language-server-runtimes/server-interface'
import { TextDocument } from 'vscode-languageserver-textdocument'
import {
    MAX_PARSED_DOCUMENT_LENGTH,
    MAX_PARSED_NESTING_DEPTH,
    checkParseLimits,
    parseLimitNote,
    type ParseLimits,
} from './parseLimits'
import { CharStream, CommonTokenStream } from 'antlr4ng'
import { ANTLR4LanguageService, createANTLR4LanguageService } from '../service'
import { PartiQLTokens } from '../../test-utils/PartiQLTokens'
import { PartiQLParser } from '../../test-utils/PartiQLParser'

const createLexer = (charStream: CharStream) => new PartiQLTokens(charStream)
const createParser = (tokenStream: CommonTokenStream) => new PartiQLParser(tokenStream)

// A service whose check of the limits can be called, as a subclass can call it
class TestService extends ANTLR4LanguageService {
    constructor(limits?: ParseLimits, lexerConstructor = createLexer) {
        super(['language-id'], lexerConstructor, createParser, 'root', undefined, limits)
    }

    public reasonFor(text: string): string | undefined {
        return this.parseLimitReason(text)
    }
}

// Why a service with the limits doesn't parse the text, or undefined when it parses it
const reasonFor = (text: string, limits?: ParseLimits) => new TestService(limits).reasonFor(text)

describe('parse limits', () => {
    it('should parse a document within the limits', () => {
        expect(reasonFor('SELECT a FROM t WHERE (b = 1)')).toBeUndefined()
    })

    it('should parse a document at the length limit', () => {
        expect(reasonFor('a'.repeat(MAX_PARSED_DOCUMENT_LENGTH))).toBeUndefined()
    })

    it('should not parse a document over the length limit', () => {
        expect(reasonFor('a'.repeat(MAX_PARSED_DOCUMENT_LENGTH + 1))).toBe('it is too large')
    })

    it('should parse a document nested to the depth limit', () => {
        for (const [open, close] of [
            ['(', ')'],
            ['[', ']'],
            ['{', '}'],
        ]) {
            const text = open.repeat(MAX_PARSED_NESTING_DEPTH) + close.repeat(MAX_PARSED_NESTING_DEPTH)
            expect(reasonFor(text)).toBeUndefined()
        }
    })

    it('should not parse a document nested deeper than the depth limit', () => {
        for (const open of ['(', '[', '{']) {
            expect(reasonFor(open.repeat(MAX_PARSED_NESTING_DEPTH + 1))).toBe('it is too deeply nested')
        }
    })

    it('should count nesting across bracket kinds', () => {
        const text = '([{'.repeat(Math.ceil((MAX_PARSED_NESTING_DEPTH + 1) / 3))
        expect(reasonFor(text)).toBe('it is too deeply nested')
    })

    it('should count sibling groups separately', () => {
        const text = '(1), '.repeat(MAX_PARSED_NESTING_DEPTH * 2)
        expect(reasonFor(text)).toBeUndefined()
    })

    it('should not let unmatched closing brackets lower the depth', () => {
        const text = ')'.repeat(MAX_PARSED_NESTING_DEPTH) + '('.repeat(MAX_PARSED_NESTING_DEPTH)
        expect(reasonFor(text)).toBeUndefined()
    })

    it('should describe a document that is not parsed with an information diagnostic', () => {
        expect(parseLimitNote('it is too deeply nested')).toEqual({
            message:
                'Syntax errors and completions are not available for this document because it is too deeply nested.',
            range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } },
            severity: DiagnosticSeverity.Information,
        })
    })

    it("should count nesting on the lexer's tokens, so brackets in strings and comments don't count", () => {
        const brackets = '([{'.repeat(MAX_PARSED_NESTING_DEPTH)
        for (const text of [
            `SELECT '${brackets}' FROM t`,
            `SELECT a FROM t -- ${brackets}`,
            `/* ${brackets} */ SELECT a`,
        ]) {
            expect(reasonFor(text)).toBeUndefined()
        }
        expect(reasonFor(`SELECT '${brackets}' FROM t ${'('.repeat(MAX_PARSED_NESTING_DEPTH + 1)}`)).toBe(
            'it is too deeply nested'
        )
    })

    it('should use the given limits', () => {
        expect(reasonFor('SELECT a FROM t', { maxDocumentLength: 10 })).toBe('it is too large')
        expect(reasonFor('SELECT ((1))', { maxNestingDepth: 1 })).toBe('it is too deeply nested')
        expect(reasonFor('SELECT ((1))', { maxNestingDepth: 2 })).toBeUndefined()

        const large = '('.repeat(MAX_PARSED_DOCUMENT_LENGTH + 1)
        expect(reasonFor(large, { maxDocumentLength: Infinity, maxNestingDepth: Infinity })).toBeUndefined()
    })

    it('should count the tokens with the given texts as nesting', () => {
        const bags = '<<'.repeat(3) + '1' + '>>'.repeat(3)
        expect(reasonFor(bags, { maxNestingDepth: 2 })).toBeUndefined()
        const limits = { maxNestingDepth: 2, openingTokens: ['(', '<<'], closingTokens: [')', '>>'] }
        expect(reasonFor(bags, limits)).toBe('it is too deeply nested')
        expect(reasonFor('<<1>> (<<1>>)', limits)).toBeUndefined()
    })

    it('should count the tokens with the given types as nesting, however they are written', () => {
        const nested = 'select case when case when case when 1 then 1 end then 1 end then 1 end'
        const byType = {
            maxNestingDepth: 2,
            openingTokens: [PartiQLTokens.CASE],
            closingTokens: [PartiQLTokens.END],
        }
        expect(reasonFor(nested, byType)).toBe('it is too deeply nested')
        expect(reasonFor(nested.toUpperCase(), byType)).toBe('it is too deeply nested')
        expect(reasonFor('select case when 1 then 1 end, case when 1 then 1 end', byType)).toBeUndefined()

        // A text is compared with the text of a token as the document has it
        const byText = { maxNestingDepth: 2, openingTokens: ['CASE'], closingTokens: ['END'] }
        expect(reasonFor(nested.toUpperCase(), byText)).toBe('it is too deeply nested')
        expect(reasonFor(nested, byText)).toBeUndefined()
    })

    it('should refuse limits that cannot be meant', () => {
        expect(() => checkParseLimits({ maxNestingDepth: NaN })).toThrow(RangeError)
        expect(() => checkParseLimits({ maxDocumentLength: -1 })).toThrow(RangeError)
        expect(() => checkParseLimits({ openingTokens: ['(', '<<'] })).toThrow(TypeError)
        expect(() => checkParseLimits({ closingTokens: [')', '>>'] })).toThrow(TypeError)
        expect(() => checkParseLimits({ openingTokens: ['|'], closingTokens: ['|'] })).toThrow(TypeError)
        expect(() => new TestService({ maxNestingDepth: NaN })).toThrow(RangeError)

        expect(checkParseLimits({ maxDocumentLength: Infinity, maxNestingDepth: 0 })).toEqual(
            expect.objectContaining({ maxDocumentLength: Infinity, maxNestingDepth: 0 })
        )
        expect(checkParseLimits()).toEqual(
            expect.objectContaining({
                maxDocumentLength: MAX_PARSED_DOCUMENT_LENGTH,
                maxNestingDepth: MAX_PARSED_NESTING_DEPTH,
            })
        )
    })

    it('should check each text, and not answer with the check of the text before', () => {
        const service = new TestService()
        const deep = 'SELECT ' + '('.repeat(MAX_PARSED_NESTING_DEPTH + 1)
        expect(service.reasonFor(deep)).toBe('it is too deeply nested')
        expect(service.reasonFor('SELECT 1')).toBeUndefined()
        expect(service.reasonFor(deep)).toBe('it is too deeply nested')
    })

    it('should not read a document with few opening tokens into tokens to check its nesting', () => {
        // Slow to read into tokens: each "/*" that is not closed is read to the end of the text
        const text = '/* '.repeat(16_000)
        const nextToken = jest.spyOn(PartiQLTokens.prototype, 'nextToken')
        try {
            expect(reasonFor(text)).toBeUndefined()
            expect(nextToken).not.toHaveBeenCalled()
        } finally {
            nextToken.mockRestore()
        }
    })
})

describe('ANTLR4 language service beyond the parse limits', () => {
    const service = createANTLR4LanguageService(['language-id'], createLexer, createParser, 'root')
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

    it('should still report syntax errors in a document within the limits', async () => {
        const document = TextDocument.create('file:///small.partiql', 'language-id', 1, 'SELECT FROM env')
        const diagnostics = await service.doValidation(document)
        expect(diagnostics.length).toBeGreaterThan(0)
        expect(diagnostics.every(d => d.severity === DiagnosticSeverity.Error)).toBe(true)
    })

    it('should parse a document with brackets in a string', async () => {
        const text = `SELECT '${'('.repeat(MAX_PARSED_NESTING_DEPTH + 1)}' FROM t`
        const document = TextDocument.create('file:///string.partiql', 'language-id', 1, text)
        expect(await service.doValidation(document)).toEqual([])
    })

    it('should use the limits given to the service', async () => {
        const limited = createANTLR4LanguageService(['language-id'], createLexer, createParser, 'root', undefined, {
            maxNestingDepth: 2,
        })
        const document = TextDocument.create('file:///three.partiql', 'language-id', 1, 'SELECT (((1))) FROM t')
        expect(await limited.doValidation(document)).toEqual([parseLimitNote('it is too deeply nested')])
        expect(await limited.doComplete(document, { line: 0, character: 3 })).toBeNull()
        expect(await service.doValidation(document)).toEqual([])
    })

    it('should read a document into tokens once for validation and once for completion', async () => {
        const lexerConstructor = jest.fn(createLexer)
        const counted = createANTLR4LanguageService(['language-id'], lexerConstructor, createParser, 'root')
        // More opening brackets than the depth limit and none nested, so the nesting is counted on the tokens
        const text = `SELECT ${'(1), '.repeat(MAX_PARSED_NESTING_DEPTH + 1)}1 FROM t`
        const document = TextDocument.create('file:///flat.partiql', 'language-id', 1, text)

        expect(await counted.doValidation(document)).toEqual([])
        expect(lexerConstructor).toHaveBeenCalledTimes(1)

        expect(await counted.doComplete(document, { line: 0, character: 3 })).not.toBeNull()
        expect(lexerConstructor).toHaveBeenCalledTimes(2)
    })
})
