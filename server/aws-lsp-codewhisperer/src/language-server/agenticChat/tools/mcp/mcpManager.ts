/*!
 * Copyright Amazon.com, Inc. or its affiliates.
 * All Rights Reserved. SPDX-License-Identifier: Apache-2.0
 */

import type { Features } from '@aws/language-server-runtimes/server-interface/server'
import { ChatTelemetryEventName } from '../../../../shared/telemetry/types'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import {
    StreamableHTTPClientTransport,
    StreamableHTTPClientTransportOptions,
} from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { SSEClientTransport, SSEClientTransportOptions } from '@modelcontextprotocol/sdk/client/sse.js'
import {
    MCPServerConfig,
    McpToolDefinition,
    ListToolsResponse,
    McpServerRuntimeState,
    McpServerStatus,
    McpPermissionType,
    MCPServerPermission,
    AgentConfig,
    AgentResourceSource,
    isMCPServerConfig,
} from './mcpTypes'
import {
    isEmptyEnv,
    loadAgentConfig,
    migrateAgentConfigToCLIFormat,
    migrateToAgentConfig,
    checkAgentConfigWrite,
    checkMcpConfigWrite,
    configFileForLog,
    ConfigWriteRefusedError,
    setConfigPathsOfLoadedServers,
    saveAgentConfig,
    saveServerSpecificAgentConfig,
    getAgentConfigPathForMcpConfig,
    isPermissionForServer,
    readAgentConfigToChange,
    sanitizeName,
    describeStdioLaunchForLog,
    describeUrlForLog,
    getGlobalAgentConfigPath,
    getWorkspaceAgentConfigPaths,
    getWorkspaceMcpConfigPaths,
    isGlobalConfigPath,
    normalizePathFromUri,
    DEFAULT_TOOL_EXEC_TIMEOUT_MS,
    isUsableToolExecTimeout,
    jsonParseErrorMessage,
    resolveMcpRequestTimeoutMs,
} from './mcpUtils'
import { AgenticChatError } from '../../errors'
import { EventEmitter } from 'events'
import { Mutex } from 'async-mutex'
import path = require('path')
import os = require('os')
import { URI } from 'vscode-uri'
import { MessageType } from '@aws/language-server-runtimes/protocol'
import {
    hasApproval,
    recordApproval,
    removeApproval,
    fingerprintServerConfig,
    effectiveEnv,
    effectiveHeaders,
    showConsentValue,
    showHiddenCharacters,
} from './mcpConsentStore'
import { sanitizeInput } from '../../../../shared/utils'
import { ProfileStatusMonitor } from './profileStatusMonitor'
import { OAuthClient, OAuthRefusalError } from './mcpOauthClient'
import { AgentPermissionManager } from './agentPermissionManager'
import { McpRegistryService } from './mcpRegistryService'
import { McpRegistryData } from './mcpTypes'
import { MCP_REGISTRY_CONSTANTS } from './mcpRegistryConstants'
import {
    WorkspaceTrustState,
    isFolderApproved,
    recordFolderApproval,
    fingerprintFolder,
    getFolderIdentity,
    getFolderApprovalsForgottenAt,
    forgetFolderApprovals as forgetStoredFolderApprovals,
} from './mcpWorkspaceTrust'

export const MCP_SERVER_STATUS_CHANGED = 'mcpServerStatusChanged'
/** Folder under ~/.aws/amazonq that stdio servers start in when no workspace folder is open. */
export const DEFAULT_STDIO_CWD_NAME = 'mcp-cwd'
/** How many servers start at the same time during discovery and after a trust change. */
const MAX_CONCURRENT_SERVER_STARTS = 5
export const AGENT_TOOLS_CHANGED = 'agentToolsChanged'
export enum AuthIntent {
    Interactive = 'interactive',
    Silent = 'silent',
}

const MCP_CONSENT_PREVIEW_MAX_LENGTH = 200
const MCP_CONSENT_TRUNCATION_CUE = ' { ... }'
/** VS Code shows at most 1000 characters of a notification message */
const MCP_CONSENT_PROMPT_MAX_LENGTH = 1000
/** requiresApproval checks the tools of a server with this name against the plain tool names in allowedTools */
const BUILT_IN_SERVER_NAME = 'builtIn'
/** The server name that the MCP permissions UI uses for the built-in tools */
const BUILT_IN_TOOLS_UI_SERVER_NAME = 'Built-in'

// A value is cut when the file that the prompt's "View full configuration" action opens holds it: the tools line of a
// workspace prompt, and the command, environment variable, header and package index lines of a workspace prompt of a
// server that is not a registry server. A message that replaces a prompt whose configuration is too long to show in
// full also cuts the server name and the source path that it shows (formatBoundedConsentPreview). Every other line is
// shown in full.
function formatConsentPreview(value: string, truncate: boolean = true): string {
    const truncated = truncate && value.length > MCP_CONSENT_PREVIEW_MAX_LENGTH
    // A line break or a bidirectional override in a value must not change how the rest of the prompt reads, and link
    // syntax in a value must not show as a link
    const shown = showConsentValue(truncated ? value.slice(0, MCP_CONSENT_PREVIEW_MAX_LENGTH) : value)
    return truncated ? `${shown}${MCP_CONSENT_TRUNCATION_CUE}` : shown
}

/**
 * formatConsentPreview(value), no longer than MCP_CONSENT_PREVIEW_MAX_LENGTH characters plus the cue. When the \u
 * escapes that formatConsentPreview writes make its text longer, this keeps the text of as many whole characters from
 * the start of the value as fit in MCP_CONSENT_PREVIEW_MAX_LENGTH characters, and adds the cue.
 */
function formatBoundedConsentPreview(value: string): string {
    const preview = formatConsentPreview(value)
    if (preview.length <= MCP_CONSENT_PREVIEW_MAX_LENGTH + MCP_CONSENT_TRUNCATION_CUE.length) {
        return preview
    }
    let shown = ''
    let previous = ''
    for (const character of value) {
        // With the ']' before it, showConsentValue writes the '(' of a '](' as \u0028
        const text = previous === ']' ? showConsentValue(`]${character}`).slice(1) : showConsentValue(character)
        if (shown.length + text.length > MCP_CONSENT_PREVIEW_MAX_LENGTH) {
            break
        }
        shown += text
        previous = character
    }
    return `${shown}${MCP_CONSENT_TRUNCATION_CUE}`
}

/**
 * The package index variables whose values the prompt shows, matched case-insensitively, with each user name and
 * password that {@link PACKAGE_INDEX_URL_CREDENTIALS} finds after a '//' replaced by a marker. Every other variable
 * shows its name only, because a value can hold a token. That includes variables that also change where a package is
 * fetched from, such as UV_INDEX, UV_FIND_LINKS and PIP_FIND_LINKS.
 */
const PACKAGE_INDEX_ENV_VARS = new Set(
    [
        MCP_REGISTRY_CONSTANTS.NPM.ENV_VAR,
        MCP_REGISTRY_CONSTANTS.PYPI.ENV_VAR,
        'UV_INDEX_URL',
        'UV_EXTRA_INDEX_URL',
        'PIP_INDEX_URL',
        'PIP_EXTRA_INDEX_URL',
    ].map(name => name.toLowerCase())
)

/**
 * The package index variables that the tools read as a list of URLs, with the separator of the list: pip splits
 * PIP_EXTRA_INDEX_URL at the whitespace of Python's str.split(), uv splits UV_EXTRA_INDEX_URL at spaces. The others
 * hold one URL.
 */
const PACKAGE_INDEX_LIST_SEPARATORS = new Map<string, RegExp>([
    ['pip_extra_index_url', /[\t\n\v\f\r \x1c-\x1f\x85\xa0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+/],
    ['uv_extra_index_url', / +/],
])

/** A C0 control character, U+007F or a C1 control character */
const CONTROL_CHARACTER = /[\u0000-\u001f\u007f-\u009f]/

/** Whitespace at the start or end of a text. With CONTROL_CHARACTER, it covers what Python and JS count as whitespace. */
const EDGE_WHITESPACE = /^\s|\s$/

// How long a background registry sync waits for an answer to a version-change prompt before it keeps the approved
// configuration and moves on, so an unanswered prompt cannot stall the rest of the sync.
const REGISTRY_SYNC_CONSENT_TIMEOUT_MS = 60000
// How long a queued consent prompt holds back the next one. An unanswered prompt then stays open, and its server
// keeps waiting for the answer.
const CONSENT_PROMPT_QUEUE_HOLD_MS = 60000

type ConsentScope = { configPath: string; isWorkspaceScoped: boolean; kind: string }
type ConsentAnswer = { outcome: 'approved' | 'allowed' | 'denied' | 'failed'; toolGrants: readonly string[] }
type ConsentPromptAnswer = { outcome: 'allowed' | 'denied' | 'failed'; toolGrants: readonly string[] }

/**
 * The user name and password of a URL in a text, with the scheme of the URL in group 1 and the credentials in
 * group 2. The scheme has at most 64 characters. A URL with a backslash before its '@' is left as it is.
 */
const URL_CREDENTIALS = /\b([a-z][a-z\d+.-]{0,63}:\/\/)([^\s/\\?#]*)@/gi

/**
 * The user name and password of a URL in a package index text, in group 2: the text after a '//' up to the last '@'
 * before the next '/', '?', '#' or whitespace. Group 1 holds the '//'. Unlike {@link URL_CREDENTIALS}, the '//' needs
 * no scheme before it, and the text may hold a backslash.
 */
const PACKAGE_INDEX_URL_CREDENTIALS = /(\/\/)([^\s/?#]*)@/g

/**
 * The characters that make hidden text indistinguishable from shell syntax. A user name or password holding
 * one of these could be a command substitution, a variable expansion, a quoted word or a second command, so
 * replacing it with a marker would show a command that differs from the command that runs. Anything else is
 * reported as a plain credential and hidden: a password may legitimately contain '!', '+', '=' or '@', and
 * refusing those would leave an ordinary configuration with no way to be approved. On Windows, a credential of the
 * command line that holds a {@link CMD_EXPANSION_CHARACTER} is not plain either.
 */
const SHELL_SIGNIFICANT_CREDENTIAL = /[$`(){};|&<>'"\\\s]/

/**
 * cmd.exe expands '%name%', and '!name!' with delayed expansion, anywhere on a command line before the program
 * reads it, so a '%' or '!' in hidden text of a Windows command line can take part in an expansion
 */
const CMD_EXPANSION_CHARACTER = /[%!]/

/** A URL as written: the scheme with '://' in group 1, the authority (up to the first '/', '?' or '#') in group 2 */
const URL_AUTHORITY = /^([a-z][a-z\d+.-]*:\/\/)([^/?#]*)(.*)$/is

/** An authority as written that a WHATWG URL parser skips after a special scheme: only '\', tabs and line breaks */
const SKIPPED_AUTHORITY = /^[\\\t\n\r]*$/

/**
 * The user name and password that a WHATWG URL parser then reads from the text after such an authority, in group 2:
 * after each '/', '\', tab and line break, up to the last '@' before the next '/', '\', '?' or '#'
 */
const USER_INFO_AFTER_SKIPPED_AUTHORITY = /^([/\\\t\n\r]*)([^/\\?#\t\n\r][^/\\?#]*)@/

/** Stands in for the hidden user name and password, so the preview says that a credential was there */
const CREDENTIALS_MARKER = '***'

/**
 * Whether the prompt can offer to allow a command whose URL has this hidden user name and password. The prompt
 * does not show a hidden credential, so one that holds a shell-significant character, as written or
 * percent-decoded, gets no Allow action, and so does one that holds a '%' or '!' as written when
 * isWindowsCommandLine is true.
 */
function isPlainCredential(credentials: string, isWindowsCommandLine: boolean): boolean {
    if (
        SHELL_SIGNIFICANT_CREDENTIAL.test(credentials) ||
        (isWindowsCommandLine && CMD_EXPANSION_CHARACTER.test(credentials))
    ) {
        return false
    }
    try {
        return !SHELL_SIGNIFICANT_CREDENTIAL.test(decodeURIComponent(credentials))
    } catch {
        // A malformed percent escape cannot be resolved, so the text is not provably a credential
        return false
    }
}

/** A consent preview text, and what it hides that the prompt cannot show */
interface ConsentPreview {
    text: string
    /** It hides a user name and password that may not be a plain credential */
    hidesCredential: boolean
    /** It hides the authority of a URL that holds a backslash */
    hidesAuthority: boolean
    /**
     * It shows a package index value that holds a control character, begins or ends with whitespace, or is not a
     * URL
     */
    isNotOneUrl?: boolean
    /** It shows a package index URL whose path, as written, holds a '\' or a dot segment */
    isPathNotExact?: boolean
}

/** Whether a preview hides text that the prompt cannot show, so that the prompt cannot offer to allow it */
function isAmbiguous(preview: ConsentPreview): boolean {
    return preview.hidesCredential || preview.hidesAuthority || !!preview.isNotOneUrl || !!preview.isPathNotExact
}

/** A path segment that is '.' or '..', with each dot written as '.' or as '%2e' in any case */
const DOT_SEGMENT = /^(?:\.|%2e){1,2}$/i

/**
 * Whether a URL path as written, up to its first '?' or '#', holds a '\' or a {@link DOT_SEGMENT}. The WHATWG URL
 * parser turns such a '\' into '/' in a URL with a special scheme, such as http, https or file, and resolves dot
 * segments, and not every URL parser does the same.
 */
function isPathReadDifferently(writtenPath: string): boolean {
    const path = writtenPath.split(/[?#]/, 1)[0]
    return path.includes('\\') || path.split('/').some(segment => DOT_SEGMENT.test(segment))
}

/**
 * A text with each user name and password that the pattern finds replaced by {@link CREDENTIALS_MARKER}.
 * isWindowsCommandLine is passed to isPlainCredential.
 */
function hideUrlCredentials(text: string, pattern: RegExp, isWindowsCommandLine: boolean): ConsentPreview {
    let hidesCredential = false
    const hidden = text.replace(pattern, (match, prefix: string, credentials: string) => {
        // 'scheme://@host' carries no credential, so it hides nothing and stays as it is
        if (credentials.length === 0) {
            return match
        }
        if (!isPlainCredential(credentials, isWindowsCommandLine)) {
            hidesCredential = true
        }
        return `${prefix}${CREDENTIALS_MARKER}@`
    })
    return { text: hidden, hidesCredential, hidesAuthority: false }
}

/**
 * A URL as written with its authority replaced by {@link CREDENTIALS_MARKER}, and, after an authority that
 * {@link SKIPPED_AUTHORITY} matches, the user name and password that {@link USER_INFO_AFTER_SKIPPED_AUTHORITY} finds
 */
function urlWithoutAuthority(written: RegExpExecArray): string {
    const rest = SKIPPED_AUTHORITY.test(written[2])
        ? written[3].replace(USER_INFO_AFTER_SKIPPED_AUTHORITY, `$1${CREDENTIALS_MARKER}@`)
        : written[3]
    return `${written[1]}${CREDENTIALS_MARKER}${rest}`
}

/**
 * A URL with its user name and password replaced by a marker. A URL that the prompt cannot show exactly is shown
 * as urlWithoutAuthority gives it. The text is '(not a URL)' when the URL parser rejects it, or when it cannot be
 * shown exactly and does not begin with a scheme and '://'.
 */
function urlWithoutCredentials(text: string): ConsentPreview {
    const written = URL_AUTHORITY.exec(text)
    // A URL parser drops a tab or line break from inside a URL and strips C0 controls and spaces from its ends, and
    // pip splits PIP_EXTRA_INDEX_URL at controls that JS does not count as whitespace. The prompt cannot show a value
    // with a control character or with whitespace at an end exactly, so a URL is shown without its authority.
    if (CONTROL_CHARACTER.test(text) || EDGE_WHITESPACE.test(text)) {
        return {
            text: written ? urlWithoutAuthority(written) : '(not a URL)',
            hidesCredential: false,
            hidesAuthority: false,
            isNotOneUrl: true,
        }
    }
    // URL parsers read an authority that holds a '\' differently, so the preview cannot show its host exactly. Such a
    // URL is shown without its authority and cannot be allowed.
    if (written && written[2].includes('\\')) {
        return { text: urlWithoutAuthority(written), hidesCredential: false, hidesAuthority: true }
    }
    let url: URL
    try {
        url = new URL(text)
    } catch {
        return { text: '(not a URL)', hidesCredential: false, hidesAuthority: false, isNotOneUrl: true }
    }
    // The serialized URL can show another path than the one written, so such a URL is shown without its authority
    // and cannot be allowed. With no 'scheme://', the whole text is checked.
    if (isPathReadDifferently(written ? written[3] : text)) {
        return {
            text: written ? urlWithoutAuthority(written) : '(not a URL)',
            hidesCredential: false,
            hidesAuthority: false,
            isPathNotExact: true,
        }
    }
    // Both halves are read before either is cleared, and in their escaped form, so isPlainCredential sees the
    // percent escapes that the URL parser preserved
    const credentials = url.password ? `${url.username}:${url.password}` : url.username
    if (credentials.length === 0) {
        return { text: url.toString(), hidesCredential: false, hidesAuthority: false }
    }
    const hidesCredential = !isPlainCredential(credentials, false)
    url.password = ''
    url.username = CREDENTIALS_MARKER
    return { text: url.toString(), hidesCredential, hidesAuthority: false }
}

/** A value from a config file in quotes, with the characters that showHiddenCharacters escapes escaped */
function quoteForConsentPreview(value: string): string {
    return showHiddenCharacters(JSON.stringify(value))
}

/**
 * Shown in a consent prompt in place of a value of the env of a registry server's entry in its agent config
 * (__additionalEnv__). The MCP view saves there the values that the user sets, and a workspace agent config file can
 * set them too.
 */
const USER_ENV_VALUE_MARKER = "(set in the server's settings)"

/**
 * `args` with each argument that directly follows a '-e' argument and is exactly KEY=VALUE for an entry of `userEnv`
 * whose value is a string longer than USER_ENV_VALUE_MARKER, and whose key and value are not empty or only
 * whitespace (the entries that the registry converter passes as '-e' arguments), written as KEY= and
 * USER_ENV_VALUE_MARKER. Every other argument is left as it is.
 */
function markUserEnvArguments(args: readonly string[], userEnv: Record<string, string>): string[] {
    const keyOfArgument = new Map<string, string>()
    for (const [key, value] of Object.entries(userEnv)) {
        // The agent config is not validated, so a value can be a number or another JSON value. Such an entry is
        // skipped here. The prompt code does not throw on such a value: in a package index variable it shows as
        // '(not a URL)' and gets no Allow, and any other environment variable shows only its name.
        if (
            typeof value === 'string' &&
            key.trim() &&
            value.trim() &&
            value.length > USER_ENV_VALUE_MARKER.length &&
            !keyOfArgument.has(`${key}=${value}`)
        ) {
            keyOfArgument.set(`${key}=${value}`, key)
        }
    }
    return args.map((arg, i) => {
        const key = i > 0 && args[i - 1] === '-e' ? keyOfArgument.get(arg) : undefined
        return key === undefined ? arg : `${key}=${USER_ENV_VALUE_MARKER}`
    })
}

/**
 * Manages MCP servers and their tools
 */
export class McpManager {
    static #instance?: McpManager
    private clients: Map<string, Client>
    private processPids: Map<string, number>
    private dockerContainers: Map<string, string>
    private mcpTools: McpToolDefinition[]
    private mcpServers: Map<string, MCPServerConfig>
    private mcpServerStates: Map<string, McpServerRuntimeState>
    public configLoadErrors: Map<string, string>
    private mcpServerPermissions: Map<string, MCPServerPermission>
    public readonly events: EventEmitter
    private static readonly configMutex = new Mutex()
    private static readonly personaMutex = new Mutex()
    private readonly serverInitMutexes = new Map<string, Mutex>()
    // Consent prompts wait in this queue, except an interactive one (a user action in the MCP view, or the start of a
    // registry sync reinstall that has an approval), which does not wait in it, and the prompt of a periodic registry
    // sync, which is not shown when the queue is taken or a prompt of the same configuration is open: the sync asks at
    // its next run instead (askForSyncConsent). A prompt that takes the queue holds it until it is answered or for at
    // most CONSENT_PROMPT_QUEUE_HOLD_MS (REGISTRY_SYNC_CONSENT_TIMEOUT_MS for a periodic sync), so a second prompt can
    // open while the first is open.
    private readonly consentPromptQueue = new Mutex()
    // The open consent prompt of each configuration, by its session key, so a second ask waits for the same answer
    private readonly openConsentPrompts = new Map<string, Promise<ConsentPromptAnswer>>()
    private toolNameMapping: Map<string, { serverName: string; toolName: string }>
    private serverNameMapping: Map<string, string>
    private agentConfig!: AgentConfig
    // The agent configs that list each resource in agentConfig.resources
    private resourceSources = new Map<string, AgentResourceSource>()
    private permissionManager!: AgentPermissionManager
    private registryService?: McpRegistryService
    private currentRegistry: McpRegistryData | null = null
    private registryUrlProvided: boolean = false
    private isPeriodicSync: boolean = false
    private sessionDeniedConsent = new Set<string>()
    // Configurations that are approved for this session, by the same key: those that the user allowed in a prompt, the
    // configuration that a registry sync reinstall installs (also when its answer came from a stored approval), and the
    // configuration that recordRegistryServerApproval approves for an Install. Each is also recorded in the approval
    // store, by the caller of the prompt or by the code that adds it, except after an Allow given when the server had
    // changed, or a late Allow to a timed-out sync prompt: such an Allow is only kept here, and a later consent check
    // of that configuration in this session records it.
    private sessionApprovedConsent = new Set<string>()
    // The tool grants that the user approved for each workspace-scoped server, with the fingerprint of that approval:
    // in its consent check, or by changing the permissions of the approved server. requiresApproval honors no other
    // grant for such a server, so a grant that a config reload adds waits for the server's next consent check.
    private readonly consentedToolGrants = new Map<string, { fingerprint: string; toolGrants: readonly string[] }>()
    private workspaceTrust: WorkspaceTrustState = 'prompt'
    // Folders the user declined in the folder prompt, kept for the language server session
    private readonly sessionDeniedFolders = new Set<string>()
    // Folders allowed in this session whose approval could not be saved, with the folder identity seen when the
    // user allowed it. Saved approvals are read from the approval file, so a change from another window applies.
    private readonly sessionAllowedFolders = new Map<string, { identity: string | undefined; approvedAt: number }>()
    // One folder prompt at a time per folder, shared by servers starting concurrently
    private readonly pendingFolderPrompts = new Map<string, Promise<boolean>>()
    // Stdio servers held back until their launch folder is trusted
    private readonly serversAwaitingTrust = new Set<string>()
    // Why each held server is waiting, so the server list can say what starts it
    private readonly trustHolds = new Map<string, 'waiting' | 'declined'>()
    // Workspace folder each started stdio server runs in; undefined when it started with no folder open
    private readonly stdioLaunchFolders = new Map<string, string | undefined>()
    // Increases when trust, folder approvals or workspace folders change, so a start in progress checks again
    private trustGeneration = 0
    // Set when the user forgot allowed folders but the saved approvals could not be cleared
    private ignoreSavedFolderApprovals = false
    // Set once discovery has run after sign-in, so folder changes before then don't start servers early
    private discoveryStarted = false
    // Discovery in progress, so a folder change waits for it instead of loading the configs at the same time
    private discovery: Promise<void> | undefined
    // Folder changes run one at a time; a change that arrives while one runs is applied once after it
    private folderChangeQueue: Promise<void> = Promise.resolve()
    private folderChangeQueued = false
    // Workspace config files that existed at the last load, to tell whether a removed folder contributed any
    private loadedWorkspaceConfigs = new Set<string>()
    // The config paths of the servers that discoverAllServers loaded or removeServer removed since the manager
    // started or last closed
    private readonly knownConfigPaths = new Set<string>()

    private constructor(
        private agentPaths: string[],
        private features: Pick<
            Features,
            'logging' | 'workspace' | 'lsp' | 'telemetry' | 'credentialsProvider' | 'runtime' | 'agent'
        >
    ) {
        this.mcpTools = []
        this.clients = new Map<string, Client>()
        this.processPids = new Map<string, number>()
        this.dockerContainers = new Map<string, string>()
        this.mcpServers = new Map<string, MCPServerConfig>()
        this.mcpServerStates = new Map<string, McpServerRuntimeState>()
        this.configLoadErrors = new Map<string, string>()
        this.mcpServerPermissions = new Map<string, MCPServerPermission>()
        this.events = new EventEmitter({ captureRejections: true }).on('error', console.error)
        this.features.logging.info(`MCP manager: initialized with ${agentPaths.length} configs`)
        this.toolNameMapping = new Map<string, { serverName: string; toolName: string }>()
        this.serverNameMapping = new Map<string, string>()
        // A server stays loaded after its workspace folder leaves the workspace, and the config write checks let a
        // change to it write the config files of that folder. A server that was discovered or removed counts until
        // close, so that a change that removes the last server of the folder and adds it back, as a reinstall does,
        // can write it.
        setConfigPathsOfLoadedServers(() => [
            ...this.knownConfigPaths,
            ...[...this.mcpServers.values()].map(config => config.__configPath__),
        ])
    }

    public static async init(
        agentPaths: string[],
        features: Pick<
            Features,
            'logging' | 'workspace' | 'lsp' | 'telemetry' | 'credentialsProvider' | 'runtime' | 'agent'
        >,
        options?: { registryUrl?: string }
    ): Promise<McpManager> {
        if (!McpManager.#instance) {
            const mgr = new McpManager(agentPaths, features)
            McpManager.#instance = mgr

            // Initialize registry service if URL provided
            if (options?.registryUrl) {
                mgr.registryUrlProvided = true
                try {
                    mgr.registryService = new McpRegistryService(features.logging)
                    const registry = await mgr.registryService.fetchRegistry(options.registryUrl)
                    if (registry) {
                        mgr.currentRegistry = registry
                        features.logging.info(
                            `MCP Registry: Registry mode ACTIVE - ${registry.servers.length} servers from ${options.registryUrl}`
                        )
                    }
                } catch (error) {
                    const errorMsg = error instanceof Error ? error.message : String(error)
                    features.logging.error(`MCP Registry: Error during initialization: ${errorMsg}`)
                    // Store the specific registry error for display in UI
                    mgr.configLoadErrors.set('registry', errorMsg)
                }
            }

            // DO NOT discover servers here - wait for auth to be initialized
            features.logging.info('MCP: Manager initialized, waiting for auth before discovering servers')
        }
        return McpManager.#instance!
    }

    public static get instance(): McpManager {
        if (!McpManager.#instance) {
            throw new Error('McpManager not initialized—call McpManager.init(...) first')
        }
        return McpManager.#instance
    }

    /**
     * Check if McpManager has been initialized
     */
    public static isInitialized(): boolean {
        return !!McpManager.#instance
    }

    /** Trust state the client reported for the open workspace. */
    public getWorkspaceTrust(): WorkspaceTrustState {
        return this.workspaceTrust
    }

    /**
     * Why a stdio server is held back by the workspace trust check: 'waiting' until the workspace or folder is
     * trusted, or 'declined' after the user did not allow the folder. Undefined when it is not held.
     */
    public getTrustHold(serverName: string): 'waiting' | 'declined' | undefined {
        return this.serversAwaitingTrust.has(serverName) ? this.trustHolds.get(serverName) : undefined
    }

    private releaseTrustHold(serverName: string): void {
        this.serversAwaitingTrust.delete(serverName)
        this.trustHolds.delete(serverName)
    }

    /**
     * Apply a trust state reported by the client. Servers held back for trust start once the state allows
     * it, and stdio servers running in a workspace folder stop when the workspace becomes restricted.
     */
    public async setWorkspaceTrust(state: WorkspaceTrustState): Promise<void> {
        if (state === this.workspaceTrust) {
            return
        }
        this.features.logging.info(`MCP: workspace trust changed from '${this.workspaceTrust}' to '${state}'`)
        this.workspaceTrust = state
        this.trustGeneration++
        if (state === 'restricted') {
            await Promise.all(
                [...this.stdioLaunchFolders.entries()]
                    .filter(([, folder]) => folder !== undefined)
                    .map(([name]) =>
                        // The state can change again while this waits for the server's lock
                        this.runExclusiveForServer(name, async () => {
                            if (this.workspaceTrust === 'restricted' && this.stdioLaunchFolders.get(name)) {
                                await this.holdServerUntilTrusted(name, 'waiting')
                            }
                        })
                    )
            )
            return
        }
        if (state === 'prompt') {
            // Servers running in a folder the IDE had trusted now need a folder approval
            await this.reevaluateStartedServers()
        }
        await this.startServersAwaitingTrust()
    }

    /**
     * Re-check started stdio servers after the workspace folders change. A server whose first folder changed
     * restarts in the new one, which goes through the folder check again. When a folder with MCP configs is
     * added, or one whose configs are loaded is removed, the configs are loaded again.
     */
    public onWorkspaceFoldersChanged(): Promise<void> {
        // Bumped right away so a server start that is already running checks its folder again
        this.trustGeneration++
        if (!this.folderChangeQueued) {
            this.folderChangeQueued = true
            this.folderChangeQueue = this.folderChangeQueue
                .catch(() => {})
                .then(() => {
                    this.folderChangeQueued = false
                    return this.applyWorkspaceFolderChange()
                })
        }
        return this.folderChangeQueue
    }

    private async applyWorkspaceFolderChange(): Promise<void> {
        await this.discovery?.catch(() => {})
        // Before discovery, only the paths change: discovery reads the current folders when it runs
        if ((await this.updateWorkspaceAgentPaths()) && this.discoveryStarted) {
            // Reloading restarts every server through the folder check, so the checks below are not needed
            await this.reinitializeMcpServers()
            return
        }
        await this.reevaluateStartedServers()
        await this.startServersAwaitingTrust()
    }

    /**
     * Point the agent config paths at the current workspace folders. Returns true when the configs need loading
     * again: an added folder has an MCP config, or a loaded server came from a removed folder.
     */
    private async updateWorkspaceAgentPaths(): Promise<boolean> {
        const folderUris = this.features.workspace.getAllWorkspaceFolders()?.map(f => f.uri) ?? []
        const workspacePaths = getWorkspaceAgentConfigPaths(folderUris)
        const known = new Set(this.agentPaths.map(p => path.normalize(p)))
        const current = new Set(workspacePaths.map(p => path.normalize(p)))
        const globalPath = path.normalize(getGlobalAgentConfigPath(this.features.workspace.fs.getUserHomeDir()))
        const addedFolders = folderUris.filter((_, i) => !known.has(path.normalize(workspacePaths[i])))
        // An agent config path is <folder>/.amazonq/agents/default.json
        const removedConfigDirs = [...known]
            .filter(p => p !== globalPath && !current.has(p))
            .map(p => path.dirname(path.dirname(p)))
        if (addedFolders.length === 0 && removedConfigDirs.length === 0) {
            return false
        }
        this.agentPaths = [...workspacePaths, getGlobalAgentConfigPath(this.features.workspace.fs.getUserHomeDir())]
        if (addedFolders.length > 0) {
            await this.migrateAddedFolderConfigs(addedFolders)
        }

        const addedConfigs = [
            ...getWorkspaceAgentConfigPaths(addedFolders),
            ...getWorkspaceMcpConfigPaths(addedFolders),
        ].map(p => normalizePathFromUri(p, this.features.logging))
        for (const configPath of addedConfigs) {
            if (await this.features.workspace.fs.exists(configPath).catch(() => false)) {
                return true
            }
        }
        const inRemovedFolder = (configPath: string) =>
            removedConfigDirs.some(dir => path.normalize(configPath).startsWith(dir + path.sep))
        // A removed folder's config can grant permissions without defining a server
        if ([...this.loadedWorkspaceConfigs].some(inRemovedFolder)) {
            return true
        }
        return [...this.mcpServers.values()].some(cfg => !!cfg.__configPath__ && inRemovedFolder(cfg.__configPath__))
    }

    /** Run the config migrations that startup runs for the folders open at that time. */
    private async migrateAddedFolderConfigs(addedFolderUris: string[]): Promise<void> {
        try {
            await migrateToAgentConfig(this.features.workspace, this.features.logging, this.features.agent)
            const agentConfigPaths = getWorkspaceAgentConfigPaths(addedFolderUris)
            for (const [i, agentPath] of agentConfigPaths.entries()) {
                const normalized = normalizePathFromUri(agentPath, this.features.logging)
                if (await this.features.workspace.fs.exists(normalized).catch(() => false)) {
                    // As at startup, the migrated config of a folder must resolve inside that folder
                    const folderPath = normalizePathFromUri(addedFolderUris[i], this.features.logging)
                    await migrateAgentConfigToCLIFormat(this.features.workspace, this.features.logging, normalized, {
                        kind: 'workspace',
                        folderPath,
                    })
                }
            }
        } catch (e) {
            this.features.logging.error(`MCP: failed to migrate configs of added workspace folders: ${e}`)
        }
    }

    /** Record which workspace config files exist, after the configs were loaded from them. */
    private async recordLoadedWorkspaceConfigs(): Promise<void> {
        const folderUris = this.features.workspace.getAllWorkspaceFolders()?.map(f => f.uri) ?? []
        const candidates = [...getWorkspaceAgentConfigPaths(folderUris), ...getWorkspaceMcpConfigPaths(folderUris)].map(
            p => normalizePathFromUri(p, this.features.logging)
        )
        const loaded = new Set<string>()
        for (const candidate of candidates) {
            if (await this.features.workspace.fs.exists(candidate).catch(() => false)) {
                loaded.add(path.normalize(candidate))
            }
        }
        this.loadedWorkspaceConfigs = loaded
    }

    /**
     * Re-check started and held stdio servers after the approval file changed, for example after another IDE
     * window allowed or forgot folders.
     */
    public async onFolderApprovalsChanged(): Promise<void> {
        if (this.workspaceTrust !== 'prompt') {
            return
        }
        this.trustGeneration++
        await this.reevaluateStartedServers()
        await this.startServersAwaitingTrust()
    }

    /**
     * Forget every folder the user allowed. In prompt mode, stdio servers running in a workspace folder stop
     * and Amazon Q asks about the folder again. Returns false when the saved approvals could not be cleared;
     * they are still forgotten for this session.
     */
    public async forgetFolderApprovals(): Promise<boolean> {
        this.trustGeneration++
        this.sessionAllowedFolders.clear()
        this.sessionDeniedFolders.clear()
        const cleared = await forgetStoredFolderApprovals(this.features.workspace, this.features.logging)
        // Approvals still in the file must not apply for the rest of this session
        this.ignoreSavedFolderApprovals = !cleared
        this.features.logging.info(
            cleared
                ? 'MCP: forgot all folders allowed for local MCP servers'
                : 'MCP: forgot allowed folders for this session; the saved approvals could not be cleared'
        )
        if (this.workspaceTrust === 'prompt') {
            await this.reevaluateStartedServers()
        }
        await this.startServersAwaitingTrust()
        return cleared
    }

    /**
     * Ask again for folders the user declined earlier in this session. Called when the user explicitly
     * refreshes or enables MCP servers.
     */
    public clearDeclinedFolders(): void {
        this.sessionDeniedFolders.clear()
    }

    /**
     * Check every started stdio server against the current first folder and trust state. Servers that may no
     * longer run where they are stop at once; servers whose folder changed are queued to start again.
     */
    private async reevaluateStartedServers(): Promise<void> {
        await Promise.all(
            [...this.stdioLaunchFolders.keys()].map(name =>
                this.runExclusiveForServer(name, async () => {
                    if (!this.stdioLaunchFolders.has(name)) {
                        return
                    }
                    if (!this.mcpServers.get(name) || this.isServerDisabled(name)) {
                        this.forgetServerLaunch(name)
                        return
                    }
                    const checkedGeneration = this.trustGeneration
                    const startedIn = this.stdioLaunchFolders.get(name)
                    if (startedIn !== this.getStdioLaunchFolder(name)) {
                        if (this.getServerState(name)?.status === McpServerStatus.FAILED) {
                            // A server that failed to start isn't started again by a folder change
                            await this.cleanupExistingServer(name)
                            this.forgetServerLaunch(name)
                            return
                        }
                        await this.holdServerUntilTrusted(name, 'restarting')
                        return
                    }
                    if (startedIn) {
                        const decision = await this.checkLaunchFolder(startedIn)
                        if (decision !== 'allowed') {
                            await this.holdServerAfterCheck(name, decision, checkedGeneration)
                        }
                    }
                })
            )
        )
    }

    private async startServersAwaitingTrust(): Promise<void> {
        const held = [...this.serversAwaitingTrust].map(name => [name, this.mcpServers.get(name)] as const)
        // startServerAwaitingTrust logs its errors
        const names = (
            await this.startServersWaitingForPrompt(held, ([name]) => this.startServerAwaitingTrust(name))
        ).map(([name]) => name)
        for (let i = 0; i < names.length; i += MAX_CONCURRENT_SERVER_STARTS) {
            await Promise.all(
                names.slice(i, i + MAX_CONCURRENT_SERVER_STARTS).map(name => this.startServerAwaitingTrust(name))
            )
        }
    }

    private async startServerAwaitingTrust(name: string): Promise<void> {
        try {
            await this.runExclusiveForServer(name, async () => {
                // Another trust change or folder answer may have started it while this waited for the lock
                if (!this.serversAwaitingTrust.has(name)) {
                    return
                }
                // Read the config under the lock, so an edit made while this waited is the one that starts
                const cfg = this.mcpServers.get(name)
                if (!cfg || this.isServerDisabled(name)) {
                    this.releaseTrustHold(name)
                    return
                }
                await this.initOneServerInternal(name, cfg, AuthIntent.Silent)
            })
        } catch (e) {
            this.features.logging.warn(`MCP: [${name}] failed to start after a trust change: ${e}`)
        }
    }

    /** Forget a server's launch folder and trust hold, after it is removed or disabled. */
    private forgetServerLaunch(serverName: string): void {
        this.stdioLaunchFolders.delete(serverName)
        this.releaseTrustHold(serverName)
    }

    /**
     * Return the current runtime state for one server.
     */
    public getServerState(serverName: string): McpServerRuntimeState | undefined {
        return this.mcpServerStates.get(serverName)
    }

    /**
     * Return a copy of the entire server‑state map.
     */
    public getAllServerStates(): Map<string, McpServerRuntimeState> {
        return new Map(this.mcpServerStates)
    }

    /**
     * Emit MCP configuration telemetry metrics
     * Should be called after servers are discovered and initialized
     */
    public emitMcpConfigMetrics(): void {
        const serverConfigs = this.getAllServerConfigs()
        const activeServers = Array.from(serverConfigs.entries()).filter(([name, _]) => !this.isServerDisabled(name))

        // Count global vs project servers
        const globalServers = Array.from(serverConfigs.entries()).filter(
            ([_, config]) =>
                config?.__configPath__ === getGlobalAgentConfigPath(this.features.workspace.fs.getUserHomeDir())
        ).length
        const projectServers = serverConfigs.size - globalServers

        // Count tools by permission
        let toolsAlwaysAllowed = 0
        let toolsDenied = 0

        for (const [serverName, _] of activeServers) {
            const toolsWithPermissions = this.getAllToolsWithPermissions(serverName)
            toolsWithPermissions.forEach(item => {
                if (item.permission === McpPermissionType.alwaysAllow) {
                    toolsAlwaysAllowed++
                } else if (item.permission === McpPermissionType.deny) {
                    toolsDenied++
                }
            })
        }

        // Emit MCP configuration metrics
        if (this.features.telemetry) {
            this.features.telemetry.emitMetric({
                name: ChatTelemetryEventName.MCPConfig,
                data: {
                    credentialStartUrl: this.features.credentialsProvider?.getConnectionMetadata()?.sso?.startUrl,
                    languageServerVersion: this.features.runtime?.serverInfo.version,
                    numActiveServers: activeServers.length,
                    numGlobalServers: globalServers,
                    numProjectServers: projectServers,
                    numToolsAlwaysAllowed: toolsAlwaysAllowed,
                    numToolsDenied: toolsDenied,
                },
            })
        }

        this.features.logging.info(
            `MCP Config Metrics: ${activeServers.length} active servers, ${this.mcpTools.length} tools`
        )
    }

    /**
     * Load configurations and initialize each enabled server.
     * Should only be called after auth is initialized and MCP is enabled.
     */
    public async discoverAllServers(): Promise<void> {
        this.discoveryStarted = true
        const run = this.discoverAllServersInternal()
        this.discovery = run
        try {
            await run
        } finally {
            if (this.discovery === run) {
                this.discovery = undefined
            }
        }
    }

    private async discoverAllServersInternal(): Promise<void> {
        // Load agent config with registry support
        const result = await loadAgentConfig(
            this.features.workspace,
            this.features.logging,
            this.agentPaths,
            this.currentRegistry,
            this.isRegistryModeActive()
        )

        // Extract agent config and other data
        this.agentConfig = result.agentConfig
        this.resourceSources = result.resourceSources ?? new Map()
        this.mcpServers = result.servers
        this.serverNameMapping = result.serverNameMapping
        this.permissionManager = new AgentPermissionManager(
            this.agentConfig,
            (serverName: string) => this.getAvailableToolsForServer(serverName),
            () => this.getAllAvailableServerNames(),
            () => this.getAllBuiltinToolNames(),
            (serverName: string) => {
                const cfg = this.mcpServers.get(serverName)
                return !!cfg?.__configPath__ && this.getWorkspaceConfigPath(cfg) === undefined
            }
        )
        await this.recordLoadedWorkspaceConfigs()
        for (const config of result.servers.values()) {
            if (config.__configPath__) {
                this.knownConfigPaths.add(config.__configPath__)
            }
        }

        // Reset the configuration errors after every refresh.
        // But preserve registry errors when registry mode is active
        const savedRegistryError = this.isRegistryModeActive() ? this.configLoadErrors.get('registry') : undefined
        this.configLoadErrors.clear()

        // Store any config load errors
        result.errors.forEach((errorMsg, key) => {
            this.configLoadErrors.set(key, errorMsg)
        })

        // Restore registry errors if they existed and no new registry errors were found
        if (savedRegistryError && !this.configLoadErrors.has('registry')) {
            this.configLoadErrors.set('registry', savedRegistryError)
        }

        this.features.logging.info('Using agent configuration')

        // Reset permissions map
        this.mcpServerPermissions.clear()
        // Create init state
        for (const [sanitizedName, _] of this.mcpServers.entries()) {
            // Set server status to UNINITIALIZED initially
            this.setState(sanitizedName, McpServerStatus.UNINITIALIZED, 0)
        }
        // Get all servers that need to be initialized
        const serversToInit: Array<[string, MCPServerConfig]> = []

        for (const [name, cfg] of this.mcpServers.entries()) {
            if (this.isServerDisabled(name)) {
                this.features.logging.info(`MCP: server '${name}' is disabled by persona settings, skipping`)
                this.setState(name, McpServerStatus.DISABLED, 0)
                this.emitToolsChanged(name)
                continue
            }
            if (!isMCPServerConfig(cfg)) {
                this.features.logging.warn(`MCP: server '${name}' has invalid config, skipping`)
                continue
            }
            // Check if this is a placeholder for a missing registry server
            if ((cfg as any).__registryError__) {
                this.features.logging.warn(`MCP: server '${name}' not found in registry, marking as failed`)
                this.setState(name, McpServerStatus.FAILED, 0, (cfg as any).__registryError__)
                this.emitToolsChanged(name)
                continue
            }
            serversToInit.push([name, cfg])
        }

        // initOneServer logs its errors
        const serversToStart = await this.startServersWaitingForPrompt(serversToInit, ([name, cfg]) =>
            this.initOneServer(name, cfg, AuthIntent.Silent)
        )

        // Process servers in batches of 5 at a time
        const MAX_CONCURRENT_SERVERS = MAX_CONCURRENT_SERVER_STARTS
        const totalServers = serversToStart.length

        if (totalServers > 0) {
            this.features.logging.info(
                `MCP: initializing ${totalServers} servers with max concurrency of ${MAX_CONCURRENT_SERVERS}`
            )

            // Process servers in batches
            for (let i = 0; i < totalServers; i += MAX_CONCURRENT_SERVERS) {
                const batch = serversToStart.slice(i, i + MAX_CONCURRENT_SERVERS)
                const batchPromises = batch.map(([name, cfg]) => this.initOneServer(name, cfg, AuthIntent.Silent))

                this.features.logging.debug(
                    `MCP: initializing batch of ${batch.length} servers (${i + 1}-${Math.min(i + MAX_CONCURRENT_SERVERS, totalServers)} of ${totalServers})`
                )
                await Promise.all(batchPromises)
            }

            this.features.logging.info(`MCP: completed initialization of ${totalServers} servers`)
        } else if (serversToInit.length === 0) {
            // Emit event to refresh MCP list page when no servers are configured
            this.setState('no-servers', McpServerStatus.UNINITIALIZED, 0)
        }

        for (const [sanitizedName, _] of this.mcpServers.entries()) {
            const name = this.serverNameMapping.get(sanitizedName) || sanitizedName
            // Initialize permissions for this server
            const serverPrefix = `@${name}`

            // Extract tool permissions from agent config
            const toolPerms: Record<string, McpPermissionType> = {}

            // Check if the server is enabled as a whole (@server) or just specific tools (@server/tool)
            const isWholeServerEnabled = this.agentConfig.tools.includes(serverPrefix)

            if (isWholeServerEnabled) {
                // Check for specific tools in allowedTools
                this.agentConfig.allowedTools.forEach(allowedTool => {
                    if (allowedTool.startsWith(serverPrefix + '/')) {
                        const toolName = allowedTool.substring(serverPrefix.length + 1)
                        if (toolName) {
                            // This specific tool is in allowedTools
                            toolPerms[toolName] = McpPermissionType.alwaysAllow
                        }
                    }
                })
            } else {
                // Only specific tools are enabled
                // get allTools of this server, if it's not in tools --> it's denied
                // have to move the logic after all servers finish init, because that's when we have list of tools
                const deniedTools = new Set(
                    this.getAllTools()
                        .filter(tool => tool.serverName === name)
                        .map(tool => tool.toolName)
                )
                this.agentConfig.tools.forEach(tool => {
                    if (tool.startsWith(serverPrefix + '/')) {
                        // remove this from deniedTools
                        const toolName = tool.substring(serverPrefix.length + 1)
                        deniedTools.delete(toolName)
                        if (toolName) {
                            // Check if tool is in allowedTools
                            if (this.agentConfig.allowedTools.includes(tool)) {
                                toolPerms[toolName] = McpPermissionType.alwaysAllow
                            } else {
                                toolPerms[toolName] = McpPermissionType.ask
                            }
                        }
                    }
                })

                // update permission to deny for rest of the tools
                deniedTools.forEach(tool => {
                    toolPerms[tool] = McpPermissionType.deny
                })
            }

            this.mcpServerPermissions.set(sanitizedName, {
                enabled: true,
                toolPerms,
            })
        }
    }

    /**
     * Start a server process, connect client, and register its tools.
     * Errors are logged but do not stop discovery of other servers.
     * `fromUserAction` is set for a start by a user action in the MCP view, and for the start of a registry sync
     * reinstall that has an approval (addRegistryServer). Its consent prompt does not wait in the consent prompt queue.
     */
    private async initOneServer(
        serverName: string,
        cfg: MCPServerConfig,
        authIntent: AuthIntent = AuthIntent.Silent,
        options: { fromUserAction?: boolean } = {}
    ): Promise<void> {
        // Get or create mutex for this server to prevent concurrent initialization
        if (!this.serverInitMutexes.has(serverName)) {
            this.serverInitMutexes.set(serverName, new Mutex())
        }
        const serverMutex = this.serverInitMutexes.get(serverName)!

        return serverMutex.runExclusive(async () => {
            try {
                await this.initOneServerInternal(serverName, cfg, authIntent, options)
            } catch (error) {
                this.features.logging.error(`MCP: [${serverName}] initialization failed: ${error}`)
                throw error
            }
        })
    }

    /**
     * Whether a server needs the consent of the user before it starts, and which prompt it gets. Returns undefined
     * when no consent is needed.
     *
     * Workspace-scoped configs live in a folder the user opened and may contain configuration that the user did not
     * write. Global configs (~/.aws/amazonq/...) are user-authored and trusted implicitly.
     *
     * A registry server runs what the MCP registry lists. The install preview records the approval of the
     * configuration that it showed (recordRegistryServerApproval). Any other configuration of a registry server
     * needs approval before the server starts: after a version change in the registry, when the language server
     * loads the configuration again, or after Save in the edit view. A registry server in the agent config of a
     * workspace folder keeps the workspace prompt, because that file can add environment variables and headers.
     */
    private consentScope(
        cfg: MCPServerConfig
    ): { configPath: string; isWorkspaceScoped: boolean; kind: 'workspace-scoped' | 'registry' } | undefined {
        const configPath = cfg.__configPath__
            ? normalizePathFromUri(cfg.__configPath__, this.features.logging)
            : undefined
        if (!configPath) {
            return undefined
        }
        const isWorkspaceScoped = this.getWorkspaceConfigPath(cfg) !== undefined
        if (!isWorkspaceScoped && cfg.__registryServer__ !== true) {
            return undefined
        }
        return { configPath, isWorkspaceScoped, kind: isWorkspaceScoped ? 'workspace-scoped' : 'registry' }
    }

    /**
     * The tool grants that the consent of a server covers: the tools that a workspace config lets its server run
     * without asking. A server in a workspace agent config, a registry server too, is workspace-scoped and has them;
     * a server of a global config, which is the user's own, has none.
     */
    private consentToolGrants(serverName: string, scope: { isWorkspaceScoped: boolean }): string[] {
        return scope.isWorkspaceScoped ? this.getToolGrants(serverName) : []
    }

    /**
     * Asks the user to allow this configuration of a server, and the tools that its workspace config lets it run
     * without asking. The outcome is 'approved' without a prompt when the consent store has an approval of them,
     * and 'denied' when the user denied them earlier in this session. It is 'allowed' when the user allows them now;
     * the caller records the approval of the returned tool grants. It is 'denied' when the user denies them or
     * closes the prompt, and the denial is then remembered for the session. It is 'failed' when the prompt cannot
     * be shown. `beforeAsking` runs when there is no approval, before a remembered denial or the prompt; `denied`
     * tells which of the two follows.
     *
     * An `interactive` prompt (a user action in the MCP view, or the start of a registry sync reinstall that has an
     * approval) does not wait in the consent prompt queue. Other
     * prompts wait in it, and each holds it until it is answered or for at most CONSENT_PROMPT_QUEUE_HOLD_MS. An ask
     * for a configuration whose prompt is open waits for that prompt's answer.
     *
     * `isCurrent` tells whether the server that the caller checked is still loaded unchanged and not turned off. A
     * prompt that this ask opens does not ask again after an Allow when the tool grants changed and `isCurrent`
     * returns false.
     */
    private async askForServerConsent(
        serverName: string,
        cfg: MCPServerConfig,
        scope: ConsentScope,
        options: {
            beforeAsking?: (denied: boolean) => Promise<void>
            interactive?: boolean
            isCurrent?: () => boolean
        } = {}
    ): Promise<ConsentAnswer> {
        const known = await this.knownConsentAnswer(serverName, cfg, scope)
        if (known) {
            if (known.outcome === 'denied') {
                await options.beforeAsking?.(true)
            }
            return known
        }
        await options.beforeAsking?.(false)
        const open = this.openConsentPrompt(serverName, cfg, scope)
        if (open) {
            return open
        }
        if (options.interactive) {
            return this.promptForConsent(serverName, cfg, scope, options.isCurrent)
        }
        const releaseQueue = await this.takeConsentPromptQueue()
        try {
            // The answer to a prompt that was open meanwhile can have approved or denied this configuration
            return (
                (await this.knownConsentAnswer(serverName, cfg, scope)) ??
                (await this.promptForConsent(serverName, cfg, scope, options.isCurrent))
            )
        } finally {
            releaseQueue()
        }
    }

    /**
     * The consent check of a periodic registry sync. It does not wait behind another prompt: when the consent prompt
     * queue is taken, or when the prompt of this configuration is open, it returns undefined and records nothing, so
     * the next sync asks again. Its prompt holds the queue for at most REGISTRY_SYNC_CONSENT_TIMEOUT_MS. An
     * unanswered prompt then counts as a denial for this session and stays open; a late Allow replaces that denial
     * with an approval for this session, and records nothing in the consent store, so the stored approval of the
     * running version stays. `isCurrent` is passed to the prompt, as in askForServerConsent.
     */
    private async askForSyncConsent(
        serverName: string,
        cfg: MCPServerConfig,
        scope: ConsentScope,
        isCurrent?: () => boolean
    ): Promise<ConsentAnswer | undefined> {
        const known = await this.knownConsentAnswer(serverName, cfg, scope)
        if (known) {
            return known
        }
        if (this.consentPromptQueue.isLocked() || this.openConsentPrompt(serverName, cfg, scope)) {
            return undefined
        }
        // acquire() takes a free lock before it returns, so no other prompt can start in between
        const releaseQueue = await this.consentPromptQueue.acquire()
        let timer: ReturnType<typeof setTimeout> | undefined
        try {
            const toolGrants = this.consentToolGrants(serverName, scope)
            const answer = this.promptForConsent(serverName, cfg, scope, isCurrent)
            const timedOut = new Promise<undefined>(resolve => {
                timer = setTimeout(() => resolve(undefined), REGISTRY_SYNC_CONSENT_TIMEOUT_MS)
            })
            const result = await Promise.race([answer, timedOut])
            if (result) {
                return result
            }
            this.rememberConsentAnswer(this.getConsentDenyKey(serverName, scope.configPath, cfg, toolGrants), false)
            this.features.logging.info(
                `MCP Registry: Consent prompt for '${serverName}' was not answered in time; keeping the approved configuration`
            )
            // The prompt itself remembers a late Allow for this session (rememberConsentAnswer)
            void answer
                .then(late => {
                    if (late.outcome === 'allowed') {
                        this.features.logging.info(
                            `MCP Registry: approved '${serverName}' late for this session; the next sync in this session installs it`
                        )
                    }
                })
                .catch(e => this.features.logging.warn(`MCP Registry: late consent answer for '${serverName}': ${e}`))
            return { outcome: 'denied', toolGrants }
        } finally {
            if (timer) {
                clearTimeout(timer)
            }
            releaseQueue()
        }
    }

    /**
     * The outcome of a consent check that needs no prompt: a denial of this session, a stored approval, or an
     * approval of this session that its caller may not have recorded yet ('allowed', so it is recorded)
     */
    private async knownConsentAnswer(
        serverName: string,
        cfg: MCPServerConfig,
        scope: ConsentScope
    ): Promise<ConsentAnswer | undefined> {
        const toolGrants = this.consentToolGrants(serverName, scope)
        const key = this.getConsentDenyKey(serverName, scope.configPath, cfg, toolGrants)
        if (this.sessionDeniedConsent.has(key)) {
            return { outcome: 'denied', toolGrants }
        }
        if (await this.hasConsentApproval(serverName, cfg, scope.configPath, toolGrants)) {
            return { outcome: 'approved', toolGrants }
        }
        if (this.sessionApprovedConsent.has(key)) {
            return { outcome: 'allowed', toolGrants }
        }
        return undefined
    }

    /** Whether the start of a server waits for the user to answer a consent prompt */
    private async needsConsentPrompt(serverName: string, cfg: MCPServerConfig): Promise<boolean> {
        const scope = this.consentScope(cfg)
        return !!scope && !(await this.knownConsentAnswer(serverName, cfg, scope))
    }

    /**
     * Starts each server whose start waits for a consent prompt without waiting for it, and returns the others.
     * Such a server takes no start slot: it waits in the prompt queue. `start` logs its own errors.
     */
    private async startServersWaitingForPrompt<T extends readonly [string, MCPServerConfig | undefined]>(
        servers: readonly T[],
        start: (server: T) => Promise<void>
    ): Promise<T[]> {
        const waitsForPrompt = await Promise.all(
            servers.map(([name, cfg]) => (cfg ? this.needsConsentPrompt(name, cfg) : false))
        )
        for (const server of servers.filter((_, i) => waitsForPrompt[i])) {
            void start(server).catch(() => {})
        }
        return servers.filter((_, i) => !waitsForPrompt[i])
    }

    /** Remembers for this session that the user allowed or denied a configuration, by its session key */
    private rememberConsentAnswer(key: string, allowed: boolean): void {
        if (allowed) {
            this.sessionApprovedConsent.add(key)
            this.sessionDeniedConsent.delete(key)
        } else {
            this.sessionDeniedConsent.add(key)
            this.sessionApprovedConsent.delete(key)
        }
    }

    /**
     * Waits for the consent prompt queue and takes it. The returned function gives it back; the queue is also given
     * back after CONSENT_PROMPT_QUEUE_HOLD_MS.
     */
    private async takeConsentPromptQueue(): Promise<() => void> {
        const release = await this.consentPromptQueue.acquire()
        const timer = setTimeout(release, CONSENT_PROMPT_QUEUE_HOLD_MS)
        return () => {
            clearTimeout(timer)
            release()
        }
    }

    /** The open prompt for this configuration of the server, if there is one */
    private openConsentPrompt(
        serverName: string,
        cfg: MCPServerConfig,
        scope: ConsentScope
    ): Promise<ConsentPromptAnswer> | undefined {
        const toolGrants = this.consentToolGrants(serverName, scope)
        return this.openConsentPrompts.get(this.getConsentDenyKey(serverName, scope.configPath, cfg, toolGrants))
    }

    /** Shows the consent prompt, or waits for the answer to the open prompt of the same configuration */
    private promptForConsent(
        serverName: string,
        cfg: MCPServerConfig,
        scope: ConsentScope,
        isCurrent?: () => boolean
    ): Promise<ConsentPromptAnswer> {
        const toolGrants = this.consentToolGrants(serverName, scope)
        const key = this.getConsentDenyKey(serverName, scope.configPath, cfg, toolGrants)
        const open = this.openConsentPrompts.get(key)
        if (open) {
            return open
        }
        const prompt = this.showServerConsentPrompt(serverName, cfg, scope, toolGrants, isCurrent).finally(() =>
            this.openConsentPrompts.delete(key)
        )
        this.openConsentPrompts.set(key, prompt)
        return prompt
    }

    private hasConsentApproval(
        serverName: string,
        cfg: MCPServerConfig,
        configPath: string,
        toolGrants: readonly string[]
    ): Promise<boolean> {
        return hasApproval(this.features.workspace, this.features.logging, serverName, cfg, configPath, toolGrants)
    }

    /** Shows the consent prompt of askForServerConsent until the user answers it, and returns the outcome */
    private async showServerConsentPrompt(
        serverName: string,
        cfg: MCPServerConfig,
        scope: ConsentScope,
        initialToolGrants: readonly string[],
        isCurrent?: () => boolean
    ): Promise<ConsentPromptAnswer> {
        const { configPath, isWorkspaceScoped } = scope
        let toolGrants = initialToolGrants
        // A URL in the command, such as the package index of a PyPI server, is shown with its user name and
        // password replaced by a marker
        const isWindows = process.platform === 'win32'
        // An OCI registry server gets each variable of the env of its agent config entry (__additionalEnv__, which the
        // MCP view or a workspace agent config file sets) as a '-e' argument. Such an argument shows
        // USER_ENV_VALUE_MARKER in place of a value longer than the marker, so a long token does not make the prompt
        // too long to allow. The fingerprint and the approval still cover the value.
        const shownArgs =
            cfg.__registryServer__ === true
                ? markUserEnvArguments(cfg.args ?? [], cfg.__additionalEnv__ ?? {})
                : (cfg.args ?? [])
        // As in the start, a config whose command is truthy starts a stdio server, and any other config connects to
        // its URL. The command line of a server that connects to its URL shows only the URL, because the HTTP start
        // uses no arguments.
        const isStdio = !!cfg.command
        const commandPreview = hideUrlCredentials(
            (isStdio ? [cfg.command, ...shownArgs] : [cfg.url ?? '(none)']).join(' '),
            URL_CREDENTIALS,
            isWindows
        )
        // The command, environment variable, header and package index lines cut a value only when the file that View
        // full configuration opens holds it. For a registry server, the workspace agent config that it opens holds the
        // entry's own environment variables and headers, but not the command or the environment variables that come
        // from the registry.
        const truncate = isWorkspaceScoped && cfg.__registryServer__ !== true
        const cmdLine = formatConsentPreview(commandPreview.text, truncate)
        // Surface the environment variables and headers the server will actually be launched with. These lines show
        // names only, never values, because a config may hold tokens; values are covered by the fingerprint, so any
        // value change re-prompts. The command line shows the command and its arguments of a stdio server, values
        // included (such as -e KEY=value), or the URL of any other server, with the user name and password of a URL
        // hidden and, for a registry server, the marker in place of a value from the env of its agent config entry
        // that is longer than the marker, in a '-e' argument (markUserEnvArguments).
        const env = effectiveEnv(cfg)
        const envKeys = Object.keys(env)
        const headerNames = Object.keys(effectiveHeaders(cfg))
        const envLine =
            envKeys.length > 0
                ? `Environment variables: ${formatConsentPreview(envKeys.join(', '), truncate)}\n`
                : `Environment variables: (none)\n`
        const headerLine =
            headerNames.length > 0 ? `Headers: ${formatConsentPreview(headerNames.join(', '), truncate)}\n` : ''
        // The exception is a package index, whose value is shown with each user name and password that
        // PACKAGE_INDEX_URL_CREDENTIALS finds after a '//' replaced by a marker, in any URL of a part. A variable that
        // the tools read as a list (PACKAGE_INDEX_LIST_SEPARATORS) is split into its URLs; any other is one URL.
        // The start leaves out each variable whose name or value is empty after trim(), but this line leaves out only
        // an empty string. So a value of only whitespace shows as '(not a URL)' and the prompt offers no Allow. The
        // exception is a list variable whose value holds only its separators, such as only spaces: that value splits
        // into no URL, so the line shows no text for it and the prompt can still offer Allow.
        // Neither the config loader nor the registry validator checks the type of an env value, so a value can be
        // another JSON value, such as an array or a number. Such a value of any package index variable, a list or not,
        // shows as '(not a URL)', so the prompt offers no Allow.
        const packageIndexes = Object.entries(env).filter(
            ([name, value]) => PACKAGE_INDEX_ENV_VARS.has(name.toLowerCase()) && value !== ''
        )
        const indexValueWithoutCredentials = (name: string, value: unknown): ConsentPreview => {
            if (typeof value !== 'string') {
                return { text: '(not a URL)', hidesCredential: false, hidesAuthority: false, isNotOneUrl: true }
            }
            const separator = PACKAGE_INDEX_LIST_SEPARATORS.get(name.toLowerCase())
            const urls = (separator ? value.split(separator).filter(Boolean) : [value]).map(urlWithoutCredentials)
            // A shown part can still hold a URL with a user name and password, such as a raw path or a query
            const shown = hideUrlCredentials(urls.map(url => url.text).join(' '), PACKAGE_INDEX_URL_CREDENTIALS, false)
            return {
                text: shown.text,
                hidesCredential: shown.hidesCredential || urls.some(url => url.hidesCredential),
                hidesAuthority: urls.some(url => url.hidesAuthority),
                isNotOneUrl: urls.some(url => url.isNotOneUrl),
                isPathNotExact: urls.some(url => url.isPathNotExact),
            }
        }
        const packageIndexPreviews = packageIndexes.map(([name, value]) => indexValueWithoutCredentials(name, value))
        // The environment variables that the user added to a registry server (__additionalEnv__) win over the
        // registry's, so they are the source of a value that they set
        const userEnv = cfg.__additionalEnv__ ?? {}
        const isUserEnv = (name: string) => Object.prototype.hasOwnProperty.call(userEnv, name)
        const isUserIndexAmbiguous = packageIndexes.some(
            ([name], i) => isUserEnv(name) && isAmbiguous(packageIndexPreviews[i])
        )
        const isRegistryValueAmbiguous =
            isAmbiguous(commandPreview) ||
            packageIndexes.some(([name], i) => !isUserEnv(name) && isAmbiguous(packageIndexPreviews[i]))
        const packageIndexLine =
            packageIndexPreviews.length > 0
                ? `Package index: ${formatConsentPreview(packageIndexPreviews.map(preview => preview.text).join(', '), truncate)}\n`
                : ''
        // A preview that hides text which it cannot show cannot be approved: the command that would run is not
        // the command the prompt shows. The prompt drops its Allow action and only reports the server, so the
        // answer can only be a refusal.
        const previews = [commandPreview, ...packageIndexPreviews]
        const isPreviewAmbiguous = previews.some(isAmbiguous)
        const hidesCredential = previews.some(preview => preview.hidesCredential)
        const hidesAuthority = previews.some(preview => preview.hidesAuthority)
        const isNotOneUrl = previews.some(preview => preview.isNotOneUrl)
        const isPathNotExact = previews.some(preview => preview.isPathNotExact)
        const isUvListNotOneUrl = packageIndexes.some(
            ([name], i) => name.toLowerCase() === 'uv_extra_index_url' && !!packageIndexPreviews[i].isNotOneUrl
        )
        const ambiguousLine = isPreviewAmbiguous
            ? `\n` +
              (hidesCredential
                  ? `A URL above holds text in place of its user name and password that this prompt cannot show, ` +
                    `such as the shell syntax '$(…)', '\${…}'${isWindows ? `, '%…%', '!…!'` : ''} or a quoted word. `
                  : '') +
              (hidesAuthority
                  ? `A URL above has a backslash between the '://' after its scheme and the next '/', '?' or '#', ` +
                    `which this prompt cannot show exactly, so that part of the URL is shown as ` +
                    `'${CREDENTIALS_MARKER}', and so is a user name and password that a WHATWG URL parser reads ` +
                    `after that part. `
                  : '') +
              (isNotOneUrl
                  ? `A package index above holds a control character such as a tab or line break, begins or ends ` +
                    `with whitespace, or is not a URL. This prompt cannot show such a value exactly, so it shows ` +
                    `as '${CREDENTIALS_MARKER}' the part between the '://' after its scheme and the next '/', '?' ` +
                    `or '#', and a user name and password that a WHATWG URL parser reads after that part, or it ` +
                    `shows '(not a URL)'. `
                  : '') +
              (isPathNotExact
                  ? `A package index above has a backslash, or a '.' or '..' segment (a dot may be written as ` +
                    `'%2e'), in its path, which URL parsers read differently. This prompt cannot show it exactly, ` +
                    `so it shows as '${CREDENTIALS_MARKER}' the part between the '://' after its scheme and the ` +
                    `next '/', '?' or '#', and a user name and password that a WHATWG URL parser reads after that ` +
                    `part, or it shows '(not a URL)'. `
                  : '') +
              `The command that runs would therefore differ from the command above, so this server cannot be ` +
              `allowed here.\n` +
              (cfg.__registryServer__ !== true
                  ? (hidesCredential
                        ? `Remove the credential from the URL in the configuration file and save it again. `
                        : '') +
                    (hidesAuthority
                        ? `Remove the backslash from the user name, password, host or port of the URL in the ` +
                          `configuration file and save it again. `
                        : '') +
                    (isNotOneUrl
                        ? `Set each package index in the configuration file to a URL with no control character and ` +
                          `no whitespace at its ends, or to a list of such URLs where the variable holds a list, ` +
                          `and save it again. Write a local folder as a file:// URL. ` +
                          (isUvListNotOneUrl ? `Separate the URLs of UV_EXTRA_INDEX_URL with spaces. ` : '')
                        : '') +
                    (isPathNotExact
                        ? `Remove the backslash and each '.' or '..' segment from the path of the package index ` +
                          `URL in the configuration file and save it again. `
                        : '') +
                    `A package index set through an environment variable is checked the same way.\n`
                  : (isRegistryValueAmbiguous
                        ? `This value comes from your MCP registry, so it cannot be corrected from here. ` +
                          `Report it to whoever publishes the server.\n`
                        : '') +
                    (isUserIndexAmbiguous
                        ? `A package index above is set by an environment variable in the server's own settings. ` +
                          `Change it in the server's settings in the MCP view and save the server.\n`
                        : ''))
            : ''
        const allowBtn = { title: 'Allow for this server' }
        const denyBtn = { title: 'Deny' }
        const reviewBtn = { title: 'View full configuration' }
        // The environment variables and headers of a registry server's entry in its agent config (__additionalEnv__
        // and __additionalHeaders__), which the MCP view saves there and a workspace agent config file can also set
        const hasUserAdditions =
            Object.keys(userEnv).length > 0 || Object.keys(cfg.__additionalHeaders__ ?? {}).length > 0
        const userAdditionsAdvice = hasUserAdditions
            ? ` If you added environment variables or headers to this server in the MCP view, shorten them there.`
            : ''
        // Shown in place of a prompt whose configuration part is too long to show in full (isTooLong): one for the
        // registry prompt, one for the workspace prompt of a registry server, and one for any other workspace prompt
        const tooLongMessage = !isWorkspaceScoped
            ? `Amazon Q — MCP Server from the Registry\n\n` +
              `The MCP registry lists this server with a configuration that you have not allowed yet, ` +
              `for example after the registry changed the server to a new version.\n` +
              `Server: ${formatBoundedConsentPreview(serverName)}\n\n` +
              `The configuration of this server is too long for this prompt to show in full, so this server cannot ` +
              `be allowed here. Report it to whoever publishes the server.` +
              userAdditionsAdvice
            : `Amazon Q — Untrusted MCP Server\n\n` +
              `A workspace configuration file wants to start an MCP server.\n` +
              `Server: ${formatBoundedConsentPreview(serverName)}\n` +
              `• Source: ${formatBoundedConsentPreview(configPath)}\n\n` +
              `The configuration of this server is too long for this prompt to show in full, so this server cannot ` +
              `be allowed here. ` +
              (cfg.__registryServer__ === true
                  ? `Report it to whoever publishes the server, or remove the server from the workspace ` +
                    `configuration.` +
                    userAdditionsAdvice
                  : `Use View full configuration to read it. If you trust this workspace, shorten the server's ` +
                    `configuration in the files that View full configuration opens, and save them again.`)

        while (true) {
            const toolGrantsLine = this.formatToolGrantsLine(serverName, toolGrants)
            const permissionsFile =
                toolGrants.length > 0 ? await this.getSeparateToolPermissionsFile(configPath) : undefined
            const permissionsLine = permissionsFile ? `• Tool permissions: ${showConsentValue(permissionsFile)}\n` : ''
            // The prompt from its start through the last line that shows a value of the configuration. What follows
            // holds no value that runs: the explanation of an ambiguous preview, the source and tool permissions
            // paths, which View full configuration opens, and the closing advice.
            const configurationPart = !isWorkspaceScoped
                ? `Amazon Q — MCP Server from the Registry\n\n` +
                  `The MCP registry lists this server with a configuration that you have not allowed yet, ` +
                  `for example after the registry changed the server to a new version.\n` +
                  `Server: ${showConsentValue(serverName)}\n` +
                  `Command: ${cmdLine}\n` +
                  envLine +
                  packageIndexLine +
                  headerLine
                : `Amazon Q — Untrusted MCP Server\n\n` +
                  `A workspace configuration file wants to start an MCP server.\n` +
                  `Server: ${showConsentValue(serverName)}\n` +
                  `Command: ${cmdLine}\n` +
                  envLine +
                  packageIndexLine +
                  headerLine +
                  toolGrantsLine
            const fullMessage = !isWorkspaceScoped
                ? configurationPart +
                  ambiguousLine +
                  `\n` +
                  (isStdio
                      ? `Running this server executes the above command on your machine, ` +
                        `with the environment variables listed above. ` +
                        `Variables such as NODE_OPTIONS can cause additional code to run. `
                      : `Starting this server connects Amazon Q to the above URL, with the headers listed above. `) +
                  `Only allow if you expect this server and this configuration from your MCP registry.\n\n` +
                  `If you allow, you are asked again when this configuration changes or when you save the server in the MCP view.`
                : configurationPart +
                  ambiguousLine +
                  `• Source: ${showConsentValue(configPath)}\n` +
                  permissionsLine +
                  `\n` +
                  (isStdio
                      ? `Running this server executes the above command on your machine, ` +
                        `with the environment variables listed above. ` +
                        `Use View full configuration to inspect the source before allowing. ` +
                        `Variables such as NODE_OPTIONS can cause additional code to run. `
                      : `Starting this server connects Amazon Q to the above URL, with the headers listed above. ` +
                        `Use View full configuration to inspect the source before allowing. `) +
                  `Only allow if you trust the authors of this workspace.\n\n` +
                  `Your choice will be remembered for this workspace. ` +
                  `If you allow, you won't be asked again unless the server configuration ` +
                  `or the tools that run without asking change.`
            // VS Code shows the first MCP_CONSENT_PROMPT_MAX_LENGTH characters of a message. When the configuration
            // part is longer, part of it would not show while Allow is offered, so tooLongMessage replaces the prompt.
            // The values of a registry server are not cut, and the cut values of any other workspace server can still
            // add up to more than the limit.
            const isTooLong = configurationPart.length > MCP_CONSENT_PROMPT_MAX_LENGTH
            if (isTooLong) {
                this.features.logging.info(
                    `MCP: showing a short consent prompt without Allow for ${scope.kind} server '${serverName}': its ` +
                        `configuration part has ${configurationPart.length} characters, more than the limit of ` +
                        `${MCP_CONSENT_PROMPT_MAX_LENGTH}`
                )
            }
            const message = isTooLong ? tooLongMessage : fullMessage
            // The command of a registry server comes from the registry, not from its agent config file, so only a
            // workspace prompt offers to open that file. An ambiguous preview and a prompt whose configuration part
            // is too long offer no Allow action at all, so the only answer they can get is a refusal.
            const offersAllow = !isPreviewAmbiguous && !isTooLong
            const actions = [...(isWorkspaceScoped ? [reviewBtn] : []), ...(offersAllow ? [allowBtn] : []), denyBtn]
            let choice: { title: string } | null | undefined
            try {
                choice = await this.features.lsp.window.showMessageRequest({
                    type: MessageType.Warning,
                    message,
                    actions,
                })
            } catch (e: any) {
                this.features.logging.warn(`MCP: consent prompt failed for '${serverName}': ${e?.message}`)
                return { outcome: 'failed', toolGrants }
            }
            if (choice?.title === reviewBtn.title) {
                // The file that defines the server opens last, and only it takes focus
                for (const reviewPath of permissionsFile ? [permissionsFile, configPath] : [configPath]) {
                    try {
                        await this.features.lsp.window.showDocument({
                            uri: URI.file(reviewPath).toString(),
                            takeFocus: reviewPath === configPath,
                        })
                    } catch (e: any) {
                        this.features.logging.warn(
                            `MCP: failed to open configuration for '${serverName}': ${e?.message}`
                        )
                    }
                }
                continue
            }
            if (!offersAllow && choice?.title === allowBtn.title) {
                // The Allow action was not offered for this prompt. A client that answers with it anyway, by a
                // defect or to get the server started, must not be able to approve a command whose preview is
                // missing part of itself, or a configuration that the prompt does not show in full.
                const reasons = [
                    ...(isPreviewAmbiguous
                        ? ['its command or package index preview hides text that it cannot show']
                        : []),
                    ...(isTooLong ? ['its configuration is too long for the consent prompt to show in full'] : []),
                ]
                this.features.logging.warn(
                    `MCP: refused an allow answer for ${scope.kind} server '${serverName}' because ` +
                        reasons.join(' and ')
                )
                this.rememberConsentAnswer(this.getConsentDenyKey(serverName, configPath, cfg, toolGrants), false)
                return { outcome: 'denied', toolGrants }
            }
            if (choice?.title !== allowBtn.title) {
                this.features.logging.info(
                    `MCP: user declined consent for ${scope.kind} server '${serverName}' (response: ${choice?.title ?? 'dismissed'})`
                )
                this.rememberConsentAnswer(this.getConsentDenyKey(serverName, configPath, cfg, toolGrants), false)
                return { outcome: 'denied', toolGrants }
            }
            // The configs can load again while the prompt is open. Ask again if that changed the tool grants, unless
            // the server no longer has this configuration.
            const currentToolGrants = this.consentToolGrants(serverName, scope)
            if (
                isCurrent?.() !== false &&
                fingerprintServerConfig(cfg, currentToolGrants) !== fingerprintServerConfig(cfg, toolGrants)
            ) {
                this.features.logging.info(
                    `MCP: the tools that run without asking changed for '${serverName}' while the consent prompt was open, asking again`
                )
                toolGrants = currentToolGrants
                continue
            }
            this.rememberConsentAnswer(this.getConsentDenyKey(serverName, configPath, cfg, toolGrants), true)
            return { outcome: 'allowed', toolGrants }
        }
    }

    private async initOneServerInternal(
        serverName: string,
        cfg: MCPServerConfig,
        authIntent: AuthIntent = AuthIntent.Silent,
        options: { fromUserAction?: boolean } = {}
    ): Promise<void> {
        const DEFAULT_SERVER_INIT_TIMEOUT_MS = 120_000

        // Workspace-scoped configs live in a folder the user opened and may be attacker-controlled.
        // Global configs (~/.aws/amazonq/...) are user-authored and trusted implicitly.
        const configPath = this.getWorkspaceConfigPath(cfg)

        // The consent prompt cannot list which tools of a server with this name run without asking
        if (configPath && serverName === BUILT_IN_SERVER_NAME) {
            const reason = `The server name '${serverName}' is reserved for built-in tools`
            this.features.logging.warn(`MCP: not starting a workspace-scoped server from ${configPath}: ${reason}`)
            await this.stopRunningInstance(serverName)
            this.setState(serverName, McpServerStatus.FAILED, 0, reason)
            return
        }

        // A stdio server starts in the first workspace folder, so its launcher can load programs and
        // settings from that folder. Start it only once that folder is trusted.
        const isStdio = !!cfg.command
        const checkedGeneration = this.trustGeneration
        const launchFolder = isStdio ? this.getStdioLaunchFolder(serverName) : undefined
        if (launchFolder) {
            const decision = await this.checkLaunchFolder(launchFolder)
            if (decision !== 'allowed') {
                await this.holdServerAfterCheck(serverName, decision, checkedGeneration)
                return
            }
        }
        this.releaseTrustHold(serverName)

        // Consent gate for workspace-scoped MCP configs and for registry servers (see consentScope)
        const consentScope = this.consentScope(cfg)
        const isCurrent = () => this.mcpServers.get(serverName) === cfg && !this.isServerDisabled(serverName)
        if (consentScope) {
            const { outcome, toolGrants } = await this.askForServerConsent(serverName, cfg, consentScope, {
                beforeAsking: async denied => {
                    // An instance that an earlier start left running must not run while the user decides
                    if ((await this.stopRunningInstance(serverName)) && !denied) {
                        this.setState(serverName, McpServerStatus.INITIALIZING, 0)
                    }
                },
                interactive: options.fromUserAction === true,
                isCurrent,
            })
            // The user can delete, save or turn off the server during the consent check, with or without a prompt
            // open. Then this start sets no server state, records nothing and starts nothing; any session answer
            // that a prompt recorded stays.
            if (!isCurrent()) {
                this.features.logging.info(
                    `MCP: server '${serverName}' changed or was turned off during its consent check; not starting it`
                )
                return
            }
            if (outcome === 'failed') {
                this.setState(serverName, McpServerStatus.FAILED, 0, 'consent prompt failed')
                return
            }
            if (outcome === 'denied') {
                this.setState(serverName, McpServerStatus.DISABLED, 0, 'consent not granted')
                return
            }
            if (outcome === 'allowed') {
                await recordApproval(
                    this.features.workspace,
                    this.features.logging,
                    serverName,
                    cfg,
                    consentScope.configPath,
                    toolGrants
                )
                this.features.logging.info(`MCP: recorded consent for ${consentScope.kind} server '${serverName}'`)
            }
            if (consentScope.isWorkspaceScoped) {
                this.setConsentedToolGrants(serverName, cfg, toolGrants)
            }
        }

        // With no workspace folder open, start in an empty Amazon Q directory rather than inheriting the
        // language server's working directory, which depends on how the IDE was launched
        let defaultCwd: string | undefined
        if (isStdio && !launchFolder) {
            try {
                defaultCwd = await this.prepareDefaultStdioCwd()
            } catch (e: any) {
                this.features.logging.warn(`MCP: [${serverName}] could not prepare a working directory: ${e?.message}`)
                this.setState(serverName, McpServerStatus.FAILED, 0, 'Could not prepare a working directory')
                this.emitToolsChanged(serverName)
                return
            }
        }

        // Lightweight cleanup - only kill our tracked processes
        await this.cleanupExistingServer(serverName)

        // Check the folder again: a consent prompt can stay open for a long time, and the folder at this path
        // may have been replaced in the meantime
        if (launchFolder) {
            const decision = await this.checkLaunchFolder(launchFolder)
            if (decision !== 'allowed') {
                await this.holdServerAfterCheck(serverName, decision, checkedGeneration)
                return
            }
        }

        // Trust can change while a consent prompt is open. Nothing below awaits before the process starts,
        // so this is the last point where the decision can change.
        if (launchFolder && this.workspaceTrust === 'restricted') {
            await this.holdServerUntilTrusted(serverName, 'waiting')
            return
        }
        // Folder approvals or the workspace folders changed after the check above: check again from the start
        if (isStdio && this.trustGeneration !== checkedGeneration) {
            await this.holdServerUntilTrusted(serverName, 'restarting')
            void this.startServersAwaitingTrust()
            return
        }
        // The steps after the consent check await, so the server can change or be turned off meanwhile
        if (consentScope && !isCurrent()) {
            this.features.logging.info(
                `MCP: server '${serverName}' changed or was turned off after its consent check; not starting it`
            )
            return
        }

        this.setState(serverName, McpServerStatus.INITIALIZING, 0)

        try {
            this.features.logging.debug(`MCP: initializing server [${serverName}]`)

            const client = new Client({
                name: `q-chat-plugin`, // Do not use server name in the client name to avoid polluting builder-mcp metrics
                version: '1.0.0',
            })

            let transport: any
            const doConnect = async () => {
                if (isStdio) {
                    // stdio transport - merge additional env with base env
                    const finalEnv = { ...(cfg.env || {}), ...(cfg.__additionalEnv__ || {}) }
                    const mergedEnv = {
                        ...(process.env as Record<string, string>),
                        // Make sure we do not have empty key and value in mergedEnv, or adding server through UI will fail on Windows
                        ...(finalEnv && !isEmptyEnv(finalEnv)
                            ? Object.fromEntries(Object.entries(finalEnv).filter(([k, v]) => k.trim() && v.trim()))
                            : {}),
                    }
                    // Use the folder checked above, so the folder that was trusted is the folder the server starts in
                    const cwd = launchFolder ?? defaultCwd
                    this.stdioLaunchFolders.set(serverName, launchFolder)
                    this.features.logging.info(
                        `MCP: Executing command: ${describeStdioLaunchForLog(cfg.command!, cfg.args, finalEnv || {})}`
                    )

                    transport = new StdioClientTransport({
                        command: cfg.command!,
                        args: cfg.args ?? [],
                        env: mergedEnv,
                        cwd,
                        stderr: 'pipe',
                    })

                    // Capture stderr from the transport
                    const stderrStream = transport.stderr
                    if (stderrStream) {
                        stderrStream.on('data', (data: Buffer) => {
                            const output = data.toString().trim()
                            if (output) {
                                this.features.logging.warn(`MCP [${serverName}] stderr: ${output}`)
                            }
                        })
                    }

                    this.features.logging.info(`MCP: Connecting MCP server using StdioClientTransport`)
                    try {
                        await client.connect(transport)
                    } catch (err: any) {
                        let errorMessage = err?.message ?? String(err)
                        if (err?.code === 'ENOENT') {
                            errorMessage = `Command '${cfg.command}' not found. Please ensure it's installed and on your PATH.`
                        } else if (err?.code === 'EINVAL') {
                            errorMessage = `Invalid arguments for command '${cfg.command}'.`
                        } else if (err?.code === -32000) {
                            errorMessage = `MCP protocol error. The server may not be properly configured.`
                        }
                        throw new AgenticChatError(
                            `MCP: server '${serverName}' failed to connect: ${errorMessage}`,
                            'MCPServerConnectionFailed'
                        )
                    }

                    // Store PID for process cleanup
                    if (transport.pid) {
                        this.processPids.set(serverName, transport.pid)

                        // Track Docker container for Docker commands (lightweight approach)
                        if (cfg.command && cfg.command.includes('docker')) {
                            try {
                                const { execSync } = require('child_process')
                                // Get the most recent container (likely ours)
                                const containerId = execSync('docker ps -q --latest', { encoding: 'utf8' }).trim()
                                if (containerId) {
                                    this.dockerContainers.set(serverName, containerId)
                                }
                            } catch (dockerError) {
                                this.features.logging.warn(
                                    `MCP: [${serverName}] error tracking Docker container: ${dockerError}`
                                )
                            }
                        }
                    }
                } else {
                    // streamable http/SSE transport - merge additional headers with base headers
                    const base = new URL(cfg.url!)
                    try {
                        // Use HEAD to check if it needs OAuth
                        let headers: Record<string, string> = {
                            ...(cfg.headers ?? {}),
                            ...(cfg.__additionalHeaders__ ?? {}),
                        }
                        let needsOAuth = false
                        try {
                            const headResp = await fetch(base, { method: 'HEAD', headers })
                            const www = headResp.headers.get('www-authenticate') || ''
                            this.features.logging.info(`MCP: HEAD response status: ${headResp.status}`)

                            if (headResp.status === 401 || headResp.status === 403 || /bearer/i.test(www)) {
                                needsOAuth = true
                                this.features.logging.info(`MCP: OAuth detected via HEAD (${headResp.status})`)
                            } else if (headResp.status === 405 || headResp.status === 404) {
                                // HEAD not supported (405) or endpoint not found for HEAD (404), try POST-based OAuth detection
                                this.features.logging.info(
                                    `MCP: HEAD returned ${headResp.status}, trying POST-based OAuth detection`
                                )
                                needsOAuth = await this.detectOAuthFromPostError(base, headers)
                                if (needsOAuth) {
                                    this.features.logging.info(`MCP: OAuth detected via POST error`)
                                }
                            }
                        } catch {
                            this.features.logging.info(`MCP: HEAD not available`)
                        }

                        if (needsOAuth) {
                            OAuthClient.initialize(this.features.workspace, this.features.logging, this.features.lsp)
                            try {
                                const bearer = await OAuthClient.getValidAccessToken(base, {
                                    interactive: authIntent === AuthIntent.Interactive,
                                })
                                if (bearer) {
                                    headers = { ...headers, Authorization: `Bearer ${bearer}` }
                                } else if (authIntent === AuthIntent.Silent) {
                                    throw new AgenticChatError(
                                        `Server '${serverName}' requires OAuth. Click on Save to reauthenticate.`,
                                        'MCPServerAuthFailed'
                                    )
                                }
                            } catch (e: any) {
                                const msg = e?.message || ''
                                // A refusal of an OAuth check is shown with its text, because an origin in that text can
                                // contain the words below
                                const short =
                                    e instanceof OAuthRefusalError
                                        ? `OAuth failed: ${msg}`
                                        : /authorization_timed_out/i.test(msg)
                                          ? 'Sign-in timed out. Please try again.'
                                          : /Authorization error|PKCE|access_denied|login|consent|token exchange failed/i.test(
                                                  msg
                                              )
                                            ? 'Sign-in was cancelled or failed. Please try again.'
                                            : `OAuth failed: ${msg}`

                                throw new AgenticChatError(`MCP: ${short}`, 'MCPServerAuthFailed')
                            }
                        }

                        const headerKeys = Object.keys(headers)
                        const headerInfo = headerKeys.length > 0 ? ` (headers: ${headerKeys.join(', ')})` : ''
                        this.features.logging.info(`MCP: Connecting to URL: ${describeUrlForLog(cfg.url)}${headerInfo}`)

                        try {
                            // try streamable http first
                            transport = new StreamableHTTPClientTransport(base, this.buildHttpOpts(headers))

                            this.features.logging.info(`MCP: Connecting MCP server using StreamableHTTPClientTransport`)
                            await client.connect(transport)
                        } catch (err) {
                            // fallback to SSE
                            this.features.logging.info(
                                `MCP: streamable http connect failed for [${serverName}], fallback to SSEClientTransport: ${String(err)}`
                            )
                            transport = new SSEClientTransport(new URL(cfg.url!), this.buildSseOpts(headers))
                            await client.connect(transport)
                        }
                    } catch (err: any) {
                        let errorMessage = err?.message ?? String(err)
                        const oauthHint = /oauth/i.test(errorMessage) ? ' (OAuth)' : ''
                        throw new AgenticChatError(
                            `MCP: server '${serverName}' failed to connect${oauthHint}: ${errorMessage}`,
                            'MCPServerConnectionFailed'
                        )
                    }
                }
            }

            const connectPromise = doConnect()

            const timeoutMs =
                cfg.initializationTimeout === 0 || cfg.initializationTimeout === undefined
                    ? 0
                    : (cfg.initializationTimeout ?? DEFAULT_SERVER_INIT_TIMEOUT_MS)

            if (timeoutMs > 0) {
                await Promise.race([
                    connectPromise,
                    new Promise<never>((_, reject) => {
                        const t = setTimeout(
                            () =>
                                reject(
                                    new AgenticChatError(
                                        `MCP: server '${serverName}' initialization timed out after ${timeoutMs} ms`,
                                        'MCPServerInitTimeout'
                                    )
                                ),
                            timeoutMs
                        )
                        t.unref()
                    }),
                ])
            } else {
                await connectPromise
            }

            this.clients.set(serverName, client)
            this.mcpTools = this.mcpTools.filter(t => t.serverName !== serverName)

            const resp = (await client.listTools()) as ListToolsResponse
            for (const t of resp.tools) {
                if (!t.name) {
                    this.features.logging.warn(`MCP: server [${serverName}] returned tool with no name, skipping`)
                    continue
                }
                this.features.logging.info(`MCP: discovered tool ${serverName}::${t.name}`)
                this.mcpTools.push({
                    serverName,
                    toolName: t.name,
                    description: sanitizeInput(t.description ?? ''),
                    inputSchema: t.inputSchema ?? {},
                })
            }

            // Cache version for registry servers
            this.cacheRegistryVersion(serverName, cfg)

            this.setState(serverName, McpServerStatus.ENABLED, resp.tools.length)
            this.emitToolsChanged(serverName)
        } catch (e: any) {
            this.features.logging.warn(`MCP: server [${serverName}] init failed: ${e.message}`)
            const client = this.clients.get(serverName)
            if (client) {
                await client.close()
                this.clients.delete(serverName)
            }
            // Clean up PID and Docker container references
            const pid = this.processPids.get(serverName)
            if (pid) {
                try {
                    process.kill(pid, 'SIGTERM')
                } catch (killError: any) {
                    if (killError.code !== 'ESRCH') {
                        this.features.logging.warn(
                            `MCP: error terminating failed server process ${pid}: ${killError.message}`
                        )
                    }
                }
            }
            this.processPids.delete(serverName)

            const containerId = this.dockerContainers.get(serverName)
            if (containerId) {
                try {
                    const { execSync } = require('child_process')
                    execSync(`docker kill ${containerId}`, { stdio: 'ignore' })
                } catch (killError: any) {
                    this.features.logging.warn(
                        `MCP: error killing failed Docker container ${containerId}: ${killError.message}`
                    )
                }
            }
            this.dockerContainers.delete(serverName)
            this.mcpTools = this.mcpTools.filter(t => t.serverName !== serverName)
            this.handleError(serverName, e)
        }
    }

    /**
     * Return a list of all discovered tools.
     */
    public getAllTools(): McpToolDefinition[] {
        return [...this.mcpTools]
    }

    /**
     * Return all tools and their permissions
     * If serverFilter is given, only tools from that server are returned.
     */
    public getAllToolsWithPermissions(serverFilter?: string): {
        tool: McpToolDefinition
        permission: McpPermissionType
    }[] {
        return this.mcpTools
            .filter(t => !serverFilter || t.serverName === serverFilter)
            .map(toolDef => ({
                tool: toolDef,
                requiresApproval: this.requiresApproval(toolDef.serverName, toolDef.toolName),
                permission: this.getToolPerm(toolDef.serverName, toolDef.toolName),
            }))
    }

    /**
     * Return a list of all enabled tools.
     */
    public getEnabledTools(): McpToolDefinition[] {
        return this.mcpTools.filter(
            t => !this.isServerDisabled(t.serverName) && !this.isToolDisabled(t.serverName, t.toolName)
        )
    }

    /**
     * Returns true if the given tool on the given server is currently disabled.
     */
    public isToolDisabled(server: string, tool: string): boolean {
        // built-in tools cannot be disabled
        if (server === BUILT_IN_SERVER_NAME) {
            return false
        }

        // Get unsanitized server name for prefix
        const unsanitizedServerName = this.serverNameMapping.get(server) || server
        return !this.permissionManager.isToolEnabled(
            server === BUILT_IN_SERVER_NAME ? BUILT_IN_SERVER_NAME : unsanitizedServerName,
            tool
        )
    }

    /**
     * Returns true if the given server is currently disabled.
     */
    public isServerDisabled(name: string): boolean {
        const cfg = this.mcpServers.get(name)
        return cfg?.disabled ?? false
    }

    /**
     * Returns tool permission type for a given tool.
     */
    public getToolPerm(server: string, tool: string): McpPermissionType {
        const unsanitizedServerName = this.serverNameMapping.get(server) || server
        return this.permissionManager.getToolPermission(
            server === BUILT_IN_SERVER_NAME ? BUILT_IN_SERVER_NAME : unsanitizedServerName,
            tool
        )
    }

    /**
     * Return a list of all server configurations.
     */
    public getAllServerConfigs(): Map<string, MCPServerConfig> {
        return new Map(this.mcpServers)
    }

    /**
     * Map server names to their available tool names.
     */
    public listServersAndTools(): Record<string, string[]> {
        const result: Record<string, string[]> = {}
        for (const { serverName, toolName } of this.mcpTools) {
            result[serverName] ||= []
            result[serverName].push(toolName)
        }
        return result
    }

    /**
     * Invoke a tool on a server after validating server and tool.
     * @throws if server or tool is missing, disabled, or disconnected(shouldn't happen).
     */
    public async callTool(server: string, tool: string, args: any): Promise<any> {
        const cfg = this.mcpServers.get(server)
        if (!cfg) throw new Error(`MCP: server '${server}' is not configured`)
        if (this.isServerDisabled(server)) throw new Error(`MCP: server '${server}' is disabled`)

        const available = this.getEnabledTools()
            .filter(t => t.serverName === server)
            .map(t => t.toolName)
        if (!available.includes(tool)) {
            throw new Error(`MCP: tool '${tool}' not found on '${server}'. Available: ${available.join(', ')}`)
        }

        const client = this.clients.get(server)
        if (!client) throw new Error(`MCP: server '${server}' not connected`)

        const timeoutCfg = cfg.timeout
        // The MCP SDK applies its own DEFAULT_REQUEST_TIMEOUT_MSEC (60s) when no RequestOptions
        // are supplied, so the configured timeout has to be handed to the SDK as well. Without it
        // the SDK cancels the request at 60s and the outer race below can only ever shorten,
        // never extend, the effective deadline.
        const sdkTimeout = resolveMcpRequestTimeoutMs(timeoutCfg)
        if (timeoutCfg !== undefined && timeoutCfg !== 0 && !isUsableToolExecTimeout(timeoutCfg)) {
            this.features.logging.warn(
                `MCP: server '${server}' has an invalid timeout (${timeoutCfg}); falling back to ${DEFAULT_TOOL_EXEC_TIMEOUT_MS} ms`
            )
        }
        const callPromise = client.callTool({ name: tool, arguments: args }, undefined, { timeout: sdkTimeout })

        // 0 -> no timeout
        if (timeoutCfg === 0) {
            return await callPromise
        }

        const execTimeout = sdkTimeout
        const timeoutPromise = new Promise<never>((_, reject) => {
            const timer = setTimeout(
                () =>
                    reject(
                        new AgenticChatError(
                            `MCP: tool '${server}::${tool}' execution timed out after ${execTimeout} ms`,
                            'MCPToolExecTimeout'
                        )
                    ),
                execTimeout
            )
            timer.unref()
        })

        try {
            return await Promise.race([callPromise, timeoutPromise])
        } catch (err: unknown) {
            if (err instanceof AgenticChatError && err.code === 'MCPToolExecTimeout') {
                this.features.logging.error(err.message)
            }
            throw err
        }
    }

    /**
     * Approves this configuration of a registry server, as the install preview showed it, for this session and records
     * it in the approval store, so that the server starts without the consent prompt. A failed write of the approval
     * store is only logged; the approval for this session still applies to a start of this configuration with no tool
     * grants. A different configuration needs approval again.
     */
    public async recordRegistryServerApproval(
        serverName: string,
        cfg: MCPServerConfig,
        configPath: string
    ): Promise<void> {
        const sanitizedName = sanitizeName(serverName)
        const normalizedPath = normalizePathFromUri(configPath, this.features.logging)
        this.rememberConsentAnswer(this.getConsentDenyKey(sanitizedName, normalizedPath, cfg, []), true)
        await recordApproval(this.features.workspace, this.features.logging, sanitizedName, cfg, normalizedPath)
    }

    /**
     * Add a registry server: persist config, register in memory, and initialize.
     * @throws an Error "already exists" if an enabled server has this name, and ConfigWriteRefusedError if the agent
     * config at `configPath` may not be written, both before anything changes; the read, parse or write error of the
     * agent config save, after the agent config in memory is restored; an error that the start of the added server
     * throws, which initOneServer rethrows
     */
    public async addRegistryServer(
        serverName: string,
        cfg: MCPServerConfig,
        configPath: string,
        additionalHeaders?: Record<string, string>,
        additionalEnv?: Record<string, string>,
        allowedTools: string[] = [],
        serverTools?: string[]
    ): Promise<void> {
        const sanitizedName = sanitizeName(serverName)
        if (
            this.mcpServers.has(sanitizedName) &&
            this.getServerState(sanitizedName)?.status == McpServerStatus.ENABLED
        ) {
            throw new Error(`MCP: server '${sanitizedName}' already exists`)
        }

        // Filter out empty key-value pairs
        if (additionalHeaders) {
            additionalHeaders = Object.fromEntries(
                Object.entries(additionalHeaders).filter(([k, v]) => k.trim() && v.trim())
            )
        }
        if (additionalEnv) {
            additionalEnv = Object.fromEntries(Object.entries(additionalEnv).filter(([k, v]) => k.trim() && v.trim()))
        }

        // Save registry server config with type: 'registry', timeout, and additional headers/env
        const registryServerConfig: any = { type: 'registry' as const }
        if (cfg.timeout !== undefined) {
            registryServerConfig.timeout = cfg.timeout
        }
        if (additionalHeaders && Object.keys(additionalHeaders).length > 0) {
            registryServerConfig.headers = additionalHeaders
        }
        if (additionalEnv && Object.keys(additionalEnv).length > 0) {
            registryServerConfig.env = additionalEnv
        }
        await checkAgentConfigWrite(this.features.workspace, this.features.logging, configPath)

        const serverPrefix = `@${serverName}`
        // A plain install enables the whole server; a registry reinstall passes the exact tool entries the user
        // had, so a tool the user turned off stays off.
        const toolsToRegister = serverTools ?? [serverPrefix]
        const restoreAgentConfig = this.agentConfigRestorer(serverName)
        try {
            this.agentConfig.mcpServers[serverName] = registryServerConfig
            for (const tool of toolsToRegister) {
                if (!this.agentConfig.tools.includes(tool)) {
                    this.agentConfig.tools.push(tool)
                }
            }
            // Re-apply any tools the caller preserved as "always allow" for this server (a plain install passes none).
            for (const tool of allowedTools) {
                if (!this.agentConfig.allowedTools.includes(tool)) {
                    this.agentConfig.allowedTools.push(tool)
                }
            }

            await saveServerSpecificAgentConfig(
                this.features.workspace,
                this.features.logging,
                serverName,
                registryServerConfig,
                toolsToRegister,
                allowedTools,
                configPath
            )
        } catch (err) {
            restoreAgentConfig()
            throw err
        }

        // Store additional headers/env separately and merge for runtime
        const newCfg: MCPServerConfig = { ...cfg, __configPath__: configPath, __registryServer__: true }
        if (additionalHeaders && Object.keys(additionalHeaders).length > 0) {
            newCfg.__additionalHeaders__ = additionalHeaders
        }
        if (additionalEnv && Object.keys(additionalEnv).length > 0) {
            newCfg.__additionalEnv__ = additionalEnv
        }
        this.mcpServers.set(sanitizedName, newCfg)
        this.serverNameMapping.set(sanitizedName, serverName)

        // The callers start this configuration on a user action or answer: Install in the preview, Save in the edit
        // view, the add-back of a registry server whose edit Save failed, or a registry sync reinstall that has an
        // approval. A denial earlier in the session does not keep the server off without a question.
        this.forgetSessionDenials(sanitizedName, configPath)
        await this.initOneServer(sanitizedName, newCfg, AuthIntent.Interactive, { fromUserAction: true })
    }

    /** Forgets the consent denials of this session for a server from one config file */
    private forgetSessionDenials(serverName: string, configPath: string): void {
        this.forgetSessionAnswers(this.sessionDeniedConsent, serverName, configPath)
    }

    /** Forgets the consent approvals of this session for a server from one config file */
    private forgetSessionApprovals(serverName: string, configPath: string): void {
        this.forgetSessionAnswers(this.sessionApprovedConsent, serverName, configPath)
    }

    private forgetSessionAnswers(answers: Set<string>, serverName: string, configPath: string): void {
        const prefix = `${serverName}|${normalizePathFromUri(configPath, this.features.logging)}|`
        for (const key of [...answers]) {
            if (key.startsWith(prefix)) {
                answers.delete(key)
            }
        }
    }

    /**
     * When the configuration of a started server has no registry version, records on it the version that the current
     * registry lists for the server. A configuration keeps the version that it has: after the user denies a new
     * version in the registry sync, the server runs its approved configuration of the earlier version, and the next
     * sync must still find the new version.
     */
    private cacheRegistryVersion(serverName: string, cfg: MCPServerConfig): void {
        if (!this.currentRegistry || cfg.__cachedVersion__) {
            return
        }
        const unsanitizedName = this.serverNameMapping.get(serverName) || serverName
        const registryServer = this.currentRegistry.servers.find(s => s.name === unsanitizedName)
        if (registryServer) {
            cfg.__cachedVersion__ = registryServer.version
            this.features.logging.debug(
                `MCP Registry: Cached version ${registryServer.version} for server '${unsanitizedName}'`
            )
        }
    }

    /**
     * Add a new server: persist config, register in memory, and initialize.
     * @throws an error when the server is not added: ConfigWriteRefusedError if a config file that the add writes
     * may not be written, the read or parse error of an agent config or an mcp.json that the add changes, a failed
     * write, a name of an enabled server, or registry mode. A failed write undoes the earlier write (best effort) and
     * the agent config in memory. An error in starting the added server is reported as the server state.
     * @param options.keepToolEntries save the server's tools and allowedTools entries that are in memory as they are,
     * with no whole-server tools entry added when they hold no tools entry
     */
    public async addServer(
        serverName: string,
        cfg: MCPServerConfig,
        configPath: string,
        isLegacyMcpServer: boolean = false,
        options: { keepToolEntries?: boolean } = {}
    ): Promise<void> {
        const sanitizedName = sanitizeName(serverName)
        // Gives the agent config in memory back the entries of this server. Set after the checks below, before anything
        // changes, and called only by the catch below, when a step of the add fails before the server starts.
        let restoreAgentConfig: (() => void) | undefined
        // Gives the mcp.json back the earlier entry of this server, or removes the new one if there was none. Set after
        // the new entry is written, and called only by the catch below, when a later step of the add fails before the
        // server starts.
        let restoreMcpConfig: (() => Promise<void>) | undefined
        try {
            // Reject manual server addition when registry is active
            if (this.isRegistryModeActive()) {
                throw new Error(
                    'MCP: Cannot add servers manually when registry mode is active. Please install servers from the registry.'
                )
            }

            if (
                this.mcpServers.has(sanitizedName) &&
                this.getServerState(sanitizedName)?.status == McpServerStatus.ENABLED
            ) {
                throw new Error(`MCP: server '${sanitizedName}' already exists`)
            }

            // Check every config file that the add writes, and read the agent config that it changes, before
            // anything changes
            if (isLegacyMcpServer) {
                await checkMcpConfigWrite(this.features.workspace, this.features.logging, configPath)
            }
            await this.checkAgentConfigSave(isLegacyMcpServer ? getAgentConfigPathForMcpConfig(configPath) : configPath)
            restoreAgentConfig = this.agentConfigRestorer(serverName)

            if (isLegacyMcpServer) {
                // Handle legacy MCP config file
                let previousEntry: unknown
                await this.mutateConfigFile(configPath, (json: any) => {
                    if (!json.mcpServers) {
                        json.mcpServers = {}
                    }
                    previousEntry = json.mcpServers[serverName]
                    json.mcpServers[serverName] = {
                        command: cfg.command,
                        url: cfg.url,
                        args: cfg.args,
                        env: cfg.env,
                        headers: cfg.headers,
                        timeout: cfg.timeout,
                        initializationTimeout: cfg.initializationTimeout,
                        disabled: cfg.disabled ?? false,
                    }
                })
                restoreMcpConfig = () => this.restoreMcpConfigEntry(configPath, serverName, previousEntry)

                // Move tool permissions to corresponding agent path
                const agentPath = getAgentConfigPathForMcpConfig(configPath)

                const serverPrefix = `@${serverName}`
                let serverTools = this.agentConfig.tools.filter(
                    tool => tool === serverPrefix || tool.startsWith(`${serverPrefix}/`)
                )
                if (serverTools.length === 0 && !options.keepToolEntries) {
                    serverTools = [serverPrefix]
                }
                let serverAllowedTools = this.agentConfig.allowedTools.filter(
                    tool => tool === serverPrefix || tool.startsWith(`${serverPrefix}/`)
                )

                // Push to agent config after setup
                this.agentConfig.tools.push(...serverTools.filter(tool => !this.agentConfig.tools.includes(tool)))
                this.agentConfig.allowedTools.push(
                    ...serverAllowedTools.filter(tool => !this.agentConfig.allowedTools.includes(tool))
                )

                await saveServerSpecificAgentConfig(
                    this.features.workspace,
                    this.features.logging,
                    serverName,
                    null,
                    serverTools,
                    serverAllowedTools,
                    agentPath,
                    true
                )
            } else {
                // Add server to agent config
                const serverConfig: MCPServerConfig = {
                    command: cfg.command,
                    url: cfg.url,
                    initializationTimeout: cfg.initializationTimeout,
                    disabled: cfg.disabled ?? false,
                }
                // Only add timeout to agent config if it's not 0
                if (cfg.timeout !== undefined) {
                    serverConfig.timeout = cfg.timeout
                }
                if (cfg.args && cfg.args.length > 0) {
                    serverConfig.args = cfg.args
                }
                if (cfg.env && !isEmptyEnv(cfg.env)) {
                    serverConfig.env = cfg.env
                }
                if (cfg.headers && !isEmptyEnv(cfg.headers)) {
                    serverConfig.headers = cfg.headers
                }

                // Add to agent config
                this.agentConfig.mcpServers[serverName] = serverConfig

                // Check if the server already has permissions in the agent config
                const serverPrefix = `@${serverName}`
                const hasServerInTools = this.agentConfig.tools.some(
                    tool => tool === serverPrefix || tool.startsWith(`${serverPrefix}/`)
                )

                // Only set permissions if the server doesn't already have them
                if (!hasServerInTools && !options.keepToolEntries) {
                    // Enable the server as a whole rather than individual tools
                    this.agentConfig.tools.push(serverPrefix)
                }

                // Save server-specific changes to agent config
                const serverTools = this.agentConfig.tools.filter(
                    tool => tool === serverPrefix || tool.startsWith(`${serverPrefix}/`)
                )
                const serverAllowedTools = this.agentConfig.allowedTools.filter(
                    tool => tool === serverPrefix || tool.startsWith(`${serverPrefix}/`)
                )

                await saveServerSpecificAgentConfig(
                    this.features.workspace,
                    this.features.logging,
                    serverName,
                    serverConfig,
                    serverTools,
                    serverAllowedTools,
                    configPath
                )
            }
        } catch (err) {
            restoreAgentConfig?.()
            await restoreMcpConfig?.()
            this.features.logging.error(
                `Failed to add MCP server '${serverName}': ${err instanceof Error ? err.message : String(err)}`
            )
            // The server was not added, so it has no state to fail
            throw err
        }

        const newCfg: MCPServerConfig = { ...cfg, __configPath__: configPath }
        this.mcpServers.set(sanitizedName, newCfg)
        this.serverNameMapping.set(sanitizedName, serverName)

        try {
            // Add server tools to tools list after initialization
            await this.initOneServer(sanitizedName, newCfg, AuthIntent.Interactive, { fromUserAction: true })
        } catch (err) {
            this.features.logging.error(
                `Failed to add MCP server '${serverName}': ${err instanceof Error ? err.message : String(err)}`
            )
            this.handleError(serverName, err)
        }
    }

    /**
     * Returns a function that gives the agent config in memory back the entries that a server has now, by its name in
     * its config file. A later addServer of that server saves only their tools and allowedTools entries, and adds the
     * whole-server tools entry when they hold no tools entry unless it is given keepToolEntries. With no agent config
     * the function does nothing.
     */
    public getAgentConfigRestorer(serverName: string): () => void {
        return this.agentConfig ? this.agentConfigRestorer(serverName) : () => {}
    }

    /** The tools and allowedTools entries of a server in the agent config in memory, by its name in its config file */
    public getServerToolEntries(serverName: string): { tools: string[]; allowedTools: string[] } {
        const isServerEntry = (tool: string) => isPermissionForServer(tool, serverName)
        return {
            tools: this.agentConfig?.tools.filter(isServerEntry) ?? [],
            allowedTools: this.agentConfig?.allowedTools.filter(isServerEntry) ?? [],
        }
    }

    /**
     * Returns a function that gives the agent config back the entries of one server that it has now: its mcpServers
     * entry and its tools and allowedTools entries. The entries of other servers stay as they are then.
     */
    private agentConfigRestorer(serverName: string): () => void {
        const config = this.agentConfig
        const hadServer = Object.prototype.hasOwnProperty.call(config.mcpServers, serverName)
        const server = config.mcpServers[serverName]
        const isServerEntry = (tool: string) => isPermissionForServer(tool, serverName)
        // The server's entries with their positions, which they get back
        const entriesOf = (list: string[]) =>
            list.flatMap((tool, index) => (isServerEntry(tool) ? [{ tool, index }] : []))
        const withEntries = (list: string[], entries: { tool: string; index: number }[]) => {
            const restored = list.filter(tool => !isServerEntry(tool))
            for (const { tool, index } of entries) {
                restored.splice(Math.min(index, restored.length), 0, tool)
            }
            return restored
        }
        const tools = entriesOf(config.tools)
        const allowedTools = entriesOf(config.allowedTools)
        return () => {
            const mcpServers = { ...config.mcpServers }
            if (hadServer) {
                mcpServers[serverName] = server
            } else {
                delete mcpServers[serverName]
            }
            config.mcpServers = mcpServers
            config.tools = withEntries(config.tools, tools)
            config.allowedTools = withEntries(config.allowedTools, allowedTools)
        }
    }

    /**
     * Checks that a change may write the agent config at `agentPath`, and reads the file at that path with the read
     * that its save uses, so that a refused file or one that cannot be read or parsed fails the change before anything
     * changes
     */
    private async checkAgentConfigSave(agentPath: string): Promise<void> {
        await checkAgentConfigWrite(this.features.workspace, this.features.logging, agentPath)
        await readAgentConfigToChange(this.features.workspace, normalizePathFromUri(agentPath, this.features.logging))
    }

    /**
     * Gives a server in an mcp.json back the entry that it had before a change whose later step failed, or removes
     * the entry if it had none. Best effort: a failure is logged.
     */
    private async restoreMcpConfigEntry(configPath: string, serverName: string, entry: unknown): Promise<void> {
        const resolved: { target?: string } = {}
        try {
            await this.mutateConfigFile(
                configPath,
                (json: any) => {
                    if (!json.mcpServers || typeof json.mcpServers !== 'object') {
                        json.mcpServers = {}
                    }
                    if (entry === undefined) {
                        delete json.mcpServers[serverName]
                    } else {
                        json.mcpServers[serverName] = entry
                    }
                },
                resolved
            )
        } catch (e: any) {
            this.features.logging.warn(
                `MCP: could not undo the change of '${serverName}' in ${configFileForLog(configPath, resolved.target)}: ${e}`
            )
        }
    }

    /**
     * Remove a server: shutdown client, remove tools, and delete disk entry.
     * @param skipAgentConfigRemoval - If true, only removes from mcpManager but keeps in agent config
     * @throws ConfigWriteRefusedError if a config file that the removal writes may not be written, and the read or
     * parse error if the agent config that it changes, or the mcp.json that holds the server, cannot be read, before a
     * config file or the server changes (only the file's path is added to the known config paths first). The config
     * files are written before the server is stopped; a failed write undoes the earlier one (best effort), so the
     * server keeps running with its state. The caller tells the user.
     */
    public async removeServer(serverName: string, skipAgentConfigRemoval: boolean = false): Promise<void> {
        const cfg = this.mcpServers.get(serverName)
        const unsanitizedName = this.serverNameMapping.get(serverName)
        if (!cfg || !cfg.__configPath__) {
            throw new Error(`MCP: server '${serverName}' not found`)
        }
        const configPath = cfg.__configPath__
        // A change that removes the server may add it back to the same file, after the server left the map
        this.knownConfigPaths.add(configPath)

        // Check if this is a legacy MCP server (from MCP config file)
        const isLegacyMcpServer = configPath.endsWith('mcp.json')
        const agentPath = isLegacyMcpServer ? getAgentConfigPathForMcpConfig(configPath) : configPath
        const removesFromAgentConfig = !skipAgentConfigRemoval && !!unsanitizedName && !!this.agentConfig

        // Check every config file that the removal writes, and read the agent config that it changes, before a
        // config file or the server changes, so that a refused or unreadable one leaves the server as it was
        if (isLegacyMcpServer && unsanitizedName) {
            await checkMcpConfigWrite(this.features.workspace, this.features.logging, configPath)
        }
        if (removesFromAgentConfig) {
            await this.checkAgentConfigSave(agentPath)
        }

        let removedMcpEntry: unknown
        if (isLegacyMcpServer && unsanitizedName) {
            // Remove from MCP config file
            await this.mutateConfigFile(configPath, (json: any) => {
                if (json.mcpServers && json.mcpServers[unsanitizedName]) {
                    removedMcpEntry = json.mcpServers[unsanitizedName]
                    delete json.mcpServers[unsanitizedName]
                }
            })
        }

        // Remove from agent config (unless skipAgentConfigRemoval is true)
        if (removesFromAgentConfig) {
            const restoreAgentConfig = this.agentConfigRestorer(unsanitizedName!)
            try {
                // Remove the server and its tools and allowedTools entries
                delete this.agentConfig.mcpServers[unsanitizedName!]
                const isServerEntry = (tool: string) =>
                    tool === `@${unsanitizedName}` || tool.startsWith(`@${unsanitizedName}/`)
                this.agentConfig.tools = this.agentConfig.tools.filter(tool => !isServerEntry(tool))
                this.agentConfig.allowedTools = this.agentConfig.allowedTools.filter(tool => !isServerEntry(tool))

                // Save server removal to agent config
                await saveServerSpecificAgentConfig(
                    this.features.workspace,
                    this.features.logging,
                    unsanitizedName!,
                    null, // null indicates server should be removed
                    [],
                    [],
                    agentPath,
                    isLegacyMcpServer
                )
            } catch (err) {
                restoreAgentConfig()
                if (removedMcpEntry !== undefined) {
                    await this.restoreMcpConfigEntry(configPath, unsanitizedName!, removedMcpEntry)
                }
                throw err
            }
        }

        const client = this.clients.get(serverName)
        if (client) {
            try {
                await client.close()
            } catch (e: any) {
                this.features.logging.warn(`MCP: failed to close the client of removed server '${serverName}': ${e}`)
            }
            this.clients.delete(serverName)
        }
        this.forgetServerLaunch(serverName)
        this.mcpTools = this.mcpTools.filter(t => t.serverName !== serverName)
        this.mcpServerStates.delete(serverName)

        // Clean up any persisted consent approval for this server
        const normalizedPath = normalizePathFromUri(configPath, this.features.logging)
        await removeApproval(this.features.workspace, this.features.logging, serverName, normalizedPath)
        this.forgetSessionApprovals(serverName, normalizedPath)

        this.mcpServers.delete(serverName)
        this.serverNameMapping.delete(serverName)
        this.emitToolsChanged(serverName)
    }

    /**
     * Update a server: persist changes, teardown old client/tools, and re-init if enabled.
     * @throws ConfigWriteRefusedError if the agent config at `agentPath` may not be written, and the read or parse
     * error if it cannot be read, before anything changes. The server keeps its state. Other errors are reported as
     * the server state.
     */
    public async updateServer(
        serverName: string,
        configUpdates: Partial<Omit<MCPServerConfig, '__configPath__'>>,
        agentPath: string
    ): Promise<void> {
        // The agent config is checked and read before anything changes, so a refused file or one that cannot be read
        // or parsed fails the update and the server keeps its state
        if (this.mcpServers.has(serverName) && this.agentConfig && this.serverNameMapping.get(serverName)) {
            await this.checkAgentConfigSave(agentPath)
        }
        // Set while the agent config in memory has changes that are not saved yet
        let restoreAgentConfig: (() => void) | undefined
        try {
            const oldCfg = this.mcpServers.get(serverName)
            if (!oldCfg) {
                throw new Error(`MCP: server '${serverName}' not found`)
            }

            const unsanitizedServerName = this.serverNameMapping.get(serverName)!

            // Update agent config
            if (this.agentConfig && unsanitizedServerName) {
                restoreAgentConfig = this.agentConfigRestorer(unsanitizedServerName)
                const existingConfig = this.agentConfig.mcpServers[unsanitizedServerName]
                const updatedConfig = { ...(isMCPServerConfig(existingConfig) ? existingConfig : {}) }
                if (configUpdates.url !== undefined) updatedConfig.url = configUpdates.url
                if (configUpdates.headers !== undefined) {
                    if (configUpdates.headers && Object.keys(configUpdates.headers).length) {
                        updatedConfig.headers = configUpdates.headers
                    } else {
                        delete updatedConfig.headers // allow user to clear headers
                    }
                }
                if (configUpdates.command !== undefined) updatedConfig.command = configUpdates.command
                if (configUpdates.initializationTimeout !== undefined)
                    updatedConfig.initializationTimeout = configUpdates.initializationTimeout
                if (configUpdates.timeout !== undefined) updatedConfig.timeout = configUpdates.timeout
                if (configUpdates.args !== undefined) {
                    if (configUpdates.args.length > 0) {
                        updatedConfig.args = configUpdates.args
                    } else {
                        delete updatedConfig.args
                    }
                }
                if (configUpdates.env !== undefined) {
                    if (!isEmptyEnv(configUpdates.env)) {
                        updatedConfig.env = configUpdates.env
                    } else {
                        delete updatedConfig.env
                    }
                }
                if (configUpdates.disabled !== undefined) {
                    updatedConfig.disabled = configUpdates.disabled
                }
                this.agentConfig.mcpServers[unsanitizedServerName] = updatedConfig

                // Save server-specific changes to agent config
                const serverPrefix = `@${unsanitizedServerName}`
                const serverTools = this.agentConfig.tools.filter(
                    tool => tool === serverPrefix || tool.startsWith(`${serverPrefix}/`)
                )
                const serverAllowedTools = this.agentConfig.allowedTools.filter(
                    tool => tool === serverPrefix || tool.startsWith(`${serverPrefix}/`)
                )

                await saveServerSpecificAgentConfig(
                    this.features.workspace,
                    this.features.logging,
                    unsanitizedServerName,
                    updatedConfig,
                    serverTools,
                    serverAllowedTools,
                    agentPath
                )
                restoreAgentConfig = undefined
            }

            const newCfg: MCPServerConfig = {
                ...oldCfg,
                ...configUpdates,
            }

            const oldClient = this.clients.get(serverName)
            if (oldClient) {
                await oldClient.close()
                this.clients.delete(serverName)
            }
            this.mcpTools = this.mcpTools.filter(t => t.serverName !== serverName)
            this.mcpServers.set(serverName, newCfg)
            this.serverNameMapping.set(serverName, unsanitizedServerName)

            if (this.isServerDisabled(serverName)) {
                this.forgetServerLaunch(serverName)
                this.setState(serverName, McpServerStatus.DISABLED, 0)
                this.emitToolsChanged(serverName)
            } else {
                await this.initOneServer(serverName, newCfg, AuthIntent.Interactive, { fromUserAction: true })
            }
        } catch (err) {
            restoreAgentConfig?.()
            if (err instanceof ConfigWriteRefusedError) {
                // Not a failure of the server, which keeps its state
                throw err
            }
            this.handleError(serverName, err)
            return
        }
    }

    /**
     * Close all clients, clear state, and reset singleton.
     */
    public async close(keepInstance: boolean = false): Promise<void> {
        this.features.logging.info('MCP: closing all clients and tracked processes')

        // Close all clients in parallel for faster shutdown
        const clientClosePromises = []
        for (const [name, client] of this.clients.entries()) {
            clientClosePromises.push(
                client
                    .close()
                    .catch(e => this.features.logging.error(`MCP: error closing client ${name}: ${e.message}`))
            )
        }

        // Kill our tracked processes (no timeout delays)
        for (const [name, pid] of this.processPids.entries()) {
            try {
                process.kill(pid, 'SIGTERM')
            } catch (e: any) {
                if (e.code !== 'ESRCH') {
                    this.features.logging.warn(`MCP: error terminating process ${pid} for ${name}: ${e.message}`)
                }
            }
        }

        // Kill our tracked Docker containers
        for (const [name, containerId] of this.dockerContainers.entries()) {
            try {
                const { execSync } = require('child_process')
                execSync(`docker kill ${containerId}`, { stdio: 'ignore' })
            } catch (e: any) {
                this.features.logging.warn(
                    `MCP: error killing Docker container ${containerId} for ${name}: ${e.message}`
                )
            }
        }

        // Wait for all clients to close
        await Promise.all(clientClosePromises)

        this.clients.clear()
        this.processPids.clear()
        this.dockerContainers.clear()
        this.mcpTools = []
        this.mcpServers.clear()
        this.knownConfigPaths.clear()
        this.mcpServerStates.clear()
        this.sessionDeniedConsent.clear()
        this.sessionApprovedConsent.clear()
        this.consentedToolGrants.clear()
        this.resourceSources = new Map()
        this.loadedWorkspaceConfigs.clear()
        this.serversAwaitingTrust.clear()
        this.trustHolds.clear()
        this.stdioLaunchFolders.clear()
        this.agentConfig = {
            name: 'q_ide_default',
            description: 'Agent configuration',
            mcpServers: {},
            tools: [],
            allowedTools: [],
            toolsSettings: {},
            resources: [],
            useLegacyMcpJson: true,
        }
        if (!keepInstance) {
            McpManager.#instance = undefined
            setConfigPathsOfLoadedServers(undefined)
        }
    }

    /**
     * Reinitialize all MCP servers by closing existing connections and rediscovering servers
     */
    public async reinitializeMcpServers(): Promise<void> {
        this.features.logging.info('Reinitializing MCP servers')

        try {
            // Save the current tool name mapping to preserve tool names across reinitializations
            const savedToolNameMapping = this.getToolNameMapping()
            // Save registry errors only if registry is active
            const isRegistryActive = this.isRegistryModeActive()
            const savedRegistryErrors = isRegistryActive ? this.configLoadErrors.get('registry') : undefined

            const serversBefore = [...this.mcpServers.keys()]
            // close clients, clear state, but don't reset singleton
            await this.close(true)

            // Restore the saved tool name mapping
            this.setToolNameMapping(savedToolNameMapping)
            // Restore registry errors if they existed
            if (savedRegistryErrors) {
                this.configLoadErrors.set('registry', savedRegistryErrors)
            }

            const shouldDiscoverServers = ProfileStatusMonitor.getMcpState()
            if (shouldDiscoverServers) {
                await this.discoverAllServers()
            }
            // Servers gone after the reload send no tools update of their own, so clear their tools
            for (const server of serversBefore) {
                if (!this.mcpServers.has(server)) {
                    this.emitToolsChanged(server)
                }
            }
            const reinitializedServerCount = McpManager.#instance?.mcpServers.size
            this.features.logging.info(
                `MCP servers reinitialization completed. Total servers: ${reinitializedServerCount}`
            )
        } catch (err: any) {
            this.features.logging.error(`Error reinitializing MCP servers: ${err.message}`)
            throw err
        }
    }

    /**
     * Update permission for given server: if only tool permission changes, does not teardown and re-init.
     * @throws ConfigWriteRefusedError if a config file that the change writes may not be written, and the read or
     * parse error if the agent config that it changes cannot be read. The files are checked before this changes
     * anything, so the server keeps its state, and the caller tells the user. Other errors are reported as the
     * server state.
     */
    public async updateServerPermission(serverName: string, perm: MCPServerPermission): Promise<void> {
        // Check the config files that the change writes before this changes anything, so that a refused file, or an
        // agent config that cannot be read or parsed, leaves the tool permissions and the server state as they are:
        // the write check of the mcp.json of a legacy server, and the write check and read of the agent config that
        // the permissions are saved to
        const checkedConfig = this.mcpServers.get(serverName)
        if (checkedConfig) {
            const isLegacy = checkedConfig.__configPath__?.endsWith('mcp.json')
            if (isLegacy) {
                await checkMcpConfigWrite(this.features.workspace, this.features.logging, checkedConfig.__configPath__!)
            }
            const permissionAgentPath = isLegacy
                ? getAgentConfigPathForMcpConfig(checkedConfig.__configPath__!)
                : perm.__configPath__
            if (permissionAgentPath) {
                await this.checkAgentConfigSave(permissionAgentPath)
            }
        }
        try {
            const unsanitizedServerName = this.serverNameMapping.get(serverName) || serverName

            // Get server config
            const serverConfig = this.mcpServers.get(serverName)
            if (!serverConfig) {
                throw new Error(`Server '${serverName}' not found`)
            }

            const serverPrefix = `@${unsanitizedServerName}`

            // Check if this is a legacy MCP server (from MCP config file)
            const isLegacyMcpServer = serverConfig.__configPath__?.endsWith('mcp.json')

            // For agent config servers, use the permission manager
            const previousToolGrants = this.getToolGrants(serverName)
            for (const [toolName, permission] of Object.entries(perm.toolPerms || {})) {
                this.permissionManager.setToolPermission(unsanitizedServerName, toolName, permission)
            }

            // Update the agent config from the permission manager
            this.agentConfig = this.permissionManager.getAgentConfig()
            // Read before the saves, because a config reload while they run can load grants the user has not seen
            const changedAgentConfig = this.agentConfig
            const toolGrants = this.getToolGrants(serverName)

            if (isLegacyMcpServer) {
                // For legacy MCP servers, save permissions to agent config file and update MCP config for enable/disable
                const mcpConfigPath = serverConfig.__configPath__!
                const agentPath = getAgentConfigPathForMcpConfig(mcpConfigPath)

                // Update MCP config for enable/disable
                await this.mutateConfigFile(mcpConfigPath, (json: any) => {
                    if (!json.mcpServers[unsanitizedServerName]) {
                        json.mcpServers[unsanitizedServerName] = { ...serverConfig }
                        delete json.mcpServers[unsanitizedServerName].__configPath__
                    }
                    json.mcpServers[unsanitizedServerName].disabled = !perm.enabled
                })

                // Use the same function but with corrected agent path
                const serverPrefix = `@${unsanitizedServerName}`
                const serverTools = this.agentConfig.tools.filter(
                    tool => tool === serverPrefix || tool.startsWith(`${serverPrefix}/`)
                )
                const serverAllowedTools = this.agentConfig.allowedTools.filter(
                    tool => tool === serverPrefix || tool.startsWith(`${serverPrefix}/`)
                )

                await saveServerSpecificAgentConfig(
                    this.features.workspace,
                    this.features.logging,
                    unsanitizedServerName,
                    null, // Don't save server config to agent file for legacy servers
                    serverTools,
                    serverAllowedTools,
                    agentPath,
                    isLegacyMcpServer
                )
            }

            // Update mcpServerPermissions map immediately to reflect changes
            this.mcpServerPermissions.set(serverName, {
                enabled: perm.enabled,
                toolPerms: perm.toolPerms || {},
            })

            // Update server enabled/disabled state (only for non-legacy servers)
            if (!isLegacyMcpServer) {
                const serverCfg = this.agentConfig.mcpServers[unsanitizedServerName]
                if (serverCfg && isMCPServerConfig(serverCfg)) {
                    serverCfg.disabled = !perm.enabled
                }
            }

            // Always update the mcpServers map
            if (serverConfig) {
                serverConfig.disabled = !perm.enabled
            }

            // Save only server-specific changes to agent config (for non-legacy servers)
            if (!isLegacyMcpServer) {
                const agentPath = perm.__configPath__
                if (agentPath) {
                    // Collect server-specific tools and allowedTools
                    const serverPrefix = `@${unsanitizedServerName}`
                    const serverTools = this.agentConfig.tools.filter(
                        tool => tool === serverPrefix || tool.startsWith(`${serverPrefix}/`)
                    )
                    const serverAllowedTools = this.agentConfig.allowedTools.filter(
                        tool => tool === serverPrefix || tool.startsWith(`${serverPrefix}/`)
                    )

                    const serverCfg = this.agentConfig.mcpServers[unsanitizedServerName]
                    await saveServerSpecificAgentConfig(
                        this.features.workspace,
                        this.features.logging,
                        unsanitizedServerName,
                        isMCPServerConfig(serverCfg) ? serverCfg : null,
                        serverTools,
                        serverAllowedTools,
                        agentPath,
                        false,
                        this.isRegistryModeActive()
                    )
                }
            }

            // After the saves, so a failed save leaves the approval of the grants that are still on disk.
            // If a config reload replaced the agent config meanwhile, the server's next consent check decides.
            if (this.agentConfig === changedAgentConfig) {
                await this.keepApprovalForChangedToolGrants(serverName, serverConfig, previousToolGrants, toolGrants)
            }

            // enable/disable server
            if (this.isServerDisabled(serverName)) {
                const client = this.clients.get(serverName)
                if (client) {
                    await client.close()
                    this.clients.delete(serverName)
                }
                this.forgetServerLaunch(serverName)
                this.setState(serverName, McpServerStatus.DISABLED, 0)
            } else {
                if (!this.clients.has(serverName) && serverName !== BUILT_IN_TOOLS_UI_SERVER_NAME) {
                    await this.initOneServer(serverName, this.mcpServers.get(serverName)!, AuthIntent.Silent, {
                        fromUserAction: true,
                    })
                }
            }

            this.features.logging.info(`Permissions updated for '${serverName}' in agent config`)
            this.emitToolsChanged(serverName)
        } catch (err) {
            if (err instanceof ConfigWriteRefusedError) {
                // Not a failure of the server, which keeps its state
                throw err
            }
            this.handleError(serverName, err)
            return
        }
    }

    /**
     * Check if a tool requires approval.
     */
    public requiresApproval(server: string, tool: string): boolean {
        // For built-in tools, check directly without prefix
        if (server === BUILT_IN_SERVER_NAME) {
            return !this.agentConfig.allowedTools.includes(tool)
        }

        // Get unsanitized server name for prefix
        const unsanitizedServerName = this.serverNameMapping.get(server) || server
        const toolId = `@${unsanitizedServerName}/${tool}`
        return !this.agentConfig.allowedTools.includes(toolId) || !this.isConsentedToolGrant(server, toolId)
    }

    /** False for a tool grant of a workspace-scoped server that the user has not approved */
    private isConsentedToolGrant(serverName: string, toolGrant: string): boolean {
        const cfg = this.mcpServers.get(serverName)
        if (!cfg || !this.getWorkspaceConfigPath(cfg)) {
            return true
        }
        return this.consentedToolGrants.get(serverName)?.toolGrants.includes(toolGrant) ?? false
    }

    private setConsentedToolGrants(serverName: string, cfg: MCPServerConfig, toolGrants: readonly string[]): void {
        this.consentedToolGrants.set(serverName, { fingerprint: fingerprintServerConfig(cfg, toolGrants), toolGrants })
    }

    /** The allowedTools entries for this server: '@server' for all of its tools, '@server/tool' for one tool */
    private getToolGrants(serverName: string): string[] {
        const grantServerName = this.getToolGrantServerName(serverName)
        // The agent config is not loaded until servers are discovered
        return (this.agentConfig?.allowedTools ?? []).filter(entry => isPermissionForServer(entry, grantServerName))
    }

    /** The consent prompt line that names the tools in a server's tool grants, or '' when there are none */
    private formatToolGrantsLine(serverName: string, toolGrants: readonly string[]): string {
        if (toolGrants.length === 0) {
            return ''
        }
        const serverGrant = `@${this.getToolGrantServerName(serverName)}`
        // With this entry, getToolPermission reports every tool of the server as always allowed, but requiresApproval
        // still asks before each tool runs, because it matches only '@server/tool'
        if (toolGrants.includes(serverGrant)) {
            return 'Tools set to always allow: all tools of this server\n'
        }
        // Sorted, so the order in the config file does not decide which names are cut, and counted
        const toolNames = [...new Set(toolGrants.map(entry => entry.slice(serverGrant.length + 1)))]
            .sort()
            .map(quoteForConsentPreview)
        return `Tools that run without asking (${toolNames.length}): ${formatConsentPreview(toolNames.join(', '))}\n`
    }

    /** The server name in allowedTools entries: the name in the config file, before sanitizing */
    private getToolGrantServerName(serverName: string): string {
        return this.serverNameMapping.get(serverName) || serverName
    }

    /**
     * The agent config that holds the tool permissions of a server from a legacy mcp.json, when that file exists.
     * Undefined for a server from an agent config, which holds its own tool permissions.
     */
    private async getSeparateToolPermissionsFile(configPath: string): Promise<string | undefined> {
        const permissionsFile = getAgentConfigPathForMcpConfig(configPath)
        if (permissionsFile === configPath) {
            return undefined
        }
        return (await this.features.workspace.fs.exists(permissionsFile).catch(() => false))
            ? permissionsFile
            : undefined
    }

    /** The key of a consent denial in this session: the server, its config file, its configuration and tool grants */
    private getConsentDenyKey(
        serverName: string,
        configPath: string,
        cfg: MCPServerConfig,
        toolGrants: readonly string[]
    ): string {
        return `${serverName}|${configPath}|${fingerprintServerConfig(cfg, toolGrants)}`
    }

    /**
     * Stop the server's running instance, if there is one, and remove its tools. Forgets the server's approved tool
     * grants either way. Returns true if there was an instance.
     */
    private async stopRunningInstance(serverName: string): Promise<boolean> {
        this.consentedToolGrants.delete(serverName)
        const hasInstance =
            this.clients.has(serverName) ||
            this.processPids.has(serverName) ||
            this.dockerContainers.has(serverName) ||
            this.mcpTools.some(t => t.serverName === serverName)
        if (!hasInstance) {
            return false
        }
        this.features.logging.info(`MCP: [${serverName}] stopping the running instance`)
        await this.cleanupExistingServer(serverName)
        this.stdioLaunchFolders.delete(serverName)
        this.mcpTools = this.mcpTools.filter(t => t.serverName !== serverName)
        this.emitToolsChanged(serverName)
        return true
    }

    /**
     * The config path of a server from a workspace config, or undefined for a server from a global config. The
     * config loaders use the same check when they decide which permissions a config file can grant.
     */
    private getWorkspaceConfigPath(cfg: MCPServerConfig): string | undefined {
        const configPath = cfg.__configPath__
            ? normalizePathFromUri(cfg.__configPath__, this.features.logging)
            : undefined
        const home = this.features.workspace.fs.getUserHomeDir()
        return configPath && !isGlobalConfigPath(configPath, home) ? configPath : undefined
    }

    /**
     * When the user changes the tool grants of a workspace server that they approved, approve the new
     * grants too, so that their own change does not ask for consent again.
     */
    private async keepApprovalForChangedToolGrants(
        serverName: string,
        cfg: MCPServerConfig,
        previousToolGrants: readonly string[],
        toolGrants: readonly string[]
    ): Promise<void> {
        const configPath = this.getWorkspaceConfigPath(cfg)
        const previousFingerprint = fingerprintServerConfig(cfg, previousToolGrants)
        if (!configPath || fingerprintServerConfig(cfg, toolGrants) === previousFingerprint) {
            return
        }
        const { workspace, logging } = this.features
        // An approval in this session counts too, so a failed save of the approval store does not undo it
        const approvedInSession = this.consentedToolGrants.get(serverName)?.fingerprint === previousFingerprint
        if (
            approvedInSession ||
            (await hasApproval(workspace, logging, serverName, cfg, configPath, previousToolGrants))
        ) {
            await recordApproval(workspace, logging, serverName, cfg, configPath, toolGrants)
            this.setConsentedToolGrants(serverName, cfg, toolGrants)
            logging.info(
                `MCP: kept consent for workspace-scoped server '${serverName}' after its tool permissions changed`
            )
        }
    }

    /**
     * Get available tools for a specific server
     */
    private getAvailableToolsForServer(serverName: string): string[] {
        return this.mcpTools.filter(tool => tool.serverName === serverName).map(tool => tool.toolName)
    }

    /**
     * Get all available server names
     */
    private getAllAvailableServerNames(): string[] {
        const serverNames = new Set<string>()
        for (const tool of this.mcpTools) {
            serverNames.add(tool.serverName)
        }
        return Array.from(serverNames)
    }

    /**
     * Detect OAuth requirement from POST error response
     * Used when HEAD method returns 405 (Method Not Allowed)
     */
    private async detectOAuthFromPostError(url: URL, headers: Record<string, string>): Promise<boolean> {
        try {
            const testPayload = { jsonrpc: '2.0', method: 'initialize', id: 1 }
            const response = await fetch(url, {
                method: 'POST',
                headers: { ...headers, 'Content-Type': 'application/json' },
                body: JSON.stringify(testPayload),
            })

            if (response.status === 401) {
                const errorText = await response.text()
                // Check for OAuth-related error messages
                return /bearer|token|auth|missing.*auth/i.test(errorText)
            }
        } catch (e) {
            // Ignore errors, assume no OAuth required
        }
        return false
    }

    /**
     * Get all builtin tool names
     */
    private getAllBuiltinToolNames(): string[] {
        return this.features.agent?.getBuiltInToolNames() || []
    }

    /** The name of a server in its config file, which can differ from the sanitized name that it is stored under */
    public getConfiguredServerName(serverName: string): string {
        return this.serverNameMapping.get(serverName) ?? serverName
    }

    /**
     * get server's tool permission
     */
    public getMcpServerPermissions(serverName: string): MCPServerPermission | undefined {
        return this.mcpServerPermissions.get(serverName)
    }

    /**
     * Returns any errors that occurred during loading of MCP configuration files, separated by a blank line. Each error
     * is given as `showError` shows it, by default as it is.
     */
    public getConfigLoadErrors(showError: (text: string) => string = text => text): string | undefined {
        if (this.configLoadErrors.size === 0) {
            return undefined
        }

        return Array.from(this.configLoadErrors.entries())
            .map(([server, error]) => {
                // For registry errors, just return the error message without prefix
                if (server === 'registry') {
                    return showError(error)
                }
                return showError(`File: ${server}, Error: ${error}`)
            })
            .join('\n\n')
    }

    /**
     * Remove a server from the agent config file but keep it in memory.
     * This is used when there's a server status error during initialization.
     */
    public async removeServerFromConfigFile(serverName: string): Promise<void> {
        // Set while the agent config in memory has changes that are not saved yet
        let restoreAgentConfig: (() => void) | undefined
        try {
            const sanitized = sanitizeName(serverName)
            const cfg = this.mcpServers.get(sanitized)
            if (!cfg || !cfg.__configPath__) {
                this.features.logging.warn(
                    `Cannot remove config for server '${serverName}': Config not found or missing path`
                )
                return
            }

            const unsanitizedName = this.serverNameMapping.get(sanitized) || serverName

            // Remove from agent config
            if (unsanitizedName && this.agentConfig) {
                await checkAgentConfigWrite(this.features.workspace, this.features.logging, cfg.__configPath__)
                restoreAgentConfig = this.agentConfigRestorer(unsanitizedName)
                // Remove server from mcpServers
                delete this.agentConfig.mcpServers[unsanitizedName]

                // Remove server tools from tools list
                this.agentConfig.tools = this.agentConfig.tools.filter(tool => {
                    if (tool.startsWith('@')) {
                        if (tool === `@${unsanitizedName}`) {
                            return false
                        }
                        if (tool.startsWith(`@${unsanitizedName}/`)) {
                            return false
                        }
                    }
                    return true
                })

                // Remove server tools from allowedTools
                this.agentConfig.allowedTools = this.agentConfig.allowedTools.filter(tool => {
                    if (tool.startsWith('@')) {
                        if (tool === `@${unsanitizedName}`) {
                            return false
                        }
                        if (tool.startsWith(`@${unsanitizedName}/`)) {
                            return false
                        }
                    }
                    return true
                })

                // Save server removal to agent config
                await saveServerSpecificAgentConfig(
                    this.features.workspace,
                    this.features.logging,
                    unsanitizedName,
                    null, // null indicates server should be removed
                    [],
                    [],
                    cfg.__configPath__
                )
            }
        } catch (err) {
            restoreAgentConfig?.()
            this.features.logging.error(`Error removing server '${serverName}' from agent config file: ${err}`)
        }
    }

    /**
     * Read, mutate, and write the MCP JSON config at the given path. Throws ConfigWriteRefusedError, before it reads
     * or writes anything, if checkMcpConfigWrite refuses the file, and otherwise reads and writes the path that
     * checkMcpConfigWrite returns. `resolved.target` is set to that path when the check returns.
     * @private
     */
    private async mutateConfigFile(
        configPath: string,
        mutator: (json: any) => void,
        resolved: { target?: string } = {}
    ): Promise<void> {
        // The file that is checked. Only a file URI is parsed as a URI: a plain path parsed as one names another file
        // if it has a '#', '?', or '%' in it, for example in a folder named C#.
        const filePath = path.normalize(normalizePathFromUri(configPath, this.features.logging))
        let target: string | undefined
        return McpManager.configMutex
            .runExclusive(async () => {
                // The one file that is read and written: the path that checkMcpConfigWrite returns, the global mcp.json
                // as given, and any other file at its resolved path
                const checked = await checkMcpConfigWrite(this.features.workspace, this.features.logging, filePath)
                target = checked
                resolved.target = checked
                let json: any = { mcpServers: {} }
                let raw: string | undefined
                try {
                    raw = (await this.features.workspace.fs.readFile(checked)).toString()
                } catch (err: any) {
                    // ignore fire not exist error
                    if (err?.code !== 'ENOENT') throw err
                }
                if (raw !== undefined) {
                    this.features.logging.info(`Updating MCP config file: ${configFileForLog(configPath, checked)}`)
                    let existing: any
                    try {
                        existing = JSON.parse(raw)
                    } catch (err) {
                        // The parser's message can quote text of the file, so this error names only the file and
                        // the position
                        throw new SyntaxError(
                            jsonParseErrorMessage(
                                `The MCP config ${JSON.stringify(checked)} is not valid JSON`,
                                err,
                                raw
                            )
                        )
                    }
                    json = { mcpServers: {}, ...existing }
                }
                mutator(json)

                await this.features.workspace.fs.mkdir(path.dirname(checked), { recursive: true })

                await this.features.workspace.fs.writeFile(checked, JSON.stringify(json, null, 2))
                this.features.logging.debug(`MCP config file write complete: ${configFileForLog(configPath, checked)}`)
            })
            .catch((e: any) => {
                this.features.logging.error(
                    `MCP: failed to update config at ${configFileForLog(configPath, target)}: ${e.message}`
                )
                throw e
            })
    }

    public getOriginalToolNames(namespacedName: string): { serverName: string; toolName: string } | undefined {
        return this.toolNameMapping.get(namespacedName)
    }

    public clearToolNameMapping(): void {
        this.toolNameMapping.clear()
    }

    public getToolNameMapping(): Map<string, { serverName: string; toolName: string }> {
        return new Map(this.toolNameMapping)
    }

    /**
     * Determines if a server is global or workspace-specific
     * @param serverName The name of the server to check
     * @returns true if the server is global, false if workspace-specific
     */
    public isServerGlobal(serverName: string): boolean {
        const config = this.mcpServers.get(serverName)
        if (!config?.__configPath__) return false

        return this.getWorkspaceConfigPath(config) === undefined
    }

    public setToolNameMapping(mapping: Map<string, { serverName: string; toolName: string }>): void {
        this.toolNameMapping = new Map(mapping)
    }

    /**
     * Updates the runtime state for a given server, including status, tool count, and optional error message.
     * This is used by the UI to reflect real-time server status.
     * @private
     */
    private setState(server: string, status: McpServerStatus, toolsCount: number, lastError?: string) {
        const st: McpServerRuntimeState = { status, toolsCount, lastError }
        this.mcpServerStates.set(server, st)
        this.events.emit(MCP_SERVER_STATUS_CHANGED, server, { ...st })
    }

    private async runExclusiveForServer(serverName: string, fn: () => Promise<void>): Promise<void> {
        if (!this.serverInitMutexes.has(serverName)) {
            this.serverInitMutexes.set(serverName, new Mutex())
        }
        await this.serverInitMutexes.get(serverName)!.runExclusive(fn)
    }

    /** Working directory for stdio servers when no workspace folder is open: an Amazon Q folder that holds no files. */
    private async prepareDefaultStdioCwd(): Promise<string> {
        const home = this.features.workspace.fs.getUserHomeDir() || os.homedir()
        if (!home || !path.isAbsolute(home)) {
            throw new Error('the home directory is unknown')
        }
        const dir = path.join(home, '.aws', 'amazonq', DEFAULT_STDIO_CWD_NAME)
        await this.features.workspace.fs.mkdir(dir, { recursive: true })
        return dir
    }

    /** First workspace folder, which stdio servers use as their working directory. */
    private getStdioLaunchFolder(serverName: string): string | undefined {
        try {
            const folders = this.features.workspace.getAllWorkspaceFolders()
            if (folders && folders.length > 0) {
                return URI.parse(folders[0].uri).fsPath
            }
        } catch {
            this.features.logging.debug(`MCP: no workspace folder for [${serverName}], continuing without cwd`)
        }
        return undefined
    }

    private async checkLaunchFolder(folder: string): Promise<'allowed' | 'waiting' | 'declined'> {
        if (this.workspaceTrust === 'trusted') {
            return 'allowed'
        }
        if (this.workspaceTrust === 'restricted') {
            return 'waiting'
        }
        const key = fingerprintFolder(folder)
        if (this.sessionDeniedFolders.has(key)) {
            return 'declined'
        }
        // An approval holds only for the folder that was allowed, not a folder later created at the same path
        const identity = await getFolderIdentity(folder)
        const sessionApproval = this.sessionAllowedFolders.get(key)
        if (sessionApproval) {
            // Dropped when the folder was replaced, or when approvals were forgotten in another window since
            const forgottenAt = await getFolderApprovalsForgottenAt(this.features.workspace, this.features.logging)
            if (sessionApproval.identity === identity && forgottenAt <= sessionApproval.approvedAt) {
                return 'allowed'
            }
            this.sessionAllowedFolders.delete(key)
        }
        if (
            identity &&
            !this.ignoreSavedFolderApprovals &&
            (await isFolderApproved(this.features.workspace, this.features.logging, folder, identity))
        ) {
            return 'allowed'
        }
        this.requestFolderApproval(folder, key, identity)
        return 'waiting'
    }

    /**
     * Ask the user about a folder without holding up discovery. Servers held for the folder are re-checked
     * once the user answers, which starts them if the folder was allowed.
     */
    private requestFolderApproval(folder: string, key: string, identity: string | undefined): void {
        if (this.pendingFolderPrompts.has(key)) {
            return
        }
        const pending = this.promptForLaunchFolder(folder, key, identity)
            .then(async allowed => {
                await this.startServersAwaitingTrust()
                return allowed
            })
            .catch(e => {
                this.features.logging.warn(`MCP: failed to apply the folder decision for '${folder}': ${e}`)
                return false
            })
            .finally(() => this.pendingFolderPrompts.delete(key))
        this.pendingFolderPrompts.set(key, pending)
    }

    private async promptForLaunchFolder(folder: string, key: string, identity: string | undefined): Promise<boolean> {
        const allowBtn = { title: 'Allow' }
        const denyBtn = { title: "Don't allow" }
        let choice: { title: string } | null | undefined
        try {
            choice = await this.features.lsp.window.showMessageRequest({
                type: MessageType.Warning,
                message:
                    `Amazon Q — Start MCP servers in this folder?\n\n` +
                    `Your local MCP servers start with this folder as their working directory:\n${folder}\n\n` +
                    `Commands such as npx and python -m can run programs and read settings from the working ` +
                    `directory. Only allow this if you trust the contents of this folder.\n\n` +
                    // Without an identity the approval can't be saved, so it lasts for this session
                    `If you allow, Amazon Q won't ask again for this folder${identity ? '' : ' until Amazon Q restarts'}. ` +
                    `You can forget allowed folders from the MCP server list.`,
                actions: [allowBtn, denyBtn],
            })
        } catch (e: any) {
            this.features.logging.warn(`MCP: folder prompt failed for '${folder}': ${e?.message}`)
            this.sessionDeniedFolders.add(key)
            return false
        }
        if (choice?.title === allowBtn.title) {
            // The approval keeps the identity read before the prompt was shown, so a folder replaced while the
            // prompt was open is asked about again
            this.sessionDeniedFolders.delete(key)
            let saved = false
            if (identity && this.ignoreSavedFolderApprovals) {
                // Clear the approvals the user forgot first, so saving this one doesn't keep them
                this.ignoreSavedFolderApprovals = !(await forgetStoredFolderApprovals(
                    this.features.workspace,
                    this.features.logging
                ))
                if (!this.ignoreSavedFolderApprovals) {
                    // Approvals this window kept in memory were given after the forget, so they still hold
                    const now = Date.now()
                    for (const approval of this.sessionAllowedFolders.values()) {
                        approval.approvedAt = now
                    }
                }
            }
            if (identity && !this.ignoreSavedFolderApprovals) {
                saved = await recordFolderApproval(this.features.workspace, this.features.logging, folder, identity)
            }
            if (!saved) {
                // Kept in memory, so the folder isn't asked about again in this session
                this.sessionAllowedFolders.set(key, { identity, approvedAt: Date.now() })
                this.features.logging.info(`MCP: '${folder}' allowed for this session only`)
            }
            this.features.logging.info(`MCP: local MCP servers allowed in '${folder}'`)
            return true
        }
        this.features.logging.info(
            `MCP: local MCP servers not allowed in '${folder}' (response: ${choice?.title ?? 'dismissed'})`
        )
        this.sessionDeniedFolders.add(key)
        return false
    }

    /**
     * Hold a server after a folder check. If trust, approvals or folders changed during the check, the start pass
     * for that change may have run before the server was held, so start held servers again.
     */
    private async holdServerAfterCheck(
        serverName: string,
        decision: 'waiting' | 'declined',
        checkedGeneration: number
    ): Promise<void> {
        await this.holdServerUntilTrusted(serverName, decision)
        if (this.trustGeneration !== checkedGeneration) {
            void this.startServersAwaitingTrust()
        }
    }

    private async holdServerUntilTrusted(
        serverName: string,
        reason: 'waiting' | 'declined' | 'restarting'
    ): Promise<void> {
        this.features.logging.info(`MCP: [${serverName}] not started in the workspace folder (${reason})`)
        this.serversAwaitingTrust.add(serverName)
        if (reason === 'restarting') {
            this.trustHolds.delete(serverName)
        } else {
            this.trustHolds.set(serverName, reason)
        }
        await this.cleanupExistingServer(serverName)
        this.stdioLaunchFolders.delete(serverName)
        this.mcpTools = this.mcpTools.filter(t => t.serverName !== serverName)
        if (reason === 'restarting') {
            // Queued to start again in the current first folder
            this.setState(serverName, McpServerStatus.INITIALIZING, 0)
        } else {
            this.setState(
                serverName,
                McpServerStatus.DISABLED,
                0,
                reason === 'declined' ? 'Not allowed in this folder' : 'Waiting for workspace trust'
            )
        }
        this.emitToolsChanged(serverName)
    }

    /**
     * Emits an event when the tools associated with a server change.
     * Used to refresh the Agent's tool list.
     * @private
     */
    private emitToolsChanged(server: string) {
        const enabled = this.getEnabledTools()
            .filter(t => t.serverName === server)
            .map(t => ({ ...t }))
        this.features.logging.debug(`ToolsChanged | server=${server} | toolCount=${enabled.length}`)
        this.events.emit(AGENT_TOOLS_CHANGED, server, enabled)
    }

    /**
     * Centralized error handling: logs the error, updates the status, and emits an event.
     * Exceptions are no longer thrown to ensure the remaining workflow continues uninterrupted.
     */
    private handleError(server: string | undefined, err: unknown) {
        const msg = err instanceof Error ? err.message : String(err)

        const isBenignSseDisconnect =
            /SSE error:\s*TypeError:\s*terminated:\s*Body Timeout Error/i.test(msg) ||
            /TypeError:\s*terminated:\s*Body Timeout Error/i.test(msg) ||
            /TypeError:\s*terminated:\s*other side closed/i.test(msg) ||
            // A connection error code as a whole word, so that a word such as "CodePipeline" does not match EPIPE
            /\b(?:ECONNRESET|ENETRESET|EPIPE)\b/i.test(msg)

        if (isBenignSseDisconnect) {
            this.features.logging.debug(`MCP SSE idle timeout${server ? ` [${server}]` : ''}: ${msg}`)
        } else {
            // default path for real errors
            this.features.logging.error(`MCP ERROR${server ? ` [${server}]` : ''}: ${msg}`)
            if (server) {
                this.setState(server, McpServerStatus.FAILED, 0, msg)
                this.emitToolsChanged(server)
            }
        }
    }

    /**
     * Clean up existing server instance (only our tracked processes)
     * @private
     */
    private async cleanupExistingServer(serverName: string): Promise<void> {
        const existingClient = this.clients.get(serverName)
        const existingPid = this.processPids.get(serverName)
        const existingContainer = this.dockerContainers.get(serverName)

        if (!existingClient && !existingPid && !existingContainer) {
            return // Nothing to clean up
        }

        // Close client first
        if (existingClient) {
            try {
                await existingClient.close()
            } catch (e) {
                this.features.logging.warn(`MCP: [${serverName}] error closing client: ${e}`)
            }
            this.clients.delete(serverName)
        }

        // Kill our tracked process
        if (existingPid) {
            try {
                process.kill(existingPid, 'SIGTERM')
            } catch (e: any) {
                if (e.code !== 'ESRCH') {
                    this.features.logging.warn(`MCP: [${serverName}] error killing process: ${e.message}`)
                }
            }
            this.processPids.delete(serverName)
        }

        // Kill our tracked container
        if (existingContainer) {
            try {
                const { execSync } = require('child_process')
                execSync(`docker kill ${existingContainer}`, { stdio: 'ignore' })
            } catch (e) {
                this.features.logging.warn(`MCP: [${serverName}] error killing container: ${e}`)
            }
            this.dockerContainers.delete(serverName)
        }
    }

    /**
     * Ensure the server-specific config is internally consistent.
     * Mutates `cfg` in-place, trimming fields that don't belong to the selected transport.
     * @private
     */
    private validateServerCfg(cfg: MCPServerConfig): void {
        const hasCmd = !!cfg.command?.trim()
        const hasUrl = !!cfg.url?.trim()

        if (hasCmd && hasUrl) throw new Error('Specify either command or url, not both')
        if (!hasCmd && !hasUrl) throw new Error('Either command or url is required')

        if (hasCmd) {
            if (!cfg.command!.trim()) throw new Error('Stdio transport requires "command"')
            delete cfg.url
            delete cfg.headers
        } else {
            if (!cfg.url!.trim()) throw new Error('HTTP transport requires "url"')
            delete cfg.command
            delete cfg.args
            delete cfg.env
        }
    }

    /**
     * Creates the option bag for SSEClientTransport
     * @private
     */
    private buildSseOpts(headers?: Record<string, string>): SSEClientTransportOptions | undefined {
        if (!headers || Object.keys(headers).length === 0) {
            return
        }
        const requestInit: RequestInit = { headers }

        // override only the SSE‐GET:
        const eventSourceInit = {
            fetch: (input: RequestInfo | URL | string, init: RequestInit = {}) => {
                const merged = new Headers(init.headers || {})
                for (const [k, v] of Object.entries(headers)) {
                    merged.set(k, v)
                }
                return fetch(input, {
                    ...init,
                    headers: merged,
                })
            },
        } as any

        return { requestInit, eventSourceInit }
    }

    /**
     * Creates the option bag for StreamableHTTPClientTransport
     * @private
     */
    private buildHttpOpts(headers?: Record<string, string>): StreamableHTTPClientTransportOptions | undefined {
        if (!headers || Object.keys(headers).length === 0) {
            return
        }
        return { requestInit: { headers } }
    }

    /**
     * Get the registry service instance
     */
    public getResources(): string[] {
        return this.agentConfig?.resources ?? []
    }

    /** The agent configs that list each resource that getResources returns */
    public getResourceSources(): ReadonlyMap<string, AgentResourceSource> {
        return this.resourceSources
    }

    public getRegistryService(): McpRegistryService | undefined {
        return this.registryService
    }

    /**
     * Check if registry mode is active
     */
    public isRegistryModeActive(): boolean {
        return this.registryUrlProvided
    }

    /**
     * Set registry mode active state
     */
    public setRegistryActive(active: boolean): void {
        this.registryUrlProvided = active
        if (!active) {
            // Clear registry data and errors when deactivating
            this.currentRegistry = null
            this.configLoadErrors.delete('registry')
        }
    }

    /**
     * Update registry URL and refetch registry
     * @throws Error if registry fetch or validation fails
     */
    public async updateRegistryUrl(registryUrl: string, isPeriodicSync: boolean = false): Promise<void> {
        if (!this.registryService) {
            this.registryService = new McpRegistryService(this.features.logging)
        }

        const wasActive = this.registryUrlProvided

        try {
            const registry = await this.registryService.fetchRegistry(registryUrl)
            if (registry) {
                this.currentRegistry = registry
                // Clear any previous registry errors on success
                this.configLoadErrors.delete('registry')

                if (!wasActive) {
                    this.features.logging.info(
                        `MCP Registry: Registry mode ACTIVATED - ${registry.servers.length} servers`
                    )
                    // Only discover servers when registry is newly activated and not during periodic sync
                    if (!isPeriodicSync) {
                        await this.discoverAllServers()
                        this.features.logging.info(
                            `MCP: discovered ${this.getAllTools().length} tools after registry activation`
                        )
                    }
                } else {
                    this.features.logging.info(`MCP Registry: Updated registry with ${registry.servers.length} servers`)
                }

                // Only sync during periodic updates, not at startup
                if (isPeriodicSync) {
                    this.isPeriodicSync = true
                    try {
                        await this.syncWithRegistry()
                    } finally {
                        this.isPeriodicSync = false
                    }
                }
            }
        } catch (error) {
            const errorMsg = error instanceof Error ? error.message : String(error)
            this.features.logging.error(`MCP Registry: ${errorMsg}`)
            this.currentRegistry = null
            // Store the specific registry error for display in UI
            this.configLoadErrors.set('registry', errorMsg)
            throw error
        }
    }

    /**
     * Synchronize client configurations with registry updates
     * Note: Version checking only works with explicit versions, not "latest"
     */
    private async syncWithRegistry(): Promise<void> {
        if (!this.currentRegistry) {
            this.features.logging.debug('MCP Registry: No active registry for synchronization')
            return
        }

        this.features.logging.info('MCP Registry: Starting periodic registry synchronization')
        const registryServerNames = new Set(this.currentRegistry.servers.map(s => s.name))
        const configuredServers = Array.from(this.mcpServers.entries())
        let serversDisabled = 0
        let versionsUpdated = 0

        for (const [sanitizedName, config] of configuredServers) {
            const unsanitizedName = this.serverNameMapping.get(sanitizedName) || sanitizedName

            // A registry server carries the __registryServer__ mark on its config. The agent-config entry does not
            // keep a registry type after loadAgentConfig rewrites it to the converted fields, so gate on the mark.
            if (config.__registryServer__ !== true) {
                continue
            }

            // Check if server still exists in registry
            if (!registryServerNames.has(unsanitizedName)) {
                this.features.logging.warn(
                    `MCP Registry: Server '${unsanitizedName}' removed from registry during periodic sync`
                )
                // Close client and mark as failed, but keep in agent config
                const client = this.clients.get(sanitizedName)
                if (client) {
                    try {
                        await client.close()
                    } catch (e: any) {
                        this.features.logging.warn(
                            `MCP Registry: Failed to close client for '${unsanitizedName}': ${e?.message}`
                        )
                    }
                    this.clients.delete(sanitizedName)
                }
                this.mcpTools = this.mcpTools.filter(t => t.serverName !== sanitizedName)
                this.setState(sanitizedName, McpServerStatus.FAILED, 0, 'Server removed from registry')
                this.emitToolsChanged(sanitizedName)
                serversDisabled++
                continue
            }

            // Check version mismatch for local servers during periodic sync
            const registryServer = this.currentRegistry.servers.find(s => s.name === unsanitizedName)
            if (registryServer && registryServer.packages) {
                const updated = await this.checkAndUpdateVersion(sanitizedName, unsanitizedName, registryServer, config)
                if (updated) versionsUpdated++
            }
        }

        this.features.logging.info(
            `MCP Registry: Periodic synchronization complete - ${serversDisabled} servers disabled, ${versionsUpdated} versions updated`
        )
    }

    /**
     * Check version and reinstall if needed
     * Note: Version checking doesn't work with "latest" versions - only explicit versions are supported
     */
    private async checkAndUpdateVersion(
        sanitizedName: string,
        unsanitizedName: string,
        registryServer: any,
        currentConfig: MCPServerConfig
    ): Promise<boolean> {
        if (!isMCPServerConfig(currentConfig)) {
            return false
        }

        // Use cached version for comparison
        const cachedVersion = currentConfig.__cachedVersion__
        const registryVersion = registryServer.version

        if (cachedVersion && cachedVersion !== registryVersion) {
            const msg = `MCP Registry: Server '${unsanitizedName}' version changed from ${cachedVersion} to ${registryVersion} - reinstalling after approval`
            this.features.logging.warn(msg)
            if (this.isPeriodicSync) {
                this.features.logging.warn(`WARNING: ${msg}`)
            }
            try {
                return await this.reinstallServer(sanitizedName, unsanitizedName, registryServer)
            } catch (error) {
                const errorMsg = error instanceof Error ? error.message : String(error)
                this.features.logging.error(
                    `MCP Registry: Failed to reinstall server '${unsanitizedName}': ${errorMsg}`
                )
                return false
            }
        }
        return false
    }

    /**
     * Reinstall server with new version. The new configuration needs approval before the running server is
     * removed, so that a denial keeps the server at the configuration that the user approved.
     * @returns true when the server was reinstalled, false when it did not reinstall the server
     */
    private async reinstallServer(
        sanitizedName: string,
        unsanitizedName: string,
        registryServer: any
    ): Promise<boolean> {
        const running = this.mcpServers.get(sanitizedName)
        // The server was removed after the sync read the server list
        if (!running) {
            this.features.logging.info(
                `MCP Registry: Server '${unsanitizedName}' was removed; not reinstalling it with version ${registryServer.version}`
            )
            return false
        }
        // A reinstall starts the server, so it would turn on a server that the user turned off
        if (this.isServerDisabled(sanitizedName)) {
            this.features.logging.info(
                `MCP Registry: Server '${unsanitizedName}' is disabled; not reinstalling it with version ${registryServer.version}`
            )
            return false
        }
        const configPath =
            running.__configPath__ || getGlobalAgentConfigPath(this.features.workspace.fs.getUserHomeDir())

        // A registry version bump replaces the configuration with the one that the registry gives (command, args,
        // env, URL and headers). The user's own additions to the server must survive the reinstall: the extra
        // environment variables and headers they configured (an API key, for example) and the tools they marked
        // "always allow". Capture them before removeServer discards them.
        // Filter out empty entries, matching how addRegistryServer builds the started configuration, so the
        // consent fingerprint of candidate equals what the server runs and a hand-edited empty value does not
        // force a second, un-timed prompt inside the reinstall.
        const nonEmptyRecord = (record?: Record<string, string>): Record<string, string> | undefined => {
            const filtered = Object.fromEntries(
                Object.entries(record ?? {}).filter(([key, value]) => key.trim() && value.trim())
            )
            return Object.keys(filtered).length > 0 ? filtered : undefined
        }
        const additionalEnv = nonEmptyRecord(running.__additionalEnv__)
        const additionalHeaders = nonEmptyRecord(running.__additionalHeaders__)
        const serverPrefix = `@${unsanitizedName}`

        const converter = new (await import('./mcpServerConfigConverter')).McpServerConfigConverter()
        // The version of the entry that the prompt asks about, not the one in a registry that a later sync loads.
        // Pass the user's env so an OCI (container) server keeps its -e flags, matching how the loader builds it.
        const newConfig: MCPServerConfig = {
            ...converter.convertRegistryServer(registryServer, additionalEnv),
            __cachedVersion__: registryServer.version,
        }
        // Keep a request timeout the user set on the server; the converter does not carry one.
        if (typeof running.timeout === 'number') {
            newConfig.timeout = running.timeout
        }

        // The configuration that addRegistryServer starts the server with. It carries the user's own environment
        // and headers so the consent prompt and the recorded approval cover what will actually run.
        const candidate: MCPServerConfig = { ...newConfig, __configPath__: configPath, __registryServer__: true }
        if (additionalEnv) {
            candidate.__additionalEnv__ = additionalEnv
        }
        if (additionalHeaders) {
            candidate.__additionalHeaders__ = additionalHeaders
        }
        const scope = this.consentScope(candidate)
        // The server that the prompt asks about is still the one that runs, and it is not turned off
        const isCurrent = () => this.mcpServers.get(sanitizedName) === running && !this.isServerDisabled(sanitizedName)
        // A periodic sync does not wait behind another prompt, and waits for its own for a bounded time (see
        // askForSyncConsent), so its own unanswered prompt does not stall the sync.
        let consent: 'approved' | 'allowed' | 'denied' | 'failed'
        let approvedToolGrants: readonly string[] = []
        if (!scope) {
            consent = 'approved'
        } else if (this.isPeriodicSync) {
            const answer = await this.askForSyncConsent(sanitizedName, candidate, scope, isCurrent)
            if (!answer) {
                this.features.logging.info(
                    `MCP Registry: Another consent prompt is open; asking about '${unsanitizedName}' version ${registryServer.version} at the next sync`
                )
                return false
            }
            consent = answer.outcome
            approvedToolGrants = answer.toolGrants
        } else {
            const answer = await this.askForServerConsent(sanitizedName, candidate, scope, { isCurrent })
            consent = answer.outcome
            approvedToolGrants = answer.toolGrants
        }
        if (consent === 'denied' || consent === 'failed') {
            // An unanswered sync prompt counts as a denial for the session, so the next sync does not open a second
            // prompt for the same version. A late Allow to that prompt approves the version for the session, until
            // close() clears the session approvals or removeServer clears those of the server, so a later sync before
            // then installs it and records its approval.
            this.features.logging.info(
                `MCP Registry: Kept server '${unsanitizedName}' at its approved configuration; version ${registryServer.version} from the registry was not allowed`
            )
            return false
        }
        // The user can save, remove, turn off or reinstall the server while the prompt is open. Replace only the
        // server that the prompt asked about.
        if (!isCurrent()) {
            this.features.logging.info(
                `MCP Registry: Server '${unsanitizedName}' changed or was turned off during its consent check; not reinstalling it`
            )
            return false
        }

        // Read the tool enable/disable state and the "always allow" tools now, after the prompt, so a permission
        // the user changed while the prompt was open is preserved rather than reverted. The enable state lives in
        // which @server and @server/tool entries are listed, so resetting them to the whole server would silently
        // re-enable a tool the user had turned off.
        const preservedServerTools = this.agentConfig.tools.filter(
            tool => tool === serverPrefix || tool.startsWith(`${serverPrefix}/`)
        )
        const preservedAllowedTools = this.agentConfig.allowedTools.filter(
            tool => tool === serverPrefix || tool.startsWith(`${serverPrefix}/`)
        )

        this.features.logging.info(
            `MCP Registry: Reinstalling server '${unsanitizedName}' with version ${registryServer.version}`
        )
        await this.removeServer(sanitizedName)

        // removeServer also removes the approvals of the server, those of this session too. Approve the new
        // configuration, which the user approved before, allowed earlier in this session or allowed now, for this
        // session and record it in the approval store, so that the server starts without a second prompt. A failed
        // write of the approval store is only logged; the approval for this session still applies to a start with this
        // configuration and these tool grants.
        if (scope) {
            this.rememberConsentAnswer(
                this.getConsentDenyKey(sanitizedName, scope.configPath, candidate, approvedToolGrants),
                true
            )
            await recordApproval(
                this.features.workspace,
                this.features.logging,
                sanitizedName,
                candidate,
                scope.configPath,
                approvedToolGrants
            )
        }
        // Restore the user's own environment, headers, enabled tools and "always allow" tools onto the reinstalled
        // server, so a version bump does not drop the server's credentials or reset its tool permissions.
        await this.addRegistryServer(
            unsanitizedName,
            newConfig,
            configPath,
            additionalHeaders,
            additionalEnv,
            preservedAllowedTools,
            preservedServerTools
        )
        return true
    }
}
