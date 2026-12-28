/*!
 * Copyright Amazon.com, Inc. or its affiliates.
 * All Rights Reserved. SPDX-License-Identifier: Apache-2.0
 */

import * as crypto from 'crypto'
import { promises as dns } from 'dns'
import * as path from 'path'
import { URL, URLSearchParams } from 'url'
import * as http from 'http'
import * as https from 'https'
import { isIPv4, isIPv6, LookupFunction } from 'net'
import * as os from 'os'
import * as tls from 'tls'
import * as zlib from 'zlib'
import { Readable } from 'stream'
import { Logger, Workspace, Lsp } from '@aws/language-server-runtimes/server-interface'
import { checkResourceAllowed, resourceUrlFromServerUrl } from '@modelcontextprotocol/sdk/shared/auth-utils.js'

interface Token {
    access_token: string
    expires_in: number
    refresh_token?: string
    obtained_at: number
    /** The token endpoint that issued the token. A refresh sends the refresh token only to that endpoint. */
    token_endpoint?: string
}

interface Meta {
    issuer?: string
    authorization_endpoint: string
    token_endpoint: string
    registration_endpoint?: string
    scopes_supported?: string[]
    token_endpoint_auth_methods_supported?: string[]
}

interface Registration {
    client_id: string
    client_secret?: string
    expires_at?: number
    redirect_uri: string
    token_endpoint_auth_method?: string
    /**
     * The token endpoint of the authorization server that issued the registration. The registration is used only
     * with that token endpoint, so that its client secret does not go to another server.
     */
    token_endpoint?: string
}

/**
 * Where an address is, for the check of the URLs that an MCP server supplies during an OAuth sign-in (see
 * OAuthClient.assertAllowedTarget). 'blocked' covers addresses that an MCP server may not send the client to on a
 * host other than its own.
 */
type AddressScope = 'public' | 'private' | 'loopback' | 'blocked'

/** The scopes that an MCP server can have, which decide where it may send the client */
type ServerScope = Exclude<AddressScope, 'blocked'>

/** Order of the scopes that an MCP server may send the client to. A higher rank is closer to this computer. */
const SCOPE_RANK: Record<ServerScope, number> = { public: 0, private: 1, loopback: 2 }

/** Redirects that the client follows for one discovery request */
const MAX_DISCOVERY_REDIRECTS = 5

/** The endpoints that a sign-in pins. A cached client registration is reused only while all of them stay the same. */
const PINNED_ENDPOINTS = ['authorization_endpoint', 'token_endpoint', 'registration_endpoint'] as const

/** Idle time of a request connection after which the request fails */
const REQUEST_TIMEOUT_MS = 300_000

/** Time to open a connection, until the TLS handshake completes for HTTPS */
const CONNECT_TIMEOUT_MS = 10_000

/** The largest response body, after decoding, that the client reads */
const MAX_BODY_BYTES = 1024 * 1024

/** The HTTP statuses of a redirect */
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])

/** A request of fetchCompat. 'manual' returns a redirect response, 'error' fails on it. */
interface HttpRequest {
    method?: string
    headers?: Record<string, string>
    body?: string | URLSearchParams
    redirect: 'manual' | 'error'
}

/** The parts of a fetch Response that this client reads */
interface HttpResponse {
    ok: boolean
    status: number
    headers: { get(name: string): string | null }
    body: { cancel(): Promise<void> }
    text(): Promise<string>
    json(): Promise<any>
}

function ipv4Scope([a, b, c]: number[]): AddressScope {
    if (a === 127) {
        return 'loopback'
    }
    // "This network", link-local, multicast, reserved and broadcast
    if (a === 0 || (a === 169 && b === 254) || a >= 224) {
        return 'blocked'
    }
    if (
        a === 10 ||
        (a === 172 && b >= 16 && b <= 31) ||
        (a === 192 && b === 168) ||
        (a === 100 && b >= 64 && b <= 127) || // shared address space (carrier-grade NAT)
        (a === 192 && b === 0 && c === 0) || // IETF protocol assignments
        (a === 198 && (b === 18 || b === 19)) // benchmarking
    ) {
        return 'private'
    }
    return 'public'
}

/** The eight 16-bit groups of an IPv6 address, or undefined if the text is not one */
function ipv6Groups(address: string): number[] | undefined {
    let host: string
    try {
        // The URL parser writes the address in canonical form, with an embedded IPv4 address in hexadecimal
        host = new URL(`http://[${address.replace(/%.*$/, '')}]/`).hostname.slice(1, -1)
    } catch {
        return undefined
    }
    const [head, tail] = host.split('::')
    const left = head ? head.split(':') : []
    const right = tail ? tail.split(':') : []
    const zeros = tail === undefined ? 0 : 8 - left.length - right.length
    const groups = [...left, ...Array<string>(Math.max(zeros, 0)).fill('0'), ...right].map(g => parseInt(g, 16))
    return groups.length === 8 && groups.every(g => g >= 0 && g <= 0xffff) ? groups : undefined
}

function ipv6Scope(g: number[]): AddressScope {
    if (g.every(x => x === 0)) {
        return 'blocked' // unspecified
    }
    if (g.slice(0, 7).every(x => x === 0) && g[7] === 1) {
        return 'loopback'
    }
    if (g[0] === 0x64 && g[1] === 0xff9b && g[2] === 1) {
        return 'blocked' // local-use NAT64 (64:ff9b:1::/48)
    }
    const embedsIPv4 =
        (g.slice(0, 5).every(x => x === 0) && (g[5] === 0xffff || g[5] === 0)) || // IPv4-mapped and IPv4-compatible
        (g[0] === 0x64 && g[1] === 0xff9b && g.slice(2, 6).every(x => x === 0)) // NAT64
    if (embedsIPv4) {
        return ipv4Scope([g[6] >> 8, g[6] & 0xff, g[7] >> 8, g[7] & 0xff])
    }
    if ((g[0] & 0xffc0) === 0xfe80 || (g[0] & 0xff00) === 0xff00) {
        return 'blocked' // link-local, multicast
    }
    if ((g[0] & 0xfe00) === 0xfc00 || (g[0] & 0xffc0) === 0xfec0) {
        return 'private' // unique local, site-local
    }
    return 'public'
}

/** The scope of an IP address, or undefined if the text is not an IP address */
function addressScope(address: string): AddressScope | undefined {
    if (isIPv4(address)) {
        return ipv4Scope(address.split('.').map(Number))
    }
    const groups = isIPv6(address) ? ipv6Groups(address) : undefined
    return groups ? ipv6Scope(groups) : undefined
}

/** A URL host name without the brackets of an IPv6 address, without a final dot, in lower case */
function bareHost(hostname: string): string {
    return hostname
        .replace(/^\[(.*)\]$/, '$1')
        .replace(/\.$/, '')
        .toLowerCase()
}

/** Whether a bare host is `localhost` or a name under `.localhost` */
function isLocalhostName(host: string): boolean {
    return host === 'localhost' || host.endsWith('.localhost')
}

/** The scope of a bare host that is an IP address or a localhost name, or undefined for another host name */
function literalScope(host: string): AddressScope | undefined {
    if (isLocalhostName(host)) {
        return 'loopback'
    }
    return addressScope(host)
}

/** The origin of a URL for a log line. Any part after the host can hold a token, so only the origin is included. */
function urlForLog(url: string | URL): string {
    return new URL(String(url)).origin
}

/**
 * The reason of a failed metadata or token request for a log line, without text of the response body. A message in
 * the form of an HTTP error of OAuthClient.json gives the part before the response text: the status, the origin and
 * the label. A SyntaxError, which in these requests only JSON.parse of the response body throws, gives a fixed text,
 * because its message can hold the start of the body. Any other error gives its message, and a value that is not an
 * Error gives its text.
 */
function failureForLog(e: unknown): string {
    if (e instanceof SyntaxError) {
        return 'the response is not valid JSON'
    }
    const message = e instanceof Error ? e.message : String(e)
    // OAuthClient.json: `HTTP <status>@<origin> (<label>) — <response text>`
    return /^HTTP \d+@\S+ \([^)]*\)(?= — )/.exec(message)?.[0] ?? message
}

/**
 * The error of a check that refuses a URL or metadata: a URL that assertSecureEndpoint or the address checks refuse, a
 * discovery redirect that is not followed, or metadata for another resource or issuer. Discovery
 * (OAuthClient.discoverAS) keeps these errors.
 */
export class OAuthRefusalError extends Error {}

/**
 * The error of a discovery that found no usable metadata after a refusal (OAuthRefusalError), in place of the static
 * endpoints, which have no registration endpoint. It is a refusal too: its message is the message of the first
 * refusal, which is its cause.
 */
export class DiscoveryRefusedError extends OAuthRefusalError {}

/**
 * The MCP server URL for the OAuth `resource` parameter: a copy without its user name, password and fragment. The
 * path and query are kept, as in resourceUrlFromServerUrl of the MCP SDK (RFC 8707 section 2 allows a query), so the
 * authorization server receives the query of the MCP server URL.
 */
function resourceParameter(rs: URL): string {
    const resource = resourceUrlFromServerUrl(rs)
    resource.username = ''
    resource.password = ''
    return resource.toString()
}

/**
 * The body of a response, decoded by its content encoding, and the encoding that was decoded, if any. Throws for an
 * encoding that the client cannot decode.
 */
function decodedBody(response: http.IncomingMessage): { body: Readable; decoded?: string } {
    const encoding = String(response.headers['content-encoding'] ?? '')
        .trim()
        .toLowerCase()
    const decoder =
        encoding === 'gzip' || encoding === 'x-gzip'
            ? zlib.createGunzip()
            : encoding === 'deflate'
              ? zlib.createInflate()
              : encoding === 'br'
                ? zlib.createBrotliDecompress()
                : undefined
    if (decoder) {
        return { body: response.pipe(decoder), decoded: encoding }
    }
    if (encoding === '' || encoding === 'identity') {
        return { body: response }
    }
    throw new Error(`OAuth: the response has the content encoding ${encoding.slice(0, 50)}, which is not supported`)
}

/**
 * The scopes of resolved addresses. An address that addressScope cannot classify counts as blocked. Undefined for an
 * empty list.
 */
function scopesOf(addresses: { address: string }[]): AddressScope[] | undefined {
    return addresses.length > 0 ? addresses.map(a => addressScope(a.address) ?? 'blocked') : undefined
}

/** The scope of a target with these scopes: 'blocked' if any is blocked, else the one closest to this computer */
function closestScope(scopes: AddressScope[] | undefined): AddressScope | undefined {
    if (scopes === undefined) {
        return undefined
    }
    if (scopes.includes('blocked')) {
        return 'blocked'
    }
    return (scopes as Exclude<AddressScope, 'blocked'>[]).reduce<Exclude<AddressScope, 'blocked'> | undefined>(
        (closest, s) => (closest === undefined || SCOPE_RANK[s] > SCOPE_RANK[closest] ? s : closest),
        undefined
    )
}

export class OAuthClient {
    private static logger: Logger
    private static workspace: Workspace
    private static lsp: Lsp

    /**
     * The scope of the MCP server for each running getValidAccessToken call, keyed by the URL object of the call.
     * serverScope finds it on first use and reuses it for the rest of the call.
     */
    private static readonly callServerScopes = new WeakMap<URL, Promise<ServerScope> | undefined>()

    public static initialize(ws: Workspace, logger: Logger, lsp: Lsp): void {
        this.workspace = ws
        this.logger = logger
        this.lsp = lsp
    }

    /**
     * Return a valid Bearer token, reusing cache or refresh-token if possible,
     * otherwise (when interactive) driving one PKCE flow that may launch a browser.
     */
    public static async getValidAccessToken(
        mcpBase: URL,
        opts: { interactive?: boolean } = { interactive: false }
    ): Promise<string | undefined> {
        const interactive = opts?.interactive === true
        // A URL object of this call only, so that every check of this call uses one scope of the MCP server
        mcpBase = new URL(mcpBase.href)
        this.callServerScopes.set(mcpBase, undefined)
        const key = this.computeKey(mcpBase)
        const regPath = path.join(this.cacheDir, `${key}.registration.json`)
        const tokPath = path.join(this.cacheDir, `${key}.token.json`)
        const metaPath = path.join(this.cacheDir, `${key}.meta.json`)

        // Silent branch: try cached token, then refresh, never opens a browser
        if (!interactive) {
            const cachedTok = await this.read<Token>(tokPath)
            if (cachedTok) {
                const expiry = cachedTok.obtained_at + cachedTok.expires_in * 1000
                if (Date.now() < expiry) {
                    this.logger.info('OAuth: using still-valid cached token (silent)')
                    return cachedTok.access_token
                }
                this.logger.info('OAuth: cached token expired, trying refresh (silent)')
            }

            // A silent refresh uses only the endpoints and the client registration of the last sign-in in the
            // browser, so the refresh token goes only to the token endpoint that the user signed in with. With
            // nothing pinned, for example for a token cached before pinning existed, nothing is sent and the user
            // signs in in the browser once.
            if (cachedTok?.refresh_token) {
                const refreshed = await this.refreshWithPinnedEndpoints(
                    await this.readPinnedMeta(metaPath),
                    regPath,
                    mcpBase,
                    cachedTok
                )
                if (refreshed) {
                    await this.write(tokPath, refreshed)
                    this.logger.info('OAuth: refresh grant succeeded (silent)')
                    return refreshed.access_token
                }
            }

            return undefined
        }

        // Interactive branch: may open a browser (PKCE)
        let server: http.Server | null = null
        let redirectUri: string
        const savedReg = await this.read<Registration>(regPath)
        if (savedReg) {
            const port = Number(new URL(savedReg.redirect_uri).port)
            const normalized = `http://localhost:${port}/oauth/callback`
            server = http.createServer()
            try {
                await this.listen(server, port, 'localhost')
                redirectUri = normalized
            } catch (e: any) {
                if (e.code === 'EADDRINUSE') {
                    try {
                        server.close()
                    } catch {
                        /* ignore */
                    }
                    this.logger.warn(`OAuth: port ${port} in use, falling back to new random port`)
                    // The saved registration stays: the refresh below can still use it, and a sign-in in the browser
                    // registers a client for the new port (obtainClient)
                    ;({ server, redirectUri } = await this.buildCallbackServer())
                } else {
                    throw e
                }
            }
        } else {
            ;({ server, redirectUri } = await this.buildCallbackServer())
        }

        try {
            const cached = await this.read<Token>(tokPath)
            if (cached) {
                const expiry = cached.obtained_at + cached.expires_in * 1000
                if (Date.now() < expiry) {
                    this.logger.info('OAuth: using still-valid cached token')
                    return cached.access_token
                }
            }

            // Try the refresh token before opening a browser, but only with the endpoints and the client
            // registration of the last sign-in, so the refresh token goes only to the token endpoint that the
            // user signed in with.
            const pinned = await this.readPinnedMeta(metaPath)
            if (cached?.refresh_token) {
                const refreshed = await this.refreshWithPinnedEndpoints(pinned, regPath, mcpBase, cached)
                if (refreshed) {
                    await this.write(tokPath, refreshed)
                    this.logger.info('OAuth: refresh grant succeeded')
                    return refreshed.access_token
                }
            }

            const meta = await this.discoverAS(mcpBase)
            const changed = pinned ? this.changedEndpoints(pinned, meta) : []
            if (changed.length > 0) {
                this.logger.info(
                    `OAuth: the ${changed.join(', ')} changed since the last sign-in; the cached client registration is not reused`
                )
            }

            // Use scopes from discovery metadata, fall back to OIDC defaults
            const scopes =
                meta.scopes_supported && meta.scopes_supported.length > 0
                    ? meta.scopes_supported
                    : ['openid', 'offline_access']

            // Check the token and authorization endpoints before the client registration, so that a sign-in that these
            // checks refuse registers no client
            await this.assertSignInTargets(meta, mcpBase)
            const reg = await this.obtainClient(meta, regPath, scopes, redirectUri, mcpBase, pinned)

            // PKCE flow in the browser. The token, the client registration and the endpoints found now are saved only
            // after it succeeds, each with the token endpoint, so that a failed sign-in leaves those of the last one and
            // a refresh can check that they belong together.
            const fresh = await this.pkceGrant(meta, reg, mcpBase, scopes, redirectUri, server)
            await this.write(tokPath, { ...fresh, token_endpoint: meta.token_endpoint })
            await this.write(regPath, { ...reg, token_endpoint: meta.token_endpoint })
            await this.write(metaPath, meta)
            return fresh.access_token
        } finally {
            if (server) {
                await new Promise<void>(res => server!.close(() => res()))
            }
        }
    }

    /** Spin up a one-time HTTP listener on localhost:randomPort */
    private static async buildCallbackServer(): Promise<{ server: http.Server; redirectUri: string }> {
        const server = http.createServer()
        await this.listen(server, 0, 'localhost')
        const port = (server.address() as any).port as number
        return { server, redirectUri: `http://localhost:${port}/oauth/callback` }
    }

    /** The names of the pinned endpoints that differ between two sets of endpoints, such as 'token endpoint' */
    private static changedEndpoints(pinned: Meta, meta: Meta): string[] {
        return PINNED_ENDPOINTS.filter(name => pinned[name] !== meta[name]).map(name => name.replace('_', ' '))
    }

    /** The port of a callback URI, or undefined when the URI does not parse */
    private static callbackPort(uri: string): string | undefined {
        try {
            return new URL(uri).port
        } catch {
            return undefined
        }
    }

    /**
     * The endpoints pinned at the last sign-in, or undefined when none were pinned (a token cached before
     * pinning existed) or when the pinned token endpoint fails validateTokenEndpoint.
     */
    private static async readPinnedMeta(metaPath: string): Promise<Meta | undefined> {
        const pinned = await this.read<Meta>(metaPath)
        if (!pinned?.token_endpoint) {
            return undefined
        }
        try {
            this.validateTokenEndpoint(pinned.token_endpoint)
            return pinned
        } catch (e) {
            this.logger.warn(
                `OAuth: ignoring invalid pinned token endpoint — ${e instanceof Error ? e.message : String(e)}`
            )
            return undefined
        }
    }

    /**
     * One refresh_token grant, for a silent refresh or before a sign-in in the browser, with the pinned endpoints and
     * the client registration on disk only. Returns undefined, and sends nothing, when no valid endpoints were pinned,
     * no registration is saved, or the registration or the token was issued for another token endpoint than the
     * pinned one. Also returns undefined when the grant fails. This never falls back to discovery, and it never changes
     * the pin: only a sign-in in the browser pins endpoints, so a token cached before pinning existed needs one sign-in
     * in the browser.
     */
    private static async refreshWithPinnedEndpoints(
        pinned: Meta | undefined,
        regPath: string,
        mcpBase: URL,
        token: Token
    ): Promise<Token | undefined> {
        const reg = await this.read<Registration>(regPath)
        if (!pinned || !reg || !token.refresh_token) {
            this.logger.info('OAuth: no valid pinned endpoints or client registration; skipping the refresh grant')
            return undefined
        }
        // A token or a registration that records its token endpoint is used only with that endpoint
        const issuedFor = [reg.token_endpoint, token.token_endpoint]
        if (issuedFor.some(endpoint => endpoint !== undefined && endpoint !== pinned.token_endpoint)) {
            this.logger.info(
                'OAuth: the client registration or the token is for another token endpoint; skipping the refresh grant'
            )
            return undefined
        }
        try {
            const refreshed = await this.refreshGrant(pinned, reg, mcpBase, token.refresh_token)
            // An authorization server can answer a refresh without a new refresh token. The current one then stays valid.
            return (
                refreshed && {
                    ...refreshed,
                    refresh_token: refreshed.refresh_token ?? token.refresh_token,
                    token_endpoint: pinned.token_endpoint,
                }
            )
        } catch (e) {
            this.logger.warn(`OAuth: refresh grant with the pinned endpoints failed — ${failureForLog(e)}`)
            return undefined
        }
    }

    /**
     * Discover OAuth endpoints using the following chain (aligned with MCP SDK):
     * 1. RFC 9728 Protected Resource Metadata
     * 2. WWW-Authenticate header resource_metadata link
     * 3. RFC 8414 / OIDC well-known endpoints on the resource server
     * 4. Fallback to synthesized static endpoints
     * Where it would return static endpoints, at the end of step 2 or at step 4, a discovery that met a refusal
     * (OAuthRefusalError) throws a DiscoveryRefusedError with the message of the first one instead (staticEndpoints).
     */
    private static async discoverAS(rs: URL): Promise<Meta> {
        const refusals: OAuthRefusalError[] = []
        // Step 1: RFC 9728 Protected Resource Metadata
        try {
            const prm = await this.discoverProtectedResourceMetadata(rs, refusals)
            if (prm) {
                const asUrl = prm.authorization_servers?.[0]
                if (asUrl) {
                    this.assertSecureEndpoint(String(asUrl), 'authorization server')
                    const asMeta = await this.discoverAuthorizationServerMetadata(new URL(asUrl), rs, refusals)
                    if (asMeta) {
                        if (!asMeta.scopes_supported && prm.scopes_supported) {
                            asMeta.scopes_supported = prm.scopes_supported
                        }
                        return asMeta
                    }
                }
            }
        } catch (e) {
            this.logger.info(`OAuth: RFC 9728 discovery failed — ${e instanceof Error ? e.message : String(e)}`)
            this.noteRefusal(refusals, e)
        }

        // Step 2: HEAD → WWW-Authenticate → resource_metadata link
        try {
            const h = await this.discoveryFetch(rs.toString(), rs, 'MCP server', { method: 'HEAD' })
            const header = h.headers.get('www-authenticate') || ''
            await h.body?.cancel()
            const m = /resource_metadata=(?:"([^"]+)"|([^,\s]+))/i.exec(header)
            if (m) {
                const metaUrl = new URL(m[1] || m[2], rs)
                // Match well-known discovery on the configured origin; other origins keep the HTTPS/loopback rule.
                if (metaUrl.origin !== rs.origin) {
                    this.assertSecureEndpoint(metaUrl.toString(), 'resource metadata')
                }
                const raw = await this.json<any>(metaUrl.toString(), rs, 'resource metadata')
                if (!this.resourceMatches(raw?.resource, rs)) {
                    throw new OAuthRefusalError(
                        `the resource of the resource metadata at ${urlForLog(metaUrl)} is not the MCP server URL`
                    )
                }
                return await this.fetchASFromResourceMeta(raw, metaUrl.toString(), rs, refusals)
            }
        } catch (e) {
            // staticEndpoints ended the discovery with a refusal, so the next step is not tried
            if (e instanceof DiscoveryRefusedError) {
                throw e
            }
            this.logger.info(`OAuth: WWW-Authenticate discovery failed — ${failureForLog(e)}`)
            this.noteRefusal(refusals, e)
        }

        // Step 3: Well-known endpoints on the resource server
        const asMeta = await this.discoverAuthorizationServerMetadata(new URL('/', rs), rs, refusals)
        if (asMeta) {
            return asMeta
        }

        // Step 4: Fallback to static endpoints
        const base = (rs.origin + rs.pathname).replace(/\/+$/, '')
        const endpoints = this.staticEndpoints(base, refusals)
        this.logger.warn(
            `OAuth: all discovery failed, synthesizing endpoints from the path of the MCP server at ${rs.origin}`
        )
        return endpoints
    }

    /** Adds `e` to `refusals` if it is an OAuthRefusalError */
    private static noteRefusal(refusals: OAuthRefusalError[], e: unknown): void {
        if (e instanceof OAuthRefusalError) {
            refusals.push(e)
        }
    }

    /**
     * The static endpoints under `base`, which discovery falls back to and which have no registration endpoint. When
     * `refusals`, the refusals that the discovery met, is not empty, logs and throws a DiscoveryRefusedError with the
     * message of the first one instead, so that the sign-in fails with that reason.
     */
    private static staticEndpoints(base: string, refusals: readonly OAuthRefusalError[]): Meta {
        const [first] = refusals
        if (first) {
            this.logger.warn(`OAuth: discovery found no usable metadata after a refusal — ${failureForLog(first)}`)
            throw new DiscoveryRefusedError(first.message, { cause: first })
        }
        return {
            authorization_endpoint: `${base}/authorize`,
            token_endpoint: `${base}/access_token`,
        }
    }

    /**
     * RFC 9728: Discover OAuth Protected Resource Metadata.
     * Tries path-aware URL first, then root fallback. Adds the refusals of checks to `refusals`.
     */
    private static async discoverProtectedResourceMetadata(
        rs: URL,
        refusals: OAuthRefusalError[] = []
    ): Promise<any | undefined> {
        const pathname = rs.pathname.endsWith('/') ? rs.pathname.slice(0, -1) : rs.pathname
        const hasPath = pathname !== '' && pathname !== '/'
        // The kind of each URL names it in the log lines, which leave out the path
        const urlsToTry = [
            {
                url: new URL(`/.well-known/oauth-protected-resource${pathname}`, rs.origin).toString(),
                kind: hasPath ? 'path-aware' : 'root',
            },
        ]
        if (hasPath) {
            urlsToTry.push({
                url: new URL('/.well-known/oauth-protected-resource', rs.origin).toString(),
                kind: 'root',
            })
        }

        for (const { url, kind } of urlsToTry) {
            let prm: any
            try {
                const resp = await this.discoveryFetch(url, rs, 'resource metadata', {
                    headers: { 'MCP-Protocol-Version': '2025-03-26' },
                })
                if (!resp.ok) {
                    await resp.body?.cancel()
                    continue
                }
                prm = await resp.json()
            } catch (e) {
                this.logger.info(
                    `OAuth: ignoring the ${kind} resource metadata at ${urlForLog(url)} — ${failureForLog(e)}`
                )
                this.noteRefusal(refusals, e)
                continue // Try next URL
            }
            if (this.resourceMatches(prm?.resource, rs)) {
                return prm
            }
            this.logger.info(
                `OAuth: ignoring the ${kind} resource metadata at ${urlForLog(url)}: its resource is not the MCP server URL`
            )
            refusals.push(
                new OAuthRefusalError(
                    `OAuth: the resource of the ${kind} resource metadata at ${urlForLog(url)} is not the MCP server URL`
                )
            )
        }
        return undefined
    }

    /**
     * Whether the `resource` of protected resource metadata (RFC 9728 section 3.3) covers the MCP server at `rs`,
     * by the rule of the MCP SDK: the same origin, and a path that is the path of `rs` or a parent of it.
     */
    private static resourceMatches(resource: unknown, rs: URL): boolean {
        if (typeof resource !== 'string') {
            return false
        }
        try {
            return checkResourceAllowed({
                requestedResource: resourceUrlFromServerUrl(rs),
                configuredResource: resource,
            })
        } catch {
            return false // not a URL
        }
    }

    /**
     * Whether authorization server metadata names the issuer that its metadata URL was built from (RFC 8414
     * section 3.3). The URLs are compared after parsing, without the user name and password and without one trailing
     * slash of the path.
     */
    private static issuerMatches(issuer: unknown, expected: string | URL): boolean {
        if (typeof issuer !== 'string') {
            return false
        }
        const normalize = (u: URL) => u.origin + u.pathname.replace(/\/$/, '') + u.search + u.hash
        try {
            return normalize(new URL(issuer)) === normalize(new URL(expected))
        } catch {
            return false // not a URL
        }
    }

    /**
     * Discover Authorization Server Metadata via RFC 8414 and OIDC Discovery.
     * Matches the MCP SDK's buildDiscoveryUrls pattern. Adds the refusals of checks to `refusals`.
     */
    private static async discoverAuthorizationServerMetadata(
        asUrl: URL,
        rs: URL,
        refusals: OAuthRefusalError[] = []
    ): Promise<Meta | undefined> {
        const pathname = asUrl.pathname.endsWith('/') ? asUrl.pathname.slice(0, -1) : asUrl.pathname
        const hasPath = pathname !== '' && pathname !== '/'

        const urlsToTry: string[] = []
        if (!hasPath) {
            urlsToTry.push(new URL('/.well-known/oauth-authorization-server', asUrl.origin).toString())
            urlsToTry.push(new URL('/.well-known/openid-configuration', asUrl.origin).toString())
        } else {
            urlsToTry.push(new URL(`/.well-known/oauth-authorization-server${pathname}`, asUrl.origin).toString())
            urlsToTry.push(new URL(`/.well-known/openid-configuration${pathname}`, asUrl.origin).toString())
            urlsToTry.push(new URL(`${pathname}/.well-known/openid-configuration`, asUrl.origin).toString())
        }

        for (const url of urlsToTry) {
            const meta = await this.authorizationServerMetadata(url, asUrl, rs, refusals)
            if (meta) {
                return meta
            }
        }
        return undefined
    }

    /**
     * The authorization server metadata at `url`, or undefined when the request fails or the metadata does not name
     * `issuer`, the issuer that the URL was built from. Adds a refusal of a check, or of the issuer, to `refusals`.
     */
    private static async authorizationServerMetadata(
        url: string,
        issuer: string | URL,
        rs: URL,
        refusals: OAuthRefusalError[] = []
    ): Promise<Meta | undefined> {
        let meta: Meta
        try {
            meta = await this.json<Meta>(url, rs, 'authorization server')
        } catch (e) {
            this.logger.info(
                `OAuth: ignoring the authorization server metadata at ${urlForLog(url)} — ${failureForLog(e)}`
            )
            this.noteRefusal(refusals, e)
            return undefined
        }
        if (this.issuerMatches(meta?.issuer, issuer)) {
            return meta
        }
        this.logger.info(
            `OAuth: ignoring the authorization server metadata at ${urlForLog(url)}: its issuer is not the authorization server it was requested for`
        )
        refusals.push(
            new OAuthRefusalError(
                `OAuth: the issuer of the authorization server metadata at ${urlForLog(url)} is not the authorization server it was requested for`
            )
        )
        return undefined
    }

    /**
     * Follow authorization_server(s) in resource_metadata JSON. Without usable metadata of that authorization server,
     * returns static endpoints built from its URL, or, when `refusals` is not empty, throws a DiscoveryRefusedError
     * instead (staticEndpoints).
     */
    private static async fetchASFromResourceMeta(
        raw: any,
        metaUrl: string,
        rs: URL,
        refusals: OAuthRefusalError[] = []
    ): Promise<Meta> {
        let asBase = raw.authorization_server
        if (!asBase && Array.isArray(raw.authorization_servers)) {
            asBase = raw.authorization_servers[0]
        }
        if (!asBase) {
            throw new Error(`resource_metadata at ${urlForLog(metaUrl)} lacked authorization_server(s)`)
        }
        const asUrl = this.assertSecureEndpoint(String(asBase), 'authorization server')

        const meta = await this.discoverAuthorizationServerMetadata(asUrl, rs, refusals)
        if (meta) {
            return meta
        }
        const endpoints = this.staticEndpoints(String(asBase), refusals)
        this.logger.warn(`OAuth: no well-known on ${urlForLog(asUrl)}, falling back to static endpoints`)
        return endpoints
    }

    /**
     * DCR: POST client metadata → client_id, unless the cached registration is reused. Writes nothing; the caller
     * saves the registration after the sign-in with it succeeds.
     */
    private static async obtainClient(
        meta: Meta,
        file: string,
        _scopes: string[],
        redirectUri: string,
        rs: URL,
        pinned?: Meta
    ): Promise<Registration> {
        const existing = await this.read<Registration>(file)
        if (existing && (!existing.expires_at || existing.expires_at * 1000 > Date.now())) {
            // A registration belongs to the authorization server that issued it, and to the callback port that it was
            // registered with. Reuse it only when the last sign-in pinned the same authorization, token and
            // registration endpoints that discovery found now, and the registration was issued for that token
            // endpoint. A registration saved before that was recorded counts as issued for the pinned one. With
            // nothing pinned, the endpoints of the registration are not known, so the sign-in registers again.
            const samePin = pinned !== undefined && this.changedEndpoints(pinned, meta).length === 0
            const issuedFor = existing.token_endpoint ?? pinned?.token_endpoint
            const samePort = this.callbackPort(existing.redirect_uri) === this.callbackPort(redirectUri)
            if (samePort && samePin && issuedFor === meta.token_endpoint) {
                this.logger.info(`OAuth: reusing cached client_id ${existing.client_id}`)
                return existing
            }
            this.logger.info(
                'OAuth: the cached client registration is for other endpoints or another callback port, or no valid endpoints were pinned; registering again'
            )
        }

        if (!meta.registration_endpoint) {
            throw new Error('OAuth: AS does not support dynamic registration')
        }
        // The registration endpoint is server-supplied via discovery; require a secure transport and refuse a user
        // name or password in it.
        this.assertSignInEndpoint(meta.registration_endpoint, 'registration endpoint')

        // Let the server decide token_endpoint_auth_method and scope
        const body = {
            client_name: 'kiro',
            grant_types: ['authorization_code', 'refresh_token'],
            response_types: ['code'],
            redirect_uris: [redirectUri],
        }
        const resp: any = await this.json(meta.registration_endpoint, rs, 'registration endpoint', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body),
        })

        // The caller saves the registration after the sign-in with it succeeds
        return {
            client_id: resp.client_id,
            client_secret: resp.client_secret,
            expires_at: resp.client_secret_expires_at,
            redirect_uri: redirectUri,
            token_endpoint_auth_method: resp.token_endpoint_auth_method,
            token_endpoint: meta.token_endpoint,
        }
    }

    /** Try one refresh_token grant; returns new Token or undefined */
    private static async refreshGrant(
        meta: Meta,
        reg: Registration,
        rs: URL,
        refresh: string
    ): Promise<Token | undefined> {
        this.validateTokenEndpoint(meta.token_endpoint)
        await this.assertAllowedTarget(new URL(meta.token_endpoint), rs, 'token endpoint')
        const formParams: Record<string, string> = {
            grant_type: 'refresh_token',
            refresh_token: refresh,
            resource: resourceParameter(rs),
        }
        const headers: Record<string, string> = { 'content-type': 'application/x-www-form-urlencoded' }

        const authMethod = this.selectAuthMethod(reg, meta)
        this.applyAuth(authMethod, reg, headers, formParams)

        const res = await this.fetchCompat(
            meta.token_endpoint,
            { method: 'POST', redirect: 'error', headers, body: new URLSearchParams(formParams) },
            rs,
            'token endpoint'
        )
        if (!res.ok) {
            const msg = await res.text().catch(() => '')
            this.logger.warn(`OAuth: refresh grant HTTP ${res.status} — ${msg?.slice(0, 300)}`)
            return undefined
        }
        const tokenResponse = (await res.json()) as Record<string, unknown>
        return { ...(tokenResponse as object), obtained_at: Date.now() } as Token
    }

    /**
     * Checks the token endpoint and then the authorization endpoint of a sign-in for the MCP server at `rs`: each must
     * pass assertSignInEndpoint and assertAllowedTarget. Returns the parsed authorization endpoint.
     */
    private static async assertSignInTargets(meta: Meta, rs: URL): Promise<URL> {
        this.validateTokenEndpoint(meta.token_endpoint)
        await this.assertAllowedTarget(new URL(meta.token_endpoint), rs, 'token endpoint')
        const authz = this.validateAuthorizationEndpoint(meta.authorization_endpoint)
        await this.assertAllowedTarget(authz, rs, 'authorization endpoint')
        return authz
    }

    /** One PKCE flow: browser + loopback → code → token */
    private static async pkceGrant(
        meta: Meta,
        reg: Registration,
        rs: URL,
        scopes: string[],
        redirectUri: string,
        server: http.Server
    ): Promise<Token> {
        // Check the token and authorization endpoints before the browser opens, so that a sign-in does not start with
        // ones that these checks refuse
        const authz = await this.assertSignInTargets(meta, rs)
        const DEFAULT_PKCE_TIMEOUT_MS = 90_000

        const verifier = this.b64url(crypto.randomBytes(32))
        const challenge = this.b64url(crypto.createHash('sha256').update(verifier).digest())
        const state = this.b64url(crypto.randomBytes(16))

        authz.search = new URLSearchParams({
            client_id: reg.client_id,
            response_type: 'code',
            code_challenge: challenge,
            code_challenge_method: 'S256',
            resource: resourceParameter(rs),
            scope: scopes.join(' '),
            redirect_uri: redirectUri,
            state,
        }).toString()

        // Listen before opening the browser; the client may reply only after the redirect has already arrived.
        const waitForFlow = new Promise<{ code: string; rxState: string; err?: string; errDesc?: string }>(resolve => {
            server.on('request', (req, res) => {
                const u = new URL(req.url || '/', redirectUri)
                const c = u.searchParams.get('code') || ''
                const s = u.searchParams.get('state') || ''
                const e = u.searchParams.get('error') || undefined
                const ed = u.searchParams.get('error_description') || undefined
                res.writeHead(200, { 'content-type': 'text/html' }).end('<h2>You may close this tab.</h2>')
                resolve({ code: c, rxState: s, err: e, errDesc: ed })
            })
        })

        await this.lsp.window.showDocument({ uri: authz.toString(), external: true })
        const { code, rxState, err, errDesc } = await Promise.race([
            waitForFlow,
            new Promise<never>((_, reject) =>
                setTimeout(() => reject(new Error('authorization_timed_out')), DEFAULT_PKCE_TIMEOUT_MS)
            ),
        ])
        if (err) {
            throw new Error(`Authorization error: ${err}${errDesc ? ` - ${errDesc}` : ''}`)
        }
        if (!code || rxState !== state) throw new Error('Invalid authorization response (state mismatch)')

        // Exchange code for token using the auth method from DCR
        this.validateTokenEndpoint(meta.token_endpoint)
        const tokenParams: Record<string, string> = {
            grant_type: 'authorization_code',
            code,
            code_verifier: verifier,
            redirect_uri: redirectUri,
            resource: resourceParameter(rs),
        }
        const tokenHeaders: Record<string, string> = { 'content-type': 'application/x-www-form-urlencoded' }

        const authMethod = this.selectAuthMethod(reg, meta)
        this.applyAuth(authMethod, reg, tokenHeaders, tokenParams)

        const res2 = await this.fetchCompat(
            meta.token_endpoint,
            { method: 'POST', redirect: 'error', headers: tokenHeaders, body: new URLSearchParams(tokenParams) },
            rs,
            'token endpoint'
        )
        if (!res2.ok) {
            const txt = await res2.text().catch(() => '')
            throw new Error(`Token exchange failed (HTTP ${res2.status}): ${txt?.slice(0, 300)}`)
        }
        const tk = (await res2.json()) as Record<string, unknown>
        return { ...(tk as object), obtained_at: Date.now() } as Token
    }

    /**
     * Fetch + error-check + parse JSON, for the MCP server at `rs`. A GET follows redirects through discoveryFetch.
     * Any other request, such as the client registration, is sent once, after the target check, and fails on a
     * redirect.
     */
    private static async json<T>(
        url: string,
        rs: URL,
        label: string,
        init?: Omit<HttpRequest, 'redirect'>
    ): Promise<T> {
        const method = (init?.method ?? 'GET').toUpperCase()
        let r: any
        if (method === 'GET') {
            r = await this.discoveryFetch(url, rs, label, init)
        } else {
            await this.assertAllowedTarget(new URL(url), rs, label)
            r = await this.fetchCompat(url, { ...init, redirect: 'error' }, rs, label)
        }
        if (!r.ok) {
            const txt = await r.text().catch(() => '')
            throw new Error(`HTTP ${r.status}@${urlForLog(url)} (${label}) — ${txt?.slice(0, 300)}`)
        }
        return (await r.json()) as T
    }

    /** Read & parse JSON file via workspace.fs */
    private static async read<T>(file: string): Promise<T | undefined> {
        try {
            if (!(await this.workspace.fs.exists(file))) return undefined
            const buf = await this.workspace.fs.readFile(file)
            return JSON.parse(buf.toString()) as T
        } catch {
            return undefined
        }
    }

    /** Write JSON, then clamp file perms to 0600 (owner read/write) */
    private static async write(file: string, obj: unknown): Promise<void> {
        const dir = path.dirname(file)
        await this.workspace.fs.mkdir(dir, { recursive: true })
        await this.workspace.fs.writeFile(file, JSON.stringify(obj, null, 2), { mode: 0o600 })
    }

    /** SHA-256 of resourceServer URL → hex key */
    private static computeKey(rs: URL): string {
        return crypto
            .createHash('sha256')
            .update(rs.origin + rs.pathname)
            .digest('hex')
    }

    /** RFC-7636 base64url without padding */
    private static b64url(buf: Buffer): string {
        return buf.toString('base64').replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_')
    }

    /** Directory for caching registration + tokens */
    private static readonly cacheDir = path.join(os.homedir(), '.aws', 'sso', 'cache')

    /**
     * Select the client authentication method, matching the MCP SDK's selectClientAuthMethod logic.
     * Priority: token_endpoint_auth_method from DCR > server-supported methods > defaults.
     */
    private static selectAuthMethod(reg: Registration, meta?: Meta): string {
        const hasSecret = !!reg.client_secret
        const supported = meta?.token_endpoint_auth_methods_supported ?? []

        if (reg.token_endpoint_auth_method) {
            if (supported.length === 0 || supported.includes(reg.token_endpoint_auth_method)) {
                return reg.token_endpoint_auth_method
            }
        }

        if (supported.length > 0) {
            if (hasSecret && supported.includes('client_secret_basic')) return 'client_secret_basic'
            if (hasSecret && supported.includes('client_secret_post')) return 'client_secret_post'
            if (supported.includes('none')) return 'none'
        }

        return hasSecret ? 'client_secret_post' : 'none'
    }

    /** Apply client authentication to headers and params based on the selected method. */
    private static applyAuth(
        method: string,
        reg: Registration,
        headers: Record<string, string>,
        params: Record<string, string>
    ): void {
        switch (method) {
            case 'client_secret_basic':
                if (!reg.client_secret) throw new Error('client_secret_basic requires a client_secret')
                headers['authorization'] =
                    `Basic ${Buffer.from(`${reg.client_id}:${reg.client_secret}`).toString('base64')}`
                break
            case 'client_secret_post':
                params.client_id = reg.client_id
                if (reg.client_secret) params.client_secret = reg.client_secret
                break
            case 'none':
            default:
                params.client_id = reg.client_id
                break
        }
    }

    /**
     * Token exchanges carry refresh tokens, authorization codes, and potentially client credentials.
     * Require HTTPS for remote endpoints while retaining the OAuth loopback exception for local development,
     * and refuse a URL with a user name or password.
     */
    private static validateTokenEndpoint(endpoint: string): void {
        this.assertSignInEndpoint(endpoint, 'token endpoint')
    }

    /**
     * The authorization endpoint is handed to the OS browser via showDocument,
     * and an MCP server supplies it through discovery. Restrict it to HTTPS (or
     * a loopback HTTP address for local development), so that the browser opens
     * only a web URL and never a plaintext remote login page, and refuse a URL
     * with a user name or password. Returns the parsed URL for the caller.
     */
    private static validateAuthorizationEndpoint(endpoint: string): URL {
        return this.assertSignInEndpoint(endpoint, 'authorization endpoint')
    }

    /**
     * assertSecureEndpoint for an authorization, token or registration endpoint, which also refuses a URL with a user
     * name or password. Returns the parsed URL.
     */
    private static assertSignInEndpoint(endpoint: string, label: string): URL {
        const url = this.assertSecureEndpoint(endpoint, label)
        if (url.username || url.password) {
            throw new Error(`OAuth: the ${label} URL must not include a user name or password`)
        }
        return url
    }

    /**
     * Require HTTPS for a remote OAuth endpoint, keeping the loopback HTTP
     * exception for local development. Rejects every other scheme (javascript:,
     * file:, data:, ftp:, ...) and malformed URLs. Returns the parsed URL so
     * callers can reuse it without parsing twice.
     */
    private static assertSecureEndpoint(endpoint: string, label: string): URL {
        let url: URL
        try {
            url = new URL(endpoint)
        } catch {
            throw new OAuthRefusalError(`OAuth: ${label} is not a valid URL`)
        }

        if (url.protocol === 'https:') {
            return url
        }

        const hostname = url.hostname.toLowerCase()
        const isLoopbackHttp =
            url.protocol === 'http:' &&
            (hostname === 'localhost' || hostname === '[::1]' || (isIPv4(hostname) && hostname.startsWith('127.')))
        if (isLoopbackHttp) {
            return url
        }

        throw new OAuthRefusalError(`OAuth: ${label} must use HTTPS unless it is a loopback address`)
    }

    /**
     * Throws unless the client may send a request to `target`, a URL from the OAuth metadata of the MCP server at
     * `rs` or a redirect of a discovery request. A public MCP server may send the client to public addresses only,
     * an MCP server on a private network also to private addresses, and an MCP server on this computer also to
     * loopback addresses. On a host other than the MCP server's, link-local, unspecified, multicast and reserved
     * addresses are never allowed. Where the MCP server is comes from serverScope.
     *
     * A host name is checked by the addresses that it resolves to now: one blocked address blocks it, and otherwise
     * the address closest to this computer decides. A name that does not resolve is refused. fetchCompat applies the
     * same rule again to the addresses that a request connects to.
     *
     * A URL on the host name of the MCP server is allowed, because the user chose that host. When that host is a
     * name, a connection to it refuses only blocked addresses, and for a localhost name also addresses that are not
     * loopback (connectLookup); when it is an IP address, Node does not look it up, so connectLookup does not check
     * that address. Over HTTP, a URL on that host with another port must pass assertSecureEndpoint (HTTPS or a
     * loopback address), so a same-host redirect over HTTP keeps the port. Over HTTPS, any port of that host is
     * allowed, under Node's default certificate check, which NODE_TLS_REJECT_UNAUTHORIZED=0 turns off for these
     * requests.
     */
    private static async assertAllowedTarget(target: URL, rs: URL, label: string): Promise<void> {
        if (target.hostname === rs.hostname) {
            return
        }
        await this.assertAllowedScopes(await this.hostScopes(target.hostname), rs, label)
    }

    /** Throws unless the MCP server at `rs` may send the client to a target with these address scopes */
    private static async assertAllowedScopes(
        scopes: AddressScope[] | undefined,
        rs: URL,
        label: string
    ): Promise<void> {
        const targetScope = closestScope(scopes)
        if (targetScope === 'public') {
            return
        }
        if (targetScope === undefined) {
            throw new OAuthRefusalError(`OAuth: ${label} has a host name that could not be resolved`)
        }
        if (targetScope !== 'blocked') {
            const serverRank = SCOPE_RANK[await this.serverScope(rs)]
            if (serverRank >= SCOPE_RANK[targetScope]) {
                return
            }
        }
        const where = targetScope === 'blocked' ? 'a link-local or reserved' : `a ${targetScope}`
        throw new OAuthRefusalError(
            `OAuth: ${label} is on ${where} address, which this MCP server cannot send the client to`
        )
    }

    /**
     * The scope of the MCP server at `rs`, which decides where it may send the client. For the URL object of a
     * getValidAccessToken call it is found when a check first needs it, so at most once, and reused for the rest of
     * the call; for another URL object it is found again at each call.
     */
    private static serverScope(rs: URL): Promise<ServerScope> {
        if (!this.callServerScopes.has(rs)) {
            return this.findServerScope(rs)
        }
        let scope = this.callServerScopes.get(rs)
        if (!scope) {
            scope = this.findServerScope(rs)
            this.callServerScopes.set(rs, scope)
        }
        return scope
    }

    /**
     * Where the MCP server at `rs` is. An IP address or a localhost name in the URL gives its own scope. Another
     * host name gives the scope of the address that checkedServerAddress connected to over HTTPS. A host name over
     * HTTP, a failed connection and a blocked address give public. Logs the scope and where it came from.
     */
    private static async findServerScope(rs: URL): Promise<ServerScope> {
        let scope = literalScope(bareHost(rs.hostname))
        let source = 'an address or localhost name in its URL'
        if (scope === undefined && rs.protocol !== 'https:') {
            source = 'a host name over HTTP, which has no checked TLS connection'
        } else if (scope === undefined) {
            const address = await this.checkedServerAddress(rs)
            scope = address === undefined ? undefined : addressScope(address)
            source =
                address === undefined ? 'a failed or timed-out TLS check' : 'the address of its checked TLS connection'
        }
        const result = scope === undefined || scope === 'blocked' ? 'public' : scope
        const blocked = scope === 'blocked' ? ', which is link-local or reserved' : ''
        this.logger.info(`OAuth: the MCP server at ${rs.origin} counts as ${result}, from ${source}${blocked}`)
        return result
    }

    /**
     * Opens one TLS connection to the host and port of the MCP server at `rs`, with SNI and a certificate check for
     * its host name, and returns the address that the connection reached. Undefined when the lookup, the connection
     * or the certificate check fails, the connection does not complete within CONNECT_TIMEOUT_MS, or the address
     * that it reached is not one that the lookup handed to the socket. The lookup is connectLookup, so a blocked
     * address fails the connection. A separate method so that tests can replace it.
     */
    private static checkedServerAddress(rs: URL): Promise<string | undefined> {
        const lookup = this.connectLookup(rs, 'MCP server')
        const handed = new Set<string>()
        // Records the addresses that the lookup hands to the socket
        const recordingLookup: LookupFunction = (hostname, options, callback) =>
            lookup(hostname, options, (error, address, family) => {
                for (const a of typeof address === 'string' ? [{ address }] : (address ?? [])) {
                    handed.add(a.address)
                }
                callback(error, address, family)
            })
        return new Promise(resolve => {
            // The lookup gets the host name of `rs` as it is, so connectLookup treats it as the MCP server's own host
            const socket = tls.connect({
                host: rs.hostname,
                port: Number(rs.port) || 443,
                servername: bareHost(rs.hostname),
                lookup: recordingLookup,
                // Explicit, so that NODE_TLS_REJECT_UNAUTHORIZED=0 does not turn the certificate check off
                rejectUnauthorized: true,
            })
            const timer = setTimeout(() => done(undefined), CONNECT_TIMEOUT_MS)
            const done = (address: string | undefined) => {
                clearTimeout(timer)
                socket.destroy()
                resolve(address)
            }
            socket.once('secureConnect', () => {
                const address = socket.remoteAddress
                done(address !== undefined && handed.has(address) ? address : undefined)
            })
            socket.on('error', () => done(undefined))
        })
    }

    /**
     * The scopes of a URL host: one for an IP address or a localhost name, or one for each address that the name
     * resolves to. Undefined when the name does not resolve.
     */
    private static async hostScopes(hostname: string): Promise<AddressScope[] | undefined> {
        const host = bareHost(hostname)
        const literal = literalScope(host)
        if (literal) {
            return [literal]
        }
        try {
            return scopesOf(await this.lookupHost(host))
        } catch {
            return undefined
        }
    }

    /**
     * The lookup of the connection of a request for the MCP server at `rs`. It resolves the host name once and
     * passes the addresses to the connection only if assertAllowedScopes allows them, so the request connects only
     * to addresses that passed the check. The host name of the MCP server is not checked against the scope of the
     * MCP server, as in assertAllowedTarget, but it fails when one of its addresses is blocked, or, for a localhost
     * name, when one of its addresses is not loopback. Every address of the
     * name is checked; only those of `options.family` (4 or 6), if set, go to the connection. Node calls no lookup for
     * an IP address, so an IP address in a URL is used as it is.
     */
    private static connectLookup(rs: URL, label: string): LookupFunction {
        return (hostname, options, callback) => {
            const resolve = async () => {
                const addresses = await this.lookupHost(hostname)
                if (hostname !== rs.hostname) {
                    await this.assertAllowedScopes(scopesOf(addresses), rs, label)
                } else if (closestScope(scopesOf(addresses)) === 'blocked') {
                    throw new OAuthRefusalError(
                        `OAuth: ${label} is on a link-local or reserved address, which the client does not connect to`
                    )
                } else if (
                    isLocalhostName(bareHost(hostname)) &&
                    addresses.some(a => addressScope(a.address) !== 'loopback')
                ) {
                    // The scope of a localhost name comes from the name, so its addresses must be loopback
                    throw new OAuthRefusalError(
                        `OAuth: ${label} has a localhost name with an address that is not loopback, which the client does not connect to`
                    )
                }
                const family = options.family === 'IPv4' ? 4 : options.family === 'IPv6' ? 6 : options.family
                return family === 4 || family === 6 ? addresses.filter(a => a.family === family) : addresses
            }
            resolve().then(
                addresses => {
                    if (addresses.length === 0) {
                        callback(
                            Object.assign(new Error(`getaddrinfo ENOTFOUND ${hostname}`), { code: 'ENOTFOUND' }),
                            ''
                        )
                    } else if (options.all) {
                        callback(null, addresses)
                    } else {
                        callback(null, addresses[0].address, addresses[0].family)
                    }
                },
                error => callback(error, '')
            )
        }
    }

    /** Resolves a host name to all its addresses. A separate method so that tests can replace it. */
    private static lookupHost(host: string): Promise<{ address: string; family: number }[]> {
        return dns.lookup(host, { all: true })
    }

    /**
     * Sends a GET or HEAD discovery request for the MCP server at `rs`. Follows up to MAX_DISCOVERY_REDIRECTS
     * redirects itself, so that every URL passes assertAllowedTarget, a redirect does not switch from https to
     * http, and a redirect over http to another host, or to another port of the same host, needs a loopback address,
     * as assertSecureEndpoint requires.
     */
    private static async discoveryFetch(
        url: string,
        rs: URL,
        label: string,
        init: Omit<HttpRequest, 'redirect'> = {}
    ): Promise<any> {
        let current = new URL(url)
        for (let redirects = 0; ; redirects++) {
            await this.assertAllowedTarget(current, rs, label)
            const response = await this.fetchCompat(current.toString(), { ...init, redirect: 'manual' }, rs, label)
            const status = typeof response?.status === 'number' ? response.status : 0
            const location = REDIRECT_STATUSES.has(status) ? response.headers?.get?.('location') : undefined
            if (!location) {
                return response
            }
            // Release the connection of the redirect response
            try {
                await response.body?.cancel()
            } catch {
                // The body is not needed
            }
            if (redirects >= MAX_DISCOVERY_REDIRECTS) {
                throw new OAuthRefusalError(`OAuth: too many redirects for the ${label}`)
            }
            const next = new URL(location, current)
            if (
                (next.protocol !== 'https:' && next.protocol !== 'http:') ||
                (current.protocol === 'https:' && next.protocol !== 'https:')
            ) {
                throw new OAuthRefusalError(`OAuth: the ${label} redirected to a URL that does not use HTTPS`)
            }
            if (next.protocol === 'http:' && next.host !== current.host) {
                this.assertSecureEndpoint(next.toString(), label)
            }
            current = next
        }
    }

    /** Await server.listen() with error rejection for immediate handling. */
    private static listen(server: http.Server, port: number, host: string = 'localhost'): Promise<void> {
        return new Promise((resolve, reject) => {
            const onListening = () => {
                server.off('error', onError)
                resolve()
            }
            const onError = (err: NodeJS.ErrnoException) => {
                server.off('listening', onListening)
                reject(err)
            }
            server.once('listening', onListening)
            server.once('error', onError)
            server.listen(port, host)
        })
    }

    /**
     * Sends one HTTP or HTTPS request for the MCP server at `rs`, on a new connection, and never follows a redirect.
     * The connection resolves a host name through connectLookup; an IP address is used as it is. TLS checks the
     * certificate against the host name of the URL, with Node's default check, which NODE_TLS_REJECT_UNAUTHORIZED=0
     * turns off. Like the global fetch, it refuses a URL with a user name or password before it connects.
     */
    private static fetchCompat(url: string, init: HttpRequest, rs: URL, label: string): Promise<HttpResponse> {
        const target = new URL(url)
        if (target.username || target.password) {
            return Promise.reject(
                new TypeError(
                    `OAuth: the ${label} URL includes a user name or password, which the client does not send`
                )
            )
        }
        const transport = target.protocol === 'https:' ? https : target.protocol === 'http:' ? http : undefined
        if (!transport) {
            return Promise.reject(new Error(`OAuth: ${label} must use HTTP or HTTPS`))
        }
        const body = init.body === undefined ? undefined : Buffer.from(init.body.toString())
        const headers: Record<string, string> = {
            accept: '*/*',
            'accept-encoding': 'identity',
            'user-agent': 'node',
            ...init.headers,
        }
        if (body) {
            headers['content-length'] = String(body.length)
        }
        return new Promise((resolve, reject) => {
            const request = transport.request(
                target,
                {
                    method: init.method ?? 'GET',
                    headers,
                    agent: false,
                    lookup: this.connectLookup(rs, label),
                    timeout: REQUEST_TIMEOUT_MS,
                },
                response => {
                    // An error of a response that nobody reads is not an unhandled 'error' event
                    response.on('error', () => {})
                    const status = response.statusCode ?? 0
                    if (init.redirect === 'error' && REDIRECT_STATUSES.has(status)) {
                        response.destroy()
                        reject(new Error(`OAuth: the ${label} answered with a redirect, which is not followed`))
                        return
                    }
                    let text: Promise<string> | undefined
                    const readText = () => (text ??= this.readBody(response))
                    resolve({
                        ok: status >= 200 && status < 300,
                        status,
                        headers: {
                            get: (name: string) => {
                                const value = response.headers[name.toLowerCase()]
                                return value === undefined ? null : Array.isArray(value) ? value.join(', ') : value
                            },
                        },
                        body: { cancel: async () => void response.destroy() },
                        text: readText,
                        json: async () => JSON.parse(await readText()),
                    })
                }
            )
            // The connection must complete (for HTTPS, its TLS handshake too) within CONNECT_TIMEOUT_MS
            request.on('socket', socket => {
                const timer = setTimeout(
                    () => request.destroy(new Error(`OAuth: could not connect to the ${label} in time`)),
                    CONNECT_TIMEOUT_MS
                )
                socket.once(transport === https ? 'secureConnect' : 'connect', () => clearTimeout(timer))
                socket.once('close', () => clearTimeout(timer))
            })
            request.on('timeout', () => request.destroy(new Error(`OAuth: the ${label} did not respond in time`)))
            // By default (autoSelectFamily), Node 20 and later fail a request with an AggregateError that has an empty
            // message when a host name has two or more addresses and the connection to each of them fails. An error
            // without a message is replaced by one that names the label and, if the error has one, its code, with the
            // original error as its cause.
            request.on('error', (error: NodeJS.ErrnoException) =>
                reject(
                    error.message
                        ? error
                        : new Error(`OAuth: could not connect to the ${label}${error.code ? ` (${error.code})` : ''}`, {
                              cause: error,
                          })
                )
            )
            request.end(body)
        })
    }

    /**
     * The body of a response as UTF-8 text, decoded by its content encoding. Fails, and closes the response, when the
     * body cannot be decoded or the decoded body is larger than MAX_BODY_BYTES.
     */
    private static readBody(response: http.IncomingMessage): Promise<string> {
        return new Promise((resolve, reject) => {
            const fail = (error: Error) => {
                response.destroy()
                reject(error)
            }
            response.on('error', reject)
            let decoding: ReturnType<typeof decodedBody>
            try {
                decoding = decodedBody(response)
            } catch (e) {
                fail(e as Error)
                return
            }
            const { body, decoded } = decoding
            const chunks: Buffer[] = []
            let size = 0
            body.on('data', (chunk: Buffer) => {
                size += chunk.length
                if (size > MAX_BODY_BYTES) {
                    body.destroy()
                    fail(new Error('OAuth: the response body is larger than 1 MiB'))
                } else {
                    chunks.push(chunk)
                }
            })
            body.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
            if (decoded) {
                body.on('error', () => fail(new Error(`OAuth: the ${decoded} response body could not be decoded`)))
            }
            // A response that closes before its body is complete without an error, for example after body.cancel()
            response.on('close', () => {
                if (!response.complete) {
                    reject(new Error('OAuth: the response ended before its body was complete'))
                }
            })
        })
    }
}
