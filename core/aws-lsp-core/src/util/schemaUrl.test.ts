import * as assert from 'assert'
import * as http from 'http'
import { AddressInfo } from 'net'
import sinon from 'ts-sinon'
import { SchemaUrlNotAllowedError, fetchAllowedSchema, isAllowedSchemaUrl } from './schemaUrl'

const DEFAULT_SCHEMA_URI = 'https://schemas.example.com/aws/sam/schema/schema.json'

describe('isAllowedSchemaUrl', function () {
    for (const url of [
        DEFAULT_SCHEMA_URI,
        'https://schemas.example.com/aws/sam/schema/part.json',
        'https://schemas.example.com/aws/sam/schema/nested/part.json',
        'https://SCHEMAS.example.com:443/aws/sam/schema/part.json',
    ]) {
        it(`allows ${url}`, function () {
            assert.strictEqual(isAllowedSchemaUrl(url, DEFAULT_SCHEMA_URI), true)
        })
    }

    for (const url of [
        'https://schemas.example.com/other-user/repo/schema.json',
        'https://schemas.example.com/aws/sam/schema-other/x.json',
        'https://schemas.example.com/aws/sam/schema/../../../other-user/x.json',
        'https://schemas.example.com/aws/sam/schema/%2e%2e/%2E%2E/x.json',
        'https://schemas.example.com/aws/sam/schema/..%2f..%2fx.json',
        'https://schemas.example.com/aws/sam/schema/..%5C..%5Cx.json',
        'https://schemas.example.com/aws/sam/schema\\..\\..\\x.json',
        'http://schemas.example.com/aws/sam/schema/part.json',
        'https://schemas.example.com:8443/aws/sam/schema/part.json',
        'https://schemas.example.com@other.example.net/aws/sam/schema/part.json',
        'https://other.example.net/aws/sam/schema/part.json',
        'file:///aws/sam/schema/part.json',
        'not a url',
    ]) {
        it(`refuses ${url}`, function () {
            assert.strictEqual(isAllowedSchemaUrl(url, DEFAULT_SCHEMA_URI), false)
        })
    }

    for (const defaultSchemaUri of [undefined, '', 'ecs-schema', 'http://schemas.example.com/schema.json']) {
        it(`refuses every URL when the default schema is ${JSON.stringify(defaultSchemaUri)}`, function () {
            assert.strictEqual(isAllowedSchemaUrl('https://schemas.example.com/schema.json', defaultSchemaUri), false)
        })
    }
})

describe('fetchAllowedSchema', function () {
    const realFetch = globalThis.fetch
    let fetchStub: sinon.SinonStub

    beforeEach(function () {
        fetchStub = sinon.stub(globalThis, 'fetch')
    })

    afterEach(function () {
        sinon.restore()
    })

    it('loads an allowed URL without following redirects and with a timeout', async function () {
        fetchStub.resolves(new Response('{"type":"object"}'))

        const result = await fetchAllowedSchema(DEFAULT_SCHEMA_URI, DEFAULT_SCHEMA_URI)

        assert.deepStrictEqual(result, { ok: true, content: '{"type":"object"}' })
        assert.strictEqual(fetchStub.firstCall.args[1].redirect, 'error')
        assert.ok(fetchStub.firstCall.args[1].signal instanceof AbortSignal)
    })

    it('works where AbortSignal.timeout is not available', async function () {
        fetchStub.resolves(new Response('{}'))
        const original = Object.getOwnPropertyDescriptor(AbortSignal, 'timeout')
        Object.defineProperty(AbortSignal, 'timeout', { value: undefined, configurable: true })
        try {
            const result = await fetchAllowedSchema(DEFAULT_SCHEMA_URI, DEFAULT_SCHEMA_URI)
            assert.strictEqual(result.content, '{}')
        } finally {
            Object.defineProperty(AbortSignal, 'timeout', original!)
        }
    })

    it('reports a failed response', async function () {
        fetchStub.resolves(new Response('not found', { status: 404 }))

        const result = await fetchAllowedSchema(DEFAULT_SCHEMA_URI, DEFAULT_SCHEMA_URI)

        assert.strictEqual(result.ok, false)
    })

    it('refuses a URL outside the default schema folder without a request', async function () {
        await assert.rejects(
            fetchAllowedSchema('https://schemas.example.com/other-user/x.json', DEFAULT_SCHEMA_URI),
            SchemaUrlNotAllowedError
        )
        assert.strictEqual(fetchStub.callCount, 0)
    })

    it('rejects a schema larger than 64 MiB', async function () {
        const chunk = new Uint8Array(1024 * 1024)
        let sent = 0
        const body = new ReadableStream<Uint8Array>({
            pull(controller) {
                sent++
                if (sent > 65) {
                    controller.close()
                } else {
                    controller.enqueue(chunk)
                }
            },
        })
        fetchStub.resolves(new Response(body))

        await assert.rejects(fetchAllowedSchema(DEFAULT_SCHEMA_URI, DEFAULT_SCHEMA_URI), /Schema too large/)
    })

    it('fails when an allowed URL redirects', async function () {
        const server = http.createServer((_req, res) => {
            res.writeHead(302, { Location: 'https://other.example.net/x.json' })
            res.end()
        })
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
        try {
            const port = (server.address() as AddressInfo).port
            // Send the request with the loader's own options to a local http server, since tests have no https host.
            fetchStub.callsFake((_url: string, init: RequestInit) => realFetch(`http://127.0.0.1:${port}/`, init))

            await assert.rejects(fetchAllowedSchema(DEFAULT_SCHEMA_URI, DEFAULT_SCHEMA_URI))
            assert.strictEqual(fetchStub.callCount, 1)
        } finally {
            server.close()
        }
    })
})
