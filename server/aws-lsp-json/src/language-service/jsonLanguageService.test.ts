import * as assert from 'assert'
import sinon from 'ts-sinon'
import { TextDocument } from 'vscode-languageserver-textdocument'
import { SCHEMA_URL_NOT_ALLOWED } from '@aws/lsp-core/out/base'
import { JsonLanguageService, JsonLanguageServiceProps } from './jsonLanguageService'

const DEFAULT_SCHEMA_URI = 'https://schemas.example.com/aws/schema/default.json'

function schemaResponse(schema: object): Response {
    return new Response(JSON.stringify(schema))
}

function jsonDocument(content: object): TextDocument {
    return TextDocument.create('file:///test.json', 'json', 1, JSON.stringify(content))
}

function fetchedUrls(fetchStub: sinon.SinonStub): string[] {
    return fetchStub.getCalls().map(call => String(call.args[0]))
}

async function validateWithSchema(props: JsonLanguageServiceProps, schemaUrl: string | undefined) {
    const content = schemaUrl ? { $schema: schemaUrl, a: 1 } : { a: 1 }
    return new JsonLanguageService(props).doValidation(jsonDocument(content))
}

// The JSON library fixes the diagnostic code (768, schema load error), so the stable code is in the message.
function assertRefusalWarning(diagnostics: { message: string; severity?: number }[], url: string) {
    assert.strictEqual(diagnostics.length, 1, JSON.stringify(diagnostics))
    assert.strictEqual(diagnostics[0].severity, 2)
    assert.ok(
        diagnostics[0].message.includes(
            `${SCHEMA_URL_NOT_ALLOWED}: ${url} is not allowed by this server's schema rules`
        ),
        diagnostics[0].message
    )
}

describe('JsonLanguageService schema loading', () => {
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
        const service = new JsonLanguageService({ defaultSchemaUri: DEFAULT_SCHEMA_URI })

        await service.doValidation(jsonDocument({ a: 1 }))

        assert.deepStrictEqual(fetchedUrls(fetchStub), [DEFAULT_SCHEMA_URI])
        assert.strictEqual(fetchStub.firstCall.args[1].redirect, 'error')
    })

    it('loads a $ref under the default schema folder', async () => {
        const refUri = 'https://schemas.example.com/aws/schema/part.json'
        fetchStub.callsFake(async (url: string) =>
            url === DEFAULT_SCHEMA_URI ? schemaResponse({ $ref: refUri }) : schemaResponse({ type: 'object' })
        )
        const service = new JsonLanguageService({ defaultSchemaUri: DEFAULT_SCHEMA_URI })

        await service.doValidation(jsonDocument({ a: 1 }))

        assert.deepStrictEqual(fetchedUrls(fetchStub), [DEFAULT_SCHEMA_URI, refUri])
    })

    for (const schemaUrl of [
        'https://schemas.example.com/other-user/schema.json',
        'https://schemas.example.com/aws/schema/..%2f..%2fother-user/schema.json',
        'https://other.example.net/schema.json',
        'http://schemas.example.com/default.json',
        'https://schemas.example.com:8443/default.json',
        'file:///etc/hosts',
        'http://127.0.0.1:8080/schema.json',
    ]) {
        it(`does not load a document $schema of ${schemaUrl}`, async () => {
            const service = new JsonLanguageService({ defaultSchemaUri: DEFAULT_SCHEMA_URI })

            await service.doValidation(jsonDocument({ $schema: schemaUrl, a: 1 }))

            // The library rewrites the URL before asking for it, so look at the count, not at the raw string. The
            // document's $schema replaces the default schema, so nothing at all is requested.
            assert.strictEqual(fetchStub.callCount, 0, fetchedUrls(fetchStub).join(' '))
        })
    }

    it('does not load a $ref to another origin from the default schema', async () => {
        const refUri = 'https://other.example.net/part.json'
        fetchStub.callsFake(async (url: string) =>
            url === DEFAULT_SCHEMA_URI ? schemaResponse({ $ref: refUri }) : schemaResponse({ type: 'object' })
        )
        const service = new JsonLanguageService({ defaultSchemaUri: DEFAULT_SCHEMA_URI })

        await service.doValidation(jsonDocument({ a: 1 }))

        assert.deepStrictEqual(fetchedUrls(fetchStub), [DEFAULT_SCHEMA_URI])
    })

    it('does not load any document $schema when no default schema is set', async () => {
        const service = new JsonLanguageService({})

        await service.doValidation(jsonDocument({ $schema: 'https://other.example.net/schema.json', a: 1 }))

        assert.strictEqual(fetchStub.callCount, 0)
    })

    it('passes every schema URL to a host uriResolver unchanged', async () => {
        const requested: string[] = []
        const service = new JsonLanguageService({
            defaultSchemaUri: DEFAULT_SCHEMA_URI,
            uriResolver: async (url: string) => {
                requested.push(url)
                return JSON.stringify({ type: 'object' })
            },
        })

        await service.doValidation(jsonDocument({ $schema: 'https://other.example.net/schema.json', a: 1 }))

        assert.deepStrictEqual(requested, ['https://other.example.net/schema.json'])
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

    it('shows a load failure when the request is refused by a redirect', async () => {
        fetchStub.callsFake(async () => {
            throw new TypeError('fetch failed: unexpected redirect')
        })

        const diagnostics = await validateWithSchema({ defaultSchemaUri: DEFAULT_SCHEMA_URI }, undefined)

        assert.strictEqual(fetchStub.firstCall.args[1].redirect, 'error')
        assert.ok(
            diagnostics.some(d => d.message.includes(DEFAULT_SCHEMA_URI)),
            JSON.stringify(diagnostics)
        )
    })

    it('shows a load failure, not the body, for a failed response (404)', async () => {
        fetchStub.callsFake(async () => new Response('{"type":"string"}', { status: 404 }))

        const diagnostics = await validateWithSchema({ defaultSchemaUri: DEFAULT_SCHEMA_URI }, undefined)

        assert.ok(
            diagnostics.some(d => d.message.includes(DEFAULT_SCHEMA_URI)),
            JSON.stringify(diagnostics)
        )
        assert.ok(!diagnostics.some(d => /Expected "string"/.test(d.message)), JSON.stringify(diagnostics))
    })

    it('does not fall back to the default schema when the $schema is refused, and shows a coded warning', async () => {
        // A default that reports an error for any document without a "b", so the two cases differ.
        const requireB = { type: 'object', required: ['b'] }
        fetchStub.callsFake(async () => schemaResponse(requireB))

        const withoutSchema = await validateWithSchema({ defaultSchemaUri: DEFAULT_SCHEMA_URI }, undefined)
        const refused = await validateWithSchema(
            { defaultSchemaUri: DEFAULT_SCHEMA_URI },
            'https://other.example.net/schema.json'
        )

        assert.deepStrictEqual(
            withoutSchema.map(d => d.message),
            ['Missing property "b".']
        )
        assertRefusalWarning(refused, 'https://other.example.net/schema.json')
        assert.deepStrictEqual(fetchedUrls(fetchStub), [DEFAULT_SCHEMA_URI])
    })

    it('keeps the library result for a refused $ref with a fragment (unresolved) and adds the coded warning', async () => {
        const schema = {
            type: 'object',
            properties: { a: { $ref: 'https://other.example.net/x.json#/definitions/A' }, b: { type: 'string' } },
        }
        fetchStub.callsFake(async () => schemaResponse(schema))
        const service = new JsonLanguageService({ defaultSchemaUri: DEFAULT_SCHEMA_URI })

        const diagnostics = await service.doValidation(jsonDocument({ a: 1, b: 2 }))

        assert.deepStrictEqual(fetchedUrls(fetchStub), [DEFAULT_SCHEMA_URI])
        assert.strictEqual(diagnostics.length, 2, JSON.stringify(diagnostics))
        assert.ok(diagnostics[0].message.includes('can not be resolved'), diagnostics[0].message)
        assert.ok(diagnostics[1].message.startsWith(`${SCHEMA_URL_NOT_ALLOWED}: https://other.example.net/x.json `))
    })

    describe('a refused $ref inside a schema that loaded', () => {
        const REFUSED = 'https://apigateway.example.net/models/Price'
        const schema = {
            type: 'object',
            required: ['name'],
            properties: { price: { $ref: REFUSED }, count: { type: 'number' } },
        }
        const other = 'https://schemas.example.com/aws/schema/other.json'

        beforeEach(() => {
            fetchStub.callsFake(async (url: string) =>
                schemaResponse(
                    String(url) === other ? { type: 'object', properties: { x: { type: 'string' } } } : schema
                )
            )
        })

        it('still runs every other check of the schema, and adds one coded warning', async () => {
            const service = new JsonLanguageService({ defaultSchemaUri: DEFAULT_SCHEMA_URI })

            const diagnostics = await service.doValidation(jsonDocument({ price: 1, count: 'x' }))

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
            const service = new JsonLanguageService({ defaultSchemaUri: DEFAULT_SCHEMA_URI })

            const first = await service.doValidation(jsonDocument({ price: 1 }))
            const second = await service.doValidation(jsonDocument({ price: 1 }))

            assert.deepStrictEqual(second, first)
            assert.strictEqual(second.filter(d => d.code === SCHEMA_URL_NOT_ALLOWED).length, 1)
            assert.deepStrictEqual(fetchedUrls(fetchStub), [DEFAULT_SCHEMA_URI])
        })

        it('warns only on a document whose own schema chain reaches the refused URL', async () => {
            // Same service: the default schema reaches the refused URL, the document's own $schema (other.json) does not.
            const service = new JsonLanguageService({ defaultSchemaUri: DEFAULT_SCHEMA_URI })
            const withDefault = await service.doValidation(jsonDocument({ name: 'n' }))
            const withOwn = await service.doValidation(jsonDocument({ $schema: other, x: 'y' }))
            const withOwnAgain = await service.doValidation(jsonDocument({ $schema: other, x: 'y' }))

            assert.strictEqual(withDefault.filter(d => d.code === SCHEMA_URL_NOT_ALLOWED).length, 1)
            assert.deepStrictEqual(withOwn, [])
            assert.deepStrictEqual(withOwnAgain, [])
        })

        it('does not warn for the default schema URL itself when it is refused (one console error instead)', async () => {
            const errorStub = sinon.stub(console, 'error')
            const bad = 'http://schemas.example.com/default.json'
            const service = new JsonLanguageService({ defaultSchemaUri: bad })

            const first = await service.doValidation(jsonDocument({ a: 1 }))
            const second = await service.doValidation(jsonDocument({ a: 1 }))

            assert.deepStrictEqual([first, second], [[], []])
            assert.strictEqual(errorStub.callCount, 1)
            assert.ok(String(errorStub.firstCall.args[0]).includes(bad))
            assert.strictEqual(fetchStub.callCount, 0)
        })
    })

    it('shows the same coded warning for a refused $ref to another host, with no request to it', async () => {
        const schema = {
            type: 'object',
            properties: { price: { $ref: 'https://apigateway.example.net/models/Price' } },
        }
        fetchStub.callsFake(async () => schemaResponse(schema))
        const service = new JsonLanguageService({ defaultSchemaUri: DEFAULT_SCHEMA_URI })

        const diagnostics = await service.doValidation(jsonDocument({ price: 1 }))

        assertRefusalWarning(diagnostics, 'https://apigateway.example.net/models/Price')
        assert.deepStrictEqual(fetchedUrls(fetchStub), [DEFAULT_SCHEMA_URI])
    })

    it('does not warn for a same-document $ref', async () => {
        const schema = {
            type: 'object',
            properties: { price: { $ref: '#/definitions/Price' } },
            definitions: { Price: { type: 'number' } },
        }
        fetchStub.callsFake(async () => schemaResponse(schema))
        const service = new JsonLanguageService({ defaultSchemaUri: DEFAULT_SCHEMA_URI })

        const diagnostics = await service.doValidation(jsonDocument({ price: 'abc' }))

        assert.deepStrictEqual(
            diagnostics.map(d => d.message),
            ['Incorrect type. Expected "number".']
        )
    })

    describe('a default whose path needs one spelling', () => {
        const AT_DEFAULT = 'https://cdn.example.com/npm/@scope/pkg@1.0.0/schema/default.json'
        const PLUS_DEFAULT = 'https://cdn.example.com/v1+beta/schema/default.json'

        for (const defaultUri of [AT_DEFAULT, PLUS_DEFAULT]) {
            it(`loads the default, an in-folder $ref and a $schema equal to the default: ${defaultUri}`, async () => {
                const folder = defaultUri.slice(0, defaultUri.lastIndexOf('/') + 1)
                const requireB = { type: 'object', required: ['b'], properties: { a: { $ref: `${folder}part.json` } } }
                fetchStub.callsFake(async (url: string) =>
                    schemaResponse(url.endsWith('/part.json') ? { type: 'string' } : requireB)
                )

                const viaDefault = await validateWithSchema({ defaultSchemaUri: defaultUri }, undefined)
                const viaSchemaLine = await validateWithSchema({ defaultSchemaUri: defaultUri }, defaultUri)

                // The document is {a: 1}: "b" is missing, and "a" is checked against the in-folder $ref.
                const expected = ['Missing property "b".', 'Incorrect type. Expected "string".']
                assert.deepStrictEqual(
                    viaDefault.map(d => d.message),
                    expected
                )
                assert.deepStrictEqual(
                    viaSchemaLine.map(d => d.message),
                    expected
                )
            })
        }

        it('does not load a $schema of another folder next to such a default', async () => {
            await validateWithSchema(
                { defaultSchemaUri: AT_DEFAULT },
                'https://cdn.example.com/npm/@other/pkg@1.0.0/x.json'
            )

            assert.strictEqual(fetchStub.callCount, 0)
        })
    })

    it('shows a coded warning for a refused $schema when the default schema is empty', async () => {
        const diagnostics = await validateWithSchema({ defaultSchemaUri: '' }, 'https://other.example.net/s.json')

        assertRefusalWarning(diagnostics, 'https://other.example.net/s.json')
        assert.strictEqual(fetchStub.callCount, 0)
    })

    it('still reports a syntax error next to a refused $schema', async () => {
        const text = '{ "$schema": "https://other.example.net/s.json", "a": }'
        const service = new JsonLanguageService({ defaultSchemaUri: '' })

        const diagnostics = await service.doValidation(TextDocument.create('file:///bad.json', 'json', 1, text))

        assert.ok(diagnostics.length > 0)
        assert.strictEqual(fetchStub.callCount, 0)
    })

    it('still shows a load failure of an allowed URL (404)', async () => {
        const schemaUrl = 'https://schemas.example.com/aws/schema/missing.json'
        fetchStub.callsFake(async () => new Response('not found', { status: 404 }))

        const diagnostics = await validateWithSchema({ defaultSchemaUri: DEFAULT_SCHEMA_URI }, schemaUrl)

        assert.ok(
            diagnostics.some(d => d.message.includes(schemaUrl)),
            JSON.stringify(diagnostics)
        )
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
        it(`validates against the built-in meta-schema ${metaSchemaUrl} with no fetch`, async () => {
            const service = new JsonLanguageService({ defaultSchemaUri: '' })
            const text = JSON.stringify({ $schema: metaSchemaUrl, type: 'bogus' })

            const diagnostics = await service.doValidation(TextDocument.create('file:///m.json', 'json', 1, text))

            assert.strictEqual(fetchStub.callCount, 0)
            assert.ok(
                diagnostics.length > 0 && diagnostics.every(d => !/load/i.test(d.message)),
                JSON.stringify(diagnostics)
            )
        })
    }

    for (const metaSchemaUrl of [
        'https://json-schema.org/draft/2019-09/schema',
        'https://json-schema.org/draft/2020-12/schema',
    ]) {
        it(`does not fetch the meta-schema ${metaSchemaUrl}, which the library does not ship`, async () => {
            const diagnostics = await validateWithSchema({ defaultSchemaUri: '' }, metaSchemaUrl)

            assert.strictEqual(fetchStub.callCount, 0)
            assertRefusalWarning(diagnostics, metaSchemaUrl)
        })
    }
})

describe('JsonLanguageService refusal warnings for URLs the library re-spells', () => {
    let fetchStub: sinon.SinonStub

    beforeEach(() => {
        fetchStub = sinon.stub(globalThis, 'fetch').callsFake(async () => schemaResponse({ type: 'object' }))
        sinon.stub(console, 'warn')
    })

    afterEach(() => {
        sinon.restore()
    })

    // vscode-json-languageservice passes the loader vscode-uri's spelling of these characters, e.g. %28 for "(".
    for (const url of ['https://other.example.net/a(b).json', "https://other.example.net/it's.json"]) {
        it(`warns for a refused $schema with special characters: ${url}`, async () => {
            const diagnostics = await validateWithSchema({ defaultSchemaUri: DEFAULT_SCHEMA_URI }, url)

            assert.strictEqual(diagnostics.length, 1, JSON.stringify(diagnostics))
            assert.ok(diagnostics[0].message.includes(SCHEMA_URL_NOT_ALLOWED), diagnostics[0].message)
            assert.deepStrictEqual(fetchedUrls(fetchStub), [])
        })
    }

    it('warns for a refused $ref with special characters inside the default schema', async () => {
        const ref = 'https://other.example.net/x(1).json'
        fetchStub.callsFake(async () => schemaResponse({ type: 'object', properties: { a: { $ref: ref } } }))

        const diagnostics = await new JsonLanguageService({ defaultSchemaUri: DEFAULT_SCHEMA_URI }).doValidation(
            jsonDocument({ a: 1 })
        )

        assert.strictEqual(diagnostics.length, 1, JSON.stringify(diagnostics))
        assert.strictEqual(diagnostics[0].code, SCHEMA_URL_NOT_ALLOWED)
        assert.deepStrictEqual(fetchedUrls(fetchStub), [DEFAULT_SCHEMA_URI])
    })

    it('warns for a relative $schema in a sub-folder document, which the library resolves against the root', async () => {
        const document = TextDocument.create(
            'file:///dir/sub/t.json',
            'json',
            1,
            JSON.stringify({ $schema: 'rel/schema.json', a: 1 })
        )

        const diagnostics = await new JsonLanguageService({ defaultSchemaUri: DEFAULT_SCHEMA_URI }).doValidation(
            document
        )

        assert.strictEqual(diagnostics.length, 1, JSON.stringify(diagnostics))
        assert.ok(diagnostics[0].message.includes(SCHEMA_URL_NOT_ALLOWED), diagnostics[0].message)
        assert.deepStrictEqual(fetchedUrls(fetchStub), [])
    })

    it('warns for a relative $schema, which the library resolves against the root', async () => {
        const diagnostics = await validateWithSchema({ defaultSchemaUri: DEFAULT_SCHEMA_URI }, 'rel/schema.json')

        assert.strictEqual(diagnostics.length, 1, JSON.stringify(diagnostics))
        assert.ok(diagnostics[0].message.includes(SCHEMA_URL_NOT_ALLOWED), diagnostics[0].message)
        assert.deepStrictEqual(fetchedUrls(fetchStub), [])
    })
})

describe('JsonLanguageService host resolver that refuses', () => {
    afterEach(() => sinon.restore())

    it('turns an error with the refusal code into an empty schema and the coded warning', async () => {
        const uriResolver = async (url: string) => {
            if (url === DEFAULT_SCHEMA_URI) {
                return JSON.stringify({ type: 'object', properties: { a: { $ref: 'https://x.example.net/m.json' } } })
            }
            throw Object.assign(new Error('nope'), { code: SCHEMA_URL_NOT_ALLOWED })
        }

        const diagnostics = await new JsonLanguageService({
            defaultSchemaUri: DEFAULT_SCHEMA_URI,
            uriResolver,
        }).doValidation(jsonDocument({ a: 1 }))

        assert.strictEqual(diagnostics.length, 1, JSON.stringify(diagnostics))
        assert.strictEqual(diagnostics[0].code, SCHEMA_URL_NOT_ALLOWED)
    })
})
