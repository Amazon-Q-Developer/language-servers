import * as assert from 'assert'
import * as fs from 'fs'
import * as http from 'http'
import { AddressInfo } from 'net'
import * as os from 'os'
import * as path from 'path'
import * as url from 'url'
import sinon from 'ts-sinon'
import { NoRedirectHttpRequester, SCHEMA_URL_NOT_ALLOWED, SchemaUrlNotAllowedError } from '@aws/lsp-core'
import { createCloudFormationService } from '@aws/lsp-cloudformation'
import { TextDocument } from 'vscode-languageserver-textdocument'
import { createJsonSchemaResolver } from './schemaResolver'

// The content cache lives under os.homedir(), which reads HOME on Linux and macOS but USERPROFILE on Windows.
function useTempHome() {
    process.env.HOME = process.env.USERPROFILE = fs.mkdtempSync(path.join(os.tmpdir(), 'cfn-resolver-test-'))
}

function restoreHome(saved: { HOME?: string; USERPROFILE?: string }) {
    for (const key of ['HOME', 'USERPROFILE'] as const) {
        if (saved[key] === undefined) delete process.env[key]
        else process.env[key] = saved[key]
    }
}

const DEFAULT_URL = 'https://raw.githubusercontent.com/aws/serverless-application-model/main/schema/schema.json'

describe('createJsonSchemaResolver', () => {
    const realHome = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE }
    let requestStub: sinon.SinonStub
    let warnStub: sinon.SinonStub

    beforeEach(() => {
        // The content cache lives under the home directory.
        useTempHome()
        requestStub = sinon
            .stub(NoRedirectHttpRequester.prototype, 'request')
            .callsFake(async () => ({ responseText: '{"type":"object"}', headers: { etag: 'e1' }, status: 200 }) as any)
        warnStub = sinon.stub(console, 'warn')
    })

    afterEach(() => {
        sinon.restore()
        restoreHome(realHome)
    })

    const requestedUrls = () => requestStub.getCalls().map(call => String(call.args[0]))

    it('loads the default schema and a file in its folder', async () => {
        const resolve = createJsonSchemaResolver(DEFAULT_URL)

        assert.strictEqual(await resolve(DEFAULT_URL), '{"type":"object"}')
        assert.strictEqual(
            await resolve('https://raw.githubusercontent.com/aws/serverless-application-model/main/schema/part.json'),
            '{"type":"object"}'
        )
    })

    it('serves a repeated request from the cache', async () => {
        const resolve = createJsonSchemaResolver(DEFAULT_URL)
        await resolve(DEFAULT_URL)
        const afterFirst = requestStub.callCount

        assert.strictEqual(await resolve(DEFAULT_URL), '{"type":"object"}')

        // Only the ETag check goes to the network, not a second download.
        const second = requestStub.getCalls().slice(afterFirst)
        assert.ok(second.length > 0 && second.every(call => call.args[1]?.type === 'HEAD'))
    })

    for (const url of [
        'file:///etc/hosts',
        'http://raw.githubusercontent.com/aws/serverless-application-model/main/schema/schema.json',
        'https://example.net/schema.json',
        'https://raw.githubusercontent.com/attacker/repo/main/schema.json',
        'https://raw.githubusercontent.com/aws/serverless-application-model/main/%2e%2e/%2e%2e/x.json',
        'https://raw.githubusercontent.com@example.net/aws/serverless-application-model/main/schema/schema.json',
    ]) {
        it(`refuses ${url} with SCHEMA_URL_NOT_ALLOWED and no request`, async () => {
            const resolve = createJsonSchemaResolver(DEFAULT_URL)

            await assert.rejects(resolve(url), (error: SchemaUrlNotAllowedError) => {
                assert.strictEqual(error.code, SCHEMA_URL_NOT_ALLOWED)
                assert.ok(error.message.startsWith('SCHEMA_URL_NOT_ALLOWED: '), error.message)
                assert.ok(error.message.includes("is not allowed by this server's schema rules"), error.message)
                return true
            })
            assert.deepStrictEqual(requestedUrls(), [])
            assert.strictEqual(warnStub.callCount, 1)
        })
    }

    it('logs a refusal once', async () => {
        const resolve = createJsonSchemaResolver(DEFAULT_URL)

        await assert.rejects(resolve('https://example.net/a.json'), SchemaUrlNotAllowedError)
        await assert.rejects(resolve('https://example.net/b.json'), SchemaUrlNotAllowedError)

        assert.strictEqual(warnStub.callCount, 1)
    })

    it('does not serve a cached copy of a refused URL', async () => {
        const resolve = createJsonSchemaResolver('https://example.net/s/schema.json')
        await resolve('https://example.net/s/x.json')
        const other = createJsonSchemaResolver(DEFAULT_URL)

        await assert.rejects(other('https://example.net/s/x.json'), SchemaUrlNotAllowedError)
    })

    it('loads every https URL on a host in allowedSchemaHosts', async () => {
        const resolve = createJsonSchemaResolver(DEFAULT_URL, ['json.example.org'])

        assert.strictEqual(await resolve('https://json.example.org/any/schema.json'), '{"type":"object"}')
        await assert.rejects(resolve('https://other.example.net/schema.json'), SchemaUrlNotAllowedError)
    })

    it('does not follow a redirect', async () => {
        const hits: string[] = []
        const server = http.createServer((req, res) => {
            hits.push(req.url ?? '')
            res.writeHead(req.url === '/start' ? 302 : 200, { Location: '/target' })
            res.end('{"leaked":true}')
        })
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
        try {
            const port = (server.address() as AddressInfo).port
            // The resolver only loads https, so use the requester the resolver uses against a local http server.
            const requester = new (NoRedirectHttpRequester as any)()
            requestStub.restore()

            await assert.rejects(requester.request(`http://127.0.0.1:${port}/start`, {}))
            assert.deepStrictEqual(hits, ['/start'])
        } finally {
            server.close()
        }
    })

    describe('one URL for the check and the request', () => {
        for (const uri of [
            'https://json.example.org\\evil.example.net/x.json',
            'https://json.example.org/x\t.json',
            'https://json.example.org/x\n.json',
            'https://json.example.org%5C@evil.example.net/x.json',
            'https://json.example.org:443@evil.example.net/x.json',
            'https://evil.example.net\\@json.example.org/x.json',
            'https://json.example.org./x.json',
            'https://json.example.org:8443/x.json',
        ]) {
            it(`makes no request for ${JSON.stringify(uri)}`, async () => {
                const resolve = createJsonSchemaResolver(DEFAULT_URL, ['json.example.org'])

                await assert.rejects(resolve(uri), SchemaUrlNotAllowedError)
                assert.deepStrictEqual(requestedUrls(), [])
            })
        }

        it('requests the canonical form of an allowed URL', async () => {
            const resolve = createJsonSchemaResolver(DEFAULT_URL, ['json.example.org'])

            await resolve('HTTPS://JSON.example.org:443/x.json')

            assert.ok(requestedUrls().length > 0)
            assert.ok(requestedUrls().every(requested => requested === 'https://json.example.org/x.json'))
        })

        it('does not use the body of a failed response as a schema', async () => {
            requestStub.callsFake(async () => ({ responseText: '{"type":"object"}', headers: {}, status: 404 }) as any)
            const resolve = createJsonSchemaResolver(DEFAULT_URL)

            await assert.rejects(resolve(DEFAULT_URL), /404/)
        })

        // The host a requester really contacts: request-light parses the string with url.parse.
        const contactedHosts = () => requestStub.getCalls().map(call => url.parse(String(call.args[0])).hostname)

        for (const uri of [
            'https://json.example.org\\@evil.example.net/x.json',
            'https://json.example.org\\evil.example.net/x.json',
            'https://json.example.org\\.evil.example.net/x.json',
        ]) {
            it(`never contacts a host other than the allowed one for ${JSON.stringify(uri)}`, async () => {
                const resolve = createJsonSchemaResolver(DEFAULT_URL, ['json.example.org'])

                await resolve(uri).catch(() => {})

                assert.ok(
                    contactedHosts().every(host => host === 'json.example.org'),
                    `contacted ${JSON.stringify(contactedHosts())}`
                )
            })
        }
    })

    describe('JSON Schema meta-schemas', () => {
        const target = (draft: string) => `http://json-schema.org/${draft}/schema#`

        for (const draft of ['draft-04', 'draft-07']) {
            for (const scheme of ['http', 'https']) {
                for (const hash of ['', '#']) {
                    const url = `${scheme}://json-schema.org/${draft}/schema${hash}`
                    // The alias target's own forms are not aliased, or the YAML service (which asks for the target again
                    // without the `#`) would loop.
                    const isExactForm = url.replace(/#$/, '') === target(draft).replace(/#$/, '')
                    it(`${url} needs no request and ${isExactForm ? 'is not aliased (the alias target)' : 'is served from its copy'}`, async () => {
                        const resolve = createJsonSchemaResolver(DEFAULT_URL)

                        const content = await resolve(url)

                        assert.deepStrictEqual(JSON.parse(content), isExactForm ? {} : { $ref: target(draft) })
                        assert.deepStrictEqual(requestedUrls(), [])
                    })
                }
            }
        }

        for (const url of [
            'https://json-schema.org.evil.example.net/draft-07/schema',
            'https://evil.example.net/json-schema.org/draft-07/schema',
            'https://json-schema.org@evil.example.net/draft-07/schema',
            'https://json-schema.org:8443/draft-07/schema',
            'https://json-schema.org/draft/2019-09/schema',
            'https://json-schema.org/draft/2020-12/schema',
            'https://json-schema.org/draft-07/schema?x=1',
        ]) {
            it(`still refuses ${url}`, async () => {
                const resolve = createJsonSchemaResolver(DEFAULT_URL)

                await assert.rejects(resolve(url), SchemaUrlNotAllowedError)
                assert.deepStrictEqual(requestedUrls(), [])
            })
        }

        it('does not loop: the target of an alias, with or without the #, is not aliased again', async () => {
            const resolve = createJsonSchemaResolver(DEFAULT_URL)

            const alias = JSON.parse(await resolve('https://json-schema.org/draft-07/schema')).$ref

            assert.deepStrictEqual(JSON.parse(await resolve(alias)), {})
            assert.deepStrictEqual(JSON.parse(await resolve(alias.replace(/#$/, ''))), {})
        })
    })
})

// The runtime builds the JSON + YAML composite with this resolver, so the YAML service gets the error from the
// resolver (a class from the '@aws/lsp-core' entry point) and checks it with its own import ('@aws/lsp-core/out/base').
describe('the CloudFormation runtime service with a refused $schema', () => {
    const realHome = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE }
    let requestStub: sinon.SinonStub
    let fetchStub: sinon.SinonStub
    let resolverCalls: string[]

    beforeEach(() => {
        useTempHome()
        requestStub = sinon.stub(NoRedirectHttpRequester.prototype, 'request').callsFake(async () => {
            throw new Error('unexpected request')
        })
        fetchStub = sinon.stub(globalThis, 'fetch').callsFake(async () => {
            throw new Error('unexpected fetch')
        })
        sinon.stub(console, 'warn')
        resolverCalls = []
    })

    afterEach(() => {
        sinon.restore()
        restoreHome(realHome)
    })

    const createService = () => {
        const resolve = createJsonSchemaResolver(DEFAULT_URL)
        return createCloudFormationService({
            displayName: 'test',
            defaultSchemaUri: DEFAULT_URL,
            uriResolver: async (uri: string) => {
                resolverCalls.push(uri)
                return resolve(uri)
            },
        })
    }

    let count = 0
    const yamlDocument = (schemaUrl: string) =>
        TextDocument.create(
            `file:///cfn-${++count}.yaml`,
            'yaml',
            1,
            `# yaml-language-server: $schema=${schemaUrl}\nResources: {}\n`
        )

    for (const schemaUrl of ['https://other.example.net/schema.json', 'http://json-schema.org/draft-07/schema#']) {
        it(`shows the warning for ${schemaUrl} once per request, with no request and no loop`, async () => {
            const service = createService()
            const document = yamlDocument(schemaUrl)

            const first = await service.doValidation(document)
            const callsAfterFirst = resolverCalls.length
            const second = await service.doValidation(document)

            const refused = (diagnostics: { message: string }[]) =>
                diagnostics.filter(d => d.message.includes('SCHEMA_URL_NOT_ALLOWED'))
            if (schemaUrl.startsWith('https://other')) {
                assert.strictEqual(first.length, 1, JSON.stringify(first))
                assert.strictEqual(refused(first).length, 1, JSON.stringify(first))
                assert.strictEqual(refused(second).length, 1, JSON.stringify(second))
            } else {
                // The resolver serves the draft-07 alias as an empty schema, so there is no warning to show.
                assert.deepStrictEqual(first, [])
            }
            assert.strictEqual(requestStub.callCount, 0)
            assert.strictEqual(fetchStub.callCount, 0)
            // A refusal is final: the second validation does not configure the service or ask the resolver again.
            assert.ok(callsAfterFirst <= 3, JSON.stringify(resolverCalls))
            assert.strictEqual(resolverCalls.length, callsAfterFirst, JSON.stringify(resolverCalls))
        })
    }
})

// A refused $ref in a schema that loaded must not turn off the rest of that schema's checks, in the JSON and the YAML
// service of the runtime, which both get their schemas from this resolver.
describe('the CloudFormation runtime service with a refused $ref in the default schema', () => {
    const realHome = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE }
    const REFUSED = 'https://apigateway.example.net/models/Price'
    const schema = {
        type: 'object',
        required: ['Resources'],
        properties: { price: { $ref: REFUSED }, count: { type: 'number' } },
    }
    let requestStub: sinon.SinonStub
    let fetchStub: sinon.SinonStub

    beforeEach(() => {
        useTempHome()
        requestStub = sinon
            .stub(NoRedirectHttpRequester.prototype, 'request')
            .callsFake(
                async () => ({ responseText: JSON.stringify(schema), headers: { etag: 'e1' }, status: 200 }) as any
            )
        fetchStub = sinon.stub(globalThis, 'fetch').callsFake(async () => {
            throw new Error('unexpected fetch')
        })
        sinon.stub(console, 'warn')
    })

    afterEach(() => {
        sinon.restore()
        restoreHome(realHome)
    })

    const createService = () =>
        createCloudFormationService({
            displayName: 'test',
            defaultSchemaUri: DEFAULT_URL,
            uriResolver: createJsonSchemaResolver(DEFAULT_URL),
        })

    const documents: Record<string, TextDocument> = {
        json: TextDocument.create('file:///cfn-refs.json', 'json', 1, '{"price": 1, "count": "x"}'),
        yaml: TextDocument.create('file:///cfn-refs.yaml', 'yaml', 1, 'price: 1\ncount: x\n'),
    }

    for (const language of ['json', 'yaml']) {
        it(`${language}: still runs the other checks, warns with SCHEMA_URL_NOT_ALLOWED, and requests only allowed URLs`, async () => {
            const service = createService()

            for (const attempt of [1, 2]) {
                const diagnostics = await service.doValidation(documents[language])

                assert.deepStrictEqual(
                    diagnostics.map(d => d.message).slice(0, 2),
                    ['Missing property "Resources".', 'Incorrect type. Expected "number".'],
                    `attempt ${attempt}: ${JSON.stringify(diagnostics)}`
                )
                assert.strictEqual(diagnostics.length, 3, JSON.stringify(diagnostics))
                assert.strictEqual(diagnostics[2].code, SCHEMA_URL_NOT_ALLOWED)
                assert.ok(diagnostics[2].message.includes(REFUSED))
            }
            assert.ok(requestStub.getCalls().every(call => String(call.args[0]) === DEFAULT_URL))
            assert.strictEqual(fetchStub.callCount, 0)
        })
    }
})
