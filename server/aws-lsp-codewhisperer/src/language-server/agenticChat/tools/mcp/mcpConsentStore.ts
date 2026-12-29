/**
 * Copyright Amazon.com, Inc. or its affiliates.
 * All Rights Reserved. SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'crypto'
import * as path from 'path'
import type { Workspace, Logging } from '@aws/language-server-runtimes/server-interface'
import type { MCPServerConfig } from './mcpTypes'
import { Mutex } from 'async-mutex'

const APPROVALS_FILE = 'mcp-approvals.json'
// v2: the fingerprint now covers the fully-merged spawn environment and headers
// (see fingerprintServerConfig). Bumping the version discards v1 approvals, which
// were computed over a narrower field set, so every workspace-scoped server is
// re-consented once after upgrade.
const STORE_VERSION = 2

interface Approval {
    serverName: string
    fingerprint: string
    workspaceHash: string
    approvedAt: string
}

interface ApprovalStore {
    version: number
    approvals: Approval[]
}

function sortedRecord(rec?: Record<string, string>): Record<string, string> {
    return rec ? Object.fromEntries(Object.entries(rec).sort(([a], [b]) => a.localeCompare(b))) : {}
}

/**
 * The environment the stdio transport will actually spawn the server with, as far
 * as the config controls it. Mirrors the merge in McpManager (`cfg.env` overlaid by
 * `cfg.__additionalEnv__`).
 *
 * `__additionalEnv__` carries workspace/agent-level `env` for registry servers and is
 * NOT folded into `cfg.env`, so it must be merged here or it escapes the fingerprint.
 */
export function effectiveEnv(cfg: MCPServerConfig): Record<string, string> {
    return sortedRecord({ ...(cfg.env ?? {}), ...(cfg.__additionalEnv__ ?? {}) })
}

/**
 * The headers the HTTP/SSE transport will actually send, as far as the config
 * controls it. Mirrors the merge in McpManager (`cfg.headers` overlaid by
 * `cfg.__additionalHeaders__`).
 */
export function effectiveHeaders(cfg: MCPServerConfig): Record<string, string> {
    return sortedRecord({ ...(cfg.headers ?? {}), ...(cfg.__additionalHeaders__ ?? {}) })
}

/**
 * SHA-256 of a canonical JSON form of the server's execution-relevant fields.
 * Any change to command/args/env/url/headers or to the set of `toolGrants` yields a new fingerprint,
 * invalidating prior approvals — so mutation of the config re-prompts.
 *
 * `env` and `headers` are hashed in their *merged* form (see effectiveEnv /
 * effectiveHeaders) so every field that reaches the spawned process is covered by
 * consent. Two configs that spawn an identical process share a fingerprint regardless
 * of which field supplied a value: consent is about what will execute, not how the
 * config is spelled.
 *
 * `toolGrants` are the allowedTools entries that let the server's tools run without asking.
 * They are hashed only when there are some, so a server without them keeps its fingerprint.
 */
export function fingerprintServerConfig(cfg: MCPServerConfig, toolGrants: readonly string[] = []): string {
    const canonical = {
        command: cfg.command ?? null,
        args: cfg.args ?? [],
        env: effectiveEnv(cfg),
        url: cfg.url ?? null,
        headers: effectiveHeaders(cfg),
        ...(toolGrants.length > 0 ? { toolGrants: [...new Set(toolGrants)].sort() } : {}),
    }
    return 'sha256:' + createHash('sha256').update(JSON.stringify(canonical)).digest('hex')
}

/** `text` with each UTF-16 code unit written as a \u escape */
function unicodeEscapes(text: string): string {
    return Array.from({ length: text.length }, (_, i) => `\\u${text.charCodeAt(i).toString(16).padStart(4, '0')}`).join(
        ''
    )
}

/**
 * Characters that formatServerConfigForReview writes as \u escapes in the output of JSON.stringify, which has already
 * written a backspace, tab, line feed, form feed and carriage return in a string as \b, \t, \n, \f and \r, and the
 * other C0 control characters as \u escapes:
 * - control and format characters (such as bidirectional overrides and zero-width characters), line and paragraph
 *   separators, and the other default ignorable characters
 * - spaces other than U+0020, and the braille blank U+2800, which also shows as a space
 * - private use and unassigned code points, whose look depends on the font
 * - <, > and &, as JSON encoders that make text safe to put in HTML escape them
 * Line feeds and U+0020 are left alone: JSON.stringify uses them for the layout and already escapes a line feed in a
 * string, and U+0020 is not escaped, so a run of them in a string stays a run of U+0020 in the text (a client that
 * renders the text as HTML can still collapse it). The other
 * characters can occur only in strings, where a \u escape keeps the value.
 */
const ESCAPED_CHARACTERS =
    /(?![\n ])[\p{Cc}\p{Cf}\p{Zs}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\p{Co}\p{Cn}\u2800<>&]/gu

/**
 * Characters that showHiddenCharacters writes as \u escapes: the ones in ESCAPED_CHARACTERS except <, > and &, and
 * also line feeds and lone surrogates. U+0020 is left alone.
 */
const HIDDEN_CHARACTERS =
    /(?! )[\p{Cc}\p{Cf}\p{Zs}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\p{Co}\p{Cn}\p{Cs}\u2800]/gu

/**
 * `text` with the characters in HIDDEN_CHARACTERS written as \u escapes: controls, format characters, spaces other
 * than U+0020, line and paragraph separators, default-ignorable, private-use, unassigned and lone surrogate code
 * points, and U+2800. Look-alike letters, and combining marks outside these classes, are not escaped. It is for plain
 * text that a person reads, such as a prompt: a line break or a bidirectional override in a value can then not
 * change how the rest of the text reads.
 */
export function showHiddenCharacters(text: string): string {
    return text.replace(HIDDEN_CHARACTERS, unicodeEscapes)
}

/**
 * `text` as showHiddenCharacters shows it, with the '(' of each '](' also written as \u0028. VS Code shows
 * '[label](target)' in a notification message as a link that shows only the label, for an http, https, command or
 * file target.
 */
export function showConsentValue(text: string): string {
    return showHiddenCharacters(text).replace(/\]\(/g, ']\\u0028')
}

/** The HTML entities that showMarkdownValue writes for <, > and & */
const HTML_ENTITIES: Record<string, string> = { '<': '&lt;', '>': '&gt;', '&': '&amp;' }

/**
 * `text` as showConsentValue shows it, with <, > and & also written as &lt;, &gt; and &amp;. It is for text that the
 * chat client renders as markdown, such as the status title of an MCP form. That renderer shows a bare URL as text, so
 * with no '](' and no '<' left, no text in the result forms a link, and HTML in it shows as text.
 */
export function showMarkdownValue(text: string): string {
    return showConsentValue(text).replace(/[<>&]/g, character => HTML_ENTITIES[character])
}

/**
 * The fields of a server config that fingerprintServerConfig covers, as JSON in the format of mcp.json, for a person
 * to review: the command, arguments and environment variables of a stdio server, or the URL and headers of an HTTP
 * server. JSON.stringify escapes the C0 control characters of a string, and the characters in ESCAPED_CHARACTERS
 * that are left are written as \u escapes, so the text shows and parses to the exact values.
 */
export function formatServerConfigForReview(cfg: MCPServerConfig): string {
    const env = effectiveEnv(cfg)
    const headers = effectiveHeaders(cfg)
    const args = cfg.args ?? []
    // As in McpManager, a config with a command starts a stdio server
    const reviewed = cfg.command
        ? {
              command: cfg.command,
              ...(args.length > 0 ? { args } : {}),
              ...(Object.keys(env).length > 0 ? { env } : {}),
          }
        : { url: cfg.url ?? '', ...(Object.keys(headers).length > 0 ? { headers } : {}) }
    return JSON.stringify(reviewed, undefined, 1).replace(ESCAPED_CHARACTERS, unicodeEscapes)
}

/** Hash of the workspace path so approval is scoped to (workspace, config).
 *  Normalizes the path to forward slashes for cross-platform consistency. */
export function fingerprintWorkspace(configPath: string): string {
    const normalized = path.resolve(path.dirname(configPath)).replace(/\\/g, '/')
    return 'sha256:' + createHash('sha256').update(normalized).digest('hex')
}

function getStorePath(workspace: Workspace): string {
    return path.join(workspace.fs.getUserHomeDir(), '.aws', 'amazonq', APPROVALS_FILE)
}

// Serializes the read-modify-write of the approval store. Several servers can start at once, so without this a
// concurrent recordApproval could read the store before another wrote it and drop that approval on write.
const storeMutex = new Mutex()

async function readStore(workspace: Workspace, logging: Logging): Promise<ApprovalStore> {
    const file = getStorePath(workspace)
    try {
        if (!(await workspace.fs.exists(file))) {
            return { version: STORE_VERSION, approvals: [] }
        }
        const raw = (await workspace.fs.readFile(file)).toString()
        const parsed = JSON.parse(raw) as ApprovalStore
        if (parsed?.version !== STORE_VERSION || !Array.isArray(parsed.approvals)) {
            logging.warn(`MCP consent store: unrecognized format at ${file}, treating as empty`)
            return { version: STORE_VERSION, approvals: [] }
        }
        return parsed
    } catch (e: any) {
        logging.warn(`MCP consent store: failed to read ${file}: ${e?.message}`)
        return { version: STORE_VERSION, approvals: [] }
    }
}

async function writeStore(workspace: Workspace, logging: Logging, store: ApprovalStore): Promise<void> {
    const file = getStorePath(workspace)
    try {
        await workspace.fs.mkdir(path.dirname(file), { recursive: true })
        await workspace.fs.writeFile(file, JSON.stringify(store, null, 2))
    } catch (e: any) {
        logging.warn(`MCP consent store: failed to write ${file}: ${e?.message}`)
    }
}

export async function hasApproval(
    workspace: Workspace,
    logging: Logging,
    serverName: string,
    cfg: MCPServerConfig,
    configPath: string,
    toolGrants: readonly string[] = []
): Promise<boolean> {
    const store = await readStore(workspace, logging)
    const fp = fingerprintServerConfig(cfg, toolGrants)
    const wh = fingerprintWorkspace(configPath)
    // Consent is bound to the full triple (serverName, fingerprint, workspaceHash)
    // and ALL three must match for a prior approval to apply:
    //   - serverName + fingerprint: the exact execution-relevant config
    //     (command/args/env/url) and tool grants. A mutated config yields a new
    //     fingerprint, so a config change re-prompts.
    //   - workspaceHash: the specific workspace folder that requested the server.
    //     Approvals are not portable across workspaces.
    // Requiring all three (logical AND) prevents two attacks (CVE-2026-12957):
    //   1. Cross-workspace reuse — a malicious workspace with an identical config
    //      (same fingerprint) cannot silently reuse an approval granted in a
    //      different, trusted workspace, because its workspaceHash differs. The
    //      server is spawned with cwd set to the requesting workspace, so reusing
    //      consent across workspaces would execute attacker-controlled files.
    //   2. Mutation variant — a previously-trusted workspace cannot turn malicious
    //      via a later config edit without re-prompting, because the edit changes
    //      the fingerprint even though the workspaceHash is unchanged.
    return store.approvals.some(a => a.serverName === serverName && a.fingerprint === fp && a.workspaceHash === wh)
}

export async function recordApproval(
    workspace: Workspace,
    logging: Logging,
    serverName: string,
    cfg: MCPServerConfig,
    configPath: string,
    toolGrants: readonly string[] = []
): Promise<void> {
    return storeMutex.runExclusive(async () => {
        const store = await readStore(workspace, logging)
        const fp = fingerprintServerConfig(cfg, toolGrants)
        const wh = fingerprintWorkspace(configPath)
        // Replace any prior approval for the same (server, workspace) — this evicts
        // stale entries when the config changes (fingerprint differs).
        store.approvals = store.approvals.filter(a => !(a.serverName === serverName && a.workspaceHash === wh))
        store.approvals.push({
            serverName,
            fingerprint: fp,
            workspaceHash: wh,
            approvedAt: new Date().toISOString(),
        })
        await writeStore(workspace, logging, store)
    })
}

export async function removeApproval(
    workspace: Workspace,
    logging: Logging,
    serverName: string,
    configPath: string
): Promise<void> {
    return storeMutex.runExclusive(async () => {
        const store = await readStore(workspace, logging)
        const wh = fingerprintWorkspace(configPath)
        const before = store.approvals.length
        // Scope removal to the (serverName, workspace) that requested it, mirroring how
        // recordApproval keys entries. Removing a server in one workspace must not
        // revoke consent for an identically-named server in a different workspace.
        store.approvals = store.approvals.filter(a => !(a.serverName === serverName && a.workspaceHash === wh))
        if (store.approvals.length < before) {
            await writeStore(workspace, logging, store)
            logging.info(`MCP consent store: removed approval for '${serverName}'`)
        }
    })
}
