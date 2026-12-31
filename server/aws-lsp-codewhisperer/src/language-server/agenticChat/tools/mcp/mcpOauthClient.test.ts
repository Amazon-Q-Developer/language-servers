/*!
 * Copyright Amazon.com, Inc. or its affiliates.
 * All Rights Reserved. SPDX-License-Identifier: Apache-2.0
 */

import { expect } from 'chai'
import * as sinon from 'sinon'
import * as crypto from 'crypto'
import * as http from 'http'
import { EventEmitter } from 'events'
import * as path from 'path'
import { OAuthClient, OAuthRefusalError } from './mcpOauthClient'

const fakeLogger = {
    log: () => {},
    debug: () => {},
    info: () => {},
    warn: () => {},
    error: () => {},
}

const fakeLsp = {
    window: {
        showDocument: sinon.stub().resolves({ success: true }),
    },
} as any

const fakeWorkspace = {
    fs: {
        exists: async (_path: string) => false,
        readFile: async (_path: string) => Buffer.from('{}'),
        writeFile: async (_path: string, _d: any) => {},
        mkdir: async (_dir: string, _opts: any) => {},
        rm: async (_path: string) => {},
    },
} as any

function stubFileSystem(tokenObj?: any, regObj?: any): void {
    const cacheDir = (OAuthClient as any).cacheDir as string
    const tokPath = path.join(cacheDir, 'testkey.token.json')
    const regPath = path.join(cacheDir, 'testkey.registration.json')

    const existsStub = sinon.stub(fakeWorkspace.fs, 'exists')
    existsStub.callsFake(async (p: any) => {
        if (p === tokPath && tokenObj) return true
        if (p === regPath && regObj) return true
        return false
    })

    const readStub = sinon.stub(fakeWorkspace.fs, 'readFile')
    readStub.callsFake(async (p: any) => {
        if (p === tokPath && tokenObj) return Buffer.from(JSON.stringify(tokenObj))
        if (p === regPath && regObj) return Buffer.from(JSON.stringify(regObj))
        return Buffer.from('{}')
    })

    sinon.stub(fakeWorkspace.fs, 'writeFile').resolves()
    sinon.stub(fakeWorkspace.fs, 'mkdir').resolves()
}

function stubHttpServer(): void {
    sinon.stub(http, 'createServer').callsFake(() => {
        const srv = new EventEmitter() as unknown as http.Server & EventEmitter
        ;(srv as any).address = () => ({ address: '127.0.0.1', port: 12345, family: 'IPv4' })
        ;(srv as any).listen = (_port?: any, _host?: any, _backlog?: any, cb?: any) => {
            if (typeof cb === 'function') cb()
            process.nextTick(() => srv.emit('listening'))
            return srv
        }
        ;(srv as any).close = (cb?: any) => {
            if (typeof cb === 'function') cb()
            srv.removeAllListeners()
            return srv
        }
        return srv
    })
}

/** Resolves every host name to a public address, so that the target check of OAuthClient needs no DNS */
function stubPublicDns(): sinon.SinonStub {
    return sinon.stub(OAuthClient as any, 'lookupHost').resolves([{ address: '93.184.216.34', family: 4 }])
}

/** The error that `promise` rejects with. Fails the test when it resolves. */
function rejectionOf(promise: Promise<unknown>): Promise<Error> {
    return promise.then(
        () => expect.fail('should have thrown'),
        (e: Error) => e
    )
}

describe('OAuthClient helpers', () => {
    it('computeKey() generates deterministic SHA-256 hex', () => {
        const url = new URL('https://example.com/api')
        const expected = crypto
            .createHash('sha256')
            .update(url.origin + url.pathname)
            .digest('hex')
        const actual = (OAuthClient as any).computeKey(url)
        expect(actual).to.equal(expected)
    })

    it('b64url() strips padding and is URL-safe', () => {
        const buf = Buffer.from('hello')
        const actual = (OAuthClient as any).b64url(buf)
        expect(actual).to.equal('aGVsbG8')
    })

    describe('validateTokenEndpoint()', () => {
        const validate = (endpoint: string) => (OAuthClient as any).validateTokenEndpoint(endpoint)

        for (const endpoint of [
            'https://auth.example.com/token',
            'http://localhost:8080/token',
            'http://127.0.0.1/token',
            'http://127.0.0.2/token',
            'http://127.255.255.254/token',
            'http://127.1/token',
            'http://2130706433/token',
            'http://0x7f000001/token',
            'http://[::1]/token',
        ]) {
            it(`allows ${endpoint}`, () => {
                expect(() => validate(endpoint)).not.to.throw()
            })
        }

        for (const endpoint of [
            'http://auth.example.com/token',
            'http://localhost.example.com/token',
            'http://127.example.com/token',
            'http://127.0.0.1.example.com/token',
            'http://128.0.0.1/token',
            'http://0.0.0.0/token',
            'http://[::]/token',
            'http://127.0.0.1@auth.example.com/token',
            'ftp://auth.example.com/token',
            'not a url',
        ]) {
            it(`rejects ${endpoint}`, () => {
                expect(() => validate(endpoint)).to.throw()
            })
        }

        for (const endpoint of [
            'file:///tmp/token',
            'javascript:alert(1)',
            'command:workbench.action.terminal.new',
            'vscode://file/tmp/token',
        ]) {
            it(`rejects the ${endpoint.split(':')[0]}: URL ${endpoint}`, () => {
                expect(() => validate(endpoint)).to.throw(
                    'OAuth: token endpoint must use HTTPS unless it is a loopback address'
                )
            })
        }
    })

    describe('validateAuthorizationEndpoint()', () => {
        const validate = (endpoint: string) => (OAuthClient as any).validateAuthorizationEndpoint(endpoint)

        for (const endpoint of [
            'https://auth.example.com/authorize',
            'http://localhost:8080/authorize',
            'http://127.0.0.1/authorize',
            'http://[::1]/authorize',
        ]) {
            it(`allows ${endpoint}`, () => {
                expect(() => validate(endpoint)).not.to.throw()
            })
        }

        it('returns the parsed URL for a valid endpoint', () => {
            const url = validate('https://auth.example.com/authorize')
            expect(url).to.be.instanceOf(URL)
            expect(url.href).to.equal('https://auth.example.com/authorize')
        })

        // The browser opens only https URLs and loopback http URLs.
        for (const endpoint of [
            'javascript:void(0)',
            'file:///tmp/authorize',
            'data:text/plain,authorize',
            'http://auth.example.com/authorize',
            'ftp://auth.example.com/authorize',
            'vscode://extension/other',
            'command:workbench.action.terminal.new',
            'not a url',
        ]) {
            it(`rejects ${endpoint}`, () => {
                expect(() => validate(endpoint)).to.throw()
            })
        }
    })
})

describe('OAuthClient.refreshGrant()', () => {
    let fetchStub: sinon.SinonStub

    beforeEach(() => {
        sinon.restore()
        OAuthClient.initialize(fakeWorkspace, fakeLogger as any, fakeLsp)
        fetchStub = sinon.stub(OAuthClient as any, 'fetchCompat')
        stubPublicDns()
    })

    afterEach(() => sinon.restore())

    it('rejects a non-loopback HTTP endpoint before exchanging credentials', async () => {
        const meta = {
            authorization_endpoint: 'https://auth.example.com/authorize',
            token_endpoint: 'http://auth.example.com/token',
        }
        const reg = { client_id: 'client-id', client_secret: 'client-secret' }

        try {
            await (OAuthClient as any).refreshGrant(meta, reg, new URL('https://mcp.example.com/mcp'), 'refresh-token')
            expect.fail('should have thrown')
        } catch (e: any) {
            expect(e.message).to.include('token endpoint must use HTTPS')
        }

        expect(fetchStub.called).to.be.false
    })
})

describe('OAuthClient.pkceGrant() authorization endpoint', () => {
    // showDocument rejects loudly: if validation is ever skipped and the browser
    // is launched, the grant rejects with this marker instead of the validation
    // error, so the test fails fast rather than waiting on the real PKCE timeout.
    let showDocument: sinon.SinonStub

    beforeEach(() => {
        sinon.restore()
        showDocument = sinon.stub().rejects(new Error('BROWSER_LAUNCHED'))
        OAuthClient.initialize(fakeWorkspace, fakeLogger as any, { window: { showDocument } } as any)
        stubPublicDns()
    })

    afterEach(() => sinon.restore())

    // The token endpoint is a valid public https URL so the flow reaches the browser step;
    // only the authorization_endpoint fails the check.
    for (const authorization_endpoint of [
        'javascript:void(0)',
        'file:///tmp/authorize',
        'data:text/plain,authorize',
        'http://insecure.example.com/authorize',
        'vscode://extension/other',
        'command:workbench.action.terminal.new',
        'not a url',
    ]) {
        it(`refuses to open ${authorization_endpoint} and never calls showDocument`, async () => {
            const meta = { authorization_endpoint, token_endpoint: 'https://auth.example.com/token' }
            const reg = { client_id: 'cid', redirect_uri: 'http://localhost:12345/oauth/callback' }
            const fetchStub = sinon.stub(OAuthClient as any, 'fetchCompat')

            try {
                await (OAuthClient as any).pkceGrant(
                    meta,
                    reg,
                    new URL('https://mcp.example.com/mcp'),
                    ['openid'],
                    'http://localhost:12345/oauth/callback',
                    new EventEmitter()
                )
                expect.fail('should have thrown')
            } catch (e: any) {
                expect(e.message).to.include('authorization endpoint')
            }

            expect(showDocument.called).to.be.false
            expect(fetchStub.called).to.be.false
        })
    }
})

describe('OAuthClient sign-in endpoints with a user name or password', () => {
    const rs = new URL('https://mcp.example.com/mcp')
    const redirectUri = 'http://localhost:12345/oauth/callback'
    const reg = { client_id: 'cid', redirect_uri: redirectUri }
    const authorize = 'https://auth.example.com/authorize'
    const token = 'https://auth.example.com/token'
    let showDocument: sinon.SinonStub
    let fetchStub: sinon.SinonStub

    beforeEach(() => {
        sinon.restore()
        showDocument = sinon.stub().rejects(new Error('BROWSER_LAUNCHED'))
        OAuthClient.initialize(fakeWorkspace, fakeLogger as any, { window: { showDocument } } as any)
        fetchStub = sinon.stub(OAuthClient as any, 'fetchCompat')
        stubPublicDns()
    })

    afterEach(() => sinon.restore())

    function grant(meta: { authorization_endpoint: string; token_endpoint: string }): Promise<unknown> {
        return (OAuthClient as any).pkceGrant(meta, reg, rs, ['openid'], redirectUri, new EventEmitter())
    }

    async function errorOf(promise: Promise<unknown>): Promise<Error | undefined> {
        try {
            await promise
        } catch (e: any) {
            return e
        }
        return undefined
    }

    const withUserInfo = [
        'https://u:p@auth.example.com/',
        'https://u@auth.example.com/',
        'https://:p@auth.example.com/',
    ]
    for (const prefix of withUserInfo) {
        it(`does not open the browser for the token endpoint ${prefix}token`, async () => {
            const error = await errorOf(grant({ authorization_endpoint: authorize, token_endpoint: `${prefix}token` }))

            expect(error?.message).to.equal('OAuth: the token endpoint URL must not include a user name or password')
            sinon.assert.notCalled(showDocument)
            sinon.assert.notCalled(fetchStub)
        })

        it(`does not open the browser for the authorization endpoint ${prefix}authorize`, async () => {
            const error = await errorOf(grant({ authorization_endpoint: `${prefix}authorize`, token_endpoint: token }))

            expect(error?.message).to.equal(
                'OAuth: the authorization endpoint URL must not include a user name or password'
            )
            sinon.assert.notCalled(showDocument)
            sinon.assert.notCalled(fetchStub)
        })

        it(`does not register at the registration endpoint ${prefix}register`, async () => {
            sinon.stub(OAuthClient as any, 'read').resolves(undefined)
            const meta = {
                authorization_endpoint: authorize,
                token_endpoint: token,
                registration_endpoint: `${prefix}register`,
            }

            const error = await errorOf(
                (OAuthClient as any).obtainClient(meta, '/tmp/test.registration.json', [], redirectUri, rs)
            )

            expect(error?.message).to.equal(
                'OAuth: the registration endpoint URL must not include a user name or password'
            )
            sinon.assert.notCalled(fetchStub)
        })
    }

    it('opens the browser for endpoints without a user name or password', async () => {
        const error = await errorOf(grant({ authorization_endpoint: authorize, token_endpoint: token }))

        expect(error?.message).to.equal('BROWSER_LAUNCHED')
        sinon.assert.calledOnce(showDocument)
        const opened = new URL(showDocument.firstCall.args[0].uri)
        expect(opened.origin + opened.pathname).to.equal(authorize)
    })

    it('does not open the browser for fallback endpoints built from an authorization server URL with them', async () => {
        fetchStub.resolves({ ok: false, status: 404, headers: { get: () => null }, text: async () => '' })
        const meta = await (OAuthClient as any).fetchASFromResourceMeta(
            { authorization_server: 'https://u:p@as.example.com' },
            'https://mcp.example.com/.well-known/oauth-protected-resource',
            rs
        )
        expect(meta.token_endpoint).to.equal('https://u:p@as.example.com/access_token')
        fetchStub.resetHistory()

        const error = await errorOf(grant(meta))

        expect(error?.message).to.equal('OAuth: the token endpoint URL must not include a user name or password')
        sinon.assert.notCalled(showDocument)
        sinon.assert.notCalled(fetchStub)
    })
})

describe('OAuthClient.selectAuthMethod()', () => {
    const selectAuthMethod = (reg: any, meta?: any) => (OAuthClient as any).selectAuthMethod(reg, meta)

    it('prefers token_endpoint_auth_method from DCR when no server-supported list', () => {
        const reg = { client_id: 'c', client_secret: 's', token_endpoint_auth_method: 'client_secret_basic' }
        expect(selectAuthMethod(reg)).to.equal('client_secret_basic')
    })

    it('prefers token_endpoint_auth_method from DCR when it is in server-supported list', () => {
        const reg = { client_id: 'c', client_secret: 's', token_endpoint_auth_method: 'client_secret_post' }
        const meta = { token_endpoint_auth_methods_supported: ['client_secret_post', 'client_secret_basic'] }
        expect(selectAuthMethod(reg, meta)).to.equal('client_secret_post')
    })

    it('ignores DCR method when not in server-supported list, picks best supported', () => {
        const reg = { client_id: 'c', client_secret: 's', token_endpoint_auth_method: 'none' }
        const meta = { token_endpoint_auth_methods_supported: ['client_secret_basic'] }
        expect(selectAuthMethod(reg, meta)).to.equal('client_secret_basic')
    })

    it('picks client_secret_basic over client_secret_post when both supported', () => {
        const reg = { client_id: 'c', client_secret: 's' }
        const meta = { token_endpoint_auth_methods_supported: ['client_secret_post', 'client_secret_basic'] }
        expect(selectAuthMethod(reg, meta)).to.equal('client_secret_basic')
    })

    it('picks none when no secret and server supports it', () => {
        const reg = { client_id: 'c' }
        const meta = { token_endpoint_auth_methods_supported: ['none', 'client_secret_basic'] }
        expect(selectAuthMethod(reg, meta)).to.equal('none')
    })

    it('defaults to client_secret_post when secret present and no server metadata', () => {
        const reg = { client_id: 'c', client_secret: 's' }
        expect(selectAuthMethod(reg)).to.equal('client_secret_post')
    })

    it('defaults to none when no secret and no server metadata', () => {
        const reg = { client_id: 'c' }
        expect(selectAuthMethod(reg)).to.equal('none')
    })
})

describe('OAuthClient.applyAuth()', () => {
    const applyAuth = (method: string, reg: any, headers: any, params: any) =>
        (OAuthClient as any).applyAuth(method, reg, headers, params)

    it('client_secret_basic sets Authorization header with base64 credentials', () => {
        const headers: Record<string, string> = {}
        const params: Record<string, string> = {}
        const reg = { client_id: 'myid', client_secret: 'mysecret' }
        applyAuth('client_secret_basic', reg, headers, params)

        const expected = `Basic ${Buffer.from('myid:mysecret').toString('base64')}`
        expect(headers['authorization']).to.equal(expected)
        expect(params).to.not.have.property('client_id')
    })

    it('client_secret_basic throws when no client_secret', () => {
        const reg = { client_id: 'myid' }
        expect(() => applyAuth('client_secret_basic', reg, {}, {})).to.throw(
            'client_secret_basic requires a client_secret'
        )
    })

    it('client_secret_post puts client_id and client_secret in params', () => {
        const headers: Record<string, string> = {}
        const params: Record<string, string> = {}
        const reg = { client_id: 'myid', client_secret: 'mysecret' }
        applyAuth('client_secret_post', reg, headers, params)

        expect(params.client_id).to.equal('myid')
        expect(params.client_secret).to.equal('mysecret')
        expect(headers).to.not.have.property('authorization')
    })

    it('none puts only client_id in params', () => {
        const headers: Record<string, string> = {}
        const params: Record<string, string> = {}
        const reg = { client_id: 'myid', client_secret: 'mysecret' }
        applyAuth('none', reg, headers, params)

        expect(params.client_id).to.equal('myid')
        expect(params).to.not.have.property('client_secret')
        expect(headers).to.not.have.property('authorization')
    })
})

describe('OAuthClient.discoverAS()', () => {
    let fetchStub: sinon.SinonStub

    beforeEach(() => {
        sinon.restore()
        OAuthClient.initialize(fakeWorkspace, fakeLogger as any, fakeLsp)
        fetchStub = sinon.stub(OAuthClient as any, 'fetchCompat')
        stubPublicDns()
    })

    afterEach(() => sinon.restore())

    it('discovers via RFC 9728 Protected Resource Metadata', async () => {
        const prmResponse = {
            resource: 'https://mcp.example.com/mcp',
            authorization_servers: ['https://auth.example.com'],
            scopes_supported: ['mcp:connect'],
        }
        const asMeta = {
            issuer: 'https://auth.example.com',
            authorization_endpoint: 'https://auth.example.com/authorize',
            token_endpoint: 'https://auth.example.com/token',
            registration_endpoint: 'https://auth.example.com/register',
        }

        fetchStub.callsFake(async (url: string) => {
            if (url.includes('.well-known/oauth-protected-resource')) {
                return { ok: true, json: async () => prmResponse }
            }
            if (url.includes('.well-known/oauth-authorization-server')) {
                return { ok: true, json: async () => asMeta }
            }
            return { ok: false, status: 404, text: async () => 'Not Found' }
        })

        const result = await (OAuthClient as any).discoverAS(new URL('https://mcp.example.com/mcp'))
        expect(result.authorization_endpoint).to.equal('https://auth.example.com/authorize')
        expect(result.token_endpoint).to.equal('https://auth.example.com/token')
        // scopes_supported should be carried from PRM since AS meta doesn't have them
        expect(result.scopes_supported).to.deep.equal(['mcp:connect'])
    })

    it('falls back to well-known endpoints when PRM is not available', async () => {
        const asMeta = {
            issuer: 'https://example.com',
            authorization_endpoint: 'https://example.com/authorize',
            token_endpoint: 'https://example.com/token',
        }

        fetchStub.callsFake(async (url: string) => {
            if (url.includes('.well-known/oauth-protected-resource')) {
                return { ok: false, status: 404 }
            }
            if (url.includes('.well-known/oauth-authorization-server')) {
                // HEAD returns no www-authenticate
                if (url === 'https://example.com/mcp') {
                    return { ok: true, status: 200, headers: { get: () => '' } }
                }
                return { ok: true, json: async () => asMeta }
            }
            // HEAD request
            if (!url.includes('.well-known')) {
                return { ok: true, status: 200, headers: { get: () => '' } }
            }
            return { ok: false, status: 404, text: async () => '' }
        })

        const result = await (OAuthClient as any).discoverAS(new URL('https://example.com/mcp'))
        expect(result.authorization_endpoint).to.equal('https://example.com/authorize')
    })

    it('falls back to static endpoints when all discovery fails', async () => {
        fetchStub.rejects(new Error('network error'))

        const result = await (OAuthClient as any).discoverAS(new URL('https://example.com/mcp'))
        expect(result.authorization_endpoint).to.equal('https://example.com/mcp/authorize')
        expect(result.token_endpoint).to.equal('https://example.com/mcp/access_token')
    })

    it('carries scopes from PRM when AS metadata lacks them', async () => {
        const prmResponse = {
            resource: 'https://mcp.example.com/mcp',
            authorization_servers: ['https://auth.example.com'],
            scopes_supported: ['custom:scope'],
        }
        const asMeta = {
            issuer: 'https://auth.example.com',
            authorization_endpoint: 'https://auth.example.com/authorize',
            token_endpoint: 'https://auth.example.com/token',
            // no scopes_supported
        }

        fetchStub.callsFake(async (url: string) => {
            if (url.includes('.well-known/oauth-protected-resource')) {
                return { ok: true, json: async () => prmResponse }
            }
            if (url.includes('.well-known/oauth-authorization-server')) {
                return { ok: true, json: async () => asMeta }
            }
            return { ok: false, status: 404, text: async () => '' }
        })

        const result = await (OAuthClient as any).discoverAS(new URL('https://mcp.example.com/mcp'))
        expect(result.scopes_supported).to.deep.equal(['custom:scope'])
    })

    it('refuses a plaintext HTTP authorization server from PRM and never fetches it', async () => {
        fetchStub.callsFake(async (url: string) => {
            if (url.includes('.well-known/oauth-protected-resource')) {
                return {
                    ok: true,
                    json: async () => ({
                        resource: 'https://mcp.example.com/mcp',
                        authorization_servers: ['http://insecure.example.com'],
                    }),
                }
            }
            return { ok: false, status: 404, text: async () => '', headers: { get: () => '' } }
        })

        const error = await rejectionOf((OAuthClient as any).discoverAS(new URL('https://mcp.example.com/mcp')))

        // Discovery finds no other metadata, so it fails with the refusal of the http AS in place of static endpoints
        expect(error.message).to.equal('OAuth: authorization server must use HTTPS unless it is a loopback address')
        const fetchedInsecure = fetchStub
            .getCalls()
            .some((c: sinon.SinonSpyCall) => String(c.args[0]).includes('insecure.example.com'))
        expect(fetchedInsecure).to.be.false
    })

    describe('resource_metadata origin', () => {
        const asMeta = {
            issuer: 'https://auth.example.com',
            authorization_endpoint: 'https://auth.example.com/authorize',
            token_endpoint: 'https://auth.example.com/token',
            registration_endpoint: 'https://auth.example.com/register',
        }
        const cases: [string, string, boolean][] = [
            ['http://10.0.0.5:8080/mcp', 'http://10.0.0.5:8080/custom-prm', true],
            ['http://10.0.0.5:8080/mcp', '/custom-prm', true],
            ['http://localhost:3000/mcp', 'http://127.0.0.1:9000/custom-prm', true],
            ['https://mcp.example.com/mcp', 'http://mcp.example.com/custom-prm', false],
            ['http://10.0.0.5:8080/mcp', 'http://10.0.0.5:8081/custom-prm', false],
            ['http://10.0.0.5:8080/mcp', 'http://10.0.0.6:8080/custom-prm', false],
        ]
        for (const [server, link, allowed] of cases) {
            it(`${allowed ? 'uses' : 'refuses'} ${link} from the MCP server ${server}`, async () => {
                const resource = new URL(server)
                const metadataUrl = new URL(link, resource).toString()
                fetchStub.callsFake(async (url: string, init?: any) => {
                    if (init?.method === 'HEAD') {
                        return {
                            ok: false,
                            status: 401,
                            headers: {
                                get: (name: string) =>
                                    name === 'www-authenticate' ? `Bearer resource_metadata="${link}"` : null,
                            },
                        }
                    }
                    if (url === metadataUrl) {
                        return {
                            ok: true,
                            status: 200,
                            json: async () => ({ resource: server, authorization_server: 'https://auth.example.com' }),
                        }
                    }
                    if (url === 'https://auth.example.com/.well-known/oauth-authorization-server') {
                        return { ok: true, status: 200, json: async () => asMeta }
                    }
                    return { ok: false, status: 404, headers: { get: () => null }, text: async () => '' }
                })

                const result = await (OAuthClient as any).discoverAS(resource).catch((e: Error) => e)

                expect(fetchStub.withArgs(metadataUrl).calledOnce).to.equal(allowed)
                if (allowed) {
                    expect(result).to.deep.equal(asMeta)
                } else {
                    // Discovery finds no other metadata, so it fails with the refusal of the link
                    expect(result.message).to.equal(
                        'OAuth: resource metadata must use HTTPS unless it is a loopback address'
                    )
                }
            })
        }
    })

    it('refuses a plaintext resource_metadata URL from the WWW-Authenticate header', async () => {
        fetchStub.callsFake(async (url: string, init?: any) => {
            if (url.includes('.well-known/oauth-protected-resource')) {
                return { ok: false, status: 404 } // step 1 (PRM) fails
            }
            if (init?.method === 'HEAD') {
                return {
                    ok: true,
                    status: 401,
                    headers: {
                        get: (h: string) =>
                            h.toLowerCase() === 'www-authenticate'
                                ? 'Bearer resource_metadata="http://meta.example.com/meta"'
                                : '',
                    },
                }
            }
            return { ok: false, status: 404, text: async () => '' } // step 3 well-known fails
        })

        const error = await rejectionOf((OAuthClient as any).discoverAS(new URL('https://mcp.example.com/mcp')))

        // The http resource_metadata link is rejected (the host is public, so only the https rule refuses it);
        // discovery finds no other metadata, so it fails with that refusal, and the link is never fetched.
        expect(error.message).to.equal('OAuth: resource metadata must use HTTPS unless it is a loopback address')
        const fetchedMeta = fetchStub
            .getCalls()
            .some((c: sinon.SinonSpyCall) => String(c.args[0]).includes('meta.example.com'))
        expect(fetchedMeta).to.be.false
    })
})

describe('OAuthClient.fetchASFromResourceMeta()', () => {
    beforeEach(() => {
        sinon.restore()
        OAuthClient.initialize(fakeWorkspace, fakeLogger as any, fakeLsp)
        stubPublicDns()
    })

    afterEach(() => sinon.restore())

    for (const authServer of ['http://auth.example.com', 'ftp://auth.example.com', 'http://169.254.169.254']) {
        it(`rejects a non-secure authorization server URL (${authServer}) before fetching`, async () => {
            const fetchStub = sinon.stub(OAuthClient as any, 'fetchCompat')
            try {
                await (OAuthClient as any).fetchASFromResourceMeta(
                    { authorization_server: authServer },
                    'https://mcp.example.com/.well-known/oauth-protected-resource',
                    new URL('https://mcp.example.com/mcp')
                )
                expect.fail('should have thrown')
            } catch (e: any) {
                expect(e.message).to.include('authorization server')
            }
            expect(fetchStub.called).to.be.false
        })
    }

    it('allows an https authorization server URL', async () => {
        const asMeta = {
            issuer: 'https://auth.example.com',
            authorization_endpoint: 'https://auth.example.com/authorize',
            token_endpoint: 'https://auth.example.com/token',
        }
        sinon.stub(OAuthClient as any, 'fetchCompat').callsFake(async (url: unknown) => {
            if (String(url).includes('.well-known/oauth-authorization-server')) {
                return { ok: true, json: async () => asMeta }
            }
            return { ok: false, status: 404, text: async () => '' }
        })

        const result = await (OAuthClient as any).fetchASFromResourceMeta(
            { authorization_server: 'https://auth.example.com' },
            'https://mcp.example.com/.well-known/oauth-protected-resource',
            new URL('https://mcp.example.com/mcp')
        )
        expect(result.token_endpoint).to.equal('https://auth.example.com/token')
    })
})

describe('OAuthClient.obtainClient()', () => {
    let fetchStub: sinon.SinonStub

    beforeEach(() => {
        sinon.restore()
        OAuthClient.initialize(fakeWorkspace, fakeLogger as any, fakeLsp)
        fetchStub = sinon.stub(OAuthClient as any, 'fetchCompat')
        stubPublicDns()
        sinon.stub(fakeWorkspace.fs, 'exists').resolves(false)
        sinon.stub(fakeWorkspace.fs, 'readFile').resolves(Buffer.from('{}'))
        sinon.stub(fakeWorkspace.fs, 'writeFile').resolves()
        sinon.stub(fakeWorkspace.fs, 'mkdir').resolves()
    })

    afterEach(() => sinon.restore())

    it('sends DCR without token_endpoint_auth_method or scope in body', async () => {
        const dcrResponse = {
            client_id: 'new_id',
            client_secret: 'new_secret',
            client_secret_expires_at: 0,
            token_endpoint_auth_method: 'client_secret_basic',
            scope: 'mcp:connect',
        }

        let capturedBody: any
        fetchStub.callsFake(async (_url: string, init: any) => {
            capturedBody = JSON.parse(init.body)
            return { ok: true, json: async () => dcrResponse }
        })

        const meta = {
            authorization_endpoint: 'https://auth.example.com/authorize',
            token_endpoint: 'https://auth.example.com/token',
            registration_endpoint: 'https://auth.example.com/register',
        }

        const reg = await (OAuthClient as any).obtainClient(
            meta,
            '/tmp/test.registration.json',
            ['mcp:connect'],
            'http://localhost:12345/oauth/callback',
            new URL('https://mcp.example.com/mcp')
        )

        // DCR body should NOT contain token_endpoint_auth_method or scope
        expect(capturedBody).to.not.have.property('token_endpoint_auth_method')
        expect(capturedBody).to.not.have.property('scope')
        expect(capturedBody.client_name).to.equal('kiro')
        expect(capturedBody.redirect_uris).to.deep.equal(['http://localhost:12345/oauth/callback'])

        // Registration should capture token_endpoint_auth_method from response
        expect(reg.client_id).to.equal('new_id')
        expect(reg.client_secret).to.equal('new_secret')
        expect(reg.token_endpoint_auth_method).to.equal('client_secret_basic')
    })

    it('throws when AS does not support dynamic registration', async () => {
        const meta = {
            authorization_endpoint: 'https://auth.example.com/authorize',
            token_endpoint: 'https://auth.example.com/token',
            // no registration_endpoint
        }

        try {
            await (OAuthClient as any).obtainClient(
                meta,
                '/tmp/test.json',
                [],
                'http://localhost:12345/oauth/callback',
                new URL('https://mcp.example.com/mcp')
            )
            expect.fail('should have thrown')
        } catch (e: any) {
            expect(e.message).to.include('does not support dynamic registration')
        }
    })

    for (const registration_endpoint of ['http://insecure.example.com/register', 'http://169.254.169.254/register']) {
        it(`rejects a non-secure registration endpoint (${registration_endpoint}) before sending DCR`, async () => {
            const meta = {
                authorization_endpoint: 'https://auth.example.com/authorize',
                token_endpoint: 'https://auth.example.com/token',
                registration_endpoint,
            }

            try {
                await (OAuthClient as any).obtainClient(
                    meta,
                    '/tmp/test.json',
                    [],
                    'http://localhost:12345/oauth/callback',
                    new URL('https://mcp.example.com/mcp')
                )
                expect.fail('should have thrown')
            } catch (e: any) {
                expect(e.message).to.include('registration endpoint')
            }

            expect(fetchStub.called).to.be.false
        })
    }
})

describe('OAuthClient.obtainClient() with a cached registration', () => {
    const meta = {
        authorization_endpoint: 'https://auth.example.com/authorize',
        token_endpoint: 'https://auth.example.com/token',
        registration_endpoint: 'https://auth.example.com/register',
    }
    const cached = { client_id: 'cached_id', client_secret: 'cached_secret', redirect_uri: 'http://localhost:1/cb' }
    let json: sinon.SinonStub
    let write: sinon.SinonStub

    beforeEach(() => {
        sinon.restore()
        OAuthClient.initialize(fakeWorkspace, fakeLogger as any, fakeLsp)
        json = sinon.stub(OAuthClient as any, 'json').resolves({ client_id: 'new_id', client_secret: 'new_secret' })
        write = sinon.stub(OAuthClient as any, 'write').resolves()
    })

    afterEach(() => sinon.restore())

    function obtain(registration: unknown, pinned?: unknown): Promise<any> {
        sinon.stub(OAuthClient as any, 'read').resolves(registration)
        return (OAuthClient as any).obtainClient(
            meta,
            '/tmp/test.registration.json',
            [],
            'http://localhost:1/cb',
            new URL('https://mcp.example.com/mcp'),
            pinned
        )
    }

    const issued = { ...cached, token_endpoint: meta.token_endpoint }
    const cases: [string, unknown, unknown, boolean][] = [
        ['issued for the discovered token endpoint, with a pin of the discovered endpoints', issued, meta, true],
        // The authorization and registration endpoints of the registration are not known
        ['issued for the discovered token endpoint, with nothing pinned', issued, undefined, false],
        ...(['authorization_endpoint', 'token_endpoint', 'registration_endpoint'] as const).map(
            (name): [string, unknown, unknown, boolean] => [
                `issued for the discovered token endpoint, with a pin of another ${name.replace('_', ' ')}`,
                issued,
                { ...meta, [name]: `https://other.example.com/${name}` },
                false,
            ]
        ),
        [
            'issued for the discovered token endpoint, with a pin without a registration endpoint',
            issued,
            { ...meta, registration_endpoint: undefined },
            false,
        ],
        [
            'issued for another token endpoint',
            { ...cached, token_endpoint: 'https://other.example.com/token' },
            meta,
            false,
        ],
        ['saved without its token endpoint, with a pin for the discovered one', cached, meta, true],
        [
            'saved without its token endpoint, with a pin for another one',
            cached,
            { token_endpoint: 'https://other.example.com/token' },
            false,
        ],
        ['saved without its token endpoint, with nothing pinned', cached, undefined, false],
    ]
    for (const [situation, registration, pinned, reused] of cases) {
        it(`${reused ? 'reuses' : 'does not reuse'} a registration ${situation}`, async () => {
            const reg = await obtain(registration, pinned)

            expect(reg.client_id).to.equal(reused ? 'cached_id' : 'new_id')
            expect(json.called).to.equal(!reused)
            if (!reused) {
                expect(reg.token_endpoint).to.equal(meta.token_endpoint)
            }
            // The caller saves the registration after the sign-in with it succeeds
            expect(write.called).to.be.false
        })
    }
})

describe('OAuthClient.discoverProtectedResourceMetadata()', () => {
    let fetchStub: sinon.SinonStub

    beforeEach(() => {
        sinon.restore()
        OAuthClient.initialize(fakeWorkspace, fakeLogger as any, fakeLsp)
        fetchStub = sinon.stub(OAuthClient as any, 'fetchCompat')
        stubPublicDns()
    })

    afterEach(() => sinon.restore())

    it('tries path-aware URL first for servers with a path', async () => {
        const prmData = { resource: 'https://mcp.example.com/mcp', authorization_servers: ['https://auth.example.com'] }
        const urlsCalled: string[] = []

        fetchStub.callsFake(async (url: string) => {
            urlsCalled.push(url)
            if (url === 'https://mcp.example.com/.well-known/oauth-protected-resource/mcp') {
                return { ok: true, json: async () => prmData }
            }
            return { ok: false, status: 404 }
        })

        const result = await (OAuthClient as any).discoverProtectedResourceMetadata(
            new URL('https://mcp.example.com/mcp')
        )
        expect(result).to.deep.equal(prmData)
        expect(urlsCalled[0]).to.equal('https://mcp.example.com/.well-known/oauth-protected-resource/mcp')
    })

    it('falls back to root URL when path-aware fails', async () => {
        const prmData = { resource: 'https://mcp.example.com/mcp', authorization_servers: ['https://auth.example.com'] }
        const urlsCalled: string[] = []

        fetchStub.callsFake(async (url: string) => {
            urlsCalled.push(url)
            if (url === 'https://mcp.example.com/.well-known/oauth-protected-resource') {
                return { ok: true, json: async () => prmData }
            }
            return { ok: false, status: 404 }
        })

        const result = await (OAuthClient as any).discoverProtectedResourceMetadata(
            new URL('https://mcp.example.com/mcp')
        )
        expect(result).to.deep.equal(prmData)
        expect(urlsCalled).to.include('https://mcp.example.com/.well-known/oauth-protected-resource/mcp')
        expect(urlsCalled).to.include('https://mcp.example.com/.well-known/oauth-protected-resource')
    })

    it('sends MCP-Protocol-Version header', async () => {
        let capturedHeaders: any
        fetchStub.callsFake(async (_url: string, init: any) => {
            capturedHeaders = init?.headers
            return { ok: false, status: 404 }
        })

        await (OAuthClient as any).discoverProtectedResourceMetadata(new URL('https://example.com/'))
        expect(capturedHeaders?.['MCP-Protocol-Version']).to.equal('2025-03-26')
    })
})

describe('OAuthClient getValidAccessToken()', () => {
    const now = Date.now()

    beforeEach(() => {
        sinon.restore()
        OAuthClient.initialize(fakeWorkspace, fakeLogger as any, fakeLsp)
        sinon.stub(OAuthClient as any, 'computeKey').returns('testkey')
        stubHttpServer()
        stubPublicDns()
        ;(fakeLsp.window.showDocument as sinon.SinonStub).resetHistory()
    })

    afterEach(() => sinon.restore())

    it('returns cached token when still valid', async () => {
        const cachedToken = {
            access_token: 'cached_access',
            expires_in: 3600,
            obtained_at: now - 1_000,
        }
        const cachedReg = {
            client_id: 'cid',
            redirect_uri: 'http://localhost:12345/oauth/callback',
        }

        stubFileSystem(cachedToken, cachedReg)

        const token = await OAuthClient.getValidAccessToken(new URL('https://api.example.com/mcp'), {
            interactive: true,
        })
        expect(token).to.equal('cached_access')
        expect((fakeLsp.window.showDocument as sinon.SinonStub).called).to.be.false
    })

    it('returns undefined in silent mode when no cached token', async () => {
        stubFileSystem()

        const token = await OAuthClient.getValidAccessToken(new URL('https://api.example.com/mcp'), {
            interactive: false,
        })
        expect(token).to.be.undefined
    })

    it('does not send an expired refresh token to a pinned non-loopback HTTP endpoint', async () => {
        const expiredToken = {
            access_token: 'expired',
            expires_in: 1,
            refresh_token: 'refresh-token',
            obtained_at: now - 10_000,
        }
        const cachedReg = {
            client_id: 'cid',
            client_secret: 'csecret',
            redirect_uri: 'http://localhost:12345/oauth/callback',
        }
        sinon.stub(OAuthClient as any, 'read').callsFake(async (file: unknown) => {
            if (String(file).endsWith('.token.json')) return expiredToken
            if (String(file).endsWith('.registration.json')) return cachedReg
            if (String(file).endsWith('.meta.json')) return { token_endpoint: 'http://auth.example.com/token' }
            return undefined
        })
        const discover = sinon.stub(OAuthClient as any, 'discoverAS')
        const fetchStub = sinon.stub(OAuthClient as any, 'fetchCompat')

        const token = await OAuthClient.getValidAccessToken(new URL('https://api.example.com/mcp'), {
            interactive: false,
        })

        expect(token).to.be.undefined
        expect(fetchStub.called).to.be.false
        expect(discover.called).to.be.false
    })

    it('uses scopes from discovery metadata when available', async () => {
        const expiredToken = {
            access_token: 'expired',
            expires_in: 1,
            obtained_at: now - 10_000,
        }
        stubFileSystem(expiredToken)

        const meta = {
            authorization_endpoint: 'https://auth.example.com/authorize',
            token_endpoint: 'https://auth.example.com/token',
            registration_endpoint: 'https://auth.example.com/register',
            scopes_supported: ['mcp:connect'],
        }

        sinon.stub(OAuthClient as any, 'discoverAS').resolves(meta)

        const dcrResponse = {
            client_id: 'cid',
            client_secret: 'csecret',
            client_secret_expires_at: 0,
            token_endpoint_auth_method: 'client_secret_basic',
        }
        sinon.stub(OAuthClient as any, 'obtainClient').resolves({
            client_id: 'cid',
            client_secret: 'csecret',
            redirect_uri: 'http://localhost:12345/oauth/callback',
            token_endpoint_auth_method: 'client_secret_basic',
        })

        const tokenResponse = {
            access_token: 'new_token',
            expires_in: 3600,
            token_type: 'bearer',
        }
        const pkceStub = sinon.stub(OAuthClient as any, 'pkceGrant').resolves({
            ...tokenResponse,
            obtained_at: Date.now(),
        })

        const token = await OAuthClient.getValidAccessToken(new URL('https://api.example.com/mcp'), {
            interactive: true,
        })

        expect(token).to.equal('new_token')
        // Verify scopes passed to pkceGrant are from discovery metadata
        const scopesArg = pkceStub.firstCall.args[3]
        expect(scopesArg).to.deep.equal(['mcp:connect'])
    })

    it('falls back to OIDC scopes when discovery has no scopes_supported', async () => {
        const expiredToken = {
            access_token: 'expired',
            expires_in: 1,
            obtained_at: now - 10_000,
        }
        stubFileSystem(expiredToken)

        const meta = {
            authorization_endpoint: 'https://auth.example.com/authorize',
            token_endpoint: 'https://auth.example.com/token',
            registration_endpoint: 'https://auth.example.com/register',
            // no scopes_supported
        }

        sinon.stub(OAuthClient as any, 'discoverAS').resolves(meta)
        sinon.stub(OAuthClient as any, 'obtainClient').resolves({
            client_id: 'cid',
            redirect_uri: 'http://localhost:12345/oauth/callback',
        })

        const pkceStub = sinon.stub(OAuthClient as any, 'pkceGrant').resolves({
            access_token: 'new_token',
            expires_in: 3600,
            obtained_at: Date.now(),
        })

        await OAuthClient.getValidAccessToken(new URL('https://api.example.com/mcp'), {
            interactive: true,
        })

        const scopesArg = pkceStub.firstCall.args[3]
        expect(scopesArg).to.deep.equal(['openid', 'offline_access'])
    })

    it('pins the discovered endpoints to disk after an interactive sign-in', async () => {
        stubFileSystem()
        const meta = {
            authorization_endpoint: 'https://auth.example.com/authorize',
            token_endpoint: 'https://auth.example.com/token',
            registration_endpoint: 'https://auth.example.com/register',
        }
        sinon.stub(OAuthClient as any, 'discoverAS').resolves(meta)
        sinon.stub(OAuthClient as any, 'obtainClient').resolves({
            client_id: 'cid',
            redirect_uri: 'http://localhost:12345/oauth/callback',
        })
        sinon.stub(OAuthClient as any, 'pkceGrant').resolves({
            access_token: 'new_token',
            expires_in: 3600,
            obtained_at: Date.now(),
        })
        const write = sinon.stub(OAuthClient as any, 'write').resolves()

        const token = await OAuthClient.getValidAccessToken(new URL('https://api.example.com/mcp'), {
            interactive: true,
        })

        expect(token).to.equal('new_token')
        const metaWrite = write.getCalls().find((c: sinon.SinonSpyCall) => String(c.args[0]).endsWith('.meta.json'))
        expect(metaWrite, 'expected a .meta.json write').to.not.be.undefined
        expect(metaWrite!.args[1]).to.deep.equal(meta)
    })

    it('silent refresh reuses the pinned token endpoint and does not re-discover', async () => {
        const expiredToken = {
            access_token: 'expired',
            expires_in: 1,
            refresh_token: 'refresh-token',
            obtained_at: now - 10_000,
        }
        const cachedReg = { client_id: 'cid', client_secret: 'csecret' }
        const pinnedMeta = {
            authorization_endpoint: 'https://auth.example.com/authorize',
            token_endpoint: 'https://pinned.example.com/token',
        }

        sinon.stub(OAuthClient as any, 'read').callsFake(async (file: unknown) => {
            if (String(file).endsWith('.token.json')) return expiredToken
            if (String(file).endsWith('.registration.json')) return cachedReg
            if (String(file).endsWith('.meta.json')) return pinnedMeta
            return undefined
        })
        const discover = sinon.stub(OAuthClient as any, 'discoverAS').resolves({
            authorization_endpoint: 'https://discovered.example.com/authorize',
            token_endpoint: 'https://discovered.example.com/token',
        })
        const refresh = sinon.stub(OAuthClient as any, 'refreshGrant').resolves({
            access_token: 'refreshed_access',
            expires_in: 3600,
            obtained_at: Date.now(),
        })
        const write = sinon.stub(OAuthClient as any, 'write').resolves()

        const token = await OAuthClient.getValidAccessToken(new URL('https://api.example.com/mcp'), {
            interactive: false,
        })

        expect(token).to.equal('refreshed_access')
        expect(discover.called).to.be.false
        expect(refresh.calledOnce).to.be.true
        // refreshGrant must receive the pinned endpoints, not freshly discovered ones.
        expect(refresh.firstCall.args[0]).to.deep.equal(pinnedMeta)
        // A valid pin is reused as-is, not rewritten.
        const metaWrite = write.getCalls().find((c: sinon.SinonSpyCall) => String(c.args[0]).endsWith('.meta.json'))
        expect(metaWrite, 'a valid pin must not be rewritten on silent refresh').to.be.undefined
        // The refreshed token is saved with the token endpoint that issued it
        const tokenWrite = write.getCalls().find((c: sinon.SinonSpyCall) => String(c.args[0]).endsWith('.token.json'))
        expect(tokenWrite?.args[1]).to.include({
            access_token: 'refreshed_access',
            token_endpoint: pinnedMeta.token_endpoint,
        })
    })

    for (const [answer, response, saved] of [
        ['without a new refresh token, keeps the current one', {}, 'refresh-token'],
        ['with a new refresh token, saves the new one', { refresh_token: 'new-refresh-token' }, 'new-refresh-token'],
    ] as const) {
        it(`saves a refresh that the authorization server answers ${answer}`, async () => {
            const pinnedMeta = { token_endpoint: 'https://pinned.example.com/token' }
            sinon.stub(OAuthClient as any, 'read').callsFake(async (file: unknown) => {
                if (String(file).endsWith('.token.json')) {
                    return {
                        access_token: 'expired',
                        expires_in: 1,
                        refresh_token: 'refresh-token',
                        obtained_at: now - 10_000,
                        token_endpoint: pinnedMeta.token_endpoint,
                    }
                }
                if (String(file).endsWith('.registration.json')) {
                    return { client_id: 'cid', redirect_uri: 'http://localhost:1/cb' }
                }
                return String(file).endsWith('.meta.json') ? pinnedMeta : undefined
            })
            sinon
                .stub(OAuthClient as any, 'refreshGrant')
                .resolves({ access_token: 'refreshed_access', expires_in: 3600, obtained_at: now, ...response })
            const write = sinon.stub(OAuthClient as any, 'write').resolves()

            const token = await OAuthClient.getValidAccessToken(new URL('https://api.example.com/mcp'), {
                interactive: false,
            })

            expect(token).to.equal('refreshed_access')
            const tokenWrite = write
                .getCalls()
                .find((c: sinon.SinonSpyCall) => String(c.args[0]).endsWith('.token.json'))
            expect(tokenWrite?.args[1]).to.include({ refresh_token: saved, token_endpoint: pinnedMeta.token_endpoint })
        })
    }

    describe('silent refresh that returns no token', () => {
        const expiredToken = {
            access_token: 'expired',
            expires_in: 1,
            refresh_token: 'refresh-token',
            obtained_at: now - 10_000,
        }
        const cachedReg = { client_id: 'cid', client_secret: 'csecret' }

        function stubDisk(meta: unknown, reg: unknown = cachedReg, token: unknown = expiredToken): void {
            sinon.stub(OAuthClient as any, 'read').callsFake(async (file: unknown) => {
                if (String(file).endsWith('.token.json')) return token
                if (String(file).endsWith('.registration.json')) return reg
                if (String(file).endsWith('.meta.json')) return meta
                return undefined
            })
        }

        const noValidPin = 'OAuth: no valid pinned endpoints or client registration; skipping the refresh grant'
        // Each situation, the pinned meta and the registration on disk, and the info line of the skipped refresh grant
        const cases: [string, unknown, unknown, string][] = [
            // A token cached before pinning existed has no pinned meta on disk
            ['no endpoints were pinned', undefined, cachedReg, noValidPin],
            [
                'the pinned token endpoint is not secure',
                { token_endpoint: 'http://insecure.example.com/token' },
                cachedReg,
                noValidPin,
            ],
            [
                'the pinned token endpoint has a user name or password',
                { token_endpoint: 'https://u:p@pinned.example.com/token' },
                cachedReg,
                noValidPin,
            ],
            [
                'no client registration is saved',
                { token_endpoint: 'https://pinned.example.com/token' },
                null,
                noValidPin,
            ],
            [
                'the client registration is for another token endpoint',
                { token_endpoint: 'https://pinned.example.com/token' },
                { ...cachedReg, token_endpoint: 'https://other.example.com/token' },
                'OAuth: the client registration or the token is for another token endpoint; skipping the refresh grant',
            ],
        ]
        for (const [situation, meta, reg, line] of cases) {
            it(`does not send the refresh token or run discovery when ${situation}`, async () => {
                stubDisk(meta, reg)
                const info: sinon.SinonSpy = sinon.spy(fakeLogger as any, 'info')
                const discover = sinon.stub(OAuthClient as any, 'discoverAS').resolves({
                    authorization_endpoint: 'https://discovered.example.com/authorize',
                    token_endpoint: 'https://discovered.example.com/token',
                })
                const refresh = sinon.stub(OAuthClient as any, 'refreshGrant')
                const fetchStub = sinon.stub(OAuthClient as any, 'fetchCompat')
                const write = sinon.stub(OAuthClient as any, 'write').resolves()

                const token = await OAuthClient.getValidAccessToken(new URL('https://api.example.com/mcp'), {
                    interactive: false,
                })

                // The caller then asks the user to sign in again, which pins the endpoints that it finds
                expect(token).to.be.undefined
                expect(discover.called).to.be.false
                expect(refresh.called).to.be.false
                expect(fetchStub.called).to.be.false
                expect(write.called).to.be.false
                sinon.assert.calledWith(info, line)
            })
        }

        it('does not send a refresh token that another token endpoint issued to the pinned one', async () => {
            const pinnedMeta = { token_endpoint: 'https://pinned.example.com/token' }
            stubDisk(
                pinnedMeta,
                { ...cachedReg, token_endpoint: pinnedMeta.token_endpoint },
                { ...expiredToken, token_endpoint: 'https://other.example.com/token' }
            )
            const refresh = sinon.stub(OAuthClient as any, 'refreshGrant')
            const info: sinon.SinonSpy = sinon.spy(fakeLogger as any, 'info')

            const token = await OAuthClient.getValidAccessToken(new URL('https://api.example.com/mcp'), {
                interactive: false,
            })

            expect(token).to.be.undefined
            sinon.assert.notCalled(refresh)
            sinon.assert.calledWith(
                info,
                'OAuth: the client registration or the token is for another token endpoint; skipping the refresh grant'
            )
        })

        for (const [failure, outcome] of [
            ['is rejected', () => Promise.resolve(undefined)],
            ['throws', () => Promise.reject(new Error('connection reset'))],
        ] as const) {
            it(`returns no token and does not run discovery when the refresh with the pinned endpoints ${failure}`, async () => {
                const pinnedMeta = { token_endpoint: 'https://pinned.example.com/token' }
                stubDisk(pinnedMeta)
                const discover = sinon.stub(OAuthClient as any, 'discoverAS')
                const refresh = sinon.stub(OAuthClient as any, 'refreshGrant').callsFake(outcome)
                const write = sinon.stub(OAuthClient as any, 'write').resolves()

                const token = await OAuthClient.getValidAccessToken(new URL('https://api.example.com/mcp'), {
                    interactive: false,
                })

                expect(token).to.be.undefined
                expect(refresh.calledOnce).to.be.true
                expect(refresh.firstCall.args[0]).to.deep.equal(pinnedMeta)
                expect(discover.called).to.be.false
                expect(write.called).to.be.false
            })
        }

        for (const [situation, outcome, reason] of [
            [
                'a token response that is not JSON, without its text',
                // A short text, which the message of the JSON parse error holds in full on Node 20 and later
                () => Promise.resolve({ ok: true, status: 200, json: async () => JSON.parse('access_token=SECRET') }),
                'the response is not valid JSON',
            ],
            [
                'a connection error, with its message',
                () => Promise.reject(new Error('OAuth: could not connect to the token endpoint (ECONNREFUSED)')),
                'OAuth: could not connect to the token endpoint (ECONNREFUSED)',
            ],
        ] as const) {
            it(`logs the failed refresh with the pinned endpoints for ${situation}`, async () => {
                stubDisk({ token_endpoint: 'https://pinned.example.com/token' })
                const warn: sinon.SinonSpy = sinon.spy(fakeLogger as any, 'warn')
                const fetchStub = sinon.stub(OAuthClient as any, 'fetchCompat').callsFake(outcome)

                const token = await OAuthClient.getValidAccessToken(new URL('https://api.example.com/mcp'), {
                    interactive: false,
                })

                expect(token).to.be.undefined
                expect(fetchStub.calledOnce).to.be.true
                expect(warn.getCalls().map(call => String(call.args[0]))).to.deep.equal([
                    `OAuth: refresh grant with the pinned endpoints failed — ${reason}`,
                ])
            })
        }
    })

    describe('interactive refresh', () => {
        const expiredToken = {
            access_token: 'expired',
            expires_in: 1,
            refresh_token: 'refresh-token',
            obtained_at: now - 10_000,
        }
        const cachedReg = {
            client_id: 'cid',
            client_secret: 'csecret',
            redirect_uri: 'http://localhost:12345/oauth/callback',
        }
        const pinnedMeta = {
            authorization_endpoint: 'https://pinned.example.com/authorize',
            token_endpoint: 'https://pinned.example.com/token',
            registration_endpoint: 'https://pinned.example.com/register',
        }
        const discovered = {
            authorization_endpoint: 'https://discovered.example.com/authorize',
            token_endpoint: 'https://discovered.example.com/token',
            registration_endpoint: 'https://discovered.example.com/register',
        }
        const browserToken = { access_token: 'browser_access', expires_in: 3600, obtained_at: now }

        function stubDisk(meta: unknown, reg: unknown = cachedReg): void {
            sinon.stub(OAuthClient as any, 'read').callsFake(async (file: unknown) => {
                if (String(file).endsWith('.token.json')) return expiredToken
                if (String(file).endsWith('.registration.json')) return reg
                if (String(file).endsWith('.meta.json')) return meta
                return undefined
            })
        }

        function pinsWritten(write: sinon.SinonStub): unknown[] {
            return write
                .getCalls()
                .filter((c: sinon.SinonSpyCall) => String(c.args[0]).endsWith('.meta.json'))
                .map((c: sinon.SinonSpyCall) => c.args[1])
        }

        function signIn(): Promise<string | undefined> {
            return OAuthClient.getValidAccessToken(new URL('https://api.example.com/mcp'), { interactive: true })
        }

        it('refreshes with the pinned endpoints, does not run discovery, and keeps the pin', async () => {
            stubDisk(pinnedMeta)
            const discover = sinon.stub(OAuthClient as any, 'discoverAS').resolves(discovered)
            const refresh = sinon.stub(OAuthClient as any, 'refreshGrant').resolves({
                access_token: 'refreshed_access',
                expires_in: 3600,
                obtained_at: now,
            })
            const pkce = sinon.stub(OAuthClient as any, 'pkceGrant')
            const write = sinon.stub(OAuthClient as any, 'write').resolves()

            expect(await signIn()).to.equal('refreshed_access')
            expect(discover.called).to.be.false
            expect(pkce.called).to.be.false
            expect(refresh.calledOnce).to.be.true
            expect(refresh.firstCall.args[0]).to.deep.equal(pinnedMeta)
            expect(refresh.firstCall.args[1]).to.deep.equal(cachedReg)
            expect(pinsWritten(write)).to.deep.equal([])
            expect(tokensWritten(write)).to.have.length(1)
            expect(tokensWritten(write)[0]).to.include({
                access_token: 'refreshed_access',
                token_endpoint: pinnedMeta.token_endpoint,
            })
        })

        it('does not send the refresh token when no endpoints were pinned, and pins after the browser sign-in', async () => {
            stubDisk(undefined)
            sinon.stub(OAuthClient as any, 'discoverAS').resolves(discovered)
            sinon.stub(OAuthClient as any, 'obtainClient').resolves(cachedReg)
            const refresh = sinon.stub(OAuthClient as any, 'refreshGrant')
            const pkce = sinon.stub(OAuthClient as any, 'pkceGrant').resolves(browserToken)
            const write = sinon.stub(OAuthClient as any, 'write').resolves()

            expect(await signIn()).to.equal('browser_access')
            expect(refresh.called).to.be.false
            expect(pkce.firstCall.args[0]).to.deep.equal(discovered)
            expect(pinsWritten(write)).to.deep.equal([discovered])
        })

        it('does not send the refresh token to a pinned token endpoint that is not secure', async () => {
            stubDisk({ token_endpoint: 'http://insecure.example.com/token' })
            sinon.stub(OAuthClient as any, 'discoverAS').resolves(discovered)
            sinon.stub(OAuthClient as any, 'obtainClient').resolves(cachedReg)
            const fetchStub = sinon.stub(OAuthClient as any, 'fetchCompat')
            sinon.stub(OAuthClient as any, 'pkceGrant').resolves(browserToken)
            const write = sinon.stub(OAuthClient as any, 'write').resolves()

            expect(await signIn()).to.equal('browser_access')
            expect(fetchStub.called).to.be.false
            expect(pinsWritten(write)).to.deep.equal([discovered])
        })

        it('does not send the refresh token when no client registration is saved', async () => {
            stubDisk(pinnedMeta, null)
            sinon.stub(OAuthClient as any, 'discoverAS').resolves(discovered)
            sinon.stub(OAuthClient as any, 'obtainClient').resolves(cachedReg)
            const refresh = sinon.stub(OAuthClient as any, 'refreshGrant')
            sinon.stub(OAuthClient as any, 'pkceGrant').resolves(browserToken)
            sinon.stub(OAuthClient as any, 'write').resolves()

            expect(await signIn()).to.equal('browser_access')
            expect(refresh.called).to.be.false
        })

        for (const [failure, outcome] of [
            ['is rejected', () => Promise.resolve(undefined)],
            ['throws', () => Promise.reject(new Error('connection reset'))],
        ] as const) {
            it(`signs in in the browser and re-pins when the refresh with the pinned endpoints ${failure}`, async () => {
                stubDisk(pinnedMeta)
                sinon.stub(OAuthClient as any, 'discoverAS').resolves(discovered)
                sinon.stub(OAuthClient as any, 'obtainClient').resolves(cachedReg)
                const refresh = sinon.stub(OAuthClient as any, 'refreshGrant').callsFake(outcome)
                const pkce = sinon.stub(OAuthClient as any, 'pkceGrant').resolves(browserToken)
                const write = sinon.stub(OAuthClient as any, 'write').resolves()

                expect(await signIn()).to.equal('browser_access')
                // The refresh token went to the pinned token endpoint only, never to a discovered one
                expect(refresh.callCount).to.equal(1)
                expect(refresh.firstCall.args[0]).to.deep.equal(pinnedMeta)
                expect(pkce.firstCall.args[0]).to.deep.equal(discovered)
                expect(pinsWritten(write)).to.deep.equal([discovered])
            })
        }

        function registrationsWritten(write: sinon.SinonStub): any[] {
            return write
                .getCalls()
                .filter((c: sinon.SinonSpyCall) => String(c.args[0]).endsWith('.registration.json'))
                .map((c: sinon.SinonSpyCall) => c.args[1])
        }

        it('registers again when discovery finds other endpoints than the pinned ones, and saves the new registration after the sign-in', async () => {
            stubDisk(pinnedMeta, { ...cachedReg, token_endpoint: pinnedMeta.token_endpoint })
            sinon.stub(OAuthClient as any, 'refreshGrant').resolves(undefined)
            sinon.stub(OAuthClient as any, 'discoverAS').resolves(discovered)
            const json = sinon
                .stub(OAuthClient as any, 'json')
                .resolves({ client_id: 'new_id', client_secret: 'new_secret' })
            const pkce = sinon.stub(OAuthClient as any, 'pkceGrant').resolves(browserToken)
            const write = sinon.stub(OAuthClient as any, 'write').resolves()

            expect(await signIn()).to.equal('browser_access')
            // The registration of the pinned server, with its client secret, is not used with the discovered endpoints
            sinon.assert.calledOnce(json)
            expect(pkce.firstCall.args[1].client_id).to.equal('new_id')
            const saved = registrationsWritten(write)
            expect(saved).to.have.length(1)
            expect(saved[0]).to.include({ client_id: 'new_id', token_endpoint: discovered.token_endpoint })
            expect(pinsWritten(write)).to.deep.equal([discovered])
        })

        it('keeps the saved registration, token and endpoints when the sign-in in the browser fails', async () => {
            // An expired registration makes the sign-in register again
            stubDisk(pinnedMeta, { ...cachedReg, token_endpoint: pinnedMeta.token_endpoint, expires_at: 1 })
            sinon.stub(OAuthClient as any, 'refreshGrant').resolves(undefined)
            sinon.stub(OAuthClient as any, 'discoverAS').resolves(discovered)
            sinon.stub(OAuthClient as any, 'json').resolves({ client_id: 'new_id', client_secret: 'new_secret' })
            sinon.stub(OAuthClient as any, 'pkceGrant').rejects(new Error('authorization_timed_out'))
            const write = sinon.stub(OAuthClient as any, 'write').resolves()

            let error: Error | undefined
            try {
                await signIn()
            } catch (e: any) {
                error = e
            }

            expect(error?.message).to.include('authorization_timed_out')
            expect(registrationsWritten(write)).to.deep.equal([])
            expect(tokensWritten(write)).to.deep.equal([])
            expect(pinsWritten(write)).to.deep.equal([])
        })

        function tokensWritten(write: sinon.SinonStub): any[] {
            return write
                .getCalls()
                .filter((c: sinon.SinonSpyCall) => String(c.args[0]).endsWith('.token.json'))
                .map((c: sinon.SinonSpyCall) => c.args[1])
        }

        // The saved callback port is in use, so the sign-in listens on another port
        const otherPortUri = 'http://localhost:23456/oauth/callback'
        function savedPortInUse(): void {
            sinon.stub(OAuthClient as any, 'listen').callsFake(async (_server: unknown, port: unknown) => {
                if (port === 12345) {
                    throw Object.assign(new Error('listen EADDRINUSE'), { code: 'EADDRINUSE' })
                }
            })
            sinon
                .stub(OAuthClient as any, 'buildCallbackServer')
                .callsFake(async () => ({ server: http.createServer(), redirectUri: otherPortUri }))
        }
        // Discovery finds the endpoints of the last sign-in
        const samePin = { ...pinnedMeta }

        describe('with or without endpoints that changed since the last sign-in', () => {
            const savedReg = { ...cachedReg, token_endpoint: pinnedMeta.token_endpoint }

            function signInWith(found: unknown) {
                stubDisk(pinnedMeta, savedReg)
                sinon.stub(OAuthClient as any, 'refreshGrant').resolves(undefined)
                sinon.stub(OAuthClient as any, 'discoverAS').resolves(found)
                const json = sinon
                    .stub(OAuthClient as any, 'json')
                    .resolves({ client_id: 'new_id', client_secret: 'new_secret' })
                const pkce = sinon.stub(OAuthClient as any, 'pkceGrant').resolves(browserToken)
                const write = sinon.stub(OAuthClient as any, 'write').resolves()
                const info: sinon.SinonSpy = sinon.spy(fakeLogger as any, 'info')
                return { json, pkce, write, info }
            }

            for (const name of ['authorization_endpoint', 'token_endpoint', 'registration_endpoint'] as const) {
                const label = name.replace('_', ' ')
                it(`registers again, re-pins after the sign-in and logs when the ${label} changed`, async () => {
                    const found = { ...pinnedMeta, [name]: `https://changed.example.com/${name}` }
                    const { json, pkce, write, info } = signInWith(found)

                    expect(await signIn()).to.equal('browser_access')
                    sinon.assert.calledOnce(json)
                    expect(json.firstCall.args[0]).to.equal(found.registration_endpoint)
                    expect(pkce.firstCall.args[1].client_id).to.equal('new_id')
                    expect(pinsWritten(write)).to.deep.equal([found])
                    sinon.assert.calledWith(
                        info,
                        `OAuth: the ${label} changed since the last sign-in; the cached client registration is not reused`
                    )
                    // The log names the endpoint, not its URL or the client secret
                    const changeLogs = info.getCalls().filter(c => String(c.args[0]).includes('changed since'))
                    expect(changeLogs).to.have.length(1)
                    expect(String(changeLogs[0].args[0])).to.not.match(/https:|secret/)
                })
            }

            it('names every endpoint that changed', async () => {
                const { info } = signInWith(discovered)

                await signIn()
                sinon.assert.calledWith(
                    info,
                    'OAuth: the authorization endpoint, token endpoint, registration endpoint changed since the last sign-in; the cached client registration is not reused'
                )
            })

            it('reuses the cached client registration and logs no change when no endpoint changed', async () => {
                const { json, pkce, write, info } = signInWith(samePin)

                expect(await signIn()).to.equal('browser_access')
                sinon.assert.notCalled(json)
                expect(pkce.firstCall.args[1]).to.deep.equal(savedReg)
                expect(pinsWritten(write)).to.deep.equal([samePin])
                expect(info.getCalls().some(c => String(c.args[0]).includes('changed since'))).to.be.false
            })
        })

        it('keeps the saved registration when the callback port is in use, and refreshes with it', async () => {
            const savedReg = { ...cachedReg, token_endpoint: pinnedMeta.token_endpoint }
            stubDisk(pinnedMeta, savedReg)
            savedPortInUse()
            const rm = sinon.stub(fakeWorkspace.fs, 'rm').resolves()
            const refresh = sinon
                .stub(OAuthClient as any, 'refreshGrant')
                .resolves({ access_token: 'refreshed_access', expires_in: 3600, obtained_at: now })
            // Discovery and a sign-in in the browser are stubbed to succeed, so that notCalled(discover) can fail by itself
            const discover = sinon.stub(OAuthClient as any, 'discoverAS').resolves(samePin)
            sinon.stub(OAuthClient as any, 'json').resolves({ client_id: 'new_id', client_secret: 'new_secret' })
            sinon.stub(OAuthClient as any, 'pkceGrant').resolves(browserToken)
            sinon.stub(OAuthClient as any, 'write').resolves()

            const token = await signIn()
            sinon.assert.notCalled(discover)
            expect(token).to.equal('refreshed_access')
            sinon.assert.notCalled(rm)
            expect(refresh.firstCall.args[1]).to.deep.equal(savedReg)
        })

        it('registers again for the new callback port when the saved port is in use', async () => {
            stubDisk(pinnedMeta, { ...cachedReg, token_endpoint: pinnedMeta.token_endpoint })
            savedPortInUse()
            const rm = sinon.stub(fakeWorkspace.fs, 'rm').resolves()
            sinon.stub(OAuthClient as any, 'refreshGrant').resolves(undefined)
            sinon.stub(OAuthClient as any, 'discoverAS').resolves(samePin)
            const json = sinon
                .stub(OAuthClient as any, 'json')
                .resolves({ client_id: 'new_id', client_secret: 'new_secret' })
            const pkce = sinon.stub(OAuthClient as any, 'pkceGrant').resolves(browserToken)
            const write = sinon.stub(OAuthClient as any, 'write').resolves()

            expect(await signIn()).to.equal('browser_access')
            sinon.assert.notCalled(rm)
            // The authorization server knows the saved registration only with the redirect URI of the saved port
            sinon.assert.calledOnce(json)
            expect(pkce.firstCall.args[1]).to.include({ client_id: 'new_id', redirect_uri: otherPortUri })
            expect(registrationsWritten(write)).to.deep.equal([
                { ...pkce.firstCall.args[1], token_endpoint: pinnedMeta.token_endpoint },
            ])
        })

        it('keeps the saved registration when the saved port is in use and the sign-in in the browser fails', async () => {
            stubDisk(pinnedMeta, { ...cachedReg, token_endpoint: pinnedMeta.token_endpoint })
            savedPortInUse()
            const rm = sinon.stub(fakeWorkspace.fs, 'rm').resolves()
            sinon.stub(OAuthClient as any, 'refreshGrant').resolves(undefined)
            sinon.stub(OAuthClient as any, 'discoverAS').resolves(samePin)
            sinon.stub(OAuthClient as any, 'json').resolves({ client_id: 'new_id', client_secret: 'new_secret' })
            sinon.stub(OAuthClient as any, 'pkceGrant').rejects(new Error('authorization_timed_out'))
            const write = sinon.stub(OAuthClient as any, 'write').resolves()

            let error: Error | undefined
            try {
                await signIn()
            } catch (e: any) {
                error = e
            }

            expect(error?.message).to.include('authorization_timed_out')
            sinon.assert.notCalled(rm)
            expect(registrationsWritten(write)).to.deep.equal([])
            expect(tokensWritten(write)).to.deep.equal([])
            expect(pinsWritten(write)).to.deep.equal([])
        })

        it('saves a registration from an earlier version with the token endpoint of the pin that it was used with', async () => {
            // The registration has no token endpoint; the pin and the discovery name the same one
            stubDisk(pinnedMeta, cachedReg)
            sinon.stub(OAuthClient as any, 'refreshGrant').resolves(undefined)
            sinon.stub(OAuthClient as any, 'discoverAS').resolves(samePin)
            const json = sinon.stub(OAuthClient as any, 'json')
            const pkce = sinon.stub(OAuthClient as any, 'pkceGrant').resolves(browserToken)
            const write = sinon.stub(OAuthClient as any, 'write').resolves()

            expect(await signIn()).to.equal('browser_access')
            sinon.assert.notCalled(json)
            expect(pkce.firstCall.args[1]).to.deep.equal(cachedReg)
            expect(registrationsWritten(write)).to.deep.equal([
                { ...cachedReg, token_endpoint: pinnedMeta.token_endpoint },
            ])
        })

        it('saves the token with the token endpoint that issued it', async () => {
            stubDisk(undefined)
            sinon.stub(OAuthClient as any, 'discoverAS').resolves(discovered)
            sinon.stub(OAuthClient as any, 'obtainClient').resolves(cachedReg)
            sinon.stub(OAuthClient as any, 'pkceGrant').resolves(browserToken)
            const write = sinon.stub(OAuthClient as any, 'write').resolves()

            await signIn()

            expect(tokensWritten(write)).to.deep.equal([{ ...browserToken, token_endpoint: discovered.token_endpoint }])
        })

        // For example after a sign-in whose token was saved but whose registration and endpoints were not
        function stubTokenFromOtherEndpoint(): void {
            sinon.stub(OAuthClient as any, 'read').callsFake(async (file: unknown) => {
                if (String(file).endsWith('.token.json')) {
                    return { ...expiredToken, token_endpoint: 'https://other.example.com/token' }
                }
                if (String(file).endsWith('.registration.json')) {
                    return { ...cachedReg, token_endpoint: pinnedMeta.token_endpoint }
                }
                if (String(file).endsWith('.meta.json')) {
                    return pinnedMeta
                }
                return undefined
            })
        }

        it('signs in in the browser instead of sending a refresh token that another token endpoint issued', async () => {
            stubTokenFromOtherEndpoint()
            const refresh = sinon.stub(OAuthClient as any, 'refreshGrant')
            sinon.stub(OAuthClient as any, 'discoverAS').resolves(samePin)
            const pkce = sinon.stub(OAuthClient as any, 'pkceGrant').resolves(browserToken)
            const write = sinon.stub(OAuthClient as any, 'write').resolves()

            expect(await signIn()).to.equal('browser_access')
            sinon.assert.notCalled(refresh)
            expect(pkce.firstCall.args[0]).to.deep.equal(samePin)
            expect(tokensWritten(write)).to.deep.equal([{ ...browserToken, token_endpoint: pinnedMeta.token_endpoint }])
        })
    })
})

describe('OAuthClient check of the addresses that an MCP server sends the client to', () => {
    const publicServer = new URL('https://mcp.example.com/mcp')
    let lookup: sinon.SinonStub

    beforeEach(() => {
        sinon.restore()
        OAuthClient.initialize(fakeWorkspace, fakeLogger as any, fakeLsp)
        lookup = sinon.stub(OAuthClient as any, 'lookupHost').callsFake(async (host: unknown) => {
            const addresses: Record<string, string[]> = {
                'mcp.example.com': ['93.184.216.34'],
                'auth.example.com': ['93.184.216.35'],
                'metadata.example.com': ['169.254.169.254'],
                'intranet.example.com': ['10.1.2.3'],
                'mixed.example.com': ['93.184.216.36', '192.168.0.10'],
                'partly-blocked.example.com': ['93.184.216.37', '169.254.169.254'],
                'mcp.corp.example.com': ['10.0.0.2'],
                'sso.corp.example.com': ['10.0.0.3'],
                'mcp.changed.example.com': ['127.0.0.1'],
                'mcp.split.example.com': ['10.0.0.4', '127.0.0.1'],
                'mcp.metadata.example.com': ['169.254.169.254'],
                'unclassified.example.com': ['93.184.216.38', 'not-an-ip-address'],
            }
            const found = addresses[String(host)]
            if (!found) {
                throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${host}`), { code: 'ENOTFOUND' })
            }
            return found.map(address => ({ address, family: 4 }))
        })
        // The address that the checked connection to each MCP server reaches; other connections fail
        const connected: Record<string, string> = {
            'mcp.example.com': '93.184.216.34',
            'mcp.corp.example.com': '10.0.0.2',
            'mcp.split.example.com': '10.0.0.4',
            'mcp.metadata.example.com': '169.254.169.254',
        }
        sinon
            .stub(OAuthClient as any, 'checkedServerAddress')
            .callsFake(async (rs: unknown) => connected[(rs as URL).hostname])
    })

    afterEach(() => sinon.restore())

    describe('hostScopes()', () => {
        // The scope of each address of the host
        const cases: [string, string | string[] | undefined][] = [
            ['https://93.184.216.34/', 'public'],
            ['https://[2606:4700::1111]/', 'public'],
            ['https://172.32.0.1/', 'public'],
            ['https://100.128.0.1/', 'public'],
            ['https://10.0.0.5/', 'private'],
            ['https://172.16.0.1/', 'private'],
            ['https://172.31.255.255/', 'private'],
            ['https://192.168.1.1/', 'private'],
            ['https://100.64.0.1/', 'private'],
            ['https://[fd12:3456::1]/', 'private'],
            ['https://127.0.0.1/', 'loopback'],
            ['https://127.1.2.3/', 'loopback'],
            ['https://0x7f.1/', 'loopback'],
            ['https://2130706433/', 'loopback'],
            ['https://[::1]/', 'loopback'],
            ['https://[::ffff:127.0.0.1]/', 'loopback'],
            ['https://localhost/', 'loopback'],
            ['https://app.localhost./', 'loopback'],
            ['https://localhost../', 'loopback'],
            ['https://169.254.169.254/', 'blocked'],
            ['https://0.0.0.0/', 'blocked'],
            ['https://224.0.0.1/', 'blocked'],
            ['https://255.255.255.255/', 'blocked'],
            ['https://[::]/', 'blocked'],
            ['https://[fe80::1]/', 'blocked'],
            ['https://[ff02::1]/', 'blocked'],
            ['https://[::ffff:169.254.169.254]/', 'blocked'],
            ['https://[64:ff9b::a9fe:a9fe]/', 'blocked'],
            ['https://[64:ff9b::5db8:d822]/', 'public'],
            ['https://[64:ff9b:1::5db8:d822]/', 'blocked'],
            ['https://[64:ff9b:1:ffff::1]/', 'blocked'],
            ['https://auth.example.com/', 'public'],
            ['https://intranet.example.com/', 'private'],
            ['https://metadata.example.com/', 'blocked'],
            ['https://mixed.example.com/', ['public', 'private']],
            ['https://partly-blocked.example.com/', ['public', 'blocked']],
            // An address that addressScope cannot classify counts as blocked
            ['https://unclassified.example.com/', ['public', 'blocked']],
            ['https://unknown.example.com/', undefined],
        ]
        for (const [url, scope] of cases) {
            it(`classifies ${url} as ${scope ?? 'unknown'}`, async () => {
                expect(await (OAuthClient as any).hostScopes(new URL(url).hostname)).to.deep.equal(
                    scope === undefined ? undefined : [scope].flat()
                )
            })
        }

        it('does not resolve an IP address or a localhost name', async () => {
            await (OAuthClient as any).hostScopes('10.0.0.5')
            await (OAuthClient as any).hostScopes('[::1]')
            await (OAuthClient as any).hostScopes('localhost')
            await (OAuthClient as any).hostScopes('app.localhost')
            await (OAuthClient as any).hostScopes('localhost..')
            expect(lookup.called).to.be.false
        })
    })

    describe('assertAllowedTarget()', () => {
        const cases: [string, string, boolean][] = [
            // A public MCP server may send the client to public addresses only
            ['https://mcp.example.com/mcp', 'https://auth.example.com/token', true],
            ['https://mcp.example.com/mcp', 'https://10.0.0.5/token', false],
            ['https://mcp.example.com/mcp', 'https://intranet.example.com/token', false],
            ['https://mcp.example.com/mcp', 'https://mixed.example.com/token', false],
            ['https://mcp.example.com/mcp', 'http://127.0.0.1:8080/token', false],
            ['https://mcp.example.com/mcp', 'http://localhost:8080/token', false],
            ['https://mcp.example.com/mcp', 'https://169.254.169.254/', false],
            ['https://mcp.example.com/mcp', 'https://metadata.example.com/', false],
            // An MCP server on a private network may also use private addresses
            ['https://mcp.corp.example.com/mcp', 'https://sso.corp.example.com/token', true],
            ['https://mcp.corp.example.com/mcp', 'https://auth.example.com/token', true],
            ['https://mcp.corp.example.com/mcp', 'http://127.0.0.1:8080/token', false],
            ['https://mcp.corp.example.com/mcp', 'https://169.254.169.254/', false],
            // An MCP server on this computer may also use loopback addresses
            ['http://localhost:3000/mcp', 'http://127.0.0.1:8080/token', true],
            ['http://localhost:3000/mcp', 'https://10.0.0.5/token', true],
            ['http://localhost:3000/mcp', 'https://[fe80::1]/token', false],
            // One blocked address blocks a host name, whatever its other addresses are
            ['http://localhost:3000/mcp', 'https://partly-blocked.example.com/token', false],
            // The host that the user chose is allowed
            ['https://10.9.9.9/mcp', 'https://10.9.9.9:8443/token', true],
            // An IP address in the MCP server URL gives its own scope, except that a blocked address counts as public
            ['https://10.9.9.9/mcp', 'https://10.0.0.5/token', true],
            ['https://169.254.1.1/mcp', 'https://10.0.0.5/token', false],
            // For a host name, the checked connection decides, not the DNS answer: the address that it reached
            // (mcp.split), or public when the check fails (mcp.changed) or reaches a blocked address (mcp.metadata)
            ['https://mcp.changed.example.com/mcp', 'http://127.0.0.1:8080/token', false],
            ['https://mcp.split.example.com/mcp', 'https://10.0.0.5/token', true],
            ['https://mcp.split.example.com/mcp', 'http://127.0.0.1:8080/token', false],
            ['https://mcp.metadata.example.com/mcp', 'https://10.0.0.5/token', false],
            // A host name over http has no checked connection, so it counts as public
            ['http://mcp.corp.example.com/mcp', 'https://sso.corp.example.com/token', false],
        ]
        for (const [server, target, allowed] of cases) {
            it(`${allowed ? 'allows' : 'rejects'} ${target} for the MCP server ${server}`, async () => {
                const check = (OAuthClient as any).assertAllowedTarget(new URL(target), new URL(server), 'endpoint')
                if (allowed) {
                    await check
                } else {
                    try {
                        await check
                        expect.fail('should have thrown')
                    } catch (e: any) {
                        expect(e.message).to.match(/^OAuth: endpoint is on a .* address/)
                    }
                }
            })
        }

        it('rejects a host name that does not resolve, unless it is the host of the MCP server', async () => {
            try {
                await (OAuthClient as any).assertAllowedTarget(
                    new URL('https://unknown.example.com/token'),
                    publicServer,
                    'token endpoint'
                )
                expect.fail('should have thrown')
            } catch (e: any) {
                expect(e.message).to.equal('OAuth: token endpoint has a host name that could not be resolved')
            }
            await (OAuthClient as any).assertAllowedTarget(
                new URL('https://unknown.example.com/token'),
                new URL('https://unknown.example.com/mcp'),
                'token endpoint'
            )
        })
    })

    describe('discoveryFetch()', () => {
        function redirectTo(location: string) {
            return {
                ok: false,
                status: 302,
                headers: { get: (name: string) => (name === 'location' ? location : null) },
            }
        }
        const done = { ok: true, status: 200, headers: { get: () => null }, json: async () => ({}) }

        it('follows a redirect itself and checks its target', async () => {
            const fetchStub = sinon.stub(OAuthClient as any, 'fetchCompat')
            fetchStub.onFirstCall().resolves(redirectTo('/.well-known/oauth-authorization-server/next'))
            fetchStub.onSecondCall().resolves(done)

            const response = await (OAuthClient as any).discoveryFetch(
                'https://auth.example.com/.well-known/oauth-authorization-server',
                publicServer,
                'authorization server'
            )

            expect(response).to.equal(done)
            expect(fetchStub.secondCall.args[0]).to.equal(
                'https://auth.example.com/.well-known/oauth-authorization-server/next'
            )
            for (const call of fetchStub.getCalls()) {
                expect(call.args[1].redirect).to.equal('manual')
            }
            // The target of each hop is checked
            expect(lookup.withArgs('auth.example.com').callCount).to.equal(2)
        })

        const notHttps = 'OAuth: the authorization server redirected to a URL that does not use HTTPS'
        const refused = (where: string) =>
            `OAuth: authorization server is on ${where} address, which this MCP server cannot send the client to`
        for (const [location, message] of [
            ['http://169.254.169.254/metadata', notHttps],
            ['https://169.254.169.254/metadata', refused('a link-local or reserved')],
            ['https://10.0.0.5/internal', refused('a private')],
            ['https://metadata.example.com/', refused('a link-local or reserved')],
            ['http://auth.example.com/plaintext', notHttps],
            ['file:///tmp/authorize', notHttps],
        ]) {
            it(`does not follow a redirect to ${location}`, async () => {
                const fetchStub = sinon.stub(OAuthClient as any, 'fetchCompat').resolves(redirectTo(location))
                try {
                    await (OAuthClient as any).discoveryFetch(
                        'https://auth.example.com/.well-known/openid-configuration',
                        publicServer,
                        'authorization server'
                    )
                    expect.fail('should have thrown')
                } catch (e: any) {
                    expect(e.message).to.equal(message)
                }
                expect(fetchStub.calledOnce).to.be.true
            })
        }

        it('stops after five redirects', async () => {
            const cancel = sinon.stub().resolves()
            const fetchStub = sinon
                .stub(OAuthClient as any, 'fetchCompat')
                .resolves({ ...redirectTo('https://auth.example.com/again'), body: { cancel } })
            try {
                await (OAuthClient as any).discoveryFetch(
                    'https://auth.example.com/',
                    publicServer,
                    'resource metadata'
                )
                expect.fail('should have thrown')
            } catch (e: any) {
                expect(e.message).to.include('too many redirects')
            }
            expect(fetchStub.callCount).to.equal(6)
            // The body of the last redirect response is released too
            expect(cancel.callCount).to.equal(6)
        })

        for (const status of [300, 304, 305, 306]) {
            it(`returns a ${status} response with a location header without following it`, async () => {
                const response = { ...redirectTo('https://auth.example.com/next'), status }
                const fetchStub = sinon.stub(OAuthClient as any, 'fetchCompat').resolves(response)

                const result = await (OAuthClient as any).discoveryFetch(
                    'https://auth.example.com/',
                    publicServer,
                    'authorization server'
                )

                expect(result).to.equal(response)
                sinon.assert.calledOnce(fetchStub)
            })
        }

        for (const status of [301, 303, 307, 308]) {
            it(`follows a ${status} redirect`, async () => {
                const fetchStub = sinon.stub(OAuthClient as any, 'fetchCompat')
                fetchStub.onFirstCall().resolves({ ...redirectTo('/next'), status })
                fetchStub.onSecondCall().resolves(done)

                const result = await (OAuthClient as any).discoveryFetch(
                    'https://auth.example.com/',
                    publicServer,
                    'authorization server'
                )

                expect(result).to.equal(done)
                expect(fetchStub.secondCall.args[0]).to.equal('https://auth.example.com/next')
            })
        }

        it('releases the body of a redirect response before it follows the redirect', async () => {
            const cancel = sinon.stub().resolves()
            const fetchStub = sinon.stub(OAuthClient as any, 'fetchCompat')
            fetchStub.onFirstCall().resolves({ ...redirectTo('/next'), body: { cancel } })
            fetchStub.onSecondCall().resolves(done)

            await (OAuthClient as any).discoveryFetch('https://auth.example.com/', publicServer, 'authorization server')

            sinon.assert.calledOnce(cancel)
            sinon.assert.callOrder(cancel, fetchStub.withArgs('https://auth.example.com/next'))
        })

        describe('over http, for an MCP server on this computer', () => {
            const loopbackServer = new URL('http://localhost:3000/mcp')

            it('follows a redirect to a loopback address', async () => {
                const fetchStub = sinon.stub(OAuthClient as any, 'fetchCompat')
                fetchStub.onFirstCall().resolves(redirectTo('http://127.0.0.1:9/metadata'))
                fetchStub.onSecondCall().resolves(done)

                const response = await (OAuthClient as any).discoveryFetch(
                    'http://localhost:3000/.well-known/oauth-protected-resource',
                    loopbackServer,
                    'resource metadata'
                )

                expect(response).to.equal(done)
                expect(fetchStub.secondCall.args[0]).to.equal('http://127.0.0.1:9/metadata')
            })

            it('does not follow a redirect over http to another host that is not a loopback address', async () => {
                const fetchStub = sinon
                    .stub(OAuthClient as any, 'fetchCompat')
                    .resolves(redirectTo('http://other.example.com/metadata'))
                try {
                    await (OAuthClient as any).discoveryFetch(
                        'http://localhost:3000/.well-known/oauth-protected-resource',
                        loopbackServer,
                        'resource metadata'
                    )
                    expect.fail('should have thrown')
                } catch (e: any) {
                    expect(e.message).to.equal(
                        'OAuth: resource metadata must use HTTPS unless it is a loopback address'
                    )
                }
                expect(fetchStub.calledOnce).to.be.true
            })
        })
    })

    it('sends the client registration once, as a POST that does not follow a redirect', async () => {
        const fetchStub = sinon.stub(OAuthClient as any, 'fetchCompat').resolves({
            ok: true,
            status: 201,
            json: async () => ({ client_id: 'new_id' }),
        })
        sinon.stub(fakeWorkspace.fs, 'exists').resolves(false)
        const writeFile = sinon.stub(fakeWorkspace.fs, 'writeFile').resolves()

        await (OAuthClient as any).obtainClient(
            {
                authorization_endpoint: 'https://auth.example.com/authorize',
                token_endpoint: 'https://auth.example.com/token',
                registration_endpoint: 'https://auth.example.com/register',
            },
            '/tmp/test.json',
            [],
            'http://localhost:12345/oauth/callback',
            publicServer
        )

        sinon.assert.calledOnce(fetchStub)
        expect(fetchStub.firstCall.args[1]).to.include({ method: 'POST', redirect: 'error' })
        // The caller saves the registration after the sign-in with it succeeds
        sinon.assert.notCalled(writeFile)
    })

    it('discovery fails with the refusal of an authorization server on a private address for a public MCP server', async () => {
        const fetchStub = sinon.stub(OAuthClient as any, 'fetchCompat').callsFake(async (url: unknown) => {
            if (String(url).includes('oauth-protected-resource')) {
                return {
                    ok: true,
                    status: 200,
                    json: async () => ({ resource: publicServer.href, authorization_servers: ['https://10.0.0.5'] }),
                }
            }
            return { ok: false, status: 404, headers: { get: () => null }, text: async () => '' }
        })

        const error = await rejectionOf((OAuthClient as any).discoverAS(publicServer))

        expect(fetchStub.getCalls().some((c: sinon.SinonSpyCall) => String(c.args[0]).includes('10.0.0.5'))).to.be.false
        // Discovery finds no other metadata, so it fails with the refusal in place of static endpoints
        expect(error.message).to.equal(
            'OAuth: authorization server is on a private address, which this MCP server cannot send the client to'
        )
    })

    it('discovery fails with a refusal of the connection lookup when it finds no metadata', async () => {
        // The host name of the MCP server resolves to a link-local address, so every request of the discovery fails
        // in the lookup of its connection, which runs in the request that fetchCompat sends
        const error = await rejectionOf(
            (OAuthClient as any).discoverAS(new URL('https://mcp.metadata.example.com/mcp'))
        )

        expect(error.message).to.equal(
            'OAuth: resource metadata is on a link-local or reserved address, which the client does not connect to'
        )
    })

    it('logs the origin and the error of each refused authorization server metadata URL', async () => {
        const info = sinon.spy(fakeLogger as any, 'info')
        const fetchStub = sinon.stub(OAuthClient as any, 'fetchCompat')

        const meta = await (OAuthClient as any).discoverAuthorizationServerMetadata(
            new URL('https://10.0.0.5/tenant'),
            publicServer
        )

        expect(meta).to.be.undefined
        sinon.assert.notCalled(fetchStub)
        // One line for each of the three metadata URLs, without their path
        const line =
            'OAuth: ignoring the authorization server metadata at https://10.0.0.5 — OAuth: authorization server is on a private address, which this MCP server cannot send the client to'
        expect(info.withArgs(line).callCount).to.equal(3)
    })

    it('logs the origin and the error of each refused resource metadata URL', async () => {
        const info = sinon.spy(fakeLogger as any, 'info')

        // The host name of the MCP server resolves to a link-local address, which the client does not connect to
        const prm = await (OAuthClient as any).discoverProtectedResourceMetadata(
            new URL('https://mcp.metadata.example.com/mcp')
        )

        expect(prm).to.be.undefined
        for (const kind of ['path-aware', 'root']) {
            sinon.assert.calledWith(
                info,
                `OAuth: ignoring the ${kind} resource metadata at https://mcp.metadata.example.com — OAuth: resource metadata is on a link-local or reserved address, which the client does not connect to`
            )
        }
    })

    it('does not send the client registration to a link-local address', async () => {
        const fetchStub = sinon.stub(OAuthClient as any, 'fetchCompat')
        sinon.stub(fakeWorkspace.fs, 'exists').resolves(false)
        try {
            await (OAuthClient as any).obtainClient(
                {
                    authorization_endpoint: 'https://auth.example.com/authorize',
                    token_endpoint: 'https://auth.example.com/token',
                    registration_endpoint: 'https://169.254.169.254/register',
                },
                '/tmp/test.json',
                [],
                'http://localhost:12345/oauth/callback',
                publicServer
            )
            expect.fail('should have thrown')
        } catch (e: any) {
            expect(e.message).to.include('registration endpoint')
        }
        expect(fetchStub.called).to.be.false
    })

    it('does not send the refresh token to a token endpoint on a private address for a public MCP server', async () => {
        const fetchStub = sinon.stub(OAuthClient as any, 'fetchCompat')
        try {
            await (OAuthClient as any).refreshGrant(
                {
                    authorization_endpoint: 'https://auth.example.com/authorize',
                    token_endpoint: 'https://10.0.0.5/token',
                },
                { client_id: 'cid', redirect_uri: 'http://localhost:12345/oauth/callback' },
                publicServer,
                'refresh-token'
            )
            expect.fail('should have thrown')
        } catch (e: any) {
            expect(e.message).to.include('token endpoint')
        }
        expect(fetchStub.called).to.be.false
    })

    describe('pkceGrant() initial browser destination', () => {
        const redirectUri = 'http://localhost:12345/oauth/callback'
        const reg = { client_id: 'test-client', redirect_uri: redirectUri }
        let showDocument: sinon.SinonStub
        let fetchStub: sinon.SinonStub
        let callback: EventEmitter

        beforeEach(() => {
            showDocument = sinon.stub().rejects(new Error('BROWSER_LAUNCHED'))
            OAuthClient.initialize(fakeWorkspace, fakeLogger as any, { window: { showDocument } } as any)
            fetchStub = sinon.stub(OAuthClient as any, 'fetchCompat')
            callback = new EventEmitter()
        })

        afterEach(() => callback.removeAllListeners())

        function grant(server: URL, authorizationEndpoint: string): Promise<unknown> {
            return (OAuthClient as any).pkceGrant(
                { authorization_endpoint: authorizationEndpoint, token_endpoint: 'https://auth.example.com/token' },
                reg,
                server,
                ['openid'],
                redirectUri,
                callback
            )
        }

        const refused: [string, string][] = [
            ['http://127.0.0.1:9/authorize', 'is on a loopback address'],
            ['http://localhost:9/authorize', 'is on a loopback address'],
            ['http://[::1]:9/authorize', 'is on a loopback address'],
            ['https://10.0.0.5/authorize', 'is on a private address'],
            ['https://169.254.169.254/authorize', 'is on a link-local or reserved address'],
            ['https://intranet.example.com/authorize', 'is on a private address'],
            ['https://mixed.example.com/authorize', 'is on a private address'],
            ['https://unknown.example.com/authorize', 'has a host name that could not be resolved'],
        ]
        for (const [endpoint, reason] of refused) {
            it(`does not open ${endpoint} for a public MCP server`, async () => {
                let error: Error | undefined
                try {
                    await grant(publicServer, endpoint)
                } catch (e: any) {
                    error = e
                }

                expect(error?.message).to.include(`OAuth: authorization endpoint ${reason}`)
                sinon.assert.notCalled(showDocument)
                sinon.assert.notCalled(fetchStub)
                expect(callback.listenerCount('request')).to.equal(0)
            })
        }

        const allowed: [string, string][] = [
            ['https://mcp.example.com/mcp', 'https://auth.example.com/authorize'],
            ['https://mcp.corp.example.com/mcp', 'https://sso.corp.example.com/authorize'],
            ['http://localhost:3000/mcp', 'http://127.0.0.1:9/authorize'],
        ]
        for (const [server, endpoint] of allowed) {
            it(`opens ${endpoint} for the MCP server ${server}`, async () => {
                let error: Error | undefined
                try {
                    await grant(new URL(server), endpoint)
                } catch (e: any) {
                    error = e
                }

                expect(error?.message).to.equal('BROWSER_LAUNCHED')
                sinon.assert.calledOnce(showDocument)
                const opened = new URL(showDocument.firstCall.args[0].uri)
                expect(opened.origin + opened.pathname).to.equal(endpoint)
                expect(showDocument.firstCall.args[0].external).to.be.true
                expect(callback.listenerCount('request')).to.equal(1)
                sinon.assert.notCalled(fetchStub)
            })
        }

        it('closes the callback server and saves no cache files when the browser destination is refused', async () => {
            let listenersAtClose: number | undefined
            const close = sinon.stub().callsFake((done: () => void) => {
                listenersAtClose = callback.listenerCount('request')
                callback.removeAllListeners()
                done()
                return callback
            })
            Object.assign(callback, { close })
            sinon.stub(OAuthClient as any, 'read').resolves(undefined)
            sinon.stub(OAuthClient as any, 'buildCallbackServer').resolves({ server: callback, redirectUri })
            sinon.stub(OAuthClient as any, 'discoverAS').resolves({
                authorization_endpoint: 'https://10.0.0.5/authorize',
                token_endpoint: 'https://auth.example.com/token',
            })
            sinon.stub(OAuthClient as any, 'obtainClient').resolves(reg)
            const write = sinon.stub(OAuthClient as any, 'write')

            let error: Error | undefined
            try {
                await OAuthClient.getValidAccessToken(publicServer, { interactive: true })
            } catch (e: any) {
                error = e
            }

            expect(error?.message).to.include('OAuth: authorization endpoint is on a private address')
            sinon.assert.calledOnce(close)
            sinon.assert.notCalled(write)
            sinon.assert.notCalled(showDocument)
            sinon.assert.notCalled(fetchStub)
            expect(listenersAtClose).to.equal(0)
        })
    })

    it('does not open the browser when the token endpoint of a public MCP server is on a loopback address', async () => {
        const showDocument = sinon.stub().rejects(new Error('BROWSER_LAUNCHED'))
        OAuthClient.initialize(fakeWorkspace, fakeLogger as any, { window: { showDocument } } as any)
        const fetchStub = sinon.stub(OAuthClient as any, 'fetchCompat')
        try {
            await (OAuthClient as any).pkceGrant(
                {
                    authorization_endpoint: 'https://auth.example.com/authorize',
                    token_endpoint: 'http://127.0.0.1:9/token',
                },
                { client_id: 'cid', redirect_uri: 'http://localhost:12345/oauth/callback' },
                publicServer,
                ['openid'],
                'http://localhost:12345/oauth/callback',
                new EventEmitter()
            )
            expect.fail('should have thrown')
        } catch (e: any) {
            expect(e.message).to.include('token endpoint')
        }
        expect(showDocument.called).to.be.false
        expect(fetchStub.called).to.be.false
    })

    describe('discovery that fails with the refusal of a check', () => {
        const notFound = { ok: false, status: 404, headers: { get: () => null }, text: async () => '' }
        const redirectTo = (location: string) => () => ({
            ok: false,
            status: 302,
            headers: { get: (name: string) => (name === 'location' ? location : null) },
        })
        const metadataNaming = (authorizationServer: string) => () => ({
            ok: true,
            status: 200,
            json: async () => ({ resource: publicServer.href, authorization_servers: [authorizationServer] }),
        })
        const cases: [string, () => unknown, string][] = [
            [
                'names an authorization server URL that does not parse',
                metadataNaming('not a url'),
                'OAuth: authorization server is not a valid URL',
            ],
            [
                'names an authorization server whose host name does not resolve',
                metadataNaming('https://unknown.example.com'),
                'OAuth: authorization server has a host name that could not be resolved',
            ],
            [
                'names an authorization server on a link-local address',
                metadataNaming('https://169.254.169.254'),
                'OAuth: authorization server is on a link-local or reserved address, which this MCP server cannot send the client to',
            ],
            [
                'redirects to a URL that does not use HTTPS',
                redirectTo('http://mcp.example.com/prm'),
                'OAuth: the resource metadata redirected to a URL that does not use HTTPS',
            ],
            [
                'redirects too often',
                redirectTo('/.well-known/oauth-protected-resource/mcp'),
                'OAuth: too many redirects for the resource metadata',
            ],
        ]
        for (const [what, answer, message] of cases) {
            it(`fails with the refusal when the resource metadata ${what}`, async () => {
                // The protected resource metadata URLs give `answer`, every other URL 404
                sinon
                    .stub(OAuthClient as any, 'fetchCompat')
                    .callsFake(async (url: unknown) =>
                        String(url).includes('oauth-protected-resource') ? answer() : notFound
                    )

                const error = await rejectionOf((OAuthClient as any).discoverAS(publicServer))

                expect(error.message).to.equal(message)
                // A refusal too, with the first refusal as its cause
                expect(error).to.be.instanceOf(OAuthRefusalError)
                expect(error.cause).to.be.instanceOf(OAuthRefusalError).and.have.property('message', message)
            })
        }

        it('fails with the refusal of a localhost name with an address that is not loopback', async () => {
            lookup.callsFake(async () => [{ address: '93.184.216.34', family: 4 }])

            const error = await rejectionOf((OAuthClient as any).discoverAS(new URL('http://mcp.localhost:3000/mcp')))

            expect(error.message).to.equal(
                'OAuth: resource metadata has a localhost name with an address that is not loopback, which the client does not connect to'
            )
        })
    })

    describe('sign-in in the browser with discovered endpoints that the checks refuse', () => {
        const redirectUri = 'http://localhost:12345/oauth/callback'
        let showDocument: sinon.SinonStub
        let fetchStub: sinon.SinonStub

        beforeEach(() => {
            showDocument = sinon.stub().rejects(new Error('BROWSER_LAUNCHED'))
            OAuthClient.initialize(fakeWorkspace, fakeLogger as any, { window: { showDocument } } as any)
            fetchStub = sinon.stub(OAuthClient as any, 'fetchCompat')
            // Nothing cached, so the sign-in discovers the endpoints and registers a client
            sinon.stub(OAuthClient as any, 'read').resolves(undefined)
            const callback = Object.assign(new EventEmitter(), { close: (done: () => void) => done() })
            sinon.stub(OAuthClient as any, 'buildCallbackServer').resolves({ server: callback, redirectUri })
        })

        for (const [label, name] of [
            ['token endpoint', 'token_endpoint'],
            ['authorization endpoint', 'authorization_endpoint'],
        ] as const) {
            it(`registers no client when the ${label} is on a private address`, async () => {
                sinon.stub(OAuthClient as any, 'discoverAS').resolves({
                    issuer: 'https://auth.example.com',
                    authorization_endpoint: 'https://auth.example.com/authorize',
                    token_endpoint: 'https://auth.example.com/token',
                    registration_endpoint: 'https://auth.example.com/register',
                    [name]: `https://intranet.example.com/${name}`,
                })

                const error = await rejectionOf(OAuthClient.getValidAccessToken(publicServer, { interactive: true }))

                expect(error.message).to.equal(
                    `OAuth: ${label} is on a private address, which this MCP server cannot send the client to`
                )
                expect(error).to.be.instanceOf(OAuthRefusalError)
                // The registration endpoint never gets the registration request
                sinon.assert.notCalled(fetchStub)
                sinon.assert.notCalled(showDocument)
            })
        }

        it('registers no client when the token endpoint is not a valid URL', async () => {
            sinon.stub(OAuthClient as any, 'discoverAS').resolves({
                issuer: 'https://auth.example.com',
                authorization_endpoint: 'https://auth.example.com/authorize',
                token_endpoint: 'not a url',
                registration_endpoint: 'https://auth.example.com/register',
            })

            const error = await rejectionOf(OAuthClient.getValidAccessToken(publicServer, { interactive: true }))

            expect(error.message).to.equal('OAuth: token endpoint is not a valid URL')
            sinon.assert.notCalled(fetchStub)
            sinon.assert.notCalled(showDocument)
        })

        it('fails with the first refusal of discovery, not with a missing registration endpoint', async () => {
            fetchStub.callsFake(async (url: string) => {
                if (url.includes('oauth-protected-resource')) {
                    return {
                        ok: true,
                        status: 200,
                        json: async () => ({
                            resource: publicServer.href,
                            authorization_servers: ['https://10.0.0.5'],
                        }),
                    }
                }
                return { ok: false, status: 404, headers: { get: () => null }, text: async () => '' }
            })

            const error = await rejectionOf(OAuthClient.getValidAccessToken(publicServer, { interactive: true }))

            expect(error.message).to.equal(
                'OAuth: authorization server is on a private address, which this MCP server cannot send the client to'
            )
            // McpManager shows the text of a refusal (mcpManager.test.ts)
            expect(error).to.be.instanceOf(OAuthRefusalError)
            sinon.assert.notCalled(showDocument)
        })
    })
})

describe('OAuthClient check of the resource and the issuer in discovered metadata', () => {
    const server = new URL('https://mcp.example.com/mcp')
    const pathAwarePrm = 'https://mcp.example.com/.well-known/oauth-protected-resource/mcp'
    const rootPrm = 'https://mcp.example.com/.well-known/oauth-protected-resource'
    const pathAwareIgnored =
        'OAuth: ignoring the path-aware resource metadata at https://mcp.example.com: its resource is not the MCP server URL'
    let fetchStub: sinon.SinonStub
    let info: sinon.SinonSpy

    beforeEach(() => {
        sinon.restore()
        OAuthClient.initialize(fakeWorkspace, fakeLogger as any, fakeLsp)
        fetchStub = sinon.stub(OAuthClient as any, 'fetchCompat')
        info = sinon.spy(fakeLogger as any, 'info')
        stubPublicDns()
    })

    afterEach(() => sinon.restore())

    /** Answers each URL with its JSON document, and every other URL with 404 */
    function serve(documents: Record<string, unknown>, headers: Record<string, string> = {}): void {
        fetchStub.callsFake(async (url: string) => {
            if (url in documents) {
                return { ok: true, status: 200, headers: { get: () => null }, json: async () => documents[url] }
            }
            return {
                ok: false,
                status: 404,
                headers: { get: (name: string) => headers[name] ?? null },
                text: async () => '',
            }
        })
    }

    describe('resource of the protected resource metadata', () => {
        const cases: [unknown, boolean][] = [
            ['https://mcp.example.com/mcp', true],
            // A longer path than the MCP server URL, which the MCP SDK refuses too
            ['https://mcp.example.com/mcp/', false],
            ['https://MCP.example.com:443/mcp', true],
            // The MCP SDK also accepts a resource that is a parent of the MCP server URL
            ['https://mcp.example.com', true],
            ['https://mcp.example.com/', true],
            ['https://other.example.com/mcp', false],
            ['http://mcp.example.com/mcp', false],
            ['https://mcp.example.com:8443/mcp', false],
            ['https://mcp.example.com/other', false],
            ['https://mcp.example.com/mc', false],
            ['https://mcp.example.com/mcp/v2', false],
            ['not a url', false],
            [42, false],
            [undefined, false],
        ]
        for (const [resource, accepted] of cases) {
            it(`${accepted ? 'accepts' : 'ignores'} metadata with the resource ${String(resource)}`, async () => {
                const prm = { resource, authorization_servers: ['https://auth.example.com'] }
                serve({ [pathAwarePrm]: prm })

                const result = await (OAuthClient as any).discoverProtectedResourceMetadata(server)

                expect(result).to.deep.equal(accepted ? prm : undefined)
                expect(info.calledWith(pathAwareIgnored)).to.equal(!accepted)
            })
        }

        it('tries the root URL after metadata for another resource at the path-aware URL', async () => {
            const prm = { resource: 'https://mcp.example.com', authorization_servers: ['https://auth.example.com'] }
            serve({ [pathAwarePrm]: { ...prm, resource: 'https://other.example.com/mcp' }, [rootPrm]: prm })

            expect(await (OAuthClient as any).discoverProtectedResourceMetadata(server)).to.deep.equal(prm)
        })

        it('does not use an authorization server from metadata for another resource', async () => {
            serve({
                [pathAwarePrm]: {
                    resource: 'https://other.example.com/mcp',
                    authorization_servers: ['https://as.example.com'],
                },
                'https://as.example.com/.well-known/oauth-authorization-server': {
                    issuer: 'https://as.example.com',
                    authorization_endpoint: 'https://as.example.com/authorize',
                    token_endpoint: 'https://as.example.com/token',
                },
            })

            const error = await rejectionOf((OAuthClient as any).discoverAS(server))

            expect(fetchStub.getCalls().some(c => String(c.args[0]).includes('as.example.com'))).to.be.false
            expect(error.message).to.equal(
                'OAuth: the resource of the path-aware resource metadata at https://mcp.example.com is not the MCP server URL'
            )
        })

        it('uses metadata that a later step finds after a refusal', async () => {
            const asMeta = {
                issuer: 'https://mcp.example.com',
                authorization_endpoint: 'https://mcp.example.com/authorize',
                token_endpoint: 'https://mcp.example.com/token',
            }
            serve({
                [pathAwarePrm]: { resource: 'https://other.example.com/mcp' },
                'https://mcp.example.com/.well-known/oauth-authorization-server': asMeta,
            })

            expect(await (OAuthClient as any).discoverAS(server)).to.deep.equal(asMeta)
        })

        it('uses the metadata of a WWW-Authenticate link after a refusal in step 1', async () => {
            const link = 'https://meta.example.com/prm'
            const asMeta = {
                issuer: 'https://as.example.com',
                authorization_endpoint: 'https://as.example.com/authorize',
                token_endpoint: 'https://as.example.com/token',
            }
            serve(
                {
                    [pathAwarePrm]: { resource: 'https://other.example.com/mcp' },
                    [link]: { resource: server.href, authorization_servers: ['https://as.example.com'] },
                    'https://as.example.com/.well-known/oauth-authorization-server': asMeta,
                },
                { 'www-authenticate': `Bearer resource_metadata="${link}"` }
            )

            expect(await (OAuthClient as any).discoverAS(server)).to.deep.equal(asMeta)
        })

        it('checks the resource of metadata from the WWW-Authenticate header against the MCP server URL', async () => {
            const link = 'https://meta.example.com/prm'
            for (const [resource, used] of [
                ['https://other.example.com/mcp', false],
                ['https://mcp.example.com/mcp', true],
            ] as const) {
                fetchStub.resetHistory()
                info.resetHistory()
                serve(
                    {
                        [link]: { resource, authorization_servers: ['https://as.example.com'] },
                        'https://as.example.com/.well-known/oauth-authorization-server': {
                            issuer: 'https://as.example.com',
                            authorization_endpoint: 'https://as.example.com/authorize',
                            token_endpoint: 'https://as.example.com/token',
                        },
                    },
                    { 'www-authenticate': `Bearer resource_metadata="${link}"` }
                )

                const result = await (OAuthClient as any).discoverAS(server).catch((e: Error) => e)

                if (used) {
                    expect(result.token_endpoint).to.equal('https://as.example.com/token')
                } else {
                    // Discovery finds no other metadata, so it fails with the refusal of the linked metadata
                    expect(result.message).to.equal(
                        'the resource of the resource metadata at https://meta.example.com is not the MCP server URL'
                    )
                }
                expect(
                    info.calledWith(
                        'OAuth: WWW-Authenticate discovery failed — the resource of the resource metadata at https://meta.example.com is not the MCP server URL'
                    )
                ).to.equal(!used)
            }
        })
    })

    describe('log lines of discovery for an MCP server URL with a user name, a password and a query', () => {
        const serverWithCredentials = new URL('https://alice:s3cret@mcp.example.com/mcp?api_key=k123')
        const metadataOf = (resource: string) => ({ resource, authorization_servers: ['https://as.example.com'] })
        let warn: sinon.SinonSpy

        beforeEach(() => {
            warn = sinon.spy(fakeLogger as any, 'warn')
        })

        /** Every log line, checked for the user name, the password and the query of the MCP server URL */
        function logLines(): string[] {
            const lines = [...info.getCalls(), ...warn.getCalls()].map(call => String(call.args[0]))
            for (const line of lines) {
                expect(line).to.not.match(/alice|s3cret|api_key|k123/)
            }
            return lines
        }

        it('logs a resource metadata link of the WWW-Authenticate header without them', async () => {
            // The relative link resolves against the MCP server URL, so it carries the user name and password
            serve(
                {
                    [pathAwarePrm]: metadataOf('https://other.example.com/mcp'),
                    'https://alice:s3cret@mcp.example.com/prm': metadataOf('https://other.example.com/mcp'),
                    'https://mcp.example.com/.well-known/oauth-authorization-server': {
                        issuer: 'https://other.example.com',
                        authorization_endpoint: 'https://mcp.example.com/authorize',
                        token_endpoint: 'https://mcp.example.com/token',
                    },
                },
                { 'www-authenticate': 'Bearer resource_metadata="/prm"' }
            )

            const error = await rejectionOf((OAuthClient as any).discoverAS(serverWithCredentials))

            // The error of the sign-in is the first refusal, without them too
            expect(error.message).to.equal(
                'OAuth: the resource of the path-aware resource metadata at https://mcp.example.com is not the MCP server URL'
            )
            expect(logLines()).to.include.members([
                pathAwareIgnored,
                'OAuth: WWW-Authenticate discovery failed — the resource of the resource metadata at https://mcp.example.com is not the MCP server URL',
                'OAuth: ignoring the authorization server metadata at https://mcp.example.com: its issuer is not the authorization server it was requested for',
                'OAuth: discovery found no usable metadata after a refusal — OAuth: the resource of the path-aware resource metadata at https://mcp.example.com is not the MCP server URL',
            ])
        })

        it('logs a failed request for a resource metadata link without them', async () => {
            serve({}, { 'www-authenticate': 'Bearer resource_metadata="/prm"' })

            await (OAuthClient as any).discoverAS(serverWithCredentials)

            expect(logLines()).to.include(
                'OAuth: WWW-Authenticate discovery failed — HTTP 404@https://mcp.example.com (resource metadata)'
            )
        })

        it('logs a failed request for a resource metadata link without the text of the response', async () => {
            const linkHeaders: Record<string, string> = { 'www-authenticate': 'Bearer resource_metadata="/prm"' }
            fetchStub.callsFake(async () => ({
                ok: false,
                status: 404,
                headers: { get: (name: string) => linkHeaders[name] ?? null },
                text: async () => 'text of the response',
            }))

            await (OAuthClient as any).discoverAS(serverWithCredentials)

            const lines = logLines()
            expect(lines).to.include(
                'OAuth: WWW-Authenticate discovery failed — HTTP 404@https://mcp.example.com (resource metadata)'
            )
            expect(lines.join('\n')).to.not.include('text of the response')
        })

        it('logs resource metadata without an authorization server without them', async () => {
            serve(
                { 'https://alice:s3cret@mcp.example.com/prm': { resource: 'https://mcp.example.com/mcp' } },
                { 'www-authenticate': 'Bearer resource_metadata="/prm"' }
            )

            await (OAuthClient as any).discoverAS(serverWithCredentials)

            expect(logLines()).to.include(
                'OAuth: WWW-Authenticate discovery failed — resource_metadata at https://mcp.example.com lacked authorization_server(s)'
            )
        })

        it('logs an authorization server without metadata without them', async () => {
            serve(
                {
                    'https://alice:s3cret@mcp.example.com/prm': {
                        resource: 'https://mcp.example.com/mcp',
                        authorization_servers: ['https://alice:s3cret@as.example.com/tenant?api_key=k123'],
                    },
                },
                { 'www-authenticate': 'Bearer resource_metadata="/prm"' }
            )

            await (OAuthClient as any).discoverAS(serverWithCredentials)

            expect(logLines()).to.include(
                'OAuth: no well-known on https://as.example.com, falling back to static endpoints'
            )
        })
    })

    describe('log lines of discovery for an MCP server URL with a path', () => {
        const serverWithPath = new URL('https://mcp.example.com/s/SECRET/mcp')
        const pathAwareOfPath = 'https://mcp.example.com/.well-known/oauth-protected-resource/s/SECRET/mcp'
        // A relative link resolves against the MCP server URL, so it holds the path
        const linkHeader = { 'www-authenticate': 'Bearer resource_metadata="prm"' }
        const link = 'https://mcp.example.com/s/SECRET/prm'
        let warn: sinon.SinonSpy
        let error: sinon.SinonSpy

        beforeEach(() => {
            warn = sinon.spy(fakeLogger as any, 'warn')
            error = sinon.spy(fakeLogger as any, 'error')
        })

        /** Every info, warn and error line, checked for the path of the MCP server URL */
        function logLines(): string[] {
            const lines = [...info.getCalls(), ...warn.getCalls(), ...error.getCalls()].map(call =>
                String(call.args[0])
            )
            for (const line of lines) {
                expect(line).to.not.include('SECRET')
            }
            return lines
        }

        /** The error of a discovery that fails with a refusal, checked for the path of the MCP server URL */
        async function discoveryError(rs: URL = serverWithPath): Promise<Error> {
            const error = await rejectionOf((OAuthClient as any).discoverAS(rs))
            expect(error.message).to.not.include('SECRET')
            return error
        }

        it('logs ignored path-aware resource metadata with the origin only', async () => {
            serve({ [pathAwareOfPath]: { resource: 'https://other.example.com/mcp' } })

            await discoveryError()

            expect(logLines()).to.include(pathAwareIgnored)
        })

        it('logs ignored root resource metadata with the origin only', async () => {
            serve({ [rootPrm]: { resource: 'https://other.example.com/mcp' } })

            await discoveryError()

            expect(logLines()).to.include(
                'OAuth: ignoring the root resource metadata at https://mcp.example.com: its resource is not the MCP server URL'
            )
        })

        it('labels the only resource metadata URL of an MCP server URL without a path as root', async () => {
            serve({ [rootPrm]: { resource: 'https://other.example.com/mcp' } })

            await discoveryError(new URL('https://mcp.example.com'))

            const ignored = logLines().filter(line => /^OAuth: ignoring the \S+ resource metadata at /.test(line))
            expect(ignored).to.deep.equal([
                'OAuth: ignoring the root resource metadata at https://mcp.example.com: its resource is not the MCP server URL',
            ])
        })

        it('logs the synthesized endpoints with the origin only when every step fails', async () => {
            serve({})

            const meta = await (OAuthClient as any).discoverAS(serverWithPath)

            // The endpoints keep the path; only the log line leaves it out
            expect(meta.token_endpoint).to.equal('https://mcp.example.com/s/SECRET/mcp/access_token')
            expect(logLines()).to.include(
                'OAuth: all discovery failed, synthesizing endpoints from the path of the MCP server at https://mcp.example.com'
            )
        })

        it('logs a failed request for a resource metadata link with the origin only', async () => {
            serve({}, linkHeader)

            await (OAuthClient as any).discoverAS(serverWithPath)

            expect(fetchStub.getCalls().some(c => c.args[0] === link)).to.be.true
            expect(logLines()).to.include(
                'OAuth: WWW-Authenticate discovery failed — HTTP 404@https://mcp.example.com (resource metadata)'
            )
        })

        it('logs resource metadata of a link for another resource with the origin only', async () => {
            serve({ [link]: { resource: 'https://other.example.com/mcp' } }, linkHeader)

            await discoveryError()

            expect(logLines()).to.include(
                'OAuth: WWW-Authenticate discovery failed — the resource of the resource metadata at https://mcp.example.com is not the MCP server URL'
            )
        })

        it('logs resource metadata of a link without an authorization server with the origin only', async () => {
            serve({ [link]: { resource: serverWithPath.href } }, linkHeader)

            await (OAuthClient as any).discoverAS(serverWithPath)

            expect(logLines()).to.include(
                'OAuth: WWW-Authenticate discovery failed — resource_metadata at https://mcp.example.com lacked authorization_server(s)'
            )
        })

        it('logs an authorization server on the MCP server URL with the origin only', async () => {
            serve(
                {
                    [link]: { resource: serverWithPath.href, authorization_servers: [serverWithPath.href] },
                    'https://mcp.example.com/.well-known/oauth-authorization-server/s/SECRET/mcp': {
                        issuer: 'https://other.example.com',
                        authorization_endpoint: 'https://mcp.example.com/authorize',
                        token_endpoint: 'https://mcp.example.com/token',
                    },
                },
                linkHeader
            )

            const error = await discoveryError()

            // The authorization server of the link has no metadata of its issuer, so discovery ends with that refusal
            // and does not fall back to static endpoints
            const issuerRefusal =
                'OAuth: the issuer of the authorization server metadata at https://mcp.example.com is not the authorization server it was requested for'
            expect(error.message).to.equal(issuerRefusal)
            const lines = logLines()
            expect(lines).to.include.members([
                'OAuth: ignoring the authorization server metadata at https://mcp.example.com: its issuer is not the authorization server it was requested for',
                `OAuth: discovery found no usable metadata after a refusal — ${issuerRefusal}`,
            ])
            expect(lines).to.not.include(
                'OAuth: no well-known on https://mcp.example.com, falling back to static endpoints'
            )
        })

        it('names the origin and the label, not the path, in the error of a failed JSON request', async () => {
            serve({})

            await (OAuthClient as any).json(link, serverWithPath, 'resource metadata').then(
                () => expect.fail('should have thrown'),
                (e: Error) => expect(e.message).to.equal('HTTP 404@https://mcp.example.com (resource metadata) — ')
            )
        })
    })

    describe('issuer of the authorization server metadata', () => {
        const endpoints = {
            authorization_endpoint: 'https://auth.example.com/authorize',
            token_endpoint: 'https://auth.example.com/token',
        }
        const cases: [string, unknown, boolean][] = [
            ['https://auth.example.com', 'https://auth.example.com', true],
            ['https://auth.example.com', 'https://auth.example.com/', true],
            ['https://auth.example.com', 'https://AUTH.example.com:443', true],
            ['https://auth.example.com', 'https://auth.example.com/tenant', false],
            ['https://auth.example.com', 'https://other.example.com', false],
            ['https://auth.example.com', 'http://auth.example.com', false],
            ['https://auth.example.com', 'https://auth.example.com?x=1', false],
            ['https://auth.example.com', 'not a url', false],
            ['https://auth.example.com', undefined, false],
            ['https://auth.example.com/tenant', 'https://auth.example.com/tenant', true],
            ['https://auth.example.com/tenant', 'https://auth.example.com/tenant/', true],
            ['https://auth.example.com/tenant', 'https://auth.example.com', false],
        ]
        for (const [asUrl, issuer, accepted] of cases) {
            it(`${accepted ? 'accepts' : 'ignores'} the issuer ${String(issuer)} for ${asUrl}`, async () => {
                const path = new URL(asUrl).pathname.replace(/\/$/, '')
                const url = `https://auth.example.com/.well-known/oauth-authorization-server${path}`
                serve({ [url]: { issuer, ...endpoints } })

                const meta = await (OAuthClient as any).discoverAuthorizationServerMetadata(new URL(asUrl), server)

                expect(meta).to.deep.equal(accepted ? { issuer, ...endpoints } : undefined)
                expect(
                    info.calledWith(
                        'OAuth: ignoring the authorization server metadata at https://auth.example.com: its issuer is not the authorization server it was requested for'
                    )
                ).to.equal(!accepted)
            })
        }

        it('tries the next metadata URL after metadata of another issuer', async () => {
            const meta = { issuer: 'https://auth.example.com', ...endpoints }
            serve({
                'https://auth.example.com/.well-known/oauth-authorization-server': {
                    ...meta,
                    issuer: 'https://other.example.com',
                },
                'https://auth.example.com/.well-known/openid-configuration': meta,
            })

            expect(
                await (OAuthClient as any).discoverAuthorizationServerMetadata(
                    new URL('https://auth.example.com'),
                    server
                )
            ).to.deep.equal(meta)
        })

        it('needs the issuer of the MCP server origin for metadata on the MCP server', async () => {
            serve({
                'https://mcp.example.com/.well-known/oauth-authorization-server': {
                    issuer: 'https://auth.example.com',
                    ...endpoints,
                },
            })

            const error = await rejectionOf((OAuthClient as any).discoverAS(server))

            expect(error.message).to.equal(
                'OAuth: the issuer of the authorization server metadata at https://mcp.example.com is not the authorization server it was requested for'
            )
        })

        it('finds the metadata of an authorization server with a path from the WWW-Authenticate header', async () => {
            const meta = {
                issuer: 'https://as.example.com/tenant',
                authorization_endpoint: 'https://as.example.com/tenant/authorize',
                token_endpoint: 'https://as.example.com/tenant/token',
            }
            serve({ 'https://as.example.com/.well-known/oauth-authorization-server/tenant': meta })

            const result = await (OAuthClient as any).fetchASFromResourceMeta(
                { resource: server.href, authorization_server: 'https://as.example.com/tenant' },
                'https://mcp.example.com/prm',
                server
            )

            expect(result).to.deep.equal(meta)
        })

        it('checks the issuer for an authorization server from the WWW-Authenticate header', async () => {
            for (const [issuer, used] of [
                ['https://other.example.com', false],
                ['https://auth.example.com', true],
            ] as const) {
                serve({
                    'https://auth.example.com/.well-known/oauth-authorization-server': { issuer, ...endpoints },
                })

                const result = await (OAuthClient as any)
                    .fetchASFromResourceMeta(
                        { resource: server.href, authorization_server: 'https://auth.example.com' },
                        'https://mcp.example.com/prm',
                        server
                    )
                    .catch((e: Error) => e)

                // Without metadata of the right issuer, it fails with the issuer refusal in place of static endpoints
                if (used) {
                    expect(result).to.deep.equal({ issuer, ...endpoints })
                } else {
                    expect(result.message).to.equal(
                        'OAuth: the issuer of the authorization server metadata at https://auth.example.com is not the authorization server it was requested for'
                    )
                }
            }
        })

        it('falls back to static endpoints of an authorization server from the WWW-Authenticate header without metadata', async () => {
            serve({})

            const meta = await (OAuthClient as any).fetchASFromResourceMeta(
                { resource: server.href, authorization_server: 'https://auth.example.com' },
                'https://mcp.example.com/prm',
                server
            )

            // Only requests that fail, and no refusal, so the endpoints are built from the authorization server URL
            expect(meta).to.deep.equal({
                authorization_endpoint: 'https://auth.example.com/authorize',
                token_endpoint: 'https://auth.example.com/access_token',
            })
        })

        it('ends discovery with the refusal of the WWW-Authenticate path without trying the next step', async () => {
            serve(
                {
                    'https://meta.example.com/prm': {
                        resource: server.href,
                        authorization_servers: ['https://auth.example.com'],
                    },
                    'https://auth.example.com/.well-known/oauth-authorization-server': {
                        issuer: 'https://other.example.com',
                        ...endpoints,
                    },
                    // Metadata on the MCP server origin, which step 3 would find
                    'https://mcp.example.com/.well-known/oauth-authorization-server': {
                        issuer: 'https://mcp.example.com',
                        ...endpoints,
                    },
                },
                { 'www-authenticate': 'Bearer resource_metadata="https://meta.example.com/prm"' }
            )

            const error = await rejectionOf((OAuthClient as any).discoverAS(server))

            expect(error.message).to.equal(
                'OAuth: the issuer of the authorization server metadata at https://auth.example.com is not the authorization server it was requested for'
            )
            const step3 = 'https://mcp.example.com/.well-known/oauth-authorization-server'
            expect(fetchStub.getCalls().some(c => c.args[0] === step3)).to.be.false
        })
    })
})
