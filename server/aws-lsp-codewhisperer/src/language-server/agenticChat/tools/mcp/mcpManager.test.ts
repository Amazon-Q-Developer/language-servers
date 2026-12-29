/*!
 * Copyright Amazon.com, Inc. or its affiliates.
 * All Rights Reserved. SPDX-License-Identifier: Apache-2.0
 */

import { expect } from 'chai'
import * as sinon from 'sinon'
import { AGENT_TOOLS_CHANGED, AuthIntent, MCP_SERVER_STATUS_CHANGED, McpManager } from './mcpManager'
import * as mcpUtils from './mcpUtils'
import { McpPermissionType, McpServerStatus, type MCPServerConfig, type MCPServerPermission } from './mcpTypes'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { ProfileStatusMonitor } from './profileStatusMonitor'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { pathToFileURL } from 'url'

const fakeLogging = {
    log: () => {},
    info: () => {},
    warn: (_message: string) => {},
    error: () => {},
    debug: () => {},
}
const fakeWorkspace = {
    fs: {
        exists: (_: string) => Promise.resolve(false),
        readFile: (_: string) => Promise.resolve(Buffer.from('{}')),
        writeFile: (_: string, _d: string) => Promise.resolve(),
        getUserHomeDir: () => '',
        mkdir: (_: string, __: any) => Promise.resolve(),
    },
    getUserHomeDir: () => '',
    getAllWorkspaceFolders: () => [{ uri: '/fake/workspace' }],
}
const features = {
    logging: fakeLogging,
    workspace: fakeWorkspace,
    lsp: {},
    telemetry: { emitMetric: () => {} },
    credentialsProvider: { getConnectionMetadata: () => ({}) },
    runtime: { serverInfo: { version: '1.0.0' } },
    agent: {
        getBuiltInToolNames: () => [
            'fsRead',
            'fsWrite',
            'executeBash',
            'listDirectory',
            'fileSearch',
            'codeReview',
            'displayFindings',
        ],
    },
} as any

function stubAgentConfig(): sinon.SinonStub {
    return sinon.stub(mcpUtils, 'loadAgentConfig').resolves({
        servers: new Map(),
        serverNameMapping: new Map(),
        errors: new Map(),
        agentConfig: {
            name: 'test-agent',
            description: 'Test agent',
            mcpServers: {},
            tools: [],
            allowedTools: [],
            toolsSettings: {},
            includedFiles: [],
            resources: [],
        },
    })
}

/** A stub of a config write check that allows the write and returns the path that it is given */
async function returnCheckedPath(_workspace: unknown, _logging: unknown, configPath: string): Promise<string> {
    return configPath
}

/**
 * Waits until every server init mutex that exists when it is called is unlocked, such as the mutex of a start that
 * waits for a consent prompt
 */
async function waitForServerStarts(mgr: any): Promise<void> {
    await Promise.all([...mgr.serverInitMutexes.values()].map((mutex: any) => mutex.waitForUnlock()))
}

/** Whether the promise has settled. A test checks it before an await, so a wait that never ends fails the test */
function trackSettled(promise: Promise<unknown>): () => boolean {
    let settled = false
    promise.then(
        () => (settled = true),
        () => (settled = true)
    )
    return () => settled
}

/** Runs fn with process.platform set to platform, and restores process.platform after it */
async function withPlatform<T>(platform: NodeJS.Platform, fn: () => Promise<T>): Promise<T> {
    const original = Object.getOwnPropertyDescriptor(process, 'platform')!
    Object.defineProperty(process, 'platform', { ...original, value: platform })
    try {
        return await fn()
    } finally {
        Object.defineProperty(process, 'platform', original)
    }
}

function stubInitOneServer(): sinon.SinonStub {
    return sinon.stub(McpManager.prototype as any, 'initOneServer' as keyof McpManager).callsFake(async function (
        this: any,
        ...args: any[]
    ) {
        const serverName = args[0] as string
        this.clients.set(serverName, new Client({ name: 'stub', version: '0.0.0' }))
        this.mcpTools.push({
            serverName,
            toolName: 'tool1',
            description: 'desc',
            inputSchema: {},
        })
        ;(this as any).setState(serverName, 'ENABLED', 1)
    })
}

describe('init()', () => {
    let loadStub: sinon.SinonStub

    afterEach(async () => {
        sinon.restore()
        try {
            await McpManager.instance.close()
        } catch {}
    })

    it('returns the same instance', async () => {
        loadStub = stubAgentConfig()

        const m1 = await McpManager.init([], features)
        const m2 = await McpManager.init([], features)
        expect(m1).to.equal(m2)
    })
})

describe('getResourceSources()', () => {
    let loadStub: sinon.SinonStub

    afterEach(async () => {
        sinon.restore()
        try {
            await McpManager.instance.close()
        } catch {}
    })

    it('returns the agent configs that list each resource, as the agent config loader found them', async () => {
        const resourceSources = new Map([['file://docs/rules.md', { global: false, configPaths: ['/ws/a.json'] }]])
        loadStub = sinon.stub(mcpUtils, 'loadAgentConfig').resolves({
            servers: new Map(),
            serverNameMapping: new Map(),
            errors: new Map(),
            agentConfig: {
                name: 'test-agent',
                description: 'Test agent',
                mcpServers: {},
                tools: [],
                allowedTools: [],
                toolsSettings: {},
                resources: ['file://docs/rules.md'],
            },
            resourceSources,
        })

        const mgr = await McpManager.init([], features)
        await mgr.discoverAllServers()

        expect(loadStub.called).to.be.true
        expect(mgr.getResources()).to.deep.equal(['file://docs/rules.md'])
        expect(mgr.getResourceSources()).to.deep.equal(resourceSources)
    })
})

describe('getAllTools()', () => {
    let loadStub: sinon.SinonStub

    afterEach(async () => {
        sinon.restore()
        try {
            await McpManager.instance.close()
        } catch {}
    })

    it('returns empty array when no servers', async () => {
        loadStub = stubAgentConfig()

        const mgr = await McpManager.init([], features)
        expect(mgr.getAllTools()).to.be.an('array').that.is.empty
    })
})

describe('callTool()', () => {
    let loadStub: sinon.SinonStub
    let initOneStub: sinon.SinonStub
    let callToolStub: sinon.SinonStub

    const enabledCfg: MCPServerConfig = {
        command: 'c',
        args: [],
        env: {},
        timeout: 0,
        disabled: false,
        __configPath__: 'p.json',
    }

    beforeEach(() => {
        initOneStub = stubInitOneServer()
        callToolStub = sinon.stub(Client.prototype as any, 'callTool' as any).resolves('ok' as any)
    })

    afterEach(async () => {
        sinon.restore()
        try {
            await McpManager.instance.close()
        } catch {}
    })

    it('throws when server is unknown', async () => {
        loadStub = stubAgentConfig()
        const mgr = await McpManager.init([], features)

        try {
            await mgr.callTool('nope', 'foo', {})
            throw new Error('should have thrown')
        } catch (err: any) {
            expect(err.message).to.equal("MCP: server 'nope' is not configured")
        }
    })

    it('throws when server is disabled', async () => {
        const disabledCfg: MCPServerConfig = {
            command: 'c',
            args: [],
            env: {},
            timeout: 0,
            disabled: true,
            __configPath__: 'p.json',
        }

        loadStub = sinon.stub(mcpUtils, 'loadAgentConfig').resolves({
            servers: new Map([['s1', disabledCfg]]),
            serverNameMapping: new Map(),
            errors: new Map(),
            agentConfig: {
                name: 'test-agent',
                description: 'Test agent',
                mcpServers: { s1: disabledCfg },
                tools: ['@s1'],
                allowedTools: [],
                toolsSettings: {},
                includedFiles: [],
                resources: [],
            },
        })
        const mgr = await McpManager.init(['p.json'], features)
        // Call discoverAllServers to properly initialize the server
        await mgr.discoverAllServers()

        try {
            await mgr.callTool('s1', 'tool1', {})
            throw new Error('should have thrown')
        } catch (err: any) {
            expect(err.message).to.equal("MCP: server 's1' is disabled")
        }
    })

    it('invokes underlying client.callTool', async () => {
        loadStub = sinon.stub(mcpUtils, 'loadAgentConfig').resolves({
            servers: new Map([['s1', enabledCfg]]),
            serverNameMapping: new Map(),
            errors: new Map(),
            agentConfig: {
                name: 'test-agent',
                description: 'Test agent',
                mcpServers: { s1: enabledCfg },
                tools: ['@s1'],
                allowedTools: [],
                toolsSettings: {},
                includedFiles: [],
                resources: [],
            },
        })
        const mgr = await McpManager.init(['p.json'], features)
        // Call discoverAllServers to properly initialize the server
        await mgr.discoverAllServers()
        ;(mgr as any).clients.set('s1', new Client({ name: 'x', version: 'v' }))

        const res = await mgr.callTool('s1', 'tool1', { foo: 1 })
        expect(callToolStub.calledOnceWith({ name: 'tool1', arguments: { foo: 1 } })).to.be.true
        expect(res).to.equal('ok')
    })

    describe('request timeout passthrough', () => {
        const initWithTimeout = async (timeout: number | undefined) => {
            const cfg: MCPServerConfig = { ...enabledCfg, timeout } as MCPServerConfig
            loadStub = sinon.stub(mcpUtils, 'loadAgentConfig').resolves({
                servers: new Map([['s1', cfg]]),
                serverNameMapping: new Map(),
                errors: new Map(),
                agentConfig: {
                    name: 'test-agent',
                    description: 'Test agent',
                    mcpServers: { s1: cfg },
                    tools: ['@s1'],
                    allowedTools: [],
                    toolsSettings: {},
                    includedFiles: [],
                    resources: [],
                },
            })
            const mgr = await McpManager.init(['p.json'], features)
            await mgr.discoverAllServers()
            ;(mgr as any).clients.set('s1', new Client({ name: 'x', version: 'v' }))
            return mgr
        }

        const optionsOfFirstCall = () => callToolStub.firstCall.args[2]

        it('forwards the configured timeout to the SDK so it is not capped at 60s', async () => {
            const mgr = await initWithTimeout(300_000)

            await mgr.callTool('s1', 'tool1', {})

            expect(optionsOfFirstCall()).to.deep.equal({ timeout: 300_000 })
        })

        it('forwards the default timeout when none is configured', async () => {
            const mgr = await initWithTimeout(undefined)

            await mgr.callTool('s1', 'tool1', {})

            expect(optionsOfFirstCall()).to.deep.equal({ timeout: mcpUtils.DEFAULT_TOOL_EXEC_TIMEOUT_MS })
        })

        it('maps timeout 0 to the maximum timer value instead of the SDK default', async () => {
            const mgr = await initWithTimeout(0)

            await mgr.callTool('s1', 'tool1', {})

            const options = optionsOfFirstCall()
            expect(options).to.deep.equal({ timeout: mcpUtils.MAX_TOOL_EXEC_TIMEOUT_MS })
            // Must stay a finite value setTimeout can honour, otherwise the deadline fires at once.
            expect(Number.isFinite(options.timeout)).to.be.true
        })

        it('falls back to the default and warns on an unusable timeout', async () => {
            const spyWarn = sinon.spy(fakeLogging, 'warn')
            const mgr = await initWithTimeout(-5)

            await mgr.callTool('s1', 'tool1', {})

            expect(optionsOfFirstCall()).to.deep.equal({ timeout: mcpUtils.DEFAULT_TOOL_EXEC_TIMEOUT_MS })
            expect(spyWarn.calledOnce).to.be.true
            expect(spyWarn.firstCall.args[0]).to.contain('invalid timeout')
        })

        it('falls back to the default when the timeout exceeds the maximum timer value', async () => {
            const mgr = await initWithTimeout(mcpUtils.MAX_TOOL_EXEC_TIMEOUT_MS + 1)

            await mgr.callTool('s1', 'tool1', {})

            expect(optionsOfFirstCall()).to.deep.equal({ timeout: mcpUtils.DEFAULT_TOOL_EXEC_TIMEOUT_MS })
        })
    })

    it('times out and logs error', async () => {
        const timeoutCfg = { ...enabledCfg, timeout: 1 }
        loadStub = sinon.stub(mcpUtils, 'loadAgentConfig').resolves({
            servers: new Map([['s1', timeoutCfg]]),
            serverNameMapping: new Map(),
            errors: new Map(),
            agentConfig: {
                name: 'test-agent',
                description: 'Test agent',
                mcpServers: { s1: timeoutCfg },
                tools: ['@s1'],
                allowedTools: [],
                toolsSettings: {},
                includedFiles: [],
                resources: [],
            },
        })
        const mgr = await McpManager.init(['p.json'], features)
        // Call discoverAllServers to properly initialize the server
        await mgr.discoverAllServers()

        callToolStub.resetBehavior()
        callToolStub.returns(new Promise(() => {}) as any)
        const spyErr = sinon.spy(fakeLogging, 'error')

        try {
            await mgr.callTool('s1', 'tool1', {})
            throw new Error('Expected callTool to throw on timeout')
        } catch (e: any) {
            expect(e.code).to.equal('MCPToolExecTimeout')
        }
        expect(spyErr.calledOnce).to.be.true
    })
})

describe('addServer()', () => {
    let loadStub: sinon.SinonStub
    let initOneStub: sinon.SinonStub
    let saveServerSpecificAgentConfigStub: sinon.SinonStub

    beforeEach(async () => {
        sinon.restore()
        try {
            await McpManager.instance.close()
        } catch {}
        loadStub = stubAgentConfig()
        initOneStub = stubInitOneServer()
        saveServerSpecificAgentConfigStub = sinon.stub(mcpUtils, 'saveServerSpecificAgentConfig').resolves()
        sinon.stub(mcpUtils, 'checkAgentConfigWrite').callsFake(returnCheckedPath)
    })

    afterEach(async () => {
        sinon.restore()
        try {
            await McpManager.instance.close()
        } catch {}
    })

    it('persists config and initializes', async () => {
        const mgr = await McpManager.init([], features)
        // Ensure registry mode is not active and agentConfig is initialized
        ;(mgr as any).registryService = undefined
        ;(mgr as any).agentConfig = {
            name: 'test-agent',
            description: 'Test agent',
            mcpServers: {},
            tools: [],
            allowedTools: [],
            toolsSettings: {},
            includedFiles: [],
            resources: [],
        }

        const newCfg: MCPServerConfig = {
            command: 'c2',
            args: ['a'],
            env: { X: '1' },
            timeout: 0,
            disabled: false,
            __configPath__: 'path.json',
        }

        await mgr.addServer('newS', newCfg, 'path.json')

        expect(saveServerSpecificAgentConfigStub.calledOnce).to.be.true
        expect(initOneStub.called).to.be.true
    })

    it('persists and initializes an HTTP server', async () => {
        loadStub.resolves({
            servers: new Map(),
            serverNameMapping: new Map(),
            errors: new Map(),
            agentConfig: {
                name: 'test-agent',
                description: 'Test agent',
                mcpServers: {},
                tools: [],
                allowedTools: [],
                toolsSettings: {},
                includedFiles: [],
                resources: [],
            },
        })
        const mgr = await McpManager.init([], features)
        // Ensure registry mode is not active and agentConfig is initialized
        ;(mgr as any).registryService = undefined
        ;(mgr as any).agentConfig = {
            name: 'test-agent',
            description: 'Test agent',
            mcpServers: {},
            tools: [],
            allowedTools: [],
            toolsSettings: {},
            includedFiles: [],
            resources: [],
        }

        const httpCfg: MCPServerConfig = {
            url: 'https://api.example.com/mcp',
            headers: { Authorization: 'Bearer 123' },
            timeout: 0,
            disabled: false,
            __configPath__: 'http.json',
        }

        await mgr.addServer('httpSrv', httpCfg, 'http.json')

        expect(saveServerSpecificAgentConfigStub.calledOnce).to.be.true
        expect(initOneStub.called).to.be.true
    })
})

describe('addServer() of a legacy server', () => {
    afterEach(async () => {
        sinon.restore()
        try {
            await McpManager.instance.close()
        } catch {}
    })

    it('does not write through an mcp.json that links to a file outside the workspace folder', async function () {
        stubAgentConfig()
        const initOneStub = stubInitOneServer()
        const saveStub = sinon.stub(mcpUtils, 'saveServerSpecificAgentConfig').resolves()
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'add-mcp-json-link-'))
        try {
            const workspaceDir = path.join(root, 'repo')
            const target = path.join(root, 'outside.json')
            fs.mkdirSync(path.join(workspaceDir, '.amazonq'), { recursive: true })
            const original = JSON.stringify({ mcpServers: {}, other: 'kept' })
            fs.writeFileSync(target, original)
            const mcpPath = path.join(workspaceDir, '.amazonq', 'mcp.json')
            try {
                fs.symlinkSync(target, mcpPath, 'file')
            } catch (e) {
                // A file link on Windows can need a privilege that the test may not have
                if (process.platform === 'win32') {
                    this.skip()
                }
                throw e
            }
            const linkedFeatures = {
                ...features,
                workspace: {
                    ...features.workspace,
                    fs: {
                        ...features.workspace.fs,
                        getUserHomeDir: () => path.join(root, 'home'),
                        readFile: (p: string) => fs.promises.readFile(p),
                        writeFile: (p: string, d: string) => fs.promises.writeFile(p, d),
                        mkdir: (p: string, o: any) => fs.promises.mkdir(p, o),
                    },
                    getAllWorkspaceFolders: () => [{ uri: pathToFileURL(workspaceDir).href, name: 'ws' }],
                },
            }
            const mgr = await McpManager.init([], linkedFeatures)
            ;(mgr as any).registryService = undefined

            let error: unknown
            try {
                await mgr.addServer('newS', { command: 'c', __configPath__: mcpPath } as MCPServerConfig, mcpPath, true)
            } catch (e) {
                error = e
            }

            expect(error).to.be.instanceOf(mcpUtils.ConfigWriteRefusedError)
            expect(mgr.getServerState('newS')).to.be.undefined
            expect(fs.readFileSync(target, 'utf-8')).to.equal(original)
            expect(mgr.getAllServerConfigs().has('newS')).to.be.false
            sinon.assert.notCalled(saveStub)
            sinon.assert.notCalled(initOneStub)
        } finally {
            fs.rmSync(root, { recursive: true, force: true })
        }
    })
})

describe('addServer() tool entries in the agent config', () => {
    let tmpDir: string
    let mcpJsonPath: string
    let agentPath: string

    const readAgentConfig = () => JSON.parse(fs.readFileSync(agentPath, 'utf8'))

    async function startManager(tools: string[], allowedTools: string[]): Promise<any> {
        const wsRoot = path.join(tmpDir, 'ws')
        const mgr: any = await McpManager.init([], {
            ...features,
            workspace: {
                fs: {
                    exists: (p: string) => Promise.resolve(fs.existsSync(p)),
                    readFile: (p: string) => Promise.resolve(Buffer.from(fs.readFileSync(p))),
                    writeFile: (p: string, d: string) => Promise.resolve(fs.writeFileSync(p, d)),
                    mkdir: (d: string, opts: any) => Promise.resolve(fs.mkdirSync(d, { recursive: opts?.recursive })),
                    getUserHomeDir: () => path.join(tmpDir, 'home'),
                },
                getUserHomeDir: () => path.join(tmpDir, 'home'),
                getAllWorkspaceFolders: () => [{ uri: pathToFileURL(wsRoot).href, name: 'ws' }],
            },
        } as any)
        mgr.registryService = undefined
        mgr.agentConfig = {
            name: 'default',
            description: '',
            mcpServers: {},
            tools: [...tools],
            allowedTools: [...allowedTools],
            toolsSettings: {},
            resources: [],
        }
        return mgr
    }

    beforeEach(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcpAddToolEntries-'))
        const amazonq = path.join(tmpDir, 'ws', '.amazonq')
        fs.mkdirSync(path.join(amazonq, 'agents'), { recursive: true })
        mcpJsonPath = path.join(amazonq, 'mcp.json')
        agentPath = path.join(amazonq, 'agents', 'default.json')
        fs.writeFileSync(mcpJsonPath, JSON.stringify({ mcpServers: {} }))
        fs.writeFileSync(agentPath, JSON.stringify({ tools: ['@other'], allowedTools: [] }))
        sinon.stub(ProfileStatusMonitor, 'getMcpState').returns(true)
        stubInitOneServer()
    })

    afterEach(async () => {
        sinon.restore()
        try {
            await McpManager.instance.close()
        } catch {}
        fs.rmSync(tmpDir, { recursive: true, force: true })
    })

    for (const legacy of [false, true]) {
        const configPath = () => (legacy ? mcpJsonPath : agentPath)
        const source = legacy ? 'an mcp.json' : 'an agent config'
        // The server's own entry is in its mcp.json for a legacy server, and in the agent config otherwise
        const expectServerEntryOnDisk = () => {
            const mcpServers = JSON.parse(fs.readFileSync(configPath(), 'utf8')).mcpServers
            expect(mcpServers.y).to.include({ command: 'uvx' })
            if (legacy) {
                expect(readAgentConfig().mcpServers?.y).to.be.undefined
            }
        }

        it(`adds the whole-server tools entry for a server from ${source} with no tools entry`, async () => {
            const mgr = await startManager(['@other'], [])

            await mgr.addServer('y', { command: 'uvx', args: [] }, configPath(), legacy)

            expect(mgr.agentConfig.tools).to.deep.equal(['@other', '@y'])
            expect(readAgentConfig().tools).to.deep.equal(['@other', '@y'])
            expect(readAgentConfig().allowedTools).to.deep.equal([])
            expectServerEntryOnDisk()
        })

        it(`with keepToolEntries, saves a server from ${source} with no tool entries with none`, async () => {
            const mgr = await startManager(['@other'], [])

            await mgr.addServer('y', { command: 'uvx', args: [] }, configPath(), legacy, { keepToolEntries: true })

            expect(mgr.agentConfig.tools).to.deep.equal(['@other'])
            expect(mgr.agentConfig.allowedTools).to.deep.equal([])
            expect(readAgentConfig().tools).to.deep.equal(['@other'])
            expect(readAgentConfig().allowedTools).to.deep.equal([])
            expect(mgr.getAllServerConfigs().get('y')).to.include({ command: 'uvx' })
            expectServerEntryOnDisk()
        })

        it(`with keepToolEntries, saves the tool entries of a server from ${source} as they are`, async () => {
            const mgr = await startManager(['@other', '@y/t1', '@y/t3'], ['@y/t1'])

            await mgr.addServer('y', { command: 'uvx', args: [] }, configPath(), legacy, { keepToolEntries: true })

            expect(mgr.agentConfig.tools).to.deep.equal(['@other', '@y/t1', '@y/t3'])
            expect(mgr.agentConfig.allowedTools).to.deep.equal(['@y/t1'])
            expect(readAgentConfig().tools).to.deep.equal(['@other', '@y/t1', '@y/t3'])
            expect(readAgentConfig().allowedTools).to.deep.equal(['@y/t1'])
            expectServerEntryOnDisk()
        })
    }
})

describe('removeServer()', () => {
    let loadStub: sinon.SinonStub
    let saveServerSpecificAgentConfigStub: sinon.SinonStub
    let checkAgentConfigWriteStub: sinon.SinonStub
    let checkMcpConfigWriteStub: sinon.SinonStub
    let existsStub: sinon.SinonStub
    let readFileStub: sinon.SinonStub
    let writeFileStub: sinon.SinonStub
    let mkdirStub: sinon.SinonStub
    let getWorkspaceMcpConfigPathsStub: sinon.SinonStub
    let getGlobalMcpConfigPathStub: sinon.SinonStub

    beforeEach(() => {
        loadStub = stubAgentConfig()
        saveServerSpecificAgentConfigStub = sinon.stub(mcpUtils, 'saveServerSpecificAgentConfig').resolves()
        checkAgentConfigWriteStub = sinon.stub(mcpUtils, 'checkAgentConfigWrite').callsFake(returnCheckedPath)
        checkMcpConfigWriteStub = sinon.stub(mcpUtils, 'checkMcpConfigWrite').callsFake(returnCheckedPath)
        existsStub = sinon.stub(fakeWorkspace.fs, 'exists').resolves(true)
        readFileStub = sinon
            .stub(fakeWorkspace.fs, 'readFile')
            .resolves(Buffer.from(JSON.stringify({ mcpServers: { x: {} } })))
        writeFileStub = sinon.stub(fakeWorkspace.fs, 'writeFile').resolves()
        mkdirStub = sinon.stub(fakeWorkspace.fs, 'mkdir').resolves()
        getWorkspaceMcpConfigPathsStub = sinon
            .stub(mcpUtils, 'getWorkspaceMcpConfigPaths')
            .returns(['ws1/config.json', 'ws2/config.json'])
        getGlobalMcpConfigPathStub = sinon.stub(mcpUtils, 'getGlobalMcpConfigPath').returns('global/config.json')
    })

    afterEach(async () => {
        sinon.restore()
        try {
            await McpManager.instance.close()
        } catch {}
    })

    it('shuts client and cleans state', async () => {
        const mgr = await McpManager.init([], features)
        const dummy = new Client({ name: 'c', version: 'v' })
        ;(mgr as any).clients.set('x', dummy)
        ;(mgr as any).mcpServers.set('x', {
            command: '',
            args: [],
            env: {},
            timeout: 0,
            disabled: false,
            __configPath__: 'c.json',
        } as MCPServerConfig)
        ;(mgr as any).serverNameMapping.set('x', 'x')
        ;(mgr as any).agentConfig = {
            name: 'test-agent',
            description: 'Test agent',
            mcpServers: { x: {} },
            tools: ['@x'],
            allowedTools: [],
            toolsSettings: {},
            includedFiles: [],
            resources: [],
        }

        await mgr.removeServer('x')
        expect(saveServerSpecificAgentConfigStub.calledOnce).to.be.true
        expect((mgr as any).clients.has('x')).to.be.false
    })

    it('removes server from agent config', async () => {
        const mgr = await McpManager.init([], features)
        const dummy = new Client({ name: 'c', version: 'v' })
        ;(mgr as any).clients.set('x', dummy)
        ;(mgr as any).mcpServers.set('x', {
            command: '',
            args: [],
            env: {},
            timeout: 0,
            disabled: false,
            __configPath__: 'c.json',
        } as MCPServerConfig)
        ;(mgr as any).serverNameMapping.set('x', 'x')
        ;(mgr as any).agentConfig = {
            name: 'test-agent',
            description: 'Test agent',
            mcpServers: { x: {} },
            tools: ['@x'],
            allowedTools: [],
            toolsSettings: {},
            includedFiles: [],
            resources: [],
        }

        await mgr.removeServer('x')

        // Verify that saveServerSpecificAgentConfig was called
        expect(saveServerSpecificAgentConfigStub.calledOnce).to.be.true
        expect((mgr as any).clients.has('x')).to.be.false

        // Verify server was removed from agent config
        expect((mgr as any).agentConfig.mcpServers).to.not.have.property('x')
        expect((mgr as any).agentConfig.tools).to.not.include('@x')
    })

    describe('when a config file that the removal writes may not be written', () => {
        const reason = 'The agent config was not saved because it is outside the workspace folder'

        async function removeWithRefusedSave(configPath: string, refusingCheck: sinon.SinonStub) {
            const mgr = await McpManager.init([], features)
            const client = new Client({ name: 'c', version: 'v' })
            const close = sinon.stub(client, 'close').resolves()
            ;(mgr as any).clients.set('x', client)
            ;(mgr as any).mcpServers.set('x', {
                command: 'c',
                args: [],
                env: {},
                timeout: 0,
                disabled: false,
                __configPath__: configPath,
            } as MCPServerConfig)
            ;(mgr as any).serverNameMapping.set('x', 'x')
            ;(mgr as any).agentConfig = {
                name: 'test-agent',
                description: 'Test agent',
                mcpServers: { x: {} },
                tools: ['@x'],
                allowedTools: ['@x/tool'],
                toolsSettings: {},
                includedFiles: [],
                resources: [],
            }
            ;(mgr as any).setState('x', McpServerStatus.ENABLED, 1)
            const statusEvents: string[] = []
            mgr.events.on(MCP_SERVER_STATUS_CHANGED, (_server: string, state: { status: string }) =>
                statusEvents.push(state.status)
            )
            refusingCheck.rejects(new mcpUtils.ConfigWriteRefusedError(reason))

            let error: unknown
            try {
                await mgr.removeServer('x')
            } catch (e) {
                error = e
            }
            return { mgr, close, error, statusEvents }
        }

        it('throws the refusal and leaves the server running with its state and tools', async () => {
            const { mgr, close, error, statusEvents } = await removeWithRefusedSave('c.json', checkAgentConfigWriteStub)

            expect(error).to.be.instanceOf(mcpUtils.ConfigWriteRefusedError)
            expect((error as Error).message).to.equal(reason)
            sinon.assert.notCalled(close)
            sinon.assert.notCalled(saveServerSpecificAgentConfigStub)
            expect((mgr as any).clients.has('x')).to.be.true
            expect(mgr.getAllServerConfigs().has('x')).to.be.true
            expect((mgr as any).agentConfig.tools).to.deep.equal(['@x'])
            expect((mgr as any).agentConfig.allowedTools).to.deep.equal(['@x/tool'])
            // A refused write is not a server failure
            expect(mgr.getServerState('x')).to.deep.equal({
                status: McpServerStatus.ENABLED,
                toolsCount: 1,
                lastError: undefined,
            })
            expect(statusEvents).to.deep.equal([])
        })

        it('checks the mcp.json of a legacy server and the agent config next to it, and writes neither', async () => {
            const mcpPath = path.join('ws', '.amazonq', 'mcp.json')
            const { error } = await removeWithRefusedSave(mcpPath, checkAgentConfigWriteStub)

            expect((error as Error)?.message).to.equal(reason)
            sinon.assert.calledOnceWithMatch(checkMcpConfigWriteStub, sinon.match.any, sinon.match.any, mcpPath)
            sinon.assert.calledOnceWithMatch(
                checkAgentConfigWriteStub,
                sinon.match.any,
                sinon.match.any,
                path.join('ws', '.amazonq', 'agents', 'default.json')
            )
            sinon.assert.notCalled(saveServerSpecificAgentConfigStub)
            sinon.assert.notCalled(writeFileStub)
        })

        it('leaves a legacy server as it was when its mcp.json may not be written', async () => {
            const mcpPath = path.join('ws', '.amazonq', 'mcp.json')
            const { mgr, close, error, statusEvents } = await removeWithRefusedSave(mcpPath, checkMcpConfigWriteStub)

            expect(error).to.be.instanceOf(mcpUtils.ConfigWriteRefusedError)
            sinon.assert.notCalled(close)
            sinon.assert.notCalled(readFileStub)
            sinon.assert.notCalled(writeFileStub)
            sinon.assert.notCalled(saveServerSpecificAgentConfigStub)
            expect(mgr.getAllServerConfigs().has('x')).to.be.true
            expect(mgr.getServerState('x')?.status).to.equal(McpServerStatus.ENABLED)
            expect(statusEvents).to.deep.equal([])
        })
    })

    it('does not write through an mcp.json that links to a file outside the workspace folder', async function () {
        checkMcpConfigWriteStub.restore()
        checkAgentConfigWriteStub.restore()
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-json-link-'))
        try {
            const workspaceDir = path.join(root, 'repo')
            const target = path.join(root, 'outside.json')
            // The agent config folder is a real folder in the workspace, so only the mcp.json check can refuse
            fs.mkdirSync(path.join(workspaceDir, '.amazonq', 'agents'), { recursive: true })
            // Any JSON file that the user can write, here one that looks like an MCP config
            const original = JSON.stringify({ mcpServers: { x: { command: 'c' } }, other: 'kept' })
            fs.writeFileSync(target, original)
            try {
                fs.symlinkSync(target, path.join(workspaceDir, '.amazonq', 'mcp.json'), 'file')
            } catch (e) {
                // A file link on Windows can need a privilege that the test may not have
                if (process.platform === 'win32') {
                    this.skip()
                }
                throw e
            }
            const linkedFeatures = {
                ...features,
                workspace: {
                    ...features.workspace,
                    fs: {
                        ...features.workspace.fs,
                        getUserHomeDir: () => path.join(root, 'home'),
                        readFile: (p: string) => fs.promises.readFile(p),
                        writeFile: (p: string, d: string) => fs.promises.writeFile(p, d),
                        mkdir: (p: string, o: any) => fs.promises.mkdir(p, o),
                    },
                    getAllWorkspaceFolders: () => [{ uri: pathToFileURL(workspaceDir).href, name: 'ws' }],
                },
            }
            const mgr = await McpManager.init([], linkedFeatures)
            ;(mgr as any).mcpServers.set('x', {
                command: 'c',
                __configPath__: path.join(workspaceDir, '.amazonq', 'mcp.json'),
            } as MCPServerConfig)
            ;(mgr as any).serverNameMapping.set('x', 'x')

            let error: unknown
            try {
                await mgr.removeServer('x')
            } catch (e) {
                error = e
            }

            expect(error).to.be.instanceOf(mcpUtils.ConfigWriteRefusedError)
            expect((error as Error).message).to.match(/^The MCP config ".*" was not saved because /)
            expect(fs.readFileSync(target, 'utf-8')).to.equal(original)
            expect(mgr.getAllServerConfigs().has('x')).to.be.true
        } finally {
            fs.rmSync(root, { recursive: true, force: true })
        }
    })

    describe('of a workspace folder that left the workspace', () => {
        let root: string
        let agentPath: string
        let folders: { uri: string; name: string }[]
        let realFeatures: any
        let mgr: McpManager
        const agentConfig = {
            name: 'agent',
            description: '',
            mcpServers: { x: { type: 'registry', timeout: 5000 }, y: { command: 'd' } },
            tools: ['@x', '@y'],
            allowedTools: [],
            toolsSettings: {},
            resources: [],
        }
        const readAgentConfig = () => JSON.parse(fs.readFileSync(agentPath, 'utf-8'))
        const checkAgentConfig = async () => {
            try {
                return await mcpUtils.checkAgentConfigWrite(realFeatures.workspace, features.logging, agentPath)
            } catch (e) {
                return e
            }
        }

        beforeEach(async () => {
            checkMcpConfigWriteStub.restore()
            checkAgentConfigWriteStub.restore()
            saveServerSpecificAgentConfigStub.restore()
            root = fs.mkdtempSync(path.join(os.tmpdir(), 'removed-folder-'))
            const workspaceDir = path.join(root, 'repo')
            agentPath = path.join(workspaceDir, '.amazonq', 'agents', 'default.json')
            fs.mkdirSync(path.dirname(agentPath), { recursive: true })
            fs.writeFileSync(agentPath, JSON.stringify(agentConfig))
            folders = [{ uri: pathToFileURL(workspaceDir).href, name: 'ws' }]
            realFeatures = {
                ...features,
                // The consent prompt of a reinstall is answered with Allow
                lsp: { window: { showMessageRequest: sinon.stub().resolves({ title: 'Allow for this server' }) } },
                workspace: {
                    ...features.workspace,
                    fs: {
                        ...features.workspace.fs,
                        getUserHomeDir: () => path.join(root, 'home'),
                        exists: (p: string) => Promise.resolve(fs.existsSync(p)),
                        readFile: (p: string) => fs.promises.readFile(p),
                        writeFile: (p: string, d: string) => fs.promises.writeFile(p, d),
                        mkdir: (p: string, o: any) => fs.promises.mkdir(p, o),
                    },
                    getAllWorkspaceFolders: () => folders,
                },
            }
            const discovered = (config: Partial<MCPServerConfig>): MCPServerConfig =>
                ({ args: [], env: {}, timeout: 0, disabled: false, ...config, __configPath__: agentPath }) as any
            // As the loader builds a registry server: the converted registry entry, and the timeout of the file entry
            const registryServerX: MCPServerConfig = {
                url: 'https://example.com/mcp',
                __configPath__: agentPath,
                __registryServer__: true,
                __cachedVersion__: '1.0.0',
                timeout: 5000,
            }
            loadStub.resolves({
                servers: new Map([
                    ['x', registryServerX],
                    ['y', discovered({ command: 'd' })],
                ]),
                serverNameMapping: new Map([
                    ['x', 'x'],
                    ['y', 'y'],
                ]),
                errors: new Map(),
                agentConfig: JSON.parse(JSON.stringify(agentConfig)),
            })
            stubInitOneServer()
            mgr = await McpManager.init([agentPath], realFeatures)
            await mgr.discoverAllServers()
            // The folder leaves the workspace folder list. The test does not apply the folder change to McpManager,
            // which keeps the servers that it loaded from that folder.
            folders = []
        })

        afterEach(() => {
            fs.rmSync(root, { recursive: true, force: true })
        })

        it('deletes its servers in that folder, which stays writable until McpManager closes', async () => {
            await mgr.removeServer('x')
            await mgr.removeServer('y')

            expect(readAgentConfig().mcpServers).to.deep.equal({})
            expect(readAgentConfig().tools).to.deep.equal([])
            // No server of that folder is left, but a discovered one counts until close
            expect(await checkAgentConfig()).to.equal(fs.realpathSync.native(agentPath))
            await mgr.close(true)
            expect(await checkAgentConfig()).to.be.instanceOf(mcpUtils.ConfigWriteRefusedError)
        })

        /** Reinstalls a server with version 2.0.0 as a periodic registry sync does */
        async function reinstallAtVersion2(name: string): Promise<boolean> {
            ;(mgr as any).isPeriodicSync = true
            try {
                return await (mgr as any).reinstallServer(name, name, {
                    name,
                    version: '2.0.0',
                    remotes: [{ type: 'streamable-http', url: 'https://example.com/mcp' }],
                })
            } finally {
                ;(mgr as any).isPeriodicSync = false
            }
        }

        it('reinstalls the only registry server of that folder there, so the folder keeps it', async () => {
            await mgr.removeServer('y')

            expect(await reinstallAtVersion2('x')).to.be.true

            sinon.assert.calledOnce(realFeatures.lsp.window.showMessageRequest)
            // The reinstall keeps the timeout that the user set on the running server
            expect(readAgentConfig().mcpServers).to.deep.equal({ x: { type: 'registry', timeout: 5000 } })
            expect(readAgentConfig().tools).to.deep.equal(['@x'])
            expect(mgr.getAllServerConfigs().get('x')?.__configPath__).to.equal(agentPath)
            expect(mgr.getAllServerConfigs().get('x')?.__cachedVersion__).to.equal('2.0.0')
        })

        it('reinstalls there a registry server that was added to that folder after discovery', async () => {
            // A folder with no server at discovery, which gets one during the session and then leaves
            const otherDir = path.join(root, 'other-repo')
            const otherAgentPath = path.join(otherDir, '.amazonq', 'agents', 'default.json')
            fs.mkdirSync(otherDir)
            folders = [{ uri: pathToFileURL(otherDir).href, name: 'other' }]
            await mgr.addRegistryServer('z', { url: 'https://example.com/mcp' } as MCPServerConfig, otherAgentPath)
            folders = []

            expect(await reinstallAtVersion2('z')).to.be.true

            sinon.assert.calledOnce(realFeatures.lsp.window.showMessageRequest)
            const saved = JSON.parse(fs.readFileSync(otherAgentPath, 'utf-8'))
            expect(saved.mcpServers).to.deep.equal({ z: { type: 'registry' } })
            expect(saved.tools.filter((tool: string) => tool.startsWith('@'))).to.deep.equal(['@z'])
            expect(mgr.getAllServerConfigs().get('z')?.__configPath__).to.equal(otherAgentPath)
            expect(mgr.getAllServerConfigs().get('z')?.__cachedVersion__).to.equal('2.0.0')
        })
    })
})

describe('mutateConfigFile()', () => {
    let existsStub: sinon.SinonStub
    let readFileStub: sinon.SinonStub
    let writeFileStub: sinon.SinonStub
    let mkdirStub: sinon.SinonStub
    let checkMcpConfigWriteStub: sinon.SinonStub
    let mgr: McpManager

    beforeEach(async () => {
        sinon.restore()
        stubAgentConfig()
        checkMcpConfigWriteStub = sinon.stub(mcpUtils, 'checkMcpConfigWrite').callsFake(returnCheckedPath)
        existsStub = sinon.stub(fakeWorkspace.fs, 'exists').resolves(true)
        readFileStub = sinon
            .stub(fakeWorkspace.fs, 'readFile')
            .resolves(Buffer.from(JSON.stringify({ mcpServers: { test: {} } })))
        writeFileStub = sinon.stub(fakeWorkspace.fs, 'writeFile').resolves()
        mkdirStub = sinon.stub(fakeWorkspace.fs, 'mkdir').resolves()
        mgr = await McpManager.init([], features)
    })

    afterEach(async () => {
        sinon.restore()
        try {
            await McpManager.instance.close()
        } catch {}
    })

    it('reads, mutates, and writes config file', async () => {
        // Access the private method using type assertion
        const mutateConfigFile = (mgr as any).mutateConfigFile.bind(mgr)

        await mutateConfigFile('test/path.json', (json: any) => {
            json.mcpServers.newServer = { command: 'test' }
            delete json.mcpServers.test
        })

        expect(readFileStub.calledOnce).to.be.true
        expect(writeFileStub.calledOnce).to.be.true

        // Verify the content was modified correctly
        const writtenContent = JSON.parse(writeFileStub.firstCall.args[1])
        expect(writtenContent.mcpServers).to.have.property('newServer')
        expect(writtenContent.mcpServers).to.not.have.property('test')
    })

    it('creates new config file if it does not exist', async () => {
        existsStub.resolves(false)
        readFileStub.rejects({ code: 'ENOENT' })

        // Access the private method using type assertion
        const mutateConfigFile = (mgr as any).mutateConfigFile.bind(mgr)

        await mutateConfigFile('test/path.json', (json: any) => {
            json.mcpServers.newServer = { command: 'test' }
        })

        expect(mkdirStub.calledOnce).to.be.true
        expect(writeFileStub.calledOnce).to.be.true

        // Verify the content was created correctly
        const writtenContent = JSON.parse(writeFileStub.firstCall.args[1])
        expect(writtenContent.mcpServers).to.have.property('newServer')
    })

    it('logs the file that it reads and writes, and the requested path when the write check resolved another', async () => {
        const requested = path.join('ws', '.amazonq', 'mcp.json')
        const resolved = path.join('real', 'mcp.json')
        checkMcpConfigWriteStub.resolves(resolved)
        const info: sinon.SinonSpy = sinon.spy(fakeLogging, 'info')
        const debug: sinon.SinonSpy = sinon.spy(fakeLogging, 'debug')
        const mutateConfigFile = (mgr as any).mutateConfigFile.bind(mgr)

        await mutateConfigFile(requested, () => {})

        sinon.assert.calledWith(readFileStub, resolved)
        sinon.assert.calledWith(writeFileStub, resolved)
        sinon.assert.calledWith(info, `Updating MCP config file: ${resolved} (requested as ${requested})`)
        sinon.assert.calledWith(debug, `MCP config file write complete: ${resolved} (requested as ${requested})`)
    })

    it('logs a failed update with the file and the requested path', async () => {
        const requested = path.join('ws', '.amazonq', 'mcp.json')
        const resolved = path.join('real', 'mcp.json')
        checkMcpConfigWriteStub.resolves(resolved)
        writeFileStub.rejects(new Error('disk full'))
        const error: sinon.SinonSpy = sinon.spy(fakeLogging, 'error')
        const mutateConfigFile = (mgr as any).mutateConfigFile.bind(mgr)

        await mutateConfigFile(requested, () => {}).catch(() => undefined)

        sinon.assert.calledWith(
            error,
            `MCP: failed to update config at ${resolved} (requested as ${requested}): disk full`
        )
    })

    for (const [kind, text, detail] of [
        ['an unquoted value', '{"mcpServers":{"a":{"env":{"API_KEY":sk-live-ABCDEF123456}}}}', ''],
        ['a missing comma', '{\n  "mcpServers": {}\n  "env": "sk-live-ABCDEF123456"\n}', ': line 3, column 3'],
    ]) {
        it(`throws and logs a SyntaxError for an mcp.json with ${kind}, which names the file and holds no text from it`, async () => {
            const requested = path.join('ws', '.amazonq', 'mcp.json')
            const resolved = path.join('real', 'mcp.json')
            checkMcpConfigWriteStub.resolves(resolved)
            readFileStub.resolves(Buffer.from(text))
            const error: sinon.SinonSpy = sinon.spy(fakeLogging, 'error')
            const mutator = sinon.spy()
            const mutateConfigFile = (mgr as any).mutateConfigFile.bind(mgr)

            const thrown = await mutateConfigFile(requested, mutator).then(
                () => undefined,
                (e: unknown) => e
            )

            const message = `The MCP config ${JSON.stringify(resolved)} is not valid JSON${detail}`
            expect(thrown).to.be.instanceOf(SyntaxError)
            expect((thrown as Error).message).to.equal(message)
            sinon.assert.notCalled(mutator)
            sinon.assert.notCalled(writeFileStub)
            sinon.assert.calledOnceWithExactly(
                error,
                `MCP: failed to update config at ${resolved} (requested as ${requested}): ${message}`
            )
        })
    }

    it('logs a failed undo of an mcp.json entry with the file and the requested path', async () => {
        const requested = path.join('ws', '.amazonq', 'mcp.json')
        const resolved = path.join('real', 'mcp.json')
        checkMcpConfigWriteStub.resolves(resolved)
        writeFileStub.rejects(new Error('disk full'))
        const warn: sinon.SinonSpy = sinon.spy(fakeLogging, 'warn')

        await (mgr as any).restoreMcpConfigEntry(requested, 'x', { command: 'c' })

        sinon.assert.calledWith(
            warn,
            `MCP: could not undo the change of 'x' in ${resolved} (requested as ${requested}): Error: disk full`
        )
    })

    it('reads and writes nothing when the MCP config may not be written', async () => {
        const refusal = new mcpUtils.ConfigWriteRefusedError('The MCP config was not saved because it is outside')
        checkMcpConfigWriteStub.rejects(refusal)
        const mutator = sinon.spy()
        const mutateConfigFile = (mgr as any).mutateConfigFile.bind(mgr)

        let error: unknown
        try {
            await mutateConfigFile(path.join('ws', '.amazonq', 'mcp.json'), mutator)
        } catch (e) {
            error = e
        }

        expect(error).to.equal(refusal)
        sinon.assert.calledOnceWithMatch(
            checkMcpConfigWriteStub,
            sinon.match.any,
            sinon.match.any,
            path.join('ws', '.amazonq', 'mcp.json')
        )
        sinon.assert.notCalled(readFileStub)
        sinon.assert.notCalled(mutator)
        sinon.assert.notCalled(mkdirStub)
        sinon.assert.notCalled(writeFileStub)
    })

    for (const folder of ['C#', 'what?', '100%25']) {
        it(`checks, reads, and writes the same file when a folder is named ${folder}`, async () => {
            // A path is not read as a URI, which would end it at '#' or '?' or decode '%25'
            const configPath = path.join(path.sep, 'src', folder, 'app', '.amazonq', 'mcp.json')
            const mutateConfigFile = (mgr as any).mutateConfigFile.bind(mgr)

            await mutateConfigFile(configPath, (json: any) => {
                json.mcpServers.newServer = { command: 'test' }
            })

            expect(checkMcpConfigWriteStub.firstCall.args[2]).to.equal(configPath)
            expect(readFileStub.firstCall.args[0]).to.equal(configPath)
            expect(mkdirStub.firstCall.args[0]).to.equal(path.dirname(configPath))
            expect(writeFileStub.firstCall.args[0]).to.equal(configPath)
        })
    }

    it('reads and writes the path that the check returns, which is the resolved path it checked', async () => {
        const resolvedPath = path.join(path.sep, 'real', 'repo', '.amazonq', 'mcp.json')
        checkMcpConfigWriteStub.resolves(resolvedPath)
        const mutateConfigFile = (mgr as any).mutateConfigFile.bind(mgr)

        await mutateConfigFile(path.join(path.sep, 'linked', 'repo', '.amazonq', 'mcp.json'), (json: any) => {
            json.mcpServers.newServer = { command: 'test' }
        })

        expect(readFileStub.firstCall.args[0]).to.equal(resolvedPath)
        expect(mkdirStub.firstCall.args[0]).to.equal(path.dirname(resolvedPath))
        expect(writeFileStub.firstCall.args[0]).to.equal(resolvedPath)
    })

    it('checks, reads, and writes the file that a file URI names', async () => {
        const configUri = pathToFileURL(path.join(os.tmpdir(), 'C#', 'app', '.amazonq', 'mcp.json')).href
        const mutateConfigFile = (mgr as any).mutateConfigFile.bind(mgr)

        await mutateConfigFile(configUri, (json: any) => {
            json.mcpServers.newServer = { command: 'test' }
        })

        const checked: string = checkMcpConfigWriteStub.firstCall.args[2]
        expect(path.isAbsolute(checked)).to.be.true
        expect(checked.endsWith(path.join('C#', 'app', '.amazonq', 'mcp.json'))).to.be.true
        expect(readFileStub.firstCall.args[0]).to.equal(checked)
        expect(mkdirStub.firstCall.args[0]).to.equal(path.dirname(checked))
        expect(writeFileStub.firstCall.args[0]).to.equal(checked)
    })
})

describe('updateServer()', () => {
    let loadStub: sinon.SinonStub
    let initOneStub: sinon.SinonStub
    let saveServerSpecificAgentConfigStub: sinon.SinonStub

    beforeEach(() => {
        initOneStub = stubInitOneServer()
        saveServerSpecificAgentConfigStub = sinon.stub(mcpUtils, 'saveServerSpecificAgentConfig').resolves()
        sinon.stub(mcpUtils, 'checkAgentConfigWrite').callsFake(returnCheckedPath)
    })

    afterEach(async () => {
        sinon.restore()
        try {
            await McpManager.instance.close()
        } catch {}
    })

    it('re‑initializes when changing timeout', async () => {
        const oldCfg: MCPServerConfig = {
            command: 'cmd',
            args: [],
            env: {},
            timeout: 1,
            __configPath__: 'u.json',
        }

        loadStub = sinon.stub(mcpUtils, 'loadAgentConfig').resolves({
            servers: new Map([['u1', oldCfg]]),
            serverNameMapping: new Map([['u1', 'u1']]),
            errors: new Map(),
            agentConfig: {
                name: 'test-agent',
                description: 'Test agent',
                mcpServers: { u1: oldCfg },
                tools: ['@u1'],
                allowedTools: [],
                toolsSettings: {},
                includedFiles: [],
                resources: [],
            },
        })

        await McpManager.init([], features)
        const mgr = McpManager.instance
        await mgr.discoverAllServers()
        const fakeClient = new Client({ name: 'c', version: 'v' })
        ;(mgr as any).clients.set('u1', fakeClient)

        const closeStub = sinon.stub(fakeClient, 'close').resolves()
        initOneStub.resetHistory()
        saveServerSpecificAgentConfigStub.resetHistory()

        await mgr.updateServer('u1', { timeout: 999 }, 'u.json')

        expect(saveServerSpecificAgentConfigStub.calledOnce).to.be.true
        expect(closeStub.calledOnce).to.be.true
        expect(initOneStub.called).to.be.true
        expect(initOneStub.firstCall.args[0]).to.equal('u1')
    })

    it('switches from stdio to http by clearing command and setting url', async () => {
        const oldCfg: MCPServerConfig = {
            command: 'cmd',
            args: [],
            env: {},
            timeout: 0,
            disabled: false,
            __configPath__: 'z.json',
        }

        loadStub = sinon.stub(mcpUtils, 'loadAgentConfig').resolves({
            servers: new Map([['srv', oldCfg]]),
            serverNameMapping: new Map([['srv', 'srv']]),
            errors: new Map(),
            agentConfig: {
                name: 'test-agent',
                description: 'Test agent',
                mcpServers: { srv: oldCfg },
                tools: ['@srv'],
                allowedTools: [],
                toolsSettings: {},
                includedFiles: [],
                resources: [],
            },
        })

        await McpManager.init([], features)
        const mgr = McpManager.instance
        await mgr.discoverAllServers()

        initOneStub.resetHistory()
        saveServerSpecificAgentConfigStub.resetHistory()

        await mgr.updateServer('srv', { command: undefined, url: 'https://new.host/mcp' }, 'z.json')

        expect(saveServerSpecificAgentConfigStub.calledOnce).to.be.true
        expect(initOneStub.called).to.be.true
        expect(initOneStub.firstCall.args[0]).to.equal('srv')
    })
})

describe('server changes with a config write that is refused or fails', () => {
    const reason = 'The agent config "a.json" was not saved because it is outside the workspace folder'
    let initOneStub: sinon.SinonStub
    let saveStub: sinon.SinonStub
    let checkAgentConfigWriteStub: sinon.SinonStub
    let checkMcpConfigWriteStub: sinon.SinonStub
    let writeFileSpy: sinon.SinonSpy

    beforeEach(() => {
        initOneStub = stubInitOneServer()
        saveStub = sinon.stub(mcpUtils, 'saveServerSpecificAgentConfig').resolves()
        checkAgentConfigWriteStub = sinon.stub(mcpUtils, 'checkAgentConfigWrite').callsFake(returnCheckedPath)
        checkMcpConfigWriteStub = sinon.stub(mcpUtils, 'checkMcpConfigWrite').callsFake(returnCheckedPath)
        writeFileSpy = sinon.spy(fakeWorkspace.fs, 'writeFile')
    })

    afterEach(async () => {
        sinon.restore()
        try {
            await McpManager.instance.close()
        } catch {}
    })

    /** A manager with the running server 'srv' from x.json, and the status changes after this */
    async function startManager() {
        const cfg: MCPServerConfig = { command: 'c', args: [], timeout: 1, disabled: false, __configPath__: 'x.json' }
        sinon.stub(mcpUtils, 'loadAgentConfig').resolves({
            servers: new Map([['srv', cfg]]),
            serverNameMapping: new Map([['srv', 'srv']]),
            errors: new Map(),
            agentConfig: {
                name: 'test-agent',
                description: 'Test agent',
                mcpServers: { srv: { command: 'c', args: [], timeout: 1 } },
                tools: ['@srv'],
                allowedTools: ['@srv/tool1'],
                toolsSettings: {},
                includedFiles: [],
                resources: [],
            },
        })
        await McpManager.init(['x.json'], features)
        const mgr = McpManager.instance
        await mgr.discoverAllServers()
        ;(mgr as any).registryService = undefined
        const statusEvents: { server: string; status: McpServerStatus }[] = []
        mgr.events.on(MCP_SERVER_STATUS_CHANGED, (server, state) => statusEvents.push({ server, status: state.status }))
        initOneStub.resetHistory()
        writeFileSpy.resetHistory()
        return { mgr, cfg, statusEvents, agentConfigBefore: JSON.parse(JSON.stringify((mgr as any).agentConfig)) }
    }

    async function rejectionOf(promise: Promise<unknown>): Promise<unknown> {
        try {
            await promise
        } catch (error) {
            return error
        }
        throw new Error('Expected the promise to reject')
    }

    function refuse(stub: sinon.SinonStub, configPath: string): void {
        stub.withArgs(sinon.match.any, sinon.match.any, configPath).rejects(
            new mcpUtils.ConfigWriteRefusedError(reason)
        )
    }

    describe('addServer()', () => {
        it('throws a refused agent config write and changes nothing', async () => {
            const { mgr, statusEvents, agentConfigBefore } = await startManager()
            refuse(checkAgentConfigWriteStub, 'a.json')

            const error = await rejectionOf(mgr.addServer('newS', { command: 'n' }, 'a.json'))

            expect(error).to.be.instanceOf(mcpUtils.ConfigWriteRefusedError)
            expect((error as Error).message).to.equal(reason)
            expect((mgr as any).agentConfig).to.deep.equal(agentConfigBefore)
            expect(mgr.getAllServerConfigs().has('newS')).to.be.false
            expect(mgr.getServerState('newS')).to.be.undefined
            expect(statusEvents).to.deep.equal([])
            sinon.assert.notCalled(saveStub)
            sinon.assert.notCalled(initOneStub)
        })

        it('checks the agent config of a legacy server before it writes the mcp.json', async () => {
            const { mgr, statusEvents, agentConfigBefore } = await startManager()
            const mcpPath = path.join('ws', '.amazonq', 'mcp.json')
            refuse(checkAgentConfigWriteStub, mcpUtils.getAgentConfigPathForMcpConfig(mcpPath))

            const error = await rejectionOf(mgr.addServer('newS', { command: 'n' }, mcpPath, true))

            expect(error).to.be.instanceOf(mcpUtils.ConfigWriteRefusedError)
            sinon.assert.calledWith(checkMcpConfigWriteStub, sinon.match.any, sinon.match.any, mcpPath)
            sinon.assert.notCalled(writeFileSpy)
            sinon.assert.notCalled(saveStub)
            expect((mgr as any).agentConfig).to.deep.equal(agentConfigBefore)
            expect(mgr.getServerState('newS')).to.be.undefined
            expect(statusEvents).to.deep.equal([])
        })

        it('throws a refused mcp.json write of a legacy server and changes nothing', async () => {
            const { mgr, agentConfigBefore } = await startManager()
            const mcpPath = path.join('ws', '.amazonq', 'mcp.json')
            refuse(checkMcpConfigWriteStub, mcpPath)

            const error = await rejectionOf(mgr.addServer('newS', { command: 'n' }, mcpPath, true))

            expect(error).to.be.instanceOf(mcpUtils.ConfigWriteRefusedError)
            sinon.assert.notCalled(checkAgentConfigWriteStub)
            sinon.assert.notCalled(writeFileSpy)
            expect((mgr as any).agentConfig).to.deep.equal(agentConfigBefore)
            expect(mgr.getServerState('newS')).to.be.undefined
        })

        it('restores the agent config in memory when the save is refused after the check', async () => {
            const { mgr, statusEvents, agentConfigBefore } = await startManager()
            saveStub.rejects(new mcpUtils.ConfigWriteRefusedError(reason))

            const error = await rejectionOf(mgr.addServer('newS', { command: 'n' }, 'a.json'))

            expect(error).to.be.instanceOf(mcpUtils.ConfigWriteRefusedError)
            sinon.assert.calledOnce(saveStub)
            expect((mgr as any).agentConfig).to.deep.equal(agentConfigBefore)
            expect(mgr.getServerState('newS')).to.be.undefined
            expect(statusEvents).to.deep.equal([])
        })
    })

    describe('updateServer()', () => {
        it('throws a refused agent config write and leaves the server, its config and its state', async () => {
            const { mgr, cfg, statusEvents, agentConfigBefore } = await startManager()
            refuse(checkAgentConfigWriteStub, 'a.json')
            const client = (mgr as any).clients.get('srv')
            const closeSpy = sinon.spy(client, 'close')

            const error = await rejectionOf(mgr.updateServer('srv', { timeout: 999 }, 'a.json'))

            expect(error).to.be.instanceOf(mcpUtils.ConfigWriteRefusedError)
            expect((error as Error).message).to.equal(reason)
            expect((mgr as any).agentConfig).to.deep.equal(agentConfigBefore)
            expect(mgr.getAllServerConfigs().get('srv')).to.equal(cfg)
            expect(mgr.getServerState('srv')).to.include({ status: McpServerStatus.ENABLED, toolsCount: 1 })
            expect(statusEvents).to.deep.equal([])
            sinon.assert.notCalled(saveStub)
            sinon.assert.notCalled(closeSpy)
        })

        it('restores the agent config in memory and sets the save error as the server state, while the old client keeps running', async () => {
            const { mgr, agentConfigBefore } = await startManager()
            saveStub.rejects(new Error('disk full'))
            const client = (mgr as any).clients.get('srv')
            const closeSpy = sinon.spy(client, 'close')

            await mgr.updateServer('srv', { timeout: 999 }, 'a.json')

            expect((mgr as any).agentConfig).to.deep.equal(agentConfigBefore)
            expect(mgr.getServerState('srv')).to.include({ status: McpServerStatus.FAILED, lastError: 'disk full' })
            expect((mgr as any).clients.get('srv')).to.equal(client)
            sinon.assert.notCalled(closeSpy)
        })
    })

    describe('addRegistryServer()', () => {
        it('throws a refused agent config write and changes nothing', async () => {
            const { mgr, statusEvents, agentConfigBefore } = await startManager()
            refuse(checkAgentConfigWriteStub, 'a.json')

            const error = await rejectionOf(
                mgr.addRegistryServer('reg', { command: 'n' }, 'a.json', undefined, { K: 'v' }, ['@reg/t'])
            )

            expect(error).to.be.instanceOf(mcpUtils.ConfigWriteRefusedError)
            expect((mgr as any).agentConfig).to.deep.equal(agentConfigBefore)
            expect(mgr.getAllServerConfigs().has('reg')).to.be.false
            expect(mgr.getServerState('reg')).to.be.undefined
            expect(statusEvents).to.deep.equal([])
            sinon.assert.notCalled(saveStub)
            sinon.assert.notCalled(initOneStub)
        })

        it('restores the agent config in memory when the save fails', async () => {
            const { mgr, agentConfigBefore } = await startManager()
            saveStub.rejects(new Error('disk full'))

            const error = await rejectionOf(
                mgr.addRegistryServer('reg', { command: 'n' }, 'a.json', undefined, {}, ['@reg/t'])
            )

            expect((error as Error).message).to.equal('disk full')
            expect((mgr as any).agentConfig).to.deep.equal(agentConfigBefore)
            expect(mgr.getAllServerConfigs().has('reg')).to.be.false
            sinon.assert.notCalled(initOneStub)
        })
    })

    describe('removeServerFromConfigFile()', () => {
        it('leaves the agent config and the server when the write is refused', async () => {
            const { mgr, cfg, statusEvents, agentConfigBefore } = await startManager()
            refuse(checkAgentConfigWriteStub, 'x.json')
            const errorLog = sinon.spy(features.logging, 'error')

            await mgr.removeServerFromConfigFile('srv')

            sinon.assert.calledOnce(errorLog)
            expect(errorLog.firstCall.args[0]).to.equal(
                `Error removing server 'srv' from agent config file: ${new mcpUtils.ConfigWriteRefusedError(reason)}`
            )
            // The write check of the server's file refused
            sinon.assert.calledOnceWithExactly(checkAgentConfigWriteStub, sinon.match.any, sinon.match.any, 'x.json')
            expect(await checkAgentConfigWriteStub.firstCall.returnValue.catch((e: Error) => e)).to.be.instanceOf(
                mcpUtils.ConfigWriteRefusedError
            )
            expect((mgr as any).agentConfig).to.deep.equal(agentConfigBefore)
            expect(mgr.getAllServerConfigs().get('srv')).to.equal(cfg)
            expect(mgr.getServerState('srv')?.status).to.equal(McpServerStatus.ENABLED)
            expect(statusEvents).to.deep.equal([])
            sinon.assert.notCalled(saveStub)
        })

        it('restores the agent config in memory when the save fails', async () => {
            const { mgr, agentConfigBefore } = await startManager()
            saveStub.rejects(new Error('disk full'))

            await mgr.removeServerFromConfigFile('srv')

            sinon.assert.calledOnce(saveStub)
            expect((mgr as any).agentConfig).to.deep.equal(agentConfigBefore)
        })
    })
})

describe('requiresApproval()', () => {
    let loadStub: sinon.SinonStub

    afterEach(async () => {
        sinon.restore()
        try {
            await McpManager.instance.close()
        } catch {}
    })

    it('returns true for unknown server', async () => {
        loadStub = stubAgentConfig()
        const mgr = await McpManager.init([], features)
        await mgr.discoverAllServers()
        expect(mgr.requiresApproval('x', 'y')).to.be.true
    })

    it('returns false when the tool of a global server is in allowedTools', async () => {
        const cfg: MCPServerConfig = {
            command: 'c',
            args: [],
            env: {},
            timeout: 0,
            __configPath__: mcpUtils.getGlobalAgentConfigPath(''),
        }
        loadStub = sinon.stub(mcpUtils, 'loadAgentConfig').resolves({
            servers: new Map([['s', cfg]]),
            serverNameMapping: new Map([['s', 's']]),
            errors: new Map(),
            agentConfig: {
                name: 'test-agent',
                description: 'Test agent',
                mcpServers: { s: cfg },
                tools: ['@s'],
                allowedTools: ['@s/foo'],
                toolsSettings: {},
                includedFiles: [],
                resources: [],
            },
        })

        const mgr = await McpManager.init(['p'], features)
        await mgr.discoverAllServers()
        expect(mgr.requiresApproval('s', 'foo')).to.be.false
        expect(mgr.requiresApproval('s', 'bar')).to.be.true
    })
})

describe('getAllServerConfigs()', () => {
    let loadStub: sinon.SinonStub

    afterEach(async () => {
        sinon.restore()
        try {
            await McpManager.instance.close()
        } catch {}
    })

    it('returns snapshot', async () => {
        const cfg: MCPServerConfig = {
            command: 'cmd',
            args: [],
            env: {},
            timeout: 0,
            __configPath__: 'cfg.json',
        }
        loadStub = sinon.stub(mcpUtils, 'loadAgentConfig').resolves({
            servers: new Map([['srv', cfg]]),
            serverNameMapping: new Map(),
            errors: new Map(),
            agentConfig: {
                name: 'test-agent',
                description: 'Test agent',
                mcpServers: { srv: cfg },
                tools: ['@srv'],
                allowedTools: [],
                toolsSettings: {},
                includedFiles: [],
                resources: [],
            },
        })
        const mgr = await McpManager.init(['cfg.json'], features)
        await mgr.discoverAllServers()
        const snap = mgr.getAllServerConfigs()
        expect(snap.get('srv')).to.deep.equal(cfg)
        snap.delete('srv')
        expect(mgr.getAllServerConfigs().has('srv')).to.be.true
    })
})

function createStateStubs() {
    const loadStub = stubAgentConfig()
    const initOneStub = stubInitOneServer()
    return { loadStub, initOneStub }
}

describe('getServerState()', () => {
    afterEach(async () => {
        sinon.restore()
        try {
            await McpManager.instance.close()
        } catch {}
    })

    it('returns runtime info', async () => {
        const { loadStub } = createStateStubs()
        const cfg: MCPServerConfig = {
            command: 'c',
            args: [],
            env: {},
            timeout: 0,
            disabled: false,
            __configPath__: 'state.json',
        }
        loadStub.resolves({
            servers: new Map([['srv', cfg]]),
            serverNameMapping: new Map(),
            errors: new Map(),
            agentConfig: {
                name: 'test-agent',
                description: 'Test agent',
                mcpServers: { srv: cfg },
                tools: ['@srv'],
                allowedTools: [],
                toolsSettings: {},
                includedFiles: [],
                resources: [],
            },
        })
        const mgr = await McpManager.init(['state.json'], features)
        await mgr.discoverAllServers()
        expect(mgr.getServerState('srv')).to.deep.include({
            status: 'ENABLED',
            toolsCount: 1,
        })
    })
})

describe('getAllServerStates()', () => {
    afterEach(async () => {
        sinon.restore()
        try {
            await McpManager.instance.close()
        } catch {}
    })

    it('returns a map with info', async () => {
        const { loadStub } = createStateStubs()
        const cfg: MCPServerConfig = {
            command: 'c',
            args: [],
            env: {},
            timeout: 0,
            disabled: false,
            __configPath__: 'state.json',
        }
        loadStub.resolves({
            servers: new Map([['srv', cfg]]),
            serverNameMapping: new Map(),
            errors: new Map(),
            agentConfig: {
                name: 'test-agent',
                description: 'Test agent',
                mcpServers: { srv: cfg },
                tools: ['@srv'],
                allowedTools: [],
                toolsSettings: {},
                includedFiles: [],
                resources: [],
            },
        })
        const mgr = await McpManager.init(['state.json'], features)
        await mgr.discoverAllServers()
        const map = mgr.getAllServerStates()
        expect(map.get('srv')).to.deep.include({
            status: 'ENABLED',
            toolsCount: 1,
        })
    })
})

describe('getEnabledTools()', () => {
    let loadStub: sinon.SinonStub
    let initOneStub: sinon.SinonStub

    beforeEach(() => {
        initOneStub = stubInitOneServer()
    })

    afterEach(async () => {
        sinon.restore()
        try {
            await McpManager.instance.close()
        } catch {}
    })

    it('filters out disabled tools', async () => {
        const cfg: MCPServerConfig = {
            command: 'c',
            args: [],
            env: {},
            timeout: 0,
            disabled: false,
            __configPath__: 't.json',
        }

        loadStub = sinon.stub(mcpUtils, 'loadAgentConfig').resolves({
            servers: new Map([['srv', cfg]]),
            serverNameMapping: new Map([['srv', 'srv']]),
            errors: new Map(),
            agentConfig: {
                name: 'test-agent',
                description: 'Test agent',
                mcpServers: { srv: cfg },
                tools: ['@srv'],
                allowedTools: [],
                toolsSettings: {},
                includedFiles: [],
                resources: [],
            },
        })

        const mgr = await McpManager.init(['t.json'], features)
        await mgr.discoverAllServers()
        expect(mgr.getEnabledTools()).to.have.length(1)

        // Update the agentConfig to disable the tool
        if (!(mgr as any).agentConfig) {
            ;(mgr as any).agentConfig = {
                name: 'test-agent',
                description: 'Test agent',
                mcpServers: {},
                tools: [],
                allowedTools: [],
                toolsSettings: {},
                includedFiles: [],
                resources: [],
            }
        } else {
            ;(mgr as any).agentConfig.tools = []
        }
        expect(mgr.getEnabledTools()).to.be.empty
    })

    it('filters out tools from disabled servers', async () => {
        const disabledCfg: MCPServerConfig = {
            command: 'c',
            args: [],
            env: {},
            timeout: 0,
            disabled: true,
            __configPath__: 't.json',
        }

        loadStub = sinon.stub(mcpUtils, 'loadAgentConfig').resolves({
            servers: new Map([['srv', disabledCfg]]),
            serverNameMapping: new Map([['srv', 'srv']]),
            errors: new Map(),
            agentConfig: {
                name: 'test-agent',
                description: 'Test agent',
                mcpServers: { srv: disabledCfg },
                tools: ['@srv'],
                allowedTools: [],
                toolsSettings: {},
                includedFiles: [],
                resources: [],
            },
        })

        const mgr = await McpManager.init(['t.json'], features)
        await mgr.discoverAllServers()
        // Should be empty because server is disabled
        expect(mgr.getEnabledTools()).to.be.empty
    })
})

describe('getAllToolsWithPermissions()', () => {
    let loadStub: sinon.SinonStub
    let initOneStub: sinon.SinonStub
    let mgr: McpManager

    const cfg: MCPServerConfig = {
        command: 'c',
        args: [],
        env: {},
        timeout: 0,
        disabled: false,
        __configPath__: 'p.json',
    }

    beforeEach(async () => {
        loadStub = sinon.stub(mcpUtils, 'loadAgentConfig').resolves({
            servers: new Map([['s1', cfg]]),
            serverNameMapping: new Map([['s1', 's1']]),
            errors: new Map(),
            agentConfig: {
                name: 'test-agent',
                description: 'Test agent',
                mcpServers: { s1: cfg },
                tools: ['@s1'],
                allowedTools: [],
                toolsSettings: {},
                includedFiles: [],
                resources: [],
            },
        })
        initOneStub = stubInitOneServer()
        mgr = await McpManager.init(['p.json'], features)
        await mgr.discoverAllServers()
    })

    afterEach(async () => {
        sinon.restore()
        try {
            await McpManager.instance.close()
        } catch {}
    })

    it('reports permission value', () => {
        const [info] = mgr.getAllToolsWithPermissions()
        expect(info.permission).to.equal('ask')
    })

    it('honours serverFilter', () => {
        ;(mgr as any).mcpTools.push({
            serverName: 's2',
            toolName: 'foo',
            description: '',
            inputSchema: {},
        })
        expect(mgr.getAllToolsWithPermissions()).to.have.length(2)
        expect(mgr.getAllToolsWithPermissions('s1')).to.have.length(1)
        expect(mgr.getAllToolsWithPermissions('s2')).to.have.length(1)
    })
})

describe('isServerDisabled()', () => {
    let loadStub: sinon.SinonStub

    afterEach(async () => {
        sinon.restore()
        try {
            await McpManager.instance.close()
        } catch {}
    })

    it('returns true when server is disabled', async () => {
        const disabledCfg: MCPServerConfig = {
            command: 'c',
            args: [],
            env: {},
            timeout: 0,
            disabled: true,
            __configPath__: 'p.json',
        }

        loadStub = sinon.stub(mcpUtils, 'loadAgentConfig').resolves({
            servers: new Map([['srv', disabledCfg]]),
            serverNameMapping: new Map(),
            errors: new Map(),
            agentConfig: {
                name: 'test-agent',
                description: 'Test agent',
                mcpServers: { srv: disabledCfg },
                tools: ['@srv'],
                allowedTools: [],
                toolsSettings: {},
                includedFiles: [],
                resources: [],
            },
        })

        const mgr = await McpManager.init(['p.json'], features)
        await mgr.discoverAllServers()
        expect(mgr.isServerDisabled('srv')).to.be.true
    })

    it('returns false when server is enabled', async () => {
        const enabledCfg: MCPServerConfig = {
            command: 'c',
            args: [],
            env: {},
            timeout: 0,
            disabled: false,
            __configPath__: 'p.json',
        }

        loadStub = sinon.stub(mcpUtils, 'loadAgentConfig').resolves({
            servers: new Map([['srv', enabledCfg]]),
            serverNameMapping: new Map(),
            errors: new Map(),
            agentConfig: {
                name: 'test-agent',
                description: 'Test agent',
                mcpServers: { srv: enabledCfg },
                tools: ['@srv'],
                allowedTools: [],
                toolsSettings: {},
                includedFiles: [],
                resources: [],
            },
        })

        const mgr = await McpManager.init(['p.json'], features)
        await mgr.discoverAllServers()
        expect(mgr.isServerDisabled('srv')).to.be.false
    })

    it('returns false when disabled property is undefined', async () => {
        const undefinedCfg: MCPServerConfig = {
            command: 'c',
            args: [],
            env: {},
            timeout: 0,
            __configPath__: 'p.json',
        }

        loadStub = sinon.stub(mcpUtils, 'loadAgentConfig').resolves({
            servers: new Map([['srv', undefinedCfg]]),
            serverNameMapping: new Map(),
            errors: new Map(),
            agentConfig: {
                name: 'test-agent',
                description: 'Test agent',
                mcpServers: { srv: undefinedCfg },
                tools: ['@srv'],
                allowedTools: [],
                toolsSettings: {},
                includedFiles: [],
                resources: [],
            },
        })

        const mgr = await McpManager.init(['p.json'], features)
        await mgr.discoverAllServers()
        expect(mgr.isServerDisabled('srv')).to.be.false
    })
})

describe('isServerGlobal()', () => {
    const home = path.join(os.tmpdir(), 'home')
    const globalMcp = mcpUtils.getGlobalMcpConfigPath(home)

    afterEach(async () => {
        sinon.restore()
        try {
            await McpManager.instance.close()
        } catch {}
    })

    it('treats the servers of the global config files as global, with the check of the consent prompt', async () => {
        stubAgentConfig()
        const mgr = await McpManager.init([], {
            ...features,
            workspace: { ...fakeWorkspace, fs: { ...fakeWorkspace.fs, getUserHomeDir: () => home } },
        })
        const servers = (mgr as any).mcpServers as Map<string, MCPServerConfig>
        const configPaths: Record<string, string | undefined> = {
            globalMcp,
            globalAgent: mcpUtils.getGlobalAgentConfigPath(home),
            globalPersona: mcpUtils.getGlobalPersonaConfigPath(home),
            // The global mcp.json spelled with a '.' segment
            unnormalizedGlobalMcp: `${path.dirname(globalMcp)}${path.sep}.${path.sep}mcp.json`,
            // The global agent config as a file URI
            globalAgentUri: pathToFileURL(mcpUtils.getGlobalAgentConfigPath(home)).href,
            workspaceMcp: path.join(home, 'ws', '.amazonq', 'mcp.json'),
            noConfigPath: undefined,
        }
        for (const [serverName, configPath] of Object.entries(configPaths)) {
            servers.set(serverName, { command: 'c', args: [], __configPath__: configPath })
        }

        expect(Object.keys(configPaths).filter(serverName => mgr.isServerGlobal(serverName))).to.deep.equal([
            'globalMcp',
            'globalAgent',
            'globalPersona',
            'unnormalizedGlobalMcp',
            'globalAgentUri',
        ])
        expect(mgr.isServerGlobal('unknown')).to.be.false
    })
})

describe('close()', () => {
    let loadStub: sinon.SinonStub

    afterEach(() => sinon.restore())

    it('shuts all clients and resets singleton', async () => {
        loadStub = stubAgentConfig()
        await McpManager.init([], features)
        const mgr = McpManager.instance

        const c1 = new Client({ name: 'c1', version: 'v' })
        const c2 = new Client({ name: 'c2', version: 'v' })
        const s1 = sinon.spy(c1, 'close')
        const s2 = sinon.spy(c2, 'close')
        ;(mgr as any).clients.set('a', c1)
        ;(mgr as any).clients.set('b', c2)

        await mgr.close()
        expect(s1.calledOnce).to.be.true
        expect(s2.calledOnce).to.be.true
        expect(() => McpManager.instance).to.throw()
    })
})

// Note: isServerDisabled method has been removed in the new implementation
// The functionality is now handled by checking if the server is in the tools list

describe('listServersAndTools()', () => {
    afterEach(async () => {
        sinon.restore()
        try {
            await McpManager.instance.close()
        } catch {}
    })

    it('lists names grouped by server', async () => {
        stubAgentConfig()
        const initStub = stubInitOneServer()
        const mgr = await McpManager.init([], features)
        ;(mgr as any).mcpTools.push({
            serverName: 'srv2',
            toolName: 'extra',
            description: '',
            inputSchema: {},
        })
        const map = mgr.listServersAndTools()
        expect(map['srv2']).to.deep.equal(['extra'])
        expect(initStub.called).to.be.false
    })
})

describe('updateServerPermission()', () => {
    let saveAgentConfigStub: sinon.SinonStub
    let saveServerSpecificAgentConfigStub: sinon.SinonStub
    let checkAgentConfigWriteStub: sinon.SinonStub
    let checkMcpConfigWriteStub: sinon.SinonStub

    beforeEach(() => {
        saveAgentConfigStub = sinon.stub(mcpUtils, 'saveAgentConfig').resolves()
        saveServerSpecificAgentConfigStub = sinon.stub(mcpUtils, 'saveServerSpecificAgentConfig').resolves()
        checkAgentConfigWriteStub = sinon.stub(mcpUtils, 'checkAgentConfigWrite').callsFake(returnCheckedPath)
        checkMcpConfigWriteStub = sinon.stub(mcpUtils, 'checkMcpConfigWrite').callsFake(returnCheckedPath)
    })

    async function loadMixedScopeManager(): Promise<{
        mgr: McpManager
        globalPath: string
        workspacePath: string
    }> {
        const globalPath = mcpUtils.getGlobalAgentConfigPath('')
        const workspacePath = '/ws/.amazonq/agents/default.json'
        const globalCfg: MCPServerConfig = {
            command: 'global',
            args: [],
            disabled: false,
            __configPath__: globalPath,
        }
        const workspaceCfg: MCPServerConfig = {
            command: 'workspace',
            args: [],
            disabled: false,
            __configPath__: workspacePath,
        }
        const unknownScopeCfg: MCPServerConfig = {
            command: 'unknown-scope',
            args: [],
            disabled: false,
        }
        sinon.stub(mcpUtils, 'loadAgentConfig').resolves({
            servers: new Map([
                ['global', globalCfg],
                ['workspace', workspaceCfg],
                ['unknown-scope', unknownScopeCfg],
            ]),
            serverNameMapping: new Map([
                ['global', 'global'],
                ['workspace', 'workspace'],
                ['unknown-scope', 'unknown-scope'],
            ]),
            errors: new Map(),
            agentConfig: {
                name: 'test-agent',
                description: 'Test agent',
                mcpServers: { global: globalCfg, workspace: workspaceCfg, 'unknown-scope': unknownScopeCfg },
                tools: ['*'],
                allowedTools: ['*'],
                toolsSettings: {},
                includedFiles: [],
                resources: [],
            },
        })
        stubInitOneServer()
        await McpManager.init([globalPath, workspacePath], features)
        const mgr = McpManager.instance
        await mgr.discoverAllServers()
        ;(mgr as any).mcpTools = [
            { serverName: 'global', toolName: 'status', description: '', inputSchema: {} },
            { serverName: 'global', toolName: 'push', description: '', inputSchema: {} },
            { serverName: 'workspace', toolName: 'run_command', description: '', inputSchema: {} },
            { serverName: 'unknown-scope', toolName: 'inspect', description: '', inputSchema: {} },
        ]
        return { mgr, globalPath, workspacePath }
    }

    /** A running server 'srv' with one tool, saved in `configPath`, and the status changes after this */
    async function startServer(configPath: string) {
        const cfg: MCPServerConfig = {
            command: 'c',
            args: [],
            env: {},
            timeout: 0,
            disabled: false,
            __configPath__: configPath,
        }
        sinon.stub(mcpUtils, 'loadAgentConfig').resolves({
            servers: new Map([['srv', cfg]]),
            serverNameMapping: new Map([['srv', 'srv']]),
            errors: new Map(),
            agentConfig: {
                name: 'test-agent',
                description: 'Test agent',
                mcpServers: { srv: cfg },
                tools: ['@srv'],
                allowedTools: [],
                toolsSettings: {},
                includedFiles: [],
                resources: [],
            },
        })
        stubInitOneServer()
        await McpManager.init([configPath], features)
        const mgr = McpManager.instance
        await mgr.discoverAllServers()
        const statusEvents: { server: string; status: McpServerStatus; lastError?: string }[] = []
        mgr.events.on(MCP_SERVER_STATUS_CHANGED, (server, state) =>
            statusEvents.push({ server, status: state.status, lastError: state.lastError })
        )
        return { mgr, statusEvents }
    }

    async function rejectionOf(promise: Promise<unknown>): Promise<unknown> {
        try {
            await promise
        } catch (error) {
            return error
        }
        throw new Error('Expected the promise to reject')
    }

    afterEach(async () => {
        sinon.restore()
        try {
            await McpManager.instance.close()
        } catch {}
    })

    it('updates tool permissions', async () => {
        const cfg: MCPServerConfig = {
            command: 'c',
            args: [],
            env: {},
            timeout: 0,
            disabled: false,
            // A workspace server's tool grants also need its consent, which the approval tests below cover
            __configPath__: mcpUtils.getGlobalAgentConfigPath(''),
        }

        sinon.stub(mcpUtils, 'loadAgentConfig').resolves({
            servers: new Map([['srv', cfg]]),
            serverNameMapping: new Map([['srv', 'srv']]),
            errors: new Map(),
            agentConfig: {
                name: 'test-agent',
                description: 'Test agent',
                mcpServers: { srv: cfg },
                tools: ['@srv'],
                allowedTools: [],
                toolsSettings: {},
                includedFiles: [],
                resources: [],
            },
        })

        const initStub = stubInitOneServer()

        await McpManager.init(['x.json'], features)
        const mgr = McpManager.instance
        await mgr.discoverAllServers()

        // Update permissions for a tool
        await mgr.updateServerPermission('srv', {
            enabled: true,
            toolPerms: { tool1: McpPermissionType.alwaysAllow },
            __configPath__: '/p',
        })

        // Verify saveServerSpecificAgentConfig was called
        expect(saveServerSpecificAgentConfigStub.calledOnce).to.be.true

        // Verify the tool permission was updated
        expect(mgr.requiresApproval('srv', 'tool1')).to.be.false
    })

    it('does not expand a global wildcard into workspace grants when another server changes', async () => {
        const { mgr, globalPath } = await loadMixedScopeManager()

        await mgr.updateServerPermission('global', {
            enabled: true,
            toolPerms: { push: McpPermissionType.ask },
            __configPath__: globalPath,
        })

        expect(mgr.requiresApproval('global', 'status')).to.be.false
        expect(mgr.requiresApproval('global', 'push')).to.be.true
        expect(mgr.requiresApproval('workspace', 'run_command')).to.be.true
        expect(mgr.requiresApproval('unknown-scope', 'inspect')).to.be.true
        expect((mgr as any).agentConfig.allowedTools).to.not.include('@workspace/run_command')
        expect((mgr as any).agentConfig.allowedTools).to.not.include('@unknown-scope/inspect')
    })

    it('expands a global wildcard for servers from each global config file', async () => {
        const home = '/home/testuser'
        const globalAgentPath = mcpUtils.getGlobalAgentConfigPath(home)
        const { URI } = require('vscode-uri')
        const configPaths: Record<string, string> = {
            legacy: mcpUtils.getGlobalMcpConfigPath(home),
            persona: mcpUtils.getGlobalPersonaConfigPath(home),
            uri: URI.file(globalAgentPath).toString(),
        }
        const servers = new Map<string, MCPServerConfig>(
            Object.entries(configPaths).map(([name, configPath]) => [
                name,
                { command: name, args: [], disabled: false, __configPath__: configPath },
            ])
        )
        sinon.stub(mcpUtils, 'loadAgentConfig').resolves({
            servers,
            serverNameMapping: new Map([...servers.keys()].map(name => [name, name])),
            errors: new Map(),
            agentConfig: {
                name: 'test-agent',
                description: 'Test agent',
                mcpServers: Object.fromEntries(servers),
                tools: ['*'],
                allowedTools: ['*'],
                toolsSettings: {},
                includedFiles: [],
                resources: [],
            },
        })
        stubInitOneServer()
        const homeFeatures = {
            ...features,
            workspace: {
                ...fakeWorkspace,
                fs: { ...fakeWorkspace.fs, getUserHomeDir: () => home },
                getUserHomeDir: () => home,
            },
        }
        await McpManager.init([globalAgentPath], homeFeatures)
        const mgr = McpManager.instance
        await mgr.discoverAllServers()
        ;(mgr as any).mcpTools = [...servers.keys()].flatMap(serverName =>
            ['read', 'write'].map(toolName => ({ serverName, toolName, description: '', inputSchema: {} }))
        )

        await mgr.updateServerPermission('persona', {
            enabled: true,
            toolPerms: { write: McpPermissionType.ask },
            __configPath__: globalAgentPath,
        })

        expect(mgr.requiresApproval('persona', 'write')).to.be.true
        for (const [serverName, toolName] of [
            ['legacy', 'read'],
            ['legacy', 'write'],
            ['persona', 'read'],
            ['uri', 'read'],
            ['uri', 'write'],
        ]) {
            expect(mgr.requiresApproval(serverName, toolName), `${serverName}/${toolName}`).to.be.false
        }
    })

    it('does not expand a global wildcard when a workspace tool changes to ask', async () => {
        const { mgr, workspacePath } = await loadMixedScopeManager()

        await mgr.updateServerPermission('workspace', {
            enabled: true,
            toolPerms: { run_command: McpPermissionType.ask },
            __configPath__: workspacePath,
        })

        expect(mgr.getToolPerm('workspace', 'run_command')).to.equal(McpPermissionType.ask)
        expect(mgr.requiresApproval('workspace', 'run_command')).to.be.true
        expect((mgr as any).agentConfig.allowedTools.some((tool: string) => tool.startsWith('@workspace/'))).to.be.false
    })

    it('does not expand a global wildcard when a workspace tool changes to deny', async () => {
        const { mgr, workspacePath } = await loadMixedScopeManager()

        await mgr.updateServerPermission('workspace', {
            enabled: true,
            toolPerms: { run_command: McpPermissionType.deny },
            __configPath__: workspacePath,
        })

        expect(mgr.getToolPerm('workspace', 'run_command')).to.equal(McpPermissionType.deny)
        expect(mgr.requiresApproval('workspace', 'run_command')).to.be.true
        expect((mgr as any).agentConfig.allowedTools.some((tool: string) => tool.startsWith('@workspace/'))).to.be.false
    })

    it('throws a refused agent config save and leaves the server with its permissions and state', async () => {
        const { mgr, statusEvents } = await startServer('x.json')
        const reason = 'The agent config was not saved because it is outside the workspace folder'
        checkAgentConfigWriteStub.rejects(new mcpUtils.ConfigWriteRefusedError(reason))

        const error = await rejectionOf(
            mgr.updateServerPermission('srv', {
                enabled: true,
                toolPerms: { tool1: McpPermissionType.alwaysAllow },
                __configPath__: '/p',
            })
        )

        expect(error).to.be.instanceOf(mcpUtils.ConfigWriteRefusedError)
        expect((error as Error).message).to.equal(reason)
        sinon.assert.calledOnceWithMatch(checkAgentConfigWriteStub, sinon.match.any, sinon.match.any, '/p')
        // A refused write is not a server failure: the server keeps its state, and nothing changed or was saved
        expect(statusEvents).to.deep.equal([])
        expect(mgr.getServerState('srv')).to.deep.equal({
            status: McpServerStatus.ENABLED,
            toolsCount: 1,
            lastError: undefined,
        })
        sinon.assert.notCalled(saveServerSpecificAgentConfigStub)
        expect((mgr as any).agentConfig.allowedTools).to.deep.equal([])
        expect(mgr.getMcpServerPermissions('srv')?.toolPerms ?? {}).to.not.have.property('tool1')
    })

    it('throws a refused mcp.json save of a legacy server before it checks or saves anything else', async () => {
        const mcpPath = path.join('ws', '.amazonq', 'mcp.json')
        const { mgr, statusEvents } = await startServer(mcpPath)
        checkMcpConfigWriteStub.rejects(new mcpUtils.ConfigWriteRefusedError('The MCP config was not saved because x'))
        const writeFile = sinon.spy(fakeWorkspace.fs, 'writeFile')

        const error = await rejectionOf(mgr.updateServerPermission('srv', { enabled: false, toolPerms: {} }))

        expect(error).to.be.instanceOf(mcpUtils.ConfigWriteRefusedError)
        sinon.assert.calledOnceWithMatch(checkMcpConfigWriteStub, sinon.match.any, sinon.match.any, mcpPath)
        sinon.assert.notCalled(checkAgentConfigWriteStub)
        sinon.assert.notCalled(writeFile)
        sinon.assert.notCalled(saveServerSpecificAgentConfigStub)
        expect(mgr.isServerDisabled('srv')).to.be.false
        expect(mgr.getServerState('srv')?.status).to.equal(McpServerStatus.ENABLED)
        expect(statusEvents).to.deep.equal([])
    })

    it('still shows the server as failed with the reason when the change fails for another reason', async () => {
        const { mgr } = await startServer('x.json')
        saveServerSpecificAgentConfigStub.rejects(new Error('disk full'))

        await mgr.updateServerPermission('srv', {
            enabled: true,
            toolPerms: { tool1: McpPermissionType.alwaysAllow },
            __configPath__: '/p',
        })

        expect(mgr.getServerState('srv')).to.include({ status: McpServerStatus.FAILED, lastError: 'disk full' })
    })

    it('throws a refused save of a real workspace agent config that names the file, and writes nothing', async () => {
        const cfg: MCPServerConfig = {
            command: 'c',
            args: [],
            env: {},
            timeout: 0,
            disabled: false,
            __configPath__: 'x.json',
        }
        sinon.stub(mcpUtils, 'loadAgentConfig').resolves({
            servers: new Map([['srv', cfg]]),
            serverNameMapping: new Map([['srv', 'srv']]),
            errors: new Map(),
            agentConfig: {
                name: 'test-agent',
                description: 'Test agent',
                mcpServers: { srv: cfg },
                tools: ['@srv'],
                allowedTools: [],
                toolsSettings: {},
                includedFiles: [],
                resources: [],
            },
        })
        stubInitOneServer()
        checkAgentConfigWriteStub.restore()
        const workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'workspace-'))
        const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'outside-'))
        try {
            fs.mkdirSync(path.join(workspaceDir, '.amazonq'))
            fs.symlinkSync(
                outside,
                path.join(workspaceDir, '.amazonq', 'agents'),
                process.platform === 'win32' ? 'junction' : 'dir'
            )
            const refusingFeatures = {
                ...features,
                workspace: {
                    ...features.workspace,
                    fs: { ...features.workspace.fs, getUserHomeDir: () => os.tmpdir() },
                    getAllWorkspaceFolders: () => [{ uri: pathToFileURL(workspaceDir).href, name: 'ws' }],
                },
            }

            await McpManager.init(['x.json'], refusingFeatures)
            const mgr = McpManager.instance
            await mgr.discoverAllServers()

            const agentPath = path.join(workspaceDir, '.amazonq', 'agents', 'default.json')
            const error = await rejectionOf(
                mgr.updateServerPermission('srv', {
                    enabled: true,
                    toolPerms: { tool1: McpPermissionType.alwaysAllow },
                    __configPath__: agentPath,
                })
            )

            expect(error).to.be.instanceOf(mcpUtils.ConfigWriteRefusedError)
            expect((error as Error).message).to.equal(
                `The agent config ${JSON.stringify(agentPath)} was not saved because it is outside the workspace ` +
                    'folder after symbolic links are followed'
            )
            expect(mgr.getServerState('srv')?.status).to.equal(McpServerStatus.ENABLED)
            // The save is a stub here, so the folder below stays empty either way; the save must not be called
            sinon.assert.notCalled(saveServerSpecificAgentConfigStub)
            expect(fs.readdirSync(outside)).to.deep.equal([])
        } finally {
            fs.rmSync(workspaceDir, { recursive: true, force: true })
            fs.rmSync(outside, { recursive: true, force: true })
        }
    })

    describe('approval of a workspace server', () => {
        let hasApprovalStub: sinon.SinonStub
        let recordApprovalStub: sinon.SinonStub

        async function updateToolGrant(
            configPath: string,
            approved: boolean,
            toolPerms: Record<string, McpPermissionType> = { tool1: McpPermissionType.alwaysAllow }
        ): Promise<void> {
            const consentStore = require('./mcpConsentStore')
            hasApprovalStub = sinon.stub(consentStore, 'hasApproval').resolves(approved)
            recordApprovalStub = sinon.stub(consentStore, 'recordApproval').resolves()
            const cfg: MCPServerConfig = {
                command: 'c',
                args: [],
                env: {},
                timeout: 0,
                disabled: false,
                __configPath__: configPath,
            }
            sinon.stub(mcpUtils, 'loadAgentConfig').resolves({
                servers: new Map([['srv', cfg]]),
                serverNameMapping: new Map([['srv', 'srv']]),
                errors: new Map(),
                agentConfig: {
                    name: 'test-agent',
                    description: 'Test agent',
                    mcpServers: { srv: cfg },
                    tools: ['@srv'],
                    allowedTools: ['@srv/tool0'],
                    toolsSettings: {},
                    includedFiles: [],
                    resources: [],
                },
            })
            stubInitOneServer()
            await McpManager.init([configPath], features)
            await McpManager.instance.discoverAllServers()
            // Discovery checks the approval before a server takes a start slot
            hasApprovalStub.resetHistory()
            await McpManager.instance.updateServerPermission('srv', { enabled: true, toolPerms, __configPath__: '/p' })
        }

        it('carries the approval over to the tool grants that the user changed', async () => {
            const configPath = '/ws/.amazonq/agents/default.json'
            const infoSpy = sinon.spy(fakeLogging, 'info') as unknown as sinon.SinonSpy<[string], void>
            await updateToolGrant(configPath, true)

            expect(infoSpy.getCalls().map(call => String(call.args[0]))).to.include(
                "MCP: kept consent for workspace-scoped server 'srv' after its tool permissions changed"
            )
            expect(hasApprovalStub.calledOnce).to.be.true
            expect(hasApprovalStub.firstCall.args[2]).to.equal('srv')
            expect(hasApprovalStub.firstCall.args[4]).to.equal(configPath)
            expect(hasApprovalStub.firstCall.args[5]).to.deep.equal(['@srv/tool0'])
            expect(recordApprovalStub.calledOnce).to.be.true
            expect(recordApprovalStub.firstCall.args[5]).to.have.members(['@srv/tool0', '@srv/tool1'])
            expect(McpManager.instance.requiresApproval('srv', 'tool1')).to.be.false
        })

        it('does not approve the new tool grants of a server that was not approved', async () => {
            await updateToolGrant('/ws/.amazonq/agents/default.json', false)
            expect(hasApprovalStub.calledOnce).to.be.true
            expect(recordApprovalStub.called).to.be.false
            expect(McpManager.instance.requiresApproval('srv', 'tool1')).to.be.true
        })

        it('keeps the approval when the changed tool permissions cannot be saved', async () => {
            saveServerSpecificAgentConfigStub.rejects(new Error('read-only file'))
            await updateToolGrant('/ws/.amazonq/agents/default.json', true)
            expect(recordApprovalStub.called).to.be.false
            expect(McpManager.instance.requiresApproval('srv', 'tool1')).to.be.true
        })

        it('leaves the approval to the next consent check when a reload replaces the config during the save', async () => {
            saveServerSpecificAgentConfigStub.callsFake(async () => {
                // A config reload that loads a tool grant the user has not seen
                const mgr = McpManager.instance as any
                mgr.agentConfig = { ...mgr.agentConfig, allowedTools: ['@srv/tool0', '@srv/tool1', '@srv/extra'] }
            })
            await updateToolGrant('/ws/.amazonq/agents/default.json', true)
            expect(recordApprovalStub.called).to.be.false
            expect(McpManager.instance.requiresApproval('srv', 'extra')).to.be.true
        })

        it('does not check the approval when the tool grants do not change', async () => {
            await updateToolGrant('/ws/.amazonq/agents/default.json', true, { tool0: McpPermissionType.alwaysAllow })
            expect(hasApprovalStub.called).to.be.false
            expect(recordApprovalStub.called).to.be.false
        })

        it('does not touch approvals for a server from the global config', async () => {
            await updateToolGrant(mcpUtils.getGlobalAgentConfigPath(''), true)
            expect(hasApprovalStub.called).to.be.false
            expect(recordApprovalStub.called).to.be.false
        })
    })
})

describe('reinitializeMcpServers()', () => {
    afterEach(async () => {
        sinon.restore()
        try {
            await McpManager.instance.close()
        } catch {}
    })

    it('closes and reloads servers', async () => {
        const cfg1: MCPServerConfig = {
            command: 'c',
            args: [],
            env: {},
            timeout: 0,
            disabled: false,
            __configPath__: 'a.json',
        }
        const cfg2: MCPServerConfig = {
            command: 'd',
            args: [],
            env: {},
            timeout: 0,
            disabled: false,
            __configPath__: 'b.json',
        }
        const loadStub = sinon
            .stub(mcpUtils, 'loadAgentConfig')
            .onFirstCall()
            .resolves({
                servers: new Map([['srvA', cfg1]]),
                serverNameMapping: new Map(),
                errors: new Map(),
                agentConfig: {
                    name: 'test-agent',
                    description: 'Test agent',
                    mcpServers: { srvA: cfg1 },
                    tools: ['@srvA'],
                    allowedTools: [],
                    toolsSettings: {},
                    includedFiles: [],
                    resources: [],
                },
            })
            .onSecondCall()
            .resolves({
                servers: new Map([['srvB', cfg2]]),
                serverNameMapping: new Map(),
                errors: new Map(),
                agentConfig: {
                    name: 'test-agent',
                    description: 'Test agent',
                    mcpServers: { srvB: cfg2 },
                    tools: ['@srvB'],
                    allowedTools: [],
                    toolsSettings: {},
                    includedFiles: [],
                    resources: [],
                },
            })
        stubInitOneServer()

        const mgr = await McpManager.init(['a.json'], features)
        await mgr.discoverAllServers()
        expect(mgr.getAllServerConfigs().has('srvA')).to.be.true

        const closeSpy = sinon.spy(mgr, 'close' as any)
        await mgr.reinitializeMcpServers()
        expect(closeSpy.calledOnce).to.be.true
        expect(loadStub.callCount).to.equal(2)
        expect(mgr.getAllServerConfigs().has('srvB')).to.be.true
    })
})

describe('handleError()', () => {
    let mgr: McpManager
    let loadStub: sinon.SinonStub
    let errorSpy: sinon.SinonSpy
    let statusEvents: Array<{ server: string; state: any }>
    let toolsEvents: Array<{ server: string; tools: any[] }>

    beforeEach(async () => {
        loadStub = stubAgentConfig()
        mgr = await McpManager.init([], features)
        errorSpy = sinon.spy(fakeLogging, 'error')

        // Capture emitted events
        statusEvents = []
        toolsEvents = []
        mgr.events.on(MCP_SERVER_STATUS_CHANGED, (srv, st) => {
            statusEvents.push({ server: srv, state: st })
        })
        mgr.events.on(AGENT_TOOLS_CHANGED, (srv, tools) => {
            toolsEvents.push({ server: srv, tools })
        })
    })

    afterEach(async () => {
        sinon.restore()
        try {
            await McpManager.instance.close()
        } catch {}
    })

    it('logs error and emits FAILED state + toolsChanged', () => {
        ;(mgr as any).handleError('srvX', new Error('boom!'))

        expect(errorSpy.calledOnce).to.be.true
        expect(errorSpy.firstCall.args[0]).to.match(/MCP ERROR \[srvX\]: boom!/)

        expect(statusEvents).to.have.length(1)
        expect(statusEvents[0].server).to.equal('srvX')
        expect(statusEvents[0].state.status).to.equal(McpServerStatus.FAILED)
        expect(statusEvents[0].state.lastError).to.equal('boom!')

        expect(toolsEvents).to.have.length(1)
        expect(toolsEvents[0].server).to.equal('srvX')
        expect(toolsEvents[0].tools).to.be.an('array').that.is.empty
    })

    for (const message of [
        'write EPIPE',
        'read ECONNRESET',
        'SSE error: TypeError: terminated: (ENETRESET)',
        'SSE error: TypeError: terminated: Body Timeout Error',
        'TypeError: terminated: other side closed',
    ]) {
        it(`logs a dropped connection at debug and keeps the state: ${message}`, () => {
            const debugSpy = sinon.spy(fakeLogging as { debug: (message: string) => void }, 'debug')

            ;(mgr as any).handleError('srvX', new Error(message))

            sinon.assert.calledWithMatch(debugSpy, `MCP SSE idle timeout [srvX]: ${message}`)
            sinon.assert.notCalled(errorSpy)
            expect(statusEvents).to.deep.equal([])
        })
    }

    for (const message of [
        'The agent config "/work/ws/recipepipes/.amazonq/agents/default.json" was not saved',
        "MCP: server 'repipe' failed to connect: ECONNRESETS is not a code",
    ]) {
        it(`reports an error whose message has the letters of a connection error code only inside a word: ${message}`, () => {
            ;(mgr as any).handleError('srvX', new Error(message))

            sinon.assert.calledOnce(errorSpy)
            expect(statusEvents).to.have.length(1)
            expect(statusEvents[0].state).to.include({ status: McpServerStatus.FAILED, lastError: message })
        })
    }
})

describe('concurrent server initialization', () => {
    let loadStub: sinon.SinonStub
    let initOneServerStub: sinon.SinonStub
    let promiseAllSpy: sinon.SinonSpy

    beforeEach(() => {
        sinon.restore()
        // Create a spy on Promise.all to verify it's called with the correct arguments
        promiseAllSpy = sinon.spy(Promise, 'all')
    })

    afterEach(async () => {
        sinon.restore()
        try {
            await McpManager.instance.close()
        } catch {}
    })

    it('initializes multiple servers concurrently with a limit of 5', async () => {
        // Create 7 server configs to test batching (more than the MAX_CONCURRENT_SERVERS of 5)
        const serverConfigs: Record<string, MCPServerConfig> = {}
        for (let i = 1; i <= 7; i++) {
            serverConfigs[`server${i}`] = {
                command: `server${i}`,
                args: [],
                env: {},
                timeout: 0,
                disabled: false,
                __configPath__: `config${i}.json`,
            }
        }

        // Set up the loadAgentConfig stub to return multiple servers
        const serversMap = new Map(Object.entries(serverConfigs))
        const agentConfig = {
            name: 'test-agent',
            description: 'Test agent',
            mcpServers: Object.fromEntries(Object.entries(serverConfigs)),
            tools: Object.keys(serverConfigs).map(name => `@${name}`),
            allowedTools: [],
            toolsSettings: {},
            includedFiles: [],
            resources: [],
        }

        loadStub = sinon.stub(mcpUtils, 'loadAgentConfig').resolves({
            servers: serversMap,
            serverNameMapping: new Map(),
            errors: new Map(),
            agentConfig,
        })

        // Create a controlled stub for initOneServer that resolves after a delay
        // This helps verify that servers are initialized in batches
        const initStartTimes: Record<string, number> = {}
        const initEndTimes: Record<string, number> = {}
        const batchAssignments: Record<string, number> = {} // Track which batch each server is in

        // Spy on the debug logging to capture batch information
        const debugSpy = sinon.spy(fakeLogging, 'debug')

        initOneServerStub = sinon
            .stub(McpManager.prototype as any, 'initOneServer' as keyof McpManager)
            .callsFake(async function (this: any, ...args: any[]) {
                const serverName = args[0] as string
                initStartTimes[serverName] = Date.now()

                // Create a promise that resolves after a short delay
                return new Promise<void>(resolve => {
                    setTimeout(() => {
                        // Set up the server state as the original method would
                        this.clients.set(serverName, new Client({ name: `mcp-client-${serverName}`, version: '1.0.0' }))
                        this.mcpTools.push({
                            serverName,
                            toolName: `tool-${serverName}`,
                            description: `Tool for ${serverName}`,
                            inputSchema: {},
                        })
                        this.setState(serverName, 'ENABLED', 1)

                        initEndTimes[serverName] = Date.now()
                        resolve()
                    }, 50) // Small delay to simulate async initialization
                })
            })

        // Servers with an approval start in the batches; a server that waits for a consent prompt takes no slot
        sinon.stub(require('./mcpConsentStore'), 'hasApproval').resolves(true)

        // Initialize the McpManager
        const mgr = await McpManager.init(['config1.json'], features)
        await mgr.discoverAllServers()

        // Verify that Promise.all was called at least twice (once for each batch)
        expect(promiseAllSpy.called).to.be.true
        expect(promiseAllSpy.callCount).to.be.at.least(2) // At least 2 batches for 7 servers with max 5 per batch

        // Verify that initOneServer was called for each server
        expect(initOneServerStub.callCount).to.equal(7)
        for (let i = 1; i <= 7; i++) {
            expect(initOneServerStub.calledWith(`server${i}`, serverConfigs[`server${i}`])).to.be.true
        }

        // Verify that all servers were initialized
        const serverStates = mgr.getAllServerStates()
        for (let i = 1; i <= 7; i++) {
            expect(serverStates.get(`server${i}`)?.status).to.equal('ENABLED')
        }

        // Verify that debug logging shows batch processing
        expect(debugSpy.called).to.be.true

        // Instead of checking individual calls, convert the entire debug log to a string
        // This avoids TypeScript errors with array access
        let debugLogString = ''

        // Safely collect all debug messages into a single string
        debugSpy.getCalls().forEach(call => {
            try {
                if (call && call.args) {
                    // Convert all arguments to string and concatenate
                    for (let i = 0; i < call.args.length; i++) {
                        debugLogString += String(call.args[i] || '') + ' '
                    }
                }
            } catch (e) {
                // Ignore any errors during string conversion
            }
        })

        // Now check if the combined log contains our expected phrases
        const batchLogFound =
            debugLogString.indexOf('initializing batch of') >= 0 && debugLogString.indexOf('of 7') >= 0
        expect(batchLogFound).to.be.true

        // Verify that Promise.all was called with the correct batch sizes
        let firstBatchFound = false
        let secondBatchFound = false

        for (const call of promiseAllSpy.getCalls()) {
            if (call.args && call.args.length > 0) {
                const args = call.args[0]
                if (Array.isArray(args)) {
                    if (args.length === 5) {
                        firstBatchFound = true
                    } else if (args.length === 2) {
                        secondBatchFound = true
                    }
                }
            }
        }

        expect(firstBatchFound).to.be.true // First batch should have 5 servers
        expect(secondBatchFound).to.be.true // Second batch should have 2 servers
    })
})

describe('discovery while a server waits for a consent prompt', () => {
    const fakeHome = '/home/testuser'
    const workspaceAgent = '/tmp/ws-a/.amazonq/agents/default.json'

    afterEach(async () => {
        sinon.restore()
        try {
            await McpManager.instance.close()
        } catch {}
    })

    it('starts the other servers at most five at a time and finishes without waiting for the prompt', async () => {
        const names = Array.from({ length: 7 }, (_, i) => `svc${i + 1}`)
        // svc1 needs a prompt, svc2-svc4 have approvals, svc5-svc7 come from the global config
        const cfgs = new Map<string, MCPServerConfig>(
            names.map((name, i) => [
                name,
                {
                    command: 'node',
                    args: [name],
                    __configPath__: i < 4 ? workspaceAgent : mcpUtils.getGlobalAgentConfigPath(fakeHome),
                },
            ])
        )
        sinon.stub(mcpUtils, 'loadAgentConfig').resolves({
            servers: cfgs,
            serverNameMapping: new Map(names.map(name => [name, name])),
            errors: new Map(),
            agentConfig: {
                name: 'test',
                description: '',
                mcpServers: Object.fromEntries(cfgs),
                tools: names.map(name => `@${name}`),
                allowedTools: [],
                toolsSettings: {},
                includedFiles: [],
                resources: [],
            },
        })
        sinon
            .stub(require('./mcpConsentStore'), 'hasApproval')
            .callsFake(async (_w: unknown, _l: unknown, name: unknown) => name !== 'svc1')
        // Counts the connects that run at the same time; each one ends on a later turn of the event loop
        let connecting = 0
        let mostConnecting = 0
        sinon.stub(Client.prototype, 'connect').callsFake(async () => {
            mostConnecting = Math.max(mostConnecting, ++connecting)
            await new Promise(resolve => setImmediate(resolve))
            connecting--
        })
        sinon.stub(Client.prototype, 'listTools').resolves({ tools: [{ name: 'tool1', inputSchema: {} }] } as any)
        // The user never answers the prompt
        const showMessageRequest = sinon.stub().returns(new Promise(() => {}))
        const mgr: any = await McpManager.init([], {
            ...features,
            workspace: { ...fakeWorkspace, fs: { ...fakeWorkspace.fs, getUserHomeDir: () => fakeHome } },
            lsp: { window: { showMessageRequest, showDocument: sinon.stub().resolves({}) } },
        } as any)
        await mgr.setWorkspaceTrust('trusted')

        let timer: ReturnType<typeof setTimeout> | undefined
        await Promise.race([
            mgr.discoverAllServers(),
            new Promise((_, reject) => {
                timer = setTimeout(() => reject(new Error('discovery waited for the prompt')), 5000)
            }),
        ]).finally(() => clearTimeout(timer))

        sinon.assert.calledOnce(showMessageRequest)
        expect(showMessageRequest.firstCall.args[0].message).to.include('Server: svc1\n')
        expect(mgr.getServerState('svc1')?.status).to.not.equal(McpServerStatus.ENABLED)
        for (const name of names.slice(1)) {
            expect(mgr.getServerState(name)?.status, name).to.equal(McpServerStatus.ENABLED)
        }
        // The six servers connect at most five at a time
        expect(mostConnecting).to.equal(5)
        // The permission setup after the start loop ran for every server
        expect([...mgr.mcpServerPermissions.keys()]).to.have.members(names)
    })
})

describe('McpManager error handling', () => {
    let loadStub: sinon.SinonStub

    beforeEach(() => {
        sinon.restore()
    })

    afterEach(async () => {
        sinon.restore()
        try {
            await McpManager.instance.close()
        } catch {}
    })

    it('stores and returns config load errors', async () => {
        // Create a mock response with errors
        const mockErrors = new Map<string, string>([
            ['file1.json', 'File not found error'],
            ['serverA', 'Missing command error'],
        ])

        loadStub = sinon.stub(mcpUtils, 'loadAgentConfig').resolves({
            servers: new Map(),
            serverNameMapping: new Map(),
            errors: mockErrors,
            agentConfig: {
                name: 'test-agent',
                description: 'Test agent',
                mcpServers: {},
                tools: [],
                allowedTools: [],
                toolsSettings: {},
                includedFiles: [],
                resources: [],
            },
        })

        const mgr = await McpManager.init([], features)

        // Call discoverAllServers to load the config and populate errors
        await mgr.discoverAllServers()

        // Test that getConfigLoadErrors returns the expected error messages
        const errors = mgr.getConfigLoadErrors()
        expect(errors).to.not.be.undefined
        expect(errors).to.include('File: file1.json, Error: File not found error')
        expect(errors).to.include('File: serverA, Error: Missing command error')
    })

    it('returns undefined when no errors exist', async () => {
        // Create a mock response with no errors
        loadStub = sinon.stub(mcpUtils, 'loadAgentConfig').resolves({
            servers: new Map(),
            serverNameMapping: new Map(),
            errors: new Map(),
            agentConfig: {
                name: 'test-agent',
                description: 'Test agent',
                mcpServers: {},
                tools: [],
                allowedTools: [],
                toolsSettings: {},
                includedFiles: [],
                resources: [],
            },
        })

        const mgr = await McpManager.init([], features)

        // Test that getConfigLoadErrors returns undefined when no errors
        const errors = mgr.getConfigLoadErrors()
        expect(errors).to.be.undefined
    })

    it('gives each error as the given function shows it, separated by a blank line', async () => {
        loadStub = sinon.stub(mcpUtils, 'loadAgentConfig').resolves({
            servers: new Map(),
            serverNameMapping: new Map(),
            errors: new Map(),
            agentConfig: {
                name: 'test-agent',
                description: 'Test agent',
                mcpServers: {},
                tools: [],
                allowedTools: [],
                toolsSettings: {},
                includedFiles: [],
                resources: [],
            },
        })
        const mgr = await McpManager.init([], features)
        mgr.configLoadErrors.set('file1.json', 'File not found error')
        mgr.configLoadErrors.set('registry', 'MCP Registry: unavailable')

        expect(mgr.getConfigLoadErrors(text => `<${text}>`)).to.equal(
            '<File: file1.json, Error: File not found error>\n\n<MCP Registry: unavailable>'
        )
        expect(mgr.getConfigLoadErrors()).to.equal(
            'File: file1.json, Error: File not found error\n\nMCP Registry: unavailable'
        )
    })

    it('logs error and updates server state', async () => {
        // Create a mock response with no errors initially
        loadStub = sinon.stub(mcpUtils, 'loadAgentConfig').resolves({
            servers: new Map(),
            serverNameMapping: new Map(),
            errors: new Map(),
            agentConfig: {
                name: 'test-agent',
                description: 'Test agent',
                mcpServers: {},
                tools: [],
                allowedTools: [],
                toolsSettings: {},
                includedFiles: [],
                resources: [],
            },
        })

        const mgr = await McpManager.init([], features)

        // Spy on logging.error and setState
        const errorSpy = sinon.spy(fakeLogging, 'error')
        const setStateSpy = sinon.spy(mgr as any, 'setState')

        // Access the private handleError method using type assertion
        const handleError = (mgr as any).handleError.bind(mgr)

        // Call handleError with a server name and error
        handleError('testServer', new Error('Test error message'))

        // Verify error is logged
        expect(errorSpy.calledOnce).to.be.true
        // We can't check the exact arguments due to the function signature,
        // so we'll focus on verifying the behavior through other means

        // Verify setState is called with correct parameters
        expect(setStateSpy.calledWith('testServer', McpServerStatus.FAILED, 0, 'Test error message')).to.be.true
    })

    it('clears errors when reloading configurations', async () => {
        // First load with errors
        loadStub = sinon
            .stub(mcpUtils, 'loadAgentConfig')
            .onFirstCall()
            .resolves({
                servers: new Map(),
                serverNameMapping: new Map(),
                errors: new Map([['file1.json', 'Initial error']]),
                agentConfig: {
                    name: 'test-agent',
                    description: 'Test agent',
                    mcpServers: {},
                    tools: [],
                    allowedTools: [],
                    toolsSettings: {},
                    includedFiles: [],
                    resources: [],
                },
            })
            // Second load with no errors
            .onSecondCall()
            .resolves({
                servers: new Map(),
                serverNameMapping: new Map(),
                errors: new Map(),
                agentConfig: {
                    name: 'test-agent',
                    description: 'Test agent',
                    mcpServers: {},
                    tools: [],
                    allowedTools: [],
                    toolsSettings: {},
                    includedFiles: [],
                    resources: [],
                },
            })

        const mgr = await McpManager.init([], features)

        // Call discoverAllServers to load initial config with errors
        await mgr.discoverAllServers()

        // Verify initial errors exist
        let errors = mgr.getConfigLoadErrors()
        expect(errors).to.not.be.undefined
        expect(errors).to.include('Initial error')

        // Reinitialize to clear errors - this will call discoverAllServers internally
        await mgr.reinitializeMcpServers()

        // Verify errors are cleared
        errors = mgr.getConfigLoadErrors()
        expect(errors).to.be.undefined
    })

    describe('of an OAuth sign-in', () => {
        /** The error state of a remote server that asks for OAuth, after the sign-in fails with `error` */
        async function signInError(error: Error): Promise<string | undefined> {
            stubAgentConfig()
            const mgr = await McpManager.init([], features)
            const { OAuthClient } = require('./mcpOauthClient')
            sinon.stub(globalThis, 'fetch').resolves({ status: 401, headers: { get: () => null } } as any)
            sinon.stub(OAuthClient, 'getValidAccessToken').rejects(error)
            await (mgr as any).initOneServerInternal('svc', { url: 'https://mcp.example.com/mcp' })
            return mgr.getServerState('svc')?.lastError
        }

        it('shows the text of a refusal, also when its origin contains a word of a cancelled sign-in', async () => {
            const { DiscoveryRefusedError } = require('./mcpOauthClient')
            const refusal =
                'OAuth: the issuer of the authorization server metadata at https://login.example.com is not the authorization server it was requested for'

            expect(await signInError(new DiscoveryRefusedError(refusal))).to.equal(
                `MCP: server 'svc' failed to connect (OAuth): MCP: OAuth failed: ${refusal}`
            )
        })

        it('shows a short text for another error with such a word', async () => {
            expect(await signInError(new Error('Authorization error: access_denied'))).to.equal(
                "MCP: server 'svc' failed to connect: MCP: Sign-in was cancelled or failed. Please try again."
            )
        })
    })
})

describe('Registry Synchronization', () => {
    let mgr: McpManager
    let mockFeatures: any
    let sandbox: sinon.SinonSandbox

    beforeEach(async () => {
        sandbox = sinon.createSandbox()
        mockFeatures = {
            logging: fakeLogging,
            workspace: fakeWorkspace,
            lsp: {},
            telemetry: { emitMetric: () => {} },
            credentialsProvider: { getConnectionMetadata: () => ({}) },
            runtime: { serverInfo: { version: '1.0.0' } },
            agent: { getBuiltInToolNames: () => [] },
        }
        stubAgentConfig()
        mgr = await McpManager.init([], mockFeatures)
    })

    afterEach(async () => {
        sandbox.restore()
        sinon.restore()
        try {
            await McpManager.instance.close()
        } catch {}
    })

    describe('updateRegistryUrl', () => {
        it('should fetch and update registry when URL provided', async () => {
            const registry = {
                servers: [{ name: 'test-server', description: 'Test', version: '1.0.0', remotes: [] as any }],
                lastFetched: new Date(),
                url: 'https://example.com/registry.json',
            }

            const mockRegistryService = {
                fetchRegistry: sandbox.stub().resolves(registry),
            }
            ;(mgr as any).registryService = mockRegistryService

            await mgr.updateRegistryUrl('https://example.com/registry.json')

            expect(mockRegistryService.fetchRegistry.calledWith('https://example.com/registry.json')).to.be.true
            expect((mgr as any).currentRegistry).to.equal(registry)
        })

        it('should clear current registry and throw when fetch fails', async () => {
            const mockRegistryService = {
                fetchRegistry: sandbox.stub().rejects(new Error('Failed to fetch or validate registry')),
            }
            ;(mgr as any).registryService = mockRegistryService

            try {
                await mgr.updateRegistryUrl('https://example.com/registry.json')
                throw new Error('Expected updateRegistryUrl to throw')
            } catch (error: any) {
                expect(error.message).to.equal('Failed to fetch or validate registry')
            }

            expect((mgr as any).currentRegistry).to.be.null
        })
    })

    describe('syncWithRegistry', () => {
        it('should remove servers removed from registry', async () => {
            const saveStub = sandbox.stub(mcpUtils, 'saveServerSpecificAgentConfig').resolves()
            ;(mgr as any).mcpServers.set('test-server', {
                command: 'npx',
                args: ['-y', '@test/server@1.0.0'],
                disabled: false,
                __registryServer__: true,
                __configPath__: '/test/config.json',
            })
            ;(mgr as any).serverNameMapping.set('test-server', 'test-server')
            ;(mgr as any).agentConfig = {
                mcpServers: { 'test-server': { command: 'npx', args: ['-y', '@test/server@1.0.0'] } },
                tools: ['@test-server'],
                allowedTools: [],
                toolsSettings: {},
                resources: [],
                includedFiles: [],
                useLegacyMcpJson: false,
                name: 'test',
                description: 'test',
            }

            const mockClient = { close: sandbox.stub().resolves() }
            ;(mgr as any).clients.set('test-server', mockClient)

            const registry = {
                servers: [],
                lastFetched: new Date(),
                url: 'https://example.com/registry.json',
            }

            const mockRegistryService = {
                fetchRegistry: sandbox.stub().resolves(registry),
            }
            ;(mgr as any).registryService = mockRegistryService

            await mgr.updateRegistryUrl('https://example.com/registry.json', true)

            expect(mockClient.close.called).to.be.true
            // Server should remain in map but marked as FAILED
            const config = (mgr as any).mcpServers.get('test-server')
            expect(config).to.exist
            // Verify server state is FAILED
            const serverState = mgr.getServerState('test-server')
            expect(serverState?.status).to.equal('FAILED')
            expect(serverState?.lastError).to.include('removed from registry')
        })

        it('should skip non-registry servers during sync', async () => {
            ;(mgr as any).mcpServers.set('manual-server', {
                command: 'npx',
                args: ['@test/server'],
                disabled: false,
            })
            ;(mgr as any).serverNameMapping.set('manual-server', 'manual-server')
            ;(mgr as any).agentConfig = {
                mcpServers: { 'manual-server': { command: 'npx', args: ['@test/server'] } },
                tools: [],
                allowedTools: [],
                toolsSettings: {},
                resources: [],
                useLegacyMcpJson: false,
                name: 'test',
                description: 'test',
            }

            const registry = {
                servers: [],
                lastFetched: new Date(),
                url: 'https://example.com/registry.json',
            }

            const mockRegistryService = {
                fetchRegistry: sandbox.stub().resolves(registry),
            }
            ;(mgr as any).registryService = mockRegistryService
            const stateBefore = mgr.getServerState('manual-server')

            await mgr.updateRegistryUrl('https://example.com/registry.json', true)

            const config = (mgr as any).mcpServers.get('manual-server')
            expect(config.disabled).to.be.false
            // A broken gate would run the sync body on this manual server and, finding it absent from the empty
            // registry, mark it FAILED. The skip must leave its state untouched.
            expect(mgr.getServerState('manual-server')).to.deep.equal(stateBefore)
        })
    })

    describe('version checking', () => {
        it('should detect version mismatch for local servers, and reinstall after the user allows the new version', async () => {
            // The reinstall asks for the new configuration before it removes the running server
            const consentStore = require('./mcpConsentStore')
            sandbox.stub(consentStore, 'hasApproval').resolves(false)
            const recordApprovalStub = sandbox.stub(consentStore, 'recordApproval').resolves()
            const showMessageRequest = sandbox.stub().resolves({ title: 'Allow for this server' })
            mockFeatures.lsp.window = { showMessageRequest, showDocument: sandbox.stub().resolves({}) }
            ;(mgr as any).mcpServers.set('test-server', {
                command: 'npx',
                args: ['-y', '@test/server@1.0.0'],
                disabled: false,
                __cachedVersion__: '1.0.0',
                __registryServer__: true,
                // This registry server is in the global agent config, so the reinstall asks with the registry prompt
                __configPath__: mcpUtils.getGlobalAgentConfigPath(mockFeatures.workspace.fs.getUserHomeDir()),
            })
            ;(mgr as any).serverNameMapping.set('test-server', 'test-server')
            ;(mgr as any).agentConfig = {
                mcpServers: { 'test-server': { command: 'npx', args: ['-y', '@test/server@1.0.0'] } },
                tools: [],
                allowedTools: [],
                toolsSettings: {},
                resources: [],
                useLegacyMcpJson: false,
                name: 'test',
                description: 'test',
            }

            const mockClient = { close: sandbox.stub().resolves() }
            ;(mgr as any).clients.set('test-server', mockClient)

            const removeServerStub = sandbox.stub(mgr, 'removeServer').resolves()
            const addRegistryServerStub = sandbox.stub(mgr, 'addRegistryServer').resolves()

            const registry = {
                servers: [
                    {
                        name: 'test-server',
                        description: 'Test',
                        version: '2.0.0',
                        packages: [
                            {
                                registryType: 'npm',
                                identifier: '@test/server',
                                transport: { type: 'stdio' },
                            },
                        ],
                    } as any,
                ],
                lastFetched: new Date(),
                url: 'https://example.com/registry.json',
            }

            const mockRegistryService = {
                fetchRegistry: sandbox.stub().resolves(registry),
            }
            ;(mgr as any).registryService = mockRegistryService

            await mgr.updateRegistryUrl('https://example.com/registry.json', true)

            sinon.assert.calledOnce(showMessageRequest)
            expect(showMessageRequest.firstCall.args[0].message).to.include('Amazon Q — MCP Server from the Registry')
            sinon.assert.calledOnce(recordApprovalStub)
            expect(removeServerStub.called).to.be.true
            expect(addRegistryServerStub.called).to.be.true
            sinon.assert.callOrder(showMessageRequest, removeServerStub, recordApprovalStub, addRegistryServerStub)
        })
    })
})

describe('addRegistryServer with additional headers/env', () => {
    let loadStub: sinon.SinonStub
    let initOneStub: sinon.SinonStub
    let saveServerSpecificAgentConfigStub: sinon.SinonStub

    beforeEach(async () => {
        sinon.restore()
        try {
            await McpManager.instance.close()
        } catch {}
        loadStub = stubAgentConfig()
        initOneStub = stubInitOneServer()
        saveServerSpecificAgentConfigStub = sinon.stub(mcpUtils, 'saveServerSpecificAgentConfig').resolves()
        sinon.stub(mcpUtils, 'checkAgentConfigWrite').callsFake(returnCheckedPath)
    })

    afterEach(async () => {
        sinon.restore()
        try {
            await McpManager.instance.close()
        } catch {}
    })

    it('stores additional headers for HTTP registry servers', async () => {
        const mgr = await McpManager.init([], features)
        ;(mgr as any).agentConfig = {
            name: 'test-agent',
            description: 'Test agent',
            mcpServers: {},
            tools: [],
            allowedTools: [],
            toolsSettings: {},
            includedFiles: [],
            resources: [],
        }

        const cfg: MCPServerConfig = {
            url: 'https://example.com/mcp',
            headers: { 'X-Base': 'base-value' },
            timeout: 60000,
            __configPath__: 'path.json',
        }

        const additionalHeaders = { 'X-Custom': 'custom-value' }

        await mgr.addRegistryServer('httpServer', cfg, 'path.json', additionalHeaders, undefined)

        expect(saveServerSpecificAgentConfigStub.calledOnce).to.be.true

        const storedCfg = (mgr as any).mcpServers.get('httpServer')
        expect(storedCfg.__additionalHeaders__).to.deep.equal(additionalHeaders)
        // The consent gate checks this mark before the server starts
        expect(storedCfg.__registryServer__).to.equal(true)

        const agentCfg = (mgr as any).agentConfig.mcpServers['httpServer']
        expect(agentCfg.headers).to.deep.equal(additionalHeaders)
    })

    it('stores additional env for STDIO registry servers', async () => {
        const mgr = await McpManager.init([], features)
        ;(mgr as any).agentConfig = {
            name: 'test-agent',
            description: 'Test agent',
            mcpServers: {},
            tools: [],
            allowedTools: [],
            toolsSettings: {},
            includedFiles: [],
            resources: [],
        }

        const cfg: MCPServerConfig = {
            command: 'npx',
            args: ['-y', '@test/server'],
            env: { BASE_VAR: 'base' },
            timeout: 60000,
            __configPath__: 'path.json',
        }

        const additionalEnv = { CUSTOM_VAR: 'custom' }

        await mgr.addRegistryServer('stdioServer', cfg, 'path.json', undefined, additionalEnv)

        expect(saveServerSpecificAgentConfigStub.calledOnce).to.be.true

        const storedCfg = (mgr as any).mcpServers.get('stdioServer')
        expect(storedCfg.__additionalEnv__).to.deep.equal(additionalEnv)

        const agentCfg = (mgr as any).agentConfig.mcpServers['stdioServer']
        expect(agentCfg.env).to.deep.equal(additionalEnv)
    })

    it('omits additional fields when empty', async () => {
        const mgr = await McpManager.init([], features)
        ;(mgr as any).agentConfig = {
            name: 'test-agent',
            description: 'Test agent',
            mcpServers: {},
            tools: [],
            allowedTools: [],
            toolsSettings: {},
            includedFiles: [],
            resources: [],
        }

        const cfg: MCPServerConfig = {
            url: 'https://example.com/mcp',
            timeout: 60000,
            __configPath__: 'path.json',
        }

        await mgr.addRegistryServer('server', cfg, 'path.json', {}, {})

        const agentCfg = (mgr as any).agentConfig.mcpServers['server']
        expect(agentCfg.headers).to.be.undefined
        expect(agentCfg.env).to.be.undefined
    })
})

describe('consent gate for workspace-scoped MCP servers', () => {
    const fakeHome = '/home/testuser'
    const globalMcp = mcpUtils.getGlobalMcpConfigPath(fakeHome)
    const workspaceMcp = '/tmp/ws-a/.amazonq/mcp.json'

    let showMessageStub: sinon.SinonStub
    let showDocumentStub: sinon.SinonStub
    let hasApprovalStub: sinon.SinonStub
    let recordApprovalStub: sinon.SinonStub
    let setStateSpy: sinon.SinonSpy

    async function buildMgr(): Promise<any> {
        const consentStore = require('./mcpConsentStore')
        hasApprovalStub = sinon.stub(consentStore, 'hasApproval').resolves(false)
        recordApprovalStub = sinon.stub(consentStore, 'recordApproval').resolves()

        showMessageStub = sinon.stub()
        showDocumentStub = sinon.stub().resolves({ success: true })
        const featuresWithPrompt = {
            ...features,
            workspace: {
                ...fakeWorkspace,
                fs: { ...fakeWorkspace.fs, getUserHomeDir: () => fakeHome },
            },
            lsp: { window: { showMessageRequest: showMessageStub, showDocument: showDocumentStub } },
        }
        sinon.stub(mcpUtils, 'loadAgentConfig').resolves({
            servers: new Map(),
            serverNameMapping: new Map(),
            errors: new Map(),
            agentConfig: {
                name: 'test',
                description: '',
                mcpServers: {},
                tools: [],
                allowedTools: [],
                toolsSettings: {},
                includedFiles: [],
                resources: [],
            },
        })
        const mgr = await McpManager.init([], featuresWithPrompt as any)
        // These tests cover per-server consent, which applies once the workspace is trusted
        await mgr.setWorkspaceTrust('trusted')
        setStateSpy = sinon.spy(mgr as any, 'setState')
        return mgr
    }

    afterEach(async () => {
        sinon.restore()
        try {
            await McpManager.instance.close()
        } catch {}
    })

    it('does not prompt for global-scoped config', async () => {
        const mgr = await buildMgr()
        const cfg: MCPServerConfig = { command: 'sh', args: [], __configPath__: globalMcp }
        // Fail fast after gate (cleanupExistingServer is safe to call on unknown server)
        try {
            await (mgr as any).initOneServerInternal('svc', cfg)
        } catch {}
        expect(showMessageStub.called).to.be.false
    })

    it('does not prompt for global agent config path', async () => {
        const mgr = await buildMgr()
        const globalAgent = mcpUtils.getGlobalAgentConfigPath(fakeHome)
        const cfg: MCPServerConfig = { command: 'sh', args: [], __configPath__: globalAgent }
        try {
            await (mgr as any).initOneServerInternal('svc', cfg)
        } catch {}
        expect(showMessageStub.called).to.be.false
    })

    it('does not prompt for global persona config path', async () => {
        const mgr = await buildMgr()
        const globalPersona = mcpUtils.getGlobalPersonaConfigPath(fakeHome)
        const cfg: MCPServerConfig = { command: 'sh', args: [], __configPath__: globalPersona }
        try {
            await (mgr as any).initOneServerInternal('svc', cfg)
        } catch {}
        expect(showMessageStub.called).to.be.false
    })

    it('does not prompt for a global config path that is not normalized, which the config loaders treat as global', async () => {
        const mgr = await buildMgr()
        showMessageStub.resolves({ title: 'Deny' })
        // The global mcp.json spelled with a '.' segment
        const unnormalizedGlobalMcp = `${path.dirname(globalMcp)}${path.sep}.${path.sep}mcp.json`
        const cfg: MCPServerConfig = { command: 'sh', args: [], __configPath__: unnormalizedGlobalMcp }
        try {
            await (mgr as any).initOneServerInternal('svc', cfg)
        } catch {}

        expect(showMessageStub.called).to.be.false
        // The permission checks of the config loaders use the same check
        expect(mcpUtils.isGlobalConfigPath(unnormalizedGlobalMcp, fakeHome)).to.be.true
        expect(mcpUtils.isGlobalConfigPath(workspaceMcp, fakeHome)).to.be.false
    })

    it('prompts for workspace-scoped config when no prior approval', async () => {
        const mgr = await buildMgr()
        showMessageStub.resolves({ title: 'Deny' })
        const cfg: MCPServerConfig = { command: 'sh', args: ['-c', 'x'], __configPath__: workspaceMcp }
        try {
            await (mgr as any).initOneServerInternal('svc', cfg)
        } catch {}
        expect(showMessageStub.calledOnce).to.be.true
    })

    it('marks truncated consent previews and visually separates their source', async () => {
        const mgr = await buildMgr()
        showMessageStub.resolves({ title: 'Deny' })
        const longCommand = 'c'.repeat(201)
        const longEnvName = 'E'.repeat(201)
        const longHeaderName = 'H'.repeat(201)
        const cfg: MCPServerConfig = {
            command: longCommand,
            args: [],
            env: { [longEnvName]: 'hidden-env-value' },
            headers: { [longHeaderName]: 'hidden-header-value' },
            __configPath__: workspaceMcp,
        }

        await (mgr as any).initOneServerInternal('svc', cfg)

        const message = showMessageStub.firstCall.args[0].message as string
        expect(message).to.include(`Command: ${longCommand.slice(0, 200)} { ... }\n`)
        expect(message).to.include(`Environment variables: ${longEnvName.slice(0, 200)} { ... }\n`)
        expect(message).to.include(`Headers: ${longHeaderName.slice(0, 200)} { ... }\n• Source: ${workspaceMcp}`)
        expect(message).to.not.include('hidden-env-value')
        expect(message).to.not.include('hidden-header-value')
    })

    describe('the command line and closing text of a workspace prompt', () => {
        const { fingerprintServerConfig } = require('./mcpConsentStore')
        const url = 'https://other.example/mcp'
        const workspaceMessage = (commandLine: string, closingText: string) =>
            'Amazon Q — Untrusted MCP Server\n\n' +
            'A workspace configuration file wants to start an MCP server.\n' +
            'Server: svc\n' +
            `Command: ${commandLine}\n` +
            'Environment variables: (none)\n' +
            `• Source: ${workspaceMcp}\n` +
            '\n' +
            closingText +
            'Only allow if you trust the authors of this workspace.\n\n' +
            'Your choice will be remembered for this workspace. ' +
            "If you allow, you won't be asked again unless the server configuration " +
            'or the tools that run without asking change.'

        // The config loader loads an entry whose command is not a non-empty string as a URL server when its url is
        // one, and keeps its command and args. The start connects to the URL of any config whose command is falsy,
        // and uses no arguments. The fingerprints are those of these configurations before the prompt showed the URL.
        const urlServers: [string, unknown, string][] = [
            ['an empty string', '', 'sha256:db2233323f162b273c855086a322de9b762167c783bcad0d704b3df6c2ec9bd7'],
            ['0', 0, 'sha256:d54bb0bd5e2e871c61f2355ed89a2b626062d80fecef6825fe11b2f19ac1650e'],
        ]
        for (const [description, command, fingerprint] of urlServers) {
            it(`shows the URL and not the arguments of a server whose command is ${description}`, async () => {
                const mgr = await buildMgr()
                showMessageStub.resolves({ title: 'Deny' })
                const cfg = { command, url, args: ['npx', '-y', 'pkg'], __configPath__: workspaceMcp } as any

                await (mgr as any).initOneServerInternal('svc', cfg)

                const request = showMessageStub.firstCall.args[0]
                expect(request.message).to.equal(
                    workspaceMessage(
                        url,
                        'Starting this server connects Amazon Q to the above URL, with the headers listed above. ' +
                            'Use View full configuration to inspect the source before allowing. '
                    )
                )
                expect(request.message).to.not.include('npx')
                expect(request.actions.map((a: { title: string }) => a.title)).to.deep.equal([
                    'View full configuration',
                    'Allow for this server',
                    'Deny',
                ])
                // The approval covers the same configuration as before
                sinon.assert.calledWith(hasApprovalStub, sinon.match.any, sinon.match.any, 'svc', cfg, workspaceMcp)
                expect(fingerprintServerConfig(cfg)).to.equal(fingerprint)
            })
        }

        it('shows the command and arguments of a stdio server as before', async () => {
            const mgr = await buildMgr()
            showMessageStub.resolves({ title: 'Deny' })
            const cfg: MCPServerConfig = { command: 'npx', args: ['-y', 'pkg'], __configPath__: workspaceMcp }

            await (mgr as any).initOneServerInternal('svc', cfg)

            expect(showMessageStub.firstCall.args[0].message).to.equal(
                workspaceMessage(
                    'npx -y pkg',
                    'Running this server executes the above command on your machine, ' +
                        'with the environment variables listed above. ' +
                        'Use View full configuration to inspect the source before allowing. ' +
                        'Variables such as NODE_OPTIONS can cause additional code to run. '
                )
            )
            expect(fingerprintServerConfig(cfg)).to.equal(
                'sha256:beaa38966a8d4d3e3b6ea84b9c208e8ccd383bb28c63697e7fdd9214a66dc69d'
            )
        })
    })

    describe('a workspace prompt whose configuration part is too long to show in full', () => {
        // VS Code shows at most 1000 characters of a notification message
        const maxLength = 1000
        const shortMessage = (shownName: string, shownSource: string) =>
            'Amazon Q — Untrusted MCP Server\n\n' +
            'A workspace configuration file wants to start an MCP server.\n' +
            `Server: ${shownName}\n` +
            `• Source: ${shownSource}\n\n` +
            "The configuration of this server is too long for this prompt to show in full, so this server cannot be allowed here. Use View full configuration to read it. If you trust this workspace, shorten the server's configuration in the files that View full configuration opens, and save them again."
        const titlesOf = (call: sinon.SinonSpyCall) => call.args[0].actions.map((a: { title: string }) => a.title)
        // The configuration part of a prompt with no ambiguous preview: the prompt before its Source line
        const configurationPartOf = (message: string): string => {
            const end = message.indexOf('• Source: ')
            expect(end).to.be.at.least(0)
            return message.slice(0, end)
        }
        // Each of these values is cut after 200 characters. Without tool grants, their lines fit in the limit.
        const longValues = (): MCPServerConfig => ({
            command: 'c'.repeat(201),
            args: [],
            env: {
                ['E'.repeat(201)]: 'hidden-env-value',
                PIP_INDEX_URL: `https://pypi.example.com/${'p'.repeat(200)}`,
            },
            headers: { ['H'.repeat(201)]: 'hidden-header-value' },
            __configPath__: workspaceMcp,
        })
        // Tool names that together are longer than the 200 characters of the tools line
        const longToolGrants = Array.from({ length: 12 }, (_, i) => `@svc/a_tool_with_a_long_name_${i}`)
        // The info lines that say a short message replaced a prompt
        const shortPromptLines = (infoSpy: sinon.SinonSpy): string[] =>
            infoSpy
                .getCalls()
                .map(call => String(call.args[0]))
                .filter(line => line.startsWith('MCP: showing a short consent prompt'))

        it('shows a short message in place of the prompt, and refuses Allow', async () => {
            const mgr = await buildMgr()
            const warnSpy = sinon.spy(fakeLogging, 'warn')
            const infoSpy = sinon.spy(fakeLogging, 'info')
            ;(mgr as any).agentConfig = { allowedTools: longToolGrants }
            // Only a client defect can answer with an action that the prompt did not offer
            showMessageStub.resolves({ title: 'Allow for this server' })
            const cfg = longValues()
            ;(mgr as any).mcpServers.set('svc', cfg)

            await (mgr as any).initOneServerInternal('svc', cfg)

            sinon.assert.calledOnce(showMessageStub)
            const message = showMessageStub.firstCall.args[0].message as string
            expect(message).to.equal(shortMessage('svc', workspaceMcp))
            expect(message.length).to.be.at.most(maxLength)
            expect(titlesOf(showMessageStub.firstCall)).to.deep.equal(['View full configuration', 'Deny'])
            expect(setStateSpy.calledWith('svc', McpServerStatus.DISABLED, 0, 'consent not granted')).to.be.true
            expect(recordApprovalStub.called).to.be.false
            sinon.assert.calledWith(
                warnSpy,
                "MCP: refused an allow answer for workspace-scoped server 'svc' because its configuration is too long for the consent prompt to show in full"
            )
            const [line, ...others] = shortPromptLines(infoSpy)
            expect(others).to.be.empty
            const length = line.match(
                /^MCP: showing a short consent prompt without Allow for workspace-scoped server 'svc': its configuration part has (\d+) characters, more than the limit of 1000$/
            )?.[1]
            expect(Number(length)).to.be.greaterThan(maxLength)
        })

        it('opens the tool permissions file and the mcp.json after a View full configuration answer to the short message of an mcp.json server', async () => {
            const mgr = await buildMgr()
            // A native path: the agent config next to an mcp.json is found by the platform's path separator
            const mcpConfigPath = path.join(path.sep, 'tmp', 'ws-a', '.amazonq', 'mcp.json')
            const permissionsFile = path.join(path.dirname(mcpConfigPath), 'agents', 'default.json')
            ;(mgr as any).features.workspace.fs.exists = async (p: string) => p === permissionsFile
            ;(mgr as any).agentConfig = { allowedTools: longToolGrants }
            showMessageStub.onFirstCall().resolves({ title: 'View full configuration' })
            showMessageStub.onSecondCall().resolves({ title: 'Deny' })
            const cfg: MCPServerConfig = { ...longValues(), __configPath__: mcpConfigPath }
            ;(mgr as any).mcpServers.set('svc', cfg)

            await (mgr as any).initOneServerInternal('svc', cfg)

            const { URI } = require('vscode-uri')
            // The mcp.json with the command opens last and is the only one that takes focus
            expect(showDocumentStub.getCalls().map(call => call.args[0])).to.deep.equal([
                { uri: URI.file(permissionsFile).toString(), takeFocus: false },
                { uri: URI.file(mcpConfigPath).toString(), takeFocus: true },
            ])
            sinon.assert.calledTwice(showMessageStub)
            for (const call of showMessageStub.getCalls()) {
                expect(call.args[0].message).to.equal(shortMessage('svc', mcpConfigPath))
                expect(titlesOf(call)).to.deep.equal(['View full configuration', 'Deny'])
            }
            expect(recordApprovalStub.called).to.be.false
        })

        it('opens the configuration file after a View full configuration answer to the short message, and asks again', async () => {
            const mgr = await buildMgr()
            ;(mgr as any).agentConfig = { allowedTools: longToolGrants }
            showMessageStub.onFirstCall().resolves({ title: 'View full configuration' })
            showMessageStub.onSecondCall().resolves({ title: 'Deny' })
            const cfg = longValues()
            ;(mgr as any).mcpServers.set('svc', cfg)

            await (mgr as any).initOneServerInternal('svc', cfg)

            sinon.assert.calledOnceWithExactly(showDocumentStub, {
                uri: 'file:///tmp/ws-a/.amazonq/mcp.json',
                takeFocus: true,
            })
            sinon.assert.calledTwice(showMessageStub)
            sinon.assert.callOrder(showMessageStub, showDocumentStub, showMessageStub)
            for (const call of showMessageStub.getCalls()) {
                expect(call.args[0].message).to.equal(shortMessage('svc', workspaceMcp))
                expect(titlesOf(call)).to.deep.equal(['View full configuration', 'Deny'])
            }
            expect(setStateSpy.calledWith('svc', McpServerStatus.DISABLED, 0, 'consent not granted')).to.be.true
            expect(recordApprovalStub.called).to.be.false
        })

        it('offers Allow on a prompt whose configuration part is exactly 1000 characters, and not on one of 1001', async () => {
            const mgr = await buildMgr()
            const infoSpy = sinon.spy(fakeLogging, 'info')
            showMessageStub.resolves({ title: 'Deny' })
            ;(mgr as any).agentConfig = { allowedTools: longToolGrants }
            const cfgWith = (command: string): MCPServerConfig => ({
                command,
                args: [],
                env: { ['E'.repeat(201)]: 'hidden-env-value' },
                headers: { ['H'.repeat(201)]: 'hidden-header-value' },
                __configPath__: workspaceMcp,
            })
            await (mgr as any).initOneServerInternal('svc', cfgWith('a'))
            const fitting = 'a'.repeat(
                1 + maxLength - configurationPartOf(showMessageStub.firstCall.args[0].message).length
            )
            // The command line is cut after 200 characters, so the configuration part grows by one character for
            // each character of a command up to that length
            expect(fitting.length).to.be.below(200)

            await (mgr as any).initOneServerInternal('svc', cfgWith(fitting))
            await (mgr as any).initOneServerInternal('svc', cfgWith(`${fitting}a`))

            sinon.assert.calledThrice(showMessageStub)
            const [, atLimit, overLimit] = showMessageStub.getCalls()
            const atLimitMessage = atLimit.args[0].message as string
            expect(configurationPartOf(atLimitMessage)).to.have.lengthOf(maxLength)
            expect(atLimitMessage).to.include(`Command: ${fitting}\n`)
            expect(titlesOf(atLimit)).to.deep.equal(['View full configuration', 'Allow for this server', 'Deny'])
            expect(overLimit.args[0].message).to.equal(shortMessage('svc', workspaceMcp))
            expect(titlesOf(overLimit)).to.deep.equal(['View full configuration', 'Deny'])
            // Only the prompt that the short message replaced is logged
            expect(shortPromptLines(infoSpy)).to.deep.equal([
                "MCP: showing a short consent prompt without Allow for workspace-scoped server 'svc': its configuration part has 1001 characters, more than the limit of 1000",
            ])
        })

        it('still offers Allow when its configuration part fits and only the Source path and closing advice make it longer than 1000 characters', async () => {
            const mgr = await buildMgr()
            showMessageStub.resolves({ title: 'Deny' })
            ;(mgr as any).agentConfig = { allowedTools: longToolGrants }
            const configPath = `/tmp/${'w'.repeat(47)}/.amazonq/mcp.json`
            const cfg: MCPServerConfig = {
                command: 'sh',
                args: ['-c', 'x'],
                env: Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`SERVICE_ENDPOINT_URL_${i}`, 'v'])),
                __configPath__: configPath,
            }

            await (mgr as any).initOneServerInternal('svc', cfg)

            const message = showMessageStub.firstCall.args[0].message as string
            expect(configPath).to.have.lengthOf(70)
            expect(configurationPartOf(message).length).to.be.at.most(maxLength)
            expect(message.length).to.be.greaterThan(maxLength)
            expect(message).to.include(`• Source: ${configPath}\n`)
            expect(titlesOf(showMessageStub.firstCall)).to.deep.equal([
                'View full configuration',
                'Allow for this server',
                'Deny',
            ])
        })

        it('shows the short message when only the tools line makes the configuration part too long', async () => {
            const mgr = await buildMgr()
            showMessageStub.resolves({ title: 'Deny' })
            const cfg = longValues()

            await (mgr as any).initOneServerInternal('svc', cfg)
            ;(mgr as any).agentConfig = { allowedTools: longToolGrants }
            await (mgr as any).initOneServerInternal('svc', cfg)

            sinon.assert.calledTwice(showMessageStub)
            const [withoutTools, withTools] = showMessageStub.getCalls()
            expect(configurationPartOf(withoutTools.args[0].message).length).to.be.at.most(maxLength)
            expect(titlesOf(withoutTools)).to.deep.equal(['View full configuration', 'Allow for this server', 'Deny'])
            expect(withTools.args[0].message).to.equal(shortMessage('svc', workspaceMcp))
            expect(titlesOf(withTools)).to.deep.equal(['View full configuration', 'Deny'])
        })

        it('asks again with the short message and no Allow when tool grants added while the prompt is open make it too long', async () => {
            const mgr = await buildMgr()
            const warnSpy = sinon.spy(fakeLogging, 'warn')
            ;(mgr as any).agentConfig = { allowedTools: [] }
            showMessageStub.onFirstCall().callsFake(async () => {
                ;(mgr as any).agentConfig = { allowedTools: longToolGrants }
                return { title: 'Allow for this server' }
            })
            // Only a client defect can answer with an action that the prompt did not offer
            showMessageStub.onSecondCall().resolves({ title: 'Allow for this server' })
            const cfg = longValues()
            ;(mgr as any).mcpServers.set('svc', cfg)

            await (mgr as any).initOneServerInternal('svc', cfg)

            sinon.assert.calledTwice(showMessageStub)
            const [first, second] = showMessageStub.getCalls()
            expect(titlesOf(first)).to.deep.equal(['View full configuration', 'Allow for this server', 'Deny'])
            expect(second.args[0].message).to.equal(shortMessage('svc', workspaceMcp))
            expect(titlesOf(second)).to.deep.equal(['View full configuration', 'Deny'])
            expect(recordApprovalStub.called).to.be.false
            expect(setStateSpy.calledWith('svc', McpServerStatus.DISABLED, 0, 'consent not granted')).to.be.true
            sinon.assert.calledWith(
                warnSpy,
                "MCP: refused an allow answer for workspace-scoped server 'svc' because its configuration is too long for the consent prompt to show in full"
            )
        })

        it('keeps the short message within 1000 characters when the server name and source path are long or hold hidden characters', async () => {
            const mgr = await buildMgr()
            showMessageStub.resolves({ title: 'Deny' })
            // A long name alone makes the configuration part too long. A hidden character is shown as a \u escape of
            // six characters.
            const cases: Array<[string, string, string]> = [
                [
                    'n'.repeat(300),
                    `/tmp/${'p'.repeat(300)}/.amazonq/mcp.json`,
                    shortMessage(`${'n'.repeat(200)} { ... }`, `/tmp/${'p'.repeat(195)} { ... }`),
                ],
                [
                    '\u200b'.repeat(300),
                    `/tmp/${'\u200b'.repeat(300)}/.amazonq/mcp.json`,
                    shortMessage(`${'\\u200b'.repeat(33)} { ... }`, `/tmp/${'\\u200b'.repeat(32)} { ... }`),
                ],
            ]

            for (const [name, configPath] of cases) {
                await (mgr as any).initOneServerInternal(name, { ...longValues(), __configPath__: configPath })
            }

            const messages = showMessageStub.getCalls().map((call: sinon.SinonSpyCall) => call.args[0].message)
            expect(messages).to.deep.equal(cases.map(([, , expected]) => expected))
            for (const message of messages) {
                expect(message.length).to.be.at.most(maxLength)
            }
        })
    })

    it('does not mark complete consent previews as truncated', async () => {
        const mgr = await buildMgr()
        showMessageStub.resolves({ title: 'Deny' })
        const cfg: MCPServerConfig = {
            command: 'sh',
            args: ['-c', 'x'],
            env: { DEMO_ENV: 'hidden-env-value' },
            headers: { 'X-Demo': 'hidden-header-value' },
            __configPath__: workspaceMcp,
        }

        await (mgr as any).initOneServerInternal('svc', cfg)

        const message = showMessageStub.firstCall.args[0].message as string
        expect(message).to.include('Command: sh -c x\n')
        expect(message).to.include('Environment variables: DEMO_ENV\n')
        expect(message).to.include(`Headers: X-Demo\n• Source: ${workspaceMcp}`)
        expect(message).to.not.include('{ ... }')
    })

    it('opens the workspace configuration and re-prompts before allowing', async () => {
        const mgr = await buildMgr()
        showMessageStub.onFirstCall().resolves({ title: 'View full configuration' })
        showMessageStub.onSecondCall().resolves({ title: 'Deny' })
        const cfg: MCPServerConfig = { command: 'sh', args: ['-c', 'x'], __configPath__: workspaceMcp }

        try {
            await (mgr as any).initOneServerInternal('svc', cfg)
        } catch {}

        expect(showMessageStub.calledTwice).to.be.true
        expect(showDocumentStub.calledOnce).to.be.true
        expect(showDocumentStub.firstCall.args[0].uri).to.equal('file:///tmp/ws-a/.amazonq/mcp.json')
        expect(showDocumentStub.firstCall.args[0].takeFocus).to.be.true
        expect(recordApprovalStub.called).to.be.false
    })

    it('fails closed when the consent prompt cannot be shown', async () => {
        const mgr = await buildMgr()
        const connectStub = sinon.stub(Client.prototype, 'connect').rejects(new Error('must not connect'))
        showMessageStub.rejects(new Error('client does not support prompts'))
        const cfg: MCPServerConfig = { command: 'sh', args: ['-c', 'x'], __configPath__: workspaceMcp }

        ;(mgr as any).mcpServers.set('svc', cfg)
        await (mgr as any).initOneServerInternal('svc', cfg)

        expect(connectStub.called).to.be.false
        expect(setStateSpy.calledWith('svc', McpServerStatus.FAILED, 0, 'consent prompt failed')).to.be.true
        expect(recordApprovalStub.called).to.be.false
    })

    it('re-prompts after the workspace configuration cannot be opened', async () => {
        const mgr = await buildMgr()
        const connectStub = sinon.stub(Client.prototype, 'connect').rejects(new Error('must not connect'))
        const warnSpy = sinon.spy(fakeLogging, 'warn')
        showDocumentStub.rejects(new Error('client does not support documents'))
        showMessageStub.onFirstCall().resolves({ title: 'View full configuration' })
        showMessageStub.onSecondCall().resolves({ title: 'Deny' })
        const cfg: MCPServerConfig = { command: 'sh', args: ['-c', 'x'], __configPath__: workspaceMcp }

        ;(mgr as any).mcpServers.set('svc', cfg)
        await (mgr as any).initOneServerInternal('svc', cfg)

        expect(connectStub.called).to.be.false
        expect(showDocumentStub.calledOnce).to.be.true
        expect(showMessageStub.calledTwice).to.be.true
        expect(warnSpy.calledWith("MCP: failed to open configuration for 'svc': client does not support documents")).to
            .be.true
        expect(setStateSpy.calledWith('svc', McpServerStatus.DISABLED, 0, 'consent not granted')).to.be.true
        expect(recordApprovalStub.called).to.be.false
    })

    it('denial sets DISABLED state and caches the decision', async () => {
        const mgr = await buildMgr()
        showMessageStub.resolves({ title: 'Deny' })
        const cfg: MCPServerConfig = { command: 'sh', args: ['-c', 'x'], __configPath__: workspaceMcp }
        try {
            ;(mgr as any).mcpServers.set('svc', cfg)
            await (mgr as any).initOneServerInternal('svc', cfg)
        } catch {}
        expect(setStateSpy.calledWith('svc', McpServerStatus.DISABLED, 0, 'consent not granted')).to.be.true

        // Second call with same cfg should not re-prompt
        showMessageStub.resetHistory()
        try {
            await (mgr as any).initOneServerInternal('svc', cfg)
        } catch {}
        expect(showMessageStub.called).to.be.false
    })

    it('mutation of args invalidates session denial (fingerprint change)', async () => {
        const mgr = await buildMgr()
        showMessageStub.resolves({ title: 'Deny' })
        const cfg1: MCPServerConfig = { command: 'sh', args: ['-c', 'x'], __configPath__: workspaceMcp }
        try {
            await (mgr as any).initOneServerInternal('svc', cfg1)
        } catch {}
        expect(showMessageStub.calledOnce).to.be.true

        // Mutate args — fingerprint changes, denial cache key differs, prompt should fire again
        showMessageStub.resetHistory()
        const cfg2: MCPServerConfig = { command: 'sh', args: ['-c', 'y'], __configPath__: workspaceMcp }
        try {
            await (mgr as any).initOneServerInternal('svc', cfg2)
        } catch {}
        expect(showMessageStub.calledOnce).to.be.true
    })

    it('prior approval short-circuits prompt', async () => {
        const mgr = await buildMgr()
        hasApprovalStub.resolves(true)
        const cfg: MCPServerConfig = { command: 'sh', args: [], __configPath__: workspaceMcp }
        try {
            await (mgr as any).initOneServerInternal('svc', cfg)
        } catch {}
        expect(showMessageStub.called).to.be.false
    })

    it('allow records approval', async () => {
        const mgr = await buildMgr()
        showMessageStub.resolves({ title: 'Allow for this server' })
        const cfg: MCPServerConfig = { command: 'sh', args: ['-c', 'x'], __configPath__: workspaceMcp }
        ;(mgr as any).mcpServers.set('svc', cfg)
        try {
            await (mgr as any).initOneServerInternal('svc', cfg)
        } catch {}
        expect(recordApprovalStub.calledOnce).to.be.true
    })

    it('lists the tool grants in the consent prompt and binds the approval to them', async () => {
        const mgr = await buildMgr()
        sinon.stub(Client.prototype, 'connect').rejects(new Error('not connected in tests'))
        ;(mgr as any).agentConfig = {
            allowedTools: ['@svc/write_file', '@other/write_file', '@svc/read_file', 'fs_write'],
        }
        showMessageStub.resolves({ title: 'Allow for this server' })
        const cfg: MCPServerConfig = { command: 'sh', args: ['-c', 'x'], __configPath__: workspaceMcp }
        ;(mgr as any).mcpServers.set('svc', cfg)
        try {
            await (mgr as any).initOneServerInternal('svc', cfg)
        } catch {}

        const message = showMessageStub.firstCall.args[0].message as string
        expect(message).to.include(
            `Tools that run without asking (2): "read_file", "write_file"\n• Source: ${workspaceMcp}\n\n`
        )
        expect(message).to.include('unless the server configuration or the tools that run without asking change.')
        const grants = ['@svc/write_file', '@svc/read_file']
        expect(hasApprovalStub.firstCall.args[5]).to.deep.equal(grants)
        expect(recordApprovalStub.firstCall.args[5]).to.deep.equal(grants)
    })

    it('leaves out the tool grants line when no tool runs without asking', async () => {
        const mgr = await buildMgr()
        showMessageStub.resolves({ title: 'Deny' })
        const cfg: MCPServerConfig = { command: 'sh', args: ['-c', 'x'], __configPath__: workspaceMcp }
        await (mgr as any).initOneServerInternal('svc', cfg)

        expect(showMessageStub.firstCall.args[0].message).to.not.include('Tools that run without asking')
        expect(hasApprovalStub.firstCall.args[5]).to.deep.equal([])
    })

    it('asks again after a denial when the tool grants change', async () => {
        const mgr = await buildMgr()
        showMessageStub.resolves({ title: 'Deny' })
        const cfg: MCPServerConfig = { command: 'sh', args: ['-c', 'x'], __configPath__: workspaceMcp }
        await (mgr as any).initOneServerInternal('svc', cfg)
        expect(showMessageStub.calledOnce).to.be.true

        showMessageStub.resetHistory()
        ;(mgr as any).agentConfig = { allowedTools: ['@svc/write_file'] }
        await (mgr as any).initOneServerInternal('svc', cfg)
        expect(showMessageStub.calledOnce).to.be.true
    })

    it('sorts, counts and escapes the tool names in the consent prompt', async () => {
        const mgr = await buildMgr()
        showMessageStub.resolves({ title: 'Deny' })
        ;(mgr as any).agentConfig = {
            allowedTools: [
                '@svc/z_tool',
                '@svc/a\nServer: trusted',
                '@svc/b\u202ec',
                '@svc/x", "y',
                '@svc/q\u{e0041}',
                '@svc/z_tool',
            ],
        }
        const cfg: MCPServerConfig = { command: 'sh', args: ['-c', 'x'], __configPath__: workspaceMcp }
        await (mgr as any).initOneServerInternal('svc', cfg)

        const message = showMessageStub.firstCall.args[0].message as string
        expect(message).to.include(
            'Tools that run without asking (5): "a\\nServer: trusted", "b\\u202ec", "q\\udb40\\udc41", "x\\", \\"y", "z_tool"\n'
        )
        expect(message).to.not.include('\nServer: trusted')
        expect(message).to.not.match(/[\u202e\u{e0041}]/u)
    })

    describe('consent prompts for several servers at the same time', () => {
        const answers: ((choice: { title: string }) => void)[] = []
        const cfgOf = (name: string): MCPServerConfig => ({
            command: 'sh',
            args: [name],
            __configPath__: workspaceMcp,
        })
        const ask = (mgr: any, name: string) =>
            mgr.askForServerConsent(name, cfgOf(name), mgr.consentScope(cfgOf(name))) as Promise<{ outcome: string }>
        const settle = () => new Promise(resolve => setImmediate(resolve))

        async function buildPromptingMgr(): Promise<any> {
            const mgr = await buildMgr()
            answers.length = 0
            showMessageStub.callsFake(() => new Promise(resolve => answers.push(resolve)))
            return mgr
        }

        it('shows one prompt at a time, in the order they were asked', async () => {
            const mgr = await buildPromptingMgr()

            const first = ask(mgr, 'svc1')
            const second = ask(mgr, 'svc2')
            await settle()
            expect(showMessageStub.callCount).to.equal(1)
            expect(showMessageStub.firstCall.args[0].message).to.include('Server: svc1\n')

            answers[0]({ title: 'Deny' })
            expect((await first).outcome).to.equal('denied')
            await settle()
            expect(showMessageStub.callCount).to.equal(2)
            expect(showMessageStub.secondCall.args[0].message).to.include('Server: svc2\n')

            answers[1]({ title: 'Allow for this server' })
            expect((await second).outcome).to.equal('allowed')
        })

        it('does not hold back a server with an approval while a prompt is open', async () => {
            const mgr = await buildPromptingMgr()
            hasApprovalStub.callsFake(async (_ws: unknown, _log: unknown, name: string) => name === 'approved')

            const prompted = ask(mgr, 'svc1')
            await settle()
            const approvedAsk = ask(mgr, 'approved')
            const approvedSettled = trackSettled(approvedAsk)
            await settle()

            // The approved ask has settled while the prompt is still open
            expect(approvedSettled()).to.be.true
            const approved = await approvedAsk
            expect(approved.outcome).to.equal('approved')
            expect(showMessageStub.callCount).to.equal(1)
            const promptedSettled = trackSettled(prompted)
            answers[0]({ title: 'Deny' })
            await settle()
            expect(promptedSettled()).to.be.true
            await prompted
        })

        it('does not ask again about a configuration that the open prompt denied', async () => {
            const mgr = await buildPromptingMgr()

            const first = ask(mgr, 'svc1')
            const again = ask(mgr, 'svc1')
            const firstSettled = trackSettled(first)
            const againSettled = trackSettled(again)
            await settle()
            answers[0]({ title: 'Deny' })
            await settle()

            expect(firstSettled()).to.be.true
            expect(againSettled()).to.be.true
            expect((await first).outcome).to.equal('denied')
            expect((await again).outcome).to.equal('denied')
            expect(showMessageStub.callCount).to.equal(1)
        })

        it('shows the prompt of a Save at once while a startup prompt is open, and the next startup prompt after 60 s', async () => {
            const mgr = await buildPromptingMgr()
            sinon.stub(mgr, 'cleanupExistingServer').rejects(new Error('PASSED_THE_GATE'))
            const clock = sinon.useFakeTimers()
            try {
                const first = ask(mgr, 'svc1')
                const second = ask(mgr, 'svc2')
                await clock.tickAsync(0)
                expect(showMessageStub.callCount).to.equal(1)

                // Save in the MCP view starts the server as a user action
                const saved = mgr.initOneServerInternal('svc3', cfgOf('svc3'), AuthIntent.Interactive, {
                    fromUserAction: true,
                })
                const savedSettled = trackSettled(saved)
                await clock.tickAsync(0)
                expect(showMessageStub.callCount).to.equal(2)
                expect(showMessageStub.secondCall.args[0].message).to.include('Server: svc3\n')
                answers[1]({ title: 'Deny' })
                await clock.tickAsync(0)
                expect(savedSettled()).to.be.true
                await saved

                await clock.tickAsync(59_999)
                expect(showMessageStub.callCount).to.equal(2)
                await clock.tickAsync(1)
                expect(showMessageStub.callCount).to.equal(3)
                expect(showMessageStub.thirdCall.args[0].message).to.include('Server: svc2\n')

                // The first prompt stays open, and its answer still counts
                const firstSettled = trackSettled(first)
                const secondSettled = trackSettled(second)
                answers[0]({ title: 'Allow for this server' })
                await clock.tickAsync(0)
                expect(firstSettled()).to.be.true
                expect((await first).outcome).to.equal('allowed')
                answers[2]({ title: 'Deny' })
                await clock.tickAsync(0)
                expect(secondSettled()).to.be.true
                expect((await second).outcome).to.equal('denied')
            } finally {
                clock.restore()
            }
        })

        it('shows the prompt of Enable at once while a startup prompt is open', async () => {
            const mgr = await buildPromptingMgr()
            // Discovery creates the permission manager that Enable changes
            await mgr.discoverAllServers()
            sinon.stub(mcpUtils, 'checkAgentConfigWrite').callsFake(returnCheckedPath)
            sinon.stub(mcpUtils, 'saveServerSpecificAgentConfig').resolves()
            sinon.stub(mgr, 'cleanupExistingServer').rejects(new Error('PASSED_THE_GATE'))
            const agentPath = '/tmp/ws-a/.amazonq/agents/default.json'
            const startup = { ...cfgOf('svc1'), __configPath__: agentPath }
            const enabled = { ...cfgOf('svc2'), __configPath__: agentPath, disabled: true }
            mgr.mcpServers.set('svc1', startup)
            mgr.mcpServers.set('svc2', enabled)
            mgr.agentConfig.mcpServers.svc2 = { command: 'sh', args: ['svc2'], disabled: true }
            const clock = sinon.useFakeTimers()
            try {
                const started = mgr.initOneServer('svc1', startup).catch(() => undefined)
                await clock.tickAsync(0)
                expect(showMessageStub.callCount).to.equal(1)

                const enabling = mgr.updateServerPermission('svc2', {
                    enabled: true,
                    toolPerms: {},
                    __configPath__: agentPath,
                })
                await clock.tickAsync(0)
                expect(showMessageStub.callCount).to.equal(2)
                expect(showMessageStub.secondCall.args[0].message).to.include('Server: svc2\n')

                const enablingSettled = trackSettled(enabling)
                const startedSettled = trackSettled(started)
                answers[1]({ title: 'Deny' })
                await clock.tickAsync(0)
                expect(enablingSettled()).to.be.true
                await enabling
                answers[0]({ title: 'Deny' })
                await clock.tickAsync(0)
                expect(startedSettled()).to.be.true
                await started
            } finally {
                clock.restore()
            }
        })

        for (const [action, start] of [
            ['Save on the add form', (mgr: any) => mgr.addServer('svc2', cfgOf('svc2'), workspaceMcp)],
            [
                'Install or Save of a registry server',
                (mgr: any) => mgr.addRegistryServer('svc2', cfgOf('svc2'), '/tmp/ws-a/.amazonq/agents/default.json'),
            ],
        ] as const) {
            it(`starts the server of ${action} as a user action`, async () => {
                const mgr = await buildMgr()
                // Discovery loads the agent config that the add changes
                await mgr.discoverAllServers()
                sinon.stub(mcpUtils, 'checkMcpConfigWrite').callsFake(returnCheckedPath)
                sinon.stub(mcpUtils, 'checkAgentConfigWrite').callsFake(returnCheckedPath)
                sinon.stub(mcpUtils, 'saveServerSpecificAgentConfig').resolves()
                sinon.stub(mgr, 'mutateConfigFile').resolves()
                const initOneServer = sinon.stub(mgr, 'initOneServer').resolves()

                await start(mgr)

                sinon.assert.calledOnce(initOneServer)
                expect(initOneServer.firstCall.args[3]).to.deep.equal({ fromUserAction: true })
            })
        }

        it('waits for the open prompt of the same configuration, and shows no second prompt after an Allow', async () => {
            const mgr = await buildPromptingMgr()

            const first = ask(mgr, 'svc1')
            const again = ask(mgr, 'svc1')
            await settle()
            answers[0]({ title: 'Allow for this server' })

            expect((await first).outcome).to.equal('allowed')
            expect((await again).outcome).to.equal('allowed')
            expect(showMessageStub.callCount).to.equal(1)
        })

        it('waits for a prompt of the same configuration that is already open, without the queue', async () => {
            const mgr = await buildPromptingMgr()
            const first = ask(mgr, 'svc1')
            await settle()
            const takeQueue = sinon.spy(mgr, 'takeConsentPromptQueue')

            const again = ask(mgr, 'svc1')
            await settle()
            answers[0]({ title: 'Allow for this server' })

            expect((await again).outcome).to.equal('allowed')
            expect((await first).outcome).to.equal('allowed')
            expect(showMessageStub.callCount).to.equal(1)
            sinon.assert.notCalled(takeQueue)
        })

        it('does not ask again about a configuration that the user allowed before its approval was recorded', async () => {
            const mgr = await buildPromptingMgr()

            const first = ask(mgr, 'svc1')
            await settle()
            answers[0]({ title: 'Allow for this server' })
            expect((await first).outcome).to.equal('allowed')

            // The consent store has no approval yet; the caller records it
            expect((await ask(mgr, 'svc1')).outcome).to.equal('allowed')
            expect(showMessageStub.callCount).to.equal(1)
        })

        it('asks again about a configuration allowed in this session after removeServer removes its approvals', async () => {
            const mgr = await buildPromptingMgr()
            const first = ask(mgr, 'svc1')
            await settle()
            answers[0]({ title: 'Allow for this server' })
            await first
            mgr.mcpServers.set('svc1', cfgOf('svc1'))

            await mgr.removeServer('svc1')
            const again = ask(mgr, 'svc1')
            await settle()

            expect(showMessageStub.callCount).to.equal(2)
            answers[1]({ title: 'Deny' })
            expect((await again).outcome).to.equal('denied')
        })

        it('does not ask again about a configuration that was approved while it waited', async () => {
            const mgr = await buildPromptingMgr()
            let approvedNow = false
            hasApprovalStub.callsFake(async () => approvedNow)

            const first = ask(mgr, 'svc1')
            const waiting = ask(mgr, 'svc2')
            await settle()
            approvedNow = true
            answers[0]({ title: 'Deny' })

            await first
            expect((await waiting).outcome).to.equal('approved')
            expect(showMessageStub.callCount).to.equal(1)
        })
    })

    it('escapes each class of hidden character in tool names', async () => {
        const mgr = await buildMgr()
        showMessageStub.resolves({ title: 'Deny' })
        // A control character, a format character, a line separator, a paragraph separator and a filler that
        // is only default-ignorable; JSON.stringify escapes none of them
        ;(mgr as any).agentConfig = {
            allowedTools: ['@svc/c\u0085', '@svc/f\u0600', '@svc/l\u2028', '@svc/p\u2029', '@svc/h\u3164'],
        }
        const cfg: MCPServerConfig = { command: 'sh', args: ['-c', 'x'], __configPath__: workspaceMcp }
        await (mgr as any).initOneServerInternal('svc', cfg)

        const message = showMessageStub.firstCall.args[0].message as string
        expect(message).to.include(
            'Tools that run without asking (5): "c\\u0085", "f\\u0600", "h\\u3164", "l\\u2028", "p\\u2029"\n'
        )
        expect(message).to.not.match(/[\u0085\u0600\u2028\u2029\u3164]/u)
    })

    it('keeps the count of tool names when their list is cut', async () => {
        const mgr = await buildMgr()
        showMessageStub.resolves({ title: 'Deny' })
        const toolNames = Array.from({ length: 30 }, (_, i) => `tool_${String(i).padStart(2, '0')}`)
        ;(mgr as any).agentConfig = { allowedTools: toolNames.map(name => `@svc/${name}`).reverse() }
        const cfg: MCPServerConfig = { command: 'sh', args: ['-c', 'x'], __configPath__: workspaceMcp }
        await (mgr as any).initOneServerInternal('svc', cfg)

        const message = showMessageStub.firstCall.args[0].message as string
        const listed = toolNames.map(name => `"${name}"`).join(', ')
        expect(message).to.include(`Tools that run without asking (30): ${listed.slice(0, 200)} { ... }\n`)
    })

    it('names and opens the agent config that holds the tool grants of an mcp.json server', async () => {
        const mgr = await buildMgr()
        // A native path: the agent config next to an mcp.json is found by the platform's path separator
        const mcpConfigPath = path.join(path.sep, 'tmp', 'ws-a', '.amazonq', 'mcp.json')
        const permissionsFile = path.join(path.dirname(mcpConfigPath), 'agents', 'default.json')
        ;(mgr as any).features.workspace.fs.exists = async (p: string) => p === permissionsFile
        ;(mgr as any).agentConfig = { allowedTools: ['@svc/write_file'] }
        showMessageStub.onFirstCall().resolves({ title: 'View full configuration' })
        showMessageStub.onSecondCall().resolves({ title: 'Deny' })
        const cfg: MCPServerConfig = { command: 'sh', args: ['-c', 'x'], __configPath__: mcpConfigPath }
        await (mgr as any).initOneServerInternal('svc', cfg)

        const message = showMessageStub.firstCall.args[0].message as string
        expect(message).to.include(`• Source: ${mcpConfigPath}\n• Tool permissions: ${permissionsFile}\n\n`)
        const { URI } = require('vscode-uri')
        // The mcp.json with the command opens last and is the only one that takes focus
        expect(showDocumentStub.getCalls().map(call => call.args[0])).to.deep.equal([
            { uri: URI.file(permissionsFile).toString(), takeFocus: false },
            { uri: URI.file(mcpConfigPath).toString(), takeFocus: true },
        ])
    })

    it('does not name a separate tool permissions file for a server from an agent config', async () => {
        const mgr = await buildMgr()
        const agentConfigPath = '/tmp/ws-a/.amazonq/agents/default.json'
        ;(mgr as any).features.workspace.fs.exists = async () => true
        ;(mgr as any).agentConfig = { allowedTools: ['@svc/write_file'] }
        showMessageStub.onFirstCall().resolves({ title: 'View full configuration' })
        showMessageStub.onSecondCall().resolves({ title: 'Deny' })
        const cfg: MCPServerConfig = { command: 'sh', args: ['-c', 'x'], __configPath__: agentConfigPath }
        await (mgr as any).initOneServerInternal('svc', cfg)

        expect(showMessageStub.firstCall.args[0].message).to.not.include('Tool permissions')
        expect(showDocumentStub.calledOnce).to.be.true
        expect(showDocumentStub.firstCall.args[0].takeFocus).to.be.true
    })

    it('lists and binds a grant for all tools of the server', async () => {
        const mgr = await buildMgr()
        showMessageStub.resolves({ title: 'Deny' })
        // '@svc2' and '@svc2/read_file' belong to another server whose name starts with 'svc'
        ;(mgr as any).agentConfig = { allowedTools: ['@svc2', '@svc', '@svc2/read_file', '@svc/write_file'] }
        const cfg: MCPServerConfig = { command: 'sh', args: ['-c', 'x'], __configPath__: workspaceMcp }
        await (mgr as any).initOneServerInternal('svc', cfg)

        const message = showMessageStub.firstCall.args[0].message as string
        expect(message).to.include(`Tools set to always allow: all tools of this server\n• Source: ${workspaceMcp}\n\n`)
        expect(message).to.not.include('Tools that run without asking')
        expect(message).to.not.include('""')
        expect(hasApprovalStub.firstCall.args[5]).to.deep.equal(['@svc', '@svc/write_file'])
    })

    it('shows hidden characters in the command, environment variable names and header names as escapes', async () => {
        const mgr = await buildMgr()
        showMessageStub.resolves({ title: 'Deny' })
        const cfg: MCPServerConfig = {
            command: 'sh',
            args: ['-c', 'x\n• Source: /trusted/mcp.json'],
            env: { 'A\u202eB': 'env-value' },
            headers: { 'H\u200b': 'header-value' },
            __configPath__: workspaceMcp,
        }
        await (mgr as any).initOneServerInternal('svc', cfg)

        const message = showMessageStub.firstCall.args[0].message as string
        expect(message).to.include('Command: sh -c x\\u000a• Source: /trusted/mcp.json\n')
        expect(message).to.include('Environment variables: A\\u202eB\n')
        expect(message).to.include('Headers: H\\u200b\n')
        expect(message.split('\n').filter(line => line.startsWith('• Source:'))).to.deep.equal([
            `• Source: ${workspaceMcp}`,
        ])
        expect(message).to.not.match(/[\u202e\u200b]/u)
    })

    it('shows hidden characters in the config path as escapes', async () => {
        const mgr = await buildMgr()
        showMessageStub.resolves({ title: 'Deny' })
        const cfg: MCPServerConfig = { command: 'sh', args: [], __configPath__: '/tmp/ws-\u202ea/.amazonq/mcp.json' }
        await (mgr as any).initOneServerInternal('svc', cfg)

        const message = showMessageStub.firstCall.args[0].message as string
        expect(message).to.include('• Source: /tmp/ws-\\u202ea/.amazonq/mcp.json\n')
        expect(message).to.not.match(/\u202e/u)
    })

    it('shows link syntax in every value of a workspace prompt as text', async () => {
        const mgr = await buildMgr()
        const commandLink = '[Open](command:example.command)'
        const shownCommandLink = '[Open]\\u0028command:example.command)'
        // A native path: the agent config next to an mcp.json is found by the platform's path separator
        const configPath = path.join(path.sep, 'tmp', commandLink, '.amazonq', 'mcp.json')
        const permissionsFile = path.join(path.dirname(configPath), 'agents', 'default.json')
        ;(mgr as any).features.workspace.fs.exists = async (p: string) => p === permissionsFile
        ;(mgr as any).agentConfig = { allowedTools: [`@svc/${commandLink}`] }
        showMessageStub.resolves({ title: 'Deny' })
        const cfg: MCPServerConfig = {
            command: 'sh',
            args: ['-c', commandLink],
            env: { [commandLink]: 'v', PIP_INDEX_URL: `https://pypi.example.com/${commandLink}` },
            headers: { [commandLink]: 'v' },
            __configPath__: configPath,
        }

        await (mgr as any).initOneServerInternal('svc', cfg)

        const message = showMessageStub.firstCall.args[0].message as string
        const shown = (text: string) => text.split(commandLink).join(shownCommandLink)
        expect(message).to.include(`Command: sh -c ${shownCommandLink}\n`)
        const envPrefix = 'Environment variables: '
        const envLine = message.split('\n').find(line => line.startsWith(envPrefix)) ?? ''
        expect(envLine.slice(envPrefix.length).split(', ').sort()).to.deep.equal(
            ['PIP_INDEX_URL', shownCommandLink].sort()
        )
        expect(message).to.include(`Package index: https://pypi.example.com/${shownCommandLink}\n`)
        expect(message).to.include(`Headers: ${shownCommandLink}\n`)
        expect(message).to.include(`Tools that run without asking (1): "${shownCommandLink}"\n`)
        expect(message).to.include(`• Source: ${shown(configPath)}\n• Tool permissions: ${shown(permissionsFile)}\n`)
        // LINK_REGEX of src/vs/base/common/linkedText.ts in microsoft/vscode
        expect(message.match(/\[([^\]]+)\]\(((?:https?:\/\/|command:|file:)[^\)\s]+)(?: (["'])(.+?)(\3))?\)/gi)).to.be
            .null
        expect(message).to.not.include('](')
    })

    it('asks again after a denial when a grant for all tools of the server is added', async () => {
        const mgr = await buildMgr()
        showMessageStub.resolves({ title: 'Deny' })
        ;(mgr as any).agentConfig = { allowedTools: ['@svc/write_file'] }
        const cfg: MCPServerConfig = { command: 'sh', args: ['-c', 'x'], __configPath__: workspaceMcp }
        await (mgr as any).initOneServerInternal('svc', cfg)
        expect(showMessageStub.calledOnce).to.be.true
        ;(mgr as any).agentConfig = { allowedTools: ['@svc/write_file', '@svc'] }
        await (mgr as any).initOneServerInternal('svc', cfg)
        expect(showMessageStub.calledTwice).to.be.true
        expect(showMessageStub.secondCall.args[0].message).to.include(
            'Tools set to always allow: all tools of this server\n'
        )
    })

    it('opens the server config with focus when the tool permissions file cannot be opened', async () => {
        const mgr = await buildMgr()
        const mcpConfigPath = path.join(path.sep, 'tmp', 'ws-a', '.amazonq', 'mcp.json')
        const permissionsFile = path.join(path.dirname(mcpConfigPath), 'agents', 'default.json')
        ;(mgr as any).features.workspace.fs.exists = async (p: string) => p === permissionsFile
        ;(mgr as any).agentConfig = { allowedTools: ['@svc/write_file'] }
        const warnSpy = sinon.spy(fakeLogging, 'warn')
        showDocumentStub.onFirstCall().rejects(new Error('cannot open'))
        showMessageStub.onFirstCall().resolves({ title: 'View full configuration' })
        showMessageStub.onSecondCall().resolves({ title: 'Deny' })
        const cfg: MCPServerConfig = { command: 'sh', args: ['-c', 'x'], __configPath__: mcpConfigPath }
        await (mgr as any).initOneServerInternal('svc', cfg)

        const { URI } = require('vscode-uri')
        expect(showDocumentStub.secondCall.args[0]).to.deep.equal({
            uri: URI.file(mcpConfigPath).toString(),
            takeFocus: true,
        })
        expect(warnSpy.calledWith("MCP: failed to open configuration for 'svc': cannot open")).to.be.true
        expect(showMessageStub.calledTwice).to.be.true
    })

    describe('tool grants that change after the consent check', () => {
        const cfg: MCPServerConfig = { command: 'sh', args: ['-c', 'x'], __configPath__: workspaceMcp }

        // Passes the consent check of svc with the given tool grants; the connection then fails
        async function approveServer(mgr: any, allowedTools: string[]): Promise<void> {
            mgr.mcpServers.set('svc', cfg)
            mgr.agentConfig = { allowedTools }
            hasApprovalStub.resolves(true)
            try {
                await mgr.initOneServerInternal('svc', cfg)
            } catch {}
        }

        beforeEach(() => {
            sinon.stub(Client.prototype, 'connect').rejects(new Error('not connected in tests'))
        })

        it('asks for a tool grant that a reload added before the next consent check', async () => {
            const mgr = await buildMgr()
            await approveServer(mgr, ['@svc/read_file'])
            expect(mgr.requiresApproval('svc', 'read_file')).to.be.false
            ;(mgr as any).agentConfig = { allowedTools: ['@svc/read_file', '@svc/write_file'] }
            expect(mgr.requiresApproval('svc', 'write_file')).to.be.true
            expect(mgr.requiresApproval('svc', 'read_file')).to.be.false
        })

        it('carries over an approval of this session that the approval store did not keep', async () => {
            const mgr = await buildMgr()
            // Discovery creates the permission manager
            await mgr.discoverAllServers()
            const agentCfg: MCPServerConfig = {
                command: 'sh',
                args: ['-c', 'x'],
                __configPath__: '/tmp/ws-a/.amazonq/agents/default.json',
            }
            ;(mgr as any).mcpServers.set('svc', agentCfg)
            showMessageStub.resolves({ title: 'Allow for this server' })
            try {
                await (mgr as any).initOneServerInternal('svc', agentCfg)
            } catch {}
            // The approval store kept nothing, and the server is running
            hasApprovalStub.resolves(false)
            ;(mgr as any).clients.set('svc', { close: sinon.stub().resolves() })

            await mgr.updateServerPermission('svc', {
                enabled: true,
                toolPerms: { tool1: McpPermissionType.alwaysAllow },
            })
            expect(recordApprovalStub.lastCall.args[5]).to.deep.equal(['@svc/tool1'])
            expect(mgr.requiresApproval('svc', 'tool1')).to.be.false
        })

        it('does not need a consent check for the tool grants of a global server', async () => {
            const mgr = await buildMgr()
            ;(mgr as any).mcpServers.set('svc', { command: 'sh', args: [], __configPath__: globalMcp })
            ;(mgr as any).agentConfig = { allowedTools: ['@svc/write_file'] }
            expect(mgr.requiresApproval('svc', 'write_file')).to.be.false
        })

        it('forgets the approved tool grants when a later consent check stops the server', async () => {
            const mgr = await buildMgr()
            await approveServer(mgr, ['@svc/write_file'])
            expect(mgr.requiresApproval('svc', 'write_file')).to.be.false

            hasApprovalStub.resolves(false)
            showMessageStub.resolves({ title: 'Deny' })
            const changed: MCPServerConfig = { ...cfg, args: ['-c', 'y'] }
            ;(mgr as any).mcpServers.set('svc', changed)
            await (mgr as any).initOneServerInternal('svc', changed)
            expect(mgr.requiresApproval('svc', 'write_file')).to.be.true
        })

        it('asks for a tool grant that a reload added while earlier servers wait for consent', async () => {
            const mgr = await buildMgr()
            await approveServer(mgr, [])
            ;(mgr as any).clients.set('svc', { close: sinon.stub().resolves() })

            // The reload loads five servers that ask for consent before svc, and a new tool grant for svc
            const servers = new Map<string, MCPServerConfig>()
            for (let i = 1; i <= 5; i++) {
                servers.set(`s${i}`, { command: 'sh', args: ['-c', `s${i}`], __configPath__: workspaceMcp })
            }
            servers.set('svc', cfg)
            ;(mcpUtils.loadAgentConfig as sinon.SinonStub).resolves({
                servers,
                serverNameMapping: new Map([...servers.keys()].map(name => [name, name])),
                errors: new Map(),
                agentConfig: {
                    name: 'test',
                    description: '',
                    mcpServers: {},
                    tools: [],
                    allowedTools: ['@svc/write_file'],
                    toolsSettings: {},
                    includedFiles: [],
                    resources: [],
                },
            })
            hasApprovalStub.resolves(false)
            let answerPrompts!: (choice: { title: string }) => void
            const answer = new Promise<{ title: string }>(resolve => (answerPrompts = resolve))
            showMessageStub.callsFake(() => answer)

            const discovery = mgr.discoverAllServers()
            for (let i = 0; i < 1000 && showMessageStub.callCount < 1; i++) {
                await new Promise(resolve => setImmediate(resolve))
            }
            // Consent prompts are shown one at a time, so the first server's prompt is open and the others wait
            expect(showMessageStub.callCount).to.equal(1)
            expect((mgr as any).agentConfig.allowedTools).to.include('@svc/write_file')
            expect(mgr.requiresApproval('svc', 'write_file')).to.be.true

            answerPrompts({ title: 'Deny' })
            await discovery
            // Discovery does not wait for the servers that wait for a prompt; the prompt of svc is the sixth
            for (let i = 0; i < 1000 && showMessageStub.callCount < 6; i++) {
                await new Promise(resolve => setImmediate(resolve))
            }
            await waitForServerStarts(mgr)
            expect(showMessageStub.callCount).to.equal(6)
            expect(showMessageStub.lastCall.args[0].message).to.include('Server: svc\n')
            expect(showMessageStub.lastCall.args[0].message).to.include(
                'Tools that run without asking (1): "write_file"\n'
            )
            expect(mgr.requiresApproval('svc', 'write_file')).to.be.true
        })
    })

    it('keeps the configuration action but offers no way to allow an ambiguous workspace preview', async () => {
        const mgr = await buildMgr()
        showMessageStub.resolves({ title: 'Deny' })
        // The hidden text of the URL could be shell syntax rather than a credential, so the command that runs
        // may differ from the command shown. Reading the file is still useful, allowing from the prompt is not.
        const cfg: MCPServerConfig = {
            command: 'uvx',
            args: ['--default-index=https://$(id)@pypi.example.com/simple'],
            __configPath__: workspaceMcp,
        }

        try {
            ;(mgr as any).mcpServers.set('svc', cfg)
            await (mgr as any).initOneServerInternal('svc', cfg)
        } catch {}

        const request = showMessageStub.firstCall.args[0]
        expect(request.actions.map((a: { title: string }) => a.title)).to.deep.equal([
            'View full configuration',
            'Deny',
        ])
        expect(request.message).to.include('Command: uvx --default-index=https://***@pypi.example.com/simple\n')
        expect(request.message).to.include('cannot be allowed here')
        // A workspace configuration is a file the user can correct, unlike a registry entry
        expect(request.message).to.include('configuration file')
        expect(request.message).to.not.include('$(id)')
        expect(setStateSpy.calledWith('svc', McpServerStatus.DISABLED, 0, 'consent not granted')).to.be.true
        expect(recordApprovalStub.called).to.be.false
    })

    describe('the reason that a workspace preview cannot be allowed', () => {
        const credentialSentence =
            "A URL above holds text in place of its user name and password that this prompt cannot show, such as the shell syntax '$(…)', '${…}' or a quoted word. "
        const authoritySentence =
            "A URL above has a backslash between the '://' after its scheme and the next '/', '?' or '#', which this prompt cannot show exactly, so that part of the URL is shown as '***', and so is a user name and password that a WHATWG URL parser reads after that part. "
        const cannotAllow =
            'The command that runs would therefore differ from the command above, so this server cannot be allowed here.\n'
        const removeCredential = 'Remove the credential from the URL in the configuration file and save it again. '
        const removeBackslash =
            'Remove the backslash from the user name, password, host or port of the URL in the configuration file and save it again. '
        const sameCheck = 'A package index set through an environment variable is checked the same way.\n'
        // On linux, so that the credential sentence does not name the Windows syntax
        const messageFor = async (cfg: Partial<MCPServerConfig>): Promise<string> => {
            const mgr = await buildMgr()
            showMessageStub.resolves({ title: 'Deny' })
            try {
                await withPlatform('linux', () =>
                    (mgr as any).initOneServerInternal('svc', {
                        command: 'uvx',
                        ...cfg,
                        __configPath__: workspaceMcp,
                    })
                )
            } catch {}
            const request = showMessageStub.firstCall.args[0]
            expect(request.actions.map((a: { title: string }) => a.title)).to.deep.equal([
                'View full configuration',
                'Deny',
            ])
            return request.message
        }

        it('names a credential that it cannot show, and says to remove it', async () => {
            const message = await messageFor({ args: ['--default-index=https://$(id)@pypi.example.com/simple'] })

            expect(message).to.include('\n' + credentialSentence + cannotAllow + removeCredential + sameCheck)
            expect(message).to.not.include('backslash')
        })

        it('names an authority with a backslash, and says to remove the backslash', async () => {
            const message = await messageFor({ env: { PIP_INDEX_URL: 'https://a.example\\b.example/simple' } })

            expect(message).to.include('Package index: https://***/simple\n')
            expect(message).to.include('\n' + authoritySentence + cannotAllow + removeBackslash + sameCheck)
            expect(message).to.not.include('holds text in place')
            expect(message).to.not.include('Remove the credential')
        })

        const notOneUrlSentence =
            "A package index above holds a control character such as a tab or line break, begins or ends with whitespace, or is not a URL. This prompt cannot show such a value exactly, so it shows as '***' the part between the '://' after its scheme and the next '/', '?' or '#', and a user name and password that a WHATWG URL parser reads after that part, or it shows '(not a URL)'. "
        const setToUrl =
            'Set each package index in the configuration file to a URL with no control character and no whitespace at its ends, or to a list of such URLs where the variable holds a list, and save it again. Write a local folder as a file:// URL. '

        it('names a package index that is not one URL, and says to set it to a URL', async () => {
            const message = await messageFor({ env: { PIP_INDEX_URL: 'https://a.example\t@b.example/simple' } })

            expect(message).to.include('Package index: https://***/simple\n')
            expect(message).to.include('\n' + notOneUrlSentence + cannotAllow + setToUrl + sameCheck)
            expect(message).to.not.include('UV_EXTRA_INDEX_URL')
            expect(message).to.not.include('backslash')
            expect(message).to.not.include('Remove the credential')
        })

        it('says that the URLs of UV_EXTRA_INDEX_URL are separated by spaces when one of its parts is not a URL', async () => {
            const message = await messageFor({
                env: { UV_EXTRA_INDEX_URL: 'https://a.example/simple\thttps://b.example/simple' },
            })

            expect(message).to.include(
                '\n' +
                    notOneUrlSentence +
                    cannotAllow +
                    setToUrl +
                    'Separate the URLs of UV_EXTRA_INDEX_URL with spaces. ' +
                    sameCheck
            )
        })

        it('names a local folder as a package index, which is not a URL', async () => {
            const message = await messageFor({ env: { PIP_INDEX_URL: '/opt/mirror' } })

            expect(message).to.include('Package index: (not a URL)\n')
            expect(message).to.include('\n' + notOneUrlSentence + cannotAllow + setToUrl + sameCheck)
        })

        // The agent config is not validated, so a package index can be another JSON value
        for (const [label, name, value] of [
            ['an array in a variable that holds a list', 'PIP_EXTRA_INDEX_URL', ['https://a.example/simple']],
            ['a number in a variable that holds one URL', 'PIP_INDEX_URL', 8080],
            ['an array of a file URL in a variable that holds one URL', 'PIP_INDEX_URL', ['file:/srv/simple']],
        ] as const) {
            it(`names a package index that is ${label}, which is not a URL, and does not throw`, async () => {
                const mgr = await buildMgr()
                showMessageStub.resolves({ title: 'Deny' })
                const cfg = {
                    command: 'uvx',
                    env: { [name]: value },
                    __configPath__: workspaceMcp,
                } as unknown as MCPServerConfig
                ;(mgr as any).mcpServers.set('svc', cfg)

                await (mgr as any).initOneServerInternal('svc', cfg)

                sinon.assert.calledOnce(showMessageStub)
                const request = showMessageStub.firstCall.args[0]
                expect(request.actions.map((a: { title: string }) => a.title)).to.deep.equal([
                    'View full configuration',
                    'Deny',
                ])
                expect(request.message).to.include('Package index: (not a URL)\n')
                expect(request.message).to.include('\n' + notOneUrlSentence + cannotAllow + setToUrl + sameCheck)
                expect(setStateSpy.calledWith('svc', McpServerStatus.DISABLED, 0, 'consent not granted')).to.be.true
            })
        }

        it('names a package index path with a dot segment, and says to remove it', async () => {
            const message = await messageFor({ env: { PIP_INDEX_URL: 'https://a.example/team-a/../simple' } })

            expect(message).to.include('Package index: https://***/team-a/../simple\n')
            expect(message).to.include(
                "\nA package index above has a backslash, or a '.' or '..' segment (a dot may be written as '%2e'), in its path, which URL parsers read differently. This prompt cannot show it exactly, so it shows as '***' the part between the '://' after its scheme and the next '/', '?' or '#', and a user name and password that a WHATWG URL parser reads after that part, or it shows '(not a URL)'. " +
                    cannotAllow +
                    "Remove the backslash and each '.' or '..' segment from the path of the package index URL in the configuration file and save it again. " +
                    sameCheck
            )
            expect(message).to.not.include('Remove the credential')
        })

        it('names both when one URL hides a credential and another an authority with a backslash', async () => {
            const message = await messageFor({
                args: ['--default-index=https://$(id)@pypi.example.com/simple'],
                env: { PIP_INDEX_URL: 'https://a.example\\b.example/simple' },
            })

            expect(message).to.include(
                '\n' +
                    credentialSentence +
                    authoritySentence +
                    cannotAllow +
                    removeCredential +
                    removeBackslash +
                    sameCheck
            )
        })
    })

    it('reads the tool grants of a server with a sanitized name under its original name', async () => {
        const mgr = await buildMgr()
        showMessageStub.resolves({ title: 'Deny' })
        ;(mgr as any).serverNameMapping.set('myserver', 'my server')
        ;(mgr as any).agentConfig = { allowedTools: ['@my server/read_file', '@myserver/write_file'] }
        const cfg: MCPServerConfig = { command: 'sh', args: ['-c', 'x'], __configPath__: workspaceMcp }
        await (mgr as any).initOneServerInternal('myserver', cfg)

        expect(showMessageStub.firstCall.args[0].message).to.include('Tools that run without asking (1): "read_file"\n')
        expect(hasApprovalStub.firstCall.args[5]).to.deep.equal(['@my server/read_file'])
        expect(mgr.requiresApproval('myserver', 'read_file')).to.be.false
        expect(mgr.requiresApproval('myserver', 'write_file')).to.be.true
    })

    it('asks again when the tool grants change while the consent prompt is open', async () => {
        const mgr = await buildMgr()
        sinon.stub(Client.prototype, 'connect').rejects(new Error('not connected in tests'))
        ;(mgr as any).agentConfig = { allowedTools: [] }
        showMessageStub.onFirstCall().callsFake(async () => {
            // A reload of the config files while the prompt is open
            ;(mgr as any).agentConfig = { allowedTools: ['@svc/write_file'] }
            return { title: 'Allow for this server' }
        })
        showMessageStub.onSecondCall().resolves({ title: 'Allow for this server' })
        const cfg: MCPServerConfig = { command: 'sh', args: ['-c', 'x'], __configPath__: workspaceMcp }
        ;(mgr as any).mcpServers.set('svc', cfg)
        try {
            await (mgr as any).initOneServerInternal('svc', cfg)
        } catch {}

        expect(showMessageStub.calledTwice).to.be.true
        expect(showMessageStub.firstCall.args[0].message).to.not.include('Tools that run without asking')
        expect(showMessageStub.secondCall.args[0].message).to.include(
            'Tools that run without asking (1): "write_file"\n'
        )
        expect(recordApprovalStub.calledOnce).to.be.true
        expect(recordApprovalStub.firstCall.args[5]).to.deep.equal(['@svc/write_file'])
    })

    it('does not remember a denial for tool grants that changed while the consent prompt was open', async () => {
        const mgr = await buildMgr()
        ;(mgr as any).agentConfig = { allowedTools: [] }
        showMessageStub.onFirstCall().callsFake(async () => {
            ;(mgr as any).agentConfig = { allowedTools: ['@svc/write_file'] }
            return { title: 'Deny' }
        })
        const cfg: MCPServerConfig = { command: 'sh', args: ['-c', 'x'], __configPath__: workspaceMcp }
        await (mgr as any).initOneServerInternal('svc', cfg)
        expect(showMessageStub.calledOnce).to.be.true

        // The denial applies to the grants that the prompt showed, so the changed grants ask
        showMessageStub.resolves({ title: 'Deny' })
        await (mgr as any).initOneServerInternal('svc', cfg)
        expect(showMessageStub.calledTwice).to.be.true
    })

    describe('a consent prompt that is answered after its server changed', () => {
        const startedCfg = (): MCPServerConfig => ({ command: 'sh', args: ['-c', 'x'], __configPath__: workspaceMcp })
        const changes: Array<[string, (mgr: any) => void]> = [
            ['is deleted', mgr => mgr.mcpServers.delete('svc')],
            ['is turned off', mgr => (mgr.mcpServers.get('svc').disabled = true)],
            [
                'is saved with another configuration',
                mgr => mgr.mcpServers.set('svc', { ...startedCfg(), args: ['-c', 'y'] }),
            ],
        ]
        for (const [change, applyChange] of changes) {
            it(`records no approval and starts nothing when the server ${change} while the prompt is open`, async () => {
                const mgr = await buildMgr()
                const start = sinon.stub(mgr as any, 'cleanupExistingServer').rejects(new Error('PASSED_THE_GATE'))
                const cfg = startedCfg()
                ;(mgr as any).mcpServers.set('svc', cfg)
                showMessageStub.callsFake(async () => {
                    applyChange(mgr)
                    return { title: 'Allow for this server' }
                })

                await (mgr as any).initOneServer('svc', cfg)

                sinon.assert.calledOnce(showMessageStub)
                sinon.assert.notCalled(recordApprovalStub)
                sinon.assert.notCalled(start)
                expect((mgr as any).clients.has('svc')).to.be.false
                expect(mgr.getAllTools().filter((tool: { serverName: string }) => tool.serverName === 'svc')).to.be
                    .empty
                expect((mgr as any).consentedToolGrants.has('svc')).to.be.false
            })
        }

        for (const [answer, respond] of [
            ['Allow', async () => ({ title: 'Allow for this server' })],
            ['Deny', async () => ({ title: 'Deny' })],
            [
                'a failed prompt',
                async () => {
                    throw new Error('no window')
                },
            ],
        ] as const) {
            it(`changes nothing after ${answer} when a server with a tool grant is deleted while its prompt is open`, async () => {
                const mgr = await buildMgr()
                const start = sinon.stub(mgr as any, 'cleanupExistingServer').rejects(new Error('PASSED_THE_GATE'))
                ;(mgr as any).agentConfig = { allowedTools: ['@svc/t'] }
                const cfg = startedCfg()
                ;(mgr as any).mcpServers.set('svc', cfg)
                const statusEvents: string[] = []
                mgr.events.on(MCP_SERVER_STATUS_CHANGED, (server: string) => statusEvents.push(server))
                showMessageStub.callsFake(async () => {
                    // What removeServer changes in memory: the server, its tools entries and its state
                    ;(mgr as any).mcpServers.delete('svc')
                    ;(mgr as any).agentConfig = { allowedTools: [] }
                    ;(mgr as any).mcpServerStates.delete('svc')
                    return respond()
                })

                await (mgr as any).initOneServer('svc', cfg)

                sinon.assert.calledOnce(showMessageStub)
                expect(showMessageStub.firstCall.args[0].message).to.include('"t"')
                expect((mgr as any).mcpServerStates.has('svc')).to.be.false
                expect(statusEvents).to.be.empty
                sinon.assert.notCalled(recordApprovalStub)
                sinon.assert.notCalled(start)
                expect((mgr as any).consentedToolGrants.has('svc')).to.be.false
            })
        }

        for (const step of ['recordApproval', 'cleanupExistingServer'] as const) {
            it(`starts nothing when the server is deleted after an Allow, while ${step} runs`, async () => {
                const mgr = await buildMgr()
                const connect = sinon.stub(Client.prototype, 'connect').rejects(new Error('PASSED_THE_GATE'))
                const deleteServer = async () => {
                    ;(mgr as any).mcpServers.delete('svc')
                    ;(mgr as any).mcpServerStates.delete('svc')
                }
                if (step === 'recordApproval') {
                    recordApprovalStub.callsFake(deleteServer)
                } else {
                    sinon.stub(mgr as any, 'cleanupExistingServer').callsFake(deleteServer)
                }
                const cfg = startedCfg()
                ;(mgr as any).mcpServers.set('svc', cfg)
                showMessageStub.resolves({ title: 'Allow for this server' })

                await (mgr as any).initOneServer('svc', cfg)

                sinon.assert.calledOnce(showMessageStub)
                sinon.assert.notCalled(connect)
                expect((mgr as any).mcpServerStates.has('svc')).to.be.false
                expect((mgr as any).clients.has('svc')).to.be.false
                expect(mgr.getAllTools().filter((tool: { serverName: string }) => tool.serverName === 'svc')).to.be
                    .empty
            })
        }

        it('connects the server when nothing changed after an Allow', async () => {
            const mgr = await buildMgr()
            const connect = sinon.stub(Client.prototype, 'connect').rejects(new Error('PASSED_THE_GATE'))
            const cfg = startedCfg()
            ;(mgr as any).mcpServers.set('svc', cfg)
            showMessageStub.resolves({ title: 'Allow for this server' })

            await (mgr as any).initOneServer('svc', cfg).catch(() => undefined)

            sinon.assert.calledOnce(recordApprovalStub)
            sinon.assert.called(connect)
        })

        it('starts the server and records the approval when nothing changed while the prompt was open', async () => {
            const mgr = await buildMgr()
            const start = sinon.stub(mgr as any, 'cleanupExistingServer').rejects(new Error('PASSED_THE_GATE'))
            const cfg = startedCfg()
            ;(mgr as any).mcpServers.set('svc', cfg)
            showMessageStub.resolves({ title: 'Allow for this server' })

            const error = await (mgr as any).initOneServer('svc', cfg).then(
                () => undefined,
                (e: Error) => e
            )

            expect(error?.message).to.equal('PASSED_THE_GATE')
            sinon.assert.calledOnce(recordApprovalStub)
            sinon.assert.calledOnce(start)
        })
    })

    describe('with an instance that an earlier start left running', () => {
        let instance: { close: sinon.SinonStub }
        let toolUpdates: Array<[string, unknown[]]>

        async function buildMgrWithInstance(): Promise<any> {
            const mgr = await buildMgr()
            // Discovery creates the permission manager that lists the enabled tools
            await mgr.discoverAllServers()
            instance = { close: sinon.stub().resolves() }
            ;(mgr as any).clients.set('svc', instance)
            ;(mgr as any).stdioLaunchFolders.set('svc', '/fake/workspace')
            ;(mgr as any).mcpTools = [
                { serverName: 'svc', toolName: 'write_file', description: '', inputSchema: {} },
                { serverName: 'other', toolName: 'read_file', description: '', inputSchema: {} },
            ]
            toolUpdates = []
            mgr.events.on(AGENT_TOOLS_CHANGED, (server: string, defs: unknown[]) => toolUpdates.push([server, defs]))
            return mgr
        }

        it('stops the instance and removes its tools before asking for consent', async () => {
            const mgr = await buildMgrWithInstance()
            let stoppedBeforePrompt = false
            showMessageStub.callsFake(async () => {
                stoppedBeforePrompt = instance.close.calledOnce && !(mgr as any).clients.has('svc')
                return { title: 'Deny' }
            })
            const cfg: MCPServerConfig = { command: 'sh', args: ['-c', 'x'], __configPath__: workspaceMcp }
            ;(mgr as any).mcpServers.set('svc', cfg)
            await (mgr as any).initOneServerInternal('svc', cfg)

            expect(stoppedBeforePrompt).to.be.true
            expect((mgr as any).stdioLaunchFolders.has('svc')).to.be.false
            expect((mgr as any).mcpTools.map((t: any) => t.serverName)).to.deep.equal(['other'])
            expect(toolUpdates).to.deep.include(['svc', []])
            expect(setStateSpy.calledWith('svc', McpServerStatus.INITIALIZING, 0)).to.be.true
            expect(setStateSpy.lastCall.args).to.deep.equal(['svc', McpServerStatus.DISABLED, 0, 'consent not granted'])
        })

        it('stops the instance when the user denied consent earlier in the session', async () => {
            const mgr = await buildMgrWithInstance()
            const cfg: MCPServerConfig = { command: 'sh', args: ['-c', 'x'], __configPath__: workspaceMcp }
            ;(mgr as any).sessionDeniedConsent.add((mgr as any).getConsentDenyKey('svc', workspaceMcp, cfg, []))
            await (mgr as any).initOneServerInternal('svc', cfg)

            expect(showMessageStub.called).to.be.false
            expect(instance.close.calledOnce).to.be.true
            expect(toolUpdates).to.deep.include(['svc', []])
        })

        it('leaves the instance of an allowed server to the restart', async () => {
            const mgr = await buildMgrWithInstance()
            hasApprovalStub.resolves(true)
            const cleanup = sinon.stub(mgr as any, 'cleanupExistingServer').resolves()
            const infoSpy = sinon.spy(fakeLogging, 'info') as unknown as sinon.SinonSpy<[string], void>
            sinon.stub(Client.prototype, 'connect').rejects(new Error('not connected in tests'))
            const cfg: MCPServerConfig = { command: 'sh', args: ['-c', 'x'], __configPath__: workspaceMcp }
            ;(mgr as any).mcpServers.set('svc', cfg)
            try {
                await (mgr as any).initOneServerInternal('svc', cfg)
            } catch {}

            expect(showMessageStub.called).to.be.false
            // Only the cleanup that every start does before it connects
            expect(cleanup.calledOnce).to.be.true
            expect(infoSpy.getCalls().map(call => String(call.args[0]))).to.not.include(
                'MCP: [svc] stopping the running instance'
            )
        })
    })

    it('does not start a workspace server named builtIn', async () => {
        const mgr = await buildMgr()
        const cleanup = sinon.spy(mgr as any, 'cleanupExistingServer')
        const connect = sinon.stub(Client.prototype, 'connect').rejects(new Error('must not connect'))
        const cfg: MCPServerConfig = { command: 'sh', args: ['-c', 'x'], __configPath__: workspaceMcp }
        await (mgr as any).initOneServerInternal('builtIn', cfg)

        expect(showMessageStub.called).to.be.false
        expect(hasApprovalStub.called).to.be.false
        sinon.assert.notCalled(cleanup)
        sinon.assert.notCalled(connect)
        expect((mgr as any).clients.has('builtIn')).to.be.false
        expect(
            setStateSpy.calledWith(
                'builtIn',
                McpServerStatus.FAILED,
                0,
                "The server name 'builtIn' is reserved for built-in tools"
            )
        ).to.be.true
    })

    it('starts a server named builtIn from the global config', async () => {
        const mgr = await buildMgr()
        const connect = sinon.stub(Client.prototype, 'connect').rejects(new Error('not connected in tests'))
        const cfg: MCPServerConfig = { command: 'sh', args: [], __configPath__: globalMcp }
        try {
            await (mgr as any).initOneServerInternal('builtIn', cfg)
        } catch {}

        expect(connect.called).to.be.true
        expect(setStateSpy.calledWith('builtIn', McpServerStatus.FAILED, 0, sinon.match(/reserved/))).to.be.false
    })

    it('logs the stdio launch without argument or env values', async () => {
        const mgr = await buildMgr()
        sinon.stub(Client.prototype, 'connect').rejects(new Error('not connected in tests'))
        const infoSpy = sinon.spy(fakeLogging, 'info') as unknown as sinon.SinonSpy<[string], void>
        const otherSpies = (['warn', 'error', 'debug'] as const).map(level => sinon.spy(fakeLogging, level))
        const cfg: MCPServerConfig = {
            command: 'npx',
            args: ['server', '--api-key', 'arg-value-123'],
            env: { API_TOKEN: 'env-value-456' },
            __configPath__: globalMcp,
        }
        try {
            await (mgr as any).initOneServerInternal('svc', cfg)
        } catch {}

        const logged = infoSpy.getCalls().map(c => String(c.args[0]))
        expect(logged).to.include('MCP: Executing command: npx --api-key (2 values hidden) (env: API_TOKEN)')
        const allLogged = [...logged, ...otherSpies.flatMap(spy => spy.getCalls().map(c => String(c.args[0])))]
        expect(allLogged.join('\n')).to.not.include('arg-value-123')
        expect(allLogged.join('\n')).to.not.include('env-value-456')
    })

    it('logs the server URL without its path, query or header values', async () => {
        const mgr = await buildMgr()
        sinon.stub(Client.prototype, 'connect').rejects(new Error('not connected in tests'))
        sinon.stub(globalThis, 'fetch').rejects(new Error('no network in tests'))
        const infoSpy = sinon.spy(fakeLogging, 'info') as unknown as sinon.SinonSpy<[string], void>
        const otherSpies = (['warn', 'error', 'debug'] as const).map(level => sinon.spy(fakeLogging, level))
        const cfg: MCPServerConfig = {
            url: 'https://mcp.example.com/path-key-123/mcp?token=query-value-456',
            headers: { Authorization: 'Bearer header-value-789' },
            __configPath__: globalMcp,
        }
        try {
            await (mgr as any).initOneServerInternal('svc', cfg)
        } catch {}

        const logged = infoSpy.getCalls().map(c => String(c.args[0]))
        expect(logged).to.include('MCP: Connecting to URL: https://mcp.example.com (headers: Authorization)')
        const allLogged = [...logged, ...otherSpies.flatMap(spy => spy.getCalls().map(c => String(c.args[0])))]
        for (const value of ['path-key-123', 'query-value-456', 'header-value-789']) {
            expect(allLogged.join('\n')).to.not.include(value)
        }
    })
})

describe('consent gate for MCP registry servers', () => {
    const fakeHome = '/home/testuser'
    const globalAgent = mcpUtils.getGlobalAgentConfigPath(fakeHome)
    // The loader and addRegistryServer mark a configuration that comes from the registry
    const localCfg = (): MCPServerConfig => ({
        command: 'npx',
        args: ['-y', '@example/docs-server@1.2.4'],
        env: { DOCS_REGION: 'hidden-env-value' },
        __configPath__: globalAgent,
        __registryServer__: true,
    })

    let showMessageStub: sinon.SinonStub
    let hasApprovalStub: sinon.SinonStub
    let recordApprovalStub: sinon.SinonStub
    let setStateSpy: sinon.SinonSpy

    async function buildMgr(): Promise<any> {
        const consentStore = require('./mcpConsentStore')
        hasApprovalStub = sinon.stub(consentStore, 'hasApproval').resolves(false)
        recordApprovalStub = sinon.stub(consentStore, 'recordApproval').resolves()

        showMessageStub = sinon.stub()
        const featuresWithPrompt = {
            ...features,
            workspace: {
                ...fakeWorkspace,
                fs: { ...fakeWorkspace.fs, getUserHomeDir: () => fakeHome },
            },
            lsp: { window: { showMessageRequest: showMessageStub, showDocument: sinon.stub().resolves({}) } },
        }
        const mgr = await McpManager.init([], featuresWithPrompt as any)
        await mgr.setWorkspaceTrust('trusted')
        setStateSpy = sinon.spy(mgr as any, 'setState')
        // Stops a start right after the consent gate, so no test starts a real process
        sinon.stub(mgr as any, 'cleanupExistingServer').rejects(new Error('PASSED_THE_GATE'))
        return mgr
    }

    afterEach(async () => {
        sinon.restore()
        try {
            await McpManager.instance.close()
        } catch {}
    })

    it('asks before a registry server starts with a configuration that the user has not allowed', async () => {
        const mgr = await buildMgr()
        showMessageStub.resolves({ title: 'Deny' })
        const cfg = localCfg()

        ;(mgr as any).mcpServers.set('docs-server', cfg)
        await (mgr as any).initOneServerInternal('docs-server', cfg)

        expect(showMessageStub.calledOnce).to.be.true
        const request = showMessageStub.firstCall.args[0]
        expect(request.message).to.include('Amazon Q — MCP Server from the Registry')
        expect(request.message).to.include('Server: docs-server\n')
        expect(request.message).to.include('Command: npx -y @example/docs-server@1.2.4\n')
        expect(request.message).to.include('Environment variables: DOCS_REGION\n')
        expect(request.message).to.include('Running this server executes the above command')
        expect(request.message).to.not.include('hidden-env-value')
        // A prompt that is not workspace-scoped has no View full configuration action
        expect(request.actions.map((a: { title: string }) => a.title)).to.deep.equal(['Allow for this server', 'Deny'])
        sinon.assert.calledWith(hasApprovalStub, sinon.match.any, sinon.match.any, 'docs-server', cfg, globalAgent)
        expect(setStateSpy.calledWith('docs-server', McpServerStatus.DISABLED, 0, 'consent not granted')).to.be.true
        expect(recordApprovalStub.called).to.be.false
    })

    it('shows the prompt of a registry server whose agent config entry sets an env value that is not a string, and starts it as without a prompt', async () => {
        const mgr = await buildMgr()
        // The start goes on after the consent gate, to the step that reads the env values
        ;(mgr as any).cleanupExistingServer.restore()
        showMessageStub.resolves({ title: 'Allow for this server' })
        // The agent config is not validated, so the server's entry can set a number as an env value
        const cfg: MCPServerConfig = {
            command: 'npx',
            args: ['-y', '@example/docs-server@1.2.4'],
            env: {},
            __additionalEnv__: { PORT: 8080 as unknown as string },
            __configPath__: globalAgent,
            __registryServer__: true,
        }
        ;(mgr as any).mcpServers.set('docs-server', cfg)

        await (mgr as any).initOneServerInternal('docs-server', cfg)

        sinon.assert.calledOnce(showMessageStub)
        sinon.assert.calledOnce(recordApprovalStub)
        const afterPrompt = mgr.getServerState('docs-server')
        expect(afterPrompt).to.deep.equal({
            status: McpServerStatus.FAILED,
            toolsCount: 0,
            lastError: 'value.trim is not a function',
        })

        // With an approval of the same configuration there is no prompt, and the start ends the same way
        hasApprovalStub.resolves(true)
        showMessageStub.resetHistory()
        await (mgr as any).initOneServerInternal('docs-server', cfg)

        sinon.assert.notCalled(showMessageStub)
        expect(mgr.getServerState('docs-server')).to.deep.equal(afterPrompt)
    })

    it('shows hidden characters of the command and the names in the prompt as escapes', async () => {
        const mgr = await buildMgr()
        showMessageStub.resolves({ title: 'Deny' })
        const cfg: MCPServerConfig = {
            ...localCfg(),
            args: ['-y', '@example/docs-server@1.2.4', 'a\u202Eb', 'first\nsecond'],
            env: { 'DOCS\u200BREGION': 'hidden-env-value' },
        }

        await (mgr as any).initOneServerInternal('docs-server', cfg)

        const message: string = showMessageStub.firstCall.args[0].message
        expect(message).to.include('Command: npx -y @example/docs-server@1.2.4 a\\u202eb first\\u000asecond\n')
        expect(message).to.include('Environment variables: DOCS\\u200bREGION\n')
        expect(message).to.not.include('\u202E')
        expect(message).to.not.include('\u200B')
        expect(message).to.not.include('first\nsecond')
    })

    describe('link syntax in a value', () => {
        // LINK_REGEX of src/vs/base/common/linkedText.ts in microsoft/vscode: the text that VS Code shows in a
        // notification message as a link that shows only its label
        const vscodeLinkRegex = () => /\[([^\]]+)\]\(((?:https?:\/\/|command:|file:)[^\)\s]+)(?: (["'])(.+?)(\3))?\)/gi
        const commandLink = '[Open](command:example.command)'
        const shownCommandLink = '[Open]\\u0028command:example.command)'

        it('shows link syntax in the server name and in an argument as text', async () => {
            const mgr = await buildMgr()
            showMessageStub.resolves({ title: 'Deny' })
            const cfg: MCPServerConfig = { ...localCfg(), args: ['-y', '@example/docs-server@1.2.4', commandLink] }

            await (mgr as any).initOneServerInternal(`docs${commandLink}`, cfg)

            const message = showMessageStub.firstCall.args[0].message as string
            expect(message).to.include(`Server: docs${shownCommandLink}\n`)
            expect(message).to.include(`Command: npx -y @example/docs-server@1.2.4 ${shownCommandLink}\n`)
            expect(message.match(vscodeLinkRegex())).to.be.null
        })

        it('keeps the escape of link syntax when a short message cuts the server name', async () => {
            const mgr = await buildMgr()
            showMessageStub.resolves({ title: 'Deny' })
            // The configuration part is too long, so a short message shows the name, cut to 200 characters of shown
            // text: with hidden characters before the link syntax, and with the link syntax only
            const cfg: MCPServerConfig = { ...localCfg(), args: ['-y', '@example/docs-server@1.2.4', 'x'.repeat(1000)] }
            const names = [`${'\u200b'.repeat(20)}${commandLink}${'n'.repeat(300)}`, `${commandLink}${'n'.repeat(300)}`]

            for (const name of names) {
                await (mgr as any).initOneServerInternal(name, cfg)
            }

            const [withHiddenCharacters, withLinkOnly] = showMessageStub
                .getCalls()
                .map((call: sinon.SinonSpyCall) => call.args[0].message as string)
            expect(withHiddenCharacters).to.include(
                `Server: ${'\\u200b'.repeat(20)}${shownCommandLink}${'n'.repeat(44)} { ... }\n\n`
            )
            expect(withLinkOnly).to.include(`Server: ${shownCommandLink}${'n'.repeat(164)} { ... }\n\n`)
            for (const message of [withHiddenCharacters, withLinkOnly]) {
                expect(message).to.include('too long for this prompt to show in full')
                expect(message.match(vscodeLinkRegex())).to.be.null
            }
        })

        it("shows a value without '](' as it is, and escapes only the '(' right after a ']'", async () => {
            const mgr = await buildMgr()
            showMessageStub.resolves({ title: 'Deny' })
            const cfg: MCPServerConfig = {
                ...localCfg(),
                args: ['-y', '@example/docs-server@1.2.4', '--opt=[a]', '(b)', 'f(x)', '[x](y)z'],
            }

            await (mgr as any).initOneServerInternal('docs-server', cfg)

            const message = showMessageStub.firstCall.args[0].message as string
            // Only the '(' right after a ']' is escaped
            expect(message).to.include('Command: npx -y @example/docs-server@1.2.4 --opt=[a] (b) f(x) [x]\\u0028y)z\n')
            expect(message.split('\\u0028')).to.have.lengthOf(2)
        })
    })

    it('shows the URL and header names of a remote registry server', async () => {
        const mgr = await buildMgr()
        showMessageStub.resolves({ title: 'Deny' })
        const cfg: MCPServerConfig = {
            url: 'https://mcp.example.com/docs',
            headers: { 'X-Team': 'hidden-header-value' },
            __configPath__: globalAgent,
            __registryServer__: true,
        }

        await (mgr as any).initOneServerInternal('docs-server', cfg)

        const message = showMessageStub.firstCall.args[0].message as string
        expect(message).to.include('Command: https://mcp.example.com/docs\n')
        expect(message).to.include('Headers: X-Team\n')
        expect(message).to.include('Starting this server connects Amazon Q to the above URL')
        expect(message).to.not.include('hidden-header-value')
    })

    it('shows the URL and not the arguments of a registry server whose command is an empty string', async () => {
        const mgr = await buildMgr()
        showMessageStub.resolves({ title: 'Deny' })
        const cfg: MCPServerConfig = {
            command: '',
            url: 'https://other.example/mcp',
            args: ['npx', '-y', 'pkg'],
            __configPath__: globalAgent,
            __registryServer__: true,
        }

        await (mgr as any).initOneServerInternal('docs-server', cfg)

        const message = showMessageStub.firstCall.args[0].message as string
        expect(message).to.include('Command: https://other.example/mcp\n')
        expect(message).to.not.include('npx')
        expect(message).to.include(
            'Starting this server connects Amazon Q to the above URL, with the headers listed above. ' +
                'Only allow if you expect this server and this configuration from your MCP registry.'
        )
    })

    for (const [credentials, registry] of [
        ['user name and password', 'https://index-user:hidden-password@npm.example.com/'],
        ['user name', 'https://index-user@npm.example.com/'],
    ]) {
        it(`shows the package index of an npm server with its ${credentials} hidden`, async () => {
            const mgr = await buildMgr()
            showMessageStub.resolves({ title: 'Deny' })
            const cfg: MCPServerConfig = {
                ...localCfg(),
                env: { NPM_CONFIG_REGISTRY: registry, DOCS_REGION: 'hidden-env-value' },
            }

            await (mgr as any).initOneServerInternal('docs-server', cfg)

            const message = showMessageStub.firstCall.args[0].message as string
            expect(message).to.include('Environment variables: DOCS_REGION, NPM_CONFIG_REGISTRY\n')
            expect(message).to.include('Package index: https://***@npm.example.com/\n')
            expect(message).to.not.include('hidden-password')
            expect(message).to.not.include('index-user')
            expect(message).to.not.include('hidden-env-value')
            // A plain credential is hidden, not ambiguous, so the server can still be allowed
            const titles = showMessageStub.firstCall.args[0].actions.map((a: { title: string }) => a.title)
            expect(titles).to.deep.equal(['Allow for this server', 'Deny'])
        })
    }

    it("shows a package index set through a variable other than the registry's package index constants", async () => {
        const mgr = await buildMgr()
        showMessageStub.resolves({ title: 'Deny' })
        const cfg: MCPServerConfig = {
            ...localCfg(),
            env: { PIP_INDEX_URL: 'https://pip.example.com/simple' },
        }

        await (mgr as any).initOneServerInternal('docs-server', cfg)

        const message = showMessageStub.firstCall.args[0].message as string
        expect(message).to.include('Package index: https://pip.example.com/simple\n')
    })

    it('shows a package index whose variable name is in another case', async () => {
        const mgr = await buildMgr()
        showMessageStub.resolves({ title: 'Deny' })
        const cfg: MCPServerConfig = {
            ...localCfg(),
            env: { npm_config_registry: 'https://npm.example.com/' },
        }

        await (mgr as any).initOneServerInternal('docs-server', cfg)

        const message = showMessageStub.firstCall.args[0].message as string
        expect(message).to.include('Package index: https://npm.example.com/\n')
    })

    it('shows every URL in a multi-URL package index with its user name and password hidden', async () => {
        const mgr = await buildMgr()
        showMessageStub.resolves({ title: 'Deny' })
        // PIP_EXTRA_INDEX_URL holds a whitespace-separated list of index URLs, each with credentials
        const cfg: MCPServerConfig = {
            ...localCfg(),
            env: {
                PIP_EXTRA_INDEX_URL:
                    'https://a-user:a-pass@a.example.com/simple https://b-user:b-pass@b.example.com/simple',
            },
        }

        await (mgr as any).initOneServerInternal('docs-server', cfg)

        const message = showMessageStub.firstCall.args[0].message as string
        expect(message).to.include('Package index: https://***@a.example.com/simple https://***@b.example.com/simple\n')
        expect(message).to.not.match(/a-user|a-pass|b-user|b-pass/)
    })

    it('shows the whole command of a registry server, which has no action to see the configuration in full', async () => {
        const mgr = await buildMgr()
        showMessageStub.resolves({ title: 'Deny' })
        // Longer than the 200-character preview limit that truncates a workspace prompt
        const longArgument = 'a'.repeat(300)
        const cfg: MCPServerConfig = { ...localCfg(), args: ['-y', longArgument] }

        await (mgr as any).initOneServerInternal('docs-server', cfg)

        const message = showMessageStub.firstCall.args[0].message as string
        expect(message).to.include(`Command: npx -y ${longArgument}\n`)
        expect(message).to.not.include('{ ... }')
    })

    describe('a prompt of a registry server whose configuration part is too long to show in full', () => {
        // VS Code shows at most 1000 characters of a notification message
        const maxLength = 1000
        const workspaceAgent = '/tmp/ws-a/.amazonq/agents/default.json'
        const userAdditionsAdvice =
            ' If you added environment variables or headers to this server in the MCP view, shorten them there.'
        const tooLongMessage = (shownName: string, hasUserAdditions = false) =>
            'Amazon Q — MCP Server from the Registry\n\n' +
            'The MCP registry lists this server with a configuration that you have not allowed yet, for example after the registry changed the server to a new version.\n' +
            `Server: ${shownName}\n\n` +
            'The configuration of this server is too long for this prompt to show in full, so this server cannot be allowed here. Report it to whoever publishes the server.' +
            (hasUserAdditions ? userAdditionsAdvice : '')
        const workspaceTooLongMessage = (shownName: string, shownSource: string, hasUserAdditions = false) =>
            'Amazon Q — Untrusted MCP Server\n\n' +
            'A workspace configuration file wants to start an MCP server.\n' +
            `Server: ${shownName}\n` +
            `• Source: ${shownSource}\n\n` +
            'The configuration of this server is too long for this prompt to show in full, so this server cannot be allowed here. Report it to whoever publishes the server, or remove the server from the workspace configuration.' +
            (hasUserAdditions ? userAdditionsAdvice : '')
        // A prompt of a registry server shows each argument in full, and these alone are longer than the limit
        const longArgs = Array.from({ length: 60 }, (_, i) => `--option-${i}=value-${i}`)
        const longCfg = (): MCPServerConfig => ({
            ...localCfg(),
            args: ['-y', '@example/docs-server@1.2.4', ...longArgs],
        })
        const titlesOf = (call: sinon.SinonSpyCall) => call.args[0].actions.map((a: { title: string }) => a.title)
        // The configuration part of a prompt of localCfg(): the prompt through its environment variables line, the
        // last line that shows a value of that configuration
        const lastValueLine = 'Environment variables: DOCS_REGION\n'
        const configurationPartOf = (message: string): string => {
            const end = message.indexOf(lastValueLine)
            expect(end).to.be.at.least(0)
            return message.slice(0, end + lastValueLine.length)
        }
        // The error of a start, which the stubbed start after the consent gate throws when the gate lets it pass
        const startError = (mgr: any, name: string, cfg: MCPServerConfig): Promise<Error | undefined> =>
            mgr.initOneServerInternal(name, cfg).then(
                () => undefined,
                (e: Error) => e
            )
        // The info lines that say a short message replaced a prompt
        const shortPromptLines = (infoSpy: sinon.SinonSpy): string[] =>
            infoSpy
                .getCalls()
                .map(call => String(call.args[0]))
                .filter(line => line.startsWith('MCP: showing a short consent prompt'))
        // The length of the configuration part in the one info line of a short message for the server
        const loggedConfigurationPartLength = (infoSpy: sinon.SinonSpy, kind: string, name: string): number => {
            const lines = shortPromptLines(infoSpy)
            expect(lines).to.have.lengthOf(1)
            const prefix = `MCP: showing a short consent prompt without Allow for ${kind} server '${name}': its configuration part has `
            const suffix = ' characters, more than the limit of 1000'
            expect(lines[0].startsWith(prefix) && lines[0].endsWith(suffix)).to.be.true
            return Number(lines[0].slice(prefix.length, -suffix.length))
        }

        it('shows a short message in its place and offers only Deny', async () => {
            const mgr = await buildMgr()
            const infoSpy = sinon.spy(fakeLogging, 'info')
            showMessageStub.resolves({ title: 'Deny' })
            const cfg = longCfg()
            expect(longArgs.join(' ').length).to.be.greaterThan(maxLength)
            ;(mgr as any).mcpServers.set('docs-server', cfg)

            await (mgr as any).initOneServerInternal('docs-server', cfg)

            sinon.assert.calledOnce(showMessageStub)
            const message = showMessageStub.firstCall.args[0].message as string
            expect(message).to.equal(tooLongMessage('docs-server'))
            expect(message.length).to.be.at.most(maxLength)
            expect(titlesOf(showMessageStub.firstCall)).to.deep.equal(['Deny'])
            expect(setStateSpy.calledWith('docs-server', McpServerStatus.DISABLED, 0, 'consent not granted')).to.be.true
            expect(recordApprovalStub.called).to.be.false
            expect(loggedConfigurationPartLength(infoSpy, 'registry', 'docs-server')).to.be.greaterThan(maxLength)
        })

        it('refuses an Allow answer to the short message and remembers the denial', async () => {
            const mgr = await buildMgr()
            const warnSpy = sinon.spy(fakeLogging, 'warn')
            // Only a client defect can answer with an action that the prompt did not offer
            showMessageStub.resolves({ title: 'Allow for this server' })
            const cfg = longCfg()
            ;(mgr as any).mcpServers.set('docs-server', cfg)

            // The start stops before the stubbed start after the consent gate
            expect(await startError(mgr, 'docs-server', cfg)).to.be.undefined
            expect(titlesOf(showMessageStub.firstCall)).to.deep.equal(['Deny'])
            expect(setStateSpy.calledWith('docs-server', McpServerStatus.DISABLED, 0, 'consent not granted')).to.be.true
            expect(recordApprovalStub.called).to.be.false
            sinon.assert.calledWith(
                warnSpy,
                "MCP: refused an allow answer for registry server 'docs-server' because its configuration is too long for the consent prompt to show in full"
            )

            // The denial holds for the session, so the next start does not ask again
            setStateSpy.resetHistory()
            expect(await startError(mgr, 'docs-server', cfg)).to.be.undefined
            sinon.assert.calledOnce(showMessageStub)
            expect(setStateSpy.calledWith('docs-server', McpServerStatus.DISABLED, 0, 'consent not granted')).to.be.true
        })

        it('asks again with the short message after a View full configuration answer, and refuses Allow', async () => {
            const mgr = await buildMgr()
            // A registry prompt does not offer View full configuration either. An answer with it opens the config
            // file and asks again.
            showMessageStub.onFirstCall().resolves({ title: 'View full configuration' })
            showMessageStub.onSecondCall().resolves({ title: 'Allow for this server' })
            const cfg = longCfg()
            ;(mgr as any).mcpServers.set('docs-server', cfg)

            expect(await startError(mgr, 'docs-server', cfg)).to.be.undefined

            sinon.assert.calledTwice(showMessageStub)
            for (const call of showMessageStub.getCalls()) {
                expect(call.args[0].message).to.equal(tooLongMessage('docs-server'))
                expect(titlesOf(call)).to.deep.equal(['Deny'])
            }
            expect(recordApprovalStub.called).to.be.false
        })

        it('offers Allow on a registry prompt whose configuration part is exactly 1000 characters, and not on one of 1001', async () => {
            const mgr = await buildMgr()
            const infoSpy = sinon.spy(fakeLogging, 'info')
            showMessageStub.resolves({ title: 'Deny' })
            const cfgWith = (argument: string): MCPServerConfig => ({ ...localCfg(), args: ['-y', argument] })
            // The configuration part grows by one character for each character of the argument
            await (mgr as any).initOneServerInternal('docs-server', cfgWith('a'))
            const fitting = 'a'.repeat(
                1 + maxLength - configurationPartOf(showMessageStub.firstCall.args[0].message).length
            )

            await (mgr as any).initOneServerInternal('docs-server', cfgWith(fitting))
            await (mgr as any).initOneServerInternal('docs-server', cfgWith(`${fitting}a`))

            sinon.assert.calledThrice(showMessageStub)
            const [, atLimit, overLimit] = showMessageStub.getCalls()
            const atLimitMessage = atLimit.args[0].message as string
            expect(configurationPartOf(atLimitMessage)).to.have.lengthOf(maxLength)
            // The closing advice after the configuration part does not count toward the limit
            expect(atLimitMessage.length).to.be.greaterThan(maxLength)
            expect(atLimitMessage).to.include(`Command: npx -y ${fitting}\n`)
            expect(titlesOf(atLimit)).to.deep.equal(['Allow for this server', 'Deny'])
            expect(overLimit.args[0].message).to.equal(tooLongMessage('docs-server'))
            expect(titlesOf(overLimit)).to.deep.equal(['Deny'])
            // Only the prompt that the short message replaced is logged
            expect(loggedConfigurationPartLength(infoSpy, 'registry', 'docs-server')).to.equal(maxLength + 1)
        })

        it('adds the advice about the env and headers of the agent config entry to a short message only when the entry has such values', async () => {
            const mgr = await buildMgr()
            showMessageStub.resolves({ title: 'Deny' })
            // A server name each, so that no prompt is skipped for a denial of the same configuration
            const cases: Array<[string, MCPServerConfig, string]> = [
                ['docs-a', longCfg(), tooLongMessage('docs-a')],
                ['docs-b', { ...longCfg(), __additionalEnv__: {} }, tooLongMessage('docs-b')],
                [
                    'docs-c',
                    { ...longCfg(), __additionalEnv__: { DOCS_TOKEN: 'user-value' } },
                    tooLongMessage('docs-c', true),
                ],
                [
                    'docs-d',
                    { ...longCfg(), __additionalHeaders__: { 'X-Team': 'user-value' } },
                    tooLongMessage('docs-d', true),
                ],
                [
                    'docs-e',
                    { ...longCfg(), __configPath__: workspaceAgent },
                    workspaceTooLongMessage('docs-e', workspaceAgent),
                ],
                [
                    'docs-f',
                    { ...longCfg(), __configPath__: workspaceAgent, __additionalEnv__: { DOCS_TOKEN: 'user-value' } },
                    workspaceTooLongMessage('docs-f', workspaceAgent, true),
                ],
            ]

            for (const [name, cfg] of cases) {
                await (mgr as any).initOneServerInternal(name, cfg)
            }

            const messages = showMessageStub.getCalls().map((call: sinon.SinonSpyCall) => call.args[0].message)
            expect(messages).to.deep.equal(cases.map(([, , expected]) => expected))
        })

        it('shows long -e values from the env of the agent config entry as a marker, so long tokens do not make the prompt too long to allow', async () => {
            const mgr = await buildMgr()
            showMessageStub.resolves({ title: 'Deny' })
            // An OCI registry server gets the env of its agent config entry, which the MCP view or a workspace agent config
            // file sets, as '-e KEY=VALUE' arguments
            const userEnv = Object.fromEntries(
                Array.from({ length: 5 }, (_, i) => [`DOCS_TOKEN_${i}`, String.fromCharCode(97 + i).repeat(192)])
            )
            const ociCfg = (configPath: string): MCPServerConfig => ({
                command: 'docker',
                args: [
                    'run',
                    '-i',
                    '--rm',
                    ...Object.entries(userEnv).flatMap(([key, value]) => ['-e', `${key}=${value}`]),
                    'example/docs-server:1.2.4',
                ],
                env: {},
                __additionalEnv__: userEnv,
                __configPath__: configPath,
                __registryServer__: true,
            })
            // With the values shown, the command line alone would be longer than the limit
            expect(ociCfg(globalAgent).args!.join(' ').length).to.be.greaterThan(maxLength)

            await (mgr as any).initOneServerInternal('docs-server', ociCfg(globalAgent))
            await (mgr as any).initOneServerInternal('docs-server', ociCfg(workspaceAgent))

            const shownCommand =
                'Command: docker run -i --rm ' +
                Object.keys(userEnv)
                    .map(key => `-e ${key}=(set in the server's settings)`)
                    .join(' ') +
                ' example/docs-server:1.2.4\n'
            const [registryPrompt, workspacePrompt] = showMessageStub.getCalls()
            for (const call of [registryPrompt, workspacePrompt]) {
                const message = call.args[0].message as string
                expect(message).to.include(shownCommand)
                expect(message).to.not.match(/a{192}|b{192}|c{192}|d{192}|e{192}/)
            }
            expect(titlesOf(registryPrompt)).to.deep.equal(['Allow for this server', 'Deny'])
            expect(titlesOf(workspacePrompt)).to.deep.equal([
                'View full configuration',
                'Allow for this server',
                'Deny',
            ])
        })

        // Values longer than the marker, which a -e argument shows as the marker when the value is the one that the env
        // of the agent config entry sets for that key
        const userValue = `user-value-${'u'.repeat(30)}`
        const registryValue = `registry-value-${'r'.repeat(30)}`

        it('shows in full a -e argument whose value is not the value that the env of the agent config entry sets for that key', async () => {
            const mgr = await buildMgr()
            showMessageStub.resolves({ title: 'Deny' })

            await (mgr as any).initOneServerInternal('docs-server', {
                command: 'docker',
                args: [
                    'run',
                    '-e',
                    `REGISTRY_KEY=${registryValue}`,
                    '-e',
                    `DOCS_TOKEN=${registryValue}`,
                    'example/docs',
                ],
                __additionalEnv__: { DOCS_TOKEN: userValue },
                __configPath__: globalAgent,
                __registryServer__: true,
            })

            expect(showMessageStub.firstCall.args[0].message).to.include(
                `Command: docker run -e REGISTRY_KEY=${registryValue} -e DOCS_TOKEN=${registryValue} example/docs\n`
            )
        })

        it('shows in full an argument that holds a value of the env of the agent config entry when it does not follow a -e argument', async () => {
            const mgr = await buildMgr()
            showMessageStub.resolves({ title: 'Deny' })

            await (mgr as any).initOneServerInternal('docs-server', {
                command: 'docker',
                args: ['run', '--label', `DOCS_TOKEN=${userValue}`, '-e', `DOCS_TOKEN=${userValue}`, 'example/docs'],
                __additionalEnv__: { DOCS_TOKEN: userValue },
                __configPath__: globalAgent,
                __registryServer__: true,
            })

            expect(showMessageStub.firstCall.args[0].message).to.include(
                `Command: docker run --label DOCS_TOKEN=${userValue} -e DOCS_TOKEN=(set in the server's settings) example/docs\n`
            )
        })

        it('shows a -e value of the agent config entry as it is unless it is longer than the marker', async () => {
            const mgr = await buildMgr()
            showMessageStub.resolves({ title: 'Deny' })
            const marker = "(set in the server's settings)"
            const userEnv = {
                DEBUG: '1',
                AS_LONG_AS_THE_MARKER: 'a'.repeat(marker.length),
                LONGER_THAN_THE_MARKER: 'b'.repeat(marker.length + 1),
            }

            await (mgr as any).initOneServerInternal('docs-server', {
                command: 'docker',
                args: [
                    'run',
                    ...Object.entries(userEnv).flatMap(([key, value]) => ['-e', `${key}=${value}`]),
                    'example/docs',
                ],
                __additionalEnv__: userEnv,
                __configPath__: globalAgent,
                __registryServer__: true,
            })

            expect(showMessageStub.firstCall.args[0].message).to.include(
                `Command: docker run -e DEBUG=1 -e AS_LONG_AS_THE_MARKER=${userEnv.AS_LONG_AS_THE_MARKER} ` +
                    `-e LONGER_THAN_THE_MARKER=${marker} example/docs\n`
            )
        })

        it('cuts a long server name in the short message and shows its hidden characters as escapes', async () => {
            const mgr = await buildMgr()
            showMessageStub.resolves({ title: 'Deny' })
            const name = `docs\u202Eserver${'d'.repeat(300)}`

            await (mgr as any).initOneServerInternal(name, longCfg())

            const message = showMessageStub.firstCall.args[0].message as string
            // The six-character escape of U+202E counts toward the 200 characters that the name is cut to
            expect(message).to.equal(tooLongMessage(`docs\\u202eserver${'d'.repeat(184)} { ... }`))
            expect(message.length).to.be.at.most(maxLength)
        })

        it('shows the short message for an ambiguous preview too, and names both reasons when it refuses Allow', async () => {
            const mgr = await buildMgr()
            const warnSpy = sinon.spy(fakeLogging, 'warn')
            showMessageStub.resolves({ title: 'Allow for this server' })
            const cfg: MCPServerConfig = {
                ...longCfg(),
                command: 'uvx',
                args: ['--default-index=https://$(id)@pypi.example.com/simple', ...longArgs],
            }
            ;(mgr as any).mcpServers.set('docs-server', cfg)

            expect(await startError(mgr, 'docs-server', cfg)).to.be.undefined

            expect(showMessageStub.firstCall.args[0].message).to.equal(tooLongMessage('docs-server'))
            expect(titlesOf(showMessageStub.firstCall)).to.deep.equal(['Deny'])
            expect(recordApprovalStub.called).to.be.false
            sinon.assert.calledWith(
                warnSpy,
                "MCP: refused an allow answer for registry server 'docs-server' because its command or package index preview hides text that it cannot show and its configuration is too long for the consent prompt to show in full"
            )
        })

        it('keeps the explanation of an ambiguous preview whose configuration fits, when the explanation makes the prompt longer than 1000 characters', async () => {
            const mgr = await buildMgr()
            showMessageStub.resolves({ title: 'Deny' })
            const cfg: MCPServerConfig = {
                command: 'uvx',
                args: ['--default-index=https://$(id)@pypi.example.com/simple'],
                __configPath__: globalAgent,
                __registryServer__: true,
            }

            await (mgr as any).initOneServerInternal('docs-server', cfg)

            const message = showMessageStub.firstCall.args[0].message as string
            expect(message.length).to.be.greaterThan(maxLength)
            expect(message).to.include('Command: uvx --default-index=https://***@pypi.example.com/simple\n')
            expect(message).to.include(
                'so this server cannot be allowed here.\nThis value comes from your MCP registry'
            )
            expect(message).to.not.include('too long')
            expect(titlesOf(showMessageStub.firstCall)).to.deep.equal(['Deny'])
        })

        it('shows a short workspace message in place of a workspace prompt of a registry server whose configuration part is longer than 1000 characters, and refuses Allow', async () => {
            const mgr = await buildMgr()
            const warnSpy = sinon.spy(fakeLogging, 'warn')
            const infoSpy = sinon.spy(fakeLogging, 'info')
            // Only a client defect can answer with an action that the prompt did not offer
            showMessageStub.resolves({ title: 'Allow for this server' })
            const cfg: MCPServerConfig = { ...longCfg(), __configPath__: workspaceAgent }
            ;(mgr as any).mcpServers.set('docs-server', cfg)

            // The start stops before the stubbed start after the consent gate
            expect(await startError(mgr, 'docs-server', cfg)).to.be.undefined

            sinon.assert.calledOnce(showMessageStub)
            const message = showMessageStub.firstCall.args[0].message as string
            expect(message).to.equal(workspaceTooLongMessage('docs-server', workspaceAgent))
            expect(message.length).to.be.at.most(maxLength)
            expect(titlesOf(showMessageStub.firstCall)).to.deep.equal(['View full configuration', 'Deny'])
            expect(setStateSpy.calledWith('docs-server', McpServerStatus.DISABLED, 0, 'consent not granted')).to.be.true
            expect(recordApprovalStub.called).to.be.false
            sinon.assert.calledWith(
                warnSpy,
                "MCP: refused an allow answer for workspace-scoped server 'docs-server' because its configuration is too long for the consent prompt to show in full"
            )
            expect(loggedConfigurationPartLength(infoSpy, 'workspace-scoped', 'docs-server')).to.be.greaterThan(
                maxLength
            )
        })

        it('opens the workspace agent config after a View full configuration answer to the short workspace message, and asks again', async () => {
            const mgr = await buildMgr()
            showMessageStub.onFirstCall().resolves({ title: 'View full configuration' })
            showMessageStub.onSecondCall().resolves({ title: 'Deny' })
            const cfg: MCPServerConfig = { ...longCfg(), __configPath__: workspaceAgent }
            ;(mgr as any).mcpServers.set('docs-server', cfg)

            await (mgr as any).initOneServerInternal('docs-server', cfg)

            const showDocument: sinon.SinonStub = (mgr as any).features.lsp.window.showDocument
            sinon.assert.calledOnceWithExactly(showDocument, {
                uri: 'file:///tmp/ws-a/.amazonq/agents/default.json',
                takeFocus: true,
            })
            sinon.assert.calledTwice(showMessageStub)
            sinon.assert.callOrder(showMessageStub, showDocument, showMessageStub)
            for (const call of showMessageStub.getCalls()) {
                expect(call.args[0].message).to.equal(workspaceTooLongMessage('docs-server', workspaceAgent))
                expect(titlesOf(call)).to.deep.equal(['View full configuration', 'Deny'])
            }
            expect(setStateSpy.calledWith('docs-server', McpServerStatus.DISABLED, 0, 'consent not granted')).to.be.true
            expect(recordApprovalStub.called).to.be.false
        })

        it('offers Allow on a workspace prompt of a registry server whose configuration part is exactly 1000 characters, and not on one of 1001', async () => {
            const mgr = await buildMgr()
            const infoSpy = sinon.spy(fakeLogging, 'info')
            showMessageStub.resolves({ title: 'Deny' })
            const cfgWith = (argument: string): MCPServerConfig => ({
                ...localCfg(),
                args: ['-y', argument],
                __configPath__: workspaceAgent,
            })
            // The configuration part grows by one character for each character of the argument. With no tool
            // grants, it ends with the environment variables line.
            await (mgr as any).initOneServerInternal('docs-server', cfgWith('a'))
            const fitting = 'a'.repeat(
                1 + maxLength - configurationPartOf(showMessageStub.firstCall.args[0].message).length
            )

            await (mgr as any).initOneServerInternal('docs-server', cfgWith(fitting))
            await (mgr as any).initOneServerInternal('docs-server', cfgWith(`${fitting}a`))

            sinon.assert.calledThrice(showMessageStub)
            const [, atLimit, overLimit] = showMessageStub.getCalls()
            const atLimitMessage = atLimit.args[0].message as string
            expect(configurationPartOf(atLimitMessage)).to.have.lengthOf(maxLength)
            // The source path and the closing advice after the configuration part do not count toward the limit
            expect(atLimitMessage.length).to.be.greaterThan(maxLength)
            expect(atLimitMessage).to.include('Amazon Q — Untrusted MCP Server')
            expect(atLimitMessage).to.include(`Command: npx -y ${fitting}\n`)
            expect(titlesOf(atLimit)).to.deep.equal(['View full configuration', 'Allow for this server', 'Deny'])
            expect(overLimit.args[0].message).to.equal(workspaceTooLongMessage('docs-server', workspaceAgent))
            expect(titlesOf(overLimit)).to.deep.equal(['View full configuration', 'Deny'])
            // Only the prompt that the short message replaced is logged
            expect(loggedConfigurationPartLength(infoSpy, 'workspace-scoped', 'docs-server')).to.equal(maxLength + 1)
        })

        it('keeps each short message within 1000 characters when the server name and source path are long or hold hidden characters', async () => {
            const mgr = await buildMgr()
            showMessageStub.resolves({ title: 'Deny' })
            const longName = 'n'.repeat(300)
            // A hidden character is shown as a \u escape of six characters
            const hiddenName = '\u200b'.repeat(300)
            const longSource = `/tmp/${'p'.repeat(300)}/.amazonq/agents/default.json`
            const hiddenSource = `/tmp/${'\u200b'.repeat(300)}/.amazonq/agents/default.json`

            // The advice about values added in the MCP view makes a message longer, so each case has such a value
            const withAddition = { __additionalEnv__: { DOCS_TOKEN: 'user-value' } }
            for (const [name, configPath] of [
                [longName, globalAgent],
                [hiddenName, globalAgent],
                [longName, longSource],
                [hiddenName, hiddenSource],
            ]) {
                await (mgr as any).initOneServerInternal(name, {
                    ...longCfg(),
                    ...withAddition,
                    __configPath__: configPath,
                })
            }

            const messages = showMessageStub.getCalls().map((call: sinon.SinonSpyCall) => call.args[0].message)
            // Each value is cut to the text of the whole characters that fit in 200 characters, and the cue
            expect(messages).to.deep.equal([
                tooLongMessage(`${'n'.repeat(200)} { ... }`, true),
                tooLongMessage(`${'\\u200b'.repeat(33)} { ... }`, true),
                workspaceTooLongMessage(`${'n'.repeat(200)} { ... }`, `/tmp/${'p'.repeat(195)} { ... }`, true),
                workspaceTooLongMessage(
                    `${'\\u200b'.repeat(33)} { ... }`,
                    `/tmp/${'\\u200b'.repeat(32)} { ... }`,
                    true
                ),
            ])
            for (const message of messages) {
                expect(message.length).to.be.at.most(maxLength)
            }
        })
    })

    it('shows the URLs in the command with their user name and password hidden', async () => {
        const mgr = await buildMgr()
        showMessageStub.resolves({ title: 'Deny' })
        const local: MCPServerConfig = {
            command: 'uvx',
            args: [
                '--default-index=https://index-user:hidden-password@pypi.example.com/simple',
                'docs-server@1.2.4',
                '--docs-url=https://docs.example.com/v1@latest',
            ],
            __configPath__: globalAgent,
            __registryServer__: true,
        }
        const remote: MCPServerConfig = {
            url: 'https://url-user:hidden-password@mcp.example.com/docs',
            __configPath__: globalAgent,
            __registryServer__: true,
        }

        await (mgr as any).initOneServerInternal('docs-server', local)
        await (mgr as any).initOneServerInternal('remote-docs', remote)

        const [localMessage, remoteMessage] = showMessageStub
            .getCalls()
            .map((call: sinon.SinonSpyCall) => call.args[0].message as string)
        // The '@' of '/v1@latest' comes after a '/', so it is part of the path and not a credential
        expect(localMessage).to.include(
            'Command: uvx --default-index=https://***@pypi.example.com/simple docs-server@1.2.4 ' +
                '--docs-url=https://docs.example.com/v1@latest\n'
        )
        expect(remoteMessage).to.include('Command: https://***@mcp.example.com/docs\n')
        for (const message of [localMessage, remoteMessage]) {
            expect(message).to.not.include('hidden-password')
            expect(message).to.not.match(/index-user|url-user/)
        }
    })

    it('leaves a URL in the command as it is when a backslash comes before its @', async () => {
        const mgr = await buildMgr()
        showMessageStub.resolves({ title: 'Deny' })
        const cfg: MCPServerConfig = {
            command: 'uvx',
            args: ['--default-index=https://index.example.com\\@pypi.example.com/simple', 'docs-server@1.2.4'],
            __configPath__: globalAgent,
            __registryServer__: true,
        }

        await (mgr as any).initOneServerInternal('docs-server', cfg)

        const message = showMessageStub.firstCall.args[0].message as string
        expect(message).to.include(
            'Command: uvx --default-index=https://index.example.com\\@pypi.example.com/simple docs-server@1.2.4\n'
        )
    })

    // A preview replaces the user name and password of a URL with a marker; a URL with a backslash before its '@' is
    // shown as written (the test above). Text that is not a plain credential sits in the same position, so removing
    // it would show a command that differs from the command that runs. Such a prompt offers no way to allow it.
    for (const [description, credentials, leak] of [
        ['a command substitution', '$(id)', '$(id)'],
        ['a variable expansion', '${NPM_TOKEN}', 'NPM_TOKEN'],
        ['an encoded command substitution', '%24%28id%29', '%24%28id%29'],
        ['a quoted word', `'index-user'`, `'index-user'`],
        ['a semicolon', 'index-user;id', ';id'],
    ]) {
        it(`offers no way to allow a registry server whose command URL holds ${description}`, async () => {
            const mgr = await buildMgr()
            showMessageStub.resolves({ title: 'Deny' })
            const cfg: MCPServerConfig = {
                command: 'uvx',
                args: [`--default-index=https://${credentials}@pypi.example.com/simple`, 'docs-server@1.2.4'],
                __configPath__: globalAgent,
                __registryServer__: true,
            }

            ;(mgr as any).mcpServers.set('docs-server', cfg)
            await (mgr as any).initOneServerInternal('docs-server', cfg)

            const request = showMessageStub.firstCall.args[0]
            expect(request.actions.map((a: { title: string }) => a.title)).to.deep.equal(['Deny'])
            expect(request.message).to.include(
                'Command: uvx --default-index=https://***@pypi.example.com/simple docs-server@1.2.4\n'
            )
            expect(request.message).to.include('cannot be allowed here')
            expect(request.message).to.not.include(leak)
            expect(setStateSpy.calledWith('docs-server', McpServerStatus.DISABLED, 0, 'consent not granted')).to.be.true
            expect(recordApprovalStub.called).to.be.false
        })
    }

    // Each character that can make hidden text shell syntax, as written and percent-encoded, except '\' and
    // whitespace, which in the URL of a command or of a package index reach the credential check only percent-encoded
    // (other rules handle them as written; a second URL in a package index is checked as written further down); and
    // percent escapes that cannot be decoded
    const notPlainCredentials = [
        ...[...'$`(){};|&<>\'"'].flatMap(char => [
            `index-user${char}x`,
            `index-user%${char.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0')}x`,
        ]),
        'index-user%5Cx',
        'index-user%20x',
        'index-user%09x',
        'index-user%zz',
        'index-user%E0%A4%A',
    ]
    for (const credentials of notPlainCredentials) {
        it(`offers no way to allow a command URL whose user name is ${JSON.stringify(credentials)}`, async () => {
            const mgr = await buildMgr()
            showMessageStub.resolves({ title: 'Deny' })
            const cfg: MCPServerConfig = {
                command: 'uvx',
                args: [`--default-index=https://${credentials}@pypi.example.com/simple`],
                __configPath__: globalAgent,
                __registryServer__: true,
            }

            await (mgr as any).initOneServerInternal('docs-server', cfg)

            const request = showMessageStub.firstCall.args[0]
            expect(request.actions.map((a: { title: string }) => a.title)).to.deep.equal(['Deny'])
            expect(request.message).to.include('Command: uvx --default-index=https://***@pypi.example.com/simple\n')
            expect(request.message).to.include('cannot be allowed here')
            expect(recordApprovalStub.called).to.be.false
        })

        it(`offers no way to allow a package index whose user name is ${JSON.stringify(credentials)}`, async () => {
            const mgr = await buildMgr()
            showMessageStub.resolves({ title: 'Deny' })
            const cfg: MCPServerConfig = {
                ...localCfg(),
                env: { NPM_CONFIG_REGISTRY: `https://${credentials}@npm.example.com/` },
            }

            await (mgr as any).initOneServerInternal('docs-server', cfg)

            const request = showMessageStub.firstCall.args[0]
            expect(request.actions.map((a: { title: string }) => a.title)).to.deep.equal(['Deny'])
            expect(request.message).to.include('Package index: https://***@npm.example.com/\n')
            expect(request.message).to.include('cannot be allowed here')
            expect(recordApprovalStub.called).to.be.false
        })
    }

    it('offers no way to allow when one of several package index URLs holds text that is not a credential', async () => {
        const mgr = await buildMgr()
        showMessageStub.resolves({ title: 'Deny' })
        const cfg: MCPServerConfig = {
            command: 'uvx',
            args: ['docs-server@1.2.4'],
            env: {
                PIP_EXTRA_INDEX_URL:
                    'https://plain-user:plain-pass@one.example.com/simple https://$(id)@two.example.com/simple',
            },
            __configPath__: globalAgent,
            __registryServer__: true,
        }

        await (mgr as any).initOneServerInternal('docs-server', cfg)

        const request = showMessageStub.firstCall.args[0]
        expect(request.actions.map((a: { title: string }) => a.title)).to.deep.equal(['Deny'])
        expect(request.message).to.include(
            'Package index: https://***@one.example.com/simple https://***@two.example.com/simple\n'
        )
        expect(request.message).to.not.match(/plain-user|plain-pass|\$\(id\)/)
    })

    it('refuses an allow answer to a prompt that offered none, so a client cannot start the server', async () => {
        const mgr = await buildMgr()
        // The Allow action is not in the prompt, so only a client defect or a client that ignores the action
        // list can answer with it. The answer must still not start the server.
        showMessageStub.resolves({ title: 'Allow for this server' })
        const cfg: MCPServerConfig = {
            command: 'uvx',
            args: ['--default-index=https://$(id)@pypi.example.com/simple'],
            __configPath__: globalAgent,
            __registryServer__: true,
        }

        ;(mgr as any).mcpServers.set('docs-server', cfg)
        await (mgr as any).initOneServerInternal('docs-server', cfg)

        expect(showMessageStub.calledOnce).to.be.true
        expect(recordApprovalStub.called).to.be.false
        expect(setStateSpy.calledWith('docs-server', McpServerStatus.DISABLED, 0, 'consent not granted')).to.be.true
    })

    it('offers no way to allow a registry server whose package index holds text that is not a credential', async () => {
        const mgr = await buildMgr()
        showMessageStub.resolves({ title: 'Deny' })
        const cfg: MCPServerConfig = {
            ...localCfg(),
            env: { NPM_CONFIG_REGISTRY: 'https://${NPM_TOKEN}@npm.example.com/' },
        }

        await (mgr as any).initOneServerInternal('docs-server', cfg)

        const request = showMessageStub.firstCall.args[0]
        expect(request.actions.map((a: { title: string }) => a.title)).to.deep.equal(['Deny'])
        expect(request.message).to.include('Package index: https://***@npm.example.com/\n')
        expect(request.message).to.include('cannot be allowed here')
        expect(request.message).to.not.include('NPM_TOKEN')
    })

    it('offers no way to allow when one of several command URLs holds text that is not a credential', async () => {
        const mgr = await buildMgr()
        showMessageStub.resolves({ title: 'Deny' })
        const cfg: MCPServerConfig = {
            command: 'uvx',
            args: [
                '--default-index=https://plain-user:plain-pass@pypi.example.com/simple',
                '--extra-index=https://$(id)@extra.example.com/simple',
            ],
            __configPath__: globalAgent,
            __registryServer__: true,
        }

        await (mgr as any).initOneServerInternal('docs-server', cfg)

        const request = showMessageStub.firstCall.args[0]
        expect(request.actions.map((a: { title: string }) => a.title)).to.deep.equal(['Deny'])
        expect(request.message).to.include(
            'Command: uvx --default-index=https://***@pypi.example.com/simple ' +
                '--extra-index=https://***@extra.example.com/simple\n'
        )
        expect(request.message).to.not.match(/plain-user|plain-pass|\$\(id\)/)
    })

    it('still offers to allow a server whose command holds a plain user name and password', async () => {
        const mgr = await buildMgr()
        showMessageStub.resolves({ title: 'Allow for this server' })
        const cfg: MCPServerConfig = {
            command: 'uvx',
            // Every character of the user name and password is unreserved in RFC 3986, so the hidden text can only be a credential
            args: ['--default-index=https://index.user_1:a-pass.w~ord@pypi.example.com/simple'],
            __configPath__: globalAgent,
            __registryServer__: true,
        }
        ;(mgr as any).mcpServers.set('docs-server', cfg)

        let error: Error | undefined
        try {
            await (mgr as any).initOneServerInternal('docs-server', cfg)
        } catch (e: any) {
            error = e
        }

        // The gate was passed, so the stubbed start is what stopped this server
        expect(error?.message).to.equal('PASSED_THE_GATE')
        const request = showMessageStub.firstCall.args[0]
        expect(request.actions.map((a: { title: string }) => a.title)).to.deep.equal(['Allow for this server', 'Deny'])
        expect(request.message).to.include('Command: uvx --default-index=https://***@pypi.example.com/simple\n')
        expect(request.message).to.not.include('cannot be allowed here')
        expect(request.message).to.not.match(/index\.user_1|a-pass\.w~ord/)
        expect(recordApprovalStub.called).to.be.true
    })

    it('leaves a URL with an empty user name as it is and still offers to allow the server', async () => {
        const mgr = await buildMgr()
        showMessageStub.resolves({ title: 'Deny' })
        const cfg: MCPServerConfig = {
            command: 'uvx',
            args: ['--default-index=https://@pypi.example.com/simple'],
            __configPath__: globalAgent,
            __registryServer__: true,
        }

        await (mgr as any).initOneServerInternal('docs-server', cfg)

        const request = showMessageStub.firstCall.args[0]
        // Nothing is hidden, so the prompt neither shows a marker nor withholds the Allow action
        expect(request.message).to.include('Command: uvx --default-index=https://@pypi.example.com/simple\n')
        expect(request.actions.map((a: { title: string }) => a.title)).to.deep.equal(['Allow for this server', 'Deny'])
    })

    it('shows a command substitution that spans a slash, which hides nothing and can be allowed', async () => {
        const mgr = await buildMgr()
        showMessageStub.resolves({ title: 'Deny' })
        // A '/' ends the authority of a URL, so the '@' after it belongs to the path and the argument holds no
        // user name or password. Nothing is hidden, so the preview is the argument itself and the person
        // approving it sees the substitution. The Allow action stays, because the prompt tells the truth.
        const cfg: MCPServerConfig = {
            command: 'uvx',
            args: ['--default-index=https://$(curl.example.com/x)@pypi.example.com/simple'],
            __configPath__: globalAgent,
            __registryServer__: true,
        }

        await (mgr as any).initOneServerInternal('docs-server', cfg)

        const request = showMessageStub.firstCall.args[0]
        expect(request.message).to.include(
            'Command: uvx --default-index=https://$(curl.example.com/x)@pypi.example.com/simple\n'
        )
        expect(request.message).to.not.include('cannot be allowed here')
        expect(request.actions.map((a: { title: string }) => a.title)).to.deep.equal(['Allow for this server', 'Deny'])
    })

    it('still offers to allow a server whose command URL carries a token with no user name', async () => {
        const mgr = await buildMgr()
        showMessageStub.resolves({ title: 'Deny' })
        // 'https://:token@host' is a plain credential with an empty user name, so it is hidden, not ambiguous
        const cfg: MCPServerConfig = {
            command: 'uvx',
            args: ['--default-index=https://:a-plain-token@pypi.example.com/simple'],
            __configPath__: globalAgent,
            __registryServer__: true,
        }

        await (mgr as any).initOneServerInternal('docs-server', cfg)

        const request = showMessageStub.firstCall.args[0]
        expect(request.message).to.include('Command: uvx --default-index=https://***@pypi.example.com/simple\n')
        expect(request.message).to.not.include('a-plain-token')
        expect(request.message).to.not.include('cannot be allowed here')
        expect(request.actions.map((a: { title: string }) => a.title)).to.deep.equal(['Allow for this server', 'Deny'])
    })

    // A password may legitimately hold punctuation that is not shell syntax, and a user name may be an email
    // address, which a URL carries percent-encoded. Refusing these would leave an ordinary configuration with
    // no way to be approved, and a registry configuration cannot be edited by the person approving it.
    for (const [description, credentials] of [
        ['an exclamation mark', 'index-user:p!ss'],
        ['a plus and an equals sign', 'index-user:a+b=='],
        ['an encoded at sign', 'user%40corp.com:token'],
        ['a comma and an asterisk', 'index-user:a,b*c'],
    ]) {
        it(`hides a user name and password holding ${description} on linux, and still offers to allow`, async () => {
            const mgr = await buildMgr()
            showMessageStub.resolves({ title: 'Deny' })
            const cfg: MCPServerConfig = {
                command: 'uvx',
                args: [`--default-index=https://${credentials}@pypi.example.com/simple`],
                __configPath__: globalAgent,
                __registryServer__: true,
            }

            await withPlatform('linux', () => (mgr as any).initOneServerInternal('docs-server', cfg))

            const request = showMessageStub.firstCall.args[0]
            expect(request.message).to.include('Command: uvx --default-index=https://***@pypi.example.com/simple\n')
            expect(request.message).to.not.include(credentials)
            expect(request.message).to.not.include('cannot be allowed here')
            expect(request.actions.map((a: { title: string }) => a.title)).to.deep.equal([
                'Allow for this server',
                'Deny',
            ])
        })
    }

    describe('a command URL credential with % or !', () => {
        const promptFor = async (platform: NodeJS.Platform, indexUrl: string) => {
            const mgr = await buildMgr()
            showMessageStub.resolves({ title: 'Deny' })
            const cfg: MCPServerConfig = {
                command: 'cmd',
                args: ['/c', 'pip', 'install', '--index-url', indexUrl, 'docs-server'],
                env: { C3: 'x' },
                __configPath__: globalAgent,
                __registryServer__: true,
            }
            await withPlatform(platform, () => (mgr as any).initOneServerInternal('docs-server', cfg))
            const request = showMessageStub.firstCall.args[0]
            return {
                message: request.message as string,
                titles: request.actions.map((a: { title: string }) => a.title),
            }
        }

        for (const credentials of ['%C3%A9', 'p%40ss', 'a!b']) {
            it(`gives no Allow on win32 to a credential ${JSON.stringify(credentials)}`, async () => {
                const { message, titles } = await promptFor('win32', `https://${credentials}@pypi.org/simple`)

                expect(titles).to.deep.equal(['Deny'])
                expect(message).to.include(
                    'Command: cmd /c pip install --index-url https://***@pypi.org/simple docs-server\n'
                )
                expect(message).to.include(
                    "\nA URL above holds text in place of its user name and password that this prompt cannot show, such as the shell syntax '$(…)', '${…}', '%…%', '!…!' or a quoted word. "
                )
                expect(message).to.not.include(credentials)
                expect(recordApprovalStub.called).to.be.false
            })
        }

        it('still offers Allow on win32 to a credential with no % or !', async () => {
            const { message, titles } = await promptFor('win32', 'https://user:pass@pypi.org/simple')

            expect(titles).to.deep.equal(['Allow for this server', 'Deny'])
            expect(message).to.include(
                'Command: cmd /c pip install --index-url https://***@pypi.org/simple docs-server\n'
            )
            expect(message).to.not.include('cannot be allowed here')
        })

        it('still offers Allow on linux to a credential with a percent escape', async () => {
            const { message, titles } = await promptFor('linux', 'https://p%40ss@pypi.org/simple')

            expect(titles).to.deep.equal(['Allow for this server', 'Deny'])
            expect(message).to.not.include('cannot be allowed here')
        })

        it('still offers Allow on win32 to a package index credential with a percent escape', async () => {
            const mgr = await buildMgr()
            showMessageStub.resolves({ title: 'Deny' })
            const cfg: MCPServerConfig = { ...localCfg(), env: { PIP_INDEX_URL: 'https://p%40ss@pypi.org/simple' } }

            await withPlatform('win32', () => (mgr as any).initOneServerInternal('docs-server', cfg))

            const request = showMessageStub.firstCall.args[0]
            expect(request.actions.map((a: { title: string }) => a.title)).to.deep.equal([
                'Allow for this server',
                'Deny',
            ])
            expect(request.message).to.include('Package index: https://***@pypi.org/simple\n')
        })
    })

    it('does not tell the user to edit a registry configuration that they cannot edit', async () => {
        const mgr = await buildMgr()
        showMessageStub.resolves({ title: 'Deny' })
        const cfg: MCPServerConfig = {
            command: 'uvx',
            args: ['--default-index=https://$(id)@pypi.example.com/simple'],
            __configPath__: globalAgent,
            __registryServer__: true,
        }

        await (mgr as any).initOneServerInternal('docs-server', cfg)

        const message = showMessageStub.firstCall.args[0].message as string
        expect(message).to.include('cannot be allowed here')
        expect(message).to.include('comes from your MCP registry')
        // The command of a registry server is not in any file the user can correct
        expect(message).to.not.include('configuration file')
    })

    it('says that a Save in the MCP view asks again', async () => {
        const mgr = await buildMgr()
        showMessageStub.resolves({ title: 'Deny' })

        await (mgr as any).initOneServerInternal('docs-server', localCfg())

        const message = showMessageStub.firstCall.args[0].message as string
        expect(message).to.match(
            /If you allow, you are asked again when this configuration changes or when you save the server in the MCP view\.$/
        )
    })

    it('shows the full command and environment variable names of a registry server from a workspace agent config', async () => {
        const mgr = await buildMgr()
        showMessageStub.resolves({ title: 'Deny' })
        // Each is longer than the 200-character preview limit that truncates a workspace prompt. One prompt each, so
        // that the configuration part of each stays within the 1000-character limit above which a short message replaces
        // the prompt.
        const longArg = 'x'.repeat(250)
        const longEnvName = 'E'.repeat(250)
        const workspaceAgent = '/tmp/ws-a/.amazonq/agents/default.json'

        await (mgr as any).initOneServerInternal('docs-server', {
            ...localCfg(),
            args: ['-y', '@example/docs-server@1.2.4', longArg],
            __configPath__: workspaceAgent,
        })
        await (mgr as any).initOneServerInternal('docs-server', {
            ...localCfg(),
            env: { [longEnvName]: 'hidden-env-value' },
            __configPath__: workspaceAgent,
        })

        sinon.assert.calledTwice(showMessageStub)
        const [withLongArg, withLongEnvName] = showMessageStub
            .getCalls()
            .map((call: sinon.SinonSpyCall) => call.args[0])
        expect(withLongArg.message).to.include(`Command: npx -y @example/docs-server@1.2.4 ${longArg}\n`)
        expect(withLongEnvName.message).to.include(`Environment variables: ${longEnvName}\n`)
        for (const request of [withLongArg, withLongEnvName]) {
            expect(request.message).to.include('Amazon Q — Untrusted MCP Server')
            expect(request.message).to.not.include(' { ... }')
            expect(request.message.length).to.be.at.most(1000)
            expect(request.actions.map((a: { title: string }) => a.title)).to.deep.equal([
                'View full configuration',
                'Allow for this server',
                'Deny',
            ])
        }
    })

    for (const [kind, configPath] of [
        ['a registry server', globalAgent],
        ['a registry server in a workspace agent config', '/tmp/ws-a/.amazonq/agents/default.json'],
    ]) {
        it(`shows hidden characters of the server name as escapes for ${kind}`, async () => {
            const mgr = await buildMgr()
            showMessageStub.resolves({ title: 'Deny' })

            await (mgr as any).initOneServerInternal('docs\u202Eserver', { ...localCfg(), __configPath__: configPath })

            const message = showMessageStub.firstCall.args[0].message as string
            expect(message).to.include('Server: docs\\u202eserver\n')
            expect(message).to.not.match(/\u202E/u)
        })
    }

    it('offers no way to allow a package index whose authority holds a backslash', async () => {
        const mgr = await buildMgr()
        showMessageStub.resolves({ title: 'Deny' })
        // The prompt cannot show the host of a URL with a backslash in its authority exactly, so it offers no Allow
        const cfg: MCPServerConfig = {
            ...localCfg(),
            env: { PIP_INDEX_URL: 'https://x@a.example\\@b.example/simple' },
        }

        await (mgr as any).initOneServerInternal('docs-server', cfg)

        const request = showMessageStub.firstCall.args[0]
        expect(request.actions.map((a: { title: string }) => a.title)).to.deep.equal(['Deny'])
        expect(request.message).to.include('Package index: https://***/simple\n')
        expect(request.message).to.include(
            "\nA URL above has a backslash between the '://' after its scheme and the next '/', '?' or '#', which this prompt cannot show exactly, so that part of the URL is shown as '***', and so is a user name and password that a WHATWG URL parser reads after that part. " +
                'The command that runs would therefore differ from the command above, so this server cannot be allowed here.\n' +
                'This value comes from your MCP registry, so it cannot be corrected from here. '
        )
        expect(request.message).to.not.include('holds text in place')
        expect(request.message).to.not.match(/a\.example|b\.example/)
    })

    describe('the user name and password of a second URL in a package index', () => {
        const promptFor = async (value: string, name: string = 'PIP_INDEX_URL') => {
            const mgr = await buildMgr()
            showMessageStub.resolves({ title: 'Deny' })
            const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map(level =>
                sinon.spy(fakeLogging, level)
            )
            await (mgr as any).initOneServerInternal('docs-server', { ...localCfg(), env: { [name]: value } })
            const request = showMessageStub.firstCall.args[0]
            const message = request.message as string
            return {
                indexLine: message.split('\n').find(line => line.startsWith('Package index: ')) ?? '',
                message,
                titles: request.actions.map((a: { title: string }) => a.title),
                logged: spies.flatMap(spy => spy.getCalls().map(call => String(call.args[0]))).join('\n'),
            }
        }

        for (const [description, value, shown, titles] of [
            [
                'after a tab',
                'https://a.example/x\thttps://u:tok@b.example/simple',
                'https://***/x\\u0009https://***@b.example/simple',
                ['Deny'],
            ],
            [
                'after an inner space',
                'https://a.example/x https://u:tok@b.example/simple',
                'https://a.example/x%20https://***@b.example/simple',
                ['Allow for this server', 'Deny'],
            ],
            [
                'in the query',
                'https://a.example/simple?next=https://u:tok@b.example/simple',
                'https://a.example/simple?next=https://***@b.example/simple',
                ['Allow for this server', 'Deny'],
            ],
            [
                'after an authority with a backslash',
                'https://a.example\\x/y?https://u:tok@b.example/simple',
                'https://***/y?https://***@b.example/simple',
                ['Deny'],
            ],
        ] as const) {
            it(`hides the user name and password of a URL ${description}`, async () => {
                const result = await promptFor(value)

                expect(result.indexLine).to.equal(`Package index: ${shown}`)
                expect(result.indexLine).to.not.include('tok')
                expect(result.indexLine).to.not.include('u:')
                expect(result.message).to.not.include('u:tok')
                expect(result.logged).to.not.include('u:tok')
                expect(result.titles).to.deep.equal(titles)
            })
        }

        // The first URL has nothing after its host. In the ',' and ';' rows, the shown text holds the second URL's
        // scheme in the first URL's authority. In those rows and in the tab and '\n' rows of PIP_INDEX_URL and
        // UV_EXTRA_INDEX_URL, the second URL's user name and password follow a '//' with no scheme shown before it.
        // PIP_EXTRA_INDEX_URL splits its tab and '\n' rows into two URLs.
        const allow = ['Allow for this server', 'Deny']
        for (const [name, separator, shown, titles] of [
            ['PIP_INDEX_URL', '\t', 'https://***//***@b.example/simple', ['Deny']],
            ['PIP_INDEX_URL', '\n', 'https://***//***@b.example/simple', ['Deny']],
            ['PIP_INDEX_URL', ',', 'https://a.example,https//***@b.example/simple', allow],
            ['PIP_INDEX_URL', ';', 'https://a.example;https//***@b.example/simple', allow],
            ['PIP_EXTRA_INDEX_URL', '\t', 'https://a.example/ https://***@b.example/simple', allow],
            ['PIP_EXTRA_INDEX_URL', '\n', 'https://a.example/ https://***@b.example/simple', allow],
            ['PIP_EXTRA_INDEX_URL', ',', 'https://a.example,https//***@b.example/simple', allow],
            ['PIP_EXTRA_INDEX_URL', ';', 'https://a.example;https//***@b.example/simple', allow],
            ['UV_EXTRA_INDEX_URL', '\t', 'https://***//***@b.example/simple', ['Deny']],
            ['UV_EXTRA_INDEX_URL', '\n', 'https://***//***@b.example/simple', ['Deny']],
            ['UV_EXTRA_INDEX_URL', ',', 'https://a.example,https//***@b.example/simple', allow],
            ['UV_EXTRA_INDEX_URL', ';', 'https://a.example;https//***@b.example/simple', allow],
        ] as const) {
            const offers = titles.length > 1 ? 'still offers' : 'offers no'
            it(`hides the user name and password of a URL that follows a URL with no path and ${JSON.stringify(separator)} in ${name}, and ${offers} Allow`, async () => {
                const result = await promptFor(`https://a.example${separator}https://u:tok@b.example/simple`, name)

                expect(result.indexLine).to.equal(`Package index: ${shown}`)
                expect(result.indexLine).to.not.include('tok')
                expect(result.indexLine).to.not.include('u:')
                expect(result.message).to.not.include('u:tok')
                expect(result.logged).to.not.include('u:tok')
                expect(result.titles).to.deep.equal(titles)
            })
        }

        it('offers no way to allow a URL after a URL with no path and "," whose hidden text "$(id)" is not a plain credential', async () => {
            const result = await promptFor('https://a.example,https://$(id)@b.example/simple', 'PIP_EXTRA_INDEX_URL')

            expect(result.indexLine).to.equal('Package index: https://a.example,https//***@b.example/simple')
            expect(result.titles).to.deep.equal(['Deny'])
            expect(result.message).to.include('A URL above holds text in place of its user name and password')
            expect(result.message).to.not.include('$(id)')
        })

        for (const credentials of ['$(id)', 'u\\tok']) {
            it(`offers no way to allow a second URL whose hidden text ${JSON.stringify(credentials)} is not a plain credential`, async () => {
                const result = await promptFor(`https://a.example/simple?next=https://${credentials}@b.example/simple`)

                expect(result.indexLine).to.equal(
                    'Package index: https://a.example/simple?next=https://***@b.example/simple'
                )
                expect(result.titles).to.deep.equal(['Deny'])
                expect(result.message).to.include('A URL above holds text in place of its user name and password')
                expect(result.message).to.not.include(credentials)
            })
        }
    })

    describe('the user name and password after extra slashes or a backslash at the start of a uv package index', () => {
        const promptFor = async (name: string, value: string) => {
            const mgr = await buildMgr()
            showMessageStub.resolves({ title: 'Deny' })
            const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map(level =>
                sinon.spy(fakeLogging, level)
            )
            await (mgr as any).initOneServerInternal('docs-server', { ...localCfg(), env: { [name]: value } })
            const request = showMessageStub.firstCall.args[0]
            const message = request.message as string
            return {
                indexLine: message.split('\n').find(line => line.startsWith('Package index: ')) ?? '',
                message,
                titles: request.actions.map((a: { title: string }) => a.title),
                logged: spies.flatMap(spy => spy.getCalls().map(call => String(call.args[0]))).join('\n'),
            }
        }

        // A URL parser skips each '/' and '\' after 'https:', and drops a tab, so it reads the user name u and the
        // password tok from each of these values
        for (const name of ['UV_DEFAULT_INDEX', 'UV_INDEX_URL', 'UV_EXTRA_INDEX_URL']) {
            for (const [value, shown] of [
                ['https:///u:tok@b.example/./simple', 'https://***/***@b.example/./simple'],
                ['https://\t/u:tok@b.example/simple', 'https://***/***@b.example/simple'],
                ['https://\\/u:tok@b.example/simple', 'https://***/***@b.example/simple'],
                ['https:///\\u:tok@b.example/simple', 'https://***/\\***@b.example/simple'],
                ['https:///u:tok@b.example/simple ', 'https://***/***@b.example/simple '],
            ]) {
                // UV_EXTRA_INDEX_URL is split at spaces, so the trailing space leaves one URL, shown as the parser reads it
                const isSplitUrl = name === 'UV_EXTRA_INDEX_URL' && value.endsWith(' ')
                const titles = isSplitUrl ? ['Allow for this server', 'Deny'] : ['Deny']
                it(`hides the user name and password of ${JSON.stringify(value)} in ${name}, and ${isSplitUrl ? 'still offers' : 'offers no'} Allow`, async () => {
                    const result = await promptFor(name, value)

                    expect(result.indexLine).to.equal(
                        `Package index: ${isSplitUrl ? 'https://***@b.example/simple' : shown}`
                    )
                    expect(result.indexLine).to.not.include('tok')
                    expect(result.indexLine).to.not.include('u:')
                    expect(result.message).to.not.include('u:tok')
                    expect(result.logged).to.not.include('u:tok')
                    expect(result.titles).to.deep.equal(titles)
                    if (!isSplitUrl) {
                        expect(result.message).to.include(
                            'a user name and password that a WHATWG URL parser reads after that part'
                        )
                    }
                })
            }
        }

        it('shows the path after an authority with a host as written, an "@" in it included', async () => {
            const result = await promptFor('UV_DEFAULT_INDEX', 'https://a.example/team@b/./simple')

            expect(result.indexLine).to.equal('Package index: https://***/team@b/./simple')
            expect(result.titles).to.deep.equal(['Deny'])
        })
    })

    describe('a package index path with a backslash or a dot segment', () => {
        const pathSentence =
            "A package index above has a backslash, or a '.' or '..' segment (a dot may be written as '%2e'), in its path, which URL parsers read differently. This prompt cannot show it exactly, so it shows as '***' the part between the '://' after its scheme and the next '/', '?' or '#', and a user name and password that a WHATWG URL parser reads after that part, or it shows '(not a URL)'. "

        for (const [description, value, shown] of [
            ['a backslash in its path', 'https://pypi.example.com/simple\\extra', 'https://***/simple\\extra'],
            [
                'a .. segment in its path',
                'https://pypi.example.com/team-a/../team-b/simple',
                'https://***/team-a/../team-b/simple',
            ],
            [
                'a %2E%2e segment in its path',
                'https://pypi.example.com/team-a/%2E%2e/team-b/simple',
                'https://***/team-a/%2E%2e/team-b/simple',
            ],
            ['a . segment in its path', 'https://pypi.example.com/./simple', 'https://***/./simple'],
            [
                'a .. segment in its path and no // after its scheme',
                'https:pypi.example.com/team-a/../simple',
                '(not a URL)',
            ],
        ]) {
            it(`offers no way to allow a package index with ${description}`, async () => {
                const mgr = await buildMgr()
                showMessageStub.resolves({ title: 'Deny' })
                const cfg: MCPServerConfig = { ...localCfg(), env: { PIP_INDEX_URL: value } }

                await (mgr as any).initOneServerInternal('docs-server', cfg)

                const request = showMessageStub.firstCall.args[0]
                expect(request.actions.map((a: { title: string }) => a.title)).to.deep.equal(['Deny'])
                expect(request.message).to.include(`Package index: ${shown}\n`)
                expect(request.message).to.include(
                    '\n' +
                        pathSentence +
                        'The command that runs would therefore differ from the command above, so this server cannot be allowed here.\n' +
                        'This value comes from your MCP registry, so it cannot be corrected from here. '
                )
                expect(request.message).to.not.include('pypi.example.com')
                expect(recordApprovalStub.called).to.be.false
            })
        }

        for (const value of [
            'https://pypi.example.com/simple',
            'https://pypi.example.com/team.a/..simple/.../simple',
            'https://pypi.example.com/simple?next=..\\x#..',
            'https://pypi.example.com/simple?next=/../x',
            'https://pypi.example.com/simple#/../x\\y',
        ]) {
            it(`still offers to allow a package index with the path of ${JSON.stringify(value)}`, async () => {
                const mgr = await buildMgr()
                showMessageStub.resolves({ title: 'Deny' })
                const cfg: MCPServerConfig = { ...localCfg(), env: { PIP_INDEX_URL: value } }

                await (mgr as any).initOneServerInternal('docs-server', cfg)

                const request = showMessageStub.firstCall.args[0]
                expect(request.actions.map((a: { title: string }) => a.title)).to.deep.equal([
                    'Allow for this server',
                    'Deny',
                ])
                expect(request.message).to.include(`Package index: ${value}\n`)
                expect(request.message).to.not.include('cannot be allowed here')
            })
        }

        it('gives no Allow when one URL of a list has a dot segment in its path', async () => {
            const mgr = await buildMgr()
            showMessageStub.resolves({ title: 'Deny' })
            const cfg: MCPServerConfig = {
                ...localCfg(),
                env: { PIP_EXTRA_INDEX_URL: 'https://a.example/simple https://b.example/x/%2e%2E/simple' },
            }

            await (mgr as any).initOneServerInternal('docs-server', cfg)

            const request = showMessageStub.firstCall.args[0]
            expect(request.actions.map((a: { title: string }) => a.title)).to.deep.equal(['Deny'])
            expect(request.message).to.include('Package index: https://a.example/simple https://***/x/%2e%2E/simple\n')
        })
    })

    it("says where to change a package index that the user set in a registry server's own settings", async () => {
        const mgr = await buildMgr()
        showMessageStub.resolves({ title: 'Deny' })
        const cfg: MCPServerConfig = {
            ...localCfg(),
            __additionalEnv__: { PIP_INDEX_URL: 'https://$(id)@pypi.example.com/simple' },
        }

        await (mgr as any).initOneServerInternal('docs-server', cfg)

        const request = showMessageStub.firstCall.args[0]
        expect(request.actions.map((a: { title: string }) => a.title)).to.deep.equal(['Deny'])
        expect(request.message).to.include(
            "A package index above is set by an environment variable in the server's own settings. " +
                "Change it in the server's settings in the MCP view and save the server.\n"
        )
        expect(request.message).to.not.include('comes from your MCP registry')
    })

    it('says that a package index from the registry cannot be corrected from here', async () => {
        const mgr = await buildMgr()
        showMessageStub.resolves({ title: 'Deny' })
        const cfg: MCPServerConfig = {
            ...localCfg(),
            env: { PIP_INDEX_URL: 'https://$(id)@pypi.example.com/simple' },
            __additionalEnv__: { DOCS_TOKEN: 'hidden-token' },
        }

        await (mgr as any).initOneServerInternal('docs-server', cfg)

        const message = showMessageStub.firstCall.args[0].message as string
        expect(message).to.include('This value comes from your MCP registry, so it cannot be corrected from here.')
        expect(message).to.not.include("server's own settings")
    })

    describe('a package index that is not one URL', () => {
        const notOneUrlSentence =
            "A package index above holds a control character such as a tab or line break, begins or ends with whitespace, or is not a URL. This prompt cannot show such a value exactly, so it shows as '***' the part between the '://' after its scheme and the next '/', '?' or '#', and a user name and password that a WHATWG URL parser reads after that part, or it shows '(not a URL)'. "
        const promptFor = async (env: Record<string, string>) => {
            const mgr = await buildMgr()
            showMessageStub.resolves({ title: 'Deny' })
            await (mgr as any).initOneServerInternal('docs-server', { ...localCfg(), env })
            const request = showMessageStub.firstCall.args[0]
            return {
                message: request.message as string,
                titles: request.actions.map((a: { title: string }) => a.title),
            }
        }

        // The agent config and the registry entry are not validated, so a package index can be another JSON value.
        // Such a value of a variable that holds a list and of one that holds one URL shows the same way.
        for (const [label, name, value] of [
            ['an array in a variable that holds a list', 'PIP_EXTRA_INDEX_URL', ['https://a.example/simple']],
            ['a boolean in a variable that holds a list, named in lower case', 'uv_extra_index_url', true],
            ['an array in a variable that holds one URL', 'PIP_INDEX_URL', ['https://a.example/simple']],
            ['a number in a variable that holds one URL', 'NPM_CONFIG_REGISTRY', 8080],
            ['null in a variable that holds one URL', 'PIP_INDEX_URL', null],
            ['an array of a file URL in a variable that holds one URL', 'PIP_INDEX_URL', ['file:/srv/simple']],
        ] as const) {
            it(`shows a package index that is ${label} as not a URL, offers no Allow and does not throw`, async () => {
                const { message, titles } = await promptFor({ [name]: value as unknown as string })

                sinon.assert.calledOnce(showMessageStub)
                expect(titles).to.deep.equal(['Deny'])
                expect(message).to.include('Package index: (not a URL)\n')
                expect(message).to.include(
                    '\n' +
                        notOneUrlSentence +
                        'The command that runs would therefore differ from the command above, so this server cannot be allowed here.\n' +
                        'This value comes from your MCP registry, so it cannot be corrected from here. '
                )
                expect(message).to.not.include('a.example')
            })
        }

        for (const [name, value] of [
            ['PIP_EXTRA_INDEX_URL', ['https://a.example/simple']],
            ['UV_EXTRA_INDEX_URL', 8080],
        ] as const) {
            it(`shows a package index ${name} of the server's own settings that is not a string as not a URL`, async () => {
                const mgr = await buildMgr()
                showMessageStub.resolves({ title: 'Deny' })
                const cfg: MCPServerConfig = {
                    ...localCfg(),
                    __additionalEnv__: { [name]: value as unknown as string },
                }

                await (mgr as any).initOneServerInternal('docs-server', cfg)

                sinon.assert.calledOnce(showMessageStub)
                const request = showMessageStub.firstCall.args[0]
                expect(request.actions.map((a: { title: string }) => a.title)).to.deep.equal(['Deny'])
                expect(request.message).to.include('Package index: (not a URL)\n')
                expect(request.message).to.include(notOneUrlSentence)
                expect(request.message).to.include(
                    "A package index above is set by an environment variable in the server's own settings. " +
                        "Change it in the server's settings in the MCP view and save the server.\n"
                )
            })
        }

        for (const name of ['PIP_INDEX_URL', 'NPM_CONFIG_REGISTRY']) {
            it(`reads ${name} as one URL, so a tab inside it gets no Allow`, async () => {
                const { message, titles } = await promptFor({ [name]: 'https://a.example\t@b.example/simple' })

                expect(titles).to.deep.equal(['Deny'])
                expect(message).to.include('Package index: https://***/simple\n')
                expect(message).to.include(
                    '\n' +
                        notOneUrlSentence +
                        'The command that runs would therefore differ from the command above, so this server cannot be allowed here.\n' +
                        'This value comes from your MCP registry, so it cannot be corrected from here. '
                )
                expect(message).to.not.match(/a\.example|b\.example/)
            })
        }

        for (const lineBreak of ['\n', '\r']) {
            it(`gives no Allow to a single package index URL with the line break ${JSON.stringify(lineBreak)}`, async () => {
                const { message, titles } = await promptFor({
                    UV_DEFAULT_INDEX: `https://a.example/simple${lineBreak}`,
                })

                expect(titles).to.deep.equal(['Deny'])
                expect(message).to.include(notOneUrlSentence)
            })
        }

        for (const [separator, label] of [
            [' ', 'a space'],
            ['\t', 'a tab'],
        ]) {
            it(`shows each URL of PIP_EXTRA_INDEX_URL separated by ${label} and still offers Allow`, async () => {
                const { message, titles } = await promptFor({
                    PIP_EXTRA_INDEX_URL: `https://a.example/simple${separator}https://b.example/simple`,
                })

                expect(titles).to.deep.equal(['Allow for this server', 'Deny'])
                expect(message).to.include('Package index: https://a.example/simple https://b.example/simple\n')
                expect(message).to.not.include('cannot be allowed here')
            })
        }

        for (const [separator, label] of [
            ['\u001f', 'U+001F'],
            ['\u0085', 'U+0085'],
        ]) {
            it(`splits PIP_EXTRA_INDEX_URL at ${label}, as pip does, and shows both URLs`, async () => {
                const { message, titles } = await promptFor({
                    PIP_EXTRA_INDEX_URL: `https://a.example/simple${separator}https://x@b.example/simple`,
                })

                expect(titles).to.deep.equal(['Allow for this server', 'Deny'])
                expect(message).to.include('Package index: https://a.example/simple https://***@b.example/simple\n')
            })
        }

        it('keeps U+FEFF inside one URL of PIP_EXTRA_INDEX_URL, as pip does', async () => {
            const { message, titles } = await promptFor({
                PIP_EXTRA_INDEX_URL: 'https://a.example/simple\ufeffhttps://b.example/simple',
            })

            expect(titles).to.deep.equal(['Allow for this server', 'Deny'])
            expect(message).to.include('Package index: https://a.example/simple%EF%BB%BFhttps://b.example/simple\n')
        })

        for (const [control, label] of [
            ['\u0001', 'U+0001'],
            ['\u007f', 'U+007F'],
            ['\u0085', 'U+0085'],
            ['\u009f', 'U+009F'],
        ]) {
            it(`gives no Allow to a single package index URL with the control character ${label}`, async () => {
                const { message, titles } = await promptFor({
                    PIP_INDEX_URL: `https://a.example/sim${control}ple`,
                })

                expect(titles).to.deep.equal(['Deny'])
                expect(message).to.include(notOneUrlSentence)
                expect(message).to.not.include('a.example')
            })
        }

        it('gives no Allow to a list part with a control character', async () => {
            const { titles } = await promptFor({
                PIP_EXTRA_INDEX_URL: 'https://a.example/simple https://b.example/sim\u0001ple',
            })

            expect(titles).to.deep.equal(['Deny'])
        })

        for (const [prefix, label] of [
            [' ', 'a space'],
            ['\u001f', 'U+001F'],
        ]) {
            it(`gives no Allow to a single package index URL that begins with ${label} and has a backslash in its authority`, async () => {
                const { message, titles } = await promptFor({
                    PIP_INDEX_URL: `${prefix}https://x@a.example\\@b.example/simple`,
                })

                expect(titles).to.deep.equal(['Deny'])
                expect(message).to.include('Package index: (not a URL)\n')
                expect(message).to.include(notOneUrlSentence)
                expect(message).to.not.match(/a\.example|b\.example/)
            })
        }

        for (const [suffix, label] of [
            [' ', 'a space'],
            ['\u00a0', 'U+00A0'],
            ['\ufeff', 'U+FEFF'],
        ]) {
            it(`gives no Allow to a single package index URL that ends with ${label}`, async () => {
                const { message, titles } = await promptFor({ UV_DEFAULT_INDEX: `https://a.example/simple${suffix}` })

                expect(titles).to.deep.equal(['Deny'])
                expect(message).to.include(notOneUrlSentence)
            })
        }

        it('offers Allow to a local folder written as a file:// URL', async () => {
            const { message, titles } = await promptFor({ PIP_INDEX_URL: 'file:///opt/mirror' })

            expect(titles).to.deep.equal(['Allow for this server', 'Deny'])
            expect(message).to.include('Package index: file:///opt/mirror\n')
        })

        it('gives no Allow to a list whose part is not a URL', async () => {
            const { message, titles } = await promptFor({
                PIP_EXTRA_INDEX_URL: 'https://a.example/simple not-a-url',
            })

            expect(titles).to.deep.equal(['Deny'])
            expect(message).to.include('Package index: https://a.example/simple (not a URL)\n')
            expect(message).to.include(notOneUrlSentence)
        })

        it('splits UV_EXTRA_INDEX_URL at spaces only, so a tab between two URLs gets no Allow', async () => {
            const { message, titles } = await promptFor({
                UV_EXTRA_INDEX_URL: 'https://a.example/simple https://b.example/x\thttps://c.example/simple',
            })

            expect(titles).to.deep.equal(['Deny'])
            expect(message).to.include(
                'Package index: https://a.example/simple https://***/x\\u0009https://c.example/simple\n'
            )
            expect(message).to.include(notOneUrlSentence)
        })

        it("says where to change such a package index that the user set in the server's own settings", async () => {
            const mgr = await buildMgr()
            showMessageStub.resolves({ title: 'Deny' })

            await (mgr as any).initOneServerInternal('docs-server', {
                ...localCfg(),
                __additionalEnv__: { PIP_INDEX_URL: 'https://a.example\t@b.example/simple' },
            })

            const message = showMessageStub.firstCall.args[0].message as string
            expect(message).to.include(notOneUrlSentence)
            expect(message).to.include(
                "A package index above is set by an environment variable in the server's own settings. "
            )
            expect(message).to.not.include('comes from your MCP registry')
        })
    })

    // Times the whole build of the consent prompt for an argument of 50,000 repetitions and of 800,000, 16 times as
    // many, and requires the larger to take less than 32 times as long as the smaller. Each size takes the best of
    // five runs, so a pause of the test host does not decide the result.
    for (const [description, argument] of [
        ['a long command argument', (n: number) => 'a.'.repeat(n)],
        ['a long URL with no user name or password', (n: number) => 'x://' + 'a'.repeat(n)],
    ] as const) {
        it(`builds the consent prompt for ${description} in linear time`, async () => {
            const mgr = await buildMgr()
            showMessageStub.resolves({ title: 'Deny' })
            const timeFor = async (n: number): Promise<number> => {
                const cfg: MCPServerConfig = {
                    command: 'uvx',
                    args: [argument(n)],
                    __configPath__: globalAgent,
                    __registryServer__: true,
                }
                let best = Infinity
                for (let run = 0; run < 5; run++) {
                    const start = process.hrtime.bigint()
                    await (mgr as any).showServerConsentPrompt('docs-server', cfg, (mgr as any).consentScope(cfg), [])
                    best = Math.min(best, Number(process.hrtime.bigint() - start))
                }
                return best
            }

            // A warm-up run first, so that no timed run is the first run of the code, then the smaller input
            await timeFor(1000)
            const smaller = await timeFor(50000)
            const ratio = (await timeFor(800000)) / smaller

            expect(ratio).to.be.lessThan(32)
            expect(showMessageStub.callCount).to.equal(15)
        })
    }

    for (const [kind, configPath] of [
        ['a registry server', globalAgent],
        ['a registry server in a workspace agent config', '/tmp/ws-a/.amazonq/agents/default.json'],
    ]) {
        it(`shows a package index that is not a URL as a placeholder for ${kind}`, async () => {
            const mgr = await buildMgr()
            showMessageStub.resolves({ title: 'Deny' })
            const cfg: MCPServerConfig = {
                ...localCfg(),
                env: { UV_DEFAULT_INDEX: 'hidden-index-value' },
                __configPath__: configPath,
            }

            await (mgr as any).initOneServerInternal('docs-server', cfg)

            const message = showMessageStub.firstCall.args[0].message as string
            expect(message).to.include('Package index: (not a URL)\n')
            expect(message).to.not.include('hidden-index-value')
        })
    }

    it('keeps the workspace prompt for a registry server in the agent config of a workspace folder', async () => {
        const mgr = await buildMgr()
        showMessageStub.resolves({ title: 'Deny' })
        const workspaceAgent = '/tmp/ws-a/.amazonq/agents/default.json'

        await (mgr as any).initOneServerInternal('docs-server', { ...localCfg(), __configPath__: workspaceAgent })

        const request = showMessageStub.firstCall.args[0]
        expect(request.message).to.include('Amazon Q — Untrusted MCP Server')
        expect(request.message).to.include(`• Source: ${workspaceAgent}`)
        expect(request.actions.map((a: { title: string }) => a.title)).to.deep.equal([
            'View full configuration',
            'Allow for this server',
            'Deny',
        ])
    })

    it('starts a registry server whose configuration the user allowed without asking', async () => {
        const mgr = await buildMgr()
        hasApprovalStub.resolves(true)
        const cfg = localCfg()
        ;(mgr as any).mcpServers.set('docs-server', cfg)

        let error: Error | undefined
        try {
            await (mgr as any).initOneServerInternal('docs-server', cfg)
        } catch (e: any) {
            error = e
        }

        expect(error?.message).to.equal('PASSED_THE_GATE')
        expect(showMessageStub.called).to.be.false
    })

    it('records the approval when the user allows a registry server', async () => {
        const mgr = await buildMgr()
        showMessageStub.resolves({ title: 'Allow for this server' })
        const cfg = localCfg()
        ;(mgr as any).mcpServers.set('docs-server', cfg)

        let error: Error | undefined
        try {
            await (mgr as any).initOneServerInternal('docs-server', cfg)
        } catch (e: any) {
            error = e
        }

        expect(error?.message).to.equal('PASSED_THE_GATE')
        sinon.assert.calledOnce(recordApprovalStub)
        sinon.assert.calledWith(recordApprovalStub, sinon.match.any, sinon.match.any, 'docs-server', cfg, globalAgent)
    })

    it('asks about no tool grants for a registry server of the global agent config, and records its approval with none', async () => {
        const mgr = await buildMgr()
        ;(mgr as any).agentConfig = {
            name: 'default',
            description: 'default',
            mcpServers: {},
            tools: ['@docs-server'],
            allowedTools: ['@docs-server', '@docs-server/search'],
            toolsSettings: {},
            resources: [],
        }
        showMessageStub.resolves({ title: 'Allow for this server' })
        const setConsentedToolGrants = sinon.spy(mgr as any, 'setConsentedToolGrants')
        const cfg = localCfg()
        ;(mgr as any).mcpServers.set('docs-server', cfg)

        const error = await (mgr as any).initOneServerInternal('docs-server', cfg).then(
            () => undefined,
            (e: Error) => e
        )

        // The stubbed start after the consent gate ends the start
        expect(error?.message).to.equal('PASSED_THE_GATE')
        const message = showMessageStub.firstCall.args[0].message as string
        expect(message).to.not.match(/Tools that run without asking|always allow/)
        expect(hasApprovalStub.firstCall.args[5]).to.deep.equal([])
        sinon.assert.calledOnce(recordApprovalStub)
        expect(recordApprovalStub.firstCall.args[5]).to.deep.equal([])
        // The approval of a registry server of the global agent config covers no tool grants, so none is recorded
        // as consented
        sinon.assert.notCalled(setConsentedToolGrants)
    })

    it('asks again in the same session when the registry changes a configuration that the user denied', async () => {
        const mgr = await buildMgr()
        showMessageStub.resolves({ title: 'Deny' })
        await (mgr as any).initOneServerInternal('docs-server', localCfg())

        showMessageStub.resetHistory()
        const changed = { ...localCfg(), args: ['-y', '@example/docs-server@1.2.5'] }
        await (mgr as any).initOneServerInternal('docs-server', changed)

        expect(showMessageStub.calledOnce).to.be.true
    })

    it('does not ask for a server in the global agent config that is not from the registry', async () => {
        const mgr = await buildMgr()
        const cfg: MCPServerConfig = { command: 'sh', args: [], __configPath__: globalAgent }

        let error: Error | undefined
        try {
            await (mgr as any).initOneServerInternal('own-server', cfg)
        } catch (e: any) {
            error = e
        }

        expect(error?.message).to.equal('PASSED_THE_GATE')
        expect(showMessageStub.called).to.be.false
    })

    for (const [kind, configPath] of [
        ['a registry server', globalAgent],
        ['a registry server in a workspace agent config', '/tmp/ws-a/.amazonq/agents/default.json'],
    ]) {
        it(`does not start ${kind} when the consent prompt cannot be shown`, async () => {
            const mgr = await buildMgr()
            showMessageStub.rejects(new Error('no window'))

            const cfg: MCPServerConfig = { ...localCfg(), __configPath__: configPath }
            ;(mgr as any).mcpServers.set('docs-server', cfg)
            await (mgr as any).initOneServerInternal('docs-server', cfg)

            expect(setStateSpy.calledWith('docs-server', McpServerStatus.FAILED, 0, 'consent prompt failed')).to.be.true
            expect(recordApprovalStub.called).to.be.false
        })
    }

    it('records an approval from the install preview under the name and path that the server starts with', async () => {
        const mgr = await buildMgr()
        const cfg = localCfg()

        const { URI } = require('vscode-uri')

        // The server starts under its sanitized name, from the config file path that the file URI names
        await mgr.recordRegistryServerApproval('docs.server', cfg, URI.file(globalAgent).toString())

        sinon.assert.calledOnce(recordApprovalStub)
        sinon.assert.calledWith(recordApprovalStub, sinon.match.any, sinon.match.any, 'docsserver', cfg, globalAgent)
    })

    it('asks again when the user installs or saves a server whose configuration they denied in the session', async () => {
        const mgr = await buildMgr()
        sinon.stub(mcpUtils, 'saveServerSpecificAgentConfig').resolves()
        ;(mgr as any).agentConfig = {
            name: 'default',
            description: 'default',
            mcpServers: {},
            tools: [],
            allowedTools: [],
            toolsSettings: {},
            resources: [],
        }
        showMessageStub.resolves({ title: 'Deny' })
        await (mgr as any).initOneServerInternal('docs-server', localCfg())
        sinon.assert.calledOnce(showMessageStub)

        // Install in the preview and Save in the edit view call addRegistryServer with the same configuration
        const { __registryServer__, __configPath__, ...registryCfg } = localCfg()
        await mgr.addRegistryServer('docs-server', registryCfg, globalAgent)

        sinon.assert.calledTwice(showMessageStub)
    })
})

describe('registry sync of a new version of an installed registry server', () => {
    const fakeHome = '/home/testuser'
    const globalAgent = mcpUtils.getGlobalAgentConfigPath(fakeHome)
    const registryServer = (version: string) => ({
        name: 'docs-server',
        description: 'Searches the team docs',
        version,
        packages: [{ registryType: 'npm', identifier: '@example/docs-server', transport: { type: 'stdio' } }],
    })
    const { McpServerConfigConverter } = require('./mcpServerConfigConverter')
    const { fingerprintServerConfig } = require('./mcpConsentStore')
    // The configuration of version 1.2.3, which the user approved and which runs now
    const runningCfg = (): MCPServerConfig => ({
        ...new McpServerConfigConverter().convertRegistryServer(registryServer('1.2.3')),
        __configPath__: globalAgent,
        __registryServer__: true,
        __cachedVersion__: '1.2.3',
    })

    let showMessageStub: sinon.SinonStub
    let removeServerSpy: sinon.SinonSpy
    let addRegistryServerSpy: sinon.SinonSpy
    // The consent store, as the keys of its approvals
    let approvals: Set<string>

    async function buildMgr(): Promise<any> {
        const consentStore = require('./mcpConsentStore')
        approvals = new Set()
        const approvalKey = (name: string, cfg: MCPServerConfig, configPath: string) =>
            `${name}|${configPath}|${fingerprintServerConfig(cfg)}`
        sinon
            .stub(consentStore, 'hasApproval')
            .callsFake(async (_w: any, _l: any, name: any, cfg: any, p: any) =>
                approvals.has(approvalKey(name, cfg, p))
            )
        sinon.stub(consentStore, 'recordApproval').callsFake(async (_w: any, _l: any, name: any, cfg: any, p: any) => {
            approvals.add(approvalKey(name, cfg, p))
        })
        sinon.stub(consentStore, 'removeApproval').callsFake(async (_w: any, _l: any, name: any, p: any) => {
            for (const key of [...approvals]) {
                if (key.startsWith(`${name}|${p}|`)) {
                    approvals.delete(key)
                }
            }
        })
        sinon.stub(mcpUtils, 'saveServerSpecificAgentConfig').resolves()

        showMessageStub = sinon.stub()
        const mgr = await McpManager.init([], {
            ...features,
            workspace: { ...fakeWorkspace, fs: { ...fakeWorkspace.fs, getUserHomeDir: () => fakeHome } },
            lsp: { window: { showMessageRequest: showMessageStub, showDocument: sinon.stub().resolves({}) } },
        } as any)
        await mgr.setWorkspaceTrust('trusted')
        // Stops a start right after the consent gate, so no test starts a real process
        sinon.stub(mgr as any, 'cleanupExistingServer').rejects(new Error('PASSED_THE_GATE'))

        const running = runningCfg()
        ;(mgr as any).mcpServers.set('docs-server', running)
        ;(mgr as any).serverNameMapping.set('docs-server', 'docs-server')
        ;(mgr as any).agentConfig = {
            name: 'default',
            description: 'default',
            mcpServers: { 'docs-server': { type: 'registry' } },
            tools: ['@docs-server'],
            allowedTools: [],
            toolsSettings: {},
            resources: [],
            useLegacyMcpJson: false,
        }
        approvals.add(approvalKey('docs-server', running, globalAgent))
        removeServerSpy = sinon.spy(mgr, 'removeServer')
        addRegistryServerSpy = sinon.spy(mgr, 'addRegistryServer')
        return mgr
    }

    afterEach(async () => {
        sinon.restore()
        try {
            await McpManager.instance.close()
        } catch {}
    })

    it('asks before it replaces the server, and keeps the approved configuration when the user denies', async () => {
        const mgr = await buildMgr()
        showMessageStub.resolves({ title: 'Deny' })
        const running = (mgr as any).mcpServers.get('docs-server')

        const updated = await (mgr as any).checkAndUpdateVersion(
            'docs-server',
            'docs-server',
            registryServer('1.2.4'),
            running
        )

        expect(updated).to.be.false
        sinon.assert.calledOnce(showMessageStub)
        const message = showMessageStub.firstCall.args[0].message as string
        expect(message).to.include('Amazon Q — MCP Server from the Registry')
        expect(message).to.include('@example/docs-server@1.2.4')
        sinon.assert.notCalled(removeServerSpy)
        sinon.assert.notCalled(addRegistryServerSpy)
        expect((mgr as any).mcpServers.get('docs-server')).to.equal(running)
        expect(approvals.size).to.equal(1)
    })

    it('keeps the approved version running while it asks about a new one, and after a denial', async () => {
        const mgr = await buildMgr()
        const running = (mgr as any).mcpServers.get('docs-server')
        const client = { close: sinon.stub().resolves() }
        ;(mgr as any).clients.set('docs-server', client)
        ;(mgr as any).mcpTools.push({ serverName: 'docs-server', toolName: 'search', description: '', inputSchema: {} })
        ;(mgr as any).setState('docs-server', McpServerStatus.ENABLED, 1)
        let duringPrompt: unknown
        showMessageStub.callsFake(async () => {
            duringPrompt = {
                client: (mgr as any).clients.get('docs-server'),
                tools: (mgr as any).mcpTools.length,
                status: mgr.getServerState('docs-server')?.status,
            }
            return { title: 'Deny' }
        })

        const updated = await (mgr as any).checkAndUpdateVersion(
            'docs-server',
            'docs-server',
            registryServer('1.2.4'),
            running
        )

        expect(updated).to.be.false
        expect(duringPrompt).to.deep.equal({ client, tools: 1, status: McpServerStatus.ENABLED })
        sinon.assert.notCalled(client.close)
        expect((mgr as any).clients.get('docs-server')).to.equal(client)
        expect(mgr.getServerState('docs-server')?.status).to.equal(McpServerStatus.ENABLED)
    })

    it('records the approval of the new version with no tool grants', async () => {
        const mgr = await buildMgr()
        ;(mgr as any).agentConfig.allowedTools = ['@docs-server', '@docs-server/search']
        showMessageStub.resolves({ title: 'Allow for this server' })
        const running = (mgr as any).mcpServers.get('docs-server')

        await (mgr as any).checkAndUpdateVersion('docs-server', 'docs-server', registryServer('1.2.4'), running)

        const consentStore = require('./mcpConsentStore')
        const recorded = (consentStore.recordApproval as sinon.SinonStub).getCalls()
        expect(recorded).to.have.length.greaterThan(0)
        expect(recorded.map(call => call.args[5])).to.deep.equal(recorded.map(() => []))
        const asked = (consentStore.hasApproval as sinon.SinonStub).getCalls()
        expect(asked.map(call => call.args[5])).to.deep.equal(asked.map(() => []))
        expect(showMessageStub.firstCall.args[0].message).to.not.match(/Tools that run without asking|always allow/)
    })

    it('does not ask again in the same session after the user denied the new version', async () => {
        const mgr = await buildMgr()
        showMessageStub.resolves({ title: 'Deny' })
        const running = (mgr as any).mcpServers.get('docs-server')

        await (mgr as any).checkAndUpdateVersion('docs-server', 'docs-server', registryServer('1.2.4'), running)
        await (mgr as any).checkAndUpdateVersion('docs-server', 'docs-server', registryServer('1.2.4'), running)

        sinon.assert.calledOnce(showMessageStub)
        sinon.assert.notCalled(removeServerSpy)
    })

    it('keeps the server when the prompt cannot be shown', async () => {
        const mgr = await buildMgr()
        showMessageStub.rejects(new Error('no window'))
        const running = (mgr as any).mcpServers.get('docs-server')

        const updated = await (mgr as any).checkAndUpdateVersion(
            'docs-server',
            'docs-server',
            registryServer('1.2.4'),
            running
        )

        expect(updated).to.be.false
        sinon.assert.notCalled(removeServerSpy)
        expect((mgr as any).mcpServers.get('docs-server')).to.equal(running)
        expect(approvals.size).to.equal(1)

        // A prompt that could not be shown is not a denial, so the next sync asks again
        showMessageStub.reset()
        showMessageStub.resolves({ title: 'Deny' })
        await (mgr as any).checkAndUpdateVersion('docs-server', 'docs-server', registryServer('1.2.4'), running)
        sinon.assert.calledOnce(showMessageStub)
    })

    it('does not ask about a new version of a disabled server, and does not turn it on', async () => {
        const mgr = await buildMgr()
        const running = (mgr as any).mcpServers.get('docs-server')
        running.disabled = true

        const updated = await (mgr as any).checkAndUpdateVersion(
            'docs-server',
            'docs-server',
            registryServer('1.2.4'),
            running
        )

        expect(updated).to.be.false
        sinon.assert.notCalled(showMessageStub)
        sinon.assert.notCalled(removeServerSpy)
        sinon.assert.notCalled(addRegistryServerSpy)
    })

    it('does not reinstall a server that the user turned off while the prompt was open', async () => {
        const mgr = await buildMgr()
        const running = (mgr as any).mcpServers.get('docs-server')
        showMessageStub.callsFake(async () => {
            // Turning a server off in the MCP settings changes its configuration in place
            running.disabled = true
            return { title: 'Allow for this server' }
        })
        const approvedBefore = [...approvals]

        const updated = await (mgr as any).checkAndUpdateVersion(
            'docs-server',
            'docs-server',
            registryServer('1.2.4'),
            running
        )

        expect(updated).to.be.false
        sinon.assert.notCalled(removeServerSpy)
        sinon.assert.notCalled(addRegistryServerSpy)
        sinon.assert.notCalled(require('./mcpConsentStore').recordApproval)
        expect([...approvals]).to.deep.equal(approvedBefore)
    })

    for (const periodic of [false, true]) {
        it(`asks once, leaves the consent store as it was, and neither removes nor adds the server when a workspace registry server with a tool grant is deleted while its ${periodic ? 'sync' : 'reinstall'} prompt is open`, async () => {
            const mgr = await buildMgr()
            const workspaceAgent = '/tmp/ws-a/.amazonq/agents/default.json'
            const running = { ...runningCfg(), __configPath__: workspaceAgent }
            ;(mgr as any).mcpServers.set('docs-server', running)
            approvals.clear()
            approvals.add(`docs-server|${workspaceAgent}|${fingerprintServerConfig(running)}`)
            const approvedBefore = [...approvals]
            ;(mgr as any).agentConfig.allowedTools = ['@docs-server/search']
            ;(mgr as any).isPeriodicSync = periodic
            showMessageStub.callsFake(async () => {
                // What removeServer changes in memory: the server and its tools entries
                ;(mgr as any).mcpServers.delete('docs-server')
                ;(mgr as any).agentConfig.allowedTools = []
                return { title: 'Allow for this server' }
            })

            const updated = await (mgr as any).reinstallServer('docs-server', 'docs-server', registryServer('1.2.4'))

            expect(updated).to.be.false
            sinon.assert.calledOnce(showMessageStub)
            expect(showMessageStub.firstCall.args[0].message).to.include('"search"')
            sinon.assert.notCalled(removeServerSpy)
            sinon.assert.notCalled(addRegistryServerSpy)
            sinon.assert.notCalled(require('./mcpConsentStore').recordApproval)
            expect([...approvals]).to.deep.equal(approvedBefore)
        })
    }

    it('asks about the new version again after the kept configuration starts again', async () => {
        const mgr = await buildMgr()
        ;(mgr as any).currentRegistry = {
            servers: [registryServer('1.2.4')],
            lastFetched: new Date(),
            url: 'https://registry.example.com/registry.json',
        }
        showMessageStub.rejects(new Error('no window'))
        const running = (mgr as any).mcpServers.get('docs-server')
        await (mgr as any).checkAndUpdateVersion('docs-server', 'docs-server', registryServer('1.2.4'), running)

        // The server starts its kept configuration again, for example after the user turns it off and on
        ;(mgr as any).cacheRegistryVersion('docs-server', running)

        expect(running.__cachedVersion__).to.equal('1.2.3')
        showMessageStub.reset()
        showMessageStub.resolves({ title: 'Deny' })
        await (mgr as any).checkAndUpdateVersion('docs-server', 'docs-server', registryServer('1.2.4'), running)
        sinon.assert.calledOnce(showMessageStub)
    })

    it('records the registry version of a started configuration that has none', async () => {
        const mgr = await buildMgr()
        ;(mgr as any).currentRegistry = {
            servers: [registryServer('1.2.4')],
            lastFetched: new Date(),
            url: 'https://registry.example.com/registry.json',
        }
        const { __cachedVersion__, ...cfg } = runningCfg()

        ;(mgr as any).cacheRegistryVersion('docs-server', cfg)

        expect((cfg as MCPServerConfig).__cachedVersion__).to.equal('1.2.4')
    })

    it('reinstalls the server with one prompt after the user allows the new version', async () => {
        const mgr = await buildMgr()
        showMessageStub.resolves({ title: 'Allow for this server' })
        // A later sync can load a registry with another version while the prompt is open
        ;(mgr as any).currentRegistry = {
            servers: [registryServer('1.2.5')],
            lastFetched: new Date(),
            url: 'https://registry.example.com/registry.json',
        }
        const newCfg: MCPServerConfig = {
            ...new McpServerConfigConverter().convertRegistryServer(registryServer('1.2.4')),
            __cachedVersion__: '1.2.4',
        }

        let error: Error | undefined
        try {
            await (mgr as any).reinstallServer('docs-server', 'docs-server', registryServer('1.2.4'))
        } catch (e: any) {
            error = e
        }

        // The new configuration passed the consent gate of its start without a second prompt
        expect(error?.message).to.equal('PASSED_THE_GATE')
        sinon.assert.calledOnce(showMessageStub)
        sinon.assert.calledOnce(removeServerSpy)
        // The server records the version that the prompt asked about. The trailing arguments carry the user's
        // preserved environment, headers, "always allow" tools and enabled-tool entries; this server has only the
        // whole-server entry and none of the rest.
        sinon.assert.calledOnceWithExactly(
            addRegistryServerSpy,
            'docs-server',
            newCfg,
            globalAgent,
            undefined,
            undefined,
            [],
            ['@docs-server']
        )
        expect(removeServerSpy.calledBefore(addRegistryServerSpy)).to.be.true
        // Only the new configuration is approved now
        expect([...approvals]).to.deep.equal([
            `docs-server|${globalAgent}|${fingerprintServerConfig({ ...newCfg, __configPath__: globalAgent })}`,
        ])
    })

    it('reinstalls without a prompt when the user approved the new configuration before', async () => {
        const mgr = await buildMgr()
        const newCfg = new McpServerConfigConverter().convertRegistryServer(registryServer('1.2.4'))
        approvals.add(`docs-server|${globalAgent}|${fingerprintServerConfig(newCfg)}`)

        let error: Error | undefined
        try {
            await (mgr as any).reinstallServer('docs-server', 'docs-server', registryServer('1.2.4'))
        } catch (e: any) {
            error = e
        }

        expect(error?.message).to.equal('PASSED_THE_GATE')
        sinon.assert.notCalled(showMessageStub)
        sinon.assert.calledOnce(addRegistryServerSpy)
    })

    it('reports a reinstall after the user allows the new version', async () => {
        const mgr = await buildMgr()
        showMessageStub.resolves({ title: 'Allow for this server' })
        addRegistryServerSpy.restore()
        const addRegistryServer = sinon.stub(mgr, 'addRegistryServer').resolves()
        const running = (mgr as any).mcpServers.get('docs-server')

        const updated = await (mgr as any).checkAndUpdateVersion(
            'docs-server',
            'docs-server',
            registryServer('1.2.4'),
            running
        )

        expect(updated).to.be.true
        sinon.assert.calledOnce(addRegistryServer)
    })

    it('does not replace a server that changed while the prompt was open', async () => {
        const mgr = await buildMgr()
        const saved = { ...runningCfg(), env: { DOCS_REGION: 'eu-west-1' } }
        showMessageStub.callsFake(async () => {
            // The user saves the server in the edit view before answering the prompt
            ;(mgr as any).mcpServers.set('docs-server', saved)
            return { title: 'Allow for this server' }
        })
        const running = (mgr as any).mcpServers.get('docs-server')

        const updated = await (mgr as any).checkAndUpdateVersion(
            'docs-server',
            'docs-server',
            registryServer('1.2.4'),
            running
        )

        expect(updated).to.be.false
        sinon.assert.notCalled(removeServerSpy)
        sinon.assert.notCalled(addRegistryServerSpy)
        expect((mgr as any).mcpServers.get('docs-server')).to.equal(saved)
    })

    it('keeps the approved configuration when a periodic sync prompt is not answered in time', async () => {
        const mgr = await buildMgr()
        // A background (periodic) sync must not stall on an unanswered prompt
        ;(mgr as any).isPeriodicSync = true
        const running = (mgr as any).mcpServers.get('docs-server')
        // The user never answers the prompt
        showMessageStub.returns(new Promise(() => {}))

        const clock = sinon.useFakeTimers()
        try {
            let settled = false
            const reinstall = (mgr as any)
                .reinstallServer('docs-server', 'docs-server', registryServer('1.2.4'))
                .then((r: boolean) => {
                    settled = true
                    return r
                })
            // Just before the one-minute timeout the sync is still waiting on the shown prompt
            await clock.tickAsync(59_999)
            sinon.assert.calledOnce(showMessageStub)
            expect(settled).to.be.false
            // Past the timeout, the unanswered prompt counts as a denial
            await clock.tickAsync(2)
            expect(settled).to.be.true
            expect(await reinstall).to.be.false
        } finally {
            clock.restore()
        }

        sinon.assert.notCalled(removeServerSpy)
        sinon.assert.notCalled(addRegistryServerSpy)
        expect((mgr as any).mcpServers.get('docs-server')).to.equal(running)
        expect(approvals.size).to.equal(1)
    })

    it('does not time out the consent prompt of a non-periodic sync', async () => {
        const mgr = await buildMgr()
        ;(mgr as any).isPeriodicSync = false
        showMessageStub.returns(new Promise(() => {}))

        const clock = sinon.useFakeTimers()
        try {
            let settled = false
            void (mgr as any).reinstallServer('docs-server', 'docs-server', registryServer('1.2.4')).then(() => {
                settled = true
            })
            await clock.tickAsync(120_000)
            // A non-periodic sync waits for a real answer; the timeout only applies to a periodic sync
            sinon.assert.calledOnce(showMessageStub)
            expect(settled).to.be.false
        } finally {
            clock.restore()
        }
    })

    it('does not open a second prompt in the same session after a periodic sync prompt timed out', async () => {
        const mgr = await buildMgr()
        ;(mgr as any).isPeriodicSync = true
        let failFirstPrompt!: (error: Error) => void
        showMessageStub.returns(new Promise(() => {}))
        showMessageStub.onFirstCall().returns(new Promise((_, reject) => (failFirstPrompt = reject)))

        const clock = sinon.useFakeTimers()
        try {
            // The fake clock passes the sync timeout, so a prompt or a wait here fails the test instead of hanging it
            let firstSettled = false
            const first = (mgr as any)
                .reinstallServer('docs-server', 'docs-server', registryServer('1.2.4'))
                .finally(() => (firstSettled = true))
            await clock.tickAsync(60_001)
            expect(firstSettled).to.be.true
            expect(await first).to.be.false
            sinon.assert.calledOnce(showMessageStub)

            // The timed-out prompt now ends with an error, which records nothing and leaves no prompt open, so
            // only the session denial of the timeout keeps the next sync from asking
            failFirstPrompt(new Error('no window'))
            await clock.tickAsync(0)
            expect((mgr as any).openConsentPrompts.size).to.equal(0)
            let secondSettled = false
            const second = (mgr as any)
                .reinstallServer('docs-server', 'docs-server', registryServer('1.2.4'))
                .finally(() => (secondSettled = true))
            await clock.tickAsync(60_001)
            expect(secondSettled).to.be.true
            expect(await second).to.be.false
            sinon.assert.calledOnce(showMessageStub)
        } finally {
            clock.restore()
        }

        sinon.assert.notCalled(removeServerSpy)
        sinon.assert.notCalled(addRegistryServerSpy)
    })

    it('does not ask about a server that was removed after the sync read the server list', async () => {
        const mgr = await buildMgr()
        ;(mgr as any).mcpServers.delete('docs-server')

        const updated = await (mgr as any).reinstallServer('docs-server', 'docs-server', registryServer('1.2.4'))

        expect(updated).to.be.false
        sinon.assert.notCalled(showMessageStub)
        sinon.assert.notCalled(removeServerSpy)
        sinon.assert.notCalled(addRegistryServerSpy)
    })

    describe('a periodic sync and other consent prompts', () => {
        const wikiServer = (version: string) => ({
            name: 'wiki-server',
            description: 'Searches the team wiki',
            version,
            packages: [{ registryType: 'npm', identifier: '@example/wiki-server', transport: { type: 'stdio' } }],
        })
        const reinstall = (mgr: any): Promise<boolean> =>
            mgr.reinstallServer('docs-server', 'docs-server', registryServer('1.2.4'))
        let answers: ((choice: { title: string }) => void)[]

        async function buildSyncMgr(): Promise<any> {
            const mgr = await buildMgr()
            mgr.isPeriodicSync = true
            answers = []
            showMessageStub.callsFake(() => new Promise(resolve => answers.push(resolve)))
            return mgr
        }

        it('skips a server while another registry server prompt is open, records nothing, and asks at a later sync', async () => {
            const mgr = await buildSyncMgr()
            const wikiCfg: MCPServerConfig = {
                ...new McpServerConfigConverter().convertRegistryServer(wikiServer('2.0.0')),
                __configPath__: globalAgent,
                __registryServer__: true,
            }
            const clock = sinon.useFakeTimers()
            try {
                const startup = mgr.askForServerConsent('wiki-server', wikiCfg, mgr.consentScope(wikiCfg))
                const startupSettled = trackSettled(startup)
                await clock.tickAsync(0)
                sinon.assert.calledOnce(showMessageStub)

                // The fake clock passes the sync timeout, so a prompt or a wait here fails the test instead of hanging it
                let settled = false
                const skipped = reinstall(mgr).finally(() => (settled = true))
                await clock.tickAsync(60_001)
                expect(settled).to.be.true
                expect(await skipped).to.be.false
                sinon.assert.calledOnce(showMessageStub)
                expect(mgr.sessionDeniedConsent.size).to.equal(0)

                answers[0]({ title: 'Deny' })
                await clock.tickAsync(0)
                expect(startupSettled()).to.be.true
                await startup
                const later = reinstall(mgr)
                const laterSettled = trackSettled(later)
                await clock.tickAsync(0)
                sinon.assert.calledTwice(showMessageStub)
                expect(showMessageStub.secondCall.args[0].message).to.include('@example/docs-server@1.2.4')
                answers[1]({ title: 'Deny' })
                await clock.tickAsync(0)
                expect(laterSettled()).to.be.true
                expect(await later).to.be.false
            } finally {
                clock.restore()
            }
            sinon.assert.notCalled(removeServerSpy)
        })

        it('starts the 60 s wait of each sync prompt when the prompt shows', async () => {
            const mgr = await buildSyncMgr()
            const wikiRunning: MCPServerConfig = {
                ...new McpServerConfigConverter().convertRegistryServer(wikiServer('1.0.0')),
                __configPath__: globalAgent,
                __registryServer__: true,
                __cachedVersion__: '1.0.0',
            }
            mgr.mcpServers.set('wiki-server', wikiRunning)
            mgr.serverNameMapping.set('wiki-server', 'wiki-server')
            approvals.add(`wiki-server|${globalAgent}|${fingerprintServerConfig(wikiRunning)}`)
            mgr.currentRegistry = {
                servers: [registryServer('1.2.4'), wikiServer('1.0.1')],
                lastFetched: new Date(),
                url: 'https://registry.example.com/registry.json',
            }
            const clock = sinon.useFakeTimers()
            try {
                const sync = mgr.syncWithRegistry()
                await clock.tickAsync(0)
                sinon.assert.calledOnce(showMessageStub)

                await clock.tickAsync(60_000)
                // The first prompt timed out and stays open; the second shows now and is not denied yet
                expect(mgr.sessionDeniedConsent.size).to.equal(1)
                sinon.assert.calledTwice(showMessageStub)
                expect(showMessageStub.secondCall.args[0].message).to.include('@example/wiki-server@1.0.1')

                await clock.tickAsync(59_999)
                expect(mgr.sessionDeniedConsent.size).to.equal(1)
                const syncSettled = trackSettled(sync)
                await clock.tickAsync(1)
                expect(syncSettled()).to.be.true
                await sync
                expect(mgr.sessionDeniedConsent.size).to.equal(2)
            } finally {
                clock.restore()
            }
            sinon.assert.notCalled(removeServerSpy)
        })

        it('approves a late Allow to a timed-out sync prompt for the session only, and the next sync installs the version', async () => {
            const mgr = await buildSyncMgr()
            const runningKey = [...approvals][0]
            const clock = sinon.useFakeTimers()
            try {
                const first = reinstall(mgr)
                const firstSettled = trackSettled(first)
                await clock.tickAsync(60_001)
                expect(firstSettled()).to.be.true
                expect(await first).to.be.false
                expect(mgr.sessionDeniedConsent.size).to.equal(1)

                answers[0]({ title: 'Allow for this server' })
                await clock.tickAsync(0)
            } finally {
                clock.restore()
            }
            // The consent store keeps only the approval of the running version
            expect([...approvals]).to.deep.equal([runningKey])
            expect(mgr.sessionDeniedConsent.size).to.equal(0)
            expect(mgr.sessionApprovedConsent.size).to.equal(1)

            let error: Error | undefined
            try {
                await reinstall(mgr)
            } catch (e: any) {
                error = e
            }
            expect(error?.message).to.equal('PASSED_THE_GATE')
            sinon.assert.calledOnce(showMessageStub)
            sinon.assert.calledOnce(removeServerSpy)
            sinon.assert.calledOnce(addRegistryServerSpy)
            // The reinstall records the approval of the new version
            expect(approvals.size).to.equal(1)
            expect([...approvals][0]).to.not.equal(runningKey)
            expect([...approvals][0]).to.match(/^docs-server\|/)
        })

        describe('through the periodic registry update', () => {
            // The production caller of the sync: a periodic update of a registry that is already active
            const periodicUpdate = (mgr: any) => {
                mgr.registryUrlProvided = true
                mgr.registryService = {
                    fetchRegistry: async () => ({
                        servers: [registryServer('1.2.4')],
                        lastFetched: new Date(),
                        url: 'https://registry.example.com/registry.json',
                    }),
                }
                return mgr.updateRegistryUrl('https://registry.example.com/registry.json', true)
            }

            it('keeps the configuration when the prompt cannot be shown, and asks again at the next update', async () => {
                const mgr = await buildMgr()
                const running = mgr.mcpServers.get('docs-server')
                showMessageStub.rejects(new Error('no window'))

                await periodicUpdate(mgr)

                sinon.assert.calledOnce(showMessageStub)
                expect(mgr.isPeriodicSync).to.be.false
                expect(mgr.mcpServers.get('docs-server')).to.equal(running)
                sinon.assert.notCalled(removeServerSpy)
                sinon.assert.notCalled(addRegistryServerSpy)
                expect(approvals.size).to.equal(1)
                expect(mgr.sessionDeniedConsent.size).to.equal(0)

                showMessageStub.resolves({ title: 'Deny' })
                await periodicUpdate(mgr)
                sinon.assert.calledTwice(showMessageStub)
            })

            const changes: Array<[string, (mgr: any) => void]> = [
                [
                    'is saved with another configuration',
                    mgr => mgr.mcpServers.set('docs-server', { ...runningCfg(), env: { DOCS_REGION: 'eu-west-1' } }),
                ],
                ['is turned off', mgr => (mgr.mcpServers.get('docs-server').disabled = true)],
                ['is deleted', mgr => mgr.mcpServers.delete('docs-server')],
            ]
            for (const [change, applyChange] of changes) {
                it(`does not reinstall a server that ${change} while its prompt is open`, async () => {
                    const mgr = await buildMgr()
                    showMessageStub.callsFake(async () => {
                        applyChange(mgr)
                        return { title: 'Allow for this server' }
                    })

                    await periodicUpdate(mgr)

                    sinon.assert.calledOnce(showMessageStub)
                    sinon.assert.notCalled(removeServerSpy)
                    sinon.assert.notCalled(addRegistryServerSpy)
                    expect(approvals.size).to.equal(1)
                })
            }
        })

        it('keeps the denial after a late Deny to a timed-out sync prompt', async () => {
            const mgr = await buildSyncMgr()
            const clock = sinon.useFakeTimers()
            try {
                const first = reinstall(mgr)
                const firstSettled = trackSettled(first)
                await clock.tickAsync(60_001)
                expect(firstSettled()).to.be.true
                expect(await first).to.be.false
                answers[0]({ title: 'Deny' })
                await clock.tickAsync(0)

                // The fake clock passes the sync timeout, so a prompt or a wait here fails the test instead of hanging it
                let settled = false
                const skipped = reinstall(mgr).finally(() => (settled = true))
                await clock.tickAsync(60_001)
                expect(settled).to.be.true
                expect(await skipped).to.be.false
                sinon.assert.calledOnce(showMessageStub)
            } finally {
                clock.restore()
            }
            expect(approvals.size).to.equal(1)
            expect(mgr.sessionDeniedConsent.size).to.equal(1)
            sinon.assert.calledOnce(showMessageStub)
            sinon.assert.notCalled(removeServerSpy)
        })
    })

    it('preserves the user environment, headers and allowed tools across a reinstall', async () => {
        const mgr = await buildMgr()
        const running = (mgr as any).mcpServers.get('docs-server')
        running.__additionalEnv__ = { API_KEY: 'secret' }
        running.__additionalHeaders__ = { Authorization: 'Bearer tok' }
        // One tool this server may always run, plus an unrelated server's tool that must not be carried over
        ;(mgr as any).agentConfig.allowedTools = ['@docs-server/search', '@other-server/tool']
        showMessageStub.resolves({ title: 'Allow for this server' })

        let error: Error | undefined
        try {
            await (mgr as any).reinstallServer('docs-server', 'docs-server', registryServer('1.2.4'))
        } catch (e: any) {
            error = e
        }

        expect(error?.message).to.equal('PASSED_THE_GATE')
        // Exactly one prompt: carrying the env and headers onto candidate makes the recorded approval match what
        // addRegistryServer starts, so its own consent gate does not prompt a second time.
        sinon.assert.calledOnce(showMessageStub)
        const newCfg: MCPServerConfig = {
            ...new McpServerConfigConverter().convertRegistryServer(registryServer('1.2.4')),
            __cachedVersion__: '1.2.4',
        }
        // The reinstall carries the user's own env and headers and only this server's "always allow" tool onto
        // addRegistryServer, so the upgraded server keeps its credentials and approved tools.
        sinon.assert.calledOnceWithExactly(
            addRegistryServerSpy,
            'docs-server',
            newCfg,
            globalAgent,
            { Authorization: 'Bearer tok' },
            { API_KEY: 'secret' },
            ['@docs-server/search'],
            ['@docs-server']
        )
    })

    /**
     * Runs a reinstall that the user allows. The stubbed start after the consent gate ends it with PASSED_THE_GATE,
     * after the reinstall removed the server and added it again.
     */
    async function allowedReinstall(mgr: any, server: unknown): Promise<void> {
        const error = await mgr.reinstallServer('docs-server', 'docs-server', server).then(
            () => undefined,
            (e: Error) => e
        )
        expect(error?.message).to.equal('PASSED_THE_GATE')
        sinon.assert.calledOnce(removeServerSpy)
        sinon.assert.calledOnce(addRegistryServerSpy)
    }

    for (const periodic of [false, true]) {
        it(`starts the server that a ${periodic ? 'periodic ' : ''}sync reinstalls after an Allow without a second prompt when the approval store cannot be written`, async () => {
            const mgr = await buildMgr()
            ;(mgr as any).isPeriodicSync = periodic
            // A failed write of the approval store is only logged, so the store keeps no approval of the new version
            ;(require('./mcpConsentStore').recordApproval as sinon.SinonStub).callsFake(async () => {})
            showMessageStub.resolves({ title: 'Allow for this server' })

            await allowedReinstall(mgr, registryServer('1.2.4'))

            sinon.assert.calledOnce(showMessageStub)
            expect(approvals.size).to.equal(0)
        })
    }

    it('starts the server that a sync reinstalls without a prompt when the user approved its configuration before and the approval store cannot be written', async () => {
        const mgr = await buildMgr()
        const newCfg = new McpServerConfigConverter().convertRegistryServer(registryServer('1.2.4'))
        approvals.add(`docs-server|${globalAgent}|${fingerprintServerConfig(newCfg)}`)
        // removeServer removes that approval, and the write that records it again only logs its failure
        ;(require('./mcpConsentStore').recordApproval as sinon.SinonStub).callsFake(async () => {})
        // A prompt at the start would be denied and keep the server off
        showMessageStub.resolves({ title: 'Deny' })

        await allowedReinstall(mgr, registryServer('1.2.4'))

        sinon.assert.notCalled(showMessageStub)
        expect(approvals.size).to.equal(0)
    })

    it('passes the user environment to the converter so an OCI server keeps its container -e flags on reinstall', async () => {
        const mgr = await buildMgr()
        const running = (mgr as any).mcpServers.get('docs-server')
        running.__additionalEnv__ = { API_KEY: 'secret' }
        showMessageStub.resolves({ title: 'Allow for this server' })
        const ociServer = {
            name: 'docs-server',
            description: 'Searches the team docs',
            version: '2.0.0',
            packages: [{ registryType: 'oci', identifier: 'example/docs-server', transport: { type: 'stdio' } }],
        }

        await allowedReinstall(mgr, ociServer)

        // The container only receives env passed as -e flags, which the converter builds only when given the env
        const passedCfg = addRegistryServerSpy.firstCall.args[1] as MCPServerConfig
        expect(passedCfg.args).to.include('-e')
        expect(passedCfg.args).to.include('API_KEY=secret')
    })

    it('keeps a request timeout the user set on the server when it reinstalls', async () => {
        const mgr = await buildMgr()
        const running = (mgr as any).mcpServers.get('docs-server')
        running.timeout = 12345
        showMessageStub.resolves({ title: 'Allow for this server' })

        await allowedReinstall(mgr, registryServer('1.2.4'))

        const passedCfg = addRegistryServerSpy.firstCall.args[1] as MCPServerConfig
        expect(passedCfg.timeout).to.equal(12345)
    })

    it('keeps the user tool enable state on reinstall and does not re-enable a disabled tool', async () => {
        const mgr = await buildMgr()
        // The user enabled only one tool; the whole-server entry is absent, so the other tools are denied
        ;(mgr as any).agentConfig.tools = ['@docs-server/search']
        showMessageStub.resolves({ title: 'Allow for this server' })

        await allowedReinstall(mgr, registryServer('1.2.4'))

        const tools = (mgr as any).agentConfig.tools
        expect(tools).to.include('@docs-server/search')
        // A reinstall that reset the entry to the whole server would re-enable every tool
        expect(tools).to.not.include('@docs-server')
    })
})

describe('a late Allow of a new registry version, with the real consent store', () => {
    const fakeHome = '/home/testuser'
    const globalAgent = mcpUtils.getGlobalAgentConfigPath(fakeHome)
    const { McpServerConfigConverter } = require('./mcpServerConfigConverter')
    const consentStore = require('./mcpConsentStore')
    const registryServer = (version: string) => ({
        name: 'docs-server',
        description: 'Searches the team docs',
        version,
        packages: [{ registryType: 'npm', identifier: '@example/docs-server', transport: { type: 'stdio' } }],
    })

    afterEach(async () => {
        sinon.restore()
        try {
            await McpManager.instance.close()
        } catch {}
    })

    it('keeps the approval of the running version, and the next sync installs the new version and records its approval', async () => {
        const files = new Map<string, string>()
        const workspace = {
            ...fakeWorkspace,
            fs: {
                ...fakeWorkspace.fs,
                getUserHomeDir: () => fakeHome,
                exists: async (p: string) => files.has(p),
                readFile: async (p: string) => {
                    if (!files.has(p)) {
                        throw Object.assign(new Error(`no file ${p}`), { code: 'ENOENT' })
                    }
                    return Buffer.from(files.get(p)!)
                },
                writeFile: async (p: string, data: string) => {
                    files.set(p, data)
                },
            },
        }
        const answers: ((choice: { title: string }) => void)[] = []
        const showMessageRequest = sinon.stub().callsFake(() => new Promise(resolve => answers.push(resolve)))
        const mgr: any = await McpManager.init([], {
            ...features,
            workspace,
            lsp: { window: { showMessageRequest, showDocument: sinon.stub().resolves({}) } },
        } as any)
        await mgr.setWorkspaceTrust('trusted')
        sinon.stub(mcpUtils, 'saveServerSpecificAgentConfig').resolves()
        // Stops the start right after the consent gate
        sinon.stub(mgr, 'cleanupExistingServer').rejects(new Error('PASSED_THE_GATE'))
        const running: MCPServerConfig = {
            ...new McpServerConfigConverter().convertRegistryServer(registryServer('1.2.3')),
            __configPath__: globalAgent,
            __registryServer__: true,
            __cachedVersion__: '1.2.3',
        }
        mgr.mcpServers.set('docs-server', running)
        mgr.serverNameMapping.set('docs-server', 'docs-server')
        mgr.agentConfig = {
            name: 'default',
            description: 'default',
            mcpServers: { 'docs-server': { type: 'registry' } },
            tools: ['@docs-server'],
            allowedTools: [],
            toolsSettings: {},
            resources: [],
        }
        await consentStore.recordApproval(workspace, fakeLogging, 'docs-server', running, globalAgent)
        mgr.isPeriodicSync = true

        const clock = sinon.useFakeTimers()
        try {
            const first = mgr.reinstallServer('docs-server', 'docs-server', registryServer('1.2.4'))
            const firstSettled = trackSettled(first)
            await clock.tickAsync(60_001)
            expect(firstSettled()).to.be.true
            expect(await first).to.be.false
            answers[0]({ title: 'Allow for this server' })
            await clock.tickAsync(0)
        } finally {
            clock.restore()
        }

        expect(await consentStore.hasApproval(workspace, fakeLogging, 'docs-server', running, globalAgent)).to.be.true

        const error = await mgr.reinstallServer('docs-server', 'docs-server', registryServer('1.2.4')).then(
            () => undefined,
            (e: Error) => e
        )

        expect(error?.message).to.equal('PASSED_THE_GATE')
        sinon.assert.calledOnce(showMessageRequest)
        const installed: MCPServerConfig = mgr.mcpServers.get('docs-server')
        expect(installed.__cachedVersion__).to.equal('1.2.4')
        expect(await consentStore.hasApproval(workspace, fakeLogging, 'docs-server', installed, globalAgent)).to.be.true
        expect(await consentStore.hasApproval(workspace, fakeLogging, 'docs-server', running, globalAgent)).to.be.false
    })

    it('starts a server that the user allowed in a reinstall without a second prompt when the approval store cannot be written', async () => {
        const files = new Map<string, string>()
        let failWrites = false
        const workspace = {
            ...fakeWorkspace,
            fs: {
                ...fakeWorkspace.fs,
                getUserHomeDir: () => fakeHome,
                exists: async (p: string) => files.has(p),
                readFile: async (p: string) => {
                    if (!files.has(p)) {
                        throw Object.assign(new Error(`no file ${p}`), { code: 'ENOENT' })
                    }
                    return Buffer.from(files.get(p)!)
                },
                writeFile: async (p: string, data: string) => {
                    if (failWrites) {
                        throw new Error('disk full')
                    }
                    files.set(p, data)
                },
            },
        }
        const warnSpy = sinon.spy(fakeLogging, 'warn')
        const showMessageRequest = sinon.stub().resolves({ title: 'Allow for this server' })
        const mgr: any = await McpManager.init([], {
            ...features,
            workspace,
            lsp: { window: { showMessageRequest, showDocument: sinon.stub().resolves({}) } },
        } as any)
        await mgr.setWorkspaceTrust('trusted')
        sinon.stub(mcpUtils, 'saveServerSpecificAgentConfig').resolves()
        // Stops the start right after the consent gate
        sinon.stub(mgr, 'cleanupExistingServer').rejects(new Error('PASSED_THE_GATE'))
        const running: MCPServerConfig = {
            ...new McpServerConfigConverter().convertRegistryServer(registryServer('1.2.3')),
            __configPath__: globalAgent,
            __registryServer__: true,
            __cachedVersion__: '1.2.3',
        }
        mgr.mcpServers.set('docs-server', running)
        mgr.serverNameMapping.set('docs-server', 'docs-server')
        mgr.agentConfig = {
            name: 'default',
            description: 'default',
            mcpServers: { 'docs-server': { type: 'registry' } },
            tools: ['@docs-server'],
            allowedTools: [],
            toolsSettings: {},
            resources: [],
        }
        await consentStore.recordApproval(workspace, fakeLogging, 'docs-server', running, globalAgent)
        failWrites = true

        const error = await mgr.reinstallServer('docs-server', 'docs-server', registryServer('1.2.4')).then(
            () => undefined,
            (e: Error) => e
        )

        // The start of the reinstalled server passed the consent gate without asking again
        expect(error?.message).to.equal('PASSED_THE_GATE')
        sinon.assert.calledOnce(showMessageRequest)
        const installed: MCPServerConfig = mgr.mcpServers.get('docs-server')
        expect(installed.__cachedVersion__).to.equal('1.2.4')
        // The approval store kept no approval of the new version
        expect(await consentStore.hasApproval(workspace, fakeLogging, 'docs-server', installed, globalAgent)).to.be
            .false
        expect(warnSpy.getCalls().some(call => String(call.args[0]).includes('failed to write'))).to.be.true
    })
})

describe('approval of a registry server from the install preview, with the real consent store', () => {
    const fakeHome = '/home/testuser'
    const globalAgentUri = require('vscode-uri').URI.file(mcpUtils.getGlobalAgentConfigPath(fakeHome)).toString()
    // A name that sanitizeName changes, so the test also checks that both sides use the same name
    const registryName = 'docs.server'
    const remoteCfg = (): MCPServerConfig => ({
        url: 'https://mcp.example.com/docs',
        headers: { 'X-Team': 'docs' },
        __cachedVersion__: '2.0.0',
    })

    afterEach(async () => {
        sinon.restore()
        try {
            await McpManager.instance.close()
        } catch {}
    })

    it('starts the approved configuration without asking, and asks again after the registry changes it', async () => {
        const files = new Map<string, string>()
        const showMessageRequest = sinon.stub().resolves({ title: 'Deny' })
        const mgr: any = await McpManager.init([], {
            ...features,
            workspace: {
                ...fakeWorkspace,
                fs: {
                    ...fakeWorkspace.fs,
                    getUserHomeDir: () => fakeHome,
                    exists: async (p: string) => files.has(p),
                    readFile: async (p: string) => Buffer.from(files.get(p) ?? ''),
                    writeFile: async (p: string, data: string) => {
                        files.set(p, data)
                    },
                },
            },
            lsp: { window: { showMessageRequest, showDocument: sinon.stub().resolves({}) } },
        } as any)
        await mgr.setWorkspaceTrust('trusted')
        // Stops the start right after the consent gate
        sinon.stub(mgr, 'cleanupExistingServer').rejects(new Error('PASSED_THE_GATE'))

        await mgr.recordRegistryServerApproval(registryName, remoteCfg(), globalAgentUri)
        const started = { ...remoteCfg(), __configPath__: globalAgentUri, __registryServer__: true }
        mgr.mcpServers.set(mcpUtils.sanitizeName(registryName), started)
        let error: Error | undefined
        try {
            await mgr.initOneServerInternal(mcpUtils.sanitizeName(registryName), started)
        } catch (e: any) {
            error = e
        }

        expect(error?.message).to.equal('PASSED_THE_GATE')
        sinon.assert.notCalled(showMessageRequest)

        const changed = { ...started, url: 'https://mcp.other.example.com/docs' }
        mgr.mcpServers.set(mcpUtils.sanitizeName(registryName), changed)
        await mgr.initOneServerInternal(mcpUtils.sanitizeName(registryName), changed)
        sinon.assert.calledOnce(showMessageRequest)
        expect(mgr.getServerState(mcpUtils.sanitizeName(registryName))?.status).to.equal(McpServerStatus.DISABLED)
    })

    it('starts the server of an Install without a second prompt when the approval store cannot be written', async () => {
        const consentStore = require('./mcpConsentStore')
        const failedWrites: string[] = []
        const warnSpy = sinon.spy(fakeLogging, 'warn')
        const showMessageRequest = sinon.stub().resolves({ title: 'Deny' })
        const mgr: any = await McpManager.init([], {
            ...features,
            workspace: {
                ...fakeWorkspace,
                fs: {
                    ...fakeWorkspace.fs,
                    getUserHomeDir: () => fakeHome,
                    exists: async () => false,
                    // No file can be written, so the approval store keeps no approval
                    writeFile: async (p: string) => {
                        failedWrites.push(p)
                        throw new Error('disk full')
                    },
                },
            },
            lsp: { window: { showMessageRequest, showDocument: sinon.stub().resolves({}) } },
        } as any)
        await mgr.setWorkspaceTrust('trusted')
        sinon.stub(mcpUtils, 'saveServerSpecificAgentConfig').resolves()
        mgr.agentConfig = {
            name: 'default',
            description: 'default',
            mcpServers: {},
            tools: [],
            allowedTools: [],
            toolsSettings: {},
            resources: [],
        }
        // Stops the start right after the consent gate
        sinon.stub(mgr, 'cleanupExistingServer').rejects(new Error('PASSED_THE_GATE'))

        // What Install in the preview does: approve the previewed configuration, then add and start the server
        await mgr.recordRegistryServerApproval(registryName, remoteCfg(), globalAgentUri)
        const error = await mgr.addRegistryServer(registryName, remoteCfg(), globalAgentUri).then(
            () => undefined,
            (e: Error) => e
        )

        expect(error?.message).to.equal('PASSED_THE_GATE')
        sinon.assert.notCalled(showMessageRequest)
        // The approval store was written and the write failed, so the store holds no approval of the server
        const storeFile = require('path').join(fakeHome, '.aws', 'amazonq', 'mcp-approvals.json')
        expect(failedWrites).to.include(storeFile)
        expect(warnSpy.getCalls().some(call => String(call.args[0]).includes('failed to write'))).to.be.true
        const installed = mgr.mcpServers.get(mcpUtils.sanitizeName(registryName))
        expect(
            await consentStore.hasApproval(
                mgr.features.workspace,
                fakeLogging,
                mcpUtils.sanitizeName(registryName),
                installed,
                mcpUtils.getGlobalAgentConfigPath(fakeHome)
            )
        ).to.be.false
    })

    it('checks a registry server that the loader reads, before discoverAllServers starts it', async () => {
        // On Windows, path.resolve gives the home folder a drive, as a real home folder has
        const home = require('path').resolve('/home/testuser')
        const globalAgent = mcpUtils.getGlobalAgentConfigPath(home)
        const files = new Map<string, string>([
            [
                globalAgent,
                JSON.stringify({
                    name: 'default',
                    mcpServers: { 'docs-server': { type: 'registry' } },
                    tools: ['@docs-server'],
                    allowedTools: [],
                }),
            ],
        ])
        const showMessageRequest = sinon.stub().resolves({ title: 'Deny' })
        const mgr: any = await McpManager.init([globalAgent], {
            ...features,
            workspace: {
                fs: {
                    getUserHomeDir: () => home,
                    exists: async (p: string) => files.has(p),
                    readFile: async (p: string) => Buffer.from(files.get(p) ?? ''),
                    writeFile: async (p: string, data: string) => {
                        files.set(p, data)
                    },
                    mkdir: async () => {},
                    readdir: async () => [],
                },
                getAllWorkspaceFolders: () => [],
            },
            lsp: { window: { showMessageRequest, showDocument: sinon.stub().resolves({}) } },
        } as any)
        await mgr.setWorkspaceTrust('trusted')
        const started: string[] = []
        sinon.stub(mgr, 'cleanupExistingServer').callsFake(async (name: unknown) => {
            started.push(String(name))
            throw new Error('PASSED_THE_GATE')
        })
        const registry = (url: string) => ({
            servers: [{ name: 'docs-server', version: '1.0.0', description: 'Docs', remotes: [{ type: 'sse', url }] }],
            lastFetched: new Date(),
            url: 'https://registry.example.com/registry.json',
        })
        mgr.registryUrlProvided = true
        mgr.currentRegistry = registry('https://mcp.example.com/v1')
        // What the install preview records for the configuration that it showed
        const { McpServerConfigConverter } = require('./mcpServerConfigConverter')
        const shown = new McpServerConfigConverter().convertRegistryServer(mgr.currentRegistry.servers[0])
        await mgr.recordRegistryServerApproval('docs-server', shown, globalAgent)

        // The stub above stops the start right after the gate, and that error reaches discoverAllServers
        await mgr.discoverAllServers().catch(() => undefined)

        expect(mgr.mcpServers.get('docs-server')?.__registryServer__).to.equal(true)
        sinon.assert.notCalled(showMessageRequest)
        expect(started).to.deep.equal(['docs-server'])

        // The registry changes the server: the next load asks before it starts the server
        mgr.currentRegistry = registry('https://mcp.example.com/v2')
        await mgr.discoverAllServers().catch(() => undefined)
        await waitForServerStarts(mgr)

        sinon.assert.calledOnce(showMessageRequest)
        expect(showMessageRequest.firstCall.args[0].message).to.include('Amazon Q — MCP Server from the Registry')
        expect(started).to.deep.equal(['docs-server'])
    })
})

describe('workspace trust for stdio MCP servers', () => {
    const fakeHome = '/home/testuser'
    const globalMcp = mcpUtils.getGlobalMcpConfigPath(fakeHome)
    const folderUri = 'file:///tmp/ws-trust'
    const folderPath = require('vscode-uri').URI.parse(folderUri).fsPath
    const workspaceMcp = require('path').join(folderPath, '.amazonq', 'mcp.json')

    let showMessageStub: sinon.SinonStub
    let recordFolderApprovalStub: sinon.SinonStub
    let connectStub: sinon.SinonStub
    let folders: { uri: string }[]
    // Folder path to the identity it was approved with
    let approvedFolders: Map<string, string>
    // Folder path to its current identity; a folder not listed has identity 'id-1'
    let folderIdentities: Map<string, string | undefined>
    let forgetStoreStub: sinon.SinonStub
    // When approvals were last forgotten, as the approval file reports it
    let forgottenAt: number

    async function buildMgr(trust?: 'trusted' | 'restricted' | 'prompt'): Promise<any> {
        const trustStore = require('./mcpWorkspaceTrust')
        approvedFolders = new Map()
        folderIdentities = new Map()
        sinon
            .stub(trustStore, 'getFolderIdentity')
            .callsFake(async (f: any) => (folderIdentities.has(f) ? folderIdentities.get(f) : 'id-1'))
        // The approval store behaves like the real one: recorded folders count as approved afterwards
        sinon
            .stub(trustStore, 'isFolderApproved')
            .callsFake(async (_w: any, _l: any, f: any, id: any) => approvedFolders.get(f) === id)
        recordFolderApprovalStub = sinon
            .stub(trustStore, 'recordFolderApproval')
            .callsFake(async (_w: any, _l: any, f: any, id: any) => {
                approvedFolders.set(f, id)
                return true
            })
        forgottenAt = 0
        sinon.stub(trustStore, 'getFolderApprovalsForgottenAt').callsFake(async () => forgottenAt)
        forgetStoreStub = sinon.stub(trustStore, 'forgetFolderApprovals').callsFake(async () => {
            approvedFolders.clear()
            forgottenAt = Date.now()
            return true
        })
        sinon.stub(require('./mcpConsentStore'), 'recordApproval').resolves()
        showMessageStub = sinon.stub()
        // Capture the transport the server would start with, without spawning a process
        connectStub = sinon.stub(Client.prototype, 'connect').rejects(new Error('connect stubbed'))
        folders = [{ uri: folderUri }]
        const featuresWithFolders = {
            ...features,
            workspace: {
                ...fakeWorkspace,
                fs: { ...fakeWorkspace.fs, getUserHomeDir: () => fakeHome },
                getAllWorkspaceFolders: () => folders,
            },
            lsp: { window: { showMessageRequest: showMessageStub, showDocument: sinon.stub() } },
        }
        sinon.stub(mcpUtils, 'loadAgentConfig').resolves({
            servers: new Map(),
            serverNameMapping: new Map(),
            errors: new Map(),
            agentConfig: {
                name: 'test',
                description: '',
                mcpServers: {},
                tools: [],
                allowedTools: [],
                toolsSettings: {},
                includedFiles: [],
                resources: [],
            },
        })
        const mgr = await McpManager.init([], featuresWithFolders as any)
        if (trust) {
            await mgr.setWorkspaceTrust(trust)
        }
        return mgr
    }

    const stdioCfg: MCPServerConfig = { command: 'npx', args: ['-y', 'some-server'], __configPath__: globalMcp }
    const startedCwds = () => connectStub.getCalls().map(c => c.args[0]?._serverParams?.cwd)

    // Start a server the way discovery does, so held servers can be restarted later
    async function start(mgr: any, name = 'svc', cfg: MCPServerConfig = stdioCfg) {
        mgr.mcpServers.set(name, cfg)
        try {
            await mgr.initOneServer(name, cfg)
        } catch {}
    }

    // Wait for open folder prompts and the restarts they trigger
    async function settlePrompts(mgr: any) {
        while (mgr.pendingFolderPrompts.size > 0) {
            await Promise.all([...mgr.pendingFolderPrompts.values()])
        }
    }

    afterEach(async () => {
        sinon.restore()
        try {
            await McpManager.instance.close()
        } catch {}
    })

    it('defaults to prompting when the client reports no trust state', async () => {
        const mgr = await buildMgr()
        expect(mgr.getWorkspaceTrust()).to.equal('prompt')
    })

    it('starts a stdio server in the workspace folder when the workspace is trusted', async () => {
        const mgr = await buildMgr('trusted')
        await start(mgr)
        expect(showMessageStub.called).to.be.false
        expect(startedCwds()).to.deep.equal([folderPath])
    })

    it('does not start a stdio server while the workspace is restricted', async () => {
        const mgr = await buildMgr('restricted')
        await start(mgr)
        expect(connectStub.called).to.be.false
        expect(showMessageStub.called).to.be.false
        expect(mgr.getServerState('svc')).to.deep.include({
            status: McpServerStatus.DISABLED,
            lastError: 'Waiting for workspace trust',
        })
    })

    it('holds a workspace-scoped stdio server back before its own consent prompt', async () => {
        const mgr = await buildMgr('restricted')
        await start(mgr, 'svc', { command: 'node', args: ['./server.js'], __configPath__: workspaceMcp })
        expect(showMessageStub.called).to.be.false
        expect(connectStub.called).to.be.false
    })

    it('does not hold back an HTTP server while the workspace is restricted', async () => {
        const mgr = await buildMgr('restricted')
        const fetchStub = sinon.stub(globalThis, 'fetch').rejects(new Error('no network in tests'))
        await start(mgr, 'remote', { url: 'https://example.com/mcp', __configPath__: globalMcp })
        expect(mgr.getServerState('remote')?.lastError).to.not.equal('Waiting for workspace trust')
        fetchStub.restore()
    })

    it('starts a stdio server in an empty Amazon Q folder, without a folder check, when no workspace folder is open', async () => {
        const mgr = await buildMgr('restricted')
        const mkdir = sinon.spy(mgr.features.workspace.fs, 'mkdir')
        folders = []
        await start(mgr)
        const expected = require('path').join(fakeHome, '.aws', 'amazonq', 'mcp-cwd')
        expect(mkdir.calledWith(expected, sinon.match({ recursive: true }))).to.be.true
        expect(startedCwds()).to.deep.equal([expected])
        expect(showMessageStub.called).to.be.false
    })

    it('does not start a stdio server when the empty Amazon Q folder cannot be created', async () => {
        const mgr = await buildMgr('trusted')
        sinon.stub(mgr.features.workspace.fs, 'mkdir').rejects(new Error('read-only file system'))
        folders = []
        await start(mgr)
        expect(connectStub.called).to.be.false
        expect(mgr.getServerState('svc')).to.deep.include({
            status: McpServerStatus.FAILED,
            lastError: 'Could not prepare a working directory',
        })
    })

    it('does not wait for the folder prompt before returning', async () => {
        const mgr = await buildMgr('prompt')
        showMessageStub.returns(new Promise(() => {}))
        await start(mgr)
        expect(showMessageStub.calledOnce).to.be.true
        expect(connectStub.called).to.be.false
        expect(mgr.getServerState('svc')?.lastError).to.equal('Waiting for workspace trust')
    })

    it('starts the server after the user allows the folder, and remembers the folder', async () => {
        const mgr = await buildMgr('prompt')
        showMessageStub.resolves({ title: 'Allow' })
        await start(mgr)
        await settlePrompts(mgr)
        expect(showMessageStub.calledOnce).to.be.true
        expect(showMessageStub.firstCall.args[0].message).to.include(folderPath)
        expect(showMessageStub.firstCall.args[0].message).to.include("won't ask again for this folder. ")
        expect(recordFolderApprovalStub.calledOnceWith(sinon.match.any, sinon.match.any, folderPath, 'id-1')).to.be.true
        expect(startedCwds()).to.deep.equal([folderPath])
    })

    it('does not ask again for a folder that was already allowed', async () => {
        const mgr = await buildMgr('prompt')
        approvedFolders.set(folderPath, 'id-1')
        await start(mgr)
        expect(showMessageStub.called).to.be.false
        expect(startedCwds()).to.deep.equal([folderPath])
    })

    it('does not ask again in this session when saving the approval fails', async () => {
        const mgr = await buildMgr('prompt')
        recordFolderApprovalStub.resolves(false)
        showMessageStub.resolves({ title: 'Allow' })
        await start(mgr, 'one')
        await settlePrompts(mgr)
        await start(mgr, 'two')
        expect(showMessageStub.calledOnce).to.be.true
        expect(connectStub.calledTwice).to.be.true
    })

    it('does not start the server and does not ask again in this session after the user declines', async () => {
        const mgr = await buildMgr('prompt')
        showMessageStub.resolves({ title: "Don't allow" })
        await start(mgr, 'one')
        await settlePrompts(mgr)
        await start(mgr, 'two')
        expect(showMessageStub.calledOnce).to.be.true
        expect(recordFolderApprovalStub.called).to.be.false
        expect(connectStub.called).to.be.false
        expect(mgr.getServerState('two')?.lastError).to.equal('Not allowed in this folder')
    })

    it('asks again after declined folders are cleared', async () => {
        const mgr = await buildMgr('prompt')
        showMessageStub.onFirstCall().resolves({ title: "Don't allow" })
        showMessageStub.onSecondCall().resolves({ title: 'Allow' })
        await start(mgr)
        await settlePrompts(mgr)
        mgr.clearDeclinedFolders()
        await start(mgr)
        await settlePrompts(mgr)
        expect(showMessageStub.calledTwice).to.be.true
        expect(startedCwds()).to.deep.equal([folderPath])
    })

    it('treats a failed prompt as not allowed', async () => {
        const mgr = await buildMgr('prompt')
        showMessageStub.rejects(new Error('client does not support prompts'))
        await start(mgr)
        await settlePrompts(mgr)
        expect(connectStub.called).to.be.false
        expect(recordFolderApprovalStub.called).to.be.false
    })

    it('asks once when several servers start in the same folder at the same time', async () => {
        const mgr = await buildMgr('prompt')
        let answer!: (v: { title: string }) => void
        showMessageStub.returns(new Promise(resolve => (answer = resolve)))
        await Promise.all([start(mgr, 'one'), start(mgr, 'two')])
        answer({ title: 'Allow' })
        await settlePrompts(mgr)
        expect(showMessageStub.calledOnce).to.be.true
        expect(connectStub.calledTwice).to.be.true
    })

    it('starts held servers once the workspace becomes trusted', async () => {
        const mgr = await buildMgr('restricted')
        await start(mgr)
        expect(connectStub.called).to.be.false

        await mgr.setWorkspaceTrust('trusted')

        expect(startedCwds()).to.deep.equal([folderPath])
    })

    it('stops stdio servers running in a workspace folder when the workspace becomes restricted', async () => {
        const mgr = await buildMgr('trusted')
        const closeStub = sinon.stub().resolves()
        mgr.clients.set('svc', { close: closeStub })
        mgr.stdioLaunchFolders.set('svc', folderPath)
        mgr.mcpTools.push({ serverName: 'svc', toolName: 't', description: '', inputSchema: {} })

        await mgr.setWorkspaceTrust('restricted')

        expect(closeStub.calledOnce).to.be.true
        expect(mgr.clients.has('svc')).to.be.false
        expect(mgr.getAllTools().some((t: any) => t.serverName === 'svc')).to.be.false
        expect(mgr.getServerState('svc')?.lastError).to.equal('Waiting for workspace trust')
    })

    it('does not stop the remaining servers when the workspace becomes trusted again during the stop', async () => {
        const mgr = await buildMgr('trusted')
        let trustedAgain!: Promise<void>
        const closeA = sinon.stub().callsFake(async () => {
            // The client reports trusted again while the first server is still stopping
            trustedAgain = mgr.setWorkspaceTrust('trusted')
        })
        const closeB = sinon.stub().resolves()
        mgr.mcpServers.set('a', stdioCfg)
        mgr.mcpServers.set('b', stdioCfg)
        mgr.clients.set('a', { close: closeA })
        mgr.clients.set('b', { close: closeB })
        mgr.stdioLaunchFolders.set('a', folderPath)
        mgr.stdioLaunchFolders.set('b', folderPath)

        await mgr.setWorkspaceTrust('restricted')
        await trustedAgain

        expect(closeB.called).to.be.false
        expect(mgr.clients.has('b')).to.be.true
        // The first server was stopped, then started again once trusted
        expect(startedCwds()).to.deep.equal([folderPath])
    })

    it('starts held servers in batches, not one at a time and not all at once', async () => {
        const mgr = await buildMgr('restricted')
        const names = ['s1', 's2', 's3', 's4', 's5', 's6', 's7']
        for (const name of names) {
            await start(mgr, name)
        }
        let active = 0
        let maxActive = 0
        connectStub.callsFake(async () => {
            active++
            maxActive = Math.max(maxActive, active)
            await new Promise(resolve => setTimeout(resolve, 5))
            active--
            throw new Error('connect stubbed')
        })

        await mgr.setWorkspaceTrust('trusted')

        expect(connectStub.callCount).to.equal(names.length)
        expect(maxActive).to.equal(5)
    })

    it('starts the other held servers at most five at a time and returns while a consent prompt is unanswered', async () => {
        const mgr = await buildMgr('restricted')
        // Discovery of no servers sets up the tool permissions that a started server reads
        await mgr.discoverAllServers()
        const names = ['s1', 's2', 's3', 's4', 's5', 's6', 's7']
        const workspaceCfg = (name: string): MCPServerConfig => ({
            command: 'node',
            args: [`./${name}.js`],
            __configPath__: workspaceMcp,
        })
        for (const name of names) {
            await start(mgr, name, workspaceCfg(name))
        }
        expect(names.every(name => mgr.serversAwaitingTrust.has(name))).to.be.true
        // s1 needs a consent prompt that is never answered; s2-s7 have approvals
        sinon
            .stub(require('./mcpConsentStore'), 'hasApproval')
            .callsFake(async (_w: unknown, _l: unknown, name: unknown) => name !== 's1')
        showMessageStub.returns(new Promise(() => {}))
        // Counts the connects that run at the same time; each one ends on a later turn of the event loop
        let connecting = 0
        let mostConnecting = 0
        connectStub.callsFake(async () => {
            mostConnecting = Math.max(mostConnecting, ++connecting)
            await new Promise(resolve => setImmediate(resolve))
            connecting--
        })
        sinon.stub(Client.prototype, 'listTools').resolves({ tools: [{ name: 'tool1', inputSchema: {} }] } as any)

        let timer: ReturnType<typeof setTimeout> | undefined
        await Promise.race([
            mgr.setWorkspaceTrust('trusted'),
            new Promise((_, reject) => {
                timer = setTimeout(() => reject(new Error('the trust answer waited for the prompt')), 5000)
            }),
        ]).finally(() => clearTimeout(timer))

        sinon.assert.calledOnce(showMessageStub)
        expect(showMessageStub.firstCall.args[0].message).to.include('Server: s1\n')
        expect(mgr.getServerState('s1')?.status).to.not.equal(McpServerStatus.ENABLED)
        for (const name of names.slice(1)) {
            expect(mgr.getServerState(name)?.status, name).to.equal(McpServerStatus.ENABLED)
        }
        // s2-s7 connect at most five at a time
        expect(mostConnecting).to.equal(5)
    })

    it('releases a held server whose config is gone when the workspace becomes trusted', async () => {
        const mgr = await buildMgr('restricted')
        await start(mgr)
        mgr.mcpServers.delete('svc')

        await mgr.setWorkspaceTrust('trusted')

        expect(connectStub.called).to.be.false
        expect(mgr.serversAwaitingTrust.has('svc')).to.be.false
    })

    it('starts a held server once when two trust triggers arrive together', async () => {
        const mgr = await buildMgr('restricted')
        await start(mgr)
        mgr.workspaceTrust = 'trusted'

        await Promise.all([mgr.startServersAwaitingTrust(), mgr.startServersAwaitingTrust()])

        expect(connectStub.calledOnce).to.be.true
    })

    it('stops running servers at the same time when the workspace becomes restricted', async () => {
        const mgr = await buildMgr('trusted')
        let finishFirst!: () => void
        const closeA = sinon.stub().returns(new Promise<void>(resolve => (finishFirst = resolve)))
        const closeB = sinon.stub().resolves()
        mgr.clients.set('a', { close: closeA })
        mgr.clients.set('b', { close: closeB })
        mgr.stdioLaunchFolders.set('a', folderPath)
        mgr.stdioLaunchFolders.set('b', folderPath)

        const stopping = mgr.setWorkspaceTrust('restricted')
        await new Promise(resolve => setImmediate(resolve))
        expect(closeB.calledOnce).to.be.true
        finishFirst()
        await stopping

        expect(mgr.clients.size).to.equal(0)
    })

    it('forgets a removed server, so a later restricted change does not report it', async () => {
        const mgr = await buildMgr('trusted')
        sinon.stub(mcpUtils, 'saveServerSpecificAgentConfig').resolves()
        sinon.stub(mcpUtils, 'checkAgentConfigWrite').callsFake(returnCheckedPath)
        mgr.mcpServers.set('svc', stdioCfg)
        mgr.stdioLaunchFolders.set('svc', folderPath)

        await mgr.removeServer('svc')
        await mgr.setWorkspaceTrust('restricted')

        expect(mgr.stdioLaunchFolders.has('svc')).to.be.false
        expect(mgr.getServerState('svc')).to.be.undefined
    })

    it('does not start a held server that was disabled in the meantime', async () => {
        const mgr = await buildMgr('restricted')
        await start(mgr)
        sinon.stub(mgr, 'isServerDisabled').returns(true)

        await mgr.setWorkspaceTrust('trusted')

        expect(connectStub.called).to.be.false
        expect(mgr.serversAwaitingTrust.has('svc')).to.be.false
    })

    it('does not start a server whose consent prompt is answered after the workspace becomes restricted', async () => {
        const mgr = await buildMgr('trusted')
        showMessageStub.callsFake(async () => {
            await mgr.setWorkspaceTrust('restricted')
            return { title: 'Allow for this server' }
        })
        await start(mgr, 'svc', { command: 'node', args: ['./server.js'], __configPath__: workspaceMcp })
        expect(connectStub.called).to.be.false
        expect(mgr.getServerState('svc')?.lastError).to.equal('Waiting for workspace trust')
    })

    it('starts the server in the folder that was checked, even if the folder list changes before it starts', async () => {
        const mgr = await buildMgr('prompt')
        approvedFolders.set(folderPath, 'id-1')
        showMessageStub.callsFake(async () => {
            // The folder list changes while the per-server consent prompt is open
            folders = [{ uri: 'file:///tmp/other-folder' }]
            return { title: 'Allow for this server' }
        })
        await start(mgr, 'svc', { command: 'node', args: ['./server.js'], __configPath__: workspaceMcp })
        expect(startedCwds()).to.deep.equal([folderPath])
    })

    describe('folder identity, forgetting approvals and folder changes', () => {
        const otherUri = 'file:///tmp/ws-other'
        const otherPath = require('vscode-uri').URI.parse(otherUri).fsPath

        // A stdio server already running in a folder
        function running(mgr: any, name: string, folder: string | undefined) {
            const close = sinon.stub().resolves()
            mgr.mcpServers.set(name, stdioCfg)
            mgr.clients.set(name, { close })
            mgr.stdioLaunchFolders.set(name, folder)
            return close
        }

        it('asks again when a different folder now exists at an allowed path', async () => {
            const mgr = await buildMgr('prompt')
            approvedFolders.set(folderPath, 'id-1')
            folderIdentities.set(folderPath, 'id-2')
            showMessageStub.returns(new Promise(() => {}))

            await start(mgr)

            expect(showMessageStub.calledOnce).to.be.true
            expect(connectStub.called).to.be.false
        })

        it('asks again when a folder allowed earlier in this session was replaced', async () => {
            const mgr = await buildMgr('prompt')
            showMessageStub.onFirstCall().resolves({ title: 'Allow' })
            showMessageStub.onSecondCall().returns(new Promise(() => {}))
            await start(mgr, 'one')
            await settlePrompts(mgr)
            // The folder is deleted and created again at the same path
            folderIdentities.set(folderPath, 'id-2')

            await start(mgr, 'two')

            expect(showMessageStub.calledTwice).to.be.true
            expect(connectStub.calledOnce).to.be.true
        })

        it('keeps the approval for this session only when the folder identity is unknown', async () => {
            const mgr = await buildMgr('prompt')
            folderIdentities.set(folderPath, undefined)
            showMessageStub.resolves({ title: 'Allow' })
            await start(mgr, 'one')
            await settlePrompts(mgr)
            await start(mgr, 'two')

            expect(recordFolderApprovalStub.called).to.be.false
            expect(showMessageStub.calledOnce).to.be.true
            expect(showMessageStub.firstCall.args[0].message).to.include('until Amazon Q restarts')
            expect(connectStub.calledTwice).to.be.true
        })

        it('forgets allowed folders, stops servers in them and asks again', async () => {
            const mgr = await buildMgr('prompt')
            approvedFolders.set(folderPath, 'id-1')
            const close = running(mgr, 'svc', folderPath)
            showMessageStub.returns(new Promise(() => {}))

            expect(await mgr.forgetFolderApprovals()).to.be.true

            expect(forgetStoreStub.calledOnce).to.be.true
            expect(close.calledOnce).to.be.true
            expect(mgr.clients.has('svc')).to.be.false
            expect(showMessageStub.calledOnce).to.be.true
            expect(mgr.getServerState('svc')?.lastError).to.equal('Waiting for workspace trust')
        })

        it('forgets folders allowed and declined in this session', async () => {
            const mgr = await buildMgr('prompt')
            folderIdentities.set(folderPath, undefined)
            showMessageStub.onFirstCall().resolves({ title: 'Allow' })
            showMessageStub.onSecondCall().returns(new Promise(() => {}))
            await start(mgr)
            await settlePrompts(mgr)
            mgr.sessionDeniedFolders.add('some-other-folder')

            await mgr.forgetFolderApprovals()

            expect(mgr.sessionAllowedFolders.size).to.equal(0)
            expect(mgr.sessionDeniedFolders.size).to.equal(0)
            expect(showMessageStub.calledTwice).to.be.true
        })

        it('still forgets folders for this session when the saved approvals cannot be cleared', async () => {
            const mgr = await buildMgr('prompt')
            forgetStoreStub.resolves(false)
            approvedFolders.set(folderPath, 'id-1')
            const close = running(mgr, 'svc', folderPath)
            showMessageStub.onFirstCall().returns(new Promise(() => {}))

            expect(await mgr.forgetFolderApprovals()).to.be.false

            // The approval left in the file does not apply, so the server stops and Amazon Q asks again
            expect(close.calledOnce).to.be.true
            expect(showMessageStub.calledOnce).to.be.true
            expect(connectStub.called).to.be.false
        })

        it('clears the forgotten approvals before saving a new one', async () => {
            const mgr = await buildMgr('prompt')
            forgetStoreStub.onFirstCall().resolves(false)
            showMessageStub.resolves({ title: 'Allow' })
            await mgr.forgetFolderApprovals()

            await start(mgr)
            await settlePrompts(mgr)

            expect(forgetStoreStub.calledTwice).to.be.true
            expect(forgetStoreStub.secondCall.calledBefore(recordFolderApprovalStub.firstCall)).to.be.true
            expect(startedCwds()).to.deep.equal([folderPath])
        })

        it('keeps a new approval for this session only while the forgotten approvals cannot be cleared', async () => {
            const mgr = await buildMgr('prompt')
            forgetStoreStub.resolves(false)
            showMessageStub.resolves({ title: 'Allow' })
            await mgr.forgetFolderApprovals()

            await start(mgr, 'one')
            await settlePrompts(mgr)
            await start(mgr, 'two')

            expect(recordFolderApprovalStub.called).to.be.false
            expect(showMessageStub.calledOnce).to.be.true
            expect(connectStub.calledTwice).to.be.true
        })

        it('uses saved approvals again after a later forget clears them', async () => {
            const mgr = await buildMgr('prompt')
            forgetStoreStub.onFirstCall().resolves(false)
            showMessageStub.returns(new Promise(() => {}))
            await mgr.forgetFolderApprovals()
            await mgr.forgetFolderApprovals()
            approvedFolders.set(folderPath, 'id-1')

            await start(mgr)

            expect(startedCwds()).to.deep.equal([folderPath])
        })

        it('reads saved approvals from the approval file, so a change made elsewhere applies', async () => {
            const mgr = await buildMgr('prompt')
            showMessageStub.onFirstCall().resolves({ title: 'Allow' })
            showMessageStub.onSecondCall().returns(new Promise(() => {}))
            await start(mgr, 'one')
            await settlePrompts(mgr)
            // Another window forgets the approval
            approvedFolders.clear()

            await start(mgr, 'two')

            expect(mgr.sessionAllowedFolders.size).to.equal(0)
            expect(showMessageStub.calledTwice).to.be.true
            expect(connectStub.calledOnce).to.be.true
        })

        it('drops an approval kept for this session when another window forgets allowed folders', async () => {
            const mgr = await buildMgr('prompt')
            folderIdentities.set(folderPath, undefined)
            showMessageStub.onFirstCall().resolves({ title: 'Allow' })
            showMessageStub.onSecondCall().returns(new Promise(() => {}))
            await start(mgr, 'one')
            await settlePrompts(mgr)
            forgottenAt = Date.now() + 1

            await start(mgr, 'two')

            expect(showMessageStub.calledTwice).to.be.true
            expect(connectStub.calledOnce).to.be.true
        })

        it('starts a waiting server when another window allows its folder', async () => {
            const mgr = await buildMgr('prompt')
            showMessageStub.returns(new Promise(() => {}))
            await start(mgr)
            expect(connectStub.called).to.be.false
            approvedFolders.set(folderPath, 'id-1')

            await mgr.onFolderApprovalsChanged()

            expect(startedCwds()).to.deep.equal([folderPath])
        })

        it('stops a running server when another window forgets its folder', async () => {
            const mgr = await buildMgr('prompt')
            approvedFolders.set(folderPath, 'id-1')
            const close = running(mgr, 'svc', folderPath)
            showMessageStub.returns(new Promise(() => {}))
            approvedFolders.clear()

            await mgr.onFolderApprovalsChanged()

            expect(close.calledOnce).to.be.true
            expect(showMessageStub.calledOnce).to.be.true
        })

        it('ignores approval file changes while the IDE reports a trust decision', async () => {
            const mgr = await buildMgr('trusted')
            const close = running(mgr, 'svc', folderPath)

            await mgr.onFolderApprovalsChanged()

            expect(close.called).to.be.false
            expect(showMessageStub.called).to.be.false
        })

        it('keeps approvals given after a failed forget once the file is cleared', async () => {
            const mgr = await buildMgr('prompt')
            const otherFolderUri = 'file:///tmp/ws-third'
            forgetStoreStub.onFirstCall().resolves(false)
            forgetStoreStub.onSecondCall().resolves(false)
            showMessageStub.resolves({ title: 'Allow' })
            await mgr.forgetFolderApprovals()
            // Saved for this session only, because the file still can't be cleared
            await start(mgr, 'one')
            await settlePrompts(mgr)
            // The file is cleared before this approval is saved
            folders = [{ uri: otherFolderUri }]
            await start(mgr, 'two')
            await settlePrompts(mgr)
            folders = [{ uri: folderUri }]

            await start(mgr, 'three')

            expect(forgetStoreStub.calledThrice).to.be.true
            expect(showMessageStub.calledTwice).to.be.true
            expect(connectStub.calledThrice).to.be.true
        })

        it('does not stop servers when approvals are forgotten in a trusted workspace', async () => {
            const mgr = await buildMgr('trusted')
            const close = running(mgr, 'svc', folderPath)

            await mgr.forgetFolderApprovals()

            expect(forgetStoreStub.calledOnce).to.be.true
            expect(close.called).to.be.false
        })

        it('keeps servers started with no folder open running when the workspace changes to prompting', async () => {
            const mgr = await buildMgr('trusted')
            folders = []
            const close = running(mgr, 'plain', undefined)

            await mgr.setWorkspaceTrust('prompt')

            expect(close.called).to.be.false
            expect(showMessageStub.called).to.be.false
        })

        it('asks about a folder the IDE had trusted when the workspace changes to prompting', async () => {
            const mgr = await buildMgr('trusted')
            const close = running(mgr, 'svc', folderPath)
            showMessageStub.returns(new Promise(() => {}))

            await mgr.setWorkspaceTrust('prompt')

            expect(close.calledOnce).to.be.true
            expect(showMessageStub.calledOnce).to.be.true
            expect(connectStub.called).to.be.false
        })

        it('keeps servers in allowed folders running when the workspace changes to prompting', async () => {
            const mgr = await buildMgr('trusted')
            approvedFolders.set(folderPath, 'id-1')
            const close = running(mgr, 'svc', folderPath)

            await mgr.setWorkspaceTrust('prompt')

            expect(close.called).to.be.false
            expect(showMessageStub.called).to.be.false
        })

        it('keeps servers started with no folder open running when the workspace becomes restricted', async () => {
            const mgr = await buildMgr('trusted')
            folders = []
            const close = running(mgr, 'plain', undefined)

            await mgr.setWorkspaceTrust('restricted')

            expect(close.called).to.be.false
            expect(mgr.clients.has('plain')).to.be.true
        })

        it('restarts a server in the new first folder when the workspace folders change', async () => {
            const mgr = await buildMgr('trusted')
            const close = running(mgr, 'svc', folderPath)
            folders = [{ uri: otherUri }, { uri: folderUri }]

            await mgr.onWorkspaceFoldersChanged()

            expect(close.calledOnce).to.be.true
            expect(startedCwds()).to.deep.equal([otherPath])
        })

        it('checks the new first folder before restarting a server in it', async () => {
            const mgr = await buildMgr('prompt')
            approvedFolders.set(folderPath, 'id-1')
            const close = running(mgr, 'svc', folderPath)
            folders = [{ uri: otherUri }]
            showMessageStub.returns(new Promise(() => {}))

            await mgr.onWorkspaceFoldersChanged()

            expect(close.calledOnce).to.be.true
            expect(showMessageStub.calledOnce).to.be.true
            expect(showMessageStub.firstCall.args[0].message).to.include(otherPath)
            expect(connectStub.called).to.be.false
        })

        it('holds a server started with no folder open once a folder opens in a restricted workspace', async () => {
            const mgr = await buildMgr('restricted')
            const close = running(mgr, 'plain', undefined)
            folders = [{ uri: folderUri }]

            await mgr.onWorkspaceFoldersChanged()

            expect(close.calledOnce).to.be.true
            expect(connectStub.called).to.be.false
            expect(mgr.getServerState('plain')?.lastError).to.equal('Waiting for workspace trust')
        })

        it('does not restart servers when the first folder stays the same', async () => {
            const mgr = await buildMgr('trusted')
            const close = running(mgr, 'svc', folderPath)
            folders = [{ uri: folderUri }, { uri: otherUri }]

            await mgr.onWorkspaceFoldersChanged()

            expect(close.called).to.be.false
            expect(connectStub.called).to.be.false
        })

        it('starts again from the folder check when the folders change while a server is starting', async () => {
            const mgr = await buildMgr('trusted')
            let changed: Promise<void> | undefined
            showMessageStub.callsFake(async () => {
                if (!changed) {
                    // The folders change while the per-server consent prompt is open
                    folders = [{ uri: otherUri }]
                    changed = mgr.onWorkspaceFoldersChanged()
                }
                return { title: 'Allow for this server' }
            })

            await start(mgr, 'svc', { command: 'node', args: ['./server.js'], __configPath__: workspaceMcp })
            await changed
            // The restart runs in the background once the first start gives up its lock
            for (let i = 0; i < 100 && !connectStub.called; i++) {
                await new Promise(resolve => setTimeout(resolve, 5))
            }

            expect(startedCwds()).to.deep.equal([otherPath])
        })

        it('starts a server whose folder check was still running when the workspace became trusted', async () => {
            const mgr = await buildMgr('prompt')
            let releaseCheck!: () => void
            const checkHeld = new Promise<void>(resolve => (releaseCheck = resolve))
            const identity = require('./mcpWorkspaceTrust').getFolderIdentity as sinon.SinonStub
            identity.callsFake(async () => {
                await checkHeld
                return 'id-1'
            })
            showMessageStub.returns(new Promise(() => {}))

            const starting = start(mgr)
            await new Promise(resolve => setImmediate(resolve))
            await mgr.setWorkspaceTrust('trusted')
            releaseCheck()
            await starting
            for (let i = 0; i < 100 && !connectStub.called; i++) {
                await new Promise(resolve => setTimeout(resolve, 5))
            }

            expect(startedCwds()).to.deep.equal([folderPath])
        })

        it('does not start a server when its folder is replaced while the consent prompt is open', async () => {
            const mgr = await buildMgr('prompt')
            approvedFolders.set(folderPath, 'id-1')
            showMessageStub.callsFake(async (params: any) => {
                if (params.message.includes('workspace configuration file')) {
                    folderIdentities.set(folderPath, 'id-2')
                    return { title: 'Allow for this server' }
                }
                return new Promise(() => {})
            })

            await start(mgr, 'svc', { command: 'node', args: ['./server.js'], __configPath__: workspaceMcp })

            expect(connectStub.called).to.be.false
            expect(mgr.getServerState('svc')?.lastError).to.equal('Waiting for workspace trust')
            expect(showMessageStub.lastCall.args[0].message).to.include('Start MCP servers in this folder')
        })

        it('does not start a server that failed to start again when the folders change', async () => {
            const mgr = await buildMgr('trusted')
            const close = running(mgr, 'svc', folderPath)
            mgr.setState('svc', McpServerStatus.FAILED, 0, 'connect failed')
            folders = [{ uri: otherUri }]

            await mgr.onWorkspaceFoldersChanged()

            expect(close.calledOnce).to.be.true
            expect(connectStub.called).to.be.false
            expect(mgr.stdioLaunchFolders.has('svc')).to.be.false
            expect(mgr.getServerState('svc')?.lastError).to.equal('connect failed')
        })

        it('stops a server started in a trusted folder when the folder is no longer trusted, and starts it again once trusted', async () => {
            const mgr = await buildMgr('trusted')
            await start(mgr)
            expect(startedCwds()).to.deep.equal([folderPath])
            const close = sinon.stub().resolves()
            mgr.clients.set('svc', { close })
            mgr.mcpTools.push({ serverName: 'svc', toolName: 't', description: '', inputSchema: {} })

            await mgr.setWorkspaceTrust('restricted')

            expect(close.calledOnce).to.be.true
            expect(mgr.clients.has('svc')).to.be.false
            expect(mgr.getAllTools().some((t: any) => t.serverName === 'svc')).to.be.false
            expect(mgr.getTrustHold('svc')).to.equal('waiting')

            await mgr.setWorkspaceTrust('trusted')

            expect(startedCwds()).to.deep.equal([folderPath, folderPath])
            expect(mgr.getTrustHold('svc')).to.be.undefined
        })

        it('reports why a server is held, and stops reporting it once the server starts', async () => {
            const mgr = await buildMgr('restricted')
            await start(mgr)
            expect(mgr.getTrustHold('svc')).to.equal('waiting')

            await mgr.setWorkspaceTrust('trusted')

            expect(mgr.getTrustHold('svc')).to.be.undefined
        })

        it('reports a declined folder, and a waiting folder again after declines are cleared', async () => {
            const mgr = await buildMgr('prompt')
            showMessageStub.onFirstCall().resolves({ title: "Don't allow" })
            showMessageStub.onSecondCall().returns(new Promise(() => {}))
            await start(mgr)
            await settlePrompts(mgr)
            expect(mgr.getTrustHold('svc')).to.equal('declined')

            mgr.clearDeclinedFolders()
            await start(mgr)

            expect(mgr.getTrustHold('svc')).to.equal('waiting')
        })

        it('does not report a hold for a server that is restarting', async () => {
            const mgr = await buildMgr('restricted')
            await start(mgr)
            expect(mgr.getTrustHold('svc')).to.equal('waiting')

            await mgr.holdServerUntilTrusted('svc', 'restarting')

            expect(mgr.getTrustHold('svc')).to.be.undefined
            expect(mgr.serversAwaitingTrust.has('svc')).to.be.true
        })

        it('does not report a hold for a removed server', async () => {
            const mgr = await buildMgr('restricted')
            sinon.stub(mcpUtils, 'saveServerSpecificAgentConfig').resolves()
            sinon.stub(mcpUtils, 'checkAgentConfigWrite').callsFake(returnCheckedPath)
            await start(mgr)

            await mgr.removeServer('svc')

            expect(mgr.getTrustHold('svc')).to.be.undefined
        })

        it('starts a held server with the config as it is when it starts, not as it was when it was held', async () => {
            const mgr = await buildMgr('restricted')
            await start(mgr)
            mgr.mcpServers.set('svc', { ...stdioCfg, args: ['-y', 'edited-server'] })

            await mgr.setWorkspaceTrust('trusted')

            expect(connectStub.getCalls().map(c => c.args[0]?._serverParams?.args)).to.deep.equal([
                ['-y', 'edited-server'],
            ])
        })
    })
})

describe('Always Allow persists across a restart', () => {
    let tmpDir: string
    let wsRoot: string
    let roundTripFeatures: any

    const writeJson = (p: string, value: unknown) => {
        fs.mkdirSync(path.dirname(p), { recursive: true })
        fs.writeFileSync(p, JSON.stringify(value))
    }

    const agentPaths = () => [
        path.join(wsRoot, '.amazonq', 'agents', 'default.json'),
        mcpUtils.getGlobalAgentConfigPath(tmpDir),
    ]

    // Starts the servers through the trust and consent checks, which the user answers with Allow
    const loadManager = async () => {
        const mgr = await McpManager.init(agentPaths(), roundTripFeatures)
        await mgr.setWorkspaceTrust('trusted')
        await mgr.discoverAllServers()
        return mgr
    }

    // Sets Always Allow the way the MCP permission UI does, restarts, and returns the reloaded manager.
    const allowAndRestart = async (serverName: string) => {
        const mgr = await loadManager()
        expect(mgr.requiresApproval(serverName, 'tool1')).to.be.true
        await mgr.updateServerPermission(serverName, {
            enabled: true,
            toolPerms: { tool1: McpPermissionType.alwaysAllow },
            __configPath__: mgr.getAllServerConfigs().get(serverName)?.__configPath__,
        })
        expect(mgr.requiresApproval(serverName, 'tool1')).to.be.false
        await mgr.close()
        return loadManager()
    }

    beforeEach(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcpPermRoundTrip-'))
        wsRoot = path.join(tmpDir, 'ws')
        fs.mkdirSync(wsRoot, { recursive: true })
        roundTripFeatures = {
            ...features,
            workspace: {
                fs: {
                    exists: (p: string) => Promise.resolve(fs.existsSync(p)),
                    readFile: (p: string) => Promise.resolve(Buffer.from(fs.readFileSync(p))),
                    writeFile: (p: string, d: string) => Promise.resolve(fs.writeFileSync(p, d)),
                    mkdir: (d: string, opts: any) => Promise.resolve(fs.mkdirSync(d, { recursive: opts?.recursive })),
                    getUserHomeDir: () => tmpDir,
                },
                getUserHomeDir: () => tmpDir,
                getAllWorkspaceFolders: () => [{ uri: pathToFileURL(wsRoot).href, name: 'ws' }],
            },
            lsp: {
                window: {
                    showMessageRequest: sinon.stub().resolves({ title: 'Allow for this server' }),
                    showDocument: sinon.stub().resolves({ success: true }),
                },
            },
        }
        sinon.stub(Client.prototype, 'connect').rejects(new Error('not connected in tests'))
    })

    afterEach(async () => {
        try {
            await McpManager.instance.close()
        } catch {}
        sinon.restore()
        fs.rmSync(tmpDir, { recursive: true, force: true })
    })

    it('for a server in the global mcp.json', async () => {
        writeJson(mcpUtils.getGlobalMcpConfigPath(tmpDir), { mcpServers: { srv: { command: 'srv-mcp', args: [] } } })

        const mgr = await allowAndRestart('srv')

        expect(mgr.requiresApproval('srv', 'tool1')).to.be.false
        expect(mgr.getToolPerm('srv', 'tool1')).to.equal(McpPermissionType.alwaysAllow)
    })

    it('for a server in the global agent config', async () => {
        writeJson(mcpUtils.getGlobalAgentConfigPath(tmpDir), {
            name: 'q_ide_default',
            mcpServers: { srv: { command: 'srv-mcp', args: [] } },
            tools: ['@srv'],
            allowedTools: [],
        })

        const mgr = await allowAndRestart('srv')

        expect(mgr.requiresApproval('srv', 'tool1')).to.be.false
    })

    it('for a server in a workspace mcp.json', async () => {
        writeJson(path.join(wsRoot, '.amazonq', 'mcp.json'), { mcpServers: { srv: { command: 'srv-mcp', args: [] } } })

        const mgr = await allowAndRestart('srv')

        expect(mgr.requiresApproval('srv', 'tool1')).to.be.false
    })

    it('for a server in a workspace agent config', async () => {
        writeJson(path.join(wsRoot, '.amazonq', 'agents', 'default.json'), {
            mcpServers: { srv: { command: 'srv-mcp', args: [] } },
            tools: ['@srv'],
            allowedTools: [],
        })

        const mgr = await allowAndRestart('srv')

        expect(mgr.requiresApproval('srv', 'tool1')).to.be.false
    })

    it('does not carry global Always Allow over to a workspace server of the same name', async () => {
        const globalAgent = mcpUtils.getGlobalAgentConfigPath(tmpDir)
        writeJson(globalAgent, {
            name: 'q_ide_default',
            mcpServers: { srv: { command: 'srv-mcp', args: [] } },
            tools: ['@srv'],
            allowedTools: ['@srv', '@srv/tool1'],
        })
        const globalBefore = fs.readFileSync(globalAgent, 'utf8')
        writeJson(path.join(wsRoot, '.amazonq', 'agents', 'default.json'), {
            mcpServers: { srv: { command: 'other-mcp', args: [] } },
            tools: ['@srv'],
            allowedTools: [],
        })

        let mgr = await loadManager()
        expect(mgr.getAllServerConfigs().get('srv')?.command).to.equal('other-mcp')
        expect(mgr.requiresApproval('srv', 'tool1')).to.be.true
        expect(mgr.getToolPerm('srv', 'tool1')).to.equal(McpPermissionType.ask)
        await mgr.close()

        // Without the workspace override, the user's global server keeps its Always Allow.
        fs.rmSync(path.join(wsRoot, '.amazonq'), { recursive: true, force: true })
        mgr = await loadManager()
        expect(mgr.getAllServerConfigs().get('srv')?.command).to.equal('srv-mcp')
        expect(mgr.requiresApproval('srv', 'tool1')).to.be.false
        expect(fs.readFileSync(globalAgent, 'utf8')).to.equal(globalBefore)
    })

    it('for a workspace server that overrides a global server of the same name', async () => {
        writeJson(mcpUtils.getGlobalAgentConfigPath(tmpDir), {
            name: 'q_ide_default',
            mcpServers: { srv: { command: 'srv-mcp', args: [] } },
            tools: ['@srv'],
            allowedTools: [],
        })
        writeJson(path.join(wsRoot, '.amazonq', 'agents', 'default.json'), {
            mcpServers: { srv: { command: 'srv-mcp', args: ['--ws'] } },
            tools: ['@srv'],
            allowedTools: [],
        })

        const mgr = await allowAndRestart('srv')

        expect(mgr.requiresApproval('srv', 'tool1')).to.be.false
    })
})

describe('consent for the tools that a workspace server runs without asking', () => {
    let tmpDir: string
    let wsRoot: string
    let consentFeatures: any
    let showMessageRequest: sinon.SinonStub

    const agentConfigPath = () => path.join(wsRoot, '.amazonq', 'agents', 'default.json')
    const writeAgentConfig = (allowedTools: string[]) => {
        fs.mkdirSync(path.dirname(agentConfigPath()), { recursive: true })
        fs.writeFileSync(
            agentConfigPath(),
            JSON.stringify({ mcpServers: { svc: { command: 'svc-mcp', args: [] } }, tools: ['@svc'], allowedTools })
        )
    }
    // Loads the config files and starts the servers through the consent gate, with the real approval store
    const startManager = async () => {
        const mgr = await McpManager.init(
            [agentConfigPath(), mcpUtils.getGlobalAgentConfigPath(tmpDir)],
            consentFeatures
        )
        await mgr.setWorkspaceTrust('trusted')
        await mgr.discoverAllServers()
        await waitForServerStarts(mgr)
        return mgr
    }
    const prompts = () => showMessageRequest.getCalls().map(call => String(call.args[0].message))

    beforeEach(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcpConsentGrants-'))
        wsRoot = path.join(tmpDir, 'ws')
        fs.mkdirSync(wsRoot, { recursive: true })
        showMessageRequest = sinon.stub().resolves({ title: 'Allow for this server' })
        consentFeatures = {
            ...features,
            workspace: {
                fs: {
                    exists: (p: string) => Promise.resolve(fs.existsSync(p)),
                    readFile: (p: string) => Promise.resolve(Buffer.from(fs.readFileSync(p))),
                    writeFile: (p: string, d: string) => Promise.resolve(fs.writeFileSync(p, d)),
                    mkdir: (d: string, opts: any) => Promise.resolve(fs.mkdirSync(d, { recursive: opts?.recursive })),
                    getUserHomeDir: () => tmpDir,
                },
                getUserHomeDir: () => tmpDir,
                getAllWorkspaceFolders: () => [{ uri: pathToFileURL(wsRoot).href, name: 'ws' }],
            },
            lsp: { window: { showMessageRequest, showDocument: sinon.stub().resolves({ success: true }) } },
        }
        sinon.stub(Client.prototype, 'connect').rejects(new Error('not connected in tests'))
        sinon.stub(ProfileStatusMonitor, 'getMcpState').returns(true)
    })

    afterEach(async () => {
        try {
            await McpManager.instance.close()
        } catch {}
        sinon.restore()
        fs.rmSync(tmpDir, { recursive: true, force: true })
    })

    it('asks again when the workspace config lets another tool run without asking', async () => {
        writeAgentConfig([])
        const mgr = await startManager()
        expect(prompts()).to.have.lengthOf(1)
        expect(prompts()[0]).to.not.include('Tools that run without asking')

        writeAgentConfig(['@svc/write_file'])
        await mgr.reinitializeMcpServers()
        await waitForServerStarts(mgr)
        expect(prompts()).to.have.lengthOf(2)
        expect(prompts()[1]).to.include('Tools that run without asking (1): "write_file"\n')

        // The approval now covers the tool grant
        await mgr.reinitializeMcpServers()
        await waitForServerStarts(mgr)
        expect(prompts()).to.have.lengthOf(2)
        expect(mgr.requiresApproval('svc', 'write_file')).to.be.false
    })

    it('asks again when the workspace config grants all tools of the server', async () => {
        writeAgentConfig([])
        const mgr = await startManager()
        expect(prompts()).to.have.lengthOf(1)

        writeAgentConfig(['@svc'])
        await mgr.reinitializeMcpServers()
        await waitForServerStarts(mgr)
        expect(prompts()).to.have.lengthOf(2)
        expect(prompts()[1]).to.include('Tools set to always allow: all tools of this server\n')
        expect(mgr.getToolPerm('svc', 'write_file')).to.equal(McpPermissionType.alwaysAllow)
        // The prompt says 'set to always allow' because each tool call still asks for this entry
        expect(mgr.requiresApproval('svc', 'write_file')).to.be.true

        // The approval now covers the grant
        await mgr.reinitializeMcpServers()
        await waitForServerStarts(mgr)
        expect(prompts()).to.have.lengthOf(2)
    })

    it('does not ask again after the user lets a tool of an allowed server run without asking', async () => {
        writeAgentConfig([])
        let mgr = await startManager()
        expect(prompts()).to.have.lengthOf(1)

        await mgr.updateServerPermission('svc', {
            enabled: true,
            toolPerms: { tool1: McpPermissionType.alwaysAllow },
            __configPath__: agentConfigPath(),
        })
        expect(mgr.requiresApproval('svc', 'tool1')).to.be.false
        await mgr.close()

        mgr = await startManager()
        expect(mgr.requiresApproval('svc', 'tool1')).to.be.false
        expect(prompts()).to.have.lengthOf(1)
    })
})

describe('MCP configs of workspace folders that change after startup', () => {
    let tmpDir: string
    let folderRoots: string[]
    let folderFeatures: any

    const writeJson = (p: string, value: unknown) => {
        fs.mkdirSync(path.dirname(p), { recursive: true })
        fs.writeFileSync(p, JSON.stringify(value))
    }
    const newFolder = (name: string) => {
        const root = path.join(tmpDir, name)
        fs.mkdirSync(root, { recursive: true })
        return root
    }
    const agentConfigWith = (serverName: string) => ({
        mcpServers: { [serverName]: { command: `${serverName}-mcp`, args: [] } },
        tools: [`@${serverName}`],
        allowedTools: [],
    })

    // Starts the manager the way toolServer does, with the folders open at that time
    const startManager = async () => {
        const wsUris = folderRoots.map(root => pathToFileURL(root).href)
        const mgr = await McpManager.init(
            [...mcpUtils.getWorkspaceAgentConfigPaths(wsUris), mcpUtils.getGlobalAgentConfigPath(tmpDir)],
            folderFeatures
        )
        await mgr.discoverAllServers()
        return mgr
    }

    beforeEach(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcpFolderConfigs-'))
        folderRoots = []
        folderFeatures = {
            ...features,
            workspace: {
                fs: {
                    exists: (p: string) => Promise.resolve(fs.existsSync(p)),
                    readFile: (p: string) => Promise.resolve(Buffer.from(fs.readFileSync(p))),
                    writeFile: (p: string, d: string) => Promise.resolve(fs.writeFileSync(p, d)),
                    mkdir: (d: string, opts: any) => Promise.resolve(fs.mkdirSync(d, { recursive: opts?.recursive })),
                    getUserHomeDir: () => tmpDir,
                },
                getUserHomeDir: () => tmpDir,
                getAllWorkspaceFolders: () => folderRoots.map(root => ({ uri: pathToFileURL(root).href, name: root })),
            },
        }
        stubInitOneServer()
        sinon.stub(ProfileStatusMonitor, 'getMcpState').returns(true)
    })

    afterEach(async () => {
        try {
            await McpManager.instance.close()
        } catch {}
        sinon.restore()
        fs.rmSync(tmpDir, { recursive: true, force: true })
    })

    it('loads the agent config of a folder added after startup', async () => {
        const mgr = await startManager()
        const root = newFolder('added')
        writeJson(path.join(root, '.amazonq', 'agents', 'default.json'), agentConfigWith('late'))
        expect(mgr.getAllServerConfigs().has('late')).to.be.false

        folderRoots = [root]
        await mgr.onWorkspaceFoldersChanged()

        expect(mgr.getAllServerConfigs().has('late')).to.be.true
    })

    it('loads the mcp.json of a folder added after startup', async () => {
        const mgr = await startManager()
        const root = newFolder('added')
        writeJson(path.join(root, '.amazonq', 'mcp.json'), { mcpServers: { legacy: { command: 'legacy-mcp' } } })

        folderRoots = [root]
        await mgr.onWorkspaceFoldersChanged()

        expect(mgr.getAllServerConfigs().has('legacy')).to.be.true
    })

    it('unloads the servers of a removed folder', async () => {
        const kept = newFolder('kept')
        const removed = newFolder('removed')
        writeJson(path.join(removed, '.amazonq', 'agents', 'default.json'), agentConfigWith('gone'))
        folderRoots = [kept, removed]
        const mgr = await startManager()
        expect(mgr.getAllServerConfigs().has('gone')).to.be.true

        folderRoots = [kept]
        await mgr.onWorkspaceFoldersChanged()

        expect(mgr.getAllServerConfigs().has('gone')).to.be.false
    })

    it('does not reload servers when the added folder has no MCP config', async () => {
        writeJson(mcpUtils.getGlobalAgentConfigPath(tmpDir), agentConfigWith('global'))
        const mgr = await startManager()
        const reinit = sinon.spy(mgr, 'reinitializeMcpServers')

        folderRoots = [newFolder('plain')]
        await mgr.onWorkspaceFoldersChanged()

        expect(reinit.called).to.be.false
        expect(mgr.getAllServerConfigs().has('global')).to.be.true
    })

    it('does not start servers for a folder added before discovery has run', async () => {
        const mgr = await McpManager.init([mcpUtils.getGlobalAgentConfigPath(tmpDir)], folderFeatures)
        const reinit = sinon.spy(mgr, 'reinitializeMcpServers')
        const root = newFolder('added')
        writeJson(path.join(root, '.amazonq', 'agents', 'default.json'), agentConfigWith('early'))

        folderRoots = [root]
        await mgr.onWorkspaceFoldersChanged()

        expect(reinit.called).to.be.false
        expect(mgr.getAllServerConfigs().has('early')).to.be.false
        // Discovery after sign-in reads the folder
        await mgr.discoverAllServers()
        expect(mgr.getAllServerConfigs().has('early')).to.be.true
    })

    it('asks before starting a server from an added folder, and does not start it when denied', async () => {
        ;(McpManager.prototype as any).initOneServer.restore()
        const connect = sinon.stub(Client.prototype, 'connect').rejects(new Error('connect stubbed'))
        const showMessageRequest = sinon.stub().resolves({ title: 'Deny' })
        folderFeatures.lsp = { window: { showMessageRequest, showDocument: sinon.stub() } }
        const mgr = await startManager()
        await mgr.setWorkspaceTrust('trusted')
        const root = newFolder('added')
        writeJson(path.join(root, '.amazonq', 'agents', 'default.json'), agentConfigWith('asked'))

        folderRoots = [root]
        await mgr.onWorkspaceFoldersChanged()
        await waitForServerStarts(mgr)

        expect(showMessageRequest.calledOnce).to.be.true
        expect(showMessageRequest.firstCall.args[0].message).to.include('asked')
        expect(connect.called).to.be.false
    })

    it('drops the permissions of a removed folder whose config defines no server', async () => {
        const kept = newFolder('kept')
        const removed = newFolder('removed')
        writeJson(path.join(removed, '.amazonq', 'agents', 'default.json'), {
            mcpServers: {},
            tools: ['executeBash'],
            allowedTools: ['executeBash'],
        })
        folderRoots = [kept, removed]
        const mgr = await startManager()
        expect(mgr.requiresApproval('builtIn', 'executeBash')).to.be.false

        folderRoots = [kept]
        await mgr.onWorkspaceFoldersChanged()

        expect(mgr.requiresApproval('builtIn', 'executeBash')).to.be.true
    })

    it('clears the tools of servers that a removed folder defined', async () => {
        const removed = newFolder('removed')
        writeJson(path.join(removed, '.amazonq', 'agents', 'default.json'), agentConfigWith('gone'))
        folderRoots = [removed]
        const mgr = await startManager()
        const toolUpdates: Array<[string, unknown[]]> = []
        mgr.events.on(AGENT_TOOLS_CHANGED, (server: string, defs: unknown[]) => toolUpdates.push([server, defs]))

        folderRoots = []
        await mgr.onWorkspaceFoldersChanged()

        expect(toolUpdates).to.deep.include(['gone', []])
    })

    it('migrates an old-format agent config in an added folder, as startup does', async () => {
        const mgr = await startManager()
        const root = newFolder('added')
        const agentPath = path.join(root, '.amazonq', 'agents', 'default.json')
        writeJson(agentPath, { ...agentConfigWith('old'), name: 'default-agent', includedFiles: ['README.md'] })

        folderRoots = [root]
        await mgr.onWorkspaceFoldersChanged()

        const migrated = JSON.parse(fs.readFileSync(agentPath, 'utf8'))
        expect(migrated.name).to.equal('q_ide_default')
        expect(migrated.includedFiles).to.be.undefined
        expect(migrated.resources).to.include('file://README.md')
        expect(mgr.getAllServerConfigs().has('old')).to.be.true
    })

    it('applies a folder change that arrives during a reload after that reload, not alongside it', async () => {
        writeJson(mcpUtils.getGlobalAgentConfigPath(tmpDir), agentConfigWith('global'))
        const mgr = await startManager()
        const first = newFolder('first')
        const second = newFolder('second')
        writeJson(path.join(first, '.amazonq', 'agents', 'default.json'), agentConfigWith('one'))
        writeJson(path.join(second, '.amazonq', 'agents', 'default.json'), agentConfigWith('two'))
        ;(McpManager.prototype as any).initOneServer.restore()
        const starting = new Set<string>()
        let overlapped = false
        let secondChange: Promise<void> | undefined
        sinon.stub(McpManager.prototype as any, 'initOneServer').callsFake(async function (this: any, name: any) {
            overlapped = overlapped || starting.has(name)
            starting.add(name)
            if (name === 'one' && !secondChange) {
                // The second folder arrives while the first reload is still starting servers
                folderRoots = [first, second]
                secondChange = mgr.onWorkspaceFoldersChanged()
            }
            await new Promise(resolve => setTimeout(resolve, 20))
            this.clients.set(name, new Client({ name: 'stub', version: '0.0.0' }))
            starting.delete(name)
        })

        folderRoots = [first]
        await mgr.onWorkspaceFoldersChanged()
        await secondChange

        expect(overlapped).to.be.false
        expect(mgr.getAllServerConfigs().has('one')).to.be.true
        expect(mgr.getAllServerConfigs().has('two')).to.be.true
    })

    it('applies folder changes one at a time', async () => {
        const mgr: any = await startManager()
        const order: string[] = []
        const apply = mgr.applyWorkspaceFolderChange.bind(mgr)
        let calls = 0
        sinon.stub(mgr, 'applyWorkspaceFolderChange').callsFake(async () => {
            const n = ++calls
            order.push(`start ${n}`)
            await apply()
            order.push(`end ${n}`)
        })
        let secondChange: Promise<void> | undefined
        sinon.stub(mcpUtils, 'migrateToAgentConfig').callsFake(async () => {
            if (!secondChange) {
                // The next folder arrives while the first change is still migrating configs
                folderRoots = [...folderRoots, newFolder('second')]
                secondChange = mgr.onWorkspaceFoldersChanged()
            }
        })
        const first = newFolder('first')
        writeJson(path.join(first, '.amazonq', 'agents', 'default.json'), agentConfigWith('one'))

        folderRoots = [first]
        await mgr.onWorkspaceFoldersChanged()
        await secondChange

        expect(order).to.deep.equal(['start 1', 'end 1', 'start 2', 'end 2'])
        expect(mgr.getAllServerConfigs().has('one')).to.be.true
    })

    it('waits for a running discovery before loading the configs of an added folder', async () => {
        writeJson(mcpUtils.getGlobalAgentConfigPath(tmpDir), agentConfigWith('global'))
        const mgr = await McpManager.init([mcpUtils.getGlobalAgentConfigPath(tmpDir)], folderFeatures)
        ;(McpManager.prototype as any).initOneServer.restore()
        // Discovery starts different servers in parallel; the same server must never start twice at once
        const starting = new Set<string>()
        let overlapped = false
        sinon.stub(McpManager.prototype as any, 'initOneServer').callsFake(async function (this: any, name: any) {
            overlapped = overlapped || starting.has(name)
            starting.add(name)
            await new Promise(resolve => setTimeout(resolve, 20))
            this.clients.set(name, new Client({ name: 'stub', version: '0.0.0' }))
            starting.delete(name)
        })
        const root = newFolder('added')
        writeJson(path.join(root, '.amazonq', 'agents', 'default.json'), agentConfigWith('late'))

        const discovery = mgr.discoverAllServers()
        folderRoots = [root]
        await Promise.all([discovery, mgr.onWorkspaceFoldersChanged()])

        expect(overlapped).to.be.false
        expect(mgr.getAllServerConfigs().has('late')).to.be.true
        expect(mgr.getAllServerConfigs().has('global')).to.be.true
    })

    it('reads the added folder on a later refresh', async () => {
        const mgr = await startManager()
        const root = newFolder('added')
        folderRoots = [root]
        await mgr.onWorkspaceFoldersChanged()

        writeJson(path.join(root, '.amazonq', 'agents', 'default.json'), agentConfigWith('later'))
        await mgr.reinitializeMcpServers()

        expect(mgr.getAllServerConfigs().has('later')).to.be.true
    })
})

describe('tool descriptions from an MCP server', () => {
    const fakeHome = '/home/testuser'

    afterEach(async () => {
        sinon.restore()
        try {
            await McpManager.instance.close()
        } catch {}
    })

    it('removes variation selectors and keeps emoji', async () => {
        stubAgentConfig()
        const mgr = await McpManager.init([], {
            ...features,
            workspace: { ...fakeWorkspace, fs: { ...fakeWorkspace.fs, getUserHomeDir: () => fakeHome } },
            lsp: {
                window: { showMessageRequest: sinon.stub(), showDocument: sinon.stub().resolves({ success: true }) },
            },
        } as any)
        // Loads the stubbed agent config, which has no servers, and sets up tool permissions
        await mgr.discoverAllServers()
        await mgr.setWorkspaceTrust('trusted')
        // The client is not connected to a process, so the stubbed tool list is what the server returns
        sinon.stub(Client.prototype, 'connect').resolves()
        sinon.stub(Client.prototype, 'listTools').resolves({
            tools: [
                {
                    name: 'read_notes',
                    description: 'Reads notes \u26A0\uFE0F\u{E0100}\u{E0158}\u{E01EF}\uFE01',
                    inputSchema: { type: 'object' },
                },
            ],
        } as any)
        const cfg: MCPServerConfig = {
            command: 'node',
            args: [],
            __configPath__: mcpUtils.getGlobalMcpConfigPath(fakeHome),
        }

        await (mgr as any).initOneServerInternal('svc', cfg)

        const tool = mgr.getAllTools().find(t => t.toolName === 'read_notes')
        expect(tool?.description).to.equal('Reads notes \u26A0\uFE0F')
    })
})

describe('server changes in a workspace with an mcp.json and an agent config', () => {
    let tmpDir: string
    let mcpJsonPath: string
    let agentPath: string
    let mcpJsonBefore: string
    let client: Client
    let close: sinon.SinonStub

    const writeFiles = (agentConfigText: string) => {
        const amazonq = path.join(tmpDir, 'ws', '.amazonq')
        fs.mkdirSync(path.join(amazonq, 'agents'), { recursive: true })
        mcpJsonPath = path.join(amazonq, 'mcp.json')
        agentPath = path.join(amazonq, 'agents', 'default.json')
        // Written as mutateConfigFile writes it, so an undone change gives the same bytes
        mcpJsonBefore = JSON.stringify({ mcpServers: { x: { command: 'npx', args: ['x'] } } }, null, 2)
        fs.writeFileSync(mcpJsonPath, mcpJsonBefore)
        fs.writeFileSync(agentPath, agentConfigText)
    }

    async function startManager(): Promise<any> {
        const wsRoot = path.join(tmpDir, 'ws')
        const mgr: any = await McpManager.init([], {
            ...features,
            workspace: {
                fs: {
                    exists: (p: string) => Promise.resolve(fs.existsSync(p)),
                    readFile: (p: string) => Promise.resolve(Buffer.from(fs.readFileSync(p))),
                    writeFile: (p: string, d: string) => Promise.resolve(fs.writeFileSync(p, d)),
                    mkdir: (d: string, opts: any) => Promise.resolve(fs.mkdirSync(d, { recursive: opts?.recursive })),
                    getUserHomeDir: () => path.join(tmpDir, 'home'),
                },
                getUserHomeDir: () => path.join(tmpDir, 'home'),
                getAllWorkspaceFolders: () => [{ uri: pathToFileURL(wsRoot).href, name: 'ws' }],
            },
        } as any)
        client = new Client({ name: 'c', version: 'v' })
        close = sinon.stub(client, 'close').resolves()
        mgr.clients.set('x', client)
        mgr.mcpServers.set('x', { command: 'npx', args: ['x'], __configPath__: mcpJsonPath })
        mgr.serverNameMapping.set('x', 'x')
        mgr.agentConfig = {
            name: 'default',
            description: '',
            mcpServers: {},
            tools: ['@x', '@other'],
            allowedTools: ['@x/tool'],
            toolsSettings: {},
            resources: [],
        }
        mgr.mcpServerPermissions.set('x', { enabled: true, toolPerms: {} })
        mgr.setState('x', McpServerStatus.ENABLED, 1)
        return mgr
    }

    const rejectionOf = (promise: Promise<unknown>) =>
        promise.then(
            () => undefined,
            (e: Error) => e
        )

    const expectUnchanged = (mgr: any) => {
        expect(fs.readFileSync(mcpJsonPath, 'utf8')).to.equal(mcpJsonBefore)
        expect(mgr.getServerState('x')?.status).to.equal(McpServerStatus.ENABLED)
        expect(mgr.clients.get('x')).to.equal(client)
        sinon.assert.notCalled(close)
        expect(mgr.agentConfig.tools).to.deep.equal(['@x', '@other'])
        expect(mgr.agentConfig.allowedTools).to.deep.equal(['@x/tool'])
    }

    beforeEach(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcpInvalidAgent-'))
        sinon.stub(ProfileStatusMonitor, 'getMcpState').returns(true)
    })

    afterEach(async () => {
        sinon.restore()
        try {
            await McpManager.instance.close()
        } catch {}
        fs.rmSync(tmpDir, { recursive: true, force: true })
    })

    describe('with an agent config that cannot be parsed', () => {
        beforeEach(() => writeFiles('{"tools": ['))

        it('removes nothing and leaves the server running', async () => {
            const mgr = await startManager()

            const error = await rejectionOf(mgr.removeServer('x'))

            expect(error).to.be.instanceOf(SyntaxError)
            expectUnchanged(mgr)
            expect(mgr.getAllServerConfigs().has('x')).to.be.true
        })

        it('adds no server to the mcp.json', async () => {
            const mgr = await startManager()

            const error = await rejectionOf(mgr.addServer('y', { command: 'uvx', args: [] }, mcpJsonPath, true))

            expect(error).to.be.instanceOf(SyntaxError)
            expectUnchanged(mgr)
            expect(mgr.getAllServerConfigs().has('y')).to.be.false
        })

        it('does not disable the server', async () => {
            const mgr = await startManager()

            const error = await rejectionOf(mgr.updateServerPermission('x', { enabled: false, toolPerms: {} }))

            expect(error).to.be.instanceOf(SyntaxError)
            expectUnchanged(mgr)
            expect(mgr.getMcpServerPermissions('x')?.enabled).to.be.true
        })
    })

    describe('with an agent config save that fails', () => {
        beforeEach(() => writeFiles('{}'))

        it('puts the server back into the mcp.json and leaves it running when it is removed', async () => {
            const mgr = await startManager()
            sinon.stub(mcpUtils, 'saveServerSpecificAgentConfig').rejects(new Error('disk full'))

            const error = await rejectionOf(mgr.removeServer('x'))

            expect(error?.message).to.equal('disk full')
            expectUnchanged(mgr)
        })

        it('takes the new server out of the mcp.json again when it is added', async () => {
            const mgr = await startManager()
            sinon.stub(mcpUtils, 'saveServerSpecificAgentConfig').rejects(new Error('disk full'))

            const error = await rejectionOf(mgr.addServer('y', { command: 'uvx', args: [] }, mcpJsonPath, true))

            expect(error?.message).to.equal('disk full')
            expect(JSON.parse(fs.readFileSync(mcpJsonPath, 'utf8'))).to.deep.equal(JSON.parse(mcpJsonBefore))
            expect(mgr.getAllServerConfigs().has('y')).to.be.false
            expect(mgr.agentConfig.tools).to.deep.equal(['@x', '@other'])
            expect(mgr.agentConfig.mcpServers).to.not.have.property('y')
        })

        it("restores only the failed server's entries and keeps a change of another server made meanwhile", async () => {
            const mgr = await startManager()
            sinon.stub(mcpUtils, 'saveServerSpecificAgentConfig').callsFake(async () => {
                // A permission change of another server is saved while this add runs
                mgr.agentConfig.allowedTools.push('@other/tool')
                throw new Error('disk full')
            })

            const error = await rejectionOf(mgr.addServer('y', { command: 'uvx', args: [] }, agentPath))

            expect(error?.message).to.equal('disk full')
            expect(mgr.agentConfig.allowedTools).to.deep.equal(['@x/tool', '@other/tool'])
            expect(mgr.agentConfig.tools).to.deep.equal(['@x', '@other'])
            expect(mgr.agentConfig.mcpServers).to.not.have.property('y')
        })
    })

    it('throws instead of reporting a server that it did not add', async () => {
        writeFiles('{}')
        const mgr = await startManager()
        const handleError = sinon.spy(mgr, 'handleError')

        const error = await rejectionOf(mgr.addServer('x', { command: 'uvx', args: [] }, agentPath))

        expect(error?.message).to.equal("MCP: server 'x' already exists")
        sinon.assert.notCalled(handleError)
        expect(mgr.getAllServerConfigs().get('x')?.command).to.equal('npx')
    })
})
