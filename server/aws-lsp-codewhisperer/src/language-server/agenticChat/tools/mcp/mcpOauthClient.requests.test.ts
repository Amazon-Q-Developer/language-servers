/*!
 * Copyright Amazon.com, Inc. or its affiliates.
 * All Rights Reserved. SPDX-License-Identifier: Apache-2.0
 */

import { strict as assert } from 'assert'
import * as crypto from 'crypto'
import { EventEmitter } from 'events'
import * as http from 'http'
import * as https from 'https'
import * as net from 'net'
import { AddressInfo } from 'net'
import * as sinon from 'sinon'
import * as tls from 'tls'
import * as zlib from 'zlib'
import { OAuthClient } from './mcpOauthClient'

/**
 * Resolves each host name to its next list of addresses; the last list repeats. A name that is not in `answers` fails
 * with ENOTFOUND.
 */
function resolveAs(answers: Record<string, string[][]>): sinon.SinonStub {
    const calls: Record<string, number> = {}
    return sinon.stub(OAuthClient as any, 'lookupHost').callsFake(async (host: unknown) => {
        const lists = answers[String(host)]
        if (!lists) {
            throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${host}`), { code: 'ENOTFOUND' })
        }
        calls[String(host)] = (calls[String(host)] ?? 0) + 1
        return lists[Math.min(calls[String(host)], lists.length) - 1].map(address => ({
            address,
            family: address.includes(':') ? 6 : 4,
        }))
    })
}

/** A key and a self-signed certificate (ECDSA P-256) for the common name `name`, made with Node's crypto */
function selfSignedCertificate(name: string): { key: string; cert: string } {
    const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
    // A DER element; the lengths here stay below 64 KiB
    const der = (tag: number, ...parts: Buffer[]) => {
        const body = Buffer.concat(parts)
        const length =
            body.length < 0x80
                ? [body.length]
                : body.length < 0x100
                  ? [0x81, body.length]
                  : [0x82, body.length >> 8, body.length & 0xff]
        return Buffer.concat([Buffer.from([tag, ...length]), body])
    }
    const sequence = (...parts: Buffer[]) => der(0x30, ...parts)
    const ecdsaWithSha256 = sequence(Buffer.from('06082a8648ce3d040302', 'hex'))
    const commonName = sequence(der(0x31, sequence(Buffer.from('0603550403', 'hex'), der(0x0c, Buffer.from(name)))))
    const validity = sequence(der(0x17, Buffer.from('250101000000Z')), der(0x17, Buffer.from('491231235959Z')))
    const certificate = sequence(
        der(0x02, Buffer.from([1])), // serial number
        ecdsaWithSha256,
        commonName, // issuer
        validity,
        commonName, // subject
        publicKey.export({ type: 'spki', format: 'der' })
    )
    const signature = crypto.sign('sha256', certificate, privateKey)
    const base64 = sequence(certificate, ecdsaWithSha256, der(0x03, Buffer.from([0]), signature)).toString('base64')
    return {
        key: String(privateKey.export({ type: 'pkcs8', format: 'pem' })),
        cert: `-----BEGIN CERTIFICATE-----\n${base64.match(/.{1,64}/g)!.join('\n')}\n-----END CERTIFICATE-----\n`,
    }
}

// Exercise fetchCompat itself: requests must stop at the original endpoint.
describe('OAuthClient token requests', function () {
    this.timeout(10_000)

    let endpoint: http.Server
    let destination: http.Server
    let endpointUrl: string
    let destinationUrl: string
    let responseStatus: number
    let destinationRequests: number
    let requests: { method: string | undefined; body: URLSearchParams; authorization?: string }[]
    let callback: EventEmitter
    let showDocument: sinon.SinonStub
    let timers: ReturnType<typeof setTimeout>[]

    async function start(server: http.Server): Promise<string> {
        await new Promise<void>((resolve, reject) => {
            server.once('error', reject)
            server.listen(0, '127.0.0.1', resolve)
        })
        return `http://127.0.0.1:${(server.address() as AddressInfo).port}/token`
    }

    async function close(server?: http.Server): Promise<void> {
        if (!server?.listening) return
        await new Promise<void>((resolve, reject) => {
            server.close(error => (error ? reject(error) : resolve()))
            server.closeAllConnections()
        })
    }

    beforeEach(async () => {
        requests = []
        timers = []
        destinationRequests = 0
        responseStatus = 200
        callback = new EventEmitter()
        showDocument = sinon.stub().callsFake(async ({ uri }: { uri: string }) => {
            const state = new URL(uri).searchParams.get('state')!
            // Deliver consent after pkceGrant has registered its callback listener.
            setImmediate(() => {
                const response = { writeHead: () => response, end: () => response }
                callback.emit('request', { url: `/oauth/callback?code=test-code&state=${state}` }, response)
            })
            return { success: true }
        })
        OAuthClient.initialize(
            {} as any,
            { info: () => {}, warn: () => {} } as any,
            { window: { showDocument } } as any
        )
        sinon.stub(OAuthClient as any, 'lookupHost').resolves([{ address: '93.184.216.34', family: 4 }])

        // Retain real network timers while cleaning up the existing PKCE timeout after each test.
        const realSetTimeout = globalThis.setTimeout
        sinon.stub(globalThis, 'setTimeout').callsFake(((...args: Parameters<typeof setTimeout>) => {
            const timer = realSetTimeout(...args)
            if (args[1] === 90_000) timers.push(timer)
            return timer
        }) as typeof setTimeout)

        destination = http.createServer((req, res) => {
            destinationRequests++
            req.resume()
            res.writeHead(200, { 'content-type': 'application/json' })
            res.end(JSON.stringify({ access_token: 'redirected-token', expires_in: 3600 }))
        })
        destinationUrl = await start(destination)
        endpoint = http.createServer((req, res) => {
            const chunks: Buffer[] = []
            req.on('data', chunk => chunks.push(Buffer.from(chunk)))
            req.on('end', () => {
                requests.push({
                    method: req.method,
                    body: new URLSearchParams(Buffer.concat(chunks).toString()),
                    authorization: req.headers.authorization,
                })
                if (responseStatus >= 300 && responseStatus < 400) {
                    res.writeHead(responseStatus, { location: destinationUrl }).end()
                } else {
                    res.writeHead(responseStatus, { 'content-type': 'application/json' })
                    res.end(JSON.stringify({ access_token: 'test-access-token', expires_in: 3600 }))
                }
            })
        })
        endpointUrl = await start(endpoint)
    })

    afterEach(async () => {
        for (const timer of timers) clearTimeout(timer)
        callback.removeAllListeners()
        sinon.restore()
        await Promise.all([close(endpoint), close(destination)])
    })

    function exchange(
        grant: 'refresh' | 'authorization_code',
        authMethod: string,
        url = endpointUrl,
        authorizationEndpoint = 'https://auth.example.com/authorize'
    ) {
        const meta = {
            authorization_endpoint: authorizationEndpoint,
            token_endpoint: url,
        }
        const reg = {
            client_id: 'test-client',
            client_secret: 'test-secret',
            token_endpoint_auth_method: authMethod,
            redirect_uri: 'http://localhost:12345/oauth/callback',
        }
        // The token endpoint is a server on this computer, which an MCP server may send the client to only when
        // it is on this computer too
        const resource = new URL('http://localhost:3000/mcp')
        if (grant === 'refresh') {
            return (OAuthClient as any).refreshGrant(meta, reg, resource, 'test-refresh-token')
        }
        return (OAuthClient as any).pkceGrant(meta, reg, resource, [], reg.redirect_uri, callback)
    }

    it('registers the callback listener before opening the browser', async () => {
        // Deliver the redirect synchronously while showDocument is still pending. The listener must already be
        // registered by then, otherwise the callback is dropped and the sign-in waits for the timeout.
        showDocument.callsFake(async ({ uri }: { uri: string }) => {
            const state = new URL(uri).searchParams.get('state')!
            const response = { writeHead: () => response, end: () => response }
            callback.emit('request', { url: `/oauth/callback?code=test-code&state=${state}` }, response)
            return { success: true }
        })
        const token = await exchange('authorization_code', 'none')
        assert.equal(token.access_token, 'test-access-token')
        assert.equal(requests[0].body.get('code'), 'test-code')
        sinon.assert.calledOnce(showDocument)
    })

    it('opens a loopback HTTP authorization endpoint in the external browser for an MCP server on this computer', async () => {
        const token = await exchange('authorization_code', 'none', endpointUrl, 'http://127.0.0.1:9/authorize')
        assert.equal(token.access_token, 'test-access-token')
        sinon.assert.calledOnce(showDocument)
        const opened = new URL(showDocument.firstCall.args[0].uri)
        assert.equal(opened.origin + opened.pathname, 'http://127.0.0.1:9/authorize')
        assert.equal(showDocument.firstCall.args[0].external, true)
    })

    for (const grant of ['refresh', 'authorization_code'] as const) {
        for (const authMethod of ['client_secret_post', 'client_secret_basic', 'none']) {
            for (const status of [301, 302, 303, 307, 308]) {
                it(`rejects HTTP ${status} during ${grant} with ${authMethod}`, async () => {
                    responseStatus = status
                    await assert.rejects(exchange(grant, authMethod), {
                        message: 'OAuth: the token endpoint answered with a redirect, which is not followed',
                    })
                    assert.equal(requests.length, 1)
                    assert.equal(requests[0].method, 'POST')
                    assert.equal(destinationRequests, 0)
                })
            }

            it(`accepts a direct response during ${grant} with ${authMethod}`, async () => {
                const token = await exchange(grant, authMethod)
                assert.equal(token.access_token, 'test-access-token')
                assert.equal(requests.length, 1)
                const { method, body, authorization } = requests[0]
                assert.equal(method, 'POST')
                assert.equal(body.get('grant_type'), grant === 'refresh' ? 'refresh_token' : 'authorization_code')
                if (grant === 'refresh') {
                    assert.equal(body.get('refresh_token'), 'test-refresh-token')
                } else {
                    assert.equal(body.get('code'), 'test-code')
                    assert.ok(body.get('code_verifier'))
                }
                if (authMethod === 'client_secret_basic') {
                    assert.equal(authorization, `Basic ${Buffer.from('test-client:test-secret').toString('base64')}`)
                    assert.equal(body.has('client_secret'), false)
                } else {
                    assert.equal(authorization, undefined)
                    assert.equal(body.get('client_id'), 'test-client')
                    assert.equal(body.get('client_secret'), authMethod === 'client_secret_post' ? 'test-secret' : null)
                }
                assert.equal(destinationRequests, 0)
            })
        }

        for (const url of ['http://auth.example.com/token', 'http://127.example.com/token']) {
            it(`rejects ${url} before starting ${grant}`, async () => {
                const fetch = sinon.stub(OAuthClient as any, 'fetchCompat')
                await assert.rejects(exchange(grant, 'client_secret_post', url), /token endpoint must use HTTPS/)
                sinon.assert.notCalled(fetch)
                sinon.assert.notCalled(showDocument)
            })
        }
    }

    it('does not send the refresh token to a loopback token endpoint of a public MCP server', async () => {
        sinon.stub(OAuthClient as any, 'checkedServerAddress').resolves('93.184.216.34')
        const refresh = (OAuthClient as any).refreshGrant(
            { authorization_endpoint: 'https://auth.example.com/authorize', token_endpoint: endpointUrl },
            { client_id: 'test-client', client_secret: 'test-secret', redirect_uri: 'http://localhost:1/cb' },
            new URL('https://mcp.example.com/mcp'),
            'test-refresh-token'
        )
        await assert.rejects(refresh, /token endpoint is on a loopback address/)
        assert.equal(requests.length, 0)
    })

    it('returns no token or cache update after a redirected silent refresh', async () => {
        responseStatus = 307
        sinon.stub(OAuthClient as any, 'read').callsFake(async (file: unknown) => {
            if (String(file).endsWith('.token.json')) {
                return {
                    access_token: 'expired',
                    refresh_token: 'test-refresh-token',
                    obtained_at: 0,
                    expires_in: 1,
                }
            }
            // A silent refresh sends the refresh token only to the token endpoint pinned at the last sign-in
            return String(file).endsWith('.meta.json')
                ? { token_endpoint: endpointUrl }
                : { client_id: 'test-client', client_secret: 'test-secret' }
        })
        const discover = sinon.stub(OAuthClient as any, 'discoverAS')
        const write = sinon.stub(OAuthClient as any, 'write')
        const token = await OAuthClient.getValidAccessToken(new URL('http://localhost:3000/mcp'), {
            interactive: false,
        })
        assert.equal(token, undefined)
        assert.equal(requests.length, 1)
        assert.equal(destinationRequests, 0)
        sinon.assert.notCalled(discover)
        sinon.assert.notCalled(write)
        sinon.assert.notCalled(showDocument)
    })

    describe('resource parameter', () => {
        const cases = [
            ['https://alice:s3cret@mcp.example.com/mcp?tenant=t1#frag', 'https://mcp.example.com/mcp?tenant=t1'],
            ['https://:s3cret@mcp.example.com/mcp#', 'https://mcp.example.com/mcp'],
            ['https://mcp.example.com/mcp?tenant=t1', 'https://mcp.example.com/mcp?tenant=t1'],
            ['https://mcp.example.com', 'https://mcp.example.com/'],
        ]

        beforeEach(() => {
            // The MCP server is on this computer, so the client may use the local token endpoint
            sinon.stub(OAuthClient as any, 'checkedServerAddress').resolves('127.0.0.1')
        })

        function grant(kind: 'refresh' | 'authorization_code', resource: URL) {
            const meta = { authorization_endpoint: 'https://auth.example.com/authorize', token_endpoint: endpointUrl }
            const reg = { client_id: 'test-client', redirect_uri: 'http://localhost:12345/oauth/callback' }
            return kind === 'refresh'
                ? (OAuthClient as any).refreshGrant(meta, reg, resource, 'test-refresh-token')
                : (OAuthClient as any).pkceGrant(meta, reg, resource, [], reg.redirect_uri, callback)
        }

        for (const [mcpUrl, expected] of cases) {
            it(`is ${expected} in the authorization URL and the code exchange for ${mcpUrl}`, async () => {
                const resource = new URL(mcpUrl)
                const token = await grant('authorization_code', resource)
                assert.equal(token.access_token, 'test-access-token')
                sinon.assert.calledOnce(showDocument)
                assert.equal(new URL(showDocument.firstCall.args[0].uri).searchParams.get('resource'), expected)
                assert.equal(requests.length, 1)
                assert.equal(requests[0].body.get('resource'), expected)
                assert.equal(resource.href, new URL(mcpUrl).href)
            })

            it(`is ${expected} in the refresh request for ${mcpUrl}`, async () => {
                const resource = new URL(mcpUrl)
                const token = await grant('refresh', resource)
                assert.equal(token.access_token, 'test-access-token')
                assert.equal(requests.length, 1)
                assert.equal(requests[0].body.get('resource'), expected)
                assert.equal(resource.href, new URL(mcpUrl).href)
            })
        }
    })
})

describe('OAuthClient request connections', function () {
    this.timeout(10_000)

    const publicServer = new URL('https://mcp.example.com/mcp')
    const loopbackServer = new URL('http://localhost:3000/mcp')
    let server: http.Server
    let port: number
    let requests: string[]
    let answer: (res: http.ServerResponse) => void

    beforeEach(async () => {
        requests = []
        answer = res => res.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}')
        server = http.createServer((req, res) => {
            requests.push(`${req.headers.host}${req.url}`)
            req.resume()
            answer(res)
        })
        await new Promise<void>((resolve, reject) => {
            server.once('error', reject)
            server.listen(0, '127.0.0.1', resolve)
        })
        port = (server.address() as AddressInfo).port
        OAuthClient.initialize(
            {} as any,
            { info: () => {}, warn: () => {} } as any,
            { window: { showDocument: sinon.stub() } } as any
        )
        // The checked connection to the MCP server reaches a public address
        sinon.stub(OAuthClient as any, 'checkedServerAddress').resolves('93.184.216.34')
    })

    afterEach(async () => {
        sinon.restore()
        await new Promise<void>(resolve => {
            server.close(() => resolve())
            server.closeAllConnections()
        })
    })

    function discover(url: string, rs: URL): Promise<any> {
        return (OAuthClient as any).discoveryFetch(url, rs, 'authorization server')
    }

    /** Records each address that the lookup of a request connection hands to the connection */
    function recordConnectAddresses(): string[] {
        const handed: string[] = []
        const connectLookup = (OAuthClient as any).connectLookup.bind(OAuthClient)
        sinon.stub(OAuthClient as any, 'connectLookup').callsFake((rs: unknown, label: unknown) => {
            const lookup = connectLookup(rs, label)
            return (hostname: string, options: object, callback: (...args: any[]) => void) =>
                lookup(hostname, options, (error: Error | null, address: any, family?: number) => {
                    if (!error) {
                        handed.push(...(typeof address === 'string' ? [address] : address.map((a: any) => a.address)))
                    }
                    callback(error, address, family)
                })
        })
        return handed
    }

    it('connects to the address that the lookup of its own connection checked', async () => {
        const lookup = resolveAs({ 'auth.example.test': [['127.0.0.1']] })
        const handed = recordConnectAddresses()
        answer = res => res.writeHead(200, { 'x-two': ['a', 'b'], 'set-cookie': ['c=1', 'd=2'] }).end('{"ok":true}')

        const response = await discover(`http://auth.example.test:${port}/meta`, loopbackServer)

        assert.equal(response.ok, true)
        assert.equal(response.status, 200)
        assert.equal(response.headers.get('X-Two'), 'a, b')
        // Node keeps repeated set-cookie headers as a list; get() joins it as fetch does
        assert.equal(response.headers.get('set-cookie'), 'c=1, d=2')
        assert.equal(response.headers.get('x-missing'), null)
        assert.deepEqual(await response.json(), { ok: true })
        assert.deepEqual(requests, [`auth.example.test:${port}/meta`])
        assert.deepEqual(handed, ['127.0.0.1'])
        // Once for the check before the request, once for the connection
        assert.equal(lookup.withArgs('auth.example.test').callCount, 2)
    })

    for (const [later, scope] of [
        ['127.0.0.1', 'loopback'],
        ['10.0.0.1', 'private'],
        ['169.254.169.254', 'link-local or reserved'],
    ]) {
        it(`does not connect when the connection resolves a public host name to ${later} for a public MCP server`, async () => {
            resolveAs({ 'mcp.example.com': [['93.184.216.34']], 'auth.example.test': [['93.184.216.35'], [later]] })
            const handed = recordConnectAddresses()

            await assert.rejects(
                discover(`http://auth.example.test:${port}/meta`, publicServer),
                new RegExp(`^Error: OAuth: authorization server is on a ${scope} address`)
            )
            assert.deepEqual(handed, [])
        })
    }

    it('does not send the refresh token when the connection resolves the token endpoint to a loopback address for a public MCP server', async () => {
        resolveAs({ 'mcp.example.com': [['93.184.216.34']], 'auth.example.test': [['93.184.216.35'], ['127.0.0.1']] })
        const handed = recordConnectAddresses()

        await assert.rejects(
            (OAuthClient as any).refreshGrant(
                {
                    authorization_endpoint: 'https://auth.example.test/authorize',
                    token_endpoint: `https://auth.example.test:${port}/token`,
                },
                { client_id: 'cid', client_secret: 'secret', redirect_uri: 'http://localhost:1/cb' },
                publicServer,
                'refresh-token'
            ),
            /OAuth: token endpoint is on a loopback address/
        )
        assert.deepEqual(handed, [])
    })

    it('checks the connection of a redirect target', async () => {
        resolveAs({ 'start.example.test': [['127.0.0.1']], 'hop.example.test': [['127.0.0.1'], ['169.254.169.254']] })
        answer = res => res.writeHead(302, { location: `https://hop.example.test:${port}/next` }).end()

        await assert.rejects(
            discover(`http://start.example.test:${port}/meta`, loopbackServer),
            /OAuth: authorization server is on a link-local or reserved address/
        )
        assert.deepEqual(requests, [`start.example.test:${port}/meta`])
    })

    it('names the label and the error code when the connection to each address of a host name fails', async () => {
        // The port of a server that this test closes, so that connections to it are refused
        const unused = net.createServer()
        await new Promise<void>(resolve => unused.listen(0, '127.0.0.1', resolve))
        const closedPort = (unused.address() as AddressInfo).port
        await new Promise<void>(resolve => unused.close(() => resolve()))
        resolveAs({ 'closed.example.test': [['127.0.0.1', '::1']] })

        await assert.rejects(
            discover(`http://closed.example.test:${closedPort}/meta`, loopbackServer),
            (error: Error) => {
                // The error of Node for the two connections, which has an empty message
                assert.ok(error.cause instanceof AggregateError)
                assert.equal(error.cause.message, '')
                assert.equal(error.cause.errors.length, 2)
                // Its code is the code of its first error: ECONNREFUSED, or ETIMEDOUT where a refused connection takes
                // longer than Node's attempt timeout for each address (250 ms by default), as on Windows
                const code = (error.cause as NodeJS.ErrnoException).code
                assert.ok(code === 'ECONNREFUSED' || code === 'ETIMEDOUT', `code ${code}`)
                assert.equal(error.message, `OAuth: could not connect to the authorization server (${code})`)
                return true
            }
        )
    })

    it('fails to read a body that ends before its length', async () => {
        resolveAs({})
        answer = res => {
            res.writeHead(200, { 'content-length': '100' })
            res.write('{"partial"')
            setImmediate(() => res.socket?.destroy())
        }

        const response = await discover(`http://127.0.0.1:${port}/meta`, loopbackServer)
        // Node fails the response with an 'aborted' error
        await assert.rejects(response.text(), /^Error: aborted$/)
    })

    it('fails a read of a response that is cancelled before its body is complete', async () => {
        resolveAs({})
        answer = res => {
            res.writeHead(200, { 'content-length': '100' })
            res.write('{"partial"')
        }

        const response = await discover(`http://127.0.0.1:${port}/meta`, loopbackServer)
        const text = response.text()
        await response.body.cancel()

        await assert.rejects(text, /^Error: OAuth: the response ended before its body was complete$/)
    })

    it('sends the default headers and the headers of the caller', async () => {
        let headers: http.IncomingHttpHeaders | undefined
        server.removeAllListeners('request')
        server.on('request', (req: http.IncomingMessage, res: http.ServerResponse) => {
            headers = req.headers
            req.resume()
            res.writeHead(404).end()
        })

        // Discovery of the protected resource metadata sends MCP-Protocol-Version
        await (OAuthClient as any).discoverProtectedResourceMetadata(new URL(`http://127.0.0.1:${port}/`))

        assert.equal(headers?.['accept'], '*/*')
        assert.equal(headers?.['accept-encoding'], 'identity')
        assert.equal(headers?.['user-agent'], 'node')
        assert.equal(headers?.['mcp-protocol-version'], '2025-03-26')
        assert.equal(headers?.['host'], `127.0.0.1:${port}`)
    })

    it('sends the length and the headers of a request body', async () => {
        let received: { headers: http.IncomingHttpHeaders; body: string } | undefined
        server.removeAllListeners('request')
        server.on('request', (req: http.IncomingMessage, res: http.ServerResponse) => {
            const chunks: Buffer[] = []
            req.on('data', chunk => chunks.push(chunk))
            req.on('end', () => {
                received = { headers: req.headers, body: Buffer.concat(chunks).toString() }
                res.writeHead(201, { 'content-type': 'application/json' }).end('{"client_id":"cid"}')
            })
        })

        const resp = await (OAuthClient as any).json(
            `http://127.0.0.1:${port}/register`,
            loopbackServer,
            'registration endpoint',
            { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"client_name":"kiro"}' }
        )

        assert.deepEqual(resp, { client_id: 'cid' })
        assert.equal(received?.headers['content-type'], 'application/json')
        assert.equal(received?.headers['content-length'], '22')
        assert.equal(received?.headers['accept-encoding'], 'identity')
        assert.equal(received?.body, '{"client_name":"kiro"}')
    })

    it('rejects a URL that is not HTTP or HTTPS', async () => {
        await assert.rejects(
            (OAuthClient as any).fetchCompat(
                'ftp://auth.example.com/',
                { redirect: 'error' },
                publicServer,
                'metadata'
            ),
            /OAuth: metadata must use HTTP or HTTPS/
        )
    })

    for (const url of [
        'https://alice:s3cret@auth.example.com/token',
        'https://:s3cret@auth.example.com/token',
        'http://alice@127.0.0.1:3000/token',
    ]) {
        it(`refuses ${url} with a TypeError before it connects`, async () => {
            const notSent = () => {
                const request = new EventEmitter() as any
                request.end = () => setImmediate(() => request.emit('error', new Error('not sent')))
                return request
            }
            const httpsRequest = sinon.stub(https, 'request').callsFake(notSent as any)
            const httpRequest = sinon.stub(http, 'request').callsFake(notSent as any)
            const lookup = resolveAs({ 'auth.example.com': [['93.184.216.34']] })

            await assert.rejects(
                (OAuthClient as any).fetchCompat(
                    url,
                    { method: 'POST', redirect: 'error' },
                    publicServer,
                    'token endpoint'
                ),
                (error: unknown) =>
                    error instanceof TypeError &&
                    error.message ===
                        'OAuth: the token endpoint URL includes a user name or password, which the client does not send'
            )
            sinon.assert.notCalled(httpsRequest)
            sinon.assert.notCalled(httpRequest)
            sinon.assert.notCalled(lookup)
        })
    }

    it('leaves the TLS server name and certificate check of the URL host to Node defaults', async () => {
        let captured: { url: URL; options: https.RequestOptions } | undefined
        sinon.stub(https, 'request').callsFake(((url: URL, options: https.RequestOptions) => {
            captured = { url, options }
            const request = new EventEmitter() as any
            request.end = () => setImmediate(() => request.emit('error', new Error('not sent')))
            return request
        }) as any)

        await assert.rejects(
            (OAuthClient as any).fetchCompat(
                'https://auth.example.com/token',
                { method: 'POST', redirect: 'error' },
                publicServer,
                'token endpoint'
            ),
            /not sent/
        )
        assert.equal(captured?.url.hostname, 'auth.example.com')
        // The request sets only these options, so TLS uses the host name of the URL and Node's default checks
        assert.deepEqual(Object.keys(captured?.options ?? {}).sort(), [
            'agent',
            'headers',
            'lookup',
            'method',
            'timeout',
        ])
        assert.equal(typeof captured?.options.lookup, 'function')
        assert.equal(captured?.options.agent, false)
        for (const name of ['servername', 'host', 'checkServerIdentity', 'ca', 'rejectUnauthorized'] as const) {
            assert.equal(captured?.options[name], undefined, name)
        }
        // The default headers only: Node would take the TLS server name from a host header
        assert.deepEqual(captured?.options.headers, {
            accept: '*/*',
            'accept-encoding': 'identity',
            'user-agent': 'node',
        })
    })

    describe('connectLookup()', () => {
        function lookup(hostname: string, rs: URL, all: boolean, family?: number | string): Promise<unknown[]> {
            return new Promise((resolve, reject) =>
                (OAuthClient as any).connectLookup(rs, 'endpoint')(
                    hostname,
                    { all, family },
                    (error: Error | null, address: unknown, family?: number) =>
                        error ? reject(error) : resolve(all ? [address] : [address, family])
                )
            )
        }

        it('passes every address of a public host name to the connection', async () => {
            resolveAs({
                'mcp.example.com': [['93.184.216.34']],
                'auth.example.com': [['93.184.216.35', '2606:4700::1111']],
            })

            assert.deepEqual(await lookup('auth.example.com', publicServer, true), [
                [
                    { address: '93.184.216.35', family: 4 },
                    { address: '2606:4700::1111', family: 6 },
                ],
            ])
            assert.deepEqual(await lookup('auth.example.com', publicServer, false), ['93.184.216.35', 4])
        })

        for (const [family, expected] of [
            [4, { address: '93.184.216.35', family: 4 }],
            ['IPv4', { address: '93.184.216.35', family: 4 }],
            [6, { address: '2606:4700::1111', family: 6 }],
            ['IPv6', { address: '2606:4700::1111', family: 6 }],
        ] as const) {
            it(`passes only the addresses of family ${family} to the connection`, async () => {
                resolveAs({
                    'mcp.example.com': [['93.184.216.34']],
                    'auth.example.com': [['93.184.216.35', '2606:4700::1111']],
                })

                assert.deepEqual(await lookup('auth.example.com', publicServer, true, family), [[expected]])
                assert.deepEqual(await lookup('auth.example.com', publicServer, false, family), [
                    expected.address,
                    expected.family,
                ])
            })
        }

        it('passes every address when the family is 0', async () => {
            resolveAs({ 'auth.example.com': [['93.184.216.35', '2606:4700::1111']] })

            assert.deepEqual(await lookup('auth.example.com', publicServer, true, 0), [
                [
                    { address: '93.184.216.35', family: 4 },
                    { address: '2606:4700::1111', family: 6 },
                ],
            ])
        })

        it('fails when the host name has no address of the family', async () => {
            resolveAs({ 'auth.example.com': [['93.184.216.35']] })

            await assert.rejects(lookup('auth.example.com', publicServer, true, 6), /ENOTFOUND auth\.example\.com/)
        })

        it('checks the addresses of every family, also when the connection uses one', async () => {
            resolveAs({ 'auth.example.com': [['127.0.0.1', '2606:4700::1111']] })

            await assert.rejects(
                lookup('auth.example.com', publicServer, true, 6),
                /^Error: OAuth: endpoint is on a loopback address/
            )
        })

        it('does not check the host name of the MCP server against the scope of the MCP server', async () => {
            resolveAs({ 'mcp.example.com': [['127.0.0.1']] })

            assert.deepEqual(await lookup('mcp.example.com', publicServer, false), ['127.0.0.1', 4])
        })

        for (const addresses of [['169.254.169.254'], ['93.184.216.34', '169.254.169.254'], ['0.0.0.0']]) {
            it(`refuses the host name of the MCP server when it resolves to ${addresses.join(', ')}`, async () => {
                resolveAs({ 'mcp.example.com': [addresses] })

                await assert.rejects(
                    lookup('mcp.example.com', publicServer, true),
                    /^Error: OAuth: endpoint is on a link-local or reserved address, which the client does not connect to$/
                )
            })
        }

        for (const [host, whose] of [
            ['auth.example.com', 'another host name'],
            ['mcp.example.com', 'the host name of the MCP server'],
        ]) {
            it(`fails, and passes no address to the connection, when ${whose} resolves to a public address and a text that is not an IP address`, async () => {
                resolveAs({ [host]: [['93.184.216.35', 'not-an-ip-address']] })
                const callback = sinon.spy()

                await new Promise<void>(resolve =>
                    (OAuthClient as any).connectLookup(publicServer, 'endpoint')(
                        host,
                        { all: true },
                        (...args: unknown[]) => {
                            callback(...args)
                            resolve()
                        }
                    )
                )

                sinon.assert.calledOnce(callback)
                const [error, address] = callback.firstCall.args
                assert.match(String(error), /^Error: OAuth: endpoint is on a link-local or reserved address, which /)
                assert.equal(address, '')
            })
        }

        for (const [host, addresses] of [
            ['app.localhost', ['93.184.216.34']],
            ['app.localhost', ['127.0.0.1', '10.0.0.1']],
            ['localhost', ['10.0.0.1']],
            ['localhost', ['::1', '2606:4700::1111']],
            ['localhost..', ['93.184.216.34']],
        ] as const) {
            it(`refuses the localhost name ${host} of the MCP server when it resolves to ${addresses.join(', ')}`, async () => {
                resolveAs({ [host]: [[...addresses]] })

                await assert.rejects(
                    lookup(host, new URL(`http://${host}:3000/mcp`), true),
                    /^Error: OAuth: endpoint has a localhost name with an address that is not loopback, which the client does not connect to$/
                )
            })
        }

        for (const [host, addresses] of [
            ['app.localhost', ['127.0.0.1']],
            ['app.localhost', ['::1']],
            ['localhost', ['127.0.0.1', '::1']],
        ] as const) {
            it(`passes the localhost name ${host} of the MCP server when it resolves to ${addresses.join(', ')}`, async () => {
                resolveAs({ [host]: [[...addresses]] })
                const expected = addresses.map(address => ({ address, family: address.includes(':') ? 6 : 4 }))

                assert.deepEqual(await lookup(host, new URL(`http://${host}:3000/mcp`), true), [expected])
            })
        }

        it('passes the error of a host name that does not resolve', async () => {
            // Not the ENOTFOUND error that connectLookup makes for a name with no address
            const dnsError = Object.assign(new Error('getaddrinfo EAI_AGAIN unknown.example.com'), {
                code: 'EAI_AGAIN',
            })
            sinon.stub(OAuthClient as any, 'lookupHost').rejects(dnsError)

            await assert.rejects(lookup('unknown.example.com', publicServer, true), (error: unknown) => {
                assert.equal(error, dnsError)
                return true
            })
        })

        it('fails when the host name resolves to no address', async () => {
            resolveAs({ 'mcp.example.com': [[]] })

            await assert.rejects(lookup('mcp.example.com', publicServer, false), /ENOTFOUND mcp\.example\.com/)
        })
    })
})

describe('OAuthClient scope of the MCP server', function () {
    this.timeout(10_000)

    const redirectUri = 'http://localhost:12345/oauth/callback'
    let listener: net.Server
    let port: number
    let connections: number
    let showDocument: sinon.SinonStub
    let sockets: net.Socket[]
    let info: sinon.SinonSpy

    /** The log lines about the scope of the MCP server */
    function scopeLogLines(): string[] {
        return info
            .getCalls()
            .map(call => String(call.args[0]))
            .filter(line => line.startsWith('OAuth: the MCP server at '))
    }

    beforeEach(async () => {
        connections = 0
        sockets = []
        info = sinon.spy()
        // A plain TCP server, so a TLS handshake with it fails
        listener = net.createServer(socket => {
            connections++
            sockets.push(socket)
            socket.on('error', () => {})
            socket.end('HTTP/1.1 400 Bad Request\r\n\r\n')
        })
        await new Promise<void>((resolve, reject) => {
            listener.once('error', reject)
            listener.listen(0, '127.0.0.1', resolve)
        })
        port = (listener.address() as AddressInfo).port
        showDocument = sinon.stub().rejects(new Error('BROWSER_LAUNCHED'))
        OAuthClient.initialize({} as any, { info, warn: () => {} } as any, { window: { showDocument } } as any)
    })

    afterEach(async () => {
        sinon.restore()
        sockets.forEach(socket => socket.destroy())
        await new Promise<void>(resolve => listener.close(() => resolve()))
    })

    function serverScope(url: string): Promise<string> {
        return (OAuthClient as any).serverScope(new URL(url))
    }

    describe('for a host name that resolves to a public address first and to 127.0.0.1 afterwards', () => {
        let rs: URL
        let fetch: sinon.SinonStub

        beforeEach(async () => {
            rs = new URL(`https://mcp.example.test:${port}/mcp`)
            resolveAs({ 'mcp.example.test': [['93.184.216.34'], ['127.0.0.1']] })
            // The connection of the MCP client resolved the host name first
            await (OAuthClient as any).lookupHost('mcp.example.test')
            fetch = sinon.stub(OAuthClient as any, 'fetchCompat')
        })

        it('does not send the refresh token to a loopback token endpoint', async () => {
            await assert.rejects(
                (OAuthClient as any).refreshGrant(
                    {
                        authorization_endpoint: 'https://auth.example.test/authorize',
                        token_endpoint: 'http://127.0.0.1:9/token',
                    },
                    { client_id: 'cid', redirect_uri: redirectUri },
                    rs,
                    'refresh-token'
                ),
                /^Error: OAuth: token endpoint is on a loopback address/
            )
            sinon.assert.notCalled(fetch)
            // The scope came from a TLS connection to 127.0.0.1, which failed
            assert.equal(connections, 1)
        })

        it('does not start a sign-in with a loopback token endpoint', async () => {
            await assert.rejects(
                (OAuthClient as any).pkceGrant(
                    {
                        authorization_endpoint: 'https://auth.example.test/authorize',
                        token_endpoint: 'http://127.0.0.1:9/token',
                    },
                    { client_id: 'cid', redirect_uri: redirectUri },
                    rs,
                    ['openid'],
                    redirectUri,
                    new EventEmitter()
                ),
                /^Error: OAuth: token endpoint is on a loopback address/
            )
            sinon.assert.notCalled(fetch)
            sinon.assert.notCalled(showDocument)
            assert.equal(connections, 1)
        })

        it('does not follow a discovery redirect to a loopback address', async () => {
            fetch.resolves({ ok: false, status: 302, headers: { get: () => 'http://127.0.0.1:9/' } })

            await assert.rejects(
                (OAuthClient as any).discoveryFetch(`http://mcp.example.test:${port}/meta`, rs, 'resource metadata'),
                /^Error: OAuth: resource metadata is on a loopback address/
            )
            sinon.assert.calledOnce(fetch)
            assert.equal(connections, 1)
        })
    })

    it('counts a host name as public when the TLS handshake fails', async () => {
        resolveAs({ 'mcp.example.test': [['127.0.0.1']] })

        assert.equal(await serverScope(`https://mcp.example.test:${port}/mcp`), 'public')
        assert.equal(connections, 1)
        assert.deepEqual(scopeLogLines(), [
            `OAuth: the MCP server at https://mcp.example.test:${port} counts as public, from a failed or timed-out TLS check`,
        ])
    })

    it('counts a host name as public when its self-signed certificate fails the check, with NODE_TLS_REJECT_UNAUTHORIZED=0', async () => {
        const tlsServer = tls.createServer(selfSignedCertificate('other.example.test'), socket => socket.end())
        let tlsConnections = 0
        tlsServer.on('connection', (socket: net.Socket) => {
            tlsConnections++
            socket.on('error', () => {})
        })
        await new Promise<void>(resolve => tlsServer.listen(0, '127.0.0.1', resolve))
        const before = process.env.NODE_TLS_REJECT_UNAUTHORIZED
        process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0'
        try {
            resolveAs({ 'mcp.example.test': [['127.0.0.1']] })
            const tlsPort = (tlsServer.address() as AddressInfo).port

            assert.equal(await serverScope(`https://mcp.example.test:${tlsPort}/mcp`), 'public')
            assert.equal(tlsConnections, 1)
            assert.equal(connections, 0)
            assert.deepEqual(scopeLogLines(), [
                `OAuth: the MCP server at https://mcp.example.test:${tlsPort} counts as public, from a failed or timed-out TLS check`,
            ])
        } finally {
            if (before === undefined) {
                delete process.env.NODE_TLS_REJECT_UNAUTHORIZED
            } else {
                process.env.NODE_TLS_REJECT_UNAUTHORIZED = before
            }
            await new Promise<void>(resolve => tlsServer.close(() => resolve()))
        }
    })

    it('counts a host name as public when one of its addresses is blocked, without a connection', async () => {
        // Without the refusal, the connection would reach the listener on 127.0.0.1
        resolveAs({ 'mcp.example.test': [['127.0.0.1', '169.254.169.254']] })
        const connect = sinon.spy(tls, 'connect')

        assert.equal(await serverScope(`https://mcp.example.test:${port}/mcp`), 'public')
        sinon.assert.calledOnce(connect)
        assert.equal(connections, 0)
    })

    const inUrl = 'from an address or localhost name in its URL'
    for (const [url, scope, logLine] of [
        [
            'http://127.0.0.1:3000/mcp',
            'loopback',
            `the MCP server at http://127.0.0.1:3000 counts as loopback, ${inUrl}`,
        ],
        [
            'https://localhost:3000/mcp',
            'loopback',
            `the MCP server at https://localhost:3000 counts as loopback, ${inUrl}`,
        ],
        [
            'http://app.localhost:3000/mcp',
            'loopback',
            `the MCP server at http://app.localhost:3000 counts as loopback, ${inUrl}`,
        ],
        [
            'http://localhost..:3000/mcp',
            'loopback',
            `the MCP server at http://localhost..:3000 counts as loopback, ${inUrl}`,
        ],
        ['https://[::1]:3000/mcp', 'loopback', `the MCP server at https://[::1]:3000 counts as loopback, ${inUrl}`],
        ['https://10.9.9.9/mcp', 'private', `the MCP server at https://10.9.9.9 counts as private, ${inUrl}`],
        ['https://93.184.216.34/mcp', 'public', `the MCP server at https://93.184.216.34 counts as public, ${inUrl}`],
        [
            'https://169.254.1.1/mcp',
            'public',
            `the MCP server at https://169.254.1.1 counts as public, ${inUrl}, which is link-local or reserved`,
        ],
        // A host name over http has no checked connection
        [
            'http://mcp.example.test/mcp',
            'public',
            'the MCP server at http://mcp.example.test counts as public, from a host name over HTTP, which has no checked TLS connection',
        ],
        // The log line has the origin of the URL only
        [
            'http://alice:s3cret@mcp.example.test/mcp?api_key=k123',
            'public',
            'the MCP server at http://mcp.example.test counts as public, from a host name over HTTP, which has no checked TLS connection',
        ],
    ]) {
        it(`gives ${url} the scope ${scope} without a connection, and logs why`, async () => {
            const lookup = resolveAs({ 'mcp.example.test': [['127.0.0.1']] })
            const connect = sinon.spy(OAuthClient as any, 'checkedServerAddress')

            assert.equal(await serverScope(url), scope)
            sinon.assert.notCalled(connect)
            sinon.assert.notCalled(lookup)
            assert.deepEqual(scopeLogLines(), [`OAuth: ${logLine}`])
        })
    }

    for (const [address, scope, source] of [
        ['10.0.0.2', 'private', 'from the address of its checked TLS connection'],
        ['127.0.0.1', 'loopback', 'from the address of its checked TLS connection'],
        ['93.184.216.34', 'public', 'from the address of its checked TLS connection'],
        [
            '169.254.169.254',
            'public',
            'from the address of its checked TLS connection, which is link-local or reserved',
        ],
        [undefined, 'public', 'from a failed or timed-out TLS check'],
    ] as const) {
        it(`gives a host name whose checked connection reached ${address ?? 'nothing'} the scope ${scope}`, async () => {
            const connect = sinon.stub(OAuthClient as any, 'checkedServerAddress').resolves(address)
            const rs = new URL('https://alice:s3cret@mcp.corp.example.test/mcp?api_key=k123')

            assert.equal(await (OAuthClient as any).serverScope(rs), scope)
            sinon.assert.calledOnceWithExactly(connect, rs)
            assert.deepEqual(scopeLogLines(), [
                `OAuth: the MCP server at https://mcp.corp.example.test counts as ${scope}, ${source}`,
            ])
        })
    }

    it('lets a host name whose checked connection reached a private address use private targets', async () => {
        sinon.stub(OAuthClient as any, 'checkedServerAddress').resolves('10.0.0.2')
        resolveAs({ 'sso.corp.example.test': [['10.0.0.3']] })
        const rs = new URL('https://mcp.corp.example.test/mcp')

        await (OAuthClient as any).assertAllowedTarget(
            new URL('https://sso.corp.example.test/token'),
            rs,
            'token endpoint'
        )
        await assert.rejects(
            (OAuthClient as any).assertAllowedTarget(new URL('http://127.0.0.1:9/token'), rs, 'token endpoint'),
            /^Error: OAuth: token endpoint is on a loopback address/
        )
    })

    describe('checkedServerAddress()', () => {
        let socket: EventEmitter & { remoteAddress?: string; destroy: sinon.SinonStub }
        let options: tls.ConnectionOptions | undefined

        /** Replaces tls.connect: the socket runs the lookup (with `all`, in the list form), then emits `event` */
        function connectWith(
            event: 'secureConnect' | 'error',
            remoteAddress?: (handed: string) => string,
            all = false
        ) {
            socket = Object.assign(new EventEmitter(), { destroy: sinon.stub() })
            sinon.stub(tls, 'connect').callsFake(((o: tls.ConnectionOptions) => {
                options = o
                o.lookup!(String(o.host), { all }, (error: Error | null, address: unknown) => {
                    if (!error) {
                        socket.remoteAddress = remoteAddress ? remoteAddress(String(address)) : String(address)
                    }
                    setImmediate(() => socket.emit(event, error ?? new Error('handshake failed')))
                })
                return socket
            }) as any)
        }

        it('returns the address that the checked connection reached', async () => {
            resolveAs({ 'mcp.example.test': [['10.0.0.2']] })
            connectWith('secureConnect')

            const address = await (OAuthClient as any).checkedServerAddress(new URL('https://mcp.example.test/mcp'))

            assert.equal(address, '10.0.0.2')
            assert.equal(options?.host, 'mcp.example.test')
            assert.equal(options?.port, 443)
            assert.equal(options?.servername, 'mcp.example.test')
            // The certificate check is on, whatever NODE_TLS_REJECT_UNAUTHORIZED says
            assert.equal(options?.rejectUnauthorized, true)
            sinon.assert.calledOnce(socket.destroy)
        })

        it('connects to the port of the MCP server URL and sends its host name without a final dot', async () => {
            resolveAs({ 'mcp.example.test.': [['10.0.0.2']] })
            connectWith('secureConnect')

            await (OAuthClient as any).checkedServerAddress(new URL('https://mcp.example.test.:8443/mcp'))

            assert.equal(options?.host, 'mcp.example.test.')
            assert.equal(options?.port, 8443)
            assert.equal(options?.servername, 'mcp.example.test')
        })

        it('returns an address that its lookup handed to the socket in a list of addresses', async () => {
            resolveAs({ 'mcp.example.test': [['10.0.0.2', '10.0.0.3']] })
            connectWith('secureConnect', () => '10.0.0.3', true)

            assert.equal(
                await (OAuthClient as any).checkedServerAddress(new URL('https://mcp.example.test/mcp')),
                '10.0.0.3'
            )
        })

        it('returns nothing for an address that its lookup did not hand to the socket', async () => {
            resolveAs({ 'mcp.example.test': [['10.0.0.2']] })
            connectWith('secureConnect', () => '127.0.0.1')

            assert.equal(
                await (OAuthClient as any).checkedServerAddress(new URL('https://mcp.example.test/mcp')),
                undefined
            )
        })

        it('returns nothing when the connection fails', async () => {
            resolveAs({ 'mcp.example.test': [['10.0.0.2']] })
            connectWith('error')

            assert.equal(
                await (OAuthClient as any).checkedServerAddress(new URL('https://mcp.example.test/mcp')),
                undefined
            )
            sinon.assert.calledOnce(socket.destroy)
        })
    })

    /** Stubs a sign-in that discovers endpoints on `host`, up to the browser launch; returns the rank check stub */
    function stubSignIn(host: string): sinon.SinonStub {
        const connect = sinon.stub(OAuthClient as any, 'checkedServerAddress').resolves('10.0.0.2')
        const callback = Object.assign(new EventEmitter(), {
            close: (done: () => void) => done(),
        })
        sinon.stub(OAuthClient as any, 'read').resolves(undefined)
        sinon.stub(OAuthClient as any, 'buildCallbackServer').resolves({ server: callback, redirectUri })
        sinon.stub(OAuthClient as any, 'discoverAS').resolves({
            authorization_endpoint: `https://${host}/authorize`,
            token_endpoint: `https://${host}/token`,
            registration_endpoint: `https://${host}/register`,
        })
        sinon
            .stub(OAuthClient as any, 'fetchCompat')
            .resolves({ ok: true, status: 201, json: async () => ({ client_id: 'cid' }) })
        return connect
    }

    it('finds and logs the scope of the MCP server at most once in each getValidAccessToken call', async () => {
        // The registration endpoint, the token endpoint and the authorization endpoint are private targets
        const connect = stubSignIn('10.0.0.5')
        const rs = new URL('https://mcp.corp.example.test/mcp')
        const logLine =
            'OAuth: the MCP server at https://mcp.corp.example.test counts as private, from the address of its checked TLS connection'

        await assert.rejects(OAuthClient.getValidAccessToken(rs, { interactive: true }), /BROWSER_LAUNCHED/)
        sinon.assert.calledOnce(connect)
        sinon.assert.calledOnce(showDocument)
        assert.deepEqual(scopeLogLines(), [logLine])

        await assert.rejects(OAuthClient.getValidAccessToken(rs, { interactive: true }), /BROWSER_LAUNCHED/)
        sinon.assert.calledTwice(connect)
        assert.deepEqual(scopeLogLines(), [logLine, logLine])
    })

    it('neither finds nor logs the scope of the MCP server in a call whose targets are all public', async () => {
        const connect = stubSignIn('93.184.216.34')

        await assert.rejects(
            OAuthClient.getValidAccessToken(new URL('https://mcp.corp.example.test/mcp'), { interactive: true }),
            /BROWSER_LAUNCHED/
        )
        sinon.assert.calledOnce(showDocument)
        sinon.assert.notCalled(connect)
        assert.deepEqual(scopeLogLines(), [])
    })
})

describe('OAuthClient connect timeout', function () {
    this.timeout(10_000)

    const rs = new URL('http://localhost:3000/mcp')
    let listener: net.Server
    let port: number
    let sockets: net.Socket[]
    let connected: Promise<net.Socket>
    let clock: sinon.SinonFakeTimers

    beforeEach(async () => {
        sockets = []
        let onConnection: (socket: net.Socket) => void
        connected = new Promise(resolve => (onConnection = resolve))
        // Accepts connections and never answers. It reads and drops what the client sends, so that it sees the close.
        listener = net.createServer(socket => {
            sockets.push(socket)
            socket.on('error', () => {})
            socket.resume()
            onConnection(socket)
        })
        await new Promise<void>((resolve, reject) => {
            listener.once('error', reject)
            listener.listen(0, '127.0.0.1', resolve)
        })
        port = (listener.address() as AddressInfo).port
        OAuthClient.initialize({} as any, { info: () => {}, warn: () => {} } as any, {} as any)
        clock = sinon.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    })

    /** Whether a promise is still pending after the callbacks that are already queued have run */
    async function isPending(promise: Promise<unknown>): Promise<boolean> {
        let settled = false
        promise.then(
            () => (settled = true),
            () => (settled = true)
        )
        await new Promise(resolve => setImmediate(resolve))
        return !settled
    }

    afterEach(async () => {
        clock.restore()
        sinon.restore()
        sockets.forEach(socket => socket.destroy())
        await new Promise<void>(resolve => listener.close(() => resolve()))
    })

    function closed(socket: net.Socket): Promise<void> {
        return new Promise(resolve => (socket.destroyed ? resolve() : socket.once('close', () => resolve())))
    }

    it('fails an HTTPS request whose TLS handshake does not complete in 10 seconds', async () => {
        const request = (OAuthClient as any).fetchCompat(
            `https://127.0.0.1:${port}/token`,
            { method: 'POST', redirect: 'error' },
            rs,
            'token endpoint'
        )
        const socket = await connected

        clock.tick(9_999)
        assert.equal(await isPending(request), true)
        clock.tick(1)

        await assert.rejects(request, /^Error: OAuth: could not connect to the token endpoint in time$/)
        await closed(socket)
    })

    it('does not time out a request after its connection completes', async () => {
        const answered = new Promise<http.ServerResponse>(resolve => {
            listener.removeAllListeners('connection')
            const server = http.createServer((req, res) => {
                req.resume()
                resolve(res)
            })
            listener.on('connection', socket => {
                sockets.push(socket)
                server.emit('connection', socket)
            })
        })
        const request = (OAuthClient as any).fetchCompat(
            `http://127.0.0.1:${port}/meta`,
            { redirect: 'manual' },
            rs,
            'resource metadata'
        )
        const res = await answered

        clock.tick(10_000)
        res.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}')

        const response = await request
        assert.equal(response.status, 200)
        assert.deepEqual(await response.json(), { ok: true })
    })

    it('returns no address when the checked connection to the MCP server does not complete in 10 seconds', async () => {
        resolveAs({ 'mcp.example.test': [['127.0.0.1']] })

        const address = (OAuthClient as any).checkedServerAddress(new URL(`https://mcp.example.test:${port}/mcp`))
        const socket = await connected
        clock.tick(9_999)
        assert.equal(await isPending(address), true)
        clock.tick(1)

        assert.equal(await address, undefined)
        await closed(socket)
    })
})

describe('OAuthClient response bodies', function () {
    this.timeout(10_000)

    let server: http.Server
    let port: number
    let rs: URL
    let answer: (req: http.IncomingMessage, res: http.ServerResponse) => void
    let sockets: net.Socket[]

    beforeEach(async () => {
        sockets = []
        server = http.createServer((req, res) => {
            req.resume()
            answer(req, res)
        })
        server.on('connection', socket => sockets.push(socket))
        await new Promise<void>((resolve, reject) => {
            server.once('error', reject)
            server.listen(0, '127.0.0.1', resolve)
        })
        port = (server.address() as AddressInfo).port
        rs = new URL(`http://127.0.0.1:${port}/mcp`)
        OAuthClient.initialize({} as any, { info: () => {}, warn: () => {} } as any, {} as any)
    })

    afterEach(async () => {
        sinon.restore()
        await new Promise<void>(resolve => {
            server.close(() => resolve())
            server.closeAllConnections()
        })
    })

    function get(path = '/meta'): Promise<any> {
        return (OAuthClient as any).fetchCompat(
            `http://127.0.0.1:${port}${path}`,
            { redirect: 'manual' },
            rs,
            'metadata'
        )
    }

    function closed(socket: net.Socket): Promise<void> {
        return new Promise(resolve => (socket.destroyed ? resolve() : socket.once('close', () => resolve())))
    }

    const encoders: [string, (data: Buffer) => Buffer][] = [
        ['gzip', zlib.gzipSync],
        ['x-gzip', zlib.gzipSync],
        ['deflate', zlib.deflateSync],
        ['br', zlib.brotliCompressSync],
    ]
    for (const [encoding, encode] of encoders) {
        it(`decodes a ${encoding} body that the server sends although the request asks for identity`, async () => {
            let accepted: string | undefined
            answer = (req, res) => {
                accepted = req.headers['accept-encoding']
                res.writeHead(200, { 'content-type': 'application/json', 'content-encoding': encoding })
                res.end(encode(Buffer.from('{"issuer":"https://auth.example.com"}')))
            }

            const response = await get()

            assert.equal(accepted, 'identity')
            assert.deepEqual(await response.json(), { issuer: 'https://auth.example.com' })
        })
    }

    it('rejects a body with a content encoding that it cannot decode', async () => {
        answer = (_req, res) => res.writeHead(200, { 'content-encoding': 'compress' }).end('data')

        const response = await get()

        await assert.rejects(
            response.text(),
            /^Error: OAuth: the response has the content encoding compress, which is not supported$/
        )
    })

    it('rejects a gzip body that cannot be decoded and closes the connection', async () => {
        answer = (_req, res) => {
            res.writeHead(200, { 'content-encoding': 'gzip' })
            // Not gzip data, and the body never ends
            res.write('{"issuer":"https://auth.example.com"}')
        }

        const response = await get()

        await assert.rejects(response.json(), /^Error: OAuth: the gzip response body could not be decoded$/)
        await closed(sockets[0])
    })

    it('reads a body of exactly 1 MiB', async () => {
        answer = (_req, res) => res.writeHead(200).end(Buffer.alloc(1024 * 1024, 'a'))

        const response = await get()

        assert.equal((await response.text()).length, 1024 * 1024)
    })

    it('rejects a body larger than 1 MiB and closes the connection', async () => {
        answer = (_req, res) => {
            res.writeHead(200)
            // More than the limit, and the body never ends
            for (let i = 0; i < 20; i++) {
                res.write(Buffer.alloc(64 * 1024, 'a'))
            }
        }

        const response = await get()

        await assert.rejects(response.text(), /^Error: OAuth: the response body is larger than 1 MiB$/)
        await closed(sockets[0])
    })

    it('limits the decoded size of a compressed body', async () => {
        const compressed = zlib.gzipSync(Buffer.alloc(2 * 1024 * 1024))
        answer = (_req, res) => res.writeHead(200, { 'content-encoding': 'gzip' }).end(compressed)

        const response = await get()

        assert.ok(compressed.length < 1024 * 1024)
        await assert.rejects(response.text(), /^Error: OAuth: the response body is larger than 1 MiB$/)
        await closed(sockets[0])
    })

    it('limits the response text in the error message of a failed JSON request to 300 characters', async () => {
        answer = (_req, res) => res.writeHead(500).end('x'.repeat(1000))

        await assert.rejects(
            (OAuthClient as any).json(`http://127.0.0.1:${port}/register`, rs, 'registration endpoint', {
                method: 'POST',
            }),
            (error: Error) =>
                error.message === `HTTP 500@http://127.0.0.1:${port} (registration endpoint) — ${'x'.repeat(300)}`
        )
    })

    it('releases the connection of a protected resource metadata response that is not OK', async () => {
        // Each answer is a 404 whose body never ends
        answer = (_req, res) => {
            res.writeHead(404)
            res.write('not found')
        }

        const prm = await (OAuthClient as any).discoverProtectedResourceMetadata(rs)

        assert.equal(prm, undefined)
        // The path-aware URL and the root URL
        assert.equal(sockets.length, 2)
        await Promise.all(sockets.map(closed))
    })

    it('logs a failed request for authorization server metadata without the response text', async () => {
        const info = sinon.spy()
        OAuthClient.initialize({} as any, { info, warn: () => {} } as any, {} as any)
        const requested: string[] = []
        // A 404 page that names the request path, which keeps the path of the authorization server URL
        answer = (req, res) => {
            requested.push(String(req.url))
            res.writeHead(404).end(`Cannot GET ${req.url}`)
        }

        const meta = await (OAuthClient as any).discoverAuthorizationServerMetadata(
            new URL(`http://127.0.0.1:${port}/mcp/SECRET`),
            rs
        )

        assert.equal(meta, undefined)
        assert.deepEqual(requested, [
            '/.well-known/oauth-authorization-server/mcp/SECRET',
            '/.well-known/openid-configuration/mcp/SECRET',
            '/mcp/SECRET/.well-known/openid-configuration',
        ])
        const origin = `http://127.0.0.1:${port}`
        assert.deepEqual(
            info.getCalls().map(call => call.args[0]),
            Array(3).fill(
                `OAuth: ignoring the authorization server metadata at ${origin} — HTTP 404@${origin} (authorization server)`
            )
        )
    })

    it('logs protected resource metadata that is not JSON without the response text', async () => {
        const info = sinon.spy()
        OAuthClient.initialize({} as any, { info, warn: () => {} } as any, {} as any)
        // A short text, which the message of the JSON parse error holds in full on Node 20 and later
        answer = (_req, res) => res.writeHead(200).end('Cannot GET /SECRET')

        const prm = await (OAuthClient as any).discoverProtectedResourceMetadata(rs)

        assert.equal(prm, undefined)
        const origin = `http://127.0.0.1:${port}`
        assert.deepEqual(
            info.getCalls().map(call => call.args[0]),
            ['path-aware', 'root'].map(
                kind => `OAuth: ignoring the ${kind} resource metadata at ${origin} — the response is not valid JSON`
            )
        )
    })

    it('releases the connection of the HEAD response that discovery reads the headers of', async () => {
        let head: net.Socket | undefined
        answer = (req, res) => {
            if (req.method === 'HEAD') {
                // The headers arrive, and the response never ends
                head = req.socket
                res.writeHead(401, { 'www-authenticate': 'Bearer' })
                res.flushHeaders()
            } else {
                res.writeHead(404).end()
            }
        }

        const meta = await (OAuthClient as any).discoverAS(rs)

        assert.equal(meta.token_endpoint, `http://127.0.0.1:${port}/mcp/access_token`)
        assert.ok(head)
        await closed(head)
    })
})

describe('OAuthClient sign-in for an MCP server URL with a user name and password', function () {
    this.timeout(10_000)

    let server: http.Server
    let received: string[]
    let info: sinon.SinonSpy
    let showDocument: sinon.SinonStub

    beforeEach(async () => {
        received = []
        server = http.createServer((req, res) => {
            received.push(`${req.method} ${req.url} ${req.headers.authorization ?? 'no authorization'}`)
            req.resume()
            const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
            if (req.method === 'HEAD' && req.url === '/mcp') {
                res.writeHead(401, { 'www-authenticate': 'Bearer resource_metadata="/prm"' }).end()
            } else if (req.url === '/.well-known/oauth-authorization-server') {
                res.writeHead(200, { 'content-type': 'application/json' }).end(
                    JSON.stringify({
                        issuer: origin,
                        authorization_endpoint: `${origin}/authorize`,
                        token_endpoint: `${origin}/token`,
                        registration_endpoint: `${origin}/register`,
                    })
                )
            } else if (req.method === 'POST' && req.url === '/register') {
                res.writeHead(201, { 'content-type': 'application/json' }).end('{"client_id":"cid"}')
            } else {
                res.writeHead(404).end()
            }
        })
        await new Promise<void>((resolve, reject) => {
            server.once('error', reject)
            server.listen(0, '127.0.0.1', resolve)
        })
        info = sinon.spy()
        showDocument = sinon.stub().rejects(new Error('BROWSER_LAUNCHED'))
        OAuthClient.initialize({} as any, { info, warn: () => {} } as any, { window: { showDocument } } as any)
        const callback = Object.assign(new EventEmitter(), { close: (done: () => void) => done() })
        sinon.stub(OAuthClient as any, 'read').resolves(undefined)
        sinon.stub(OAuthClient as any, 'write').resolves()
        sinon.stub(OAuthClient as any, 'buildCallbackServer').resolves({
            server: callback,
            redirectUri: 'http://localhost:12345/oauth/callback',
        })
    })

    afterEach(async () => {
        sinon.restore()
        await new Promise<void>(resolve => {
            server.close(() => resolve())
            server.closeAllConnections()
        })
    })

    it('skips the HEAD request to the MCP server URL and continues with well-known discovery', async () => {
        const port = (server.address() as AddressInfo).port

        await assert.rejects(
            OAuthClient.getValidAccessToken(new URL(`http://alice:s3cret@127.0.0.1:${port}/mcp`), {
                interactive: true,
            }),
            /BROWSER_LAUNCHED/
        )

        assert.deepEqual(received, [
            'GET /.well-known/oauth-protected-resource/mcp no authorization',
            'GET /.well-known/oauth-protected-resource no authorization',
            'GET /.well-known/oauth-authorization-server no authorization',
            'POST /register no authorization',
        ])
        sinon.assert.calledWith(
            info,
            'OAuth: WWW-Authenticate discovery failed — OAuth: the MCP server URL includes a user name or password, which the client does not send'
        )
        sinon.assert.calledOnce(showDocument)
        const opened = new URL(showDocument.firstCall.args[0].uri)
        assert.equal(opened.origin + opened.pathname, `http://127.0.0.1:${port}/authorize`)
        assert.equal(opened.searchParams.get('resource'), `http://127.0.0.1:${port}/mcp`)
    })
})
