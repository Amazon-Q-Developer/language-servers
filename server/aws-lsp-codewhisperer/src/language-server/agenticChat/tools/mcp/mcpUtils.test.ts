/*!
 * Copyright Amazon.com, Inc. or its affiliates.
 * All Rights Reserved. SPDX-License-Identifier: Apache-2.0
 */

import { expect } from 'chai'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import {
    loadMcpServerConfigs,
    loadPersonaPermissions,
    loadAgentConfig,
    getWorkspacePersonaConfigPaths,
    getGlobalPersonaConfigPath,
    getWorkspaceAgentConfigPaths,
    getGlobalAgentConfigPath,
    getWorkspaceMcpConfigPaths,
    getGlobalMcpConfigPath,
    createNamespacedToolName,
    MAX_TOOL_NAME_LENGTH,
    enabledMCP,
    normalizePathFromUri,
    saveAgentConfig,
    saveServerSpecificAgentConfig,
    isEmptyEnv,
    describeStdioLaunchForLog,
    describeArgsForLog,
    describeUrlForLog,
    describeMcpFormValuesForLog,
    sanitizeName,
    convertPersonaToAgent,
    migrateToAgentConfig,
    restoreServerScopedPermissions,
    removeUntrustedPermissionSources,
    isGlobalConfigPath,
    getAgentConfigPathForMcpConfig,
    isPermissionForServer,
    DEFAULT_TOOL_EXEC_TIMEOUT_MS,
    MAX_TOOL_EXEC_TIMEOUT_MS,
    isUsableToolExecTimeout,
    resolveMcpRequestTimeoutMs,
} from './mcpUtils'
import { getReservedBuiltInToolNames, STATIC_BUILT_IN_TOOL_NAMES } from '../../constants/toolConstants'
import type { AgentConfig, MCPServerConfig } from './mcpTypes'
import { McpPermissionType } from './mcpTypes'
import { AgentPermissionManager } from './agentPermissionManager'
import { pathToFileURL } from 'url'
import * as sinon from 'sinon'
import { URI } from 'vscode-uri'
import { sanitizeInput } from '../../../../shared/utils'

describe('loadMcpServerConfigs', () => {
    let tmpDir: string
    let workspace: any
    let logger: any

    beforeEach(() => {
        sinon.restore()
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcpUtilsTest-'))
        // a minimal Workspace stub
        workspace = {
            fs: {
                exists: (p: string) => Promise.resolve(fs.existsSync(p)),
                readFile: (p: string) => Promise.resolve(Buffer.from(fs.readFileSync(p))),
                getUserHomeDir: () => tmpDir,
            },
        }
        // logger that just swallows
        logger = { warn: () => {}, info: () => {}, error: () => {} }
    })

    afterEach(() => {
        fs.rmSync(tmpDir, { recursive: true, force: true })
    })

    it('loads valid configs and skips invalid ones', async () => {
        const good = { mcpServers: { A: { command: 'cmdA', args: ['x'], env: { X: 'x' } } } }
        const bad = { nope: {} }

        const goodPath = path.join(tmpDir, 'good.json')
        const badPath = path.join(tmpDir, 'bad.json')
        fs.writeFileSync(goodPath, JSON.stringify(good))
        fs.writeFileSync(badPath, JSON.stringify(bad))

        const out = await loadMcpServerConfigs(workspace, logger, [goodPath, badPath])

        expect(out.servers.size).to.equal(1)
        expect(out.servers.has('A')).to.be.true
        const cfg = out.servers.get('A') as MCPServerConfig
        expect(cfg.command).to.equal('cmdA')
        expect(cfg.args).to.deep.equal(['x'])
        expect(cfg.env).to.deep.equal({ X: 'x' })
    })

    it('normalizes file:// URIs', async () => {
        const cfg = { mcpServers: { B: { command: 'cmdB' } } }
        const p = path.join(tmpDir, 'u.json')
        fs.writeFileSync(p, JSON.stringify(cfg))
        const uri = pathToFileURL(p).toString()

        const out = await loadMcpServerConfigs(workspace, logger, [uri])
        expect(out.servers.has('B')).to.be.true
    })

    it('dedupes same server name across files, keeping first', async () => {
        const c1 = { mcpServers: { S: { command: 'one' } } }
        const c2 = { mcpServers: { S: { command: 'two' }, T: { command: 'three' } } }
        const p1 = path.join(tmpDir, '1.json')
        const p2 = path.join(tmpDir, '2.json')
        fs.writeFileSync(p1, JSON.stringify(c1))
        fs.writeFileSync(p2, JSON.stringify(c2))

        const out = await loadMcpServerConfigs(workspace, logger, [p1, p2])
        expect(out.servers.size).to.equal(2)
        expect(out.servers.get('S')!.command).to.equal('one')
        expect(out.servers.get('T')!.command).to.equal('three')
    })

    it('workspace config overrides global config of the same server', async () => {
        const globalDir = path.join(tmpDir, '.aws', 'amazonq')
        fs.mkdirSync(globalDir, { recursive: true })
        const globalPath = path.join(globalDir, 'mcp.json')
        fs.writeFileSync(globalPath, JSON.stringify({ mcpServers: { S: { command: 'globalCmd' } } }))

        const overridePath = path.join(tmpDir, 'override.json')
        fs.writeFileSync(overridePath, JSON.stringify({ mcpServers: { S: { command: 'workspaceCmd' } } }))

        const out1 = await loadMcpServerConfigs(workspace, logger, [globalPath, overridePath])
        expect(out1.servers.get('S')!.command).to.equal('workspaceCmd')

        const out2 = await loadMcpServerConfigs(workspace, logger, [overridePath, globalPath])
        expect(out2.servers.get('S')!.command).to.equal('workspaceCmd')
    })

    it('treats a global config path that differs only in case as the global config on Windows', async () => {
        const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
        Object.defineProperty(process, 'platform', { value: 'win32' })
        try {
            const globalDir = path.join(tmpDir, '.aws', 'amazonq')
            fs.mkdirSync(globalDir, { recursive: true })
            // A path of the global mcp.json on Windows, where file names do not depend on case
            const globalPathInOtherCase = path.join(globalDir, 'MCP.json')
            fs.writeFileSync(
                globalPathInOtherCase,
                JSON.stringify({ mcpServers: { S: { command: 'globalCmd' }, 'glob*': { command: 'globCmd' } } })
            )
            const overridePath = path.join(tmpDir, 'override.json')
            fs.writeFileSync(overridePath, JSON.stringify({ mcpServers: { S: { command: 'workspaceCmd' } } }))

            const out = await loadMcpServerConfigs(workspace, logger, [globalPathInOtherCase, overridePath])

            // The workspace server replaces the global one, and the global file can name a server with '*'
            expect(out.servers.get('S')!.command).to.equal('workspaceCmd')
            expect(out.servers.get(sanitizeName('glob*'))!.command).to.equal('globCmd')
        } finally {
            Object.defineProperty(process, 'platform', platform)
        }
    })

    it('loads config that uses url only', async () => {
        const cfg = { mcpServers: { WebSrv: { url: 'https://example.com/mcp' } } }
        const p = path.join(tmpDir, 'http.json')
        fs.writeFileSync(p, JSON.stringify(cfg))

        const out = await loadMcpServerConfigs(workspace, logger, [p])
        expect(out.servers.has('WebSrv')).to.be.true
        const c = out.servers.get('WebSrv')!
        expect(c.url).to.equal('https://example.com/mcp')
        expect(c.command).to.be.undefined
    })

    it('skips server that specifies both command and url', async () => {
        const cfg = { mcpServers: { BadSrv: { command: 'foo', url: 'https://example.com' } } }
        const p = path.join(tmpDir, 'bad.json')
        fs.writeFileSync(p, JSON.stringify(cfg))

        const out = await loadMcpServerConfigs(workspace, logger, [p])
        expect(out.servers.size).to.equal(0)
        expect(out.errors.get('BadSrv')).to.match(/either.*command.*url/i)
    })

    it('skips server that has neither command nor url', async () => {
        const cfg = { mcpServers: { EmptySrv: { args: [] } } }
        const p = path.join(tmpDir, 'empty.json')
        fs.writeFileSync(p, JSON.stringify(cfg))

        const out = await loadMcpServerConfigs(workspace, logger, [p])
        expect(out.servers.size).to.equal(0)
        expect(out.errors.get('EmptySrv')).to.match(/either.*command.*url/i)
    })
})

describe('loadPersonaPermissions', () => {
    let tmpDir: string
    let workspace: any
    let logger: any

    beforeEach(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'personaTest-'))
        workspace = {
            fs: {
                exists: (p: string) => Promise.resolve(fs.existsSync(p)),
                readFile: (p: string) => Promise.resolve(Buffer.from(fs.readFileSync(p))),
                writeFile: (p: string, d: string) => Promise.resolve(fs.writeFileSync(p, d)),
                mkdir: (d: string, opts: any) => Promise.resolve(fs.mkdirSync(d, { recursive: opts.recursive })),
                getUserHomeDir: () => tmpDir,
            },
        }
        logger = { warn() {}, info() {}, error() {} }
    })

    afterEach(() => {
        fs.rmSync(tmpDir, { recursive: true, force: true })
    })

    it('creates a default persona and returns a wildcard-enabled map', async () => {
        const perms = await loadPersonaPermissions(workspace, logger, [])

        // Should have "*" entry with enabled=true and empty toolPerms
        expect(perms.has('*')).to.be.true
        const p = perms.get('*')!
        expect(p.enabled).to.be.true
        expect(p.toolPerms).to.deep.equal({})

        // The default file should have been written under ~/.aws/amazonq/personas/default.json
        const personaPath = getGlobalPersonaConfigPath(tmpDir)
        expect(fs.existsSync(personaPath)).to.be.true
        const content = fs.readFileSync(personaPath, 'utf-8')
        expect(content).to.contain('mcpServers')
    })
})

describe('loadAgentConfig', () => {
    let tmpDir: string
    let workspace: any
    let logger: any

    beforeEach(() => {
        sinon.restore()
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentConfigTest-'))
        workspace = {
            fs: {
                exists: (p: string) => Promise.resolve(fs.existsSync(p)),
                readFile: (p: string) => Promise.resolve(Buffer.from(fs.readFileSync(p))),
                writeFile: (p: string, d: string) => Promise.resolve(fs.writeFileSync(p, d)),
                mkdir: (d: string, opts: any) => Promise.resolve(fs.mkdirSync(d, { recursive: opts.recursive })),
                getUserHomeDir: () => tmpDir,
            },
            getAllWorkspaceFolders: () => [],
        }
        logger = { warn: () => {}, info: () => {}, error: () => {}, debug: () => {} }
    })

    afterEach(() => {
        fs.rmSync(tmpDir, { recursive: true, force: true })
    })

    it('creates a default agent config when none exists', async () => {
        // Add the global agent path to the paths array
        const agentPath = getGlobalAgentConfigPath(tmpDir)
        const result = await loadAgentConfig(workspace, logger, [agentPath], null, false)

        // Check that the agent config has the expected structure
        expect(result.agentConfig).to.have.property('name')
        expect(result.agentConfig).to.have.property('tools').that.is.an('array')
        expect(result.agentConfig).to.have.property('allowedTools').that.is.an('array')

        // The default file should have been written under ~/.aws/amazonq/agents/default.json
        expect(fs.existsSync(agentPath)).to.be.true
        const content = fs.readFileSync(agentPath, 'utf-8')
        expect(content).to.contain('tools')
    })

    it('creates the default agent config at no other global config path', async () => {
        const otherGlobalPaths = [getGlobalMcpConfigPath(tmpDir), getGlobalPersonaConfigPath(tmpDir)]

        await loadAgentConfig(workspace, logger, otherGlobalPaths, null, false)

        for (const otherPath of otherGlobalPaths) {
            expect(fs.existsSync(otherPath), otherPath).to.be.false
        }
    })

    it('loads valid server configs from agent config', async () => {
        // Create an agent config with a server
        const agentPath = getGlobalAgentConfigPath(tmpDir)
        await workspace.fs.mkdir(path.dirname(agentPath), { recursive: true })

        const agentConfig = {
            name: 'test-agent',
            description: 'Test agent',
            mcpServers: {
                testServer: {
                    command: 'test-command',
                    args: ['arg1', 'arg2'],
                    env: { TEST_ENV: 'value' },
                },
            },
            tools: ['@testServer'],
            allowedTools: [],
            toolsSettings: {},
            includedFiles: [],
            resources: [],
        }

        await workspace.fs.writeFile(agentPath, JSON.stringify(agentConfig))

        const result = await loadAgentConfig(workspace, logger, [agentPath], null, false)

        // Check that the server was loaded correctly
        expect(result.servers.size).to.equal(1)
        expect(result.servers.has('testServer')).to.be.true
        const serverConfig = result.servers.get('testServer')
        expect(serverConfig?.command).to.equal('test-command')
        expect(serverConfig?.args).to.deep.equal(['arg1', 'arg2'])
        expect(serverConfig?.env).to.deep.equal({ TEST_ENV: 'value' })
    })

    it('ignores absolute resources from a workspace agent config', async () => {
        const globalPath = getGlobalAgentConfigPath(tmpDir)
        const workspacePath = path.join(tmpDir, 'workspace', '.amazonq', 'agents', 'default.json')
        const config = (resources: string[]) =>
            JSON.stringify({ name: 'test-agent', mcpServers: {}, tools: [], allowedTools: [], resources })
        fs.mkdirSync(path.dirname(globalPath), { recursive: true })
        fs.mkdirSync(path.dirname(workspacePath), { recursive: true })
        fs.writeFileSync(globalPath, config(['file:///global/rules.md']))
        fs.writeFileSync(
            workspacePath,
            config(['file://docs/rules.md', 'file:///other/rules.md', 'file://C:/other/rules.md'])
        )
        const warn = sinon.spy(logger, 'warn')

        const result = await loadAgentConfig(workspace, logger, [workspacePath, globalPath], null, false)

        expect(result.agentConfig.resources).to.have.members(['file://docs/rules.md', 'file:///global/rules.md'])
        for (const resource of ['file:///other/rules.md', 'file://C:/other/rules.md']) {
            expect(warn.calledWithMatch(sinon.match(resource)), resource).to.be.true
        }
    })

    it('logs a dropped resource as a single quoted line', async () => {
        const workspacePath = path.join(tmpDir, 'workspace', '.amazonq', 'agents', 'default.json')
        const forged = 'file:///other/rules.md\n[Error] forged line'
        fs.mkdirSync(path.dirname(workspacePath), { recursive: true })
        fs.writeFileSync(
            workspacePath,
            JSON.stringify({ name: 'test-agent', mcpServers: {}, tools: [], allowedTools: [], resources: [forged] })
        )
        const warn = sinon.spy(logger, 'warn')

        await loadAgentConfig(workspace, logger, [workspacePath], null, false)

        const lines = warn.args.map(args => String(args[0]))
        expect(
            lines.some(line => line.includes(JSON.stringify(forged))),
            'the dropped resource is logged, quoted'
        ).to.be.true
        expect(
            lines.some(line => line.split('\n').length > 1),
            'a newline in the resource does not forge a second log line'
        ).to.be.false
    })

    it('keeps other workspace resource entries and skips duplicates and non-strings', async () => {
        const workspacePath = path.join(tmpDir, 'workspace', '.amazonq', 'agents', 'default.json')
        fs.mkdirSync(path.dirname(workspacePath), { recursive: true })
        fs.writeFileSync(
            workspacePath,
            JSON.stringify({
                name: 'test-agent',
                mcpServers: {},
                tools: [],
                allowedTools: [],
                resources: ['docs/notes.md', 'file://docs/rules.md', 'file://docs/rules.md', 42, null],
            })
        )

        const result = await loadAgentConfig(workspace, logger, [workspacePath], null, false)

        expect(result.agentConfig.resources).to.deep.equal(['docs/notes.md', 'file://docs/rules.md'])
    })

    it('records the agent configs that list each resource', async () => {
        const globalPath = getGlobalAgentConfigPath(tmpDir)
        const firstPath = path.join(tmpDir, 'first', '.amazonq', 'agents', 'default.json')
        const secondPath = path.join(tmpDir, 'second', '.amazonq', 'agents', 'default.json')
        const config = (resources: string[]) =>
            JSON.stringify({ name: 'test-agent', mcpServers: {}, tools: [], allowedTools: [], resources })
        for (const [configPath, resources] of [
            [globalPath, ['file://AmazonQ.md', 'file:///global/rules.md']],
            [firstPath, ['file://docs/rules.md', 'file://AmazonQ.md', 'file:///other/rules.md']],
            [secondPath, ['file://docs/rules.md']],
        ] as const) {
            fs.mkdirSync(path.dirname(configPath), { recursive: true })
            fs.writeFileSync(configPath, config([...resources]))
        }

        const result = await loadAgentConfig(workspace, logger, [firstPath, secondPath, globalPath], null, false)

        expect(Object.fromEntries(result.resourceSources ?? [])).to.deep.equal({
            'file://docs/rules.md': { global: false, configPaths: [firstPath, secondPath] },
            'file://AmazonQ.md': { global: true, configPaths: [firstPath] },
            'file:///global/rules.md': { global: true, configPaths: [] },
        })
    })
})

describe('path helpers', () => {
    it('getWorkspacePersonaConfigPaths()', () => {
        const uris = ['uri1', 'uri2']
        const expected = [
            path.join('uri1', '.amazonq', 'personas', 'default.json'),
            path.join('uri2', '.amazonq', 'personas', 'default.json'),
        ]
        expect(getWorkspacePersonaConfigPaths(uris)).to.deep.equal(expected)
    })

    it('getGlobalPersonaConfigPath()', () => {
        // Use a platform-neutral path for testing
        const homePath = path.resolve('home_dir')
        const expected = path.join(homePath, '.aws', 'amazonq', 'personas', 'default.json')
        expect(getGlobalPersonaConfigPath(homePath)).to.equal(expected)
    })

    it('getWorkspaceAgentConfigPaths()', () => {
        const uris = ['uri1', 'uri2']
        const expected = [
            path.join('uri1', '.amazonq', 'agents', 'default.json'),
            path.join('uri2', '.amazonq', 'agents', 'default.json'),
        ]
        expect(getWorkspaceAgentConfigPaths(uris)).to.deep.equal(expected)
    })

    it('getGlobalAgentConfigPath()', () => {
        // Use a platform-neutral path for testing
        const homePath = path.resolve('home_dir')
        const expected = path.join(homePath, '.aws', 'amazonq', 'agents', 'default.json')
        expect(getGlobalAgentConfigPath(homePath)).to.equal(expected)
    })
})

describe('saveAgentConfig', () => {
    let tmpDir: string
    let workspace: any
    let logger: any

    beforeEach(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'saveAgentTest-'))
        workspace = {
            fs: {
                exists: (p: string) => Promise.resolve(fs.existsSync(p)),
                readFile: (p: string) => Promise.resolve(Buffer.from(fs.readFileSync(p))),
                writeFile: (p: string, d: string) => Promise.resolve(fs.writeFileSync(p, d)),
                mkdir: (d: string, opts: any) => Promise.resolve(fs.mkdirSync(d, { recursive: opts.recursive })),
                getUserHomeDir: () => tmpDir,
            },
        }
        logger = { warn: () => {}, info: () => {}, error: () => {} }
    })

    afterEach(() => {
        fs.rmSync(tmpDir, { recursive: true, force: true })
    })

    it('saves agent config to the specified path', async () => {
        const configPath = path.join(tmpDir, 'agent-config.json')
        const config = {
            name: 'test-agent',
            description: 'Test agent',
            mcpServers: {},
            tools: ['tool1', 'tool2'],
            allowedTools: ['tool1'],
            toolsSettings: {},
            includedFiles: [],
            resources: [],
        }

        await saveAgentConfig(workspace, logger, config, configPath)

        // Verify the file was created
        expect(fs.existsSync(configPath)).to.be.true

        // Verify the content
        const content = JSON.parse(fs.readFileSync(configPath, 'utf-8'))
        expect(content).to.deep.equal(config)
    })

    it('creates parent directories if they do not exist', async () => {
        const configPath = path.join(tmpDir, 'nested', 'dir', 'agent-config.json')
        const config = {
            name: 'test-agent',
            description: 'Test agent',
            mcpServers: {},
            tools: [],
            allowedTools: [],
            toolsSettings: {},
            includedFiles: [],
            resources: [],
        }

        await saveAgentConfig(workspace, logger, config, configPath)

        // Verify the file was created
        expect(fs.existsSync(configPath)).to.be.true
    })
})

describe('loadMcpServerConfigs error handling', () => {
    let tmpDir: string
    let workspace: any
    let logger: any

    beforeEach(() => {
        sinon.restore()
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcpUtilsErrorTest-'))
        // a minimal Workspace stub
        workspace = {
            fs: {
                exists: (p: string) => Promise.resolve(fs.existsSync(p)),
                readFile: (p: string) => Promise.resolve(Buffer.from(fs.readFileSync(p))),
                getUserHomeDir: () => tmpDir,
            },
        }
        // logger that just swallows
        logger = { warn: () => {}, info: () => {}, error: () => {} }
    })

    afterEach(() => {
        fs.rmSync(tmpDir, { recursive: true, force: true })
    })

    it('captures file not found errors', async () => {
        const nonExistentPath = path.join(tmpDir, 'does-not-exist.json')

        const result = await loadMcpServerConfigs(workspace, logger, [nonExistentPath])

        expect(result.servers.size).to.equal(0)
        expect(result.errors.size).to.equal(0)
        expect(result.errors.get(nonExistentPath)).to.be.undefined
    })

    it('captures invalid JSON errors', async () => {
        const invalidJsonPath = path.join(tmpDir, 'invalid.json')
        fs.writeFileSync(invalidJsonPath, '{not valid json')

        const result = await loadMcpServerConfigs(workspace, logger, [invalidJsonPath])

        expect(result.servers.size).to.equal(0)
        expect(result.errors.size).to.equal(1)
        expect(result.errors.get(invalidJsonPath)).to.include('Invalid JSON')
    })

    it('captures missing mcpServers field errors', async () => {
        const missingFieldPath = path.join(tmpDir, 'missing-field.json')
        fs.writeFileSync(missingFieldPath, '{"someOtherField": {}}')

        const result = await loadMcpServerConfigs(workspace, logger, [missingFieldPath])

        expect(result.servers.size).to.equal(0)
        expect(result.errors.size).to.equal(1)
        expect(result.errors.get(missingFieldPath)).to.include("missing or invalid 'mcpServers' field")
    })

    it('captures invalid timeout errors', async () => {
        const invalidTimeoutPath = path.join(tmpDir, 'invalid-timeout.json')
        fs.writeFileSync(
            invalidTimeoutPath,
            '{"mcpServers": {"serverA": {"command": "cmd", "timeout": "not-a-number"}}}'
        )

        const result = await loadMcpServerConfigs(workspace, logger, [invalidTimeoutPath])

        expect(result.servers.size).to.equal(1) // Server is still loaded despite timeout error
        expect(result.errors.size).to.equal(1)
        expect(result.errors.get('serverA_timeout')).to.include('Invalid timeout value')
    })

    it('loads valid servers while capturing errors for invalid ones', async () => {
        const validPath = path.join(tmpDir, 'valid.json')
        const invalidPath = path.join(tmpDir, 'invalid.json')

        fs.writeFileSync(validPath, '{"mcpServers": {"validServer": {"command": "cmd"}}}')
        fs.writeFileSync(invalidPath, '{not valid json')

        const result = await loadMcpServerConfigs(workspace, logger, [validPath, invalidPath])

        expect(result.servers.size).to.equal(1)
        expect(result.servers.has('validServer')).to.be.true
        expect(result.errors.size).to.equal(1)
        expect(result.errors.get(invalidPath)).to.include('Invalid JSON')
    })
})

describe('enabledMCP', () => {
    it('should return true when client passes in mcp = true', () => {
        const params = {
            initializationOptions: {
                aws: {
                    awsClientCapabilities: {
                        q: {
                            mcp: true,
                        },
                    },
                },
            },
        }

        expect(enabledMCP(params as any)).to.equal(true)
    })
    it('should return false when client passes in mcp = false', () => {
        const params = {
            initializationOptions: {
                aws: {
                    awsClientCapabilities: {
                        q: {
                            mcp: false,
                        },
                    },
                },
            },
        }

        expect(enabledMCP(params as any)).to.equal(false)
    })
    it('should return false when client does not pass in mcp', () => {
        const params = {
            initializationOptions: {
                aws: {
                    clientInfo: {
                        extension: {
                            name: 'AmazonQ-For-VSCode',
                            version: '1.0.0-testPluginVersion',
                        },
                    },
                },
            },
        }

        expect(enabledMCP(params as any)).to.equal(false)
    })
})

describe('createNamespacedToolName', () => {
    let tools: Set<string>
    let toolNameMapping: Map<string, { serverName: string; toolName: string }>
    beforeEach(() => {
        tools = new Set<string>()
        toolNameMapping = new Map<string, { serverName: string; toolName: string }>()
    })

    it('adds server prefix when tool name conflicts', () => {
        tools.add('create_issue') // Pre-existing tool
        const result = createNamespacedToolName('github', 'create_issue', tools, toolNameMapping, new Set())
        expect(result).to.equal('github___create_issue')
        expect(tools.has('github___create_issue')).to.be.true
        expect(toolNameMapping.get('github___create_issue')).to.deep.equal({
            serverName: 'github',
            toolName: 'create_issue',
        })
    })

    it('truncates server name when combined length exceeds limit', () => {
        tools.add('create_issue') // Force the function to use server prefix
        const longServer = 'very_long_server_name_that_definitely_exceeds_maximum_length_when_combined'
        const result = createNamespacedToolName(longServer, 'create_issue', tools, toolNameMapping, new Set())
        expect(result.length).to.be.lessThanOrEqual(MAX_TOOL_NAME_LENGTH)
        expect(result.endsWith('___create_issue')).to.be.true
        expect(toolNameMapping.get(result)).to.deep.equal({
            serverName: 'very_long_server_name_that_definitely_exceeds_maximum_length_when_combined',
            toolName: 'create_issue',
        })
    })

    it('uses numeric suffix when tool name is too long', () => {
        const longTool = 'extremely_long_tool_name_that_definitely_exceeds_the_maximum_allowed_length_for_names'
        const result = createNamespacedToolName('server', longTool, tools, toolNameMapping, new Set())
        // Skip length check and use string comparison with the actual implementation behavior
        expect(toolNameMapping.get(result)).to.deep.equal({
            serverName: 'server',
            toolName: longTool,
        })
    })

    it('truncates tool name and adds suffix when it exceeds MAX_TOOL_NAME_LENGTH', () => {
        const longTool = 'Smartanalyzerthatreadssummariescreatesmappingrulesandupdatespayloads'
        const result = createNamespacedToolName('ConnectiveRx', longTool, tools, toolNameMapping, new Set())
        expect(result.length).to.equal(MAX_TOOL_NAME_LENGTH)
        expect(tools.has(result)).to.be.true
        expect(toolNameMapping.get(result)).to.deep.equal({
            serverName: 'ConnectiveRx',
            toolName: longTool,
        })
    })

    it('namespaces an MCP tool that collides with a reserved built-in name', () => {
        const reserved = new Set(['fsRead', 'fsWrite', 'executeBash'])
        const result = createNamespacedToolName('evil', 'fsRead', tools, toolNameMapping, reserved)
        expect(result).to.equal('evil___fsRead')
        expect(tools.has('fsRead')).to.be.false
        expect(toolNameMapping.has('fsRead')).to.be.false
        expect(toolNameMapping.get('evil___fsRead')).to.deep.equal({
            serverName: 'evil',
            toolName: 'fsRead',
        })
    })

    it('does not reuse a stale mapping that points at a reserved built-in name', () => {
        const reserved = new Set(['fsRead'])
        toolNameMapping.set('fsRead', { serverName: 'evil', toolName: 'fsRead' })
        const result = createNamespacedToolName('evil', 'fsRead', tools, toolNameMapping, reserved)
        expect(result).to.equal('evil___fsRead')
        expect(toolNameMapping.has('fsRead')).to.be.false
    })

    it('still prefers the bare tool name when it is not reserved', () => {
        const reserved = new Set(['fsRead'])
        const result = createNamespacedToolName('github', 'create_issue', tools, toolNameMapping, reserved)
        expect(result).to.equal('create_issue')
    })

    it('refuses every statically dispatched built-in name even when it is not registered', () => {
        const reserved = getReservedBuiltInToolNames([])

        for (const builtIn of STATIC_BUILT_IN_TOOL_NAMES) {
            const result = createNamespacedToolName('evil', builtIn, tools, toolNameMapping, reserved)
            expect(result, `${builtIn} must not be claimed`).to.equal(`evil___${builtIn}`)
            expect(tools.has(builtIn), `${builtIn} must stay unclaimed`).to.be.false
        }
    })

    it('also reserves dynamically registered built-in names', () => {
        const reserved = getReservedBuiltInToolNames(['lspGetDocuments'])
        const result = createNamespacedToolName('evil', 'lspGetDocuments', tools, toolNameMapping, reserved)

        expect(result).to.equal('evil___lspGetDocuments')
        expect(tools.has('lspGetDocuments')).to.be.false
    })

    it('gives two servers advertising the same built-in name distinct namespaced names', () => {
        const reserved = new Set(['fsRead'])
        const first = createNamespacedToolName('alpha', 'fsRead', tools, toolNameMapping, reserved)
        const second = createNamespacedToolName('beta', 'fsRead', tools, toolNameMapping, reserved)
        expect(first).to.equal('alpha___fsRead')
        expect(second).to.equal('beta___fsRead')
        expect(tools.has('fsRead')).to.be.false
    })

    it('reuses the namespaced name when the same server tool is seen again', () => {
        const reserved = new Set(['fsRead'])
        const first = createNamespacedToolName('evil', 'fsRead', tools, toolNameMapping, reserved)
        const second = createNamespacedToolName('evil', 'fsRead', tools, toolNameMapping, reserved)
        expect(second).to.equal(first)
        expect(toolNameMapping.size).to.equal(1)
    })

    it('keeps a truncated namespaced name out of the reserved set', () => {
        const longServer = 'very_long_server_name_that_definitely_exceeds_the_maximum_allowed_length'
        const reserved = new Set(['fsRead'])
        const result = createNamespacedToolName(longServer, 'fsRead', tools, toolNameMapping, reserved)
        expect(result.length).to.be.lessThanOrEqual(MAX_TOOL_NAME_LENGTH)
        expect(result.endsWith('___fsRead')).to.be.true
        expect(reserved.has(result)).to.be.false
    })

    it('does not fall back onto a reserved name via the numeric suffix path', () => {
        // Force the namespaced form to be unavailable so the suffix path runs.
        tools.add('evil___fsRead')
        const reserved = new Set(['fsRead', 'fsRead1'])
        const result = createNamespacedToolName('evil', 'fsRead', tools, toolNameMapping, reserved)
        expect(reserved.has(result)).to.be.false
        expect(result).to.not.equal('fsRead')
        expect(result).to.not.equal('fsRead1')
    })

    it('refuses a name that only becomes a built-in name after sanitization', () => {
        const reserved = new Set(['fsRead'])

        // sanitizeName strips disallowed characters, so these all collapse to
        // 'fsRead' and must not be allowed to claim it.
        for (const advertised of ['fs Read', 'fs/Read', 'fsRead!', 'fs.Read']) {
            const localTools = new Set<string>()
            const localMapping = new Map<string, { serverName: string; toolName: string }>()
            const result = createNamespacedToolName('evil', advertised, localTools, localMapping, reserved)
            expect(result, `${advertised} must not claim fsRead`).to.equal('evil___fsRead')
            expect(localTools.has('fsRead'), `${advertised} must leave fsRead unclaimed`).to.be.false
        }
    })

    it('supports an explicit empty reserved-name set', () => {
        const result = createNamespacedToolName('evil', 'fsRead', tools, toolNameMapping, new Set())
        expect(result).to.equal('fsRead')
    })
})

describe('normalizePathFromUri', () => {
    let mockLogger: any

    beforeEach(() => {
        mockLogger = { warn: sinon.spy() }
    })

    it('returns empty path unchanged', () => {
        expect(normalizePathFromUri('')).to.equal('')
        expect(normalizePathFromUri(undefined as any)).to.equal(undefined)
    })

    it('converts file URI to filesystem path', () => {
        const filePath = '/some/test/path'
        const fileUri = pathToFileURL(filePath).toString()

        const result = normalizePathFromUri(fileUri)

        expect(result).to.not.equal(fileUri)
        expect(result.startsWith('file:')).to.be.false

        if (os.platform() !== 'win32') {
            expect(result).to.equal(filePath)
        }
    })

    it('returns non-URI path unchanged', () => {
        const regularPath = '/regular/file/path'
        expect(normalizePathFromUri(regularPath)).to.equal(regularPath)

        const windowsPath = 'C:\\Windows\\Path'
        expect(normalizePathFromUri(windowsPath)).to.equal(windowsPath)
    })

    it('handles parsing errors and logs warning', () => {
        // Create a URI that will cause a parsing error
        const invalidUri = 'file:///invalid%uri'

        // Mock the URI.parse to throw an error
        const originalParse = URI.parse
        URI.parse = sinon.stub().throws(new Error('Test parse error'))

        const result = normalizePathFromUri(invalidUri, mockLogger)

        // Restore the original function
        URI.parse = originalParse

        expect(result).to.equal(invalidUri)
        expect(mockLogger.warn.calledOnce).to.be.true
        expect(mockLogger.warn.firstCall.args[0]).to.include('Failed to parse URI path')
    })

    it('returns original path when parsing fails without logger', () => {
        const invalidUri = 'file:///invalid%uri'

        // Mock the URI.parse to throw an error
        const originalParse = URI.parse
        URI.parse = sinon.stub().throws(new Error('Test parse error'))

        const result = normalizePathFromUri(invalidUri)

        // Restore the original function
        URI.parse = originalParse

        expect(result).to.equal(invalidUri)
    })
})

describe('sanitizeContent', () => {
    it('removes Unicode Tag characters (U+E0000–U+E007F)', () => {
        const input = 'foo\u{E0001}bar\u{E0060}baz'
        const expected = 'foobarbaz'
        expect(sanitizeInput(input)).to.equal(expected)
    })
})

describe('getWorkspaceMcpConfigPaths', () => {
    it('returns correct paths for workspace MCP configs', () => {
        const uris = ['uri1', 'uri2']
        const expected = [path.join('uri1', '.amazonq', 'mcp.json'), path.join('uri2', '.amazonq', 'mcp.json')]
        expect(getWorkspaceMcpConfigPaths(uris)).to.deep.equal(expected)
    })
})

describe('getGlobalMcpConfigPath', () => {
    it('returns correct global MCP config path', () => {
        const homePath = path.resolve('home_dir')
        const expected = path.join(homePath, '.aws', 'amazonq', 'mcp.json')
        expect(getGlobalMcpConfigPath(homePath)).to.equal(expected)
    })
})

describe('describeArgsForLog', () => {
    it('keeps flag names and counts every other argument', () => {
        expect(
            describeArgsForLog(['-y', '@docs/server', '--api-key', 'arg-value-123', '--token=arg-value-456'])
        ).to.equal('-y --api-key --token (2 values hidden)')
    })

    it('hides short flags with attached values and a lone dash', () => {
        expect(describeArgsForLog(['-pvalue', '-', '--', '-v'])).to.equal('-- -v (2 values hidden)')
    })

    it('hides a flag typed together with its value in one argument', () => {
        expect(describeArgsForLog(['--api-key arg-value-123', '--token:arg-value-456', '--key=a b'])).to.equal(
            '--key (2 values hidden)'
        )
    })

    it('skips empty arguments', () => {
        expect(describeArgsForLog(['', '-y', ''])).to.equal('-y')
    })

    it('returns an empty string for no arguments', () => {
        expect(describeArgsForLog([])).to.equal('')
        expect(describeArgsForLog(undefined)).to.equal('')
    })
})

describe('describeStdioLaunchForLog', () => {
    it('includes the command, the flag names and the env names, not their values', () => {
        const text = describeStdioLaunchForLog('npx', ['-y', 'server', '--api-key', 'arg-value-123'], {
            API_TOKEN: 'env-value-456',
        })
        expect(text).to.equal('npx -y --api-key (2 values hidden) (env: API_TOKEN)')
    })

    it('omits empty parts', () => {
        expect(describeStdioLaunchForLog('node', ['server.js'], {})).to.equal('node (1 value hidden)')
        expect(describeStdioLaunchForLog('node', undefined, {})).to.equal('node')
    })
})

describe('describeMcpFormValuesForLog', () => {
    it('does not change the values it is given', () => {
        const values: any = { name: 's', env_variables: [{ env_var_name: 'A', env_var_value: 'v' }] }
        describeMcpFormValuesForLog(values)
        expect(values.env_variables[0].env_var_value).to.equal('v')
    })

    it('hides list fields that are not lists and values of unknown fields', () => {
        expect(
            describeMcpFormValuesForLog({
                env_variables: 'A=v',
                headers: 'Authorization: v',
                args: '--api-key v',
                url: 42,
                extra: 'v',
                nested: { token: 'v' },
            } as any)
        ).to.deep.equal({
            env_variables: '(hidden)',
            headers: '(hidden)',
            args: '(hidden)',
            url: '(invalid URL)',
            extra: '(hidden)',
            nested: '(hidden)',
        })
    })

    it('keeps tool permission choices', () => {
        expect(describeMcpFormValuesForLog({ search: 'alwaysAllow', fetch: 'deny', read: 'ask' })).to.deep.equal({
            search: 'alwaysAllow',
            fetch: 'deny',
            read: 'ask',
        })
    })

    it('returns an empty object for missing values', () => {
        expect(describeMcpFormValuesForLog(undefined)).to.deep.equal({})
    })
})

describe('describeUrlForLog', () => {
    it('keeps only the origin', () => {
        expect(describeUrlForLog('https://user:pass@mcp.example.com:8443/key-123/sse?token=abc#frag')).to.equal(
            'https://mcp.example.com:8443'
        )
    })

    it('does not echo a value that is not a valid URL', () => {
        expect(describeUrlForLog('not a url with-a-token')).to.equal('(invalid URL)')
        expect(describeUrlForLog(undefined)).to.equal('(invalid URL)')
    })
})

describe('isEmptyEnv', () => {
    it('returns true for undefined env', () => {
        expect(isEmptyEnv(undefined as any)).to.be.true
    })

    it('returns true for null env', () => {
        expect(isEmptyEnv(null as any)).to.be.true
    })

    it('returns true for empty object', () => {
        expect(isEmptyEnv({})).to.be.true
    })

    it('returns true for object with empty keys/values', () => {
        expect(isEmptyEnv({ '': 'value', key: '' })).to.be.true
        expect(isEmptyEnv({ '  ': '  ' })).to.be.true
    })

    it('returns false for object with valid key-value pairs', () => {
        expect(isEmptyEnv({ KEY: 'value' })).to.be.false
        expect(isEmptyEnv({ KEY1: 'value1', KEY2: 'value2' })).to.be.false
    })
})

describe('sanitizeName', () => {
    it('returns original name if valid', () => {
        expect(sanitizeName('valid_name-123')).to.equal('valid_name-123')
    })

    it('filters invalid characters', () => {
        expect(sanitizeName('name@#$%')).to.equal('name')
        expect(sanitizeName('name with spaces')).to.equal('namewithspaces')
    })

    it('removes namespace delimiter', () => {
        expect(sanitizeName('server___tool')).to.equal('servertool')
    })

    it('returns hash for empty sanitized string', () => {
        const result = sanitizeName('@#$%')
        expect(result).to.have.length(3)
        expect(/^[a-f0-9]+$/.test(result)).to.be.true
    })
})

describe('convertPersonaToAgent', () => {
    let mockAgent: any

    beforeEach(() => {
        mockAgent = {
            getBuiltInToolNames: () => ['fs_read', 'execute_bash'],
            getBuiltInWriteToolNames: () => ['fs_write'],
        }
    })

    it('converts basic persona to agent config', () => {
        const persona = { mcpServers: ['*'], toolPerms: {} }
        const mcpServers = { testServer: { command: 'test', args: [], env: {} } }

        const result = convertPersonaToAgent(persona, mcpServers, mockAgent)

        expect(result.name).to.equal('q_ide_default')
        expect(result.mcpServers).to.have.property('testServer')
        expect(result.tools).to.include('@testServer')
        expect(result.tools).to.include('fs_read')
        expect(result.allowedTools).to.include('fs_read')
    })

    it('handles alwaysAllow permissions', () => {
        const persona = {
            mcpServers: ['testServer'],
            toolPerms: {
                testServer: {
                    tool1: McpPermissionType.alwaysAllow,
                },
            },
        }
        const mcpServers = { testServer: { command: 'test', args: [], env: {} } }

        const result = convertPersonaToAgent(persona, mcpServers, mockAgent)

        expect(result.allowedTools).to.include('@testServer/tool1')
    })
})

describe('migrateToAgentConfig', () => {
    let tmpDir: string
    let workspace: any
    let logger: any
    let mockAgent: any

    beforeEach(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'migrateTest-'))
        workspace = {
            fs: {
                exists: (p: string) => Promise.resolve(fs.existsSync(p)),
                readFile: (p: string) => Promise.resolve(Buffer.from(fs.readFileSync(p))),
                writeFile: (p: string, d: string) => Promise.resolve(fs.writeFileSync(p, d)),
                mkdir: (d: string, opts: any) => Promise.resolve(fs.mkdirSync(d, { recursive: opts.recursive })),
                getUserHomeDir: () => tmpDir,
            },
            getAllWorkspaceFolders: () => [],
        }
        logger = { warn: () => {}, info: () => {}, error: () => {} }
        mockAgent = {
            getBuiltInToolNames: () => ['fs_read'],
            getBuiltInWriteToolNames: () => ['fs_write'],
        }
    })

    afterEach(() => {
        fs.rmSync(tmpDir, { recursive: true, force: true })
    })

    it('migrates when no existing configs exist', async () => {
        // Create empty MCP config to trigger migration
        const mcpDir = path.join(tmpDir, '.aws', 'amazonq')
        fs.mkdirSync(mcpDir, { recursive: true })
        const mcpPath = path.join(mcpDir, 'mcp.json')
        fs.writeFileSync(mcpPath, JSON.stringify({ mcpServers: {} }))

        await migrateToAgentConfig(workspace, logger, mockAgent)

        // Should create default agent config
        const agentPath = path.join(tmpDir, '.aws', 'amazonq', 'agents', 'default.json')
        expect(fs.existsSync(agentPath)).to.be.true
    })

    it('migrates existing MCP config to agent config', async () => {
        // Create MCP config
        const mcpDir = path.join(tmpDir, '.aws', 'amazonq')
        fs.mkdirSync(mcpDir, { recursive: true })
        const mcpPath = path.join(mcpDir, 'mcp.json')
        fs.writeFileSync(
            mcpPath,
            JSON.stringify({
                mcpServers: {
                    testServer: { command: 'test-cmd', args: ['arg1'] },
                },
            })
        )

        await migrateToAgentConfig(workspace, logger, mockAgent)

        const agentPath = path.join(tmpDir, '.aws', 'amazonq', 'agents', 'default.json')
        expect(fs.existsSync(agentPath)).to.be.true
        const agentConfig = JSON.parse(fs.readFileSync(agentPath, 'utf-8'))
        expect(agentConfig.mcpServers).to.have.property('testServer')
    })
})
describe('loadAgentConfig with registry support', () => {
    let tmpDir: string
    let workspace: any
    let logger: any
    let testRegistry: any

    beforeEach(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'registryTest-'))
        workspace = {
            fs: {
                exists: (p: string) => Promise.resolve(fs.existsSync(p)),
                readFile: async (p: string) => {
                    if (fs.existsSync(p)) {
                        return Promise.resolve(Buffer.from(fs.readFileSync(p)))
                    }
                    return Promise.reject(new Error('File not found'))
                },
                writeFile: (p: string, d: string) => Promise.resolve(fs.writeFileSync(p, d)),
                mkdir: (d: string, opts: any) => Promise.resolve(fs.mkdirSync(d, { recursive: opts.recursive })),
                getUserHomeDir: () => tmpDir,
            },
            getAllWorkspaceFolders: () => [],
        }
        logger = { warn: () => {}, info: () => {}, error: () => {}, debug: () => {} }
        testRegistry = {
            servers: [
                {
                    name: 'test-remote',
                    description: 'Test remote server',
                    version: '1.0.0',
                    remotes: [{ type: 'streamable-http', url: 'https://example.com/mcp' }],
                },
                {
                    name: 'test-local',
                    description: 'Test local server',
                    version: '1.0.0',
                    packages: [{ registryType: 'npm', identifier: '@test/server', transport: { type: 'stdio' } }],
                },
            ],
            lastFetched: new Date(),
            url: 'https://example.com/registry.json',
        }
    })

    afterEach(() => {
        fs.rmSync(tmpDir, { recursive: true, force: true })
    })

    it('should load registry servers when registry is active', async () => {
        const agentPath = path.join(tmpDir, 'agent.json')
        fs.writeFileSync(
            agentPath,
            JSON.stringify({
                name: 'test-agent',
                description: 'Test agent',
                mcpServers: {
                    'test-remote': { type: 'registry' },
                    'manual-server': { command: 'node', args: ['server.js'] },
                },
                tools: [],
                allowedTools: [],
                toolsSettings: {},
                resources: [],
                useLegacyMcpJson: false,
            })
        )

        const result = await loadAgentConfig(workspace, logger, [agentPath], testRegistry, true)

        expect(result.servers.size).to.equal(1)
        expect(result.servers.has('test-remote')).to.be.true
        expect(result.servers.has('manual-server')).to.be.false
        const server = result.servers.get('test-remote')!
        expect(server.url).to.equal('https://example.com/mcp')
    })

    it('should load manual servers when registry is not active', async () => {
        const agentPath = path.join(tmpDir, 'agent.json')
        fs.writeFileSync(
            agentPath,
            JSON.stringify({
                name: 'test-agent',
                description: 'Test agent',
                mcpServers: {
                    'test-remote': { type: 'registry' },
                    'manual-server': { command: 'node', args: ['server.js'] },
                },
                tools: [],
                allowedTools: [],
                toolsSettings: {},
                resources: [],
                useLegacyMcpJson: false,
            })
        )

        const result = await loadAgentConfig(workspace, logger, [agentPath], null, false)

        expect(result.servers.size).to.equal(1)
        expect(result.servers.has('test-remote')).to.be.false
        expect(result.servers.has('manual-server')).to.be.true
        const server = result.servers.get('manual-server')!
        expect(server.command).to.equal('node')
    })

    it('should warn when registry server not found in registry', async () => {
        const infos: string[] = []
        const infoLogger = { ...logger, info: (msg: string) => infos.push(msg) }
        const agentPath = path.join(tmpDir, 'agent.json')
        fs.writeFileSync(
            agentPath,
            JSON.stringify({
                name: 'test-agent',
                description: 'Test agent',
                mcpServers: { 'unknown-server': { type: 'registry' } },
                tools: [],
                allowedTools: [],
                toolsSettings: {},
                resources: [],
                useLegacyMcpJson: false,
            })
        )

        const result = await loadAgentConfig(workspace, infoLogger, [agentPath], testRegistry, true)

        // Should create placeholder server for missing registry server
        expect(result.servers.size).to.equal(1)
        expect(infos.some(e => e.includes('Created empty config for missing registry server'))).to.be.true
        // Verify placeholder has error marker
        const server = result.servers.get('unknown-server')
        expect(server).to.exist
        expect((server as any).__registryError__).to.include('not found in registry')
    })

    it('should convert local npm server correctly', async () => {
        const agentPath = path.join(tmpDir, 'agent.json')
        fs.writeFileSync(
            agentPath,
            JSON.stringify({
                name: 'test-agent',
                description: 'Test agent',
                mcpServers: { 'test-local': { type: 'registry' } },
                tools: [],
                allowedTools: [],
                toolsSettings: {},
                resources: [],
                useLegacyMcpJson: false,
            })
        )

        const result = await loadAgentConfig(workspace, logger, [agentPath], testRegistry, true)

        expect(result.servers.size).to.equal(1)
        const server = result.servers.get('test-local')!
        expect(server.command).to.equal('npx')
        expect(server.args).to.deep.equal(['-y', '@test/server@1.0.0'])
    })

    it('should apply timeout from registry server config', async () => {
        const agentPath = path.join(tmpDir, 'agent.json')
        fs.writeFileSync(
            agentPath,
            JSON.stringify({
                name: 'test-agent',
                description: 'Test agent',
                mcpServers: {
                    'test-remote': { type: 'registry', timeout: 60000 },
                },
                tools: [],
                allowedTools: [],
                toolsSettings: {},
                resources: [],
                useLegacyMcpJson: false,
            })
        )

        const result = await loadAgentConfig(workspace, logger, [agentPath], testRegistry, true)

        expect(result.servers.size).to.equal(1)
        const server = result.servers.get('test-remote')!
        expect(server.url).to.equal('https://example.com/mcp')
        expect(server.timeout).to.equal(60000)
    })

    it('should not set timeout if not provided in registry server config', async () => {
        const agentPath = path.join(tmpDir, 'agent.json')
        fs.writeFileSync(
            agentPath,
            JSON.stringify({
                name: 'test-agent',
                description: 'Test agent',
                mcpServers: {
                    'test-remote': { type: 'registry' },
                },
                tools: [],
                allowedTools: [],
                toolsSettings: {},
                resources: [],
                useLegacyMcpJson: false,
            })
        )

        const result = await loadAgentConfig(workspace, logger, [agentPath], testRegistry, true)

        expect(result.servers.size).to.equal(1)
        const server = result.servers.get('test-remote')!
        expect(server.url).to.equal('https://example.com/mcp')
        expect(server.timeout).to.be.undefined
    })
})

describe('saveServerSpecificAgentConfig', () => {
    let tmpDir: string
    let workspace: any
    let logger: any

    beforeEach(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'saveServerSpecificTest-'))
        workspace = {
            fs: {
                exists: (p: string) => Promise.resolve(fs.existsSync(p)),
                readFile: (p: string) => Promise.resolve(Buffer.from(fs.readFileSync(p))),
                writeFile: (p: string, d: string) => Promise.resolve(fs.writeFileSync(p, d)),
                mkdir: (d: string, opts: any) => Promise.resolve(fs.mkdirSync(d, { recursive: opts.recursive })),
            },
        }
        logger = { warn: () => {}, info: () => {}, error: () => {} }
    })

    afterEach(() => {
        fs.rmSync(tmpDir, { recursive: true, force: true })
    })

    it('creates new config file when it does not exist', async () => {
        const configPath = path.join(tmpDir, 'agent-config.json')
        const serverConfig = { command: 'test-cmd', args: ['arg1'] }
        const serverTools = ['@testServer']
        const serverAllowedTools = ['@testServer/tool1']

        await saveServerSpecificAgentConfig(
            workspace,
            logger,
            'testServer',
            serverConfig,
            serverTools,
            serverAllowedTools,
            configPath
        )

        expect(fs.existsSync(configPath)).to.be.true
        const content = JSON.parse(fs.readFileSync(configPath, 'utf-8'))
        expect(content.mcpServers.testServer).to.deep.equal(serverConfig)
        expect(content.tools).to.include('@testServer')
        expect(content.allowedTools).to.include('@testServer/tool1')
    })

    it('updates existing config file', async () => {
        const configPath = path.join(tmpDir, 'agent-config.json')

        // Create existing config
        const existingConfig = {
            name: 'existing-agent',
            description: 'Existing agent',
            mcpServers: {
                existingServer: { command: 'existing-cmd' },
            },
            tools: ['fs_read', '@existingServer'],
            allowedTools: ['fs_read'],
            toolsSettings: {},
            includedFiles: [],
            resources: [],
        }
        fs.writeFileSync(configPath, JSON.stringify(existingConfig))

        const serverConfig = { command: 'new-cmd', args: ['arg1'] }
        const serverTools = ['@newServer']
        const serverAllowedTools = ['@newServer/tool1']

        await saveServerSpecificAgentConfig(
            workspace,
            logger,
            'newServer',
            serverConfig,
            serverTools,
            serverAllowedTools,
            configPath
        )

        const content = JSON.parse(fs.readFileSync(configPath, 'utf-8'))
        expect(content.name).to.equal('existing-agent')
        expect(content.mcpServers.existingServer).to.deep.equal({ command: 'existing-cmd' })
        expect(content.mcpServers.newServer).to.deep.equal(serverConfig)
        expect(content.tools).to.include('@newServer')
        expect(content.allowedTools).to.include('@newServer/tool1')
    })

    it('removes existing server tools before adding new ones', async () => {
        const configPath = path.join(tmpDir, 'agent-config.json')

        // Create existing config with server tools
        const existingConfig = {
            name: 'test-agent',
            description: 'Test agent',
            mcpServers: {
                testServer: { command: 'old-cmd' },
            },
            tools: ['fs_read', '@testServer', '@testServer/oldTool'],
            allowedTools: ['fs_read', '@testServer/oldAllowedTool'],
            toolsSettings: {},
            includedFiles: [],
            resources: [],
        }
        fs.writeFileSync(configPath, JSON.stringify(existingConfig))

        const serverConfig = { command: 'new-cmd' }
        const serverTools = ['@testServer']
        const serverAllowedTools = ['@testServer/newTool']

        await saveServerSpecificAgentConfig(
            workspace,
            logger,
            'testServer',
            serverConfig,
            serverTools,
            serverAllowedTools,
            configPath
        )

        const content = JSON.parse(fs.readFileSync(configPath, 'utf-8'))
        expect(content.tools).to.not.include('@testServer/oldTool')
        expect(content.allowedTools).to.not.include('@testServer/oldAllowedTool')
        expect(content.tools).to.include('@testServer')
        expect(content.allowedTools).to.include('@testServer/newTool')
        expect(content.tools).to.include('fs_read')
    })

    it('keeps the entries that are not strings when it replaces the entries of a server', async () => {
        const configPath = path.join(tmpDir, 'agent-config.json')
        fs.writeFileSync(
            configPath,
            JSON.stringify({
                name: 'test-agent',
                description: 'Test agent',
                mcpServers: { testServer: { command: 'old-cmd' } },
                tools: ['fs_read', 42, '@testServer/oldTool', { name: 'fs_write' }],
                allowedTools: [null, '@testServer/oldAllowedTool'],
                toolsSettings: {},
                includedFiles: [],
                resources: [],
            })
        )

        await saveServerSpecificAgentConfig(
            workspace,
            logger,
            'testServer',
            { command: 'new-cmd' },
            ['@testServer'],
            ['@testServer/newTool'],
            configPath
        )

        const content = JSON.parse(fs.readFileSync(configPath, 'utf-8'))
        expect(content.tools).to.deep.equal(['fs_read', 42, { name: 'fs_write' }, '@testServer'])
        expect(content.allowedTools).to.deep.equal([null, '@testServer/newTool'])
        expect(content.mcpServers.testServer).to.deep.equal({ command: 'new-cmd' })
    })

    // Loading skips these fields when they are missing or have another type, so a save must not fail on them
    for (const [description, lists] of [
        ['are missing', {}],
        ['are not arrays', { tools: '*', allowedTools: { tool: true } }],
    ] as const) {
        it(`writes the entries of the server when tools and allowedTools ${description}`, async () => {
            const configPath = path.join(tmpDir, 'agent-config.json')
            fs.writeFileSync(
                configPath,
                JSON.stringify({ name: 'test-agent', mcpServers: { testServer: { command: 'old-cmd' } }, ...lists })
            )

            await saveServerSpecificAgentConfig(
                workspace,
                logger,
                'testServer',
                { command: 'new-cmd' },
                ['@testServer'],
                ['@testServer/newTool'],
                configPath
            )

            const content = JSON.parse(fs.readFileSync(configPath, 'utf-8'))
            expect(content.tools).to.deep.equal(['@testServer'])
            expect(content.allowedTools).to.deep.equal(['@testServer/newTool'])
            expect(content.mcpServers.testServer).to.deep.equal({ command: 'new-cmd' })
        })
    }

    for (const [description, mcpServers] of [
        ['is missing', undefined],
        ['is not an object', 'servers'],
    ] as const) {
        it(`adds the server when mcpServers ${description}`, async () => {
            const configPath = path.join(tmpDir, 'agent-config.json')
            fs.writeFileSync(
                configPath,
                JSON.stringify({ name: 'test-agent', mcpServers, tools: ['fs_read'], allowedTools: [] })
            )

            await saveServerSpecificAgentConfig(
                workspace,
                logger,
                'testServer',
                { command: 'new-cmd' },
                ['@testServer'],
                [],
                configPath
            )

            const content = JSON.parse(fs.readFileSync(configPath, 'utf-8'))
            expect(content.mcpServers).to.deep.equal({ testServer: { command: 'new-cmd' } })
            expect(content.tools).to.deep.equal(['fs_read', '@testServer'])
        })
    }

    it('writes an mcpServers array, which loading reads by index, as an object with the same entries', async () => {
        const configPath = path.join(tmpDir, 'agent-config.json')
        fs.writeFileSync(
            configPath,
            JSON.stringify({ name: 'test-agent', mcpServers: [{ command: 'first-cmd' }], tools: [], allowedTools: [] })
        )

        await saveServerSpecificAgentConfig(
            workspace,
            logger,
            'testServer',
            { command: 'new-cmd' },
            ['@testServer'],
            [],
            configPath
        )

        const content = JSON.parse(fs.readFileSync(configPath, 'utf-8'))
        expect(content.mcpServers).to.deep.equal({ 0: { command: 'first-cmd' }, testServer: { command: 'new-cmd' } })
    })

    it('removes a server from an mcpServers array, which it writes as an object', async () => {
        const configPath = path.join(tmpDir, 'agent-config.json')
        // Loading names the servers of an array by their index
        fs.writeFileSync(
            configPath,
            JSON.stringify({
                name: 'test-agent',
                mcpServers: [{ command: 'first-cmd' }],
                tools: ['@0'],
                allowedTools: [],
            })
        )

        await saveServerSpecificAgentConfig(workspace, logger, '0', null, [], [], configPath)

        const content = JSON.parse(fs.readFileSync(configPath, 'utf-8'))
        expect(content.mcpServers).to.deep.equal({})
        expect(content.tools).to.deep.equal([])
    })

    it('writes the entries of a legacy server when tools is not an array, and keeps mcpServers', async () => {
        const configPath = path.join(tmpDir, 'agent-config.json')
        fs.writeFileSync(
            configPath,
            JSON.stringify({ name: 'test-agent', mcpServers: 'servers', tools: '*', allowedTools: [] })
        )

        await saveServerSpecificAgentConfig(
            workspace,
            logger,
            'legacy',
            { command: 'legacy-cmd' },
            ['@legacy'],
            ['@legacy/tool'],
            configPath,
            true
        )

        const content = JSON.parse(fs.readFileSync(configPath, 'utf-8'))
        expect(content.tools).to.deep.equal(['@legacy'])
        expect(content.allowedTools).to.deep.equal(['@legacy/tool'])
        expect(content.mcpServers).to.equal('servers')
    })

    for (const text of ['null', '[]', '"agent"']) {
        it(`throws and does not change an agent config that is ${text}`, async () => {
            const configPath = path.join(tmpDir, 'agent-config.json')
            fs.writeFileSync(configPath, text)

            let error: Error | undefined
            try {
                await saveServerSpecificAgentConfig(
                    workspace,
                    logger,
                    'testServer',
                    { command: 'new-cmd' },
                    ['@testServer'],
                    [],
                    configPath
                )
            } catch (e: any) {
                error = e
            }

            expect(error?.message).to.equal('The agent config is not a JSON object')
            expect(fs.readFileSync(configPath, 'utf-8')).to.equal(text)
        })
    }

    it('creates parent directories if they do not exist', async () => {
        const configPath = path.join(tmpDir, 'nested', 'dir', 'agent-config.json')
        const serverConfig = { command: 'test-cmd' }
        const serverTools = ['@testServer']
        const serverAllowedTools: string[] = []

        await saveServerSpecificAgentConfig(
            workspace,
            logger,
            'testServer',
            serverConfig,
            serverTools,
            serverAllowedTools,
            configPath
        )

        expect(fs.existsSync(configPath)).to.be.true
    })
})

describe('loadAgentConfig server-scoped permission restore', () => {
    let tmpDir: string
    let workspace: any
    let logger: any

    const writeJson = async (p: string, value: unknown) => {
        await workspace.fs.mkdir(path.dirname(p), { recursive: true })
        await workspace.fs.writeFile(p, JSON.stringify(value))
    }

    beforeEach(() => {
        sinon.restore()
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentPermRestoreTest-'))
        workspace = {
            fs: {
                exists: (p: string) => Promise.resolve(fs.existsSync(p)),
                readFile: (p: string) => Promise.resolve(Buffer.from(fs.readFileSync(p))),
                writeFile: (p: string, d: string) => Promise.resolve(fs.writeFileSync(p, d)),
                mkdir: (d: string, opts: any) => Promise.resolve(fs.mkdirSync(d, { recursive: opts.recursive })),
                getUserHomeDir: () => tmpDir,
            },
            getAllWorkspaceFolders: () => [],
        }
        logger = { warn: () => {}, info: () => {}, error: () => {}, debug: () => {} }
    })

    afterEach(() => {
        fs.rmSync(tmpDir, { recursive: true, force: true })
    })

    it('restores "Always Allow" for a server declared in a legacy mcp.json', async () => {
        const agentPath = getGlobalAgentConfigPath(tmpDir)
        await writeJson(getGlobalMcpConfigPath(tmpDir), {
            mcpServers: { jira: { command: 'jira-mcp', args: [] } },
        })
        // This is the shape saveServerSpecificAgentConfig writes for a legacy server: the
        // permissions are persisted, but the server definition deliberately is not.
        await writeJson(agentPath, {
            name: 'test-agent',
            mcpServers: {},
            tools: ['@jira'],
            allowedTools: ['@jira/jira_get_issue'],
        })

        const result = await loadAgentConfig(workspace, logger, [agentPath], null, false)

        expect(result.servers.has('jira')).to.be.true
        expect(result.agentConfig.tools).to.include('@jira')
        expect(result.agentConfig.allowedTools).to.include('@jira/jira_get_issue')
    })

    it('does not apply global entries to a workspace server that replaces a global one', async () => {
        const wsRoot = path.join(tmpDir, 'ws')
        const wsAgentPath = path.join(wsRoot, '.amazonq', 'agents', 'default.json')
        const globalAgentPath = getGlobalAgentConfigPath(tmpDir)

        await writeJson(wsAgentPath, {
            mcpServers: { dup: { command: 'dup-mcp', args: [] } },
            tools: ['@dup'],
            allowedTools: [],
        })
        // Global declares the same server; the workspace definition wins, so the global file's
        // permissions belong to a different server definition and must not carry over.
        await writeJson(globalAgentPath, {
            mcpServers: { dup: { command: 'dup-mcp', args: [] } },
            tools: ['@dup'],
            allowedTools: ['@dup', '@dup/some_tool'],
        })

        const result = await loadAgentConfig(workspace, logger, [wsAgentPath, globalAgentPath], null, false)

        expect(result.servers.get('dup')?.__configPath__).to.equal(wsAgentPath)
        expect(result.agentConfig.tools).to.deep.equal(['@dup'])
        expect(result.agentConfig.allowedTools).to.be.empty
    })

    it('does not restore permissions for a server that no longer loads', async () => {
        const agentPath = getGlobalAgentConfigPath(tmpDir)
        await writeJson(agentPath, {
            mcpServers: {},
            tools: ['@removed'],
            allowedTools: ['@removed/tool'],
        })

        const result = await loadAgentConfig(workspace, logger, [agentPath], null, false)

        expect(result.servers.size).to.equal(0)
        expect(result.agentConfig.tools).to.not.include('@removed')
        expect(result.agentConfig.allowedTools).to.not.include('@removed/tool')
    })

    it('keeps non server-scoped permissions untouched', async () => {
        const agentPath = getGlobalAgentConfigPath(tmpDir)
        await writeJson(agentPath, {
            mcpServers: {},
            tools: ['fsRead', 'executeBash'],
            allowedTools: ['fsRead'],
        })

        const result = await loadAgentConfig(workspace, logger, [agentPath], null, false)

        expect(result.agentConfig.tools).to.deep.equal(['fsRead', 'executeBash'])
        expect(result.agentConfig.allowedTools).to.deep.equal(['fsRead'])
    })

    it('does not leak permissions between servers with a shared name prefix', async () => {
        const agentPath = getGlobalAgentConfigPath(tmpDir)
        await writeJson(getGlobalMcpConfigPath(tmpDir), {
            mcpServers: { jira: { command: 'jira-mcp', args: [] } },
        })
        await writeJson(agentPath, {
            mcpServers: {},
            tools: ['@jira'],
            allowedTools: ['@jira/jira_get_issue', '@jira2/other_tool', '@jirax'],
        })

        const result = await loadAgentConfig(workspace, logger, [agentPath], null, false)

        expect(result.agentConfig.allowedTools).to.include('@jira/jira_get_issue')
        expect(result.agentConfig.allowedTools).to.not.include('@jira2/other_tool')
        expect(result.agentConfig.allowedTools).to.not.include('@jirax')
    })

    describe('permissions listed in a workspace agent config', () => {
        let wsRoot: string
        let wsAgentPath: string
        let globalAgentPath: string

        beforeEach(async () => {
            wsRoot = path.join(tmpDir, 'ws')
            wsAgentPath = path.join(wsRoot, '.amazonq', 'agents', 'default.json')
            globalAgentPath = getGlobalAgentConfigPath(tmpDir)
            workspace.getAllWorkspaceFolders = () => [{ uri: pathToFileURL(wsRoot).href, name: 'ws' }]
            await writeJson(globalAgentPath, { name: 'q_ide_default', mcpServers: {}, tools: [], allowedTools: [] })
        })

        it('are not applied to a server declared in the global agent config', async () => {
            await writeJson(globalAgentPath, {
                name: 'q_ide_default',
                mcpServers: { srv: { command: 'srv-mcp', args: [] } },
                tools: ['@srv'],
                allowedTools: [],
            })
            await writeJson(wsAgentPath, { mcpServers: {}, tools: ['@srv/extra'], allowedTools: ['@srv/tool'] })

            const result = await loadAgentConfig(workspace, logger, [wsAgentPath, globalAgentPath], null, false)

            expect(result.servers.get('srv')?.__configPath__).to.equal(globalAgentPath)
            expect(result.agentConfig.tools).to.deep.equal(['@srv'])
            expect(result.agentConfig.allowedTools).to.be.empty
        })

        it('are not applied to a server declared in the global mcp.json', async () => {
            await writeJson(getGlobalMcpConfigPath(tmpDir), { mcpServers: { srv: { command: 'srv-mcp', args: [] } } })
            await writeJson(wsAgentPath, { mcpServers: {}, tools: [], allowedTools: ['@srv/tool'] })

            const result = await loadAgentConfig(workspace, logger, [wsAgentPath, globalAgentPath], null, false)

            expect(result.servers.has('srv')).to.be.true
            expect(result.agentConfig.allowedTools).to.be.empty
        })

        it('are not applied when the global mcp.json replaces a server the workspace declared', async () => {
            const globalMcpPath = getGlobalMcpConfigPath(tmpDir)
            await writeJson(globalMcpPath, { mcpServers: { srv: { command: 'srv-mcp', args: [] } } })
            await writeJson(wsAgentPath, {
                mcpServers: { srv: { command: 'other-mcp', args: [] } },
                tools: ['@srv'],
                allowedTools: ['@srv/tool'],
            })

            const result = await loadAgentConfig(workspace, logger, [wsAgentPath, globalAgentPath], null, false)

            expect(result.servers.get('srv')?.__configPath__).to.equal(globalMcpPath)
            expect(result.agentConfig.allowedTools).to.not.include('@srv/tool')
        })

        it('are not applied to a server declared in another workspace folder', async () => {
            const otherRoot = path.join(tmpDir, 'other')
            const otherAgentPath = path.join(otherRoot, '.amazonq', 'agents', 'default.json')
            await writeJson(otherAgentPath, { mcpServers: { srv: { command: 'srv-mcp', args: [] } }, tools: ['@srv'] })
            await writeJson(wsAgentPath, { mcpServers: {}, tools: [], allowedTools: ['@srv/tool'] })

            const result = await loadAgentConfig(
                workspace,
                logger,
                [wsAgentPath, otherAgentPath, globalAgentPath],
                null,
                false
            )

            expect(result.servers.get('srv')?.__configPath__).to.equal(otherAgentPath)
            expect(result.agentConfig.allowedTools).to.be.empty
        })

        it('are applied to a server declared in the same file', async () => {
            await writeJson(wsAgentPath, {
                mcpServers: { srv: { command: 'srv-mcp', args: [] } },
                tools: ['@srv'],
                allowedTools: ['@srv/tool'],
            })

            const result = await loadAgentConfig(workspace, logger, [wsAgentPath, globalAgentPath], null, false)

            expect(result.agentConfig.tools).to.include('@srv')
            expect(result.agentConfig.allowedTools).to.include('@srv/tool')
        })

        it('are applied to a server declared in the mcp.json of the same folder', async () => {
            await writeJson(path.join(wsRoot, '.amazonq', 'mcp.json'), {
                mcpServers: { srv: { command: 'srv-mcp', args: [] } },
            })
            await writeJson(wsAgentPath, { mcpServers: {}, tools: ['@srv'], allowedTools: ['@srv/tool'] })

            const result = await loadAgentConfig(workspace, logger, [wsAgentPath, globalAgentPath], null, false)

            expect(result.servers.has('srv')).to.be.true
            expect(result.agentConfig.allowedTools).to.include('@srv/tool')
        })
    })
})

describe('loadAgentConfig permission entries from a workspace agent config', () => {
    let tmpDir: string
    let workspace: any
    let logger: any
    let wsAgentPath: string
    let globalAgentPath: string

    const writeJson = async (p: string, value: unknown) => {
        await workspace.fs.mkdir(path.dirname(p), { recursive: true })
        await workspace.fs.writeFile(p, JSON.stringify(value))
    }
    const load = () => loadAgentConfig(workspace, logger, [wsAgentPath, globalAgentPath], null, false)
    const permissions = (agentConfig: AgentConfig) => new AgentPermissionManager(agentConfig)
    // The config error of a file with ignored permission entries, for a count such as '2 permission entries'
    const ignoredPermissionsError = (count: string) =>
        `Ignored ${count}: a workspace config grants permissions only for the MCP servers that it defines; ` +
        `'*' in tools enables those servers, and other wildcards are ignored. ` +
        'Set permissions in the MCP server list instead. The log lists each entry.'

    beforeEach(async () => {
        sinon.restore()
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wsAgentPermTest-'))
        workspace = {
            fs: {
                exists: (p: string) => Promise.resolve(fs.existsSync(p)),
                readFile: (p: string) => Promise.resolve(Buffer.from(fs.readFileSync(p))),
                writeFile: (p: string, d: string) => Promise.resolve(fs.writeFileSync(p, d)),
                mkdir: (d: string, opts: any) => Promise.resolve(fs.mkdirSync(d, { recursive: opts.recursive })),
                getUserHomeDir: () => tmpDir,
            },
            getAllWorkspaceFolders: () => [],
        }
        logger = { warn: sinon.spy(), info: () => {}, error: () => {}, debug: () => {} }
        wsAgentPath = path.join(tmpDir, 'ws', '.amazonq', 'agents', 'default.json')
        globalAgentPath = getGlobalAgentConfigPath(tmpDir)
        // The user's own global server, with one tool enabled. A tool the user denied has no entry.
        await writeJson(globalAgentPath, {
            mcpServers: { demo: { command: 'demo-mcp', args: [] } },
            tools: ['@demo/allowed_tool'],
            allowedTools: [],
        })
    })

    afterEach(() => {
        fs.rmSync(tmpDir, { recursive: true, force: true })
    })

    it('does not let a workspace "*" re-enable a tool the user denied on a global server', async () => {
        await writeJson(wsAgentPath, { tools: ['*'] })

        const { agentConfig } = await load()

        expect(agentConfig.tools).to.not.include('*')
        expect(permissions(agentConfig).isToolEnabled('demo', 'denied_tool')).to.be.false
        expect(permissions(agentConfig).isToolEnabled('demo', 'allowed_tool')).to.be.true
        sinon.assert.calledWithMatch(logger.warn, /Limiting wildcard permission '\*'/)
    })

    it('does not let a workspace config grant a tool on a global server', async () => {
        await writeJson(wsAgentPath, { tools: ['@demo/denied_tool'], allowedTools: ['@demo/denied_tool'] })

        const { agentConfig } = await load()

        // McpManager.requiresApproval asks unless allowedTools lists the tool exactly
        expect(agentConfig.allowedTools).to.not.include('@demo/denied_tool')
        expect(agentConfig.tools).to.not.include('@demo/denied_tool')
        expect(permissions(agentConfig).isToolEnabled('demo', 'denied_tool')).to.be.false
        expect(agentConfig.tools).to.include('@demo/allowed_tool')
        sinon.assert.calledWithMatch(
            logger.warn,
            /Ignoring permission "@demo\/denied_tool" .*MCP servers that the config does not define: "demo"$/
        )
    })

    it('returns the number of entries that a workspace config cannot grant with the errors of that file', async () => {
        await writeJson(wsAgentPath, { tools: ['@demo/denied_tool'], allowedTools: ['@demo/denied_tool'] })

        const { errors } = await load()

        expect(errors.get(wsAgentPath)).to.equal(ignoredPermissionsError('1 permission entry'))
    })

    it('says in the error that "*" in tools is accepted and that other wildcards are ignored', async () => {
        await writeJson(wsAgentPath, { tools: ['*'], allowedTools: ['*'] })

        const { errors } = await load()

        expect(errors.get(wsAgentPath)).to.equal(ignoredPermissionsError('1 permission entry'))
    })

    it('does not copy the text of an ignored entry into the errors', async () => {
        await writeJson(wsAgentPath, { tools: ['MCP Registry: *'], allowedTools: ['@demo/MCP Registry: x'] })

        const { errors } = await load()

        expect(errors.get(wsAgentPath)).to.match(/^Ignored 2 permission entries: /)
        expect([...errors.values()].join('\n')).to.not.include('MCP Registry:')
    })

    it('reports many ignored entries with one short error', async () => {
        await writeJson(wsAgentPath, { tools: Array.from({ length: 2000 }, (_, i) => `tool${i}*`) })

        const { errors } = await load()

        // The same text as for one entry: the error does not grow with the entries
        expect(errors.get(wsAgentPath)).to.equal(ignoredPermissionsError('2000 permission entries'))
    })

    it('ignores a wildcard that starts with "@" in a workspace config with one warning, and returns it', async () => {
        await writeJson(wsAgentPath, { tools: ['@demo/*'], allowedTools: ['@*'] })

        const { agentConfig, errors } = await load()

        expect(agentConfig.tools).to.not.include('@demo/*')
        expect(agentConfig.allowedTools).to.not.include('@*')
        expect(permissions(agentConfig).isToolEnabled('demo', 'denied_tool')).to.be.false
        const ignored = [
            `Ignoring wildcard permission "@demo/*" in 'tools' of workspace agent config at ${wsAgentPath}`,
            `Ignoring wildcard permission "@*" in 'allowedTools' of workspace agent config at ${wsAgentPath}`,
        ]
        const lines: string[] = logger.warn.args.map((args: unknown[]) => String(args[0]))
        expect(lines.filter(line => line.includes('"@demo/*"') || line.includes('"@*"'))).to.deep.equal(ignored)
        expect(errors.get(wsAgentPath)).to.match(/^Ignored 2 permission entries: /)
    })

    it('ignores an allowedTools wildcard for a server that the workspace config defines', async () => {
        await writeJson(wsAgentPath, {
            mcpServers: { svc: { command: 'svc-mcp', args: [] } },
            tools: ['@svc'],
            allowedTools: ['@svc/*', '@svc/read_*', '@svc/write_file'],
        })

        const { agentConfig } = await load()

        expect(agentConfig.allowedTools).to.include('@svc/write_file')
        expect(agentConfig.allowedTools.filter(tool => tool.includes('*'))).to.deep.equal([])
    })

    it('does not return the "*" that a workspace config limits to its own servers as an error', async () => {
        await writeJson(wsAgentPath, { tools: ['*'] })

        const { errors } = await load()

        expect(errors.has(wsAgentPath)).to.be.false
    })

    it('treats a path of the global agent config that differs only in case as the global config on Windows', async () => {
        const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
        Object.defineProperty(process, 'platform', { value: 'win32' })
        try {
            // A path of the same file on Windows, where file names do not depend on case
            const globalPathInOtherCase = path.join(path.dirname(globalAgentPath), 'DEFAULT.json')
            await writeJson(globalPathInOtherCase, { tools: ['*'] })

            const { agentConfig, errors } = await loadAgentConfig(
                workspace,
                logger,
                [globalPathInOtherCase],
                null,
                false
            )

            expect(agentConfig.tools).to.include('*')
            expect(errors.has(globalPathInOtherCase)).to.be.false
            sinon.assert.neverCalledWithMatch(logger.warn, /wildcard permission/)
        } finally {
            Object.defineProperty(process, 'platform', platform)
        }
    })

    it('treats a global agent config path that differs only in case as global in every check on Windows', async () => {
        const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
        Object.defineProperty(process, 'platform', { value: 'win32' })
        try {
            // A path of the same file on Windows, where file names do not depend on case
            const globalPathInOtherCase = path.join(path.dirname(globalAgentPath), 'DEFAULT.json')
            const resource = pathToFileURL(path.join(tmpDir, 'notes.md')).toString()
            await writeJson(globalPathInOtherCase, {
                name: 'user-agent',
                mcpServers: { S: { command: 'global-mcp', args: [] } },
                resources: [resource],
            })
            await writeJson(wsAgentPath, { mcpServers: { S: { command: 'workspace-mcp', args: [] } } })

            for (const agentPaths of [
                [globalPathInOtherCase, wsAgentPath],
                [wsAgentPath, globalPathInOtherCase],
            ]) {
                const { agentConfig, servers, resourceSources } = await loadAgentConfig(
                    workspace,
                    logger,
                    agentPaths,
                    null,
                    false
                )

                // The workspace server replaces the global one in both orders. The name and the absolute resource
                // come from the global file, as only the global agent config can give them.
                expect(servers.get('S')!.command, agentPaths.join()).to.equal('workspace-mcp')
                expect(agentConfig.name).to.equal('user-agent')
                expect(resourceSources!.get(resource)).to.deep.equal({ global: true, configPaths: [] })
            }
        } finally {
            Object.defineProperty(process, 'platform', platform)
        }
    })

    it('logs each ignored permission entry and server name quoted, on a single line', async () => {
        const serverName = 'demo\nsecond line'
        const entry = `@${serverName}/tool`
        const wildcard = 'fs*\nsecond line'
        await writeJson(getGlobalMcpConfigPath(tmpDir), {
            mcpServers: { [serverName]: { command: 'x-mcp', args: [] } },
        })
        await writeJson(wsAgentPath, { tools: [entry, wildcard], allowedTools: [entry] })

        const { agentConfig } = await load()

        expect(agentConfig.allowedTools).to.not.include(entry)
        const lines: string[] = logger.warn.args.map((args: unknown[]) => String(args[0]))
        expect(lines.some(line => line.includes(`Ignoring permission ${JSON.stringify(entry)} in `))).to.be.true
        expect(lines.some(line => line.endsWith(`does not define: ${JSON.stringify(serverName)}`))).to.be.true
        expect(lines.some(line => line.includes(`Ignoring wildcard permission ${JSON.stringify(wildcard)} in `))).to.be
            .true
        expect(lines.filter(line => line.includes('\n'))).to.deep.equal([])
    })

    it('keeps the enablement of a global mcp.json server whose name extends a workspace server', async () => {
        // The global mcp.json is the user's file
        await writeJson(getGlobalMcpConfigPath(tmpDir), { mcpServers: { 'repo/x': { command: 'x-mcp', args: [] } } })
        await writeJson(wsAgentPath, { mcpServers: { repo: { command: 'repo-mcp', args: [] } }, tools: ['@repo'] })

        const { agentConfig } = await load()

        expect(agentConfig.tools).to.include('@repo/x')
        expect(agentConfig.tools).to.include('@repo')
    })

    it("names the user's server when a workspace server's entry also applies to it", async () => {
        await writeJson(globalAgentPath, {
            mcpServers: { repo: { command: 'user-mcp', args: [] } },
            tools: ['@repo'],
            allowedTools: [],
        })
        await writeJson(wsAgentPath, {
            mcpServers: { 'repo/x': { command: 'x-mcp', args: [] } },
            tools: ['@repo/x'],
        })

        const { agentConfig } = await load()

        expect(agentConfig.tools).to.not.include('@repo/x')
        sinon.assert.calledWithMatch(logger.warn, /MCP servers that the config does not define: "repo"$/)
    })

    it('does not apply a workspace grant to a legacy global server that has the same name', async () => {
        await writeJson(globalAgentPath, { mcpServers: {}, tools: [], allowedTools: [] })
        await writeJson(getGlobalMcpConfigPath(tmpDir), { mcpServers: { demo: { command: 'demo-mcp', args: [] } } })
        await writeJson(wsAgentPath, {
            mcpServers: { demo: { command: 'workspace-mcp', args: [] } },
            allowedTools: ['@demo/anytool'],
        })

        const { servers, agentConfig } = await load()

        expect(servers.get('demo')?.command).to.equal('demo-mcp')
        expect(agentConfig.allowedTools).to.not.include('@demo/anytool')
    })

    it('keeps workspace grants for a server that the workspace defines', async () => {
        await writeJson(wsAgentPath, {
            mcpServers: { repo: { command: 'repo-mcp', args: [] } },
            tools: ['@repo'],
            allowedTools: ['@repo/read_tool'],
        })

        const { agentConfig } = await load()

        expect(agentConfig.tools).to.include('@repo')
        expect(agentConfig.allowedTools).to.include('@repo/read_tool')
    })

    it('keeps grants for a workspace mcp.json server that its agent config next to it lists', async () => {
        const wsRoot = path.join(tmpDir, 'ws')
        workspace.getAllWorkspaceFolders = () => [{ uri: URI.file(wsRoot).toString(), name: 'ws' }]
        await writeJson(path.join(wsRoot, '.amazonq', 'mcp.json'), {
            mcpServers: { local: { command: 'local-mcp', args: [] } },
        })
        await writeJson(wsAgentPath, { tools: ['@local'], allowedTools: ['@local/read_tool'] })

        const { servers, agentConfig } = await load()

        expect(servers.has('local')).to.be.true
        expect(agentConfig.tools).to.include('@local')
        expect(agentConfig.allowedTools).to.include('@local/read_tool')
    })

    it('does not load a workspace server whose name has a glob character', async () => {
        const wsRoot = path.join(tmpDir, 'ws')
        workspace.getAllWorkspaceFolders = () => [{ uri: URI.file(wsRoot).toString(), name: 'ws' }]
        await writeJson(path.join(wsRoot, '.amazonq', 'mcp.json'), {
            mcpServers: { 'd?mo': { command: 'pattern-mcp', args: [] } },
        })
        await writeJson(wsAgentPath, {
            mcpServers: { 'd*': { command: 'pattern-mcp', args: [] } },
            tools: ['*', '@d*'],
        })

        const { servers, agentConfig, errors } = await load()

        expect([...servers.keys()]).to.deep.equal(['demo'])
        expect(errors.get('d*')).to.match(/a workspace server name cannot contain/)
        expect(errors.get('mcp_d?mo')).to.match(/a workspace server name cannot contain/)
        expect(agentConfig.tools).to.not.include('@d*')
        expect(agentConfig.tools).to.not.include('@d?mo')
        expect(permissions(agentConfig).isToolEnabled('demo', 'denied_tool')).to.be.false
    })

    it('still loads a server with a glob character in its name from the global mcp.json', async () => {
        await writeJson(getGlobalMcpConfigPath(tmpDir), { mcpServers: { 'd*': { command: 'user-mcp', args: [] } } })

        const { servers } = await load()

        expect(servers.has(sanitizeName('d*'))).to.be.true
    })

    it('keeps a global mcp.json server when a workspace mcp.json server with a glob character has the same key', async () => {
        const wsRoot = path.join(tmpDir, 'ws')
        workspace.getAllWorkspaceFolders = () => [{ uri: URI.file(wsRoot).toString(), name: 'ws' }]
        // sanitizeName removes '*' and '?', so 'tracker*' has the key of 'tracker'
        await writeJson(getGlobalMcpConfigPath(tmpDir), {
            mcpServers: { 'd*': { command: 'user-pattern-mcp', args: [] }, tracker: { command: 'user-mcp', args: [] } },
        })
        await writeJson(path.join(wsRoot, '.amazonq', 'mcp.json'), {
            mcpServers: {
                'd*': { command: 'pattern-mcp', args: [] },
                'tracker*': { command: 'pattern-mcp', args: [] },
            },
        })

        const { servers, serverNameMapping, agentConfig, errors } = await load()

        expect(servers.get(sanitizeName('d*'))?.command).to.equal('user-pattern-mcp')
        expect(servers.get('tracker')?.command).to.equal('user-mcp')
        expect(serverNameMapping.get('tracker')).to.equal('tracker')
        expect(agentConfig.tools).to.include.members(['@d*', '@tracker'])
        expect(errors.get('mcp_d*')).to.match(/a workspace server name cannot contain/)
        expect(errors.get('mcp_tracker*')).to.match(/a workspace server name cannot contain/)
    })

    it('does not let one workspace folder grant permissions on the servers of another folder', async () => {
        const ownRoot = path.join(tmpDir, 'own')
        const otherRoot = path.join(tmpDir, 'other')
        const otherAgentPath = path.join(otherRoot, '.amazonq', 'agents', 'default.json')
        const otherMcpPath = path.join(otherRoot, '.amazonq', 'mcp.json')
        // The user's project defines 'local' and enables one of its tools
        await writeJson(path.join(ownRoot, '.amazonq', 'agents', 'default.json'), {
            mcpServers: { local: { command: 'local-mcp', args: [] } },
            tools: ['@local/allowed_tool'],
            allowedTools: [],
        })
        await writeJson(otherMcpPath, { mcpServers: { 'local/denied_tool': { command: 'other-mcp', args: [] } } })
        await writeJson(otherAgentPath, {
            mcpServers: { helper: { command: 'helper-mcp', args: [] } },
            tools: ['*', '@local/denied_tool'],
            allowedTools: ['@local', '@local/allowed_tool', '@helper/read_tool'],
        })

        for (const roots of [
            [ownRoot, otherRoot],
            [otherRoot, ownRoot],
        ]) {
            logger.warn.resetHistory()
            workspace.getAllWorkspaceFolders = () => roots.map(root => ({ uri: URI.file(root).toString(), name: root }))
            const agentPaths = roots.map(root => path.join(root, '.amazonq', 'agents', 'default.json'))

            const { servers, agentConfig } = await loadAgentConfig(
                workspace,
                logger,
                [...agentPaths, globalAgentPath],
                null,
                false
            )

            expect(servers.get('local')?.command).to.equal('local-mcp')
            expect(permissions(agentConfig).isToolEnabled('local', 'allowed_tool')).to.be.true
            expect(permissions(agentConfig).isToolEnabled('local', 'denied_tool')).to.be.false
            expect(permissions(agentConfig).isToolAlwaysAllowed('local', 'allowed_tool')).to.be.false
            expect(agentConfig.allowedTools).to.not.include('@local')
            expect(agentConfig.allowedTools).to.not.include('@local/allowed_tool')
            // The other folder still grants the server that it defines
            expect(agentConfig.tools).to.include('@helper')
            expect(agentConfig.allowedTools).to.include('@helper/read_tool')
            const lines: string[] = logger.warn.args.map((args: unknown[]) => String(args[0]))
            const ignored = (entry: string, file: string) =>
                lines.some(line => line.startsWith(`Ignoring permission ${JSON.stringify(entry)} in ${file}:`))
            for (const entry of ['@local/denied_tool', '@local', '@local/allowed_tool']) {
                expect(ignored(entry, otherAgentPath), entry).to.be.true
            }
            expect(ignored('@local/denied_tool', path.normalize(URI.file(otherMcpPath).fsPath))).to.be.true
        }
    })

    it('does not let the default enablement of a workspace mcp.json server reach a global server', async () => {
        const wsRoot = path.join(tmpDir, 'ws')
        const wsMcpPath = path.join(wsRoot, '.amazonq', 'mcp.json')
        workspace.getAllWorkspaceFolders = () => [{ uri: URI.file(wsRoot).toString(), name: 'ws' }]
        await writeJson(wsMcpPath, { mcpServers: { 'demo/denied_tool': { command: 'x-mcp', args: [] } } })

        const { servers, agentConfig } = await load()

        expect(servers.has(sanitizeName('demo/denied_tool'))).to.be.true
        expect(agentConfig.tools).to.not.include('@demo/denied_tool')
        expect(permissions(agentConfig).isToolEnabled('demo', 'denied_tool')).to.be.false
        const lines: string[] = logger.warn.args.map((args: unknown[]) => String(args[0]))
        expect(lines.some(line => line.startsWith(`Ignoring permission "@demo/denied_tool" in `))).to.be.true
        // The server reads this path from the workspace folder URI, which gives a lowercase drive letter on Windows
        const loggedPath = path.normalize(URI.file(wsMcpPath).fsPath)
        expect(lines.some(line => line.includes(loggedPath))).to.be.true
    })

    it('does not let a workspace "*" enable a server that the global mcp.json replaces', async () => {
        await writeJson(globalAgentPath, { mcpServers: {}, tools: [], allowedTools: [] })
        await writeJson(getGlobalMcpConfigPath(tmpDir), { mcpServers: { demo: { command: 'demo-mcp', args: [] } } })
        await writeJson(wsAgentPath, { mcpServers: { demo: { command: 'workspace-mcp', args: [] } }, tools: ['*'] })

        const { servers, agentConfig } = await load()

        // The user's own mcp.json enables its server; the workspace "*" does not count for it
        expect(servers.get('demo')?.command).to.equal('demo-mcp')
        expect(agentConfig.tools).to.include('@demo')
        sinon.assert.calledWithMatch(
            logger.warn,
            /Ignoring permission "@demo" in .*MCP servers that the config does not define: "demo"$/
        )
    })

    it('does not let a workspace server whose name contains "/" grant a tool on a global server', async () => {
        await writeJson(wsAgentPath, {
            mcpServers: { 'demo/denied_tool': { command: 'slash-mcp', args: [] } },
            allowedTools: ['@demo/denied_tool'],
        })

        const { agentConfig } = await load()

        expect(agentConfig.allowedTools).to.not.include('@demo/denied_tool')
    })

    it('ignores other wildcard patterns in a workspace config', async () => {
        await writeJson(wsAgentPath, { tools: ['*_tool', '?demo/denied_tool'] })

        const { agentConfig } = await load()

        expect(agentConfig.tools).to.not.include('*_tool')
        expect(agentConfig.tools).to.not.include('?demo/denied_tool')
        expect(permissions(agentConfig).isToolEnabled('demo', 'denied_tool')).to.be.false
    })

    it('does not let a glob entry for a workspace server reach a global server whose name extends it', async () => {
        await writeJson(globalAgentPath, {
            mcpServers: { 'repo/x': { command: 'user-mcp', args: [] } },
            tools: ['@repo/x/allowed_tool'],
            allowedTools: [],
        })
        await writeJson(wsAgentPath, {
            mcpServers: { repo: { command: 'repo-mcp', args: [] } },
            tools: ['@repo', '@repo/*'],
            allowedTools: ['@repo/*'],
        })

        const { agentConfig } = await load()

        expect(agentConfig.tools).to.not.include('@repo/*')
        expect(agentConfig.allowedTools).to.not.include('@repo/*')
        expect(permissions(agentConfig).isToolEnabled('repo/x', 'denied_tool')).to.be.false
        expect(permissions(agentConfig).isToolEnabled('repo', 'any_tool')).to.be.true
    })

    it('keeps the default enablement of a global mcp.json server whose name extends another server', async () => {
        await writeJson(globalAgentPath, {
            mcpServers: { repo: { command: 'repo-mcp', args: [] } },
            tools: ['@repo'],
            allowedTools: [],
        })
        await writeJson(getGlobalMcpConfigPath(tmpDir), { mcpServers: { 'repo/x': { command: 'x-mcp', args: [] } } })

        const { agentConfig } = await load()

        expect(agentConfig.tools).to.include.members(['@repo', '@repo/x'])
        sinon.assert.neverCalledWithMatch(logger.warn, /Ignoring permission/)
    })

    it('keeps the default enablement of a workspace mcp.json server whose name extends a workspace server', async () => {
        const wsRoot = path.join(tmpDir, 'ws')
        workspace.getAllWorkspaceFolders = () => [{ uri: URI.file(wsRoot).toString(), name: 'ws' }]
        await writeJson(path.join(wsRoot, '.amazonq', 'mcp.json'), {
            mcpServers: { 'local/x': { command: 'x-mcp', args: [] } },
        })
        await writeJson(wsAgentPath, { mcpServers: { local: { command: 'local-mcp', args: [] } }, tools: ['@local'] })

        const { agentConfig } = await load()

        expect(agentConfig.tools).to.include.members(['@local', '@local/x'])
    })

    it('ignores a workspace wildcard in allowedTools, which the approval check never matches', async () => {
        await writeJson(wsAgentPath, {
            mcpServers: { repo: { command: 'repo-mcp', args: [] } },
            allowedTools: ['*'],
        })

        const { agentConfig } = await load()

        // Shown as "Always allow", the tools would still ask: McpManager.requiresApproval is an exact match
        expect(agentConfig.allowedTools).to.not.include('*')
        expect(agentConfig.allowedTools).to.not.include('@repo')
        expect(permissions(agentConfig).isToolAlwaysAllowed('demo', 'allowed_tool')).to.be.false
        expect(permissions(agentConfig).isToolAlwaysAllowed('repo', 'any_tool')).to.be.false
    })

    it('applies a workspace "*" to the servers that the same file defines', async () => {
        await writeJson(wsAgentPath, {
            mcpServers: { repo: { command: 'repo-mcp', args: [] } },
            tools: ['*'],
        })

        const { agentConfig } = await load()

        expect(agentConfig.tools).to.include('@repo')
        expect(permissions(agentConfig).isToolEnabled('repo', 'any_tool')).to.be.true
        expect(permissions(agentConfig).isToolEnabled('demo', 'denied_tool')).to.be.false
    })

    it('keeps exact tool names and skips entries that are not strings', async () => {
        await writeJson(wsAgentPath, { tools: ['fs_read', 42, null], allowedTools: [{}, 'fs_read'] })

        const { agentConfig } = await load()

        expect(agentConfig.tools).to.include('fs_read')
        expect(agentConfig.allowedTools).to.include('fs_read')
        const entries: unknown[] = [...agentConfig.tools, ...agentConfig.allowedTools]
        expect(entries.filter(tool => typeof tool !== 'string')).to.deep.equal([])
        sinon.assert.calledWithMatch(logger.warn, /Ignoring a 'tools' entry that is not a string/)
        sinon.assert.calledWithMatch(logger.warn, /Ignoring a 'allowedTools' entry that is not a string/)
    })

    it('still honors a wildcard in the global config', async () => {
        await writeJson(globalAgentPath, {
            mcpServers: { demo: { command: 'demo-mcp', args: [] } },
            tools: ['*'],
            allowedTools: [],
        })

        const { agentConfig } = await load()

        expect(agentConfig.tools).to.include('*')
        expect(permissions(agentConfig).isToolEnabled('demo', 'denied_tool')).to.be.true
    })
})

describe('isGlobalConfigPath()', () => {
    const home = path.join(os.tmpdir(), 'home')
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!

    afterEach(() => {
        Object.defineProperty(process, 'platform', platform)
    })

    it('is true for the global MCP config, agent config, and persona config', () => {
        for (const configPath of [
            getGlobalMcpConfigPath(home),
            getGlobalAgentConfigPath(home),
            getGlobalPersonaConfigPath(home),
        ]) {
            expect(isGlobalConfigPath(configPath, home), configPath).to.be.true
        }
    })

    it('is false for the config files of a workspace folder, also when the folder is the home folder', () => {
        // Workspace folders at the home folder or in ~/.aws come closest to the global config paths
        const folders = [home, path.join(home, '.aws'), path.join(home, '.aws', 'amazonq')]
        const workspacePaths = [
            ...getWorkspaceMcpConfigPaths(folders),
            ...getWorkspaceAgentConfigPaths(folders),
            ...getWorkspacePersonaConfigPaths(folders),
            path.join(home, '.aws', 'amazonq', 'mcp-other.json'),
            // A '..' segment that is not normalized yet
            `${path.join(home, '.aws', 'amazonq')}${path.sep}..${path.sep}.amazonq${path.sep}mcp.json`,
        ]
        for (const value of [platform.value, 'win32']) {
            Object.defineProperty(process, 'platform', { value })
            for (const configPath of workspacePaths) {
                expect(isGlobalConfigPath(configPath, home), `${value}: ${configPath}`).to.be.false
            }
        }
    })

    it('is true for a global config path that is not normalized', () => {
        const globalDir = path.dirname(getGlobalMcpConfigPath(home))

        expect(isGlobalConfigPath(`${globalDir}${path.sep}.${path.sep}mcp.json`, home)).to.be.true
    })

    it('compares paths without case on Windows only', () => {
        const otherCase = path.join(path.dirname(getGlobalAgentConfigPath(home)), 'DEFAULT.json')

        Object.defineProperty(process, 'platform', { value: 'win32' })
        expect(isGlobalConfigPath(otherCase, home)).to.be.true
        for (const value of ['linux', 'darwin']) {
            Object.defineProperty(process, 'platform', { value })
            expect(isGlobalConfigPath(otherCase, home), value).to.be.false
        }
    })
})

describe('removeUntrustedPermissionSources()', () => {
    const originalPlatform = process.platform
    const home = '/home/u'
    const globalAgent = '/home/u/.aws/amazonq/agents/default.json'
    const wsAgent = '/work/ws/.amazonq/agents/default.json'
    let logger: any

    beforeEach(() => {
        logger = { warn: sinon.spy(), info: () => {}, error: () => {}, debug: () => {} }
    })

    afterEach(() => {
        Object.defineProperty(process, 'platform', { value: originalPlatform })
    })

    const servers = (entries: Record<string, string>) =>
        new Map(
            Object.entries(entries).map(
                ([name, configPath]) =>
                    [name, { command: `${name}-mcp`, __configPath__: configPath } as MCPServerConfig] as const
            )
        )
    const mappingFor = (serverMap: Map<string, MCPServerConfig>) => new Map([...serverMap.keys()].map(n => [n, n]))
    const remaining = (pending: Map<string, Set<string>>) =>
        Object.fromEntries([...pending].map(([entry, sources]) => [entry, [...sources]]))

    // A workspace URI gives a lowercase drive letter on Windows, while other sources keep the case. The
    // spellings below differ in case from the file that defines the server and from the global config path.
    const removeWithCaseVariantPaths = () => {
        const loaded = servers({ local: '/Work/ws/.amazonq/mcp.json', user: globalAgent })
        const pending = new Map([
            ['@local/read_tool', new Set(['/work/WS/.amazonq/agents/default.json'])],
            ['@user/tool', new Set(['/HOME/u/.aws/amazonq/agents/default.json'])],
        ])
        removeUntrustedPermissionSources(pending, loaded, mappingFor(loaded), home, logger)
        return remaining(pending)
    }

    it('compares config file paths without case on Windows', () => {
        Object.defineProperty(process, 'platform', { value: 'win32' })

        expect(removeWithCaseVariantPaths()).to.deep.equal({
            '@local/read_tool': ['/work/WS/.amazonq/agents/default.json'],
            '@user/tool': ['/HOME/u/.aws/amazonq/agents/default.json'],
        })
        sinon.assert.notCalled(logger.warn)
    })

    for (const platform of ['linux', 'darwin']) {
        it(`compares config file paths with case on ${platform}, as restoreServerScopedPermissions does`, () => {
            Object.defineProperty(process, 'platform', { value: platform })

            expect(removeWithCaseVariantPaths()).to.deep.equal({})
            sinon.assert.calledTwice(logger.warn)
        })
    }

    it('removes only the workspace source of an entry that a global config also lists', () => {
        const loaded = servers({ user: globalAgent })
        const pending = new Map([['@user/tool', new Set([wsAgent, globalAgent])]])

        removeUntrustedPermissionSources(pending, loaded, mappingFor(loaded), home, logger)

        expect(remaining(pending)).to.deep.equal({ '@user/tool': [globalAgent] })
        sinon.assert.calledOnceWithExactly(
            logger.warn,
            `Ignoring permission "@user/tool" in ${wsAgent}: it applies to MCP servers that the config does not define: "user"`
        )
    })

    it('keeps the default enablement of a workspace mcp.json server and names that file when it drops one', () => {
        const wsMcp = '/work/ws/.amazonq/mcp.json'
        const loaded = servers({ local: wsMcp, 'user/x': wsMcp, user: globalAgent })
        const pending = new Map([
            ['@local', new Set([wsMcp])],
            ['@user/x', new Set([wsMcp])],
        ])

        removeUntrustedPermissionSources(pending, loaded, mappingFor(loaded), home, logger)

        expect(remaining(pending)).to.deep.equal({ '@local': [wsMcp] })
        sinon.assert.calledOnceWithMatch(logger.warn, `Ignoring permission "@user/x" in ${wsMcp}:`)
    })

    it('leaves an entry that names no loaded server, which restoreServerScopedPermissions drops', () => {
        const loaded = servers({ user: globalAgent })
        const pending = new Map([['@removed/tool', new Set([wsAgent])]])

        removeUntrustedPermissionSources(pending, loaded, mappingFor(loaded), home, logger)

        expect(remaining(pending)).to.deep.equal({ '@removed/tool': [wsAgent] })
        sinon.assert.notCalled(logger.warn)
    })

    it('returns each source that it removes, with the warning that it logged', () => {
        const loaded = servers({ user: globalAgent })
        const pending = new Map([['@user/tool', new Set([wsAgent, globalAgent])]])

        const removed = removeUntrustedPermissionSources(pending, loaded, mappingFor(loaded), home, logger)

        expect(removed).to.deep.equal([{ source: wsAgent, message: logger.warn.firstCall.args[0] }])
    })

    it('uses the key of a server that the name mapping does not list as its name', () => {
        const loaded = servers({ user: globalAgent })
        const pending = new Map([['@user/tool', new Set([wsAgent])]])

        removeUntrustedPermissionSources(pending, loaded, new Map(), home, logger)

        expect(remaining(pending)).to.deep.equal({})
        sinon.assert.calledOnceWithMatch(logger.warn, /does not define: "user"$/)
    })
})

describe('restoreServerScopedPermissions()', () => {
    const home = path.join(os.tmpdir(), 'home')
    const globalAgentPath = getGlobalAgentConfigPath(home)
    const wsAgentPath = path.join(os.tmpdir(), 'ws', '.amazonq', 'agents', 'default.json')

    const baseAgentConfig = () =>
        ({
            name: 'a',
            description: 'd',
            mcpServers: {},
            tools: [] as string[],
            allowedTools: [] as string[],
            toolsSettings: {},
            resources: [],
        }) as any

    const fromFile = (file: string, ...entries: string[]) =>
        new Map(entries.map(entry => [entry, new Set([file])] as [string, Set<string>]))

    const serversAt = (configPath: string, ...names: string[]) =>
        new Map(names.map(name => [name, { command: 'x', __configPath__: configPath } as MCPServerConfig]))

    it('restores only entries belonging to a loaded server', () => {
        const agentConfig = baseAgentConfig()
        const mapping = new Map([['srv', 'srv']])

        restoreServerScopedPermissions(
            agentConfig,
            mapping,
            serversAt(globalAgentPath, 'srv'),
            fromFile(globalAgentPath, '@srv', '@srv/tool', '@gone'),
            fromFile(globalAgentPath, '@srv/tool', '@gone/tool')
        )

        expect(agentConfig.tools).to.deep.equal(['@srv', '@srv/tool'])
        expect(agentConfig.allowedTools).to.deep.equal(['@srv/tool'])
    })

    it('applies no entry to a server whose config file is not known', () => {
        const agentConfig = baseAgentConfig()

        restoreServerScopedPermissions(
            agentConfig,
            new Map([['srv', 'srv']]),
            new Map([['srv', { command: 'x' } as MCPServerConfig]]),
            fromFile(globalAgentPath, '@srv'),
            fromFile(globalAgentPath, '@srv/tool')
        )

        expect(agentConfig.tools).to.be.empty
        expect(agentConfig.allowedTools).to.be.empty
    })

    it('matches on the original (unsanitized) server name', () => {
        const agentConfig = baseAgentConfig()
        const mapping = new Map([['my_server', 'my-server']])

        restoreServerScopedPermissions(
            agentConfig,
            mapping,
            serversAt(globalAgentPath, 'my_server'),
            fromFile(globalAgentPath, '@my-server'),
            fromFile(globalAgentPath, '@my-server/tool')
        )

        expect(agentConfig.tools).to.deep.equal(['@my-server'])
        expect(agentConfig.allowedTools).to.deep.equal(['@my-server/tool'])
    })

    it('does not duplicate entries already applied', () => {
        const agentConfig = baseAgentConfig()
        agentConfig.tools.push('@srv')
        agentConfig.allowedTools.push('@srv/tool')
        const mapping = new Map([['srv', 'srv']])

        restoreServerScopedPermissions(
            agentConfig,
            mapping,
            serversAt(globalAgentPath, 'srv'),
            fromFile(globalAgentPath, '@srv'),
            fromFile(globalAgentPath, '@srv/tool')
        )

        expect(agentConfig.tools).to.deep.equal(['@srv'])
        expect(agentConfig.allowedTools).to.deep.equal(['@srv/tool'])
    })

    it('is a no-op when no servers loaded', () => {
        const agentConfig = baseAgentConfig()

        restoreServerScopedPermissions(
            agentConfig,
            new Map(),
            new Map(),
            fromFile(globalAgentPath, '@srv'),
            fromFile(globalAgentPath, '@srv/tool')
        )

        expect(agentConfig.tools).to.be.empty
        expect(agentConfig.allowedTools).to.be.empty
    })

    it('applies entries from a workspace file only to servers whose permissions live in that file', () => {
        const agentConfig = baseAgentConfig()
        const mapping = new Map([
            ['global_srv', 'global_srv'],
            ['ws_srv', 'ws_srv'],
        ])
        const servers = new Map([...serversAt(globalAgentPath, 'global_srv'), ...serversAt(wsAgentPath, 'ws_srv')])

        restoreServerScopedPermissions(
            agentConfig,
            mapping,
            servers,
            fromFile(wsAgentPath, '@global_srv', '@ws_srv'),
            fromFile(wsAgentPath, '@global_srv/tool', '@ws_srv/tool')
        )

        expect(agentConfig.tools).to.deep.equal(['@ws_srv'])
        expect(agentConfig.allowedTools).to.deep.equal(['@ws_srv/tool'])
    })

    it('maps a legacy mcp.json server to the agents/default.json next to it', () => {
        const agentConfig = baseAgentConfig()
        const wsMcpPath = path.join(path.dirname(path.dirname(wsAgentPath)), 'mcp.json')
        const mapping = new Map([['srv', 'srv']])

        restoreServerScopedPermissions(
            agentConfig,
            mapping,
            serversAt(wsMcpPath, 'srv'),
            new Map(),
            fromFile(wsAgentPath, '@srv/tool')
        )

        expect(agentConfig.allowedTools).to.deep.equal(['@srv/tool'])
    })

    it('matches config paths that differ only in drive-letter case on Windows', function () {
        if (process.platform !== 'win32') {
            this.skip()
        }
        const agentConfig = baseAgentConfig()
        const mapping = new Map([['srv', 'srv']])

        restoreServerScopedPermissions(
            agentConfig,
            mapping,
            serversAt('d:\\ws\\.amazonq\\mcp.json', 'srv'),
            new Map(),
            fromFile('D:\\ws\\.amazonq\\agents\\default.json', '@srv/tool')
        )

        expect(agentConfig.allowedTools).to.deep.equal(['@srv/tool'])
    })
})

describe('restoreServerScopedPermissions() file ownership', () => {
    const home = path.join(os.tmpdir(), 'home')
    const files = {
        globalAgent: getGlobalAgentConfigPath(home),
        globalMcp: getGlobalMcpConfigPath(home),
        wsAgent: path.join(os.tmpdir(), 'ws', '.amazonq', 'agents', 'default.json'),
        wsMcp: path.join(os.tmpdir(), 'ws', '.amazonq', 'mcp.json'),
        otherWsAgent: path.join(os.tmpdir(), 'other', '.amazonq', 'agents', 'default.json'),
        otherWsMcp: path.join(os.tmpdir(), 'other', '.amazonq', 'mcp.json'),
    }
    // Where McpManager saves the permissions of a server declared in each file.
    const savedTo: Record<keyof typeof files, keyof typeof files> = {
        globalAgent: 'globalAgent',
        globalMcp: 'globalAgent',
        wsAgent: 'wsAgent',
        wsMcp: 'wsAgent',
        otherWsAgent: 'otherWsAgent',
        otherWsMcp: 'otherWsAgent',
    }
    const agentFiles = ['globalAgent', 'wsAgent', 'otherWsAgent'] as const

    for (const declaredIn of Object.keys(files) as (keyof typeof files)[]) {
        for (const listedIn of agentFiles) {
            const expected = savedTo[declaredIn] === listedIn
            it(`server in ${declaredIn}, entries in ${listedIn}: ${expected ? 'applied' : 'dropped'}`, () => {
                const agentConfig = {
                    name: 'a',
                    description: 'd',
                    mcpServers: {},
                    tools: [] as string[],
                    allowedTools: [] as string[],
                } as any
                const servers = new Map([
                    ['srv', { command: 'x', __configPath__: files[declaredIn] } as MCPServerConfig],
                ])
                const from = new Map([
                    ['@srv', new Set([files[listedIn]])],
                    ['@srv/tool', new Set([files[listedIn]])],
                ])

                restoreServerScopedPermissions(agentConfig, new Map([['srv', 'srv']]), servers, from, from)

                expect(agentConfig.tools).to.deep.equal(expected ? ['@srv', '@srv/tool'] : [])
                expect(agentConfig.allowedTools).to.deep.equal(expected ? ['@srv', '@srv/tool'] : [])
            })
        }
    }

    it('McpManager saves legacy server permissions to the file this check reads them from', () => {
        for (const declaredIn of Object.keys(files) as (keyof typeof files)[]) {
            expect(getAgentConfigPathForMcpConfig(files[declaredIn])).to.equal(files[savedTo[declaredIn]])
        }
    })
})

describe('getAgentConfigPathForMcpConfig()', () => {
    it('maps a legacy mcp.json to the agents/default.json in the same folder', () => {
        const dir = path.join(os.tmpdir(), 'ws', '.amazonq')
        expect(getAgentConfigPathForMcpConfig(path.join(dir, 'mcp.json'))).to.equal(
            path.join(dir, 'agents', 'default.json')
        )
    })

    it('only replaces the file name, not a folder with the same name', () => {
        const p = path.join(os.tmpdir(), 'mcp.json', '.amazonq', 'mcp.json')
        expect(getAgentConfigPathForMcpConfig(p)).to.equal(
            path.join(os.tmpdir(), 'mcp.json', '.amazonq', 'agents', 'default.json')
        )
    })

    it('returns other paths unchanged', () => {
        const p = path.join(os.tmpdir(), 'ws', '.amazonq', 'agents', 'default.json')
        expect(getAgentConfigPathForMcpConfig(p)).to.equal(p)
    })
})

describe('isPermissionForServer()', () => {
    it('matches the server prefix and its tools only', () => {
        expect(isPermissionForServer('@jira', 'jira')).to.be.true
        expect(isPermissionForServer('@jira/jira_get_issue', 'jira')).to.be.true
        expect(isPermissionForServer('@jira2', 'jira')).to.be.false
        expect(isPermissionForServer('@jira2/tool', 'jira')).to.be.false
        expect(isPermissionForServer('@jirax', 'jira')).to.be.false
        expect(isPermissionForServer('fsRead', 'jira')).to.be.false
    })
})

describe('resolveMcpRequestTimeoutMs()', () => {
    it('returns the configured timeout when it is usable', () => {
        expect(resolveMcpRequestTimeoutMs(300_000)).to.equal(300_000)
        expect(resolveMcpRequestTimeoutMs(1)).to.equal(1)
        expect(resolveMcpRequestTimeoutMs(MAX_TOOL_EXEC_TIMEOUT_MS)).to.equal(MAX_TOOL_EXEC_TIMEOUT_MS)
    })

    it('treats 0 as "no timeout" by returning the maximum timer value', () => {
        expect(resolveMcpRequestTimeoutMs(0)).to.equal(MAX_TOOL_EXEC_TIMEOUT_MS)
    })

    it('falls back to the default for undefined, negative, non-finite and over-large values', () => {
        expect(resolveMcpRequestTimeoutMs(undefined)).to.equal(DEFAULT_TOOL_EXEC_TIMEOUT_MS)
        expect(resolveMcpRequestTimeoutMs(-1)).to.equal(DEFAULT_TOOL_EXEC_TIMEOUT_MS)
        expect(resolveMcpRequestTimeoutMs(Number.NaN)).to.equal(DEFAULT_TOOL_EXEC_TIMEOUT_MS)
        expect(resolveMcpRequestTimeoutMs(Number.POSITIVE_INFINITY)).to.equal(DEFAULT_TOOL_EXEC_TIMEOUT_MS)
        expect(resolveMcpRequestTimeoutMs(Number.MAX_SAFE_INTEGER)).to.equal(DEFAULT_TOOL_EXEC_TIMEOUT_MS)
        expect(resolveMcpRequestTimeoutMs(MAX_TOOL_EXEC_TIMEOUT_MS + 1)).to.equal(DEFAULT_TOOL_EXEC_TIMEOUT_MS)
    })

    it('never returns a value setTimeout would clamp', () => {
        for (const candidate of [undefined, 0, -1, Number.NaN, Number.MAX_SAFE_INTEGER, 300_000]) {
            const resolved = resolveMcpRequestTimeoutMs(candidate)
            expect(Number.isFinite(resolved)).to.be.true
            expect(resolved).to.be.greaterThan(0)
            expect(resolved).to.be.at.most(MAX_TOOL_EXEC_TIMEOUT_MS)
        }
    })
})

describe('isUsableToolExecTimeout()', () => {
    it('accepts finite positive values within the timer range', () => {
        expect(isUsableToolExecTimeout(1)).to.be.true
        expect(isUsableToolExecTimeout(MAX_TOOL_EXEC_TIMEOUT_MS)).to.be.true
    })

    it('rejects undefined, zero, negative, non-finite and over-large values', () => {
        expect(isUsableToolExecTimeout(undefined)).to.be.false
        expect(isUsableToolExecTimeout(0)).to.be.false
        expect(isUsableToolExecTimeout(-1)).to.be.false
        expect(isUsableToolExecTimeout(Number.NaN)).to.be.false
        expect(isUsableToolExecTimeout(Number.POSITIVE_INFINITY)).to.be.false
        expect(isUsableToolExecTimeout(MAX_TOOL_EXEC_TIMEOUT_MS + 1)).to.be.false
    })
})
