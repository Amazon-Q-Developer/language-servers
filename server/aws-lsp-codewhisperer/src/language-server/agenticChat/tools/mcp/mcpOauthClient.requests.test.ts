/*!
 * Copyright Amazon.com, Inc. or its affiliates.
 * All Rights Reserved. SPDX-License-Identifier: Apache-2.0
 */

import { strict as assert } from 'assert'
import { EventEmitter } from 'events'
import * as http from 'http'
import * as https from 'https'
import { AddressInfo } from 'net'
import * as sinon from 'sinon'
import { OAuthClient } from './mcpOauthClient'

// Exercise fetchCompat itself, with and without a global fetch: requests must stop at the original endpoint.
for (const implementation of ['native', 'fallback'] as const) {
    describe(`OAuthClient token requests (${implementation === 'native' ? 'with' : 'without'} global fetch)`, function () {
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
            if (implementation === 'fallback') {
                sinon.stub(globalThis, 'fetch').value(undefined)
            } else {
                assert.equal(typeof globalThis.fetch, 'function', 'native fetch requires Node 18 or later')
            }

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

        it('opens a loopback HTTP authorization endpoint in the external browser', async () => {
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
                        await assert.rejects(exchange(grant, authMethod))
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
                        assert.equal(
                            authorization,
                            `Basic ${Buffer.from('test-client:test-secret').toString('base64')}`
                        )
                        assert.equal(body.has('client_secret'), false)
                    } else {
                        assert.equal(authorization, undefined)
                        assert.equal(body.get('client_id'), 'test-client')
                        assert.equal(
                            body.get('client_secret'),
                            authMethod === 'client_secret_post' ? 'test-secret' : null
                        )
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
    })
}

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
    })

    afterEach(async () => {
        sinon.restore()
        await new Promise<void>(resolve => {
            server.close(() => resolve())
            server.closeAllConnections()
        })
    })

    /** Resolves each host name to its next list of addresses; the last list repeats */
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

    function discover(url: string, rs: URL): Promise<any> {
        return (OAuthClient as any).discoveryFetch(url, rs, 'authorization server')
    }

    it('connects to the address that the lookup of its own connection checked', async () => {
        const lookup = resolveAs({ 'auth.example.test': [['127.0.0.1']] })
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
        // Once for the check before the request, once for the connection
        assert.equal(lookup.withArgs('auth.example.test').callCount, 2)
    })

    for (const [later, scope] of [
        ['127.0.0.1', 'loopback'],
        ['10.0.0.1', 'private'],
        ['169.254.169.254', 'link-local or reserved'],
    ]) {
        it(`does not connect when the connection resolves a public host name to ${later}`, async () => {
            resolveAs({ 'mcp.example.com': [['93.184.216.34']], 'auth.example.test': [['93.184.216.35'], [later]] })

            await assert.rejects(
                discover(`http://auth.example.test:${port}/meta`, publicServer),
                new RegExp(`^Error: OAuth: authorization server is on a ${scope} address`)
            )
            assert.deepEqual(requests, [])
        })
    }

    it('does not send the refresh token when the connection resolves the token endpoint to a loopback address', async () => {
        resolveAs({ 'mcp.example.com': [['93.184.216.34']], 'auth.example.test': [['93.184.216.35'], ['127.0.0.1']] })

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
        assert.deepEqual(requests, [])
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

    it('fails to read a body that ends before its length', async () => {
        resolveAs({})
        answer = res => {
            res.writeHead(200, { 'content-length': '100' })
            res.write('{"partial"')
            setImmediate(() => res.socket?.destroy())
        }

        const response = await discover(`http://127.0.0.1:${port}/meta`, loopbackServer)
        await assert.rejects(response.text())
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

    it('checks the TLS certificate against the host name of the URL', async () => {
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
        // Without servername or host options, TLS uses the host name of the URL; only the lookup is replaced
        assert.equal(captured?.options.servername, undefined)
        assert.equal(captured?.options.host, undefined)
        assert.equal(typeof captured?.options.lookup, 'function')
        assert.equal(captured?.options.agent, false)
    })

    describe('connectLookup()', () => {
        function lookup(hostname: string, rs: URL, all: boolean): Promise<unknown[]> {
            return new Promise((resolve, reject) =>
                (OAuthClient as any).connectLookup(rs, 'endpoint')(
                    hostname,
                    { all },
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

        it('does not check the host name of the MCP server', async () => {
            resolveAs({ 'mcp.example.com': [['127.0.0.1']] })

            assert.deepEqual(await lookup('mcp.example.com', publicServer, false), ['127.0.0.1', 4])
        })

        it('passes the error of a host name that does not resolve', async () => {
            resolveAs({})

            await assert.rejects(lookup('unknown.example.com', publicServer, true), /ENOTFOUND unknown\.example\.com/)
        })

        it('fails when the host name resolves to no address', async () => {
            resolveAs({ 'mcp.example.com': [[]] })

            await assert.rejects(lookup('mcp.example.com', publicServer, false), /ENOTFOUND mcp\.example\.com/)
        })
    })
})
