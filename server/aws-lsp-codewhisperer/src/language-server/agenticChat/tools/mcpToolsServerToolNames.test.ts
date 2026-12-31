/*!
 * Copyright Amazon.com, Inc. or its affiliates.
 * All Rights Reserved. SPDX-License-Identifier: Apache-2.0
 */

import { expect } from 'chai'
import * as sinon from 'sinon'
import { EventEmitter } from 'events'
import { TestFeatures } from '@aws/language-server-runtimes/testing'
import { McpToolsServer } from './toolServer'
import { AGENT_TOOLS_CHANGED, McpManager } from './mcp/mcpManager'
import { McpToolDefinition } from './mcp/mcpTypes'
import * as mcpUtils from './mcp/mcpUtils'
import { ProfileStatusMonitor } from './mcp/profileStatusMonitor'
import { AmazonQTokenServiceManager } from '../../../shared/amazonQServiceManager/AmazonQTokenServiceManager'

type OriginalNames = { serverName: string; toolName: string }

describe('McpToolsServer tool names', () => {
    let features: TestFeatures
    let events: EventEmitter
    let mapping: Map<string, OriginalNames>
    let handlers: Map<string, (input: any) => Promise<any>>
    let callTool: sinon.SinonStub

    const searchTool = (serverName: string): McpToolDefinition => ({
        serverName,
        toolName: 'search',
        description: `search on ${serverName}`,
        inputSchema: { type: 'object', properties: {} },
    })

    // Sends a server's tool list the way McpManager does after the server starts, restarts or stops
    const toolsChanged = (server: string, defs: McpToolDefinition[]) => events.emit(AGENT_TOOLS_CHANGED, server, defs)

    // The server whose tool runs when the agent runs `name`
    async function serverThatRuns(name: string): Promise<string> {
        callTool.resetHistory()
        await handlers.get(name)!({})
        return callTool.firstCall.args[0]
    }

    async function startWith(defs: McpToolDefinition[]) {
        features.setClientParams({
            initializationOptions: { aws: { awsClientCapabilities: { q: { mcp: true } } } },
        } as any)
        McpToolsServer(features as any)
        await features.lsp.onInitialized.args[0][0]({})
        expect(handlers.size, 'tools registered at start').to.equal(defs.length)
    }

    let enabledAtStart: McpToolDefinition[]
    // The profile monitor the server started, whose callback runs when an admin turns MCP off
    let monitor: { onMcpDisabled: () => void } | undefined

    beforeEach(() => {
        features = new TestFeatures()
        events = new EventEmitter()
        mapping = new Map()
        handlers = new Map()
        callTool = sinon.stub().resolves({ content: [] })
        enabledAtStart = [searchTool('alpha'), searchTool('beta')]

        features.agent = {
            addTool: (spec: { name: string }, handler: (input: any) => Promise<any>) => {
                handlers.set(spec.name, handler)
            },
            removeTool: (name: string) => {
                handlers.delete(name)
            },
            getBuiltInToolNames: () => ['fsRead', 'fsWrite', 'executeBash'],
            getBuiltInWriteToolNames: () => ['fsWrite', 'executeBash'],
            getTools: () => [...handlers.keys()].map(name => ({ name })),
        } as any
        const workspace = features.workspace as any
        workspace.getAllWorkspaceFolders = () => []
        workspace.fs.getUserHomeDir = () => '/home/user'
        workspace.fs.exists = async () => false

        sinon.stub(mcpUtils, 'migrateToAgentConfig').resolves()
        sinon.stub(McpManager, 'init').resolves({} as any)
        sinon.stub(McpManager, 'isInitialized').returns(true)
        sinon.stub(McpManager, 'instance').get(() => ({
            events,
            callTool,
            setWorkspaceTrust: sinon.stub().resolves(),
            onWorkspaceFoldersChanged: sinon.stub().resolves(),
            getConfigLoadErrors: () => undefined,
            configLoadErrors: new Map(),
            discoverAllServers: sinon.stub().resolves(),
            getAllTools: () => enabledAtStart,
            getEnabledTools: () => enabledAtStart,
            emitMcpConfigMetrics: () => {},
            getOriginalToolNames: (name: string) => mapping.get(name),
            getToolNameMapping: () => new Map(mapping),
            setToolNameMapping: (m: Map<string, OriginalNames>) => {
                mapping = new Map(m)
            },
            clearToolNameMapping: () => mapping.clear(),
            close: sinon.stub().resolves(),
        }))
        sinon.stub(AmazonQTokenServiceManager, 'getInstance').returns({ getState: () => 'INITIALIZED' } as any)
        sinon.stub(ProfileStatusMonitor as any, 'loadMcpStateFromDisk')
        sinon.stub(ProfileStatusMonitor, 'getMcpState').returns(true)
        sinon.stub(ProfileStatusMonitor.prototype, 'checkInitialState').resolves(true)
        monitor = undefined
        sinon.stub(ProfileStatusMonitor.prototype, 'start').callsFake(function (this: any) {
            monitor = this
        })
    })

    afterEach(() => {
        sinon.restore()
        features.dispose()
    })

    it('records the server and tool of every name it registers', async () => {
        await startWith(enabledAtStart)

        expect([...mapping.entries()]).to.deep.equal([
            ['search', { serverName: 'alpha', toolName: 'search' }],
            ['beta___search', { serverName: 'beta', toolName: 'search' }],
        ])
        expect(await serverThatRuns('search')).to.equal('alpha')
        expect(await serverThatRuns('beta___search')).to.equal('beta')
    })

    it('keeps every name tied to the server that runs it after a server restarts', async () => {
        await startWith(enabledAtStart)

        toolsChanged('alpha', [])
        toolsChanged('alpha', [searchTool('alpha')])

        expect([...handlers.keys()].sort()).to.deep.equal(['beta___search', 'search'])
        for (const name of handlers.keys()) {
            expect(mapping.get(name)?.serverName, `recorded server of ${name}`).to.equal(await serverThatRuns(name))
        }
        expect(mapping.size).to.equal(handlers.size)
    })

    it("does not take another server's name when a server registers again", async () => {
        await startWith(enabledAtStart)
        toolsChanged('alpha', [])
        toolsChanged('alpha', [searchTool('alpha')])

        toolsChanged('beta', [searchTool('beta')])

        expect(await serverThatRuns('search')).to.equal('alpha')
        expect(await serverThatRuns('beta___search')).to.equal('beta')
        expect(mapping.get('search')?.serverName).to.equal('alpha')
        expect(mapping.get('beta___search')?.serverName).to.equal('beta')
    })

    it('forgets the names of tools a server no longer offers', async () => {
        await startWith(enabledAtStart)

        toolsChanged('alpha', [])

        expect([...mapping.keys()]).to.deep.equal(['beta___search'])
        expect([...handlers.keys()]).to.deep.equal(['beta___search'])
    })

    it('does not record a name that the agent refused to register', async () => {
        const addTool = features.agent.addTool
        features.agent.addTool = ((spec: { name: string }, handler: any) => {
            if (spec.name === 'beta___search') {
                throw new Error('refused')
            }
            addTool(spec as any, handler)
        }) as any
        sinon.stub(console, 'warn')

        features.setClientParams({
            initializationOptions: { aws: { awsClientCapabilities: { q: { mcp: true } } } },
        } as any)
        McpToolsServer(features as any)
        await features.lsp.onInitialized.args[0][0]({})

        expect([...mapping.keys()]).to.deep.equal(['search'])
        expect([...handlers.keys()]).to.deep.equal(['search'])
    })

    it('gives a refused name back, so the server gets the same name when it registers again', async () => {
        let refuse = true
        const addTool = features.agent.addTool
        features.agent.addTool = ((spec: { name: string }, handler: any) => {
            if (refuse && spec.name === 'beta___search') {
                throw new Error('refused')
            }
            addTool(spec as any, handler)
        }) as any
        sinon.stub(console, 'warn')
        enabledAtStart = [searchTool('alpha'), searchTool('beta')]
        features.setClientParams({
            initializationOptions: { aws: { awsClientCapabilities: { q: { mcp: true } } } },
        } as any)
        McpToolsServer(features as any)
        await features.lsp.onInitialized.args[0][0]({})

        refuse = false
        toolsChanged('beta', [searchTool('beta')])

        expect(mapping.get('beta___search')).to.deep.equal({ serverName: 'beta', toolName: 'search' })
        expect(await serverThatRuns('beta___search')).to.equal('beta')
    })

    it('forgets every name when an admin turns MCP off', async () => {
        await startWith(enabledAtStart)
        expect(monitor, 'profile monitor started').to.not.equal(undefined)

        monitor!.onMcpDisabled()

        expect([...handlers.keys()]).to.deep.equal([])
        expect([...mapping.keys()]).to.deep.equal([])
    })

    it('gives a tool named after a built-in tool a server prefix', async () => {
        enabledAtStart = [{ ...searchTool('alpha'), toolName: 'fsRead' }]
        await startWith(enabledAtStart)

        expect([...mapping.entries()]).to.deep.equal([['alpha___fsRead', { serverName: 'alpha', toolName: 'fsRead' }]])
    })
})
