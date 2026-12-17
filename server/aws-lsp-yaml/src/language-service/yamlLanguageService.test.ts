import * as assert from 'assert'
import sinon from 'ts-sinon'
import { TextDocument } from 'vscode-languageserver-textdocument'
import { SCHEMA_URL_NOT_ALLOWED } from '@aws/lsp-core/out/base'
import { YamlLanguageService, YamlLanguageServiceProps } from './yamlLanguageService'

const DEFAULT_SCHEMA_URI = 'https://schemas.example.com/aws/schema/default.json'

function schemaResponse(schema: object): Response {
    return new Response(JSON.stringify(schema))
}

let documentCount = 0

// Each document gets its own URI so schema associations from earlier tests do not carry over.
function yamlDocument(text: string): TextDocument {
    documentCount++
    return TextDocument.create(`file:///test-${documentCount}.yaml`, 'yaml', 1, text)
}

function fetchedUrls(fetchStub: sinon.SinonStub): string[] {
    return fetchStub.getCalls().map(call => String(call.args[0]))
}

function createService(): YamlLanguageService {
    return new YamlLanguageService({ displayName: 'test', defaultSchemaUri: DEFAULT_SCHEMA_URI })
}

async function validateWithSchema(props: Partial<YamlLanguageServiceProps>, schemaUrl: string | undefined) {
    const text = schemaUrl ? `# yaml-language-server: $schema=${schemaUrl}\na: 1\n` : 'a: 1\n'
    const service = new YamlLanguageService({ displayName: 'test', defaultSchemaUri: '', ...props })
    return service.doValidation(yamlDocument(text))
}

describe('YamlLanguageService schema loading', () => {
    let fetchStub: sinon.SinonStub

    beforeEach(() => {
        fetchStub = sinon.stub(globalThis, 'fetch').callsFake(async () => schemaResponse({ type: 'object' }))
        // Refused URLs log a hint for developers; keep it out of the test output.
        sinon.stub(console, 'warn')
    })

    afterEach(() => {
        sinon.restore()
    })

    it('loads the default schema without following redirects', async () => {
        await createService().doValidation(yamlDocument('a: 1\n'))

        assert.deepStrictEqual(fetchedUrls(fetchStub), [DEFAULT_SCHEMA_URI])
        assert.strictEqual(fetchStub.firstCall.args[1].redirect, 'error')
    })

    it('loads a document $schema under the default schema folder', async () => {
        const schemaUrl = 'https://schemas.example.com/aws/schema/other.json'

        await createService().doValidation(yamlDocument(`# yaml-language-server: $schema=${schemaUrl}\na: 1\n`))

        assert.ok(fetchedUrls(fetchStub).includes(schemaUrl))
    })

    for (const schemaUrl of [
        'https://schemas.example.com/other-user/schema.json',
        'https://other.example.net/schema.json',
        'http://schemas.example.com/default.json',
        'http://127.0.0.1:8080/schema.json',
    ]) {
        it(`does not load a document $schema of ${schemaUrl}`, async () => {
            await createService().doValidation(yamlDocument(`# yaml-language-server: $schema=${schemaUrl}\na: 1\n`))

            assert.ok(!fetchedUrls(fetchStub).includes(schemaUrl))
        })
    }

    it('keeps the cached default schema after refusing a document $schema', async () => {
        const service = createService()
        await service.doValidation(yamlDocument('a: 1\n'))
        await service.doValidation(
            yamlDocument('# yaml-language-server: $schema=https://other.example.net/schema.json\na: 1\n')
        )
        await service.doValidation(yamlDocument('a: 2\n'))

        assert.deepStrictEqual(fetchedUrls(fetchStub), [DEFAULT_SCHEMA_URI])
    })

    it('passes every schema URL to a host uriResolver unchanged', async () => {
        const requested: string[] = []
        const service = new YamlLanguageService({
            displayName: 'test',
            defaultSchemaUri: DEFAULT_SCHEMA_URI,
            uriResolver: async (url: string) => {
                requested.push(url)
                return JSON.stringify({ type: 'object' })
            },
        })

        await service.doValidation(
            yamlDocument('# yaml-language-server: $schema=https://other.example.net/schema.json\na: 1\n')
        )

        assert.ok(requested.includes('https://other.example.net/schema.json'))
        assert.strictEqual(fetchStub.callCount, 0)
    })

    it('with an empty default schema refuses every document $schema', async () => {
        await validateWithSchema({ defaultSchemaUri: '' }, 'https://json.example.org/schema.json')

        assert.strictEqual(fetchStub.callCount, 0)
    })

    it('with an empty default schema loads a $schema from allowedSchemaHosts only', async () => {
        const props = { defaultSchemaUri: '', allowedSchemaHosts: ['json.example.org'] }
        await validateWithSchema(props, 'https://json.example.org/schema.json')
        await validateWithSchema(props, 'https://other.example.net/schema.json')

        assert.deepStrictEqual(fetchedUrls(fetchStub), ['https://json.example.org/schema.json'])
    })

    it('ignores allowedSchemaHosts when a host uriResolver is set', async () => {
        const requested: string[] = []
        const props = {
            defaultSchemaUri: '',
            allowedSchemaHosts: ['json.example.org'],
            uriResolver: async (url: string) => {
                requested.push(url)
                return '{}'
            },
        }
        await validateWithSchema(props, 'https://other.example.net/schema.json')

        assert.deepStrictEqual(requested, ['https://other.example.net/schema.json'])
        assert.strictEqual(fetchStub.callCount, 0)
    })

    it('loads nothing when the default schema is not https', async () => {
        // The built-in loader is https only; a host with an http default schema passes a uriResolver.
        await validateWithSchema({ defaultSchemaUri: 'http://schemas.example.com/default.json' }, undefined)

        assert.strictEqual(fetchStub.callCount, 0)
    })

    it('refuses a redirect (fetch rejects) and does not use a body', async () => {
        fetchStub.callsFake(async () => {
            throw new TypeError('fetch failed: unexpected redirect')
        })
        await validateWithSchema({ defaultSchemaUri: DEFAULT_SCHEMA_URI }, undefined)

        assert.strictEqual(fetchStub.firstCall.args[1].redirect, 'error')
    })

    it('fetches the schema again after a failed response (404)', async () => {
        fetchStub.callsFake(async () => new Response('not found', { status: 404 }))
        const service = new YamlLanguageService({ displayName: 'test', defaultSchemaUri: DEFAULT_SCHEMA_URI })

        await service.doValidation(yamlDocument('a: 1\n'))
        await service.doValidation(yamlDocument('a: 1\n'))

        assert.ok(fetchStub.callCount >= 2, `fetched ${fetchStub.callCount} time(s)`)
    })

    it('does not fall back to the default schema when the $schema is refused, and shows a coded warning', async () => {
        // A default that reports an error for any document without a "b", so the two cases differ.
        fetchStub.callsFake(async () => schemaResponse({ type: 'object', required: ['b'] }))

        const withoutSchema = await validateWithSchema({ defaultSchemaUri: DEFAULT_SCHEMA_URI }, undefined)
        const refused = await validateWithSchema(
            { defaultSchemaUri: DEFAULT_SCHEMA_URI },
            'https://other.example.net/schema.json'
        )

        assert.deepStrictEqual(
            withoutSchema.map(d => d.message),
            ['Missing property "b".']
        )
        assert.strictEqual(refused.length, 1, JSON.stringify(refused))
        assert.strictEqual(refused[0].severity, 2)
        assert.ok(
            refused[0].message.includes(
                `${SCHEMA_URL_NOT_ALLOWED}: https://other.example.net/schema.json is not allowed by this server's schema rules`
            ),
            refused[0].message
        )
        assert.ok(!fetchedUrls(fetchStub).includes('https://other.example.net/schema.json'))
    })

    it('shows the same coded warning for a refused $ref to another host, with no request to it', async () => {
        const ref = 'https://apigateway.example.net/models/Price'
        fetchStub.callsFake(async () => schemaResponse({ type: 'object', properties: { price: { $ref: ref } } }))
        const service = new YamlLanguageService({ displayName: 'test', defaultSchemaUri: DEFAULT_SCHEMA_URI })

        const diagnostics = await service.doValidation(yamlDocument('price: abc\n'))

        assert.strictEqual(diagnostics.length, 1, JSON.stringify(diagnostics))
        assert.ok(diagnostics[0].message.includes(`${SCHEMA_URL_NOT_ALLOWED}: ${ref} is not allowed`))
        assert.deepStrictEqual(fetchedUrls(fetchStub), [DEFAULT_SCHEMA_URI])
    })

    describe('a refused $ref inside a schema that loaded', () => {
        const REFUSED = 'https://apigateway.example.net/models/Price'
        const OTHER = 'https://schemas.example.com/aws/schema/other.json'
        const schema = {
            type: 'object',
            required: ['name'],
            properties: { price: { $ref: REFUSED }, count: { type: 'number' } },
        }

        beforeEach(() => {
            fetchStub.callsFake(async (url: string) =>
                schemaResponse(
                    String(url) === OTHER ? { type: 'object', properties: { x: { type: 'string' } } } : schema
                )
            )
        })

        it('still runs every other check of the schema, and adds one coded warning', async () => {
            const diagnostics = await createService().doValidation(yamlDocument('price: 1\ncount: x\n'))

            assert.deepStrictEqual(diagnostics.map(d => d.message).slice(0, 2), [
                'Missing property "name".',
                'Incorrect type. Expected "number".',
            ])
            assert.strictEqual(diagnostics.length, 3, JSON.stringify(diagnostics))
            assert.strictEqual(diagnostics[2].code, SCHEMA_URL_NOT_ALLOWED)
            assert.strictEqual(diagnostics[2].severity, 2)
            assert.ok(diagnostics[2].source)
            assert.ok(diagnostics[2].message.includes(REFUSED))
            assert.deepStrictEqual(fetchedUrls(fetchStub), [DEFAULT_SCHEMA_URI])
        })

        it('warns again on the second validation, when the library serves the schema from its cache', async () => {
            const service = createService()

            const first = await service.doValidation(yamlDocument('price: 1\n'))
            const second = await service.doValidation(yamlDocument('price: 1\n'))

            assert.deepStrictEqual(second, first)
            assert.strictEqual(second.filter(d => d.code === SCHEMA_URL_NOT_ALLOWED).length, 1)
            assert.deepStrictEqual(fetchedUrls(fetchStub), [DEFAULT_SCHEMA_URI])
        })

        it('warns only on a document whose own schema chain reaches the refused URL', async () => {
            const service = createService()

            const withDefault = await service.doValidation(yamlDocument('name: n\n'))
            const withOwn = await service.doValidation(yamlDocument(`# yaml-language-server: $schema=${OTHER}\nx: y\n`))
            const withOwnAgain = await service.doValidation(
                yamlDocument(`# yaml-language-server: $schema=${OTHER}\nx: y\n`)
            )

            assert.strictEqual(withDefault.filter(d => d.code === SCHEMA_URL_NOT_ALLOWED).length, 1)
            assert.deepStrictEqual(withOwn, [])
            assert.deepStrictEqual(withOwnAgain, [])
        })

        it('does not warn for the default schema URL itself when it is refused (one console error instead)', async () => {
            const errorStub = sinon.stub(console, 'error')
            const bad = 'http://schemas.example.com/default.json'
            const service = new YamlLanguageService({ displayName: 'test', defaultSchemaUri: bad })

            const first = await service.doValidation(yamlDocument('a: 1\n'))
            const second = await service.doValidation(yamlDocument('a: 1\n'))

            assert.deepStrictEqual([first, second], [[], []])
            assert.strictEqual(errorStub.callCount, 1)
            assert.ok(String(errorStub.firstCall.args[0]).includes(bad))
            assert.strictEqual(fetchStub.callCount, 0)
        })
    })

    it('answers hover on a document whose $schema is refused with an empty hover, not null', async () => {
        const document = yamlDocument('# yaml-language-server: $schema=https://other.example.net/schema.json\na: 1\n')

        const hover = await createService().doHover(document, { line: 1, character: 0 })

        assert.notStrictEqual(hover, null)
        assert.deepStrictEqual(hover?.contents, { kind: 'markdown', value: '' })
    })

    describe('a default whose path needs one spelling', () => {
        const AT_DEFAULT = 'https://cdn.example.com/npm/@scope/pkg@1.0.0/schema/default.json'

        it('loads a modeline $schema equal to the default, and an in-folder $ref', async () => {
            const part = 'https://cdn.example.com/npm/@scope/pkg@1.0.0/schema/part.json'
            fetchStub.callsFake(async (url: string) =>
                schemaResponse(
                    String(url).endsWith('/part.json')
                        ? { type: 'string' }
                        : { type: 'object', required: ['b'], properties: { a: { $ref: part } } }
                )
            )

            const viaSchemaLine = await validateWithSchema({ defaultSchemaUri: AT_DEFAULT }, AT_DEFAULT)
            const viaRef = await validateWithSchema({ defaultSchemaUri: AT_DEFAULT }, undefined)

            assert.ok(
                viaSchemaLine.some(d => d.message === 'Missing property "b".'),
                JSON.stringify(viaSchemaLine)
            )
            assert.ok(
                viaRef.some(d => d.message === 'Missing property "b".'),
                JSON.stringify(viaRef)
            )
        })

        it('does not load a $schema of another folder next to such a default', async () => {
            await validateWithSchema(
                { defaultSchemaUri: AT_DEFAULT },
                'https://cdn.example.com/npm/@other/pkg@1.0.0/x.json'
            )

            assert.strictEqual(fetchStub.callCount, 0)
        })
    })

    it('gives a clean document with no fetch when the default schema is empty', async () => {
        const diagnostics = await validateWithSchema({ defaultSchemaUri: '' }, undefined)

        assert.deepStrictEqual(diagnostics, [])
        assert.strictEqual(fetchStub.callCount, 0)
    })

    it('still reports a syntax error when the default schema is empty', async () => {
        const service = new YamlLanguageService({ displayName: 'test', defaultSchemaUri: '' })

        const diagnostics = await service.doValidation(yamlDocument('a: [1\nb: 2\n'))

        assert.ok(diagnostics.length > 0)
        assert.strictEqual(fetchStub.callCount, 0)
    })

    it('does not use the JSON body of a failed response (404) as the schema', async () => {
        const schemaUrl = 'https://schemas.example.com/aws/schema/missing.json'
        fetchStub.callsFake(async () => new Response('{"type":"string"}', { status: 404 }))

        const diagnostics = await validateWithSchema({ defaultSchemaUri: DEFAULT_SCHEMA_URI }, schemaUrl)

        assert.ok(
            diagnostics.some(d => d.message.includes(schemaUrl)),
            JSON.stringify(diagnostics)
        )
        assert.ok(!diagnostics.some(d => /Incorrect type/i.test(d.message)), JSON.stringify(diagnostics))
    })

    it('still shows a load failure of an allowed URL (404)', async () => {
        const schemaUrl = 'https://schemas.example.com/aws/schema/missing.json'
        fetchStub.callsFake(async () => new Response('{"not": ', { status: 404 }))

        const diagnostics = await validateWithSchema({ defaultSchemaUri: DEFAULT_SCHEMA_URI }, schemaUrl)

        assert.ok(diagnostics.length > 0, JSON.stringify(diagnostics))
    })

    for (const metaSchemaUrl of [
        'http://json-schema.org/draft-04/schema#',
        'http://json-schema.org/draft-04/schema',
        'https://json-schema.org/draft-04/schema#',
        'http://json-schema.org/draft-07/schema#',
        'http://json-schema.org/draft-07/schema',
        'https://json-schema.org/draft-07/schema#',
        'https://json-schema.org/draft-07/schema',
    ]) {
        it(`does not fetch the meta-schema ${metaSchemaUrl}`, async () => {
            await validateWithSchema({ defaultSchemaUri: '' }, metaSchemaUrl)

            assert.strictEqual(fetchStub.callCount, 0)
        })
    }
})

describe('YamlLanguageService refusal warnings follow the library', () => {
    let fetchStub: sinon.SinonStub

    beforeEach(() => {
        fetchStub = sinon.stub(globalThis, 'fetch').callsFake(async () => schemaResponse({ type: 'object' }))
        sinon.stub(console, 'warn')
    })

    afterEach(() => {
        sinon.restore()
    })

    it('ignores a top-level $schema key, as the library does, and still warns for the default schema chain', async () => {
        const ref = 'https://apigateway.example.net/models/Price'
        fetchStub.callsFake(async () => schemaResponse({ type: 'object', properties: { price: { $ref: ref } } }))

        const diagnostics = await createService().doValidation(
            yamlDocument(`$schema: https://other.example.net/x.json\nprice: abc\n`)
        )

        assert.strictEqual(
            diagnostics.filter(d => d.code === SCHEMA_URL_NOT_ALLOWED).length,
            1,
            JSON.stringify(diagnostics)
        )
        assert.deepStrictEqual(fetchedUrls(fetchStub), [DEFAULT_SCHEMA_URI])
    })

    it('warns for a refused modeline $schema that follows another option', async () => {
        const url = 'https://other.example.net/schema.json'

        const diagnostics = await createService().doValidation(
            yamlDocument(`# yaml-language-server: foo=bar $schema=${url}\na: 1\n`)
        )

        assert.strictEqual(diagnostics.length, 1, JSON.stringify(diagnostics))
        assert.strictEqual(diagnostics[0].code, SCHEMA_URL_NOT_ALLOWED)
        assert.ok(diagnostics[0].message.includes(url), diagnostics[0].message)
        assert.ok(!fetchedUrls(fetchStub).includes(url))
    })

    it('warns for a refused modeline $schema with special characters', async () => {
        const diagnostics = await createService().doValidation(
            yamlDocument('# yaml-language-server: $schema=https://other.example.net/a(b).json\na: 1\n')
        )

        assert.strictEqual(diagnostics.length, 1, JSON.stringify(diagnostics))
        assert.strictEqual(diagnostics[0].code, SCHEMA_URL_NOT_ALLOWED)
    })

    it('warns for a relative modeline $schema, which the library resolves against the document', async () => {
        const document = TextDocument.create(
            'file:///dir/sub/t.yaml',
            'yaml',
            1,
            '# yaml-language-server: $schema=rel/schema.json\na: 1\n'
        )

        const diagnostics = await createService().doValidation(document)

        assert.strictEqual(diagnostics.length, 1, JSON.stringify(diagnostics))
        assert.strictEqual(diagnostics[0].code, SCHEMA_URL_NOT_ALLOWED)
        assert.deepStrictEqual(fetchedUrls(fetchStub), [])
    })

    for (const [name, text] of [
        ['an indented modeline', 'a:\n  # yaml-language-server: $schema=https://other.example.net/s.json\n'],
        ['a trailing modeline', 'a: 1 # yaml-language-server: $schema=https://other.example.net/s.json\n'],
        [
            'the first of two modelines',
            '# yaml-language-server: $schema=https://other.example.net/s.json\n# yaml-language-server: $schema=https://other2.example.net/s.json\na: 1\n',
        ],
    ]) {
        it(`warns once for ${name}`, async () => {
            const diagnostics = await createService().doValidation(yamlDocument(text))

            assert.strictEqual(diagnostics.length, 1, JSON.stringify(diagnostics))
            assert.ok(diagnostics[0].message.includes('https://other.example.net/s.json'), diagnostics[0].message)
            assert.deepStrictEqual(fetchedUrls(fetchStub), [])
        })
    }

    it('ignores a comment without a space after the #, as the library does', async () => {
        const diagnostics = await createService().doValidation(
            yamlDocument('#yaml-language-server: $schema=https://other.example.net/s.json\na: 1\n')
        )

        assert.strictEqual(diagnostics.filter(d => d.code === SCHEMA_URL_NOT_ALLOWED).length, 0)
        assert.deepStrictEqual(fetchedUrls(fetchStub), [DEFAULT_SCHEMA_URI])
    })
})
