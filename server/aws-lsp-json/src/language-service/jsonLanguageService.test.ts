import * as assert from 'assert'
import sinon from 'ts-sinon'
import { TextDocument } from 'vscode-languageserver-textdocument'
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

            assert.ok(!fetchedUrls(fetchStub).includes(schemaUrl))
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

    it('refuses a redirect (fetch rejects) and does not use a body', async () => {
        fetchStub.callsFake(async () => {
            throw new TypeError('fetch failed: unexpected redirect')
        })
        await validateWithSchema({ defaultSchemaUri: DEFAULT_SCHEMA_URI }, undefined)

        assert.strictEqual(fetchStub.firstCall.args[1].redirect, 'error')
    })

    it('does not use the body of a failed response (404) as the schema', async () => {
        fetchStub.callsFake(async () => new Response('{"type":"string"}', { status: 404 }))
        const diagnostics = await validateWithSchema({ defaultSchemaUri: DEFAULT_SCHEMA_URI }, undefined)

        assert.ok(!diagnostics.some(d => /string/i.test(d.message)), JSON.stringify(diagnostics))
    })

    it('shows no warning for a refused $schema, the same as a document with no $schema', async () => {
        const plain = await validateWithSchema({ defaultSchemaUri: DEFAULT_SCHEMA_URI }, undefined)
        const refused = await validateWithSchema(
            { defaultSchemaUri: DEFAULT_SCHEMA_URI },
            'https://other.example.net/schema.json'
        )

        assert.deepStrictEqual(refused, plain)
        assert.deepStrictEqual(fetchedUrls(fetchStub), [DEFAULT_SCHEMA_URI])
    })

    it('shows no diagnostics for a refused $schema when the default schema is empty', async () => {
        const diagnostics = await validateWithSchema({ defaultSchemaUri: '' }, 'https://other.example.net/s.json')

        assert.deepStrictEqual(diagnostics, [])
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
            assert.deepStrictEqual(diagnostics, [])
        })
    }
})
