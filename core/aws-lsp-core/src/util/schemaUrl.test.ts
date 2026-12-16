import * as assert from 'assert'
import * as http from 'http'
import * as url from 'url'
import { URI } from 'vscode-uri'
import { AddressInfo } from 'net'
import sinon from 'ts-sinon'
import {
    SchemaUrlNotAllowedError,
    builtInMetaSchema,
    canonicalSchemaUrl,
    fetchAllowedSchema,
    isAllowedSchemaUrl,
    warnUnusableAllowedHosts,
} from './schemaUrl'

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

    // Shared host: the default schema is under one owner's path, like raw.githubusercontent.com/<owner>/<repo>/.
    const SHARED_DEFAULT = 'https://raw.githubusercontent.com/aws/serverless-application-model/main/schema.json'
    for (const [url, expected] of [
        ['https://raw.githubusercontent.com/aws/serverless-application-model/main/other.json', true],
        ['https://raw.githubusercontent.com/attacker/repo/main/s.json', false],
        ['https://raw.githubusercontent.com/aws/serverless-application-model/main/%2e%2e/%2e%2e/x.json', false],
        ['https://raw.githubusercontent.com@evil.example.net/aws/serverless-application-model/main/s.json', false],
        ['https://user:pw@raw.githubusercontent.com/aws/serverless-application-model/main/s.json', false],
    ] as const) {
        it(`on a shared host ${expected ? 'allows' : 'refuses'} ${url}`, function () {
            assert.strictEqual(isAllowedSchemaUrl(url, SHARED_DEFAULT), expected)
        })
    }

    describe('allowedSchemaHosts', function () {
        const hosts = ['json.example.org', 'Schemas.Example.com']
        for (const [url, expected] of [
            ['https://json.example.org/draft-07/schema', true],
            ['https://schemas.example.com/anything/x.json', true],
            ['https://json.example.org:443/x.json', true],
            ['https://json.example.org:8443/x.json', false],
            ['http://json.example.org/x.json', false],
            ['https://sub.json.example.org/x.json', false],
            ['https://example.org/x.json', false],
            ['https://json.example.org.evil.net/x.json', false],
            ['https://json.example.org@evil.net/x.json', false],
            ['https://user@json.example.org/x.json', false],
            ['file:///json.example.org/x.json', false],
        ] as const) {
            it(`with default '' ${expected ? 'allows' : 'refuses'} ${url}`, function () {
                assert.strictEqual(isAllowedSchemaUrl(url, '', hosts), expected)
            })
        }

        it('ignores empty entries and wildcards', function () {
            assert.strictEqual(
                isAllowedSchemaUrl('https://a.example.org/x.json', '', ['', '*', '*.example.org']),
                false
            )
        })

        it('keeps the default schema folder rule next to the hosts', function () {
            assert.strictEqual(isAllowedSchemaUrl(DEFAULT_SCHEMA_URI, DEFAULT_SCHEMA_URI, hosts), true)
            assert.strictEqual(isAllowedSchemaUrl('https://other.example.net/x.json', DEFAULT_SCHEMA_URI, hosts), false)
        })
    })

    for (const defaultSchemaUri of [undefined, '', 'ecs-schema', 'http://schemas.example.com/schema.json']) {
        it(`refuses every URL when the default schema is ${JSON.stringify(defaultSchemaUri)}`, function () {
            assert.strictEqual(isAllowedSchemaUrl('https://schemas.example.com/schema.json', defaultSchemaUri), false)
        })
    }
})

describe('fetchAllowedSchema', function () {
    const realFetch = globalThis.fetch
    let fetchStub: sinon.SinonStub
    let warnStub: sinon.SinonStub

    beforeEach(function () {
        fetchStub = sinon.stub(globalThis, 'fetch')
        warnStub = sinon.stub(console, 'warn')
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

    it('aborts the request after 60 seconds', async function () {
        const clock = sinon.useFakeTimers()
        try {
            let signal: AbortSignal | undefined
            fetchStub.callsFake((_url: string, init: RequestInit) => {
                signal = init.signal as AbortSignal
                return new Promise((_resolve, reject) => {
                    signal!.addEventListener('abort', () => reject(new Error('aborted')))
                })
            })

            const pending = fetchAllowedSchema(DEFAULT_SCHEMA_URI, DEFAULT_SCHEMA_URI)
            // Let the request start, then move the clock to just before and just after the limit.
            await clock.tickAsync(59_000)
            assert.strictEqual(signal!.aborted, false)
            await clock.tickAsync(1_000)

            assert.strictEqual(signal!.aborted, true)
            await assert.rejects(pending, /aborted/)
        } finally {
            clock.restore()
        }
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

    it('tells the developer once per default schema how to load other schemas', async function () {
        // The warning is logged once per default schema for the whole process, so use one no other test uses.
        const defaultSchemaUri = 'https://schemas.example.com/warn-once/schema.json'

        await assert.rejects(fetchAllowedSchema('https://other.example.net/a.json\nforged', defaultSchemaUri))
        await assert.rejects(fetchAllowedSchema('https://other.example.net/b.json', defaultSchemaUri))
        await fetchAllowedSchema(defaultSchemaUri, defaultSchemaUri).catch(() => {})

        assert.strictEqual(warnStub.callCount, 1)
        const message: string = warnStub.firstCall.args[0]
        assert.ok(message.includes('"https://other.example.net/a.json\\nforged"'), message)
        assert.ok(!message.includes('\n'), message)
        assert.ok(message.includes(`default schema (${defaultSchemaUri})`), message)
        assert.ok(message.includes('Pass a uriResolver'), message)
    })

    it('tells the developer when the default schema is not an https URL', async function () {
        await assert.rejects(fetchAllowedSchema('https://other.example.net/a.json', undefined))
        await assert.rejects(fetchAllowedSchema('https://other.example.net/a.json', 'ecs-schema'))

        assert.strictEqual(warnStub.callCount, 2)
        assert.ok(String(warnStub.firstCall.args[0]).includes('loads nothing, because the default schema (not set)'))
        assert.ok(
            String(warnStub.secondCall.args[0]).includes('loads nothing, because the default schema (ecs-schema)')
        )
    })

    it('loads from an allowed host when the default schema is empty, and refuses other hosts', async function () {
        fetchStub.resolves(new Response('{}'))

        await fetchAllowedSchema('https://json.example.org/s.json', '', ['json.example.org'])
        await assert.rejects(
            fetchAllowedSchema('https://other.example.net/s.json', '', ['json.example.org']),
            SchemaUrlNotAllowedError
        )
        assert.strictEqual(fetchStub.callCount, 1)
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

    it('fails when an allowed URL redirects, and never requests the redirect target', async function () {
        const hits: string[] = []
        const server = http.createServer((req, res) => {
            hits.push(req.url ?? '')
            if (req.url === '/start') {
                res.writeHead(302, { Location: '/target' })
                res.end()
            } else {
                res.writeHead(200)
                res.end('{"type":"object"}')
            }
        })
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
        try {
            const port = (server.address() as AddressInfo).port
            // Send the request with the loader's own options to a local http server, since tests have no https host.
            fetchStub.callsFake((_url: string, init: RequestInit) => realFetch(`http://127.0.0.1:${port}/start`, init))

            await assert.rejects(fetchAllowedSchema(DEFAULT_SCHEMA_URI, DEFAULT_SCHEMA_URI))
            assert.deepStrictEqual(hits, ['/start'])
        } finally {
            server.close()
        }
    })
})

describe('builtInMetaSchema', function () {
    for (const [url, target] of [
        ['http://json-schema.org/draft-07/schema#', 'http://json-schema.org/draft-07/schema#'],
        ['http://json-schema.org/draft-07/schema', 'http://json-schema.org/draft-07/schema#'],
        ['https://json-schema.org/draft-07/schema#', 'http://json-schema.org/draft-07/schema#'],
        ['https://json-schema.org/draft-07/schema', 'http://json-schema.org/draft-07/schema#'],
        ['https://JSON-SCHEMA.org/draft-04/schema#', 'http://json-schema.org/draft-04/schema#'],
        ['http://json-schema.org/draft-04/schema', 'http://json-schema.org/draft-04/schema#'],
    ]) {
        it(`serves ${url} from the built-in copy`, function () {
            assert.deepStrictEqual(JSON.parse(builtInMetaSchema(url)!), { $ref: target })
        })
    }

    for (const url of [
        'https://json-schema.org/draft/2019-09/schema',
        'https://json-schema.org/draft/2020-12/schema',
        'https://json-schema.org/draft-07/schema?x=1',
        'https://json-schema.org/draft-07/schema/extra',
        'https://json-schema.org/draft-07/other',
        'https://json-schema.org:8443/draft-07/schema',
        'https://user@json-schema.org/draft-07/schema',
        'https://json-schema.org.evil.net/draft-07/schema',
        'https://evil.net/json-schema.org/draft-07/schema',
        'file:///draft-07/schema',
        'not a url',
    ]) {
        it(`does not treat ${url} as built in`, function () {
            assert.strictEqual(builtInMetaSchema(url), undefined)
        })
    }
})

const CANON_DEFAULT = 'https://schemas.example.com/aws/sam/schema.json'
const CANON_HOSTS = ['json.example.org', 'xn--mnchen-3ya.de']
// [input, canonical URL that is requested, or undefined when refused]
const CANONICAL_CASES: [string, string | undefined][] = [
    ['https://schemas.example.com/aws/sam/x.json', 'https://schemas.example.com/aws/sam/x.json'],
    ['HTTPS://SCHEMAS.EXAMPLE.COM/aws/sam/x.json', 'https://schemas.example.com/aws/sam/x.json'],
    ['https://schemas.example.com:443/aws/sam/x.json', 'https://schemas.example.com/aws/sam/x.json'],
    ['https://schemas.example.com/aws/sam/x.json?a=b#frag', 'https://schemas.example.com/aws/sam/x.json?a=b#frag'],
    ['https://json.example.org/x.json', 'https://json.example.org/x.json'],
    ['https://JSON.example.org:443/x.json', 'https://json.example.org/x.json'],
    ['https://m\u00fcnchen.de/x.json', 'https://xn--mnchen-3ya.de/x.json'],
    ['https://schemas.example.com:8443/aws/sam/x.json', undefined],
    ['https://schemas.example.com./aws/sam/x.json', undefined],
    ['https://schemas.example.com\\@evil.example.net/aws/sam/x.json', undefined],
    ['https://schemas.example.com\\aws/sam/x.json', undefined],
    ['https://schemas.example.com/aws\\sam/x.json', undefined],
    ['https://schemas.example.com/aws/sam\\..\\x.json', undefined],
    ['https://schemas.example.com/aws/sam/x\t.json', undefined],
    ['https://schemas.example.com/aws/sam/x\n.json', undefined],
    ['https://schemas.example.com/aws/sam/x\r.json', undefined],
    ['https://schemas.exa\tmple.com/aws/sam/x.json', undefined],
    ['https://schemas.example.com/aws/sam/x .json', undefined],
    [' https://schemas.example.com/aws/sam/x.json', undefined],
    ['https://schemas.example.com/aws/sam/x.json ', undefined],
    ['https://schemas.example.com/aws/sam/%2e%2e/x.json', undefined],
    ['https://schemas.example.com/aws/sam/%2fx.json', undefined],
    ['https://schemas.example.com/aws/sam/%5cx.json', undefined],
    ['https://user@schemas.example.com/aws/sam/x.json', undefined],
    ['https://schemas.example.com@evil.example.net/aws/sam/x.json', undefined],
    ['https://schemas.example.com#@evil.example.net/aws/sam/x.json', undefined],
    ['https://schemas.example.com?@evil.example.net/aws/sam/x.json', undefined],
    ['https://json.example.org\\@evil.example.net/x.json', undefined],
    ['https://json.example.org\\evil.example.net/x.json', undefined],
    ['https://json.example.org%5C@evil.example.net/x.json', undefined],
    ['https://json.example.org%09.evil.example.net/x.json', undefined],
    ['https://json.example.org:443@evil.example.net/x.json', undefined],
]

describe('canonicalSchemaUrl', function () {
    for (const [input, expected] of CANONICAL_CASES) {
        it(`${expected ? 'requests ' + expected : 'refuses'} for ${JSON.stringify(input)}`, function () {
            assert.strictEqual(canonicalSchemaUrl(input, CANON_DEFAULT, CANON_HOSTS), expected)
        })
    }

    it('never returns a string that vscode-uri and url.parse read as another host than WHATWG does', function () {
        for (const [input] of CANONICAL_CASES) {
            const canonical = canonicalSchemaUrl(input, CANON_DEFAULT, CANON_HOSTS)
            if (canonical) {
                assert.strictEqual(url.parse(URI.parse(canonical).toString()).host, new URL(canonical).host)
            }
        }
    })

    it('requests the canonical URL, not the input', async function () {
        const fetchStub = sinon.stub(globalThis, 'fetch').resolves(new Response('{}'))
        try {
            await fetchAllowedSchema('HTTPS://SCHEMAS.EXAMPLE.COM:443/aws/sam/x.json', CANON_DEFAULT)
            assert.strictEqual(fetchStub.firstCall.args[0], 'https://schemas.example.com/aws/sam/x.json')
        } finally {
            fetchStub.restore()
        }
    })

    it('makes no request for a backslash URL on an allowed host', async function () {
        const fetchStub = sinon.stub(globalThis, 'fetch').resolves(new Response('{}'))
        const warnStub = sinon.stub(console, 'warn')
        try {
            await assert.rejects(
                fetchAllowedSchema('https://json.example.org\\@evil.example.net/x.json', '', CANON_HOSTS),
                SchemaUrlNotAllowedError
            )
            assert.strictEqual(fetchStub.callCount, 0)
        } finally {
            fetchStub.restore()
            warnStub.restore()
        }
    })
})

describe('default schemas whose path needs one spelling', function () {
    // vscode-uri writes `@ + : = , ; ! $ & ( ) * '` in a path as %XX before the services ask for a `$ref` or `$schema`.
    const viaVscodeUri = (value: string) => URI.parse(value).toString()
    const SAM =
        'https://raw.githubusercontent.com/aws/serverless-application-model/main/samtranslator/validator/sam_schema/schema.json'
    const WITH_AT = 'https://cdn.example.com/npm/@scope/pkg@1.0.0/schema/default.json'
    const WITH_PLUS = 'https://cdn.example.com/v1+beta/schema/default.json'
    const WITH_SEPARATOR =
        'https://gitlab.example.com/api/v4/projects/grp%2Fproj/repository/files/schema%2Fdefault.json/raw'
    const folderOf = (value: string) => value.slice(0, value.lastIndexOf('/') + 1)

    for (const defaultUri of [SAM, WITH_AT, WITH_PLUS]) {
        it(`loads the default itself, and files in its folder, in either spelling: ${defaultUri}`, function () {
            const part = `${folderOf(defaultUri)}part.json`
            const nested = `${folderOf(defaultUri)}sub/part.json`
            for (const url of [
                defaultUri,
                viaVscodeUri(defaultUri),
                part,
                viaVscodeUri(part),
                nested,
                viaVscodeUri(nested),
            ]) {
                assert.strictEqual(isAllowedSchemaUrl(url, defaultUri), true, url)
                assert.ok(canonicalSchemaUrl(url, defaultUri), url)
            }
        })

        it(`still refuses other folders, other hosts, ports and encoded separators: ${defaultUri}`, function () {
            const folder = folderOf(defaultUri)
            const origin = new URL(defaultUri).origin
            for (const url of [
                `${folder}../other/x.json`,
                `${folder}%2e%2e/other/x.json`,
                `${folder}a%2Fb.json`,
                `${folder}a%5Cb.json`,
                `${origin}/other-user/x.json`,
                defaultUri.replace('https://', 'https://other.example.net/').replace(origin.slice(8), ''),
                defaultUri.replace('https://', 'https://user@'),
                `https://other.example.net${new URL(defaultUri).pathname}`,
                `${origin}:8443${new URL(defaultUri).pathname}`,
                `${folder}..\\x.json`,
            ]) {
                assert.strictEqual(isAllowedSchemaUrl(url, defaultUri), false, url)
            }
        })
    }

    it('requests the same string for the default as before for the SAM default (same cache key)', function () {
        assert.strictEqual(canonicalSchemaUrl(SAM, SAM), SAM)
        assert.strictEqual(canonicalSchemaUrl(viaVscodeUri(SAM), SAM), SAM)
    })

    it('loads a default whose own path holds an encoded separator, and nothing else with one', function () {
        assert.strictEqual(isAllowedSchemaUrl(WITH_SEPARATOR, WITH_SEPARATOR), true)
        assert.strictEqual(canonicalSchemaUrl(WITH_SEPARATOR, WITH_SEPARATOR), WITH_SEPARATOR)
        // Only the exact default passes this way.
        for (const url of [
            WITH_SEPARATOR.replace('default.json', 'part.json'),
            WITH_SEPARATOR.replace('schema%2Fdefault.json', 'schema%2Fdefault.json%2F..%2Fx'),
            viaVscodeUri(WITH_SEPARATOR),
            `${folderOf(WITH_SEPARATOR)}other%2Fx`,
        ]) {
            assert.strictEqual(isAllowedSchemaUrl(url, WITH_SEPARATOR), false, url)
        }
    })

    it('fetches the default whose path holds an encoded separator', async function () {
        const fetchStub = sinon.stub(globalThis, 'fetch').resolves(new Response('{}'))
        try {
            await fetchAllowedSchema(WITH_SEPARATOR, WITH_SEPARATOR)
            assert.strictEqual(fetchStub.firstCall.args[0], WITH_SEPARATOR)
        } finally {
            fetchStub.restore()
        }
    })
})

describe('warnUnusableAllowedHosts', function () {
    let warnStub: sinon.SinonStub

    beforeEach(function () {
        warnStub = sinon.stub(console, 'warn')
    })

    afterEach(function () {
        sinon.restore()
    })

    // The log is once per entry for the whole process, so each test uses entries no other test uses.
    for (const entry of [
        'warn-a.example.org:443',
        'warn-b.example.org/',
        'https://warn-c.example.org',
        'warn-d.example.org/path',
        '*.warn-e.example.org',
        'm\u00fcnchen-warn-f.de',
        '',
        'warn-g.example.org:8443',
        'user@warn-h.example.org',
    ]) {
        it(`logs ${JSON.stringify(entry)} once and says it can never match`, function () {
            warnUnusableAllowedHosts([entry])
            warnUnusableAllowedHosts([entry])

            assert.strictEqual(warnStub.callCount, 1)
            assert.ok(warnStub.firstCall.args[0].includes(JSON.stringify(entry)))
            assert.ok(warnStub.firstCall.args[0].includes('can never match'))
        })
    }

    it('stays silent for entries that can match', function () {
        warnUnusableAllowedHosts([
            'ok-a.example.org',
            'OK-B.Example.org',
            'xn--mnchen-ok-c-ibb.de',
            '[::1]',
            '127.0.0.1',
        ])

        assert.strictEqual(warnStub.callCount, 0)
    })

    it('does not change what matches', function () {
        // An entry with a port or a trailing dot is not corrected: it matches the same URLs as before.
        warnUnusableAllowedHosts(['same-a.example.org:443', 'same-b.example.org.'])

        assert.strictEqual(
            isAllowedSchemaUrl('https://same-a.example.org/x.json', '', ['same-a.example.org:443']),
            false
        )
        assert.strictEqual(isAllowedSchemaUrl('https://same-b.example.org/x.json', '', ['same-b.example.org.']), false)
    })
})
