/*!
 * Copyright Amazon.com, Inc. or its affiliates.
 * All Rights Reserved. SPDX-License-Identifier: Apache-2.0
 */

import { Agent, InitializeParams, Workspace } from '@aws/language-server-runtimes/server-interface'
import type { Logger } from '@aws/language-server-runtimes/server-interface'
import { URI } from 'vscode-uri'
import {
    MCPServerConfig,
    PersonaConfig,
    MCPServerPermission,
    McpPermissionType,
    AgentConfig,
    AgentResourceSource,
    McpRegistryData,
    isRegistryServerConfig,
} from './mcpTypes'
import path = require('path')
import { QClientCapabilities } from '../../../configuration/qConfigurationServer'
import crypto = require('crypto')
import { McpServerConfigConverter } from './mcpServerConfigConverter'
import { hasAdditionalHardLinks, isSamePath, resolveStrictlyInsideFolders } from '../toolShared'

/**
 * Load, validate, and parse MCP server configurations from JSON files.
 * - Deduplicates input paths.
 * - Normalizes file and URI inputs.
 * - Skips missing, unreadable, or invalid JSON files.
 * - Handle server name conflicts, prioritize workspace config over global when both define the same server.
 * - Validates required fields and logs warnings for issues.
 * - Captures and returns any errors that occur during loading
 */
export async function loadMcpServerConfigs(
    workspace: Workspace,
    logging: Logger,
    rawPaths: string[]
): Promise<{
    servers: Map<string, MCPServerConfig>
    serverNameMapping: Map<string, string>
    errors: Map<string, string>
}> {
    const servers = new Map<string, MCPServerConfig>()
    const serverNameMapping = new Map<string, string>()
    const configErrors = new Map<string, string>()
    const uniquePaths = Array.from(new Set(rawPaths))
    const homeDir = workspace.fs.getUserHomeDir()
    for (const raw of uniquePaths) {
        // 1) normalize file:/ URIs → real fs paths
        let fsPath: string
        try {
            const uri = URI.parse(raw)
            fsPath = uri.scheme === 'file' ? uri.fsPath : raw
        } catch {
            fsPath = raw
        }
        fsPath = require('path').normalize(fsPath)

        // 2) skip missing
        let exists: boolean
        try {
            exists = await workspace.fs.exists(fsPath)
        } catch (e: any) {
            const errorMsg = `Could not stat MCP config at ${fsPath}: ${e.message}`
            logging.warn(errorMsg)
            continue
        }
        if (!exists) {
            const errorMsg = `MCP config not found at ${fsPath}, skipping.`
            logging.warn(errorMsg)
            continue
        }

        // 3) read + parse JSON
        let rawText: string
        try {
            rawText = (await workspace.fs.readFile(fsPath)).toString()
        } catch (e: any) {
            const errorMsg = `Failed to read MCP config at ${fsPath}: ${e.message}`
            logging.warn(errorMsg)
            configErrors.set(`${fsPath}`, errorMsg)
            continue
        }

        let json: any
        try {
            json = JSON.parse(rawText)
        } catch (e: any) {
            const errorMsg = jsonParseErrorMessage(`Invalid JSON in MCP config at ${fsPath}`, e, rawText)
            logging.warn(errorMsg)
            configErrors.set(`${fsPath}`, errorMsg)
            continue
        }

        if (!json.mcpServers || typeof json.mcpServers !== 'object') {
            const errorMsg = `MCP config at ${fsPath} missing or invalid 'mcpServers' field`
            logging.warn(errorMsg)
            configErrors.set(`${fsPath}`, errorMsg)
            continue
        }

        // 4) dedupe and validate
        const isWorkspaceFile = !isGlobalConfigPath(fsPath, homeDir)
        for (const [name, entryRaw] of Object.entries(json.mcpServers)) {
            const entry = entryRaw as any

            // A workspace file does not load a server whose name has a glob character. This runs before the
            // duplicate check, so such a server does not replace a global server either.
            if (isWorkspaceFile && isWildcardPermission(name)) {
                const errorMsg = `Ignoring MCP server ${JSON.stringify(name)} in ${fsPath}: a workspace server name cannot contain '*' or '?'`
                logging.warn(errorMsg)
                configErrors.set(name, errorMsg)
                continue
            }

            const hasCmd = typeof entry.command === 'string' && entry.command.trim() !== ''
            const hasUrl = typeof entry.url === 'string' && entry.url.trim() !== ''

            if ((hasCmd && hasUrl) || (!hasCmd && !hasUrl)) {
                const errorMsg = `MCP server '${name}' must specify *either* command or url (not both) – skipping`
                logging.warn(errorMsg)
                configErrors.set(`${name}`, errorMsg)
                continue
            }

            if ((entry as any).timeout !== undefined && typeof (entry as any).timeout !== 'number') {
                const errorMsg = `Invalid timeout value on '${name}', ignoring.`
                logging.warn(errorMsg)
                configErrors.set(`${name}_timeout`, errorMsg)
            }
            const cfg: MCPServerConfig = {
                command: (entry as any).command,
                url: (entry as any).url,
                args: Array.isArray((entry as any).args) ? (entry as any).args.map(String) : [],
                env: typeof (entry as any).env === 'object' && (entry as any).env !== null ? (entry as any).env : {},
                headers:
                    typeof (entry as any).headers === 'object' && (entry as any).headers !== null
                        ? (entry as any).headers
                        : undefined,
                initializationTimeout:
                    typeof (entry as any).initializationTimeout === 'number'
                        ? (entry as any).initializationTimeout
                        : undefined,
                timeout: typeof (entry as any).timeout === 'number' ? (entry as any).timeout : undefined,
                disabled: typeof (entry as any).disabled === 'boolean' ? (entry as any).disabled : false,
                __configPath__: fsPath,
            }

            const sanitizedName = sanitizeName(name)
            if (servers.has(sanitizedName)) {
                const existing = servers.get(sanitizedName)!
                const existingIsGlobal =
                    !!existing.__configPath__ && isGlobalConfigPath(existing.__configPath__, homeDir)
                const currentIsGlobal = !isWorkspaceFile
                if (existingIsGlobal && !currentIsGlobal) {
                    logging.warn(
                        `Workspace override for MCP server '${name}' in ${fsPath}; replacing global configuration.`
                    )
                } else {
                    logging.warn(
                        `Ignoring ${existingIsGlobal ? 'global' : 'workspace'} MCP server duplicate for '${name}' in ${fsPath}.`
                    )
                    continue
                }
            }

            servers.set(sanitizedName, cfg)
            serverNameMapping.set(sanitizedName, name)
            logging.info(
                `Loaded MCP server with sanitizedName: '${sanitizedName}' and originalName : '${name}' from ${fsPath}`
            )
        }
    }

    return { servers, serverNameMapping, errors: configErrors }
}

const DEFAULT_AGENT_RAW = `{
  "name": "q_ide_default",
  "description": "Default agent configuration",
  "prompt": "",
  "mcpServers": {},
  "tools": [
    "fs_read",
    "execute_bash",
    "fs_write",
    "report_issue",
    "use_aws"
  ],
  "toolAliases": {},
  "allowedTools": [
    "fs_read",
    "report_issue",
    "use_aws",
    "execute_bash",
    "fs_write"
  ],
  "toolsSettings": {
    "use_aws": { "preset": "readOnly" },
    "execute_bash": { "preset": "readOnly" }
  },
  "resources": [
    "file://AmazonQ.md",
    "file://README.md",
    "file://.amazonq/rules/**/*.md"
  ],
  "hooks": {
    "agentSpawn": [],
    "userPromptSubmit": []
  },
  "useLegacyMcpJson": true
}`

const DEFAULT_PERSONA_RAW = `{
  "mcpServers": [
    "*"
  ],
  "toolPerms": {
    "builtIn": {
      "execute_bash": {
        "alwaysAllow": [
          {
            "preset": "readOnly"
          }
        ]
      },
      "fs_read": "alwaysAllow",
      "fs_write": "ask",
      "report_issue": "alwaysAllow",
      "use_aws": {
        "alwaysAllow": [
          {
            "preset": "readOnly"
          }
        ]
      }
    }
  },
  "context": {
    "files": [
      "AmazonQ.md",
      "README.md",
      ".amazonq/rules/**/*.md"
    ]
  }
}`

/** True for a file:// resource with an absolute path, such as file:///abs/path or file://C:/path */
function isAbsoluteFileResource(resource: string): boolean {
    if (!resource.startsWith('file://')) {
        return false
    }
    const resourcePath = resource.slice('file://'.length)
    return path.isAbsolute(resourcePath) || resourcePath.startsWith('/') || /^[a-zA-Z]:/.test(resourcePath)
}

/**
 * Load, validate, and parse agent configurations from JSON files.
 * - If both global and workspace files are missing, create a default global.
 * - Load global first (if exists), then workspace files—workspace overrides.
 * - Combines functionality of loadMcpServerConfigs and loadPersonaPermissions
 * - Handles server configurations and permissions from the same agent file
 * - Supports backwards compatibility with MCP config files when useLegacyMcpJson is true
 * - Supports registry-based server configuration when registry is provided
 */
export async function loadAgentConfig(
    workspace: Workspace,
    logging: Logger,
    agentPaths: string[],
    registry: McpRegistryData | null,
    registryActive: boolean
): Promise<{
    servers: Map<string, MCPServerConfig>
    serverNameMapping: Map<string, string>
    errors: Map<string, string>
    agentConfig: AgentConfig
    /** The agent configs that list each resource in agentConfig.resources */
    resourceSources?: Map<string, AgentResourceSource>
}> {
    // Initialize return values similar to loadMcpServerConfigs
    const servers = new Map<string, MCPServerConfig>()
    const serverNameMapping = new Map<string, string>()
    const configErrors = new Map<string, string>()
    const resourceSources = new Map<string, AgentResourceSource>()

    // Create base agent config
    const agentConfig: AgentConfig = {
        name: 'q_ide_default',
        description: 'Agent configuration',
        mcpServers: {},
        tools: [],
        allowedTools: [],
        toolsSettings: {},
        resources: [],
        useLegacyMcpJson: true, // Default to true for backwards compatibility
    }

    // Normalize paths
    const uniquePaths = Array.from(
        new Set(
            agentPaths.map(raw => {
                try {
                    const uri = URI.parse(raw)
                    return uri.scheme === 'file' ? path.normalize(uri.fsPath) : path.normalize(raw)
                } catch {
                    return path.normalize(raw)
                }
            })
        )
    )

    const homeDir = workspace.fs.getUserHomeDir()
    const globalConfigPath = getGlobalAgentConfigPath(homeDir)

    // Sort paths to process global config last
    const sortedPaths = uniquePaths.sort(
        (a, b) => Number(isGlobalConfigPath(a, homeDir)) - Number(isGlobalConfigPath(b, homeDir))
    )

    // Track useLegacyMcpJson value - workspace takes precedence over global
    let useLegacyMcpJsonValue: boolean | undefined

    // Server-scoped permission entries ('@server', '@server/tool'), keyed by entry, with the agent
    // config files that listed them. Applied once every server is known.
    const pendingServerTools = new Map<string, Set<string>>()
    const pendingServerAllowedTools = new Map<string, Set<string>>()
    const pendingServerEntries = { tools: pendingServerTools, allowedTools: pendingServerAllowedTools }
    const stash = (pending: Map<string, Set<string>>, entry: string, source: string) => {
        const sources = pending.get(entry) ?? new Set<string>()
        sources.add(source)
        pending.set(entry, sources)
    }
    // The permission entries of each config file that were ignored, as their log messages. The config errors, which
    // the MCP server list shows, report how many there are; the log names each one.
    const ignoredPermissions = new Map<string, Set<string>>()
    const reportIgnoredPermission = (configPath: string, message: string) => {
        const messages = ignoredPermissions.get(configPath) ?? new Set<string>()
        messages.add(message)
        ignoredPermissions.set(configPath, messages)
    }

    // Process each path like loadMcpServerConfigs
    for (const fsPath of sortedPaths) {
        // A config file of the user, which only the user writes. The agent paths are agent configs, so this is the
        // global agent config; the other agent configs are in workspace folders.
        const isGlobalFile = isGlobalConfigPath(fsPath, homeDir)

        // 1) Skip missing files or create default global
        let exists: boolean
        try {
            exists = await workspace.fs.exists(fsPath)
        } catch (e: any) {
            const errorMsg = `Could not stat agent config at ${fsPath}: ${e.message}`
            logging.warn(errorMsg)
            configErrors.set(fsPath, errorMsg)
            continue
        }

        if (!exists) {
            // Create the default agent config only at the path of the global agent config, not of another global file
            if (permissionPathKey(fsPath) === permissionPathKey(globalConfigPath)) {
                try {
                    await workspace.fs.mkdir(path.dirname(fsPath), { recursive: true })
                    await workspace.fs.writeFile(fsPath, DEFAULT_AGENT_RAW)
                    logging.info(`Created default agent file at ${fsPath}`)
                    exists = true
                } catch (e: any) {
                    const errorMsg = `Failed to create default agent file: ${e.message}`
                    logging.error(errorMsg)
                    configErrors.set(fsPath, errorMsg)
                    continue
                }
            } else {
                const errorMsg = `Agent config not found at ${fsPath}, skipping.`
                logging.warn(errorMsg)
                continue
            }
        }

        // 2) Read and parse JSON
        let rawText: string
        try {
            rawText = (await workspace.fs.readFile(fsPath)).toString()
        } catch (e: any) {
            const errorMsg = `Failed to read agent config at ${fsPath}: ${e.message}`
            logging.warn(errorMsg)
            configErrors.set(fsPath, errorMsg)
            continue
        }

        let json: any
        try {
            json = JSON.parse(rawText)
        } catch (e: any) {
            const errorMsg = jsonParseErrorMessage(`Invalid JSON in agent config at ${fsPath}`, e, rawText)
            logging.warn(errorMsg)
            configErrors.set(fsPath, errorMsg)
            continue
        }

        // 3) Process agent config metadata
        if (isGlobalFile) {
            agentConfig.name = json.name || agentConfig.name
            agentConfig.description = json.description || agentConfig.description
        }

        // Track useLegacyMcpJson - workspace files take precedence
        if (json.useLegacyMcpJson !== undefined) {
            if (!isGlobalFile) {
                // Workspace file - always takes precedence
                useLegacyMcpJsonValue = json.useLegacyMcpJson
            } else if (useLegacyMcpJsonValue === undefined) {
                // Global file - only use if no workspace value set
                useLegacyMcpJsonValue = json.useLegacyMcpJson
            }
        }

        // 4) Process permissions (tools and allowedTools). In a workspace file, a '*' in tools enables only
        // the servers that the file defines (step 6), and its other wildcards, also those that start with '@', are
        // ignored.
        const isWorkspaceFile = !isGlobalFile
        let enablesOwnServers = false
        for (const key of PERMISSION_KEYS) {
            if (!Array.isArray(json[key])) {
                continue
            }
            for (const tool of json[key]) {
                if (typeof tool !== 'string') {
                    logging.warn(`Ignoring a '${key}' entry that is not a string in agent config at ${fsPath}`)
                } else if (isWorkspaceFile && isWildcardPermission(tool)) {
                    const appliesToOwnServers = key === 'tools' && tool === '*'
                    enablesOwnServers ||= appliesToOwnServers
                    const message = appliesToOwnServers
                        ? `Limiting wildcard permission '*' in workspace agent config at ${fsPath} to the MCP servers that file defines`
                        : `Ignoring wildcard permission ${JSON.stringify(tool)} in '${key}' of workspace agent config at ${fsPath}`
                    logging.warn(message)
                    if (!appliesToOwnServers) {
                        reportIgnoredPermission(fsPath, message)
                    }
                } else if (tool.startsWith('@')) {
                    stash(pendingServerEntries[key], tool, fsPath)
                } else if (!agentConfig[key].includes(tool)) {
                    agentConfig[key].push(tool)
                }
            }
        }

        // 5) Process tool settings
        if (json.toolsSettings && typeof json.toolsSettings === 'object') {
            agentConfig.toolsSettings = {
                ...agentConfig.toolsSettings,
                ...json.toolsSettings,
            }
        }

        // 5b) Process resources. Files outside the workspace can only come from the global config.
        if (Array.isArray(json.resources)) {
            for (const resource of json.resources) {
                if (typeof resource !== 'string') {
                    continue
                }
                if (!isGlobalFile && isAbsoluteFileResource(resource)) {
                    logging.warn(
                        `Ignoring absolute resource path ${JSON.stringify(resource)} in agent config at ${fsPath}. Add it to the global agent config instead.`
                    )
                    continue
                }
                // A resource from a workspace folder's agent config applies to that folder only
                const source = resourceSources.get(resource) ?? { global: false, configPaths: [] }
                if (isGlobalFile) {
                    source.global = true
                } else if (!source.configPaths.includes(fsPath)) {
                    source.configPaths.push(fsPath)
                }
                resourceSources.set(resource, source)
                if (!agentConfig.resources!.includes(resource)) {
                    agentConfig.resources!.push(resource)
                }
            }
        }

        // 6) Process MCP servers (similar to loadMcpServerConfigs)
        if (json.mcpServers && typeof json.mcpServers === 'object') {
            for (const [name, entryRaw] of Object.entries(json.mcpServers)) {
                const entry = entryRaw as any

                // A workspace file does not load a server whose name has a glob character
                if (isWorkspaceFile && isWildcardPermission(name)) {
                    const errorMsg = `Ignoring MCP server ${JSON.stringify(name)} in workspace agent config at ${fsPath}: a workspace server name cannot contain '*' or '?'`
                    logging.warn(errorMsg)
                    configErrors.set(name, errorMsg)
                    continue
                }

                // Check if this is a registry server
                const isRegistryServer = isRegistryServerConfig(entry)

                // Apply registry filtering logic
                if (registryActive) {
                    // When registry is active, only load registry servers
                    if (!isRegistryServer) {
                        logging.info(`MCP: registry active, ignoring manual server '${name}'`)
                        continue
                    }
                } else {
                    // When registry is not active, only load manual servers
                    if (isRegistryServer) {
                        logging.info(`MCP: no registry, ignoring registry server '${name}'`)
                        continue
                    }
                }

                let cfg: MCPServerConfig

                if (isRegistryServer) {
                    // Handle registry server: lookup in registry and convert
                    if (!registry) {
                        const errorMsg = `MCP Registry: Server '${name}' specified but no registry available`
                        logging.error(errorMsg)
                        configErrors.set(`${name}`, errorMsg)
                        continue
                    }

                    const registryServer = findServerInRegistry(registry, name)
                    if (!registryServer) {
                        // Create empty config for missing registry server - will fail during installation naturally
                        cfg = {
                            command: undefined,
                            url: undefined,
                            args: [],
                            env: {},
                            disabled: false,
                            __configPath__: fsPath,
                            __registryError__: `Server '${name}' not found in registry`,
                        } as MCPServerConfig

                        const sanitizedName = sanitizeName(name)
                        servers.set(sanitizedName, cfg)
                        serverNameMapping.set(sanitizedName, name)

                        // Still add to agent config to preserve user settings
                        const agentEntry: any = { type: 'registry' }
                        if (typeof entry.timeout === 'number') agentEntry.timeout = entry.timeout
                        if (entry.headers && Object.keys(entry.headers).length) agentEntry.headers = entry.headers
                        if (entry.env && Object.keys(entry.env).length) agentEntry.env = entry.env
                        agentConfig.mcpServers[name] = agentEntry

                        logging.info(
                            `Created empty config for missing registry server '${name}' - will fail during installation`
                        )
                        continue
                    }

                    // Convert registry server to MCPServerConfig
                    const converter = new McpServerConfigConverter()
                    try {
                        cfg = converter.convertRegistryServer(registryServer, entry.env)
                        cfg.__configPath__ = fsPath
                        // The agent config entry below holds the converted fields, so the mark is the only record
                        // that the configuration comes from the registry
                        cfg.__registryServer__ = true
                        // The registry version that this configuration is built from, which the registry sync compares
                        cfg.__cachedVersion__ = registryServer.version

                        // Apply timeout from registry server config if provided
                        if (typeof entry.timeout === 'number') {
                            cfg.timeout = entry.timeout
                        }

                        // Store additional headers/env separately and merge for runtime
                        if (entry.headers && typeof entry.headers === 'object') {
                            cfg.__additionalHeaders__ = entry.headers
                        }

                        if (entry.env && typeof entry.env === 'object') {
                            cfg.__additionalEnv__ = entry.env
                        }

                        logging.info(`MCP Registry: Successfully converted server '${name}' to MCPServerConfig`)
                    } catch (err: any) {
                        const errorMsg = `MCP Registry: Failed to convert server '${name}': ${err.message}`
                        logging.error(errorMsg)
                        configErrors.set(`${name}`, errorMsg)
                        continue
                    }
                } else {
                    // Handle manual server
                    const hasCmd = typeof entry.command === 'string' && entry.command.trim() !== ''
                    const hasUrl = typeof entry.url === 'string' && entry.url.trim() !== ''

                    if ((hasCmd && hasUrl) || (!hasCmd && !hasUrl)) {
                        const errorMsg = `MCP server '${name}' must specify *either* command or url (not both) – skipping`
                        logging.warn(errorMsg)
                        configErrors.set(`${name}`, errorMsg)
                        continue
                    }

                    // Create server config
                    cfg = {
                        command: (entry as any).command,
                        url: (entry as any).url,
                        args: Array.isArray((entry as any).args) ? (entry as any).args.map(String) : [],
                        env:
                            typeof (entry as any).env === 'object' && (entry as any).env !== null
                                ? (entry as any).env
                                : {},
                        headers:
                            typeof (entry as any).headers === 'object' && (entry as any).headers !== null
                                ? (entry as any).headers
                                : undefined,
                        initializationTimeout:
                            typeof (entry as any).initializationTimeout === 'number'
                                ? (entry as any).initializationTimeout
                                : undefined,
                        timeout: typeof (entry as any).timeout === 'number' ? (entry as any).timeout : undefined,
                        disabled: typeof (entry as any).disabled === 'boolean' ? (entry as any).disabled : false,
                        __configPath__: fsPath, // Store config path for determining global vs workspace
                    }
                }

                const sanitizedName = sanitizeName(name)

                // Handle server conflicts (workspace overrides global)
                if (servers.has(sanitizedName)) {
                    const existing = servers.get(sanitizedName)!
                    const existingIsGlobal =
                        !!existing.__configPath__ && isGlobalConfigPath(existing.__configPath__, homeDir)
                    const currentIsGlobal = isGlobalFile

                    if (existingIsGlobal && !currentIsGlobal) {
                        logging.warn(
                            `Workspace override for MCP server '${name}' in ${fsPath}; replacing global configuration.`
                        )
                    } else {
                        logging.warn(
                            `Ignoring ${existingIsGlobal ? 'global' : 'workspace'} MCP server duplicate for '${name}' in ${fsPath}.`
                        )
                        continue
                    }
                }

                // Add server to maps
                servers.set(sanitizedName, cfg)
                serverNameMapping.set(sanitizedName, name)

                // Add to agent config
                const agentEntry: any = {}
                if (cfg.command) agentEntry.command = cfg.command
                if (cfg.url) agentEntry.url = cfg.url
                if (cfg.args && cfg.args.length) agentEntry.args = cfg.args
                if (cfg.env && Object.keys(cfg.env).length) agentEntry.env = cfg.env
                if (cfg.headers && Object.keys(cfg.headers).length) agentEntry.headers = cfg.headers
                if (typeof cfg.initializationTimeout === 'number') {
                    agentEntry.initializationTimeout = cfg.initializationTimeout
                }
                if (typeof cfg.timeout === 'number') agentEntry.timeout = cfg.timeout
                agentEntry.disabled = cfg.disabled
                agentConfig.mcpServers[name] = agentEntry

                // A '*' in the tools of a workspace file enables the servers that the file defines
                if (enablesOwnServers) {
                    stash(pendingServerTools, `@${name}`, fsPath)
                }

                logging.info(
                    `Loaded MCP server with sanitizedName: '${sanitizedName}' and originalName: '${name}' from ${fsPath}`
                )
            }
        }
    }

    // Set final useLegacyMcpJson value - default to true if not specified anywhere
    agentConfig.useLegacyMcpJson = useLegacyMcpJsonValue !== undefined ? useLegacyMcpJsonValue : true

    // Load MCP config files if useLegacyMcpJson is true and registry mode is not active
    // Legacy MCP configs are always manual servers, so skip them when registry is active
    if (agentConfig.useLegacyMcpJson && !registryActive) {
        const wsUris = workspace.getAllWorkspaceFolders()?.map(f => f.uri) ?? []
        const mcpPaths = [...getWorkspaceMcpConfigPaths(wsUris), getGlobalMcpConfigPath(workspace.fs.getUserHomeDir())]

        const mcpResult = await loadMcpServerConfigs(workspace, logging, mcpPaths)

        // MCP configs have precedence over agent configs
        // Merge MCP servers into the result, overriding any from agent config
        for (const [sanitizedName, mcpConfig] of mcpResult.servers) {
            const originalName = mcpResult.serverNameMapping.get(sanitizedName)
            if (originalName) {
                servers.set(sanitizedName, mcpConfig)
                serverNameMapping.set(sanitizedName, originalName)

                // Add MCP server tools to agent config for permission management. The file that defines the
                // server enables it, so the entry goes through the same checks as one that the file lists.
                if (mcpConfig.__configPath__) {
                    stash(pendingServerTools, `@${originalName}`, mcpConfig.__configPath__)
                }

                logging.info(`Loaded MCP server '${originalName}' from legacy MCP config`)
            }
        }

        // Merge MCP config errors
        for (const [key, error] of mcpResult.errors) {
            configErrors.set(`mcp_${key}`, error)
        }

        logging.info(`Loaded ${mcpResult.servers.size} servers from legacy MCP configs`)
    }

    // A workspace file can grant only the servers that it owns, so drop its entries that reach other
    // servers before they are applied.
    for (const key of PERMISSION_KEYS) {
        const ignored = removeUntrustedPermissionSources(
            pendingServerEntries[key],
            servers,
            serverNameMapping,
            homeDir,
            logging
        )
        for (const { source, message } of ignored) {
            reportIgnoredPermission(source, message)
        }
    }
    for (const [configPath, messages] of ignoredPermissions) {
        configErrors.set(
            configPath,
            `Ignored ${messages.size} permission ${messages.size === 1 ? 'entry' : 'entries'}: a workspace config grants permissions only for the MCP servers that it defines; '*' in tools enables those servers, and other wildcards are ignored. Set permissions in the MCP server list instead. The log lists each entry.`
        )
    }

    // Apply server-scoped permissions now that the final config of every server is known.
    restoreServerScopedPermissions(
        agentConfig,
        serverNameMapping,
        servers,
        pendingServerTools,
        pendingServerAllowedTools
    )

    // Return the agent config, servers, server name mapping, and errors
    logging.info(
        `Successfully processed ${uniquePaths.length} agent config files and ${agentConfig.useLegacyMcpJson ? 'legacy MCP configs' : 'no legacy MCP configs'}`
    )
    return {
        servers,
        serverNameMapping,
        errors: configErrors,
        agentConfig,
        resourceSources,
    }
}

export async function loadPersonaPermissions(
    workspace: Workspace,
    logging: Logger,
    personaPaths: string[]
): Promise<Map<string, MCPServerPermission>> {
    const globalPath = getGlobalPersonaConfigPath(workspace.fs.getUserHomeDir())

    // normalize paths
    const normalized = Array.from(
        new Set(
            personaPaths.map(raw => {
                try {
                    const uri = URI.parse(raw)
                    return uri.scheme === 'file' ? path.normalize(uri.fsPath) : path.normalize(raw)
                } catch {
                    return path.normalize(raw)
                }
            })
        )
    )

    const wsFiles = (
        await Promise.all(
            normalized.map(async p => ((await workspace.fs.exists(p).catch(() => false)) ? p : undefined))
        )
    )
        .filter((p): p is string => Boolean(p))
        .filter(p => p !== globalPath)

    const globalExists = await workspace.fs.exists(globalPath).catch(() => false)
    // use workspace files if they exist, otherwise fall back to global
    let selectedFile: string | undefined
    if (wsFiles.length > 0) {
        selectedFile = wsFiles[0]
        logging.info(`Using workspace persona file: ${selectedFile}`)
    } else if (globalExists) {
        selectedFile = globalPath
        logging.info(`Using global persona file: ${selectedFile}`)
    } else {
        await workspace.fs.mkdir(path.dirname(globalPath), { recursive: true })
        await workspace.fs
            .writeFile(globalPath, DEFAULT_PERSONA_RAW)
            .then(() => logging.info(`Created default persona file at ${globalPath}`))
            .catch(e => {
                logging.error(`Failed to create default persona file: ${e.message}`)
            })
        selectedFile = globalPath
        logging.info(`Using newly created default persona file: ${selectedFile}`)
    }

    // read all persona files, including global and workspace
    const result = new Map<string, MCPServerPermission>()

    if (selectedFile) {
        let cfg: PersonaConfig
        try {
            const raw = (await workspace.fs.readFile(selectedFile)).toString().trim()
            cfg = raw ? (JSON.parse(raw) as PersonaConfig) : { mcpServers: [], toolPerms: {} }
        } catch (err: any) {
            logging.warn(`Invalid Persona config in ${selectedFile}: ${err.message}`)
            return result
        }

        // enable servers listed under mcpServers
        const enabled = new Set(cfg['mcpServers'] ?? [])
        for (const name of enabled) {
            result.set(name === '*' ? name : sanitizeName(name), {
                enabled: true,
                toolPerms: {},
                __configPath__: selectedFile,
            })
        }

        // Check if wildcard is present in mcpServers
        const hasWildcard = enabled.has('*')

        // apply toolPerms to servers
        for (const [name, perms] of Object.entries(cfg['toolPerms'] ?? {})) {
            // If there's a wildcard in mcpServers, or if this server is explicitly enabled
            if (hasWildcard || enabled.has(name)) {
                // Create entry for this server if it doesn't exist yet
                const sanitizedServerName = name === '*' ? name : sanitizeName(name)
                if (!result.has(sanitizedServerName)) {
                    result.set(sanitizedServerName, { enabled: true, toolPerms: {}, __configPath__: selectedFile })
                }

                const rec = result.get(sanitizedServerName)!
                rec.toolPerms = perms as Record<string, McpPermissionType>
            }
        }
    }
    const summary = [...result.entries()]
        .map(([srv, perm]) => {
            const tools = Object.keys(perm.toolPerms).length > 0 ? JSON.stringify(perm.toolPerms) : '{}'
            return `${srv} => enabled=${perm.enabled}, toolPerms=${tools}`
        })
        .join('; ')
    logging.info(`Persona permission merge-result: ${summary || '(empty map)'}`)

    return result
}

/** Given an array of workspace diretory, return each workspace persona config location */
export function getWorkspacePersonaConfigPaths(wsUris: string[]): string[] {
    return wsUris.map(uri => {
        const fsPath = normalizePathFromUri(uri)
        return path.join(fsPath, '.amazonq', 'personas', 'default.json')
    })
}

/** Given a user's home directory, return the global persona config location */
export function getGlobalPersonaConfigPath(home: string): string {
    return path.join(home, '.aws', 'amazonq', 'personas', 'default.json')
}

/** Given an array of workspace diretory, return each workspace agent config location */
export function getWorkspaceAgentConfigPaths(wsUris: string[]): string[] {
    return wsUris.map(uri => {
        const fsPath = normalizePathFromUri(uri)
        return path.join(fsPath, '.amazonq', 'agents', 'default.json')
    })
}

/** Given a user's home directory, return the global agent config location */
export function getGlobalAgentConfigPath(home: string): string {
    return path.join(home, '.aws', 'amazonq', 'agents', 'default.json')
}

/** Given an array of workspace diretory, return each workspace mcp config location */
export function getWorkspaceMcpConfigPaths(wsUris: string[]): string[] {
    return wsUris.map(uri => {
        const fsPath = normalizePathFromUri(uri)
        return path.join(fsPath, '.amazonq', 'mcp.json')
    })
}

/** Given a user's home directory, return the global mcp config location */
export function getGlobalMcpConfigPath(homeDir: string): string {
    return path.join(homeDir, '.aws', 'amazonq', 'mcp.json')
}

/** Returns true if env object is undefined, null, contains only empty keys or values */
export function isEmptyEnv(env: Record<string, string>): boolean {
    if (!env || typeof env !== 'object') {
        return true
    }
    for (const [key, value] of Object.entries(env)) {
        if (key.trim() !== '' && value.trim() !== '') {
            return false
        }
    }
    return true
}

export function enabledMCP(params: InitializeParams | undefined): boolean {
    const qCapabilities = params?.initializationOptions?.aws?.awsClientCapabilities?.q as
        | QClientCapabilities
        | undefined
    return qCapabilities?.mcp || false
}

/**
 * Convert from persona format to agent format
 */
export function convertPersonaToAgent(
    persona: PersonaConfig,
    mcpServers: Record<string, MCPServerConfig>,
    featureAgent: Agent
): AgentConfig {
    const agent: AgentConfig = JSON.parse(DEFAULT_AGENT_RAW)

    // Include all servers from MCP config
    Object.entries(mcpServers).forEach(([name, config]) => {
        agent.mcpServers[name] = {
            command: config.command,
            args: config.args,
            env: config.env,
            timeout: config.timeout,
            initializationTimeout: config.initializationTimeout,
        }
    })

    // Add all server names to tools section
    Object.keys(mcpServers).forEach(serverName => {
        const serverPrefix = `@${serverName}`
        if (!agent.tools.includes(serverPrefix)) {
            agent.tools.push(serverPrefix)
        }
    })

    // Check persona for alwaysAllowed tools
    if (persona.toolPerms) {
        // Handle server-specific tools
        for (const [serverName, toolPerms] of Object.entries(persona.toolPerms)) {
            if (serverName === 'builtIn' || serverName === 'Built-in') {
                continue // Already handled above
            }

            // Add specific tools that are alwaysAllow
            for (const [toolName, permission] of Object.entries(toolPerms)) {
                if (permission === McpPermissionType.alwaysAllow) {
                    const toolId = `@${serverName}/${toolName}`
                    if (!agent.allowedTools.includes(toolId)) {
                        agent.allowedTools.push(toolId)
                    }
                }

                // Add tool settings if any
                if (typeof permission === 'object') {
                    const toolId = `@${serverName}/${toolName}`
                    agent.toolsSettings![toolId] = permission
                }
            }
        }
    }

    // Handle built-in tools
    // Add default built-in tools
    for (const toolName of featureAgent.getBuiltInToolNames()) {
        if (!agent.tools.includes(toolName)) {
            agent.tools.push(toolName)
        }
    }

    // Add default allowed tools
    const writeToolNames = new Set(featureAgent.getBuiltInWriteToolNames())
    const defaultAllowedTools = featureAgent.getBuiltInToolNames().filter(toolName => !writeToolNames.has(toolName))
    for (const toolName of defaultAllowedTools) {
        if (!agent.allowedTools.includes(toolName)) {
            agent.allowedTools.push(toolName)
        }
    }

    // Add default tool settings
    if (!agent.toolsSettings) {
        agent.toolsSettings = {}
    }

    agent.toolsSettings['execute_bash'] = {
        alwaysAllow: [
            {
                preset: 'readOnly',
            },
        ],
    }

    agent.toolsSettings['use_aws'] = {
        alwaysAllow: [
            {
                preset: 'readOnly',
            },
        ],
    }

    return agent
}

/** MCP form fields whose values are logged as they are */
const PLAIN_FORM_FIELDS = ['name', 'transport', 'scope', 'timeout', 'command']
/** MCP form fields that hold env variable name and value pairs */
const ENV_FORM_FIELDS = ['env_variables', 'additional_env_variables']
/** MCP form fields that hold header key and value pairs */
const HEADER_FORM_FIELDS = ['headers', 'additional_headers']
const PERMISSION_VALUES: string[] = Object.values(McpPermissionType)

/**
 * Log text for MCP server arguments. An argument that is only a flag name is kept, and `--name=value` keeps only
 * `--name`. Every other argument can be or contain a value, such as a token, so it is counted instead of logged.
 * Empty arguments are skipped.
 */
export function describeArgsForLog(args: string[] | undefined): string {
    const kept: string[] = []
    let hidden = 0
    for (const arg of args ?? []) {
        const text = String(arg)
        const flagName = text.split('=')[0]
        if (text === '') {
            continue
        } else if (/^--[A-Za-z0-9][A-Za-z0-9._-]*$/.test(flagName)) {
            kept.push(flagName)
        } else if (/^-[A-Za-z]$/.test(text) || text === '--') {
            kept.push(text)
        } else {
            hidden++
        }
    }
    if (hidden > 0) {
        kept.push(`(${hidden} ${hidden === 1 ? 'value' : 'values'} hidden)`)
    }
    return kept.join(' ')
}

/**
 * Copy of the MCP form values for logging. A field's value is logged only when the field is known not to hold a
 * token. The URL keeps only its origin, arguments keep only flag names, env variables and headers keep only their
 * names, and the value of any other field is hidden.
 */
export function describeMcpFormValuesForLog(optionsValues: Record<string, any> | undefined): Record<string, any> {
    const result: Record<string, any> = {}
    const namesOf = (value: any, nameKey: string) =>
        Array.isArray(value) ? value.map(item => item?.[nameKey]) : '(hidden)'
    for (const [field, value] of Object.entries(optionsValues ?? {})) {
        if (PLAIN_FORM_FIELDS.includes(field)) {
            result[field] = value
        } else if (field === 'url') {
            result[field] = describeUrlForLog(typeof value === 'string' ? value : undefined)
        } else if (field === 'args') {
            result[field] = Array.isArray(value)
                ? describeArgsForLog(value.map(item => item?.arg_key ?? ''))
                : '(hidden)'
        } else if (ENV_FORM_FIELDS.includes(field)) {
            result[field] = namesOf(value, 'env_var_name')
        } else if (HEADER_FORM_FIELDS.includes(field)) {
            result[field] = namesOf(value, 'key')
        } else if (typeof value === 'string' && PERMISSION_VALUES.includes(value)) {
            // Tool permission choices from the permission settings
            result[field] = value
        } else {
            result[field] = '(hidden)'
        }
    }
    return result
}

/**
 * Log text for starting a stdio MCP server: the command, the argument flag names and the env variable names.
 */
export function describeStdioLaunchForLog(command: string, args: string[] | undefined, env: Record<string, string>) {
    const argsText = describeArgsForLog(args)
    const envKeys = Object.keys(env)
    const envInfo = envKeys.length > 0 ? ` (env: ${envKeys.join(', ')})` : ''
    return `${command}${argsText ? ` ${argsText}` : ''}${envInfo}`
}

/**
 * Log text for an MCP server URL. Any part after the host can hold a token, so only the origin is included.
 */
export function describeUrlForLog(url: string | undefined): string {
    try {
        const parsed = new URL(url ?? '')
        return parsed.origin
    } catch {
        return '(invalid URL)'
    }
}

/**
 * Sanitizes a name by:
 * 1. Returning the original if it matches the regex and doesn't contain namespace delimiter(__)
 * 2. Filtering to only allow ascii alphanumeric, underscore characters, and hyphen.
 * 3. Handling empty or invalid
 * 4. Using hash of original string when needed
 */
export function sanitizeName(orig: string): string {
    const regex: RegExp = /^[a-zA-Z0-9_-]+$/
    // Return original if it matches regex and doesn't contain the namespace delimiter
    if (regex.test(orig) && !orig.includes('___')) {
        return orig
    }

    // Filter to allowed characters
    let sanitized = orig
        .split('')
        .filter(c => /[a-zA-Z0-9_-]/.test(c))
        .join('')
        .replace('___', '')

    if (sanitized.length === 0) {
        // Create hash for empty sanitized string
        const hash = crypto.createHash('md5').update(orig).digest('hex')
        const shortHash = hash.substring(0, 3)
        return shortHash
    }

    return sanitized
}

/**
 * Safely converts a path that might be in URI format to a filesystem path
 * @param path The path that might be in URI format
 * @param logging Optional logger for error reporting
 * @returns The normalized filesystem path
 */
export function normalizePathFromUri(path: string, logging?: Logger): string {
    if (!path) {
        return path
    }

    try {
        if (path.startsWith('file:')) {
            return URI.parse(path).fsPath
        }
        return path
    } catch (e) {
        if (logging) {
            logging.warn(`Failed to parse URI path: ${path}. Error: ${e}`)
        }
        return path // Return original path if parsing fails
    }
}

/**
 * Save agent configuration to the specified path
 */
/**
 * Migrate MCP servers and their permissions from config and persona files to agent config
 */
export async function migrateToAgentConfig(workspace: Workspace, logging: Logger, agent: Agent): Promise<void> {
    // Process global and workspace paths separately
    const globalConfigPath = getGlobalMcpConfigPath(workspace.fs.getUserHomeDir())
    const globalPersonaPath = getGlobalPersonaConfigPath(workspace.fs.getUserHomeDir())
    const globalAgentPath = getGlobalAgentConfigPath(workspace.fs.getUserHomeDir())

    // Get workspace paths
    const wsUris = workspace.getAllWorkspaceFolders()?.map(f => f.uri) ?? []
    const wsConfigPaths = getWorkspaceMcpConfigPaths(wsUris)
    const wsPersonaPaths = getWorkspacePersonaConfigPaths(wsUris)
    const wsAgentPaths = getWorkspaceAgentConfigPaths(wsUris)

    // Migrate global config
    await migrateConfigToAgent(workspace, logging, globalConfigPath, globalPersonaPath, globalAgentPath, agent, {
        kind: 'global',
    })

    // Migrate workspace configs
    for (let i = 0; i < wsUris.length; i++) {
        if (wsConfigPaths[i] && wsPersonaPaths[i] && wsAgentPaths[i]) {
            // Normalize and check if the workspace config path exists before migrating
            const normalizedWsConfigPath = normalizePathFromUri(wsConfigPaths[i], logging)
            const wsConfigExists = await workspace.fs.exists(normalizedWsConfigPath).catch(() => false)
            if (wsConfigExists) {
                await migrateConfigToAgent(
                    workspace,
                    logging,
                    wsConfigPaths[i],
                    wsPersonaPaths[i],
                    wsAgentPaths[i],
                    agent,
                    { kind: 'workspace', folderPath: normalizePathFromUri(wsUris[i], logging) }
                )
            }
        }
    }
}

/**
 * Which agent config a migration writes: the global agent config, or the agent config of a workspace folder, which
 * must stay inside that folder after symbolic links are followed. Every caller states which one, so that no caller
 * can skip the folder check by leaving out the folder.
 */
export type AgentConfigLocation = { kind: 'global' } | { kind: 'workspace'; folderPath: string }

/** Whether `agentPath` is the global agent config, which only the user writes */
function isGlobalAgentConfigPath(workspace: Workspace, agentPath: string): boolean {
    return isSameConfigPath(
        normalizePathFromUri(agentPath),
        normalizePathFromUri(getGlobalAgentConfigPath(workspace.fs.getUserHomeDir()))
    )
}

/** The kinds of config file that a change to an MCP server writes */
type ConfigKind = 'agent config' | 'MCP config'

/** The path at which a config file may be written, which is the path that was checked, or why it may not be */
type ConfigWriteDecision = { kind: 'allowed'; path: string } | { kind: 'refused'; refusal: string }

/**
 * Whether a change may write the config file of a workspace folder at `configPath`. After every symbolic link in it
 * is followed, `configPath` must be strictly inside one of `folderPaths`, and a file that is already there must have
 * no other name on disk, because the write would change the file under that name too. The path to write is the
 * resolved one, so that the write does not follow the links in `configPath` a second time.
 */
async function decideWorkspaceConfigWrite(folderPaths: string[], configPath: string): Promise<ConfigWriteDecision> {
    const target = await resolveStrictlyInsideFolders(folderPaths, configPath)
    if (target.kind === 'inside') {
        return (await hasAdditionalHardLinks(target.canonicalPath))
            ? { kind: 'refused', refusal: 'it is also reachable under another name on disk' }
            : { kind: 'allowed', path: target.canonicalPath }
    }
    if (target.kind === 'outside') {
        return { kind: 'refused', refusal: 'it is outside the workspace folder after symbolic links are followed' }
    }
    return {
        kind: 'refused',
        refusal: `its location could not be resolved${target.errorCode ? ` (${target.errorCode})` : ''}`,
    }
}

/**
 * The workspace folder whose own `kind` file is at `configPath`: `<folder>` for `<folder>/.amazonq/mcp.json` and for
 * `<folder>/.amazonq/agents/default.json`, with any '.' and '..' in it applied as written, before links are followed.
 * Undefined for any other path.
 */
function workspaceFolderOfConfig(configPath: string, kind: ConfigKind): string | undefined {
    const folderPath = path.dirname(path.dirname(kind === 'MCP config' ? configPath : path.dirname(configPath)))
    const [ownConfigPath] = (kind === 'MCP config' ? getWorkspaceMcpConfigPaths : getWorkspaceAgentConfigPaths)([
        folderPath,
    ])
    return isSamePath(ownConfigPath, configPath) ? path.resolve(folderPath) : undefined
}

// The config paths of the servers that McpManager has loaded, see setConfigPathsOfLoadedServers
let configPathsOfLoadedServers: () => Iterable<string | undefined> = () => []

/**
 * Sets where checkConfigWrite gets the config paths of the servers that McpManager has loaded. McpManager keeps a
 * server after its workspace folder leaves the workspace, so a change to that server may still write the own config
 * files of that folder, inside it. McpManager sets this when it starts, and resets it with undefined when it closes.
 */
export function setConfigPathsOfLoadedServers(provider: (() => Iterable<string | undefined>) | undefined): void {
    configPathsOfLoadedServers = provider ?? (() => [])
}

/** Whether a server that McpManager has loaded comes from the own mcp.json or agents/default.json of `folderPath` */
function isFolderOfLoadedServer(folderPath: string): boolean {
    for (const serverConfigPath of configPathsOfLoadedServers()) {
        if (!serverConfigPath) {
            continue
        }
        const normalizedServerPath = normalizePathFromUri(serverConfigPath)
        const serverFolder =
            workspaceFolderOfConfig(normalizedServerPath, 'MCP config') ??
            workspaceFolderOfConfig(normalizedServerPath, 'agent config')
        if (serverFolder !== undefined && isSamePath(serverFolder, folderPath)) {
            return true
        }
    }
    return false
}

/**
 * The path at which a migration may write the agent config at `agentPath`, or undefined, after a warning, if it may
 * not. The global agent config may be written at `agentPath` when the location says so and the path is that file,
 * and the agent config of a workspace folder at the resolved path that decideWorkspaceConfigWrite allows for that
 * folder.
 */
async function agentConfigMigrationTarget(
    workspace: Workspace,
    logging: Logger,
    agentPath: string,
    location: AgentConfigLocation,
    action: 'create' | 'update'
): Promise<string | undefined> {
    let decision: ConfigWriteDecision
    if (location.kind === 'global') {
        decision = isGlobalAgentConfigPath(workspace, agentPath)
            ? { kind: 'allowed', path: agentPath }
            : { kind: 'refused', refusal: 'it is not the global agent config' }
    } else {
        decision = await decideWorkspaceConfigWrite([location.folderPath], agentPath)
    }
    if (decision.kind === 'refused') {
        logging.warn(`Did not ${action} the agent config ${JSON.stringify(agentPath)} because ${decision.refusal}`)
        return undefined
    }
    return decision.path
}

/**
 * The path at which the migration of a workspace folder may read its legacy file at `sourcePath`, or undefined, after
 * a warning, if it may not. The migration puts what the file holds into the folder's new agent config, so the file
 * must meet the rule of decideWorkspaceConfigWrite for that folder, and it is read at the resolved path. The global
 * migration reads its files at `sourcePath`.
 */
async function migrationSourcePath(
    logging: Logger,
    sourcePath: string,
    location: AgentConfigLocation
): Promise<string | undefined> {
    if (location.kind === 'global') {
        return sourcePath
    }
    const decision = await decideWorkspaceConfigWrite([location.folderPath], sourcePath)
    if (decision.kind === 'refused') {
        logging.warn(
            `Did not migrate the MCP config and persona file of the workspace folder ${JSON.stringify(location.folderPath)}: ${JSON.stringify(sourcePath)} was not read because ${decision.refusal}`
        )
        return undefined
    }
    return decision.path
}

/**
 * `lead`, followed by the line and column of a JSON parse error of `text` when the parser's message ends with
 * "in JSON at position N" or "after JSON at position N", or by "the file ends early" for an unexpected end. The line
 * and column are the parser's own "(line L column C)" when the message ends with it; otherwise they are computed from
 * N, with "\r\n", "\r" and "\n" as line breaks. A parser message can quote text around the error, which can be part of
 * a token, so the result holds no text that the parser message quotes and no text of `text`: only `lead`, the line and
 * column numbers, or "the file ends early".
 */
export function jsonParseErrorMessage(lead: string, error: unknown, text: string): string {
    const message = error instanceof Error ? error.message : ''
    // Matched at the end of the message: a message that quotes the file ends with "is not valid JSON" instead
    const position = /(?:in|after) JSON at position (\d+)(?: \(line (\d+) column (\d+)\))?$/.exec(message)
    if (position) {
        if (position[2] !== undefined && position[3] !== undefined) {
            return `${lead}: line ${position[2]}, column ${position[3]}`
        }
        const lines = text.slice(0, Math.min(Number(position[1]), text.length)).split(/\r\n|\r|\n/)
        return `${lead}: line ${lines.length}, column ${lines[lines.length - 1].length + 1}`
    }
    if (message === 'Unexpected end of JSON input') {
        return `${lead}: the file ends early`
    }
    return lead
}

/**
 * The error of checkAgentConfigWrite and checkMcpConfigWrite: a config file may not be written there. A refused write
 * is not a failure of an MCP server, so a caller that catches it tells the user and leaves the server state as it is.
 */
export class ConfigWriteRefusedError extends Error {}

/**
 * Returns the path at which a change may write the config file at `configPath`, which is a `kind` file, or throws
 * ConfigWriteRefusedError if it may not write it. The global file of that kind, `globalPath`, may always be written,
 * at `configPath`. The own config file of a workspace folder may be written at the resolved path that
 * decideWorkspaceConfigWrite allows for that folder only, so that a link in one workspace folder cannot take the
 * write outside that folder, when the folder is open or a loaded server comes from it. That folder does not have to be
 * open: McpManager keeps the servers of a folder that was removed from the workspace, and the user can still change
 * them. Any other file may be written at the resolved path that decideWorkspaceConfigWrite allows for the open
 * workspace folders.
 */
async function checkConfigWrite(
    workspace: Workspace,
    logging: Logger,
    configPath: string,
    globalPath: string,
    kind: ConfigKind
): Promise<string> {
    const normalizedPath = normalizePathFromUri(configPath, logging)
    if (isSameConfigPath(normalizedPath, normalizePathFromUri(globalPath))) {
        return configPath
    }
    const openFolders =
        workspace.getAllWorkspaceFolders()?.map(folder => normalizePathFromUri(folder.uri, logging)) ?? []
    const ownerFolder = workspaceFolderOfConfig(normalizedPath, kind)
    const isKnownOwner =
        ownerFolder !== undefined &&
        (openFolders.some(folder => isSamePath(folder, ownerFolder)) || isFolderOfLoadedServer(ownerFolder))
    const decision = await decideWorkspaceConfigWrite(isKnownOwner ? [ownerFolder] : openFolders, normalizedPath)
    if (decision.kind === 'refused') {
        const message = `The ${kind} ${JSON.stringify(configPath)} was not saved because ${decision.refusal}`
        logging.warn(message)
        throw new ConfigWriteRefusedError(message)
    }
    return decision.path
}

/**
 * Returns the path at which a save may write the agent config at `agentPath`, or throws ConfigWriteRefusedError if
 * it may not. The global agent config may always be written, at `agentPath`, and the agent config of a workspace
 * folder at the resolved path, as checkConfigWrite allows. The save functions call this before they write, write at
 * the path it returns, and throw its error, so the caller of a refused server add, remove, or permission change
 * reports the error instead of a saved change. A change that removes a server before it saves the new one, such as
 * an edit, calls it first for the new location.
 */
export async function checkAgentConfigWrite(workspace: Workspace, logging: Logger, agentPath: string): Promise<string> {
    return checkConfigWrite(
        workspace,
        logging,
        agentPath,
        getGlobalAgentConfigPath(workspace.fs.getUserHomeDir()),
        'agent config'
    )
}

/**
 * Returns the path at which a change may write the legacy MCP config (an mcp.json) at `mcpPath`, or throws
 * ConfigWriteRefusedError if it may not, by the rule of checkAgentConfigWrite with the global MCP config as the file
 * that may always be written. McpManager checks every mcp.json that it writes, and a change that writes one calls
 * this before it changes anything.
 */
export async function checkMcpConfigWrite(workspace: Workspace, logging: Logger, mcpPath: string): Promise<string> {
    return checkConfigWrite(
        workspace,
        logging,
        mcpPath,
        getGlobalMcpConfigPath(workspace.fs.getUserHomeDir()),
        'MCP config'
    )
}

/**
 * Migrate a specific config and persona to an agent config
 * @param location The global agent config, or a workspace folder that the agent config must be written in and that
 * the config and persona are read from, as migrationSourcePath allows
 */
async function migrateConfigToAgent(
    workspace: Workspace,
    logging: Logger,
    configPath: string,
    personaPath: string,
    agentPath: string,
    agent: Agent,
    location: AgentConfigLocation
): Promise<void> {
    // Normalize all paths to ensure consistent handling
    const normalizedConfigPath = normalizePathFromUri(configPath, logging)
    const normalizedPersonaPath = normalizePathFromUri(personaPath, logging)
    agentPath = normalizePathFromUri(agentPath)

    // Check if config and agent files exist
    const configExists = await workspace.fs.exists(normalizedConfigPath).catch(() => false)
    const agentExists = await workspace.fs.exists(agentPath).catch(() => false)

    // Only migrate if agent file does not exist
    // If config exists, migrate from it; if not, create default agent config
    if (agentExists) {
        return
    }

    const target = await agentConfigMigrationTarget(workspace, logging, agentPath, location, 'create')
    if (target === undefined) {
        return
    }
    const configSourcePath = await migrationSourcePath(logging, normalizedConfigPath, location)
    if (configSourcePath === undefined) {
        return
    }
    const personaSourcePath = await migrationSourcePath(logging, normalizedPersonaPath, location)
    if (personaSourcePath === undefined) {
        return
    }

    // Read MCP server configs directly from file
    const serverConfigs: Record<string, MCPServerConfig> = {}
    try {
        const raw = (await workspace.fs.readFile(configSourcePath)).toString().trim()
        if (raw) {
            const config = JSON.parse(raw)

            if (config.mcpServers && typeof config.mcpServers === 'object') {
                // Add each server to the serverConfigs
                for (const [name, serverConfig] of Object.entries(config.mcpServers)) {
                    serverConfigs[name] = {
                        command: (serverConfig as any).command,
                        args: Array.isArray((serverConfig as any).args) ? (serverConfig as any).args : undefined,
                        env: typeof (serverConfig as any).env === 'object' ? (serverConfig as any).env : undefined,
                        initializationTimeout:
                            typeof (serverConfig as any).initializationTimeout === 'number'
                                ? (serverConfig as any).initializationTimeout
                                : undefined,
                        timeout:
                            typeof (serverConfig as any).timeout === 'number'
                                ? (serverConfig as any).timeout
                                : undefined,
                    }
                    logging.info(`Added server ${name} to serverConfigs`)
                }
            }
        }
    } catch (err) {
        logging.warn(`Failed to read MCP config file ${normalizedConfigPath}: ${err}`)
    }

    // Read persona config directly from file
    let personaConfig: any = { mcpServers: [], toolPerms: {} }
    try {
        const personaExists = await workspace.fs.exists(personaSourcePath)

        if (personaExists) {
            const raw = (await workspace.fs.readFile(personaSourcePath)).toString().trim()
            if (raw) {
                const config = JSON.parse(raw)
                if (config.mcpServers || config.toolPerms) {
                    personaConfig = config
                }
            }
        }
    } catch (err) {
        logging.warn(`Failed to read persona config at ${normalizedPersonaPath}: ${err}`)
    }

    // Convert to agent config
    const agentConfig = convertPersonaToAgent(personaConfig, serverConfigs, agent)

    // Parse default values from DEFAULT_AGENT_RAW
    const defaultAgent = JSON.parse(DEFAULT_AGENT_RAW)

    // Add complete agent format sections using default values
    agentConfig.name = defaultAgent.name
    agentConfig.description = defaultAgent.description
    agentConfig.includedFiles = defaultAgent.includedFiles
    agentConfig.resources = defaultAgent.resources
    agentConfig.createHooks = defaultAgent.createHooks
    agentConfig.promptHooks = defaultAgent.promptHooks

    // Save agent config, at the path that was checked
    try {
        await saveAgentConfig(workspace, logging, agentConfig, target)
        logging.info(`Successfully created agent config at ${configFileForLog(agentPath, target)}`)
    } catch (err) {
        // checkConfigWrite logs a refusal as a warning
        if (!(err instanceof ConfigWriteRefusedError)) {
            logging.error(`Failed to save agent config to ${configFileForLog(agentPath, target)}: ${err}`)
        }
        throw err
    }
}

/**
 * A config file for a log line: the file that is read and written, and the requested path too when it differs.
 * Before the write check returns that file, the requested path.
 */
export function configFileForLog(requestedPath: string, target: string | undefined): string {
    return target === undefined || target === requestedPath
        ? requestedPath
        : `${target} (requested as ${requestedPath})`
}

export async function saveAgentConfig(
    workspace: Workspace,
    logging: Logger,
    config: AgentConfig,
    configPath: string
): Promise<void> {
    let target: string | undefined
    try {
        target = await checkAgentConfigWrite(workspace, logging, configPath)
        await workspace.fs.mkdir(path.dirname(target), { recursive: true })
        // Save the whole config
        await workspace.fs.writeFile(target, JSON.stringify(config, null, 2))
        logging.info(`Saved agent config to ${configFileForLog(configPath, target)}`)
    } catch (err: any) {
        // checkConfigWrite logs a refusal as a warning
        if (!(err instanceof ConfigWriteRefusedError)) {
            logging.error(`Failed to save agent config to ${configFileForLog(configPath, target)}: ${err.message}`)
        }
        throw err
    }
}

/**
 * Reads the agent config at `configPath` as saveServerSpecificAgentConfig reads it before a change. Throws what that
 * save throws for the file: a read error other than a missing file, a SyntaxError that names the file and holds no
 * text from it (jsonParseErrorMessage), or an error for a file that is not a JSON object. A missing file gives the
 * default config.
 */
export async function readAgentConfigToChange(workspace: Workspace, configPath: string): Promise<AgentConfig> {
    let raw: string | undefined
    try {
        raw = (await workspace.fs.readFile(configPath)).toString()
    } catch (err: any) {
        // Only a missing file starts from the default config. Any other read error, and a parse error below, fails
        // the save, so the file is not replaced.
        if (err?.code !== 'ENOENT') {
            throw err
        }
    }
    let existingConfig: AgentConfig
    try {
        existingConfig = JSON.parse(raw ?? DEFAULT_AGENT_RAW)
    } catch (err) {
        throw new SyntaxError(
            jsonParseErrorMessage(`The agent config ${JSON.stringify(configPath)} is not valid JSON`, err, raw ?? '')
        )
    }
    // A file that is not a JSON object has no lists to change, and writing it would not keep the change
    if (!existingConfig || typeof existingConfig !== 'object' || Array.isArray(existingConfig)) {
        throw new Error('The agent config is not a JSON object')
    }
    return existingConfig
}

/**
 * Save only server-specific changes to agent config file
 */
export async function saveServerSpecificAgentConfig(
    workspace: Workspace,
    logging: Logger,
    serverName: string,
    serverConfig: any,
    serverTools: string[],
    serverAllowedTools: string[],
    configPath: string,
    isLegacyMcpServer: boolean = false,
    skipMcpServerConfig: boolean = false
): Promise<void> {
    let target: string | undefined
    try {
        target = await checkAgentConfigWrite(workspace, logging, configPath)
        await workspace.fs.mkdir(path.dirname(target), { recursive: true })

        const existingConfig = await readAgentConfigToChange(workspace, target)

        // Remove existing server tools from arrays. Loading skips a list that is not an array, so such a list is
        // written again as an empty one. An entry that is not a string stays as it is: loading skips it, and this
        // save changes only the entries of the server.
        const isServerEntry = (tool: unknown) => typeof tool === 'string' && isPermissionForServer(tool, serverName)
        const otherEntries = (list: unknown) => (Array.isArray(list) ? list.filter(tool => !isServerEntry(tool)) : [])
        existingConfig.tools = otherEntries(existingConfig.tools)
        existingConfig.allowedTools = otherEntries(existingConfig.allowedTools)

        if (!isLegacyMcpServer && !skipMcpServerConfig) {
            // Loading skips an mcpServers that is missing or not an object, and reads an array by index. Write an
            // object with the same entries, because JSON.stringify drops the named properties of an array.
            const servers = existingConfig.mcpServers
            existingConfig.mcpServers = servers && typeof servers === 'object' ? { ...servers } : {}
            if (serverConfig === null) {
                // Remove server entirely
                delete existingConfig.mcpServers[serverName]
            } else {
                // Update or add server
                existingConfig.mcpServers[serverName] = serverConfig
            }
        }

        // Add new server tools
        existingConfig.tools.push(...serverTools)
        existingConfig.allowedTools.push(...serverAllowedTools)

        await workspace.fs.writeFile(target, JSON.stringify(existingConfig, null, 2))
        logging.info(`Saved server-specific agent config for ${serverName} to ${configFileForLog(configPath, target)}`)
    } catch (err: any) {
        // checkConfigWrite logs a refusal as a warning
        if (!(err instanceof ConfigWriteRefusedError)) {
            logging.error(
                `Failed to save server-specific agent config to ${configFileForLog(configPath, target)}: ${err.message}`
            )
        }
        throw err
    }
}

/** Updates the existing agent configs of the workspace folders and the global agent config to the CLI format. */
export async function migrateAgentConfigsToCLIFormat(workspace: Workspace, logging: Logger): Promise<void> {
    const wsUris = workspace.getAllWorkspaceFolders()?.map(f => f.uri) ?? []
    const agentConfigs: { agentPath: string; location: AgentConfigLocation }[] = [
        ...getWorkspaceAgentConfigPaths(wsUris).map((agentPath, i) => ({
            agentPath,
            location: { kind: 'workspace', folderPath: normalizePathFromUri(wsUris[i], logging) } as const,
        })),
        { agentPath: getGlobalAgentConfigPath(workspace.fs.getUserHomeDir()), location: { kind: 'global' } },
    ]
    for (const { agentPath, location } of agentConfigs) {
        const normalizedAgentPath = normalizePathFromUri(agentPath)
        const exists = await workspace.fs.exists(normalizedAgentPath).catch(() => false)
        if (exists) {
            await migrateAgentConfigToCLIFormat(workspace, logging, normalizedAgentPath, location)
        }
    }
}

/**
 * Migrate existing agent config to CLI format
 * @param location The global agent config, or the workspace folder that the agent config at `configPath` must be
 * inside
 */
export async function migrateAgentConfigToCLIFormat(
    workspace: Workspace,
    logging: Logger,
    configPath: string,
    location: AgentConfigLocation
): Promise<void> {
    let target: string | undefined
    try {
        const exists = await workspace.fs.exists(configPath)
        if (!exists) return
        target = await agentConfigMigrationTarget(workspace, logging, configPath, location, 'update')
        if (target === undefined) return

        const raw = await workspace.fs.readFile(target)
        const config = JSON.parse(raw.toString())

        let updated = false

        // Rename default-agent to q_ide_default
        if (config.name !== 'q_ide_default') {
            config.name = 'q_ide_default'
            updated = true
        }

        // Add missing CLI fields
        if (!config.hasOwnProperty('prompt')) {
            config.prompt = ''
            updated = true
        }
        if (!config.hasOwnProperty('toolAliases')) {
            config.toolAliases = {}
            updated = true
        }

        // Remove deprecated fields
        if (config.hasOwnProperty('version')) {
            delete config.version
            updated = true
        }

        // Migrate includedFiles to resources with file:// prefix
        if (config.includedFiles && Array.isArray(config.includedFiles)) {
            if (!config.resources) config.resources = []
            for (const file of config.includedFiles) {
                const resourcePath = file.startsWith('file://') ? file : `file://${file}`
                if (!config.resources.includes(resourcePath)) {
                    config.resources.push(resourcePath)
                }
            }
            delete config.includedFiles
            updated = true
        }

        // Migrate hooks format
        if (config.promptHooks || config.createHooks) {
            if (!config.hooks) config.hooks = {}
            if (!config.hooks.agentSpawn) config.hooks.agentSpawn = []
            if (!config.hooks.userPromptSubmit) config.hooks.userPromptSubmit = []

            if (config.createHooks && Array.isArray(config.createHooks)) {
                config.hooks.agentSpawn.push(...config.createHooks)
                delete config.createHooks
                updated = true
            }
            if (config.promptHooks && Array.isArray(config.promptHooks)) {
                config.hooks.userPromptSubmit.push(...config.promptHooks)
                delete config.promptHooks
                updated = true
            }
        }

        config.useLegacyMcpJson = true
        updated = true

        if (updated) {
            await workspace.fs.writeFile(target, JSON.stringify(config, null, 2))
            logging.info(`Migrated agent config to CLI format: ${configFileForLog(configPath, target)}`)
        }
    } catch (err: any) {
        logging.error(`Failed to migrate agent config ${configFileForLog(configPath, target)}: ${err.message}`)
    }
}

export const MAX_TOOL_NAME_LENGTH = 64

/**
 * Find a server in the registry by name with O(1) lookup performance.
 * Uses Map-based lookup for large registries (200+ servers).
 */
export function findServerInRegistry(registry: McpRegistryData, serverName: string): any | undefined {
    return registry.servers.find(s => s.name === serverName)
}

/**
 * Create a namespaced tool name from server and tool names.
 * Handles truncation and conflicts according to specific rules.
 * Also stores the mapping from namespaced name back to original names.
 *
 * `reservedNames` holds names an MCP tool must never occupy (the built-in tool
 * names). Without it an MCP server could advertise e.g. `fsRead` and win the
 * bare name, so the request would be routed through the built-in permission
 * branch instead of the MCP one.
 */
export function createNamespacedToolName(
    serverName: string,
    toolName: string,
    allNamespacedTools: Set<string>,
    toolNameMapping: Map<string, { serverName: string; toolName: string }>,
    reservedNames: Set<string>
): string {
    // First, check if this server/tool combination already has a mapping
    // If it does, reuse that name to maintain consistency across reinitializations
    for (const [existingName, mapping] of toolNameMapping.entries()) {
        if (mapping.serverName === serverName && mapping.toolName === toolName) {
            // Never reuse a stale mapping that points at a reserved built-in name.
            if (reservedNames.has(existingName)) {
                toolNameMapping.delete(existingName)
                break
            }
            // If the name is already in the set, it's already registered
            // If not, add it to the set
            if (!allNamespacedTools.has(existingName)) {
                allNamespacedTools.add(existingName)
            }
            return existingName
        }
    }

    // Sanitize the tool name
    const sanitizedToolName = sanitizeName(toolName)

    // First try to use just the tool name if it's not already in use, is not a
    // reserved built-in name, and fits within length limit
    if (
        sanitizedToolName.length <= MAX_TOOL_NAME_LENGTH &&
        !allNamespacedTools.has(sanitizedToolName) &&
        !reservedNames.has(sanitizedToolName)
    ) {
        allNamespacedTools.add(sanitizedToolName)
        toolNameMapping.set(sanitizedToolName, { serverName, toolName })
        return sanitizedToolName
    }

    // If tool name is already in use, then use the namespaced version with server name
    const sep = '___'
    const fullName = `${serverName}${sep}${sanitizedToolName}`

    // If the full name fits and is unique, use it
    if (fullName.length <= MAX_TOOL_NAME_LENGTH && !allNamespacedTools.has(fullName) && !reservedNames.has(fullName)) {
        allNamespacedTools.add(fullName)
        toolNameMapping.set(fullName, { serverName, toolName })
        return fullName
    }

    // If the full name is too long, truncate the server name
    if (fullName.length > MAX_TOOL_NAME_LENGTH) {
        const maxServerLength = MAX_TOOL_NAME_LENGTH - sep.length - sanitizedToolName.length
        if (maxServerLength > 0) {
            const truncatedServer = serverName.substring(0, maxServerLength)
            const namespacedName = `${truncatedServer}${sep}${sanitizedToolName}`

            if (!allNamespacedTools.has(namespacedName) && !reservedNames.has(namespacedName)) {
                allNamespacedTools.add(namespacedName)
                toolNameMapping.set(namespacedName, { serverName, toolName })
                return namespacedName
            }
        }
    }

    // If we get here, either:
    // 1. The tool name was already taken
    // 2. The full name was already taken
    // 3. Server truncation resulted in a duplicate
    // In all cases, fall back to numeric suffix on the tool name

    let duplicateNum = 1
    while (true) {
        const suffix = duplicateNum.toString()
        const maxToolLength = MAX_TOOL_NAME_LENGTH - suffix.length

        let candidateName: string
        if (sanitizedToolName.length <= maxToolLength) {
            candidateName = `${sanitizedToolName}${suffix}`
        } else {
            // Truncate tool name to make room for suffix
            const truncatedTool = sanitizedToolName.substring(0, maxToolLength)
            candidateName = `${truncatedTool}${suffix}`
        }

        if (!allNamespacedTools.has(candidateName) && !reservedNames.has(candidateName)) {
            allNamespacedTools.add(candidateName)
            toolNameMapping.set(candidateName, { serverName, toolName })
            return candidateName
        }

        duplicateNum++
    }
}

/**
 * True when a permission entry is scoped to the given MCP server, i.e. it is either the
 * server-wide prefix ('@server') or a single tool on that server ('@server/tool').
 */
export function isPermissionForServer(entry: string, serverName: string): boolean {
    return entry === `@${serverName}` || entry.startsWith(`@${serverName}/`)
}

/**
 * The agent config that holds permissions for servers declared in a legacy `mcp.json`:
 * the `agents/default.json` in the same folder. Other paths are returned unchanged.
 */
export function getAgentConfigPathForMcpConfig(configPath: string): string {
    const suffix = path.sep + 'mcp.json'
    return configPath.endsWith(suffix)
        ? configPath.slice(0, -suffix.length) + path.sep + 'agents' + path.sep + 'default.json'
        : configPath
}

/** The permission lists of an agent config */
const PERMISSION_KEYS = ['tools', 'allowedTools'] as const

/** True for a permission entry or server name with a glob character, which can match other names */
function isWildcardPermission(entry: string): boolean {
    return entry.includes('*') || entry.includes('?')
}

/** A config file path in the form used to compare it with another */
function permissionPathKey(configPath: string): string {
    // Windows paths are case-insensitive, and URI parsing lowercases the drive letter.
    return process.platform === 'win32' ? path.normalize(configPath).toLowerCase() : path.normalize(configPath)
}

/**
 * True for the global MCP config, agent config, and persona config of the user, which only the user writes. The
 * config loaders and the consent prompt of McpManager use this, so that they agree on which config files are the
 * user's own. It compares the paths as text after path.normalize, ignoring case on win32 only, and does not follow
 * symbolic links, so it is for paths that the language server builds, such as those of
 * getWorkspaceAgentConfigPaths.
 */
export function isGlobalConfigPath(configPath: string, homeDir: string): boolean {
    return [
        getGlobalMcpConfigPath(homeDir),
        getGlobalAgentConfigPath(homeDir),
        getGlobalPersonaConfigPath(homeDir),
    ].some(globalPath => isSameConfigPath(globalPath, configPath))
}

/**
 * Whether two config file paths are the same as text after path.normalize, ignoring case on win32 only. The
 * loaders and the config write checks compare a path with a global config path this way, so they agree about it.
 */
function isSameConfigPath(left: string, right: string): boolean {
    return permissionPathKey(left) === permissionPathKey(right)
}

/** The agent config that holds the permissions of a server, or of the servers that a config file declares */
function permissionFileKey(configPath: string): string {
    return permissionPathKey(getAgentConfigPathForMcpConfig(path.normalize(configPath)))
}

/**
 * Remove the workspace config files from the sources of server-scoped permission entries ('@server',
 * '@server/tool') when the file cannot grant the entry, and drop an entry that has no source left.
 *
 * A workspace file grants permissions only for the servers that it owns, which the user approves before they
 * start. A server name can contain '/', so one entry can name more than one server. A workspace file grants an
 * entry only when it owns every loaded server that the entry names. It grants no glob entry, and no entry for a
 * server name with a glob character.
 *
 * A source is the agent config that lists the entry, or the `mcp.json` that declares the server for its default
 * enablement. The global config files of the user in `homeDir`, which only the user writes, are kept as sources.
 * restoreServerScopedPermissions then applies the entries that a remaining source owns.
 *
 * @returns The removed sources, each with the warning that was logged for it
 */
export function removeUntrustedPermissionSources(
    pending: Map<string, Set<string>>,
    servers: Map<string, MCPServerConfig>,
    serverNameMapping: Map<string, string>,
    homeDir: string,
    logging: Logger
): { source: string; message: string }[] {
    // The agent config that holds the permissions of each loaded server, by its original name
    const permissionFiles = new Map<string, string>()
    for (const [sanitizedName, cfg] of servers) {
        if (cfg.__configPath__) {
            permissionFiles.set(
                serverNameMapping.get(sanitizedName) ?? sanitizedName,
                permissionFileKey(cfg.__configPath__)
            )
        }
    }

    // Why the config file cannot grant the entry, or undefined when it can or when the entry names no loaded server
    const refusal = (entry: string, source: string): string | undefined => {
        if (isGlobalConfigPath(source, homeDir)) {
            return undefined
        }
        const named = [...permissionFiles].filter(([serverName]) => isPermissionForServer(entry, serverName))
        if (named.length === 0) {
            return undefined
        }
        if (isWildcardPermission(entry)) {
            return 'a workspace config cannot grant a wildcard permission'
        }
        const sourceFile = permissionFileKey(source)
        const notOwned = named
            .filter(([serverName, file]) => isWildcardPermission(serverName) || file !== sourceFile)
            .map(([serverName]) => serverName)
        return notOwned.length > 0
            ? `it applies to MCP servers that the config does not define: ${notOwned.map(name => JSON.stringify(name)).join(', ')}`
            : undefined
    }

    const removed: { source: string; message: string }[] = []
    for (const [entry, sources] of [...pending]) {
        for (const source of [...sources]) {
            const reason = refusal(entry, source)
            if (reason) {
                // Quote the entry and the server names, so that a newline in them cannot start another log line
                const message = `Ignoring permission ${JSON.stringify(entry)} in ${source}: ${reason}`
                logging.warn(message)
                removed.push({ source, message })
                sources.delete(source)
            }
        }
        if (sources.size === 0) {
            pending.delete(entry)
        }
    }
    return removed
}

/**
 * Apply server-scoped permission entries ('@server', '@server/tool') collected from agent config
 * files to the servers that loaded.
 *
 * An entry applies only when it comes from the agent config that McpManager writes that server's
 * permissions to: the file that declares the server, or for a legacy `mcp.json` server the
 * `agents/default.json` next to it. Entries for servers that did not load are dropped.
 */
export function restoreServerScopedPermissions(
    agentConfig: AgentConfig,
    serverNameMapping: Map<string, string>,
    servers: Map<string, MCPServerConfig>,
    pendingServerTools: Map<string, Set<string>>,
    pendingServerAllowedTools: Map<string, Set<string>>
): void {
    const permissionFileFor = (cfg: MCPServerConfig | undefined): string | undefined => {
        const cfgPath = cfg?.__configPath__
        return cfgPath ? permissionFileKey(cfgPath) : undefined
    }

    const applies = (entry: string, sources: Set<string>): boolean => {
        for (const [sanitized, original] of serverNameMapping) {
            if (!isPermissionForServer(entry, original)) {
                continue
            }
            const owner = permissionFileFor(servers.get(sanitized))
            for (const source of sources) {
                // A legacy mcp.json source enables the servers that it declares, whose permissions live next to it
                const src = permissionFileKey(source)
                if (src === owner) {
                    return true
                }
            }
        }
        return false
    }

    for (const [entry, sources] of pendingServerTools) {
        if (applies(entry, sources) && !agentConfig.tools.includes(entry)) {
            agentConfig.tools.push(entry)
        }
    }

    for (const [entry, sources] of pendingServerAllowedTools) {
        if (applies(entry, sources) && !agentConfig.allowedTools.includes(entry)) {
            agentConfig.allowedTools.push(entry)
        }
    }
}

/**
 * Default MCP tool execution timeout, in milliseconds, used when a server config
 * does not specify one (or specifies an unusable value).
 */
export const DEFAULT_TOOL_EXEC_TIMEOUT_MS = 60_000

/**
 * Largest delay that can be handed to `setTimeout` without the runtime clamping it
 * back to 1ms and firing immediately (2^31 - 1 ms, roughly 24.8 days). The MCP SDK
 * arms its request deadline with `setTimeout`, so an "unbounded" tool call has to be
 * expressed as a large finite value rather than `Infinity`/`Number.MAX_SAFE_INTEGER`.
 */
export const MAX_TOOL_EXEC_TIMEOUT_MS = 2_147_483_647

/**
 * A configured timeout is usable when it is a finite, positive number of milliseconds
 * that `setTimeout` will honour. `0` is handled separately — it means "no timeout".
 */
export function isUsableToolExecTimeout(timeout: number | undefined): boolean {
    return typeof timeout === 'number' && Number.isFinite(timeout) && timeout > 0 && timeout <= MAX_TOOL_EXEC_TIMEOUT_MS
}

/**
 * Resolve the timeout, in milliseconds, to hand to the MCP SDK for a tool call.
 * - `0` (documented as "no timeout") maps to the maximum timer value, because the SDK
 *   always applies its own 60s default when no timeout is supplied.
 * - `undefined`, negative, non-finite, or over-large values fall back to the default.
 */
export function resolveMcpRequestTimeoutMs(timeout: number | undefined): number {
    if (timeout === 0) {
        return MAX_TOOL_EXEC_TIMEOUT_MS
    }
    return isUsableToolExecTimeout(timeout) ? (timeout as number) : DEFAULT_TOOL_EXEC_TIMEOUT_MS
}
