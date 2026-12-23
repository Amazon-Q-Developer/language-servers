/*!
 * Copyright Amazon.com, Inc. or its affiliates.
 * All Rights Reserved. SPDX-License-Identifier: Apache-2.0
 */

import { expect } from 'chai'
import * as sinon from 'sinon'
import { McpEventHandler } from './mcpEventHandler'
import { McpManager } from './mcpManager'
import { McpPermissionType, McpRegistryServer, MCPServerConfig, McpServerStatus } from './mcpTypes'
import { ProfileStatusMonitor } from './profileStatusMonitor'
import * as mcpConsentStore from './mcpConsentStore'
import * as mcpUtils from './mcpUtils'
import { getGlobalAgentConfigPath } from './mcpUtils'
import { TelemetryService } from '../../../../shared/telemetry/telemetryService'
import { ChokidarFileWatcher } from './chokidarFileWatcher'
import { getFolderApprovalsPath } from './mcpWorkspaceTrust'
import { MessageType } from '@aws/language-server-runtimes/protocol'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'

describe('McpEventHandler error handling', () => {
    // Mock getGlobalAgentConfigPath to return a test path
    beforeEach(() => {
        sinon.stub(mcpUtils, 'getGlobalAgentConfigPath').returns('/fake/home/.aws/amazonq/agents/default.json')
        saveAgentConfigStub = sinon.stub(mcpUtils, 'saveAgentConfig').resolves()
    })
    let eventHandler: McpEventHandler
    let features: any
    let telemetryService: TelemetryService
    let loadStub: sinon.SinonStub
    let saveAgentConfigStub: sinon.SinonStub

    beforeEach(() => {
        sinon.restore()

        // Create fake features
        features = {
            logging: {
                log: sinon.spy(),
                info: sinon.spy(),
                warn: sinon.spy(),
                error: sinon.spy(),
                debug: sinon.spy(),
            },
            workspace: {
                fs: {
                    exists: sinon.stub().resolves(false),
                    readFile: sinon.stub().resolves(Buffer.from('{}')),
                    writeFile: sinon.stub().resolves(undefined),
                    mkdir: sinon.stub().resolves(undefined),
                    getUserHomeDir: sinon.stub().returns('/fake/home'),
                },
                getAllWorkspaceFolders: sinon.stub().returns([{ uri: '/fake/workspace' }]),
            },
            chat: {
                sendChatUpdate: sinon.spy(),
            },
            agent: {
                getTools: sinon.stub().returns([]),
                getBuiltInToolNames: sinon
                    .stub()
                    .returns([
                        'fsRead',
                        'fsWrite',
                        'executeBash',
                        'listDirectory',
                        'fileSearch',
                        'codeReview',
                        'displayFindings',
                    ]),
            },
            lsp: {},
            telemetry: {
                emitMetric: sinon.spy(),
                onClientTelemetry: sinon.stub(),
            },
            credentialsProvider: {
                getConnectionMetadata: sinon.stub().returns({}),
            },
            runtime: {
                serverInfo: {},
            },
        }

        // Create mock telemetry service
        telemetryService = {
            emitUserTriggerDecision: sinon.stub(),
            emitChatInteractWithMessage: sinon.stub(),
            emitUserModificationEvent: sinon.stub(),
            emitCodeCoverageEvent: sinon.stub(),
        } as unknown as TelemetryService

        // Create the event handler
        eventHandler = new McpEventHandler(features, telemetryService)

        // Default loadAgentConfig stub will be set in each test as needed
    })

    afterEach(async () => {
        sinon.restore()
        try {
            await McpManager.instance.close()
        } catch {}
    })

    it('logs MCP form values only for fields that do not hold tokens', async () => {
        await eventHandler.onMcpServerClick({
            id: 'unhandled-action',
            title: 'docs-server',
            optionsValues: {
                name: 'docs-server',
                transport: 'http',
                command: 'npx',
                args: [
                    { arg_key: '-y' },
                    { arg_key: '@docs/server' },
                    { arg_key: '--api-key=arg-value-345' },
                    { arg_key: '--token arg-value-567' },
                    { arg_key: '' },
                ],
                url: 'https://mcp.example.com/path-key-678/mcp?token=query-value-901',
                timeout: '60',
                scope: 'global',
                env_variables: [{ env_var_name: 'API_TOKEN', env_var_value: 'env-value-123' }],
                headers: [{ key: 'Authorization', value: 'Bearer header-value-456' }],
                additional_env_variables: [{ env_var_name: 'EXTRA_TOKEN', env_var_value: 'env-value-789' }],
                additional_headers: [{ key: 'X-Api-Key', value: 'header-value-012' }],
                future_field: 'future-value-234',
            } as any,
        })

        const logged = features.logging.log
            .getCalls()
            .map((c: sinon.SinonSpyCall) => c.args[0])
            .join('\n')
        expect(logged).to.include(
            'onMcpServerClick event with params: {"id":"unhandled-action","title":"docs-server","optionsValues":{' +
                '"name":"docs-server","transport":"http","command":"npx",' +
                '"args":"-y --api-key (2 values hidden)","url":"https://mcp.example.com","timeout":"60","scope":"global",' +
                '"env_variables":["API_TOKEN"],"headers":["Authorization"],' +
                '"additional_env_variables":["EXTRA_TOKEN"],"additional_headers":["X-Api-Key"],' +
                '"future_field":"(hidden)"}}'
        )
        for (const value of [
            'env-value-123',
            'header-value-456',
            'env-value-789',
            'header-value-012',
            'arg-value-345',
            'arg-value-567',
            'path-key-678',
            'query-value-901',
            'future-value-234',
        ]) {
            expect(logged).to.not.include(value)
        }
    })

    it('logs tool permission choices', async () => {
        const params = { id: 'unhandled-action', title: 'docs-server', optionsValues: { search: 'alwaysAllow' } }
        await eventHandler.onMcpServerClick(params as any)

        const logged = features.logging.log.getCalls().map((c: sinon.SinonSpyCall) => c.args[0])
        expect(logged).to.include(`onMcpServerClick event with params: ${JSON.stringify(params)}`)
    })

    it('logs a click without form values unchanged', async () => {
        const params = { id: 'unhandled-action', title: 'docs-server' }
        await eventHandler.onMcpServerClick(params as any)

        const logged = features.logging.log.getCalls().map((c: sinon.SinonSpyCall) => c.args[0])
        expect(logged).to.include(`onMcpServerClick event with params: ${JSON.stringify(params)}`)
    })

    it('displays config load errors in the header status', async () => {
        // Create mock errors
        const mockErrors = new Map<string, string>([
            ['file1.json', 'File not found error'],
            ['serverA', 'Missing command error'],
        ])

        // Stub loadAgentConfig to return errors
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

        // Initialize McpManager with errors
        await McpManager.init([], features)

        // Stub getConfigLoadErrors to return formatted errors
        sinon
            .stub(McpManager.instance, 'getConfigLoadErrors')
            .returns('File: file1.json, Error: File not found error\n\nFile: serverA, Error: Missing command error')

        // Call onListMcpServers
        const result = await eventHandler.onListMcpServers({})

        // Verify error is displayed in header status
        expect(result.header).to.not.be.undefined
        if ('status' in result.header) {
            expect(result.header.status).to.not.be.undefined
            expect(result.header.status!.status).to.equal('error')
            expect(result.header.status!.title).to.include('File: file1.json, Error: File not found error')
            expect(result.header.status!.title).to.include('File: serverA, Error: Missing command error')
        }
    })

    it('shows each config load error in the header status as text, separated by a blank line', async () => {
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
        await McpManager.init([], features)
        // A folder path that a workspace can choose, with link syntax and HTML, and an error with a line break
        McpManager.instance.configLoadErrors.set('/w/[Open](https://example.com/x)/.amazonq/mcp.json', 'Invalid <b>')
        McpManager.instance.configLoadErrors.set('serverA', 'R&D\nsecond line')

        const result: any = await eventHandler.onListMcpServers({})

        expect(result.header.status).to.deep.equal({
            title:
                'File: /w/[Open]\\u0028https://example.com/x)/.amazonq/mcp.json, Error: Invalid &lt;b&gt;\n\n' +
                'File: serverA, Error: R&amp;D\\u000asecond line',
            icon: 'cancel-circle',
            status: 'error',
        })
    })

    it('marks servers with validation errors as FAILED', async () => {
        // Create a server config with an error
        const serverConfig = new Map([
            [
                'errorServer',
                {
                    command: '', // Invalid - missing command
                    args: [],
                    env: {},
                    disabled: false,
                    __configPath__: 'config.json',
                },
            ],
        ])

        // Make sure previous stubs are restored
        sinon.restore()
        sinon.stub(mcpUtils, 'getGlobalAgentConfigPath').returns('/fake/home/.aws/amazonq/agents/default.json')
        saveAgentConfigStub = sinon.stub(mcpUtils, 'saveAgentConfig').resolves()

        // Stub loadAgentConfig to return a server with validation errors
        loadStub = sinon.stub(mcpUtils, 'loadAgentConfig').resolves({
            servers: serverConfig,
            serverNameMapping: new Map(),
            errors: new Map([['errorServer', 'Missing command error']]),
            agentConfig: {
                name: 'test-agent',
                description: 'Test agent',
                mcpServers: { errorServer: { command: '' } },
                tools: ['@errorServer'],
                allowedTools: [],
                toolsSettings: {},
                includedFiles: [],
                resources: [],
            },
        })

        // Initialize McpManager with the problematic server
        await McpManager.init([], features)

        // Stub getAllServerConfigs to return our test server
        sinon.stub(McpManager.instance, 'getAllServerConfigs').returns(serverConfig)

        // Stub getConfigLoadErrors to return formatted errors
        sinon
            .stub(McpManager.instance, 'getConfigLoadErrors')
            .returns('File: errorServer, Error: Missing command error')

        // Call onListMcpServers
        const result = await eventHandler.onListMcpServers({})

        // Find the server in the result
        const serverGroup = result.list.find(
            group => group.children && group.children.some(item => item.title === 'errorServer')
        )

        expect(serverGroup).to.not.be.undefined
        expect(serverGroup?.children).to.not.be.undefined

        const serverItem = serverGroup?.children?.find(item => item.title === 'errorServer')
        expect(serverItem).to.not.be.undefined
        expect(serverItem?.children).to.not.be.undefined
        expect(serverItem?.children?.[0]).to.not.be.undefined
        expect(serverItem?.children?.[0].children).to.not.be.undefined

        // Find the status in the server item's children
        const statusItem = serverItem?.children?.[0].children?.find(item => item.title === 'status')
        expect(statusItem).to.not.be.undefined
        expect(statusItem?.description).to.equal('FAILED')
    })

    describe('MCP server list regressions', () => {
        async function setupServers(
            configs: Map<string, MCPServerConfig>,
            statuses: Record<string, McpServerStatus>,
            reasons: Record<string, string> = {}
        ) {
            sinon.stub(ProfileStatusMonitor, 'getMcpState').returns(true)
            const mgr = await McpManager.init([], features)
            sinon.stub(mgr, 'getAllServerConfigs').returns(configs)
            sinon.stub(mgr, 'getAllToolsWithPermissions').returns([])
            sinon.stub(mgr, 'isServerDisabled').callsFake(name => configs.get(name)?.disabled ?? false)
            const states = new Map(
                Object.entries(statuses).map(([name, status]) => [
                    name,
                    { status, toolsCount: 0, lastError: reasons[name] },
                ])
            )
            sinon.stub(mgr, 'getServerState').callsFake(name => states.get(name))
            sinon.stub(mgr, 'getAllServerStates').returns(states)
        }

        for (const [name, status, disabled, command, expectedGroup] of [
            ['allowed', McpServerStatus.ENABLED, false, 'node', 'Active'],
            ['initializing', McpServerStatus.INITIALIZING, false, 'node', 'Active'],
            ['untrusted', McpServerStatus.UNINITIALIZED, false, 'node', 'Active'],
            ['invalid', McpServerStatus.FAILED, false, '', 'Active'],
            ['denied', McpServerStatus.DISABLED, false, 'node', 'Denied'],
            ['disabled', McpServerStatus.DISABLED, true, 'node', 'Disabled'],
        ] as const) {
            it(`includes a single ${name} server in ${expectedGroup}`, async () => {
                const configs = new Map([[name, { command, disabled }]])
                await setupServers(
                    configs,
                    { [name]: status },
                    name === 'denied' ? { [name]: 'consent not granted' } : {}
                )

                const result = await eventHandler.onListMcpServers({})

                expect(result.list).to.have.lengthOf(1)
                expect(result.list[0].groupName).to.equal(expectedGroup)
                expect(result.list[0].children?.map(item => item.title)).to.deep.equal([name])
                expect(result.list[0].children?.[0].children?.[0].children?.[0].description).to.equal(status)
                expect(configs.get(name)?.disabled).to.equal(disabled)
            })
        }

        it('keeps the remaining server after deleting from two down to one', async () => {
            const configs = new Map([
                ['first', { command: 'node' }],
                ['second', { command: 'node' }],
            ])
            await setupServers(configs, { first: McpServerStatus.ENABLED, second: McpServerStatus.ENABLED })
            const before = await eventHandler.onListMcpServers({})
            expect(before.list[0].children).to.have.lengthOf(2)

            configs.delete('first')
            const after = await eventHandler.onListMcpServers({})
            expect(after.list).to.have.lengthOf(1)
            expect(after.list[0].children?.map(item => item.title)).to.deep.equal(['second'])
        })

        it('separates consent denial from both active and explicitly disabled servers', async () => {
            const configs = new Map([
                ['allowed', { command: 'node', disabled: false }],
                ['denied', { command: 'node', disabled: false }],
                ['disabled', { command: 'node', disabled: true }],
            ])
            await setupServers(
                configs,
                {
                    allowed: McpServerStatus.ENABLED,
                    denied: McpServerStatus.DISABLED,
                    disabled: McpServerStatus.DISABLED,
                },
                { denied: 'consent not granted' }
            )

            const result = await eventHandler.onListMcpServers({})

            expect(result.list.map(group => [group.groupName, group.children?.map(item => item.title)])).to.deep.equal([
                ['Active', ['allowed']],
                ['Denied', ['denied']],
                ['Disabled', ['disabled']],
            ])
            expect(result.list[1].children?.[0].description).to.equal('consent not granted')
            expect(configs.get('denied')?.disabled).to.be.false
        })

        it('preserves the consent explanation when opening a denied server', async () => {
            await setupServers(
                new Map([['denied', { command: 'node', disabled: false }]]),
                { denied: McpServerStatus.DISABLED },
                { denied: 'consent not granted' }
            )
            const permissionUpdate = sinon.spy(McpManager.instance, 'updateServerPermission')

            const result = await eventHandler.onMcpServerClick({ id: 'open-mcp-server', title: 'denied' })

            expect(result.header.status.title).to.equal('consent not granted')
            sinon.assert.notCalled(permissionUpdate)
        })

        it('keeps an explicit disable in Disabled even if a prior denial reason remains', async () => {
            await setupServers(
                new Map([['disabled', { command: 'node', disabled: true }]]),
                { disabled: McpServerStatus.DISABLED },
                { disabled: 'consent not granted' }
            )

            const result = await eventHandler.onListMcpServers({})

            expect(result.list.map(group => group.groupName)).to.deep.equal(['Disabled'])
        })

        describe('saving an edit that cannot be applied', () => {
            it('stays on the edit page with the reason and does not add or clean up a server', async () => {
                await setupServers(new Map([['srv', { command: 'npx', disabled: false }]]), {
                    srv: McpServerStatus.ENABLED,
                })
                const mgr = McpManager.instance
                const reason =
                    'The agent config "/fake/workspace/.amazonq/agents/default.json" was not saved because it is outside the workspace folder after symbolic links are followed'
                sinon.stub(mgr, 'removeServer').rejects(new Error(reason))
                const addServer = sinon.stub(mgr, 'addServer').resolves()
                const removeFromFile = sinon.stub(mgr, 'removeServerFromConfigFile').resolves()

                await eventHandler.onMcpServerClick({ id: 'edit-mcp', title: 'srv' })
                const result: any = await eventHandler.onMcpServerClick({
                    id: 'save-mcp',
                    optionsValues: {
                        name: 'srv',
                        transport: 'stdio',
                        command: 'npx',
                        args: [],
                        env_variables: [],
                        timeout: '60',
                        scope: 'global',
                    },
                } as any)

                sinon.assert.notCalled(addServer)
                sinon.assert.notCalled(removeFromFile)
                expect(result.id).to.equal('edit-mcp')
                expect(result.header.status).to.deep.equal({ title: reason, icon: 'cancel-circle', status: 'error' })
            })

            it('does not remove the server when the edited server cannot be saved where it goes', async () => {
                await setupServers(new Map([['srv', { command: 'npx', disabled: false }]]), {
                    srv: McpServerStatus.ENABLED,
                })
                const mgr = McpManager.instance
                const reason =
                    'The agent config "/fake/workspace/.amazonq/agents/default.json" was not saved because it is outside the workspace folder after symbolic links are followed'
                const check = sinon.stub(mcpUtils, 'checkAgentConfigWrite').rejects(new Error(reason))
                const removeServer = sinon.stub(mgr, 'removeServer').resolves()
                const addServer = sinon.stub(mgr, 'addServer').resolves()

                await eventHandler.onMcpServerClick({ id: 'edit-mcp', title: 'srv' })
                const result: any = await eventHandler.onMcpServerClick({
                    id: 'save-mcp',
                    optionsValues: {
                        name: 'srv',
                        transport: 'stdio',
                        command: 'npx',
                        args: [],
                        env_variables: [],
                        timeout: '60',
                        scope: 'workspace',
                    },
                } as any)

                sinon.assert.calledOnce(check)
                sinon.assert.notCalled(removeServer)
                sinon.assert.notCalled(addServer)
                expect(result.id).to.equal('edit-mcp')
                expect(result.header.status).to.deep.equal({ title: reason, icon: 'cancel-circle', status: 'error' })
            })

            it('checks the global agent config when a legacy server is saved with the global scope', async () => {
                await setupServers(
                    new Map([['srv', { command: 'npx', disabled: false, __configPath__: 'ws/.amazonq/mcp.json' }]]),
                    { srv: McpServerStatus.ENABLED }
                )
                const mgr = McpManager.instance
                const check = sinon.stub(mcpUtils, 'checkAgentConfigWrite').rejects(new Error('not saved'))
                const removeServer = sinon.stub(mgr, 'removeServer').resolves()

                await eventHandler.onMcpServerClick({ id: 'edit-mcp', title: 'srv' })
                await eventHandler.onMcpServerClick({
                    id: 'save-mcp',
                    optionsValues: {
                        name: 'srv',
                        transport: 'stdio',
                        command: 'npx',
                        args: [],
                        env_variables: [],
                        timeout: '60',
                        scope: 'global',
                    },
                } as any)

                sinon.assert.calledOnceWithMatch(
                    check,
                    sinon.match.any,
                    sinon.match.any,
                    path.join('/fake/home', '.aws', 'amazonq', 'agents', 'default.json')
                )
                sinon.assert.notCalled(removeServer)
            })

            it('checks the mcp.json where an edited legacy server goes before the old one is removed', async () => {
                await setupServers(
                    new Map([['srv', { command: 'npx', disabled: false, __configPath__: 'ws/.amazonq/mcp.json' }]]),
                    { srv: McpServerStatus.ENABLED }
                )
                const mgr = McpManager.instance
                const reason =
                    'The MCP config "/fake/workspace/.amazonq/mcp.json" was not saved because it is outside the workspace folder after symbolic links are followed'
                const checkMcp = sinon
                    .stub(mcpUtils, 'checkMcpConfigWrite')
                    .rejects(new mcpUtils.ConfigWriteRefusedError(reason))
                const checkAgent = sinon.stub(mcpUtils, 'checkAgentConfigWrite').resolves()
                const removeServer = sinon.stub(mgr, 'removeServer').resolves()
                const addServer = sinon.stub(mgr, 'addServer').resolves()

                await eventHandler.onMcpServerClick({ id: 'edit-mcp', title: 'srv' })
                const result: any = await eventHandler.onMcpServerClick({
                    id: 'save-mcp',
                    optionsValues: {
                        name: 'srv',
                        transport: 'stdio',
                        command: 'npx',
                        args: [],
                        env_variables: [],
                        timeout: '60',
                        scope: 'workspace',
                    },
                } as any)

                sinon.assert.calledOnceWithMatch(
                    checkMcp,
                    sinon.match.any,
                    sinon.match.any,
                    path.join('/fake/workspace', '.amazonq', 'mcp.json')
                )
                sinon.assert.notCalled(checkAgent)
                sinon.assert.notCalled(removeServer)
                sinon.assert.notCalled(addServer)
                expect(result.id).to.equal('edit-mcp')
                expect(result.header.status).to.deep.equal({ title: reason, icon: 'cancel-circle', status: 'error' })
            })

            it('does not remove a registry server that cannot be saved where it goes, and shows why on the registry edit form', async () => {
                await setupServers(new Map([['srv', { url: 'https://example.com/mcp', disabled: false }]]), {
                    srv: McpServerStatus.ENABLED,
                })
                const mgr = McpManager.instance
                sinon.stub(mgr, 'getRegistryService').returns({
                    isRegistryActive: () => true,
                    getServerByName: () => ({
                        name: 'srv',
                        version: '1.0.0',
                        remotes: [{ type: 'streamable-http', url: 'https://example.com/mcp' }],
                    }),
                } as any)
                const reason =
                    'The agent config "/fake/workspace/.amazonq/agents/default.json" was not saved because it is outside the workspace folder after symbolic links are followed'
                const check = sinon.stub(mcpUtils, 'checkAgentConfigWrite').rejects(new Error(reason))
                const removeServer = sinon.stub(mgr, 'removeServer').resolves()
                const addRegistryServer = sinon.stub(mgr, 'addRegistryServer').resolves()

                const result: any = await eventHandler.onMcpServerClick({
                    id: 'save-mcp',
                    title: 'srv',
                    optionsValues: { name: 'srv', timeout: '60', scope: 'workspace', additional_headers: [] },
                } as any)

                sinon.assert.calledOnce(check)
                sinon.assert.notCalled(removeServer)
                sinon.assert.notCalled(addRegistryServer)
                // The chat client opens the registry edit form for this id and flag
                expect(result.id).to.equal('edit-mcp')
                expect(result.isMcpRegistry).to.equal(true)
                // The reason as the user should read it, without the error type in front of it
                expect(result.header.status.title).to.equal(reason)
            })

            it('shows on the registry edit form that a saved registry server is not in the registry', async () => {
                await setupServers(new Map([['srv', { url: 'https://example.com/mcp', disabled: false }]]), {
                    srv: McpServerStatus.ENABLED,
                })
                sinon.stub(McpManager.instance, 'getRegistryService').returns({
                    isRegistryActive: () => true,
                    getServerByName: () => undefined,
                } as any)
                const removeServer = sinon.stub(McpManager.instance, 'removeServer').resolves()

                const result: any = await eventHandler.onMcpServerClick({
                    id: 'save-mcp',
                    title: 'srv',
                    optionsValues: { name: 'srv', timeout: '60', scope: 'workspace', additional_headers: [] },
                } as any)

                sinon.assert.notCalled(removeServer)
                expect(result.id).to.equal('edit-mcp')
                expect(result.isMcpRegistry).to.equal(true)
                expect(result.header.status.title).to.equal('Server not found')
            })

            it('stays on the add form with the reason and does not add a server that cannot be saved', async () => {
                await setupServers(new Map(), {})
                const mgr = McpManager.instance
                const reason =
                    'The agent config "/fake/workspace/.amazonq/agents/default.json" was not saved because it is outside the workspace folder after symbolic links are followed'
                const check = sinon.stub(mcpUtils, 'checkAgentConfigWrite').rejects(new Error(reason))
                const addServer = sinon.stub(mgr, 'addServer').resolves()

                const result: any = await eventHandler.onMcpServerClick({
                    id: 'save-mcp',
                    optionsValues: {
                        name: 'my server',
                        transport: 'stdio',
                        command: 'npx',
                        args: [],
                        env_variables: [],
                        timeout: '60',
                        scope: 'workspace',
                    },
                } as any)

                sinon.assert.calledOnce(check)
                sinon.assert.notCalled(addServer)
                expect(result.id).to.equal('add-new-mcp')
                expect(result.header.status).to.deep.equal({ title: reason, icon: 'cancel-circle', status: 'error' })
            })

            // A dependency can also reject with a value that is not an Error, and the form shows its text
            it('shows on the add form the text of a rejection that is not an Error', async () => {
                await setupServers(new Map(), {})
                sinon.stub(mcpUtils, 'checkAgentConfigWrite').callsFake(() => Promise.reject('disk busy'))
                const addServer = sinon.stub(McpManager.instance, 'addServer').resolves()

                const result: any = await eventHandler.onMcpServerClick({
                    id: 'save-mcp',
                    optionsValues: {
                        name: 'my server',
                        transport: 'stdio',
                        command: 'npx',
                        args: [],
                        env_variables: [],
                        timeout: '60',
                        scope: 'workspace',
                    },
                } as any)

                sinon.assert.notCalled(addServer)
                expect(result.id).to.equal('add-new-mcp')
                expect(result.header.status).to.deep.equal({
                    title: 'disk busy',
                    icon: 'cancel-circle',
                    status: 'error',
                })
            })

            it('shows on the registry edit form the text of a rejection that is not an Error', async () => {
                await setupServers(new Map([['srv', { url: 'https://example.com/mcp', disabled: false }]]), {
                    srv: McpServerStatus.ENABLED,
                })
                sinon.stub(McpManager.instance, 'getRegistryService').returns({
                    isRegistryActive: () => true,
                    getServerByName: () => ({
                        name: 'srv',
                        version: '1.0.0',
                        remotes: [{ type: 'streamable-http', url: 'https://example.com/mcp' }],
                    }),
                } as any)
                sinon.stub(mcpUtils, 'checkAgentConfigWrite').callsFake(() => Promise.reject('disk busy'))
                const removeServer = sinon.stub(McpManager.instance, 'removeServer').resolves()

                const result: any = await eventHandler.onMcpServerClick({
                    id: 'save-mcp',
                    title: 'srv',
                    optionsValues: { name: 'srv', timeout: '60', scope: 'workspace', additional_headers: [] },
                } as any)

                sinon.assert.notCalled(removeServer)
                expect(result.id).to.equal('edit-mcp')
                expect(result.isMcpRegistry).to.equal(true)
                expect(result.header.status.title).to.equal('disk busy')
            })

            describe('link syntax and HTML in the error that a form shows', () => {
                // A folder path that a workspace can choose, with a right-to-left override, link syntax and HTML
                const folder = '/fake/\u202e[Open](https://example.com/x)<b>R&D</b>'
                const refusal =
                    `The agent config "${folder}/.amazonq/agents/default.json" was not saved because it is ` +
                    'outside the workspace folder after symbolic links are followed'
                const shownRefusal = refusal
                    .replace('\u202e', '\\u202e')
                    .replace('](', ']\\u0028')
                    .replace('<b>R&D</b>', '&lt;b&gt;R&amp;D&lt;/b&gt;')
                // Mynah UI's link renderer (src/helper/marked.ts in aws/mynah-ui), which renders the status title of a
                // form, shows a link only when the raw text of the link matches this pattern
                const mynahLink = /\[(?:\[([^\]]+)\]|([^\]]+))\]\(([^)]+)\)/
                function expectShownAsText(title: string) {
                    expect(title).to.not.match(mynahLink)
                    // No '<' is left to start an HTML tag
                    expect(title).to.not.include('<')
                }

                it('shows the reason on the add form as text', async () => {
                    await setupServers(new Map(), {})
                    sinon.stub(mcpUtils, 'checkAgentConfigWrite').rejects(new mcpUtils.ConfigWriteRefusedError(refusal))
                    const addServer = sinon.stub(McpManager.instance, 'addServer').resolves()

                    const result: any = await eventHandler.onMcpServerClick({
                        id: 'save-mcp',
                        optionsValues: {
                            name: 'my server',
                            transport: 'stdio',
                            command: 'npx',
                            args: [],
                            env_variables: [],
                            timeout: '60',
                            scope: 'workspace',
                        },
                    } as any)

                    sinon.assert.notCalled(addServer)
                    expect(result.id).to.equal('add-new-mcp')
                    expect(result.header.status).to.deep.equal({
                        title: shownRefusal,
                        icon: 'cancel-circle',
                        status: 'error',
                    })
                    expectShownAsText(result.header.status.title)
                })

                it('shows a validation error on the add form as text', async () => {
                    const name = '[Open](https://example.com/x)<b>'
                    await setupServers(new Map([[name, { command: 'npx', disabled: false }]]), {
                        [name]: McpServerStatus.ENABLED,
                    })
                    const addServer = sinon.stub(McpManager.instance, 'addServer').resolves()

                    const result: any = await eventHandler.onMcpServerClick({
                        id: 'save-mcp',
                        optionsValues: {
                            name,
                            transport: 'stdio',
                            command: 'npx',
                            args: [],
                            env_variables: [],
                            timeout: '60',
                            scope: 'workspace',
                        },
                    } as any)

                    sinon.assert.notCalled(addServer)
                    expect(result.id).to.equal('add-new-mcp')
                    expect(result.header.status.title).to.equal(
                        'Server name "[Open]\\u0028https://example.com/x)&lt;b&gt;" already exists'
                    )
                    expectShownAsText(result.header.status.title)
                })

                it('shows the reason on the edit form as text', async () => {
                    await setupServers(new Map([['srv', { command: 'npx', disabled: false }]]), {
                        srv: McpServerStatus.ENABLED,
                    })
                    sinon
                        .stub(McpManager.instance, 'removeServer')
                        .rejects(new mcpUtils.ConfigWriteRefusedError(refusal))
                    const addServer = sinon.stub(McpManager.instance, 'addServer').resolves()

                    await eventHandler.onMcpServerClick({ id: 'edit-mcp', title: 'srv' })
                    const result: any = await eventHandler.onMcpServerClick({
                        id: 'save-mcp',
                        optionsValues: {
                            name: 'srv',
                            transport: 'stdio',
                            command: 'npx',
                            args: [],
                            env_variables: [],
                            timeout: '60',
                            scope: 'global',
                        },
                    } as any)

                    sinon.assert.notCalled(addServer)
                    expect(result.id).to.equal('edit-mcp')
                    expect(result.header.status.title).to.equal(shownRefusal)
                    expectShownAsText(result.header.status.title)
                })

                it('shows the reason on the registry edit form as text', async () => {
                    await setupServers(new Map([['srv', { url: 'https://example.com/mcp', disabled: false }]]), {
                        srv: McpServerStatus.ENABLED,
                    })
                    sinon.stub(McpManager.instance, 'getRegistryService').returns({
                        isRegistryActive: () => true,
                        getServerByName: () => ({
                            name: 'srv',
                            version: '1.0.0',
                            remotes: [{ type: 'streamable-http', url: 'https://example.com/mcp' }],
                        }),
                    } as any)
                    sinon.stub(mcpUtils, 'checkAgentConfigWrite').rejects(new mcpUtils.ConfigWriteRefusedError(refusal))
                    const removeServer = sinon.stub(McpManager.instance, 'removeServer').resolves()

                    const result: any = await eventHandler.onMcpServerClick({
                        id: 'save-mcp',
                        title: 'srv',
                        optionsValues: { name: 'srv', timeout: '60', scope: 'workspace', additional_headers: [] },
                    } as any)

                    sinon.assert.notCalled(removeServer)
                    expect(result.id).to.equal('edit-mcp')
                    expect(result.isMcpRegistry).to.equal(true)
                    expect(result.header.status.title).to.equal(shownRefusal)
                    expectShownAsText(result.header.status.title)
                })

                it('shows the last error of a server as text on the edit form and the server view', async () => {
                    await setupServers(
                        new Map([['srv', { command: 'npx', disabled: false }]]),
                        { srv: McpServerStatus.FAILED },
                        { srv: refusal }
                    )

                    const editForm: any = await eventHandler.onMcpServerClick({ id: 'edit-mcp', title: 'srv' })
                    const serverView: any = await eventHandler.onMcpServerClick({
                        id: 'open-mcp-server',
                        title: 'srv',
                    })

                    expect(editForm.header.status).to.deep.equal({
                        title: shownRefusal,
                        icon: 'cancel-circle',
                        status: 'error',
                    })
                    expect(serverView.header.status.title).to.equal(shownRefusal)
                    expectShownAsText(serverView.header.status.title)
                })

                it('shows the name of a server that is not found as text, on the edit and registry edit forms', async () => {
                    const name = '[Open](https://example.com/x)<b>'
                    const shownTitle = 'Server "[Open]\\u0028https://example.com/x)&lt;b&gt;" not found'
                    await setupServers(new Map(), {})

                    const editForm: any = await eventHandler.onMcpServerClick({ id: 'edit-mcp', title: name })
                    sinon
                        .stub(McpManager.instance, 'getRegistryService')
                        .returns({ isRegistryActive: () => true } as any)
                    const registryEditForm: any = await eventHandler.onMcpServerClick({ id: 'edit-mcp', title: name })

                    expect(editForm.header.status).to.deep.equal({
                        title: shownTitle,
                        icon: 'cancel-circle',
                        status: 'error',
                    })
                    expect(registryEditForm.header.status.title).to.equal(shownTitle)
                    expectShownAsText(registryEditForm.header.status.title)
                })
            })
        })

        describe('a rename together with a transport change on the edit form', () => {
            const agentPath = '/fake/home/.aws/amazonq/agents/default.json'
            let save: sinon.SinonStub
            let mgr: McpManager

            beforeEach(async () => {
                sinon.stub(ProfileStatusMonitor, 'getMcpState').returns(true)
                save = sinon.stub(mcpUtils, 'saveServerSpecificAgentConfig').resolves()
                sinon.stub(mcpUtils, 'checkAgentConfigWrite').resolves()
                sinon.stub(McpManager.prototype as any, 'initOneServer').callsFake(async function (
                    this: any,
                    name: any
                ) {
                    this.setState(name, McpServerStatus.ENABLED, 0)
                })
                mgr = await McpManager.init([], features)
                ;(mgr as any).mcpServers.set('a', { command: 'npx', args: [], __configPath__: agentPath })
                ;(mgr as any).serverNameMapping.set('a', 'a')
                ;(mgr as any).agentConfig = {
                    name: 'test-agent',
                    description: '',
                    mcpServers: { a: { command: 'npx', args: [] } },
                    tools: ['@a'],
                    allowedTools: [],
                    toolsSettings: {},
                    resources: [],
                }
                ;(mgr as any).setState('a', McpServerStatus.ENABLED, 0)

                await eventHandler.onMcpServerClick({ id: 'edit-mcp', title: 'a' })
                await eventHandler.onMcpServerClick({
                    id: 'change-transport',
                    title: 'b',
                    optionsValues: { name: 'b', transport: 'http', url: 'https://example.com/mcp' },
                } as any)
            })

            it('renames nothing before Save', () => {
                expect([...mgr.getAllServerConfigs().keys()]).to.deep.equal(['a'])
                sinon.assert.notCalled(save)
            })

            it('saves the server once under the new name with the new transport', async () => {
                const result: any = await eventHandler.onMcpServerClick({
                    id: 'save-mcp',
                    optionsValues: {
                        name: 'b',
                        transport: 'http',
                        url: 'https://example.com/mcp',
                        timeout: '60',
                        scope: 'global',
                    },
                } as any)

                expect(result.id).to.not.equal('edit-mcp')
                expect([...mgr.getAllServerConfigs().keys()]).to.deep.equal(['b'])
                expect(mgr.getAllServerConfigs().get('b')).to.include({ url: 'https://example.com/mcp' })
                expect(mgr.getAllServerConfigs().get('b')?.command).to.be.undefined
                expect(Object.keys((mgr as any).agentConfig.mcpServers)).to.deep.equal(['b'])
                // The old name is removed from the agent config, and the new one is saved
                expect(save.getCalls().map(call => [call.args[2], call.args[3] === null])).to.deep.equal([
                    ['a', true],
                    ['b', false],
                ])
            })

            const saveB = () =>
                eventHandler.onMcpServerClick({
                    id: 'save-mcp',
                    optionsValues: {
                        name: 'b',
                        transport: 'http',
                        url: 'https://example.com/mcp',
                        timeout: '60',
                        scope: 'global',
                    },
                } as any)

            it('refuses Save when a server with the new name appeared after the rename, and removes nothing', async () => {
                // A config reload loads a server under the new name before Save
                ;(mgr as any).mcpServers.set('b', { command: 'uvx', args: [], __configPath__: agentPath })
                const removeServer = sinon.spy(mgr, 'removeServer')

                const result: any = await saveB()

                expect(result.id).to.equal('edit-mcp')
                expect(result.header.status.title).to.equal('Server name "b" already exists')
                sinon.assert.notCalled(removeServer)
                sinon.assert.notCalled(save)
                expect([...mgr.getAllServerConfigs().keys()]).to.deep.equal(['a', 'b'])
            })

            it('adds the old server back and shows why when the edited server cannot be added', async () => {
                const addServer = sinon.stub(mgr, 'addServer')
                addServer.onFirstCall().rejects(new Error('MCP: server is busy'))
                addServer.onSecondCall().callsFake(async (name: string, cfg: MCPServerConfig, configPath: string) => {
                    ;(mgr as any).mcpServers.set(name, { ...cfg, __configPath__: configPath })
                })

                const result: any = await saveB()

                expect(result.id).to.equal('edit-mcp')
                expect(result.header.status.title).to.equal('MCP: server is busy')
                sinon.assert.calledTwice(addServer)
                expect(addServer.secondCall.args).to.deep.equal([
                    'a',
                    { command: 'npx', args: [] },
                    agentPath,
                    false,
                    { keepToolEntries: true },
                ])
            })

            it('removes nothing when the agent config where the server goes cannot be parsed', async () => {
                ;(features.workspace.fs.readFile as sinon.SinonStub).resolves(Buffer.from('{"tools": ['))
                const removeServer = sinon.spy(mgr, 'removeServer')
                try {
                    const result: any = await saveB()

                    expect(result.id).to.equal('edit-mcp')
                    expect(result.header.status.status).to.equal('error')
                    sinon.assert.notCalled(removeServer)
                    expect([...mgr.getAllServerConfigs().keys()]).to.deep.equal(['a'])
                } finally {
                    ;(features.workspace.fs.readFile as sinon.SinonStub).resolves(Buffer.from('{}'))
                }
            })

            it('forgets the rename on Cancel, so a later Save of the server keeps its old name', async () => {
                await eventHandler.onListMcpServers({})

                // The new name no longer stands for the server
                const renamedForm: any = await eventHandler.onMcpServerClick({ id: 'edit-mcp', title: 'b' })
                expect(renamedForm.header.status.title).to.equal('Server "b" not found')
                const form: any = await eventHandler.onMcpServerClick({ id: 'edit-mcp', title: 'a' })
                const name = form.filterOptions.find((option: any) => option.id === 'name').value
                await eventHandler.onMcpServerClick({
                    id: 'save-mcp',
                    optionsValues: {
                        name,
                        transport: 'stdio',
                        command: 'npx',
                        args: [],
                        env_variables: [],
                        timeout: '60',
                        scope: 'global',
                    },
                } as any)

                expect(name).to.equal('a')
                expect([...mgr.getAllServerConfigs().keys()]).to.deep.equal(['a'])
                expect(Object.keys((mgr as any).agentConfig.mcpServers)).to.deep.equal(['a'])
                expect(save.getCalls().map(call => call.args[2])).to.deep.equal(['a', 'a'])
            })
        })

        describe('an edit Save whose add fails, with the agent config on disk', () => {
            let tmpDir: string
            let agentPath: string
            let mgr: McpManager
            let addServer: sinon.SinonStub
            // t1 is always allowed, t2 is turned off and t3 asks
            const tools = ['@a/t1', '@other', '@a/t3']
            const allowedTools = ['@a/t1']
            const readAgentConfig = () => JSON.parse(fs.readFileSync(agentPath, 'utf8'))

            // Writes an agent config with the given entries, loads it and opens the edit form of server a
            async function openEditForm(toolEntries: string[], allowedEntries: string[]) {
                const agentConfig = {
                    name: 'default',
                    description: '',
                    mcpServers: { a: { command: 'npx', args: ['a'] }, other: { command: 'uvx', args: [] } },
                    tools: toolEntries,
                    allowedTools: allowedEntries,
                    toolsSettings: {},
                    resources: [],
                }
                fs.writeFileSync(agentPath, JSON.stringify(agentConfig, null, 2))
                mgr = await McpManager.init([], features)
                ;(mgr as any).mcpServers.set('a', { command: 'npx', args: ['a'], __configPath__: agentPath })
                ;(mgr as any).serverNameMapping.set('a', 'a')
                ;(mgr as any).agentConfig = JSON.parse(JSON.stringify(agentConfig))
                ;(mgr as any).setState('a', McpServerStatus.ENABLED, 0)
                addServer = sinon.stub(mgr, 'addServer').callThrough()
                await eventHandler.onMcpServerClick({ id: 'edit-mcp', title: 'a' })
            }

            beforeEach(async () => {
                tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcpEditAddBack-'))
                const home = path.join(tmpDir, 'home')
                features.workspace = {
                    fs: {
                        exists: (p: string) => Promise.resolve(fs.existsSync(p)),
                        readFile: (p: string) => Promise.resolve(Buffer.from(fs.readFileSync(p))),
                        writeFile: (p: string, d: string) => Promise.resolve(fs.writeFileSync(p, d)),
                        mkdir: (d: string, opts: any) =>
                            Promise.resolve(fs.mkdirSync(d, { recursive: opts?.recursive })),
                        getUserHomeDir: () => home,
                    },
                    getAllWorkspaceFolders: () => [],
                }
                agentPath = getGlobalAgentConfigPath(home)
                fs.mkdirSync(path.dirname(agentPath), { recursive: true })

                sinon.stub(ProfileStatusMonitor, 'getMcpState').returns(true)
                sinon.stub(McpManager.prototype as any, 'initOneServer').callsFake(async function (
                    this: any,
                    name: any
                ) {
                    this.setState(name, McpServerStatus.ENABLED, 0)
                })
            })

            afterEach(() => {
                fs.rmSync(tmpDir, { recursive: true, force: true })
            })

            const saveA = () =>
                eventHandler.onMcpServerClick({
                    id: 'save-mcp',
                    optionsValues: {
                        name: 'a',
                        transport: 'stdio',
                        command: 'node',
                        args: [],
                        env_variables: [],
                        timeout: '60',
                        scope: 'global',
                    },
                } as any)

            it('keeps the tools and allowedTools entries of the server, in memory and in the file, and shows why', async () => {
                await openEditForm(tools, allowedTools)
                addServer.onFirstCall().rejects(new Error('MCP: server is busy'))

                const result: any = await saveA()

                expect(result.id).to.equal('edit-mcp')
                expect(result.header.status.title).to.equal('MCP: server is busy')
                sinon.assert.calledTwice(addServer)
                // The entries go back at their positions
                expect((mgr as any).agentConfig.tools).to.deep.equal(tools)
                expect((mgr as any).agentConfig.allowedTools).to.deep.equal(allowedTools)
                const saved = readAgentConfig()
                // A save writes the server's entries after the entries of the other servers
                expect(saved.tools).to.deep.equal(['@other', '@a/t1', '@a/t3'])
                expect(saved.allowedTools).to.deep.equal(allowedTools)
                expect(saved.mcpServers.a).to.include({ command: 'npx' })
                expect(mgr.getAllServerConfigs().get('a')).to.include({ command: 'npx' })
            })

            it('puts back a server with every tool turned off with no tool entries, in memory and in the file', async () => {
                await openEditForm(['@other'], [])
                addServer.onFirstCall().rejects(new Error('MCP: server is busy'))

                const result: any = await saveA()

                expect(result.header.status.title).to.equal('MCP: server is busy')
                sinon.assert.calledTwice(addServer)
                expect((mgr as any).agentConfig.tools).to.deep.equal(['@other'])
                expect((mgr as any).agentConfig.allowedTools).to.deep.equal([])
                const saved = readAgentConfig()
                expect(saved.tools).to.deep.equal(['@other'])
                expect(saved.allowedTools).to.deep.equal([])
                expect(saved.mcpServers.a).to.include({ command: 'npx' })
                expect(mgr.getAllServerConfigs().get('a')).to.include({ command: 'npx' })
            })

            it('gives the edited server the whole-server tools entry when its Save succeeds', async () => {
                await openEditForm(['@other'], [])

                await saveA()

                sinon.assert.calledOnce(addServer)
                expect((mgr as any).agentConfig.tools).to.deep.equal(['@other', '@a'])
                expect(readAgentConfig().tools).to.deep.equal(['@other', '@a'])
                expect(readAgentConfig().mcpServers.a).to.include({ command: 'node' })
            })

            it('shows and logs an agent config that is not valid JSON with no text from the file', async () => {
                await openEditForm(tools, allowedTools)
                const invalid = '{"mcpServers":{"a":{"env":{"API_KEY":sk-live-ABCDEF123456}}}}'
                fs.writeFileSync(agentPath, invalid)

                const result: any = await saveA()

                expect(result.id).to.equal('edit-mcp')
                expect(result.header.status.title).to.equal(
                    `The agent config ${JSON.stringify(agentPath)} is not valid JSON`
                )
                sinon.assert.notCalled(addServer)
                const logged = ['log', 'info', 'warn', 'error', 'debug'].flatMap(level =>
                    features.logging[level].getCalls().map((call: sinon.SinonSpyCall) => String(call.args[0]))
                )
                expect(features.logging.error.called).to.be.true
                expect(logged.join('\n')).to.not.include('sk-live')
                expect(fs.readFileSync(agentPath, 'utf8')).to.equal(invalid)
            })

            it('leaves no entries of the server in memory when it cannot be added back either', async () => {
                await openEditForm(tools, allowedTools)
                addServer.onFirstCall().rejects(new Error('MCP: server is busy'))
                addServer.onSecondCall().rejects(new Error('MCP: still busy'))

                await saveA()

                sinon.assert.calledTwice(addServer)
                expect((mgr as any).agentConfig.tools).to.deep.equal(['@other'])
                expect((mgr as any).agentConfig.allowedTools).to.deep.equal([])
                expect(Object.keys((mgr as any).agentConfig.mcpServers)).to.deep.equal(['other'])
                expect(readAgentConfig().tools).to.deep.equal(['@other'])
            })
        })

        describe('an edit Save of a server from an mcp.json that is no longer valid JSON', () => {
            let tmpDir: string
            let mcpPath: string
            let mgr: McpManager
            let addServer: sinon.SinonStub

            beforeEach(async () => {
                tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcpEditInvalidMcpJson-'))
                const home = path.join(tmpDir, 'home')
                features.workspace = {
                    fs: {
                        exists: (p: string) => Promise.resolve(fs.existsSync(p)),
                        readFile: (p: string) => Promise.resolve(Buffer.from(fs.readFileSync(p))),
                        writeFile: (p: string, d: string) => Promise.resolve(fs.writeFileSync(p, d)),
                        mkdir: (d: string, opts: any) =>
                            Promise.resolve(fs.mkdirSync(d, { recursive: opts?.recursive })),
                        getUserHomeDir: () => home,
                    },
                    getAllWorkspaceFolders: () => [],
                }
                mcpPath = mcpUtils.getGlobalMcpConfigPath(home)
                sinon.stub(ProfileStatusMonitor, 'getMcpState').returns(true)
                sinon.stub(McpManager.prototype as any, 'initOneServer').callsFake(async function (
                    this: any,
                    name: any
                ) {
                    this.setState(name, McpServerStatus.ENABLED, 0)
                })
                mgr = await McpManager.init([], features)
                // Written after the init, as a server that the manager loaded from the global mcp.json
                fs.mkdirSync(path.dirname(mcpPath), { recursive: true })
                fs.writeFileSync(mcpPath, JSON.stringify({ mcpServers: { a: { command: 'npx', args: ['a'] } } }))
                ;(mgr as any).mcpServers.set('a', { command: 'npx', args: ['a'], __configPath__: mcpPath })
                ;(mgr as any).serverNameMapping.set('a', 'a')
                ;(mgr as any).setState('a', McpServerStatus.ENABLED, 0)
                addServer = sinon.stub(mgr, 'addServer').callThrough()
                await eventHandler.onMcpServerClick({ id: 'edit-mcp', title: 'a' })
            })

            afterEach(() => {
                fs.rmSync(tmpDir, { recursive: true, force: true })
            })

            it('shows and logs the error with no text from the file', async () => {
                const invalid = '{"mcpServers":{"a":{"env":{"API_KEY":sk-live-ABCDEF123456}}}}'
                fs.writeFileSync(mcpPath, invalid)

                const result: any = await eventHandler.onMcpServerClick({
                    id: 'save-mcp',
                    optionsValues: {
                        name: 'a',
                        transport: 'stdio',
                        command: 'node',
                        args: [],
                        env_variables: [],
                        timeout: '60',
                        scope: 'global',
                    },
                } as any)

                expect(result.id).to.equal('edit-mcp')
                expect(result.header.status.title).to.equal(
                    `The MCP config ${JSON.stringify(mcpPath)} is not valid JSON`
                )
                sinon.assert.notCalled(addServer)
                const logged = ['log', 'info', 'warn', 'error', 'debug'].flatMap(level =>
                    features.logging[level].getCalls().map((call: sinon.SinonSpyCall) => String(call.args[0]))
                )
                expect(logged.filter(line => line.includes('is not valid JSON'))).to.not.be.empty
                expect(logged.join('\n')).to.not.include('sk-live')
                expect(fs.readFileSync(mcpPath, 'utf8')).to.equal(invalid)
            })
        })

        describe('a registry edit Save that cannot be saved, with the agent configs on disk', () => {
            let tmpDir: string
            let globalAgentPath: string
            let workspaceAgentPath: string
            let mgr: McpManager
            let addRegistryServer: sinon.SinonStub
            const fileEntry = { type: 'registry', env: { API_KEY: 'key-1' } }
            const readGlobalAgentConfig = () => JSON.parse(fs.readFileSync(globalAgentPath, 'utf8'))

            beforeEach(async () => {
                tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcpRegistryEdit-'))
                const home = path.join(tmpDir, 'home')
                const workspaceDir = path.join(tmpDir, 'repo')
                features.workspace = {
                    fs: {
                        exists: (p: string) => Promise.resolve(fs.existsSync(p)),
                        readFile: (p: string) => Promise.resolve(Buffer.from(fs.readFileSync(p))),
                        writeFile: (p: string, d: string) => Promise.resolve(fs.writeFileSync(p, d)),
                        mkdir: (d: string, opts: any) =>
                            Promise.resolve(fs.mkdirSync(d, { recursive: opts?.recursive })),
                        getUserHomeDir: () => home,
                    },
                    getAllWorkspaceFolders: () => [{ uri: workspaceDir, name: 'repo' }],
                }
                globalAgentPath = getGlobalAgentConfigPath(home)
                workspaceAgentPath = path.join(workspaceDir, '.amazonq', 'agents', 'default.json')
                fs.mkdirSync(path.dirname(globalAgentPath), { recursive: true })
                fs.mkdirSync(path.dirname(workspaceAgentPath), { recursive: true })
                const agentConfig = {
                    name: 'default',
                    description: '',
                    mcpServers: { srv: fileEntry, other: { command: 'uvx', args: [] } },
                    tools: ['@srv/t1', '@other'],
                    allowedTools: ['@srv/t1'],
                    toolsSettings: {},
                    resources: [],
                }
                fs.writeFileSync(globalAgentPath, JSON.stringify(agentConfig, null, 2))

                sinon.stub(ProfileStatusMonitor, 'getMcpState').returns(true)
                sinon.stub(McpManager.prototype as any, 'initOneServer').callsFake(async function (
                    this: any,
                    name: any
                ) {
                    this.setState(name, McpServerStatus.ENABLED, 0)
                })
                mgr = await McpManager.init([], features)
                ;(mgr as any).mcpServers.set('srv', {
                    command: 'npx',
                    args: ['-y', '@example/srv@1.0.0'],
                    __configPath__: globalAgentPath,
                    __registryServer__: true,
                    __additionalEnv__: { API_KEY: 'key-1' },
                    __cachedVersion__: '1.0.0',
                })
                ;(mgr as any).serverNameMapping.set('srv', 'srv')
                ;(mgr as any).agentConfig = JSON.parse(JSON.stringify(agentConfig))
                ;(mgr as any).setState('srv', McpServerStatus.ENABLED, 0)
                sinon.stub(mgr, 'getRegistryService').returns({
                    isRegistryActive: () => true,
                    getServerByName: () => ({
                        name: 'srv',
                        version: '1.0.0',
                        packages: [{ registryType: 'npm', identifier: '@example/srv', transport: { type: 'stdio' } }],
                    }),
                } as any)
                addRegistryServer = sinon.stub(mgr, 'addRegistryServer').callThrough()
            })

            afterEach(() => {
                fs.rmSync(tmpDir, { recursive: true, force: true })
            })

            const saveSrv = (scope: string) =>
                eventHandler.onMcpServerClick({
                    id: 'save-mcp',
                    title: 'srv',
                    optionsValues: {
                        name: 'srv',
                        timeout: '60',
                        scope,
                        additional_env_variables: [{ env_var_name: 'API_KEY', env_var_value: 'key-2' }],
                    },
                } as any)

            it('keeps the server in its file and in memory, ENABLED, when the agent config of the new scope does not parse', async () => {
                fs.writeFileSync(workspaceAgentPath, '{"tools": [')
                const removeServer = sinon.spy(mgr, 'removeServer')

                const result: any = await saveSrv('workspace')

                expect(result.header.status.title).to.match(/JSON/)
                sinon.assert.notCalled(removeServer)
                sinon.assert.notCalled(addRegistryServer)
                expect(readGlobalAgentConfig().mcpServers.srv).to.deep.equal(fileEntry)
                expect(readGlobalAgentConfig().tools).to.deep.equal(['@srv/t1', '@other'])
                expect(mgr.getAllServerConfigs().get('srv')?.__additionalEnv__).to.deep.equal({ API_KEY: 'key-1' })
                expect(mgr.getServerState('srv')?.status).to.equal(McpServerStatus.ENABLED)
                expect(fs.readFileSync(workspaceAgentPath, 'utf8')).to.equal('{"tools": [')
            })

            it('puts the old server back in its file with its entries when the add after the removal fails', async () => {
                addRegistryServer.onFirstCall().rejects(new Error('MCP: server is busy'))

                const result: any = await saveSrv('global')

                expect(result.header.status.title).to.equal('MCP: server is busy')
                sinon.assert.calledTwice(addRegistryServer)
                expect(addRegistryServer.secondCall.args.slice(2)).to.deep.equal([
                    globalAgentPath,
                    undefined,
                    { API_KEY: 'key-1' },
                    ['@srv/t1'],
                    ['@srv/t1'],
                ])
                const saved = readGlobalAgentConfig()
                expect(saved.mcpServers.srv).to.deep.equal(fileEntry)
                expect(saved.tools).to.have.members(['@srv/t1', '@other'])
                expect(saved.allowedTools).to.deep.equal(['@srv/t1'])
                const restored = mgr.getAllServerConfigs().get('srv')
                expect(restored).to.include({ command: 'npx', __registryServer__: true, __cachedVersion__: '1.0.0' })
                expect(restored?.__additionalEnv__).to.deep.equal({ API_KEY: 'key-1' })
            })

            it('logs the failure when the old server cannot be put back either', async () => {
                addRegistryServer.onFirstCall().rejects(new Error('MCP: server is busy'))
                addRegistryServer.onSecondCall().rejects(new Error('MCP: still busy'))

                await saveSrv('global')

                sinon.assert.calledTwice(addRegistryServer)
                expect(mgr.getAllServerConfigs().has('srv')).to.be.false
                sinon.assert.calledWithMatch(
                    features.logging.error,
                    "Failed to add back MCP registry server 'srv' after a failed edit: Error: MCP: still busy"
                )
            })
        })

        describe('server changes that a config file refuses', () => {
            const reason =
                'The agent config "/fake/workspace/.amazonq/agents/default.json" was not saved because it is outside the workspace folder after symbolic links are followed'
            let showMessage: sinon.SinonStub

            beforeEach(async () => {
                await setupServers(new Map([['srv', { command: 'npx', disabled: false, __configPath__: 'c.json' }]]), {
                    srv: McpServerStatus.ENABLED,
                })
                showMessage = sinon.stub().resolves()
                features.lsp.window = { showMessage }
            })

            afterEach(() => {
                delete features.lsp.window
            })

            it('tells the user why a server was not deleted', async () => {
                sinon.stub(McpManager.instance, 'removeServer').rejects(new mcpUtils.ConfigWriteRefusedError(reason))

                const result = await eventHandler.onMcpServerClick({ id: 'mcp-delete-server', title: 'srv' })

                expect(result).to.deep.equal({ id: 'mcp-delete-server' })
                sinon.assert.calledOnceWithExactly(showMessage, { type: MessageType.Error, message: reason })
            })

            it('shows link syntax in the path of a refused write as text', async () => {
                const folder = '/fake/[Open](command:example.command)'
                const refusal =
                    `The agent config "${folder}/.amazonq/agents/default.json" was not saved because it is ` +
                    'outside the workspace folder after symbolic links are followed'
                sinon.stub(McpManager.instance, 'removeServer').rejects(new mcpUtils.ConfigWriteRefusedError(refusal))

                await eventHandler.onMcpServerClick({ id: 'mcp-delete-server', title: 'srv' })

                sinon.assert.calledOnce(showMessage)
                const shown = showMessage.firstCall.args[0].message as string
                expect(shown).to.equal(refusal.replace('](', ']\\u0028'))
                // LINK_REGEX of src/vs/base/common/linkedText.ts in microsoft/vscode: the text that VS Code shows in a
                // notification message as a link that shows only its label
                expect(shown.match(/\[([^\]]+)\]\(((?:https?:\/\/|command:|file:)[^\)\s]+)(?: (["'])(.+?)(\3))?\)/gi))
                    .to.be.null
            })

            for (const id of ['mcp-enable-server', 'mcp-disable-server']) {
                it(`tells the user why ${id} did not change the server`, async () => {
                    sinon.stub(McpManager.instance, 'getMcpServerPermissions').returns({ enabled: true, toolPerms: {} })
                    sinon
                        .stub(McpManager.instance, 'updateServerPermission')
                        .rejects(new mcpUtils.ConfigWriteRefusedError(reason))

                    await eventHandler.onMcpServerClick({ id, title: 'srv' })

                    sinon.assert.calledOnceWithExactly(showMessage, { type: MessageType.Error, message: reason })
                })
            }

            it('tells the user why a permission change was not saved', async () => {
                sinon.stub(McpManager.instance, 'getToolPerm').returns(McpPermissionType.ask)
                const update = sinon
                    .stub(McpManager.instance, 'updateServerPermission')
                    .rejects(new mcpUtils.ConfigWriteRefusedError(reason))
                await eventHandler.onMcpServerClick({
                    id: 'mcp-permission-change',
                    title: 'srv',
                    optionsValues: { tool1: 'alwaysAllow' },
                })

                await eventHandler.onMcpServerClick({ id: 'save-permission-change' })

                sinon.assert.calledOnce(update)
                sinon.assert.calledOnceWithExactly(showMessage, { type: MessageType.Error, message: reason })
            })

            it('does not try a refused permission change again when an edit form opens', async () => {
                sinon.stub(McpManager.instance, 'getToolPerm').returns(McpPermissionType.ask)
                const update = sinon
                    .stub(McpManager.instance, 'updateServerPermission')
                    .rejects(new mcpUtils.ConfigWriteRefusedError(reason))
                await eventHandler.onMcpServerClick({
                    id: 'mcp-permission-change',
                    title: 'srv',
                    optionsValues: { tool1: 'alwaysAllow' },
                })
                await eventHandler.onMcpServerClick({ id: 'save-permission-change' })

                // Each edit form saves pending permission changes before it opens
                await eventHandler.onMcpServerClick({ id: 'edit-mcp', title: 'srv' })
                await eventHandler.onMcpServerClick({ id: 'save-permission-change' })

                sinon.assert.calledOnce(update)
                sinon.assert.calledOnce(showMessage)
            })

            it('still tries a permission change again that failed for another reason, as before', async () => {
                sinon.stub(McpManager.instance, 'getToolPerm').returns(McpPermissionType.ask)
                const update = sinon.stub(McpManager.instance, 'updateServerPermission')
                update.onFirstCall().rejects(new Error('boom'))
                update.onSecondCall().resolves()
                await eventHandler.onMcpServerClick({
                    id: 'mcp-permission-change',
                    title: 'srv',
                    optionsValues: { tool1: 'alwaysAllow' },
                })
                await eventHandler.onMcpServerClick({ id: 'save-permission-change' })

                await eventHandler.onMcpServerClick({ id: 'save-permission-change' })

                sinon.assert.calledTwice(update)
                sinon.assert.notCalled(showMessage)
            })

            it('tells the user why a server was not deleted for another reason, as Save does', async () => {
                sinon.stub(McpManager.instance, 'removeServer').rejects(new Error('Unexpected end of JSON input'))

                await eventHandler.onMcpServerClick({ id: 'mcp-delete-server', title: 'srv' })

                sinon.assert.calledOnceWithExactly(showMessage, {
                    type: MessageType.Error,
                    message: 'Unexpected end of JSON input',
                })
                expect(features.logging.error.calledWithMatch('Failed to delete MCP server')).to.be.true
            })

            for (const id of ['mcp-enable-server', 'mcp-disable-server']) {
                it(`tells the user why ${id} did not change the server for another reason`, async () => {
                    sinon.stub(McpManager.instance, 'getMcpServerPermissions').returns({ enabled: true, toolPerms: {} })
                    sinon
                        .stub(McpManager.instance, 'updateServerPermission')
                        .rejects(new Error('Unexpected end of JSON input'))

                    await eventHandler.onMcpServerClick({ id, title: 'srv' })

                    sinon.assert.calledOnceWithExactly(showMessage, {
                        type: MessageType.Error,
                        message: 'Unexpected end of JSON input',
                    })
                })

                it(`leaves the stored permission as it is when ${id} is refused`, async () => {
                    const stored = { enabled: id === 'mcp-disable-server', toolPerms: {} }
                    sinon.stub(McpManager.instance, 'getMcpServerPermissions').returns(stored)
                    const update = sinon
                        .stub(McpManager.instance, 'updateServerPermission')
                        .rejects(new mcpUtils.ConfigWriteRefusedError(reason))

                    await eventHandler.onMcpServerClick({ id, title: 'srv' })

                    expect(stored).to.deep.equal({ enabled: id === 'mcp-disable-server', toolPerms: {} })
                    expect(update.firstCall.args[1].enabled).to.equal(id === 'mcp-enable-server')
                })
            }

            it('logs the reason when it cannot be shown', async () => {
                showMessage.rejects(new Error('no window'))
                sinon.stub(McpManager.instance, 'removeServer').rejects(new mcpUtils.ConfigWriteRefusedError(reason))

                const result = await eventHandler.onMcpServerClick({ id: 'mcp-delete-server', title: 'srv' })

                expect(result).to.deep.equal({ id: 'mcp-delete-server' })
                expect(features.logging.error.calledWithMatch(reason)).to.be.true
                expect(features.logging.error.calledWithMatch('Failed to show why the MCP server change')).to.be.true
            })
        })

        describe('the old name of a server renamed on the edit form', () => {
            const saveForm = (name: string) =>
                eventHandler.onMcpServerClick({
                    id: 'save-mcp',
                    optionsValues: {
                        name,
                        transport: 'stdio',
                        command: 'npx',
                        args: [],
                        env_variables: [],
                        timeout: '60',
                        scope: 'global',
                    },
                } as any)

            /** Opens the edit form of server a, then renames it to b on the form while it changes the transport */
            async function renameAToB() {
                await eventHandler.onMcpServerClick({ id: 'edit-mcp', title: 'a' })
                await eventHandler.onMcpServerClick({
                    id: 'change-transport',
                    title: 'b',
                    optionsValues: { name: 'b', transport: 'http', url: 'https://example.com/mcp' },
                } as any)
            }

            beforeEach(async () => {
                // A save adds no server here; these tests check which server a save asks to remove
                const configs = new Map<string, MCPServerConfig>([
                    ['a', { command: 'npx', disabled: false }],
                    ['c', { command: 'npx', disabled: false }],
                ])
                await setupServers(configs, {
                    a: McpServerStatus.ENABLED,
                    c: McpServerStatus.ENABLED,
                })
                sinon.stub(McpManager.instance, 'addServer').resolves()
            })

            it('is the server that a retry of that edit removes after a refused save', async () => {
                const check = sinon.stub(mcpUtils, 'checkAgentConfigWrite')
                check.onFirstCall().rejects(new mcpUtils.ConfigWriteRefusedError('The agent config was not saved'))
                check.onSecondCall().resolves()
                const removeServer = sinon.stub(McpManager.instance, 'removeServer').resolves()
                await renameAToB()

                const refused: any = await saveForm('b')
                await saveForm('b')

                expect(refused.id).to.equal('edit-mcp')
                sinon.assert.calledTwice(check)
                sinon.assert.calledOnceWithExactly(removeServer, 'a')
            })

            const ends = {
                'the server list is shown': () => eventHandler.onListMcpServers({}),
                'the add form is shown': () => eventHandler.onMcpServerClick({ id: 'add-new-mcp' }),
                'nothing else is shown': async () => {},
            }
            for (const [end, show] of Object.entries(ends)) {
                it(`is not removed by a save of another server when ${end} before its edit form`, async () => {
                    sinon.stub(mcpUtils, 'checkAgentConfigWrite').resolves()
                    const removeServer = sinon.stub(McpManager.instance, 'removeServer').resolves()
                    await renameAToB()
                    await show()

                    await eventHandler.onMcpServerClick({ id: 'edit-mcp', title: 'c' })
                    await saveForm('c')

                    sinon.assert.calledOnceWithExactly(removeServer, 'c')
                })
            }

            it('is forgotten when the edit form of another server opens, so a later save of b does not remove a', async () => {
                sinon.stub(mcpUtils, 'checkAgentConfigWrite').resolves()
                const removeServer = sinon.stub(McpManager.instance, 'removeServer').resolves()
                await renameAToB()
                await eventHandler.onMcpServerClick({ id: 'edit-mcp', title: 'c' })

                const form: any = await eventHandler.onMcpServerClick({ id: 'edit-mcp', title: 'b' })
                await saveForm('b')

                // The rename was not saved, so there is no server b to edit
                expect(form.header.status.title).to.equal('Server "b" not found')
                sinon.assert.notCalled(removeServer)
            })
        })

        describe('a rename on the edit form onto the name of another server', () => {
            const serverA: MCPServerConfig = { command: 'npx', args: ['a'], disabled: false }

            for (const status of [McpServerStatus.ENABLED, McpServerStatus.DISABLED]) {
                it(`refuses the name of a server that is ${status} and shows why on the edit form`, async () => {
                    const serverB: MCPServerConfig = {
                        command: 'uvx',
                        args: ['b'],
                        disabled: status === McpServerStatus.DISABLED,
                    }
                    const configs = new Map([
                        ['a', serverA],
                        ['b', serverB],
                    ])
                    await setupServers(configs, { a: McpServerStatus.ENABLED, b: status })

                    await eventHandler.onMcpServerClick({ id: 'edit-mcp', title: 'a' })
                    const result: any = await eventHandler.onMcpServerClick({
                        id: 'change-transport',
                        title: 'b',
                        optionsValues: { name: 'b', transport: 'http', url: 'https://example.com/mcp' },
                    } as any)

                    expect(result.id).to.equal('edit-mcp')
                    expect(result.header.title).to.equal('Edit MCP Server')
                    expect(result.header.status).to.deep.equal({
                        title: 'Server name "b" already exists',
                        icon: 'cancel-circle',
                        status: 'error',
                    })
                })
            }

            it('refuses a name that another server is stored under after sanitizing', async () => {
                const configs = new Map<string, MCPServerConfig>([
                    ['a', serverA],
                    ['myserver', { command: 'uvx', disabled: false }],
                ])
                await setupServers(configs, { a: McpServerStatus.ENABLED, myserver: McpServerStatus.ENABLED })

                await eventHandler.onMcpServerClick({ id: 'edit-mcp', title: 'a' })
                const result: any = await eventHandler.onMcpServerClick({
                    id: 'change-transport',
                    title: 'my server',
                    optionsValues: { name: 'my server', transport: 'http', url: 'https://example.com/mcp' },
                } as any)

                expect(result.header.status.title).to.equal('Server name "my server" already exists')
            })

            it('still renames a server to another spelling of its own sanitized name', async () => {
                await setupServers(new Map<string, MCPServerConfig>([['myserver', serverA]]), {
                    myserver: McpServerStatus.ENABLED,
                })
                sinon.stub(mcpUtils, 'checkAgentConfigWrite').resolves()
                const removeServer = sinon.stub(McpManager.instance, 'removeServer').resolves()
                const addServer = sinon.stub(McpManager.instance, 'addServer').resolves()

                await eventHandler.onMcpServerClick({ id: 'edit-mcp', title: 'myserver' })
                const form: any = await eventHandler.onMcpServerClick({
                    id: 'change-transport',
                    title: 'my server',
                    optionsValues: { name: 'my server', transport: 'http', url: 'https://example.com/mcp' },
                } as any)
                await eventHandler.onMcpServerClick({
                    id: 'save-mcp',
                    optionsValues: {
                        name: 'my server',
                        transport: 'http',
                        url: 'https://example.com/mcp',
                        timeout: '60',
                    },
                } as any)

                expect(form.header.status).to.deep.equal({})
                sinon.assert.calledOnceWithExactly(removeServer, 'myserver')
                sinon.assert.calledOnce(addServer)
                expect(addServer.firstCall.args[0]).to.equal('my server')
            })

            describe('by Save alone', () => {
                const saveAs = (name: string) =>
                    eventHandler.onMcpServerClick({
                        id: 'save-mcp',
                        optionsValues: { name, transport: 'stdio', command: 'npx', timeout: '60', scope: 'global' },
                    } as any)

                for (const [target, stored, status] of [
                    ['b', 'b', McpServerStatus.DISABLED],
                    ['b', 'b', McpServerStatus.FAILED],
                    ['my server', 'myserver', McpServerStatus.ENABLED],
                ] as const) {
                    it(`refuses "${target}" when the server "${stored}" is ${status}`, async () => {
                        const configs = new Map<string, MCPServerConfig>([
                            ['a', serverA],
                            [stored, { command: 'uvx', disabled: status === McpServerStatus.DISABLED }],
                        ])
                        await setupServers(configs, { a: McpServerStatus.ENABLED, [stored]: status })
                        const removeServer = sinon.stub(McpManager.instance, 'removeServer').resolves()
                        const addServer = sinon.stub(McpManager.instance, 'addServer').resolves()
                        await eventHandler.onMcpServerClick({ id: 'edit-mcp', title: 'a' })

                        const result: any = await saveAs(target)

                        expect(result.id).to.equal('edit-mcp')
                        expect(result.header.status.title).to.equal(`Server name "${target}" already exists`)
                        sinon.assert.notCalled(removeServer)
                        sinon.assert.notCalled(addServer)
                    })
                }

                it('saves a server that keeps its name', async () => {
                    await setupServers(new Map([['a', serverA]]), { a: McpServerStatus.ENABLED })
                    sinon.stub(mcpUtils, 'checkAgentConfigWrite').resolves()
                    const removeServer = sinon.stub(McpManager.instance, 'removeServer').resolves()
                    const addServer = sinon.stub(McpManager.instance, 'addServer').resolves()
                    await eventHandler.onMcpServerClick({ id: 'edit-mcp', title: 'a' })

                    await saveAs('a')

                    sinon.assert.calledOnceWithExactly(removeServer, 'a')
                    sinon.assert.calledOnce(addServer)
                })
            })

            describe('a new server on the add form', () => {
                const addAs = (name: string) =>
                    eventHandler.onMcpServerClick({
                        id: 'save-mcp',
                        optionsValues: { name, transport: 'stdio', command: 'npx', timeout: '60', scope: 'global' },
                    } as any)

                it('is refused under a name that sanitizes to the name of an enabled server', async () => {
                    await setupServers(new Map([['myserver', serverA]]), { myserver: McpServerStatus.ENABLED })
                    const addServer = sinon.stub(McpManager.instance, 'addServer').resolves()

                    const result: any = await addAs('my server')

                    expect(result.header.status.title).to.equal('Server name "my server" already exists')
                    sinon.assert.notCalled(addServer)
                })

                for (const [target, stored, status] of [
                    ['a', 'a', McpServerStatus.DISABLED],
                    ['my server', 'myserver', McpServerStatus.DISABLED],
                    ['a', 'a', McpServerStatus.FAILED],
                ] as const) {
                    it(`is refused under "${target}" when a loaded server "${stored}" is ${status}`, async () => {
                        await setupServers(new Map([[stored, { ...serverA, disabled: true }]]), { [stored]: status })
                        sinon.stub(mcpUtils, 'checkAgentConfigWrite').resolves()
                        const addServer = sinon.stub(McpManager.instance, 'addServer').resolves()

                        const result: any = await addAs(target)

                        expect(result.header.status.title).to.equal(`Server name "${target}" already exists`)
                        sinon.assert.notCalled(addServer)
                    })
                }

                it('may be saved again under its name after it was added by this form and failed to start', async () => {
                    const configs = new Map<string, MCPServerConfig>()
                    await setupServers(configs, {})
                    const mgr = McpManager.instance
                    sinon.stub(mcpUtils, 'checkAgentConfigWrite').resolves()
                    sinon.stub(mgr, 'removeServerFromConfigFile').resolves()
                    // The add leaves the server in memory as FAILED
                    const addServer = sinon.stub(mgr, 'addServer').callsFake(async () => {
                        configs.set('a', serverA)
                        mgr.getAllServerStates().set('a', {
                            status: McpServerStatus.FAILED,
                            toolsCount: 0,
                            lastError: 'spawn npx ENOENT',
                        })
                    })

                    const failed: any = await addAs('a')
                    await addAs('a')

                    expect(failed.id).to.equal('add-new-mcp')
                    sinon.assert.calledTwice(addServer)
                })

                it('may be saved again under its name after it was added by this form and its consent was denied', async () => {
                    const configs = new Map<string, MCPServerConfig>()
                    await setupServers(configs, {})
                    const mgr = McpManager.instance
                    sinon.stub(mcpUtils, 'checkAgentConfigWrite').resolves()
                    sinon.stub(mgr, 'removeServerFromConfigFile').resolves()
                    // A Deny leaves the server in memory as DISABLED, with the reason that the form shows
                    const addServer = sinon.stub(mgr, 'addServer').callsFake(async () => {
                        configs.set('a', serverA)
                        mgr.getAllServerStates().set('a', {
                            status: McpServerStatus.DISABLED,
                            toolsCount: 0,
                            lastError: 'consent not granted',
                        })
                    })

                    const denied: any = await addAs('a')
                    const again: any = await addAs('a')

                    expect(denied.id).to.equal('add-new-mcp')
                    expect(denied.header.status.title).to.equal('consent not granted')
                    sinon.assert.calledTwice(addServer)
                    expect(again.header.status.title).to.equal('consent not granted')
                })

                it('is refused under the name of a failed add after another config file loaded a failed server of that name', async () => {
                    const configs = new Map<string, MCPServerConfig>()
                    await setupServers(configs, {})
                    const mgr = McpManager.instance
                    sinon.stub(mcpUtils, 'checkAgentConfigWrite').resolves()
                    sinon.stub(mgr, 'removeServerFromConfigFile').resolves()
                    const failedState = { status: McpServerStatus.FAILED, toolsCount: 0, lastError: 'spawn npx ENOENT' }
                    const addServer = sinon.stub(mgr, 'addServer').callsFake(async () => {
                        configs.set('a', { ...serverA })
                        mgr.getAllServerStates().set('a', failedState)
                    })
                    await addAs('a')
                    // A workspace config file then loads its own server "a", which also fails to start
                    configs.set('a', { ...serverA, __configPath__: '/fake/workspace/.amazonq/agents/default.json' })
                    mgr.getAllServerStates().set('a', failedState)

                    const result: any = await addAs('a')

                    expect(result.header.status.title).to.equal('Server name "a" already exists')
                    sinon.assert.calledOnce(addServer)
                })
            })

            it('then saves nothing under that name, and removes nothing', async () => {
                const configs = new Map<string, MCPServerConfig>([
                    ['a', serverA],
                    ['b', { command: 'uvx', disabled: false }],
                ])
                await setupServers(configs, { a: McpServerStatus.ENABLED, b: McpServerStatus.ENABLED })
                const removeServer = sinon.stub(McpManager.instance, 'removeServer').resolves()
                const addServer = sinon.stub(McpManager.instance, 'addServer').resolves()
                await eventHandler.onMcpServerClick({ id: 'edit-mcp', title: 'a' })
                await eventHandler.onMcpServerClick({
                    id: 'change-transport',
                    title: 'b',
                    optionsValues: { name: 'b', transport: 'http', url: 'https://example.com/mcp' },
                } as any)

                const result: any = await eventHandler.onMcpServerClick({
                    id: 'save-mcp',
                    optionsValues: { name: 'b', transport: 'http', url: 'https://example.com/mcp', timeout: '60' },
                } as any)

                expect(result.id).to.equal('edit-mcp')
                expect(result.header.status.title).to.equal('Server name "b" already exists')
                sinon.assert.notCalled(removeServer)
                sinon.assert.notCalled(addServer)
            })
        })

        describe('servers held back by the workspace trust check', () => {
            const trustHoldCases = [
                {
                    trust: 'restricted',
                    hold: 'waiting',
                    reason: 'Waiting for workspace trust. Trust this project in your IDE to start it.',
                },
                { trust: 'prompt', hold: 'waiting', reason: 'Waiting for you to allow this folder.' },
                {
                    trust: 'prompt',
                    hold: 'declined',
                    reason: 'Not allowed in this folder. Refresh the server list to choose again.',
                },
                { trust: 'trusted', hold: 'waiting', reason: 'Waiting for workspace trust.' },
            ] as const

            for (const { trust, hold, reason } of trustHoldCases) {
                it(`lists a ${hold} server in ${trust} mode with what starts it`, async () => {
                    await setupServers(new Map([['held', { command: 'npx', disabled: false }]]), {
                        held: McpServerStatus.DISABLED,
                    })
                    sinon.stub(McpManager.instance, 'getTrustHold').returns(hold)
                    sinon.stub(McpManager.instance, 'getWorkspaceTrust').returns(trust)

                    const result = await eventHandler.onListMcpServers({})

                    expect(result.list.map(group => group.groupName)).to.deep.equal(['Waiting for trust'])
                    expect(result.list[0].children?.[0].description).to.equal(reason)
                })
            }

            it('shows the reason as a warning when opening a held server', async () => {
                await setupServers(
                    new Map([['held', { command: 'npx', disabled: false }]]),
                    { held: McpServerStatus.DISABLED },
                    { held: 'Waiting for workspace trust' }
                )
                sinon.stub(McpManager.instance, 'getTrustHold').returns('waiting')
                sinon.stub(McpManager.instance, 'getWorkspaceTrust').returns('restricted')

                const result = await eventHandler.onMcpServerClick({ id: 'open-mcp-server', title: 'held' })

                expect(result.header.status).to.deep.equal({
                    title: 'Waiting for workspace trust. Trust this project in your IDE to start it.',
                    icon: 'warning',
                    status: 'warning',
                })
            })

            describe('saving a server that the trust check holds back', () => {
                const saveParams = {
                    id: 'save-mcp',
                    optionsValues: {
                        name: 'held',
                        transport: 'stdio',
                        command: 'npx',
                        args: [],
                        env_variables: [],
                        timeout: '60',
                        scope: 'global',
                    },
                } as any

                async function save(hold: 'waiting' | undefined, lastError: string) {
                    const configs = new Map<string, MCPServerConfig>()
                    await setupServers(configs, {})
                    const mgr = McpManager.instance
                    sinon.stub(mgr, 'getTrustHold').returns(hold)
                    sinon.stub(mgr, 'getWorkspaceTrust').returns('restricted')
                    // The server exists once the add form has added it
                    sinon.stub(mgr, 'addServer').callsFake(async () => {
                        configs.set('held', { command: 'npx', disabled: false })
                        mgr.getAllServerStates().set('held', {
                            status: McpServerStatus.DISABLED,
                            toolsCount: 0,
                            lastError,
                        })
                    })
                    const removeFromFile = sinon.stub(mgr, 'removeServerFromConfigFile').resolves()
                    const result = await eventHandler.onMcpServerClick(saveParams)
                    return { result, removeFromFile }
                }

                it('keeps the saved server and shows why it is not running yet', async () => {
                    const { result, removeFromFile } = await save('waiting', 'Waiting for workspace trust')

                    sinon.assert.notCalled(removeFromFile)
                    expect(result.header.status).to.deep.equal({
                        title: 'Waiting for workspace trust. Trust this project in your IDE to start it.',
                        icon: 'warning',
                        status: 'warning',
                    })
                })

                it('still removes a server that failed to start', async () => {
                    const { removeFromFile } = await save(undefined, 'spawn npx ENOENT')

                    sinon.assert.calledOnceWithExactly(removeFromFile, 'held')
                })
            })

            for (const registry of [false, true]) {
                it(`shows a held server as a warning with a normal Save when editing it${registry ? ' from a registry' : ''}`, async () => {
                    await setupServers(
                        new Map([['held', { command: 'npx', disabled: false }]]),
                        { held: McpServerStatus.DISABLED },
                        { held: 'Waiting for workspace trust' }
                    )
                    const mgr = McpManager.instance
                    sinon.stub(mgr, 'getTrustHold').returns('waiting')
                    sinon.stub(mgr, 'getWorkspaceTrust').returns('restricted')
                    sinon.stub(mgr, 'getRegistryService').returns({ isRegistryActive: () => registry } as any)

                    const result: any = await eventHandler.onMcpServerClick({ id: 'edit-mcp', title: 'held' })

                    expect(result.header.status.status).to.equal('warning')
                    expect(result.filterActions.find((a: any) => a.id === 'save-mcp').status).to.equal('primary')
                    if (registry) {
                        // Disable and delete stay available from the details menu
                        expect(result.header.actions.map((a: any) => a.id)).to.deep.equal(['mcp-details-menu'])
                    }
                })
            }

            it('keeps a server the user disabled in Disabled', async () => {
                await setupServers(new Map([['held', { command: 'npx', disabled: true }]]), {
                    held: McpServerStatus.DISABLED,
                })
                sinon.stub(McpManager.instance, 'getTrustHold').returns('waiting')

                const result = await eventHandler.onListMcpServers({})

                expect(result.list.map(group => group.groupName)).to.deep.equal(['Disabled'])
            })

            it('lists held servers after active ones and before denied and disabled ones', async () => {
                const configs = new Map([
                    ['allowed', { command: 'node', disabled: false }],
                    ['held', { command: 'npx', disabled: false }],
                    ['denied', { command: 'node', disabled: false }],
                    ['disabled', { command: 'node', disabled: true }],
                ])
                await setupServers(
                    configs,
                    {
                        allowed: McpServerStatus.ENABLED,
                        held: McpServerStatus.DISABLED,
                        denied: McpServerStatus.DISABLED,
                        disabled: McpServerStatus.DISABLED,
                    },
                    { denied: 'consent not granted' }
                )
                sinon
                    .stub(McpManager.instance, 'getTrustHold')
                    .callsFake(name => (name === 'held' ? 'waiting' : undefined))
                sinon.stub(McpManager.instance, 'getWorkspaceTrust').returns('restricted')

                const result = await eventHandler.onListMcpServers({})

                expect(
                    result.list.map(group => [group.groupName, group.children?.map(item => item.title)])
                ).to.deep.equal([
                    ['Active', ['allowed']],
                    ['Waiting for trust', ['held']],
                    ['Denied', ['denied']],
                    ['Disabled', ['disabled']],
                ])
            })
        })

        it('does not label other runtime-disabled states as consent denial', async () => {
            await setupServers(new Map([['disabled', { command: 'node', disabled: false }]]), {
                disabled: McpServerStatus.DISABLED,
            })

            const result = await eventHandler.onListMcpServers({})

            expect(result.list.map(group => group.groupName)).to.deep.equal(['Disabled'])
        })
    })

    describe('folders declined in the folder prompt', () => {
        beforeEach(async () => {
            sinon.stub(mcpUtils, 'loadAgentConfig').resolves({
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
            await McpManager.init([], features)
        })

        it('are asked again when the user refreshes the server list', async () => {
            const clear = sinon.spy(McpManager.instance, 'clearDeclinedFolders')
            sinon.stub(McpManager.instance, 'reinitializeMcpServers').resolves()

            await eventHandler.onMcpServerClick({ id: 'refresh-mcp-list' })

            expect(clear.calledOnce).to.be.true
        })

        it('are asked again when the user enables a server', async () => {
            const clear = sinon.spy(McpManager.instance, 'clearDeclinedFolders')
            sinon
                .stub(McpManager.instance, 'getAllServerConfigs')
                .returns(new Map([['svc', { command: 'node', __configPath__: '/fake/home/mcp.json' }]]))
            sinon.stub(McpManager.instance, 'getMcpServerPermissions').returns({ enabled: false, toolPerms: {} })
            const update = sinon.stub(McpManager.instance, 'updateServerPermission').resolves()

            await eventHandler.onMcpServerClick({ id: 'mcp-enable-server', title: 'svc' })

            expect(clear.calledOnce).to.be.true
            expect(clear.calledBefore(update)).to.be.true
        })

        const forgetActionShown = async () => {
            const result: any = await eventHandler.onListMcpServers({})
            return (result.header?.actions ?? []).some((a: any) => a.id === 'forget-mcp-folder-approvals')
        }

        it('offers to forget allowed folders only while Amazon Q asks about folders itself', async () => {
            const trust = sinon.stub(McpManager.instance, 'getWorkspaceTrust').returns('prompt')
            expect(await forgetActionShown()).to.be.true

            trust.returns('trusted')
            expect(await forgetActionShown()).to.be.false
            trust.returns('restricted')
            expect(await forgetActionShown()).to.be.false
        })

        it('re-checks servers when the folder approval file changes', async () => {
            const watch = sinon.stub(ChokidarFileWatcher.prototype, 'watchPaths')
            const changed = sinon.stub(McpManager.instance, 'onFolderApprovalsChanged').resolves()
            const mkdir = features.workspace.fs.mkdir as sinon.SinonStub
            mkdir.resetHistory()
            new McpEventHandler(features, telemetryService)
            await new Promise(resolve => setImmediate(resolve))

            // The folder is created first, because the watcher reports nothing for a file in a missing folder
            const file = getFolderApprovalsPath(features.workspace) as string
            expect(mkdir.calledWith(require('path').dirname(file), { recursive: true })).to.be.true
            const call = watch.getCalls().find(c => c.args[0][0] === file)
            expect(call && mkdir.firstCall.calledBefore(call)).to.be.true
            expect(call?.args[2]).to.deep.equal({ includeUnlink: true })
            call!.args[1]('changed')
            expect(changed.calledOnce).to.be.true
        })

        it('still watches the folder approval file when its folder cannot be created', async () => {
            const watch = sinon.stub(ChokidarFileWatcher.prototype, 'watchPaths')
            ;(features.workspace.fs.mkdir as sinon.SinonStub).rejects(new Error('read-only file system'))
            new McpEventHandler(features, telemetryService)
            await new Promise(resolve => setImmediate(resolve))

            const file = getFolderApprovalsPath(features.workspace)
            expect(watch.getCalls().some(c => c.args[0][0] === file)).to.be.true
        })

        it('does not start watching the folder approval file after it was disposed', async () => {
            const watch = sinon.stub(ChokidarFileWatcher.prototype, 'watchPaths')
            new McpEventHandler(features, telemetryService).dispose()
            await new Promise(resolve => setImmediate(resolve))

            const file = getFolderApprovalsPath(features.workspace)
            expect(watch.getCalls().some(c => c.args[0][0] === file)).to.be.false
        })

        it('watches the config files of a workspace folder added after startup', async () => {
            const watch = sinon.stub(ChokidarFileWatcher.prototype, 'watchPaths')
            const folders = features.workspace.getAllWorkspaceFolders as sinon.SinonStub
            folders.returns([])
            const handler = new McpEventHandler(features, telemetryService)
            const added = require('path').join('/added', '.amazonq', 'agents', 'default.json')
            const watched = () => watch.getCalls().some(c => c.args[0].includes(added))
            expect(watched()).to.be.false

            folders.returns([{ uri: '/added' }])
            handler.onWorkspaceFoldersChanged()

            expect(watched()).to.be.true
        })

        describe('forgetting allowed folders', () => {
            let showMessageRequest: sinon.SinonStub
            let showMessage: sinon.SinonStub

            beforeEach(() => {
                showMessageRequest = sinon.stub()
                showMessage = sinon.stub().resolves()
                features.lsp.window = { showMessageRequest, showMessage }
            })

            afterEach(() => {
                delete features.lsp.window
            })

            it('forgets after the user confirms and asks the chat client to list the servers again', async () => {
                showMessageRequest.resolves({ title: 'Forget allowed folders' })
                const forget = sinon.stub(McpManager.instance, 'forgetFolderApprovals').resolves(true)

                const result = await eventHandler.onMcpServerClick({ id: 'forget-mcp-folder-approvals' })

                expect(showMessageRequest.firstCall.args[0].message).to.include('stop')
                expect(forget.calledOnce).to.be.true
                expect(showMessage.called).to.be.false
                expect(result).to.deep.equal({ id: 'update-mcp-list' })
            })

            it('forgets nothing when the user cancels or dismisses the confirmation', async () => {
                const forget = sinon.stub(McpManager.instance, 'forgetFolderApprovals').resolves(true)
                showMessageRequest.onFirstCall().resolves({ title: 'Cancel' })
                showMessageRequest.onSecondCall().resolves(null)
                showMessageRequest.onThirdCall().rejects(new Error('no dialog'))

                for (let i = 0; i < 3; i++) {
                    await eventHandler.onMcpServerClick({ id: 'forget-mcp-folder-approvals' })
                }

                expect(forget.called).to.be.false
            })

            it('tells the user when the saved approvals could not be cleared', async () => {
                showMessageRequest.resolves({ title: 'Forget allowed folders' })
                sinon.stub(McpManager.instance, 'forgetFolderApprovals').resolves(false)

                await eventHandler.onMcpServerClick({ id: 'forget-mcp-folder-approvals' })

                expect(showMessage.calledOnce).to.be.true
                expect(showMessage.firstCall.args[0].message).to.include(
                    getFolderApprovalsPath(features.workspace) as string
                )
            })

            it('tells the user when forgetting fails', async () => {
                showMessageRequest.resolves({ title: 'Forget allowed folders' })
                sinon.stub(McpManager.instance, 'forgetFolderApprovals').rejects(new Error('boom'))

                await eventHandler.onMcpServerClick({ id: 'forget-mcp-folder-approvals' })

                expect(showMessage.calledOnce).to.be.true
            })
        })
    })

    describe('installing a registry server', () => {
        const localServer: McpRegistryServer = {
            name: 'docs-server',
            description: 'Searches the team docs',
            version: '1.2.3',
            packages: [
                {
                    registryType: 'npm',
                    registryBaseUrl: 'https://npm.example.com',
                    identifier: '@example/docs-server',
                    transport: { type: 'stdio' },
                    runtimeArguments: [{ type: 'positional', value: '--prefer-offline' }],
                    packageArguments: [{ type: 'positional', value: '--read-only' }],
                    environmentVariables: [{ name: 'DOCS_REGION', value: 'us-east-1' }],
                },
            ],
        }
        const localArgs = ['-y', '--prefer-offline', '@example/docs-server@1.2.3', '--read-only']
        const localEnv = { NPM_CONFIG_REGISTRY: 'https://npm.example.com', DOCS_REGION: 'us-east-1' }
        const remoteServer: McpRegistryServer = {
            name: 'remote-docs',
            description: 'Hosted docs search',
            version: '2.0.0',
            remotes: [
                {
                    type: 'streamable-http',
                    url: 'https://mcp.example.com/docs',
                    headers: [{ name: 'X-Team', value: 'docs' }],
                },
            ],
        }
        const plainServer: McpRegistryServer = {
            name: 'plain-server',
            description: 'A server with no index, variables or headers',
            version: '0.1.0',
            packages: [{ registryType: 'pypi', identifier: 'plain-server', transport: { type: 'stdio' } }],
        }
        const plainRemoteServer: McpRegistryServer = {
            name: 'plain-remote',
            description: 'A remote server with no headers',
            version: '1.0.0',
            remotes: [{ type: 'sse', url: 'https://mcp.example.com/sse' }],
        }

        let addRegistryServer: sinon.SinonStub
        let recordApproval: sinon.SinonStub
        let registryServers: Map<string, McpRegistryServer>

        const field = (view: any, id: string) => view.filterOptions.find((option: any) => option.id === id)
        const rows = (view: any, id: string) => field(view, id).value.map((row: any) => row.value)
        // The configuration that the status shows in a code span on one line
        const reviewJson = (view: any) => {
            const match = /^(`+)([^\n]*)\1$/.exec(view.header.status.description)
            expect(match, 'the status shows the configuration in a code span on one line').to.not.be.null
            return JSON.parse(match![2])
        }
        const preview = (title: string) => eventHandler.onMcpServerClick({ id: 'install-registry-server', title })
        const confirm = (title: string) =>
            eventHandler.onMcpServerClick({ id: 'confirm-install-registry-server', title })

        beforeEach(async () => {
            sinon.stub(ProfileStatusMonitor, 'getMcpState').returns(true)
            const mgr = await McpManager.init([], features)
            registryServers = new Map(
                [localServer, remoteServer, plainServer, plainRemoteServer].map(server => [
                    server.name,
                    JSON.parse(JSON.stringify(server)),
                ])
            )
            sinon.stub(mgr, 'getRegistryService').returns({
                isRegistryActive: () => true,
                getInMemoryRegistry: () => ({
                    servers: [...registryServers.values()],
                    lastFetched: new Date(),
                    url: 'https://registry.example.com/registry.json',
                }),
                getServerByName: (name: string) => registryServers.get(name),
            } as any)
            sinon.stub(mgr, 'getAllServerConfigs').returns(new Map())
            sinon.stub(mgr, 'getAllToolsWithPermissions').returns([])
            addRegistryServer = sinon.stub(mgr, 'addRegistryServer').resolves()
            recordApproval = sinon.stub(mgr, 'recordRegistryServerApproval').resolves()
        })

        it('shows the command, arguments and environment variables of a local server before installing it', async () => {
            const view = await preview('docs-server 1.2.3')

            sinon.assert.notCalled(addRegistryServer)
            expect(view.id).to.equal('add-new-mcp')
            expect(view.isMcpRegistry).to.be.true
            expect(view.header.title).to.equal('Install MCP Server')
            expect(view.header.status).to.include({
                title: 'Installing this server runs this command on your computer:',
                status: 'info',
            })
            // The status shows the whole configuration as text, so no long value is cut off
            expect(reviewJson(view)).to.deep.equal({ command: 'npx', args: localArgs, env: localEnv })
            expect(field(view, 'args').value.every((row: any) => row.persistent === true)).to.be.true
            expect(field(view, 'name').value).to.equal('docs-server')
            expect(field(view, 'version').value).to.equal('1.2.3')
            expect(field(view, 'transport').value).to.equal('stdio')
            expect(field(view, 'command').value).to.equal('npx')
            expect(rows(view, 'args')).to.deep.equal(localArgs.map(arg => ({ arg_key: arg })))
            expect(rows(view, 'env_variables')).to.deep.equal(
                Object.entries(localEnv).map(([name, value]) => ({ env_var_name: name, env_var_value: value }))
            )
            expect(field(view, 'url')).to.be.undefined
            expect(view.filterOptions.every((option: any) => option.disabled === true)).to.be.true
            expect(view.filterActions.map((action: any) => action.id)).to.deep.equal([
                'cancel-mcp',
                'confirm-install-registry-server',
            ])
        })

        it('shows the URL and headers of a remote server before installing it', async () => {
            const view = await preview('remote-docs 2.0.0')

            sinon.assert.notCalled(addRegistryServer)
            expect(view.header.title).to.equal('Install MCP Server')
            expect(view.header.status).to.include({
                title: 'Installing this server connects Amazon Q to this URL:',
                status: 'info',
            })
            expect(reviewJson(view)).to.deep.equal({
                url: 'https://mcp.example.com/docs',
                headers: { 'X-Team': 'docs' },
            })
            expect(field(view, 'transport').value).to.equal('http')
            expect(field(view, 'url').value).to.equal('https://mcp.example.com/docs')
            expect(rows(view, 'headers')).to.deep.equal([{ key: 'X-Team', value: 'docs' }])
            expect(field(view, 'command')).to.be.undefined
            expect(field(view, 'args')).to.be.undefined
            expect(view.filterOptions.every((option: any) => option.disabled === true)).to.be.true
        })

        it('leaves out the environment variables and headers when a server has none', async () => {
            const local = await preview('plain-server 0.1.0')
            expect(field(local, 'command').value).to.equal('uvx')
            expect(rows(local, 'args')).to.deep.equal([{ arg_key: 'plain-server@0.1.0' }])
            expect(field(local, 'env_variables')).to.be.undefined

            const remote = await preview('plain-remote 1.0.0')
            expect(field(remote, 'url').value).to.equal('https://mcp.example.com/sse')
            expect(field(remote, 'headers')).to.be.undefined
        })

        it('shows the review text and the whole configuration in the header of the preview', async () => {
            const local = await preview('docs-server 1.2.3')
            const remote = await preview('remote-docs 2.0.0')

            expect(local.header).to.deep.equal({
                title: 'Install MCP Server',
                description:
                    'Review this server before you install it. If the registry changes it later, Amazon Q asks you again before the server starts.',
                status: {
                    title: 'Installing this server runs this command on your computer:',
                    description:
                        '`{ "command": "npx", "args": [ "-y", "--prefer-offline", "@example/docs-server@1.2.3", ' +
                        '"--read-only" ], "env": { "DOCS_REGION": "us-east-1", ' +
                        '"NPM_CONFIG_REGISTRY": "https://npm.example.com" } }`',
                    icon: 'info',
                    status: 'info',
                },
            })
            expect(remote.header.status).to.deep.equal({
                title: 'Installing this server connects Amazon Q to this URL:',
                description: '`{ "url": "https://mcp.example.com/docs", "headers": { "X-Team": "docs" } }`',
                icon: 'info',
                status: 'info',
            })
        })

        it('shows a warning status when the registry changed the server after the preview', async () => {
            await preview('docs-server 1.2.3')
            registryServers.get('docs-server')!.version = '1.2.4'

            const view = await confirm('docs-server')

            expect(view.header.status).to.include({
                title: 'This server changed in the registry. Review it again before you install it.',
                icon: 'warning',
                status: 'warning',
            })
            expect(view.header.status.description).to.include('"@example/docs-server@1.2.4"')
        })

        it('shows a long value in full and hidden characters as escapes in the status text', async () => {
            const longIndex = `https://npm.example.com/${'a'.repeat(300)}`
            const server = registryServers.get('docs-server')!
            server.packages![0].registryBaseUrl = longIndex
            server.packages![0].packageArguments!.push({ type: 'positional', value: 'a\u202Eb' })

            const view = await preview('docs-server 1.2.3')

            const description: string = view.header.status.description
            expect(description).to.include(longIndex)
            expect(description).to.not.include('\u202E')
            expect(description).to.include('a\\u202eb')
            expect(reviewJson(view).env.NPM_CONFIG_REGISTRY).to.equal(longIndex)
        })

        it('shows hidden characters in the fields as escapes, and installs the previewed values', async () => {
            const server = registryServers.get('docs-server')!
            server.packages![0].packageArguments!.push({ type: 'positional', value: 'a\u202Eb' })
            server.packages![0].packageArguments!.push({ type: 'positional', value: 'c\u2029d' })
            server.packages![0].environmentVariables!.push({ name: 'DOCS\u200BNAME', value: 'x\ny' })

            const view = await preview('docs-server 1.2.3')

            expect(rows(view, 'args').map((row: any) => row.arg_key)).to.include('a\\u202eb')
            expect(rows(view, 'args').map((row: any) => row.arg_key)).to.include('c\\u2029d')
            expect(rows(view, 'env_variables')).to.deep.include({
                env_var_name: 'DOCS\\u200bNAME',
                env_var_value: 'x\\u000ay',
            })
            expect(JSON.stringify(view.filterOptions)).to.not.match(/[\u202E\u200B\n\u2028\u2029]/)

            await confirm('docs-server')
            const [, config] = addRegistryServer.firstCall.args
            expect(config.args).to.include('a\u202Eb')
            expect(config.env).to.include({ 'DOCS\u200BNAME': 'x\ny' })
        })

        it('installs a server whose name holds a hidden character when Install sends the escaped Name field', async () => {
            const name = 'docs\u200Bserver'
            registryServers.set(name, { ...JSON.parse(JSON.stringify(localServer)), name })

            const view = await preview(`${name} 1.2.3`)
            const shownName = field(view, 'name').value
            expect(shownName).to.equal('docs\\u200bserver')

            // The chat client sends the value of the Name field as the title of the Install click
            await confirm(shownName)

            sinon.assert.calledOnce(recordApproval)
            sinon.assert.calledOnce(addRegistryServer)
            expect(addRegistryServer.firstCall.args[0]).to.equal(name)
            expect(recordApproval.firstCall.args[0]).to.equal(name)
        })

        it('does not take the escaped name of another server for the previewed one', async () => {
            const name = 'docs\u200Bserver'
            registryServers.set(name, { ...JSON.parse(JSON.stringify(localServer)), name })
            await preview('docs-server 1.2.3')

            const view: any = await confirm('docs\\u200bserver')

            sinon.assert.notCalled(addRegistryServer)
            sinon.assert.notCalled(recordApproval)
            // The escaped text names no registry server, so the registry list shows
            expect(view.id).to.equal('add-new-mcp')
            expect(view.isMcpRegistry).to.be.true
            expect(view.header.description).to.equal('Select a server from the registry')
        })

        it('shows the preview again with a warning when Install sends the escaped name of a server that the registry changed', async () => {
            const name = 'docs\u200Bserver'
            registryServers.set(name, { ...JSON.parse(JSON.stringify(localServer)), name })
            const shownName = field(await preview(`${name} 1.2.3`), 'name').value
            registryServers.get(name)!.version = '1.2.4'

            const view: any = await confirm(shownName)

            sinon.assert.notCalled(addRegistryServer)
            sinon.assert.notCalled(recordApproval)
            expect(field(view, 'name').value).to.equal('docs\\u200bserver')
            expect(view.header.status).to.include({
                title: 'This server changed in the registry. Review it again before you install it.',
                status: 'warning',
            })
            expect(view.header.status.description).to.include('"@example/docs-server@1.2.4"')
        })

        it('shows hidden characters in the URL and header fields of a remote server as escapes', async () => {
            const server = registryServers.get('remote-docs')!
            server.remotes![0].url = 'https://mcp.example.com/do\u202Ecs'
            server.remotes![0].headers!.push({ name: 'X-\u200BTeam', value: 'a\u2028b' })

            const view = await preview('remote-docs 2.0.0')

            expect(field(view, 'url').value).to.equal('https://mcp.example.com/do\\u202ecs')
            expect(rows(view, 'headers')).to.deep.include({ key: 'X-\\u200bTeam', value: 'a\\u2028b' })
        })

        it('shows an environment variable value that is not a string as its JSON text, and installs it', async () => {
            // The registry validator does not check the type of a value
            registryServers.get('docs-server')!.packages![0].environmentVariables = [
                { name: 'PORT', value: 8080 as unknown as string },
            ]

            const view = await preview('docs-server 1.2.3')

            expect(rows(view, 'env_variables')).to.deep.equal([
                { env_var_name: 'NPM_CONFIG_REGISTRY', env_var_value: 'https://npm.example.com' },
                { env_var_name: 'PORT', env_var_value: '8080' },
            ])
            expect(reviewJson(view).env.PORT).to.equal(8080)

            await confirm('docs-server')
            sinon.assert.calledOnce(addRegistryServer)
            expect(addRegistryServer.firstCall.args[1].env.PORT).to.equal(8080)
        })

        it('keeps backticks, markdown and HTML in a value as text in the code span', async () => {
            const values = [
                'a```b',
                '````',
                '[docs](https://other.example.com)',
                '<b>bold</b>',
                '<span>',
                'a&quot;, "b',
            ]
            registryServers
                .get('docs-server')!
                .packages![0].packageArguments!.push(...values.map(value => ({ type: 'positional' as const, value })))

            const view = await preview('docs-server 1.2.3')

            const description: string = view.header.status.description
            expect(description.startsWith('`````{')).to.be.true
            expect(description.endsWith('}`````')).to.be.true
            // The status has these characters only as escapes
            expect(description).to.not.match(/[<>&]/)
            expect(reviewJson(view).args.slice(-values.length)).to.deep.equal(values)
        })

        it('installs the previewed server when the user confirms, and only once', async () => {
            await preview('docs-server 1.2.3')
            const result = await confirm('docs-server')

            sinon.assert.calledOnce(addRegistryServer)
            const [name, config, agentPath] = addRegistryServer.firstCall.args
            expect(name).to.equal('docs-server')
            expect(config).to.deep.equal({ command: 'npx', args: localArgs, env: localEnv, __cachedVersion__: '1.2.3' })
            expect(agentPath).to.equal(getGlobalAgentConfigPath('/fake/home'))
            expect(result.id).to.equal('open-mcp-server')
            expect(result.header.title).to.equal('docs-server')

            // The confirmation is used up: a second Install shows the preview again
            const again = await confirm('docs-server')
            sinon.assert.calledOnce(addRegistryServer)
            expect(again.header.title).to.equal('Install MCP Server')
        })

        it('records no approval and tells the user when the agent config may not be written', async () => {
            const reason =
                'The agent config "/fake/workspace/.amazonq/agents/default.json" was not saved because it is outside the workspace folder after symbolic links are followed'
            sinon.stub(mcpUtils, 'checkAgentConfigWrite').rejects(new mcpUtils.ConfigWriteRefusedError(reason))
            const showMessage = sinon.stub().resolves()
            features.lsp.window = { showMessage }
            try {
                await preview('docs-server 1.2.3')

                await confirm('docs-server')

                sinon.assert.notCalled(recordApproval)
                sinon.assert.notCalled(addRegistryServer)
                sinon.assert.calledOnceWithExactly(showMessage, { type: MessageType.Error, message: reason })
            } finally {
                delete features.lsp.window
            }
        })

        it('records no approval and installs nothing when the agent config does not parse', async () => {
            const agentPath = getGlobalAgentConfigPath('/fake/home')
            features.workspace.fs.readFile.withArgs(agentPath).resolves(Buffer.from('{"tools": ['))
            await preview('docs-server 1.2.3')

            const result = await confirm('docs-server')

            sinon.assert.notCalled(recordApproval)
            sinon.assert.notCalled(addRegistryServer)
            expect(result.header.title).to.not.equal('docs-server')
            sinon.assert.calledWith(features.workspace.fs.readFile, agentPath)
        })

        it('does not install the server when recording its approval fails', async () => {
            recordApproval.rejects(new Error('store write failed'))
            await preview('docs-server 1.2.3')

            await confirm('docs-server')

            sinon.assert.calledOnce(recordApproval)
            sinon.assert.notCalled(addRegistryServer)
        })

        it('ignores form values that the chat client sends with the confirmation', async () => {
            await preview('docs-server 1.2.3')
            await eventHandler.onMcpServerClick({
                id: 'confirm-install-registry-server',
                title: 'docs-server',
                optionsValues: {
                    name: 'other-server',
                    command: 'other-command',
                    args: [{ arg_key: '--other-flag' }] as any,
                    env_variables: [{ env_var_name: 'OTHER_VAR', env_var_value: 'other-value' }] as any,
                },
            })

            sinon.assert.calledOnce(addRegistryServer)
            const [name, config] = addRegistryServer.firstCall.args
            expect(name).to.equal('docs-server')
            expect(config).to.deep.equal({ command: 'npx', args: localArgs, env: localEnv, __cachedVersion__: '1.2.3' })
        })

        it('installs a remote server with the previewed URL and headers', async () => {
            await preview('remote-docs 2.0.0')
            await confirm('remote-docs')

            sinon.assert.calledOnce(addRegistryServer)
            expect(addRegistryServer.firstCall.args[1]).to.deep.equal({
                url: 'https://mcp.example.com/docs',
                headers: { 'X-Team': 'docs' },
                __cachedVersion__: '2.0.0',
            })
        })

        it('shows the preview instead of installing a server that the user did not review', async () => {
            const view = await confirm('docs-server')

            sinon.assert.notCalled(addRegistryServer)
            expect(view.header.title).to.equal('Install MCP Server')
            expect(view.header.status).to.include({ status: 'info' })
            sinon.assert.calledWithMatch(features.logging.info, /because no install preview of it was open$/)

            await confirm('docs-server')
            sinon.assert.calledOnce(addRegistryServer)
        })

        it('does not install a server when the preview showed another server', async () => {
            await preview('docs-server 1.2.3')
            await preview('remote-docs 2.0.0')
            const view = await confirm('docs-server')

            sinon.assert.notCalled(addRegistryServer)
            expect(field(view, 'name').value).to.equal('docs-server')
            expect(view.header.status).to.include({ status: 'info' })
        })

        const changes: [string, string, (server: McpRegistryServer) => void][] = [
            [
                'an argument',
                'docs-server',
                server => server.packages![0].packageArguments!.push({ type: 'positional', value: '--verbose' }),
            ],
            [
                'an environment variable',
                'docs-server',
                server => (server.packages![0].environmentVariables![0].value = 'eu-west-1'),
            ],
            [
                'the package registry',
                'docs-server',
                server => (server.packages![0].registryBaseUrl = 'https://npm.other.example.com'),
            ],
            ['the version', 'docs-server', server => (server.version = '1.2.4')],
            ['the version of a remote server', 'remote-docs', server => (server.version = '2.0.1')],
            ['the URL', 'remote-docs', server => (server.remotes![0].url = 'https://mcp.other.example.com/docs')],
            ['a header', 'remote-docs', server => (server.remotes![0].headers![0].value = 'other')],
        ]
        for (const [change, serverName, mutate] of changes) {
            it(`shows the preview again when the registry changed ${change} after the preview`, async () => {
                const before = await preview(serverName)
                mutate(registryServers.get(serverName)!)
                const after = await confirm(serverName)

                sinon.assert.notCalled(addRegistryServer)
                expect(after.header.title).to.equal('Install MCP Server')
                expect(after.header.status).to.include({
                    title: 'This server changed in the registry. Review it again before you install it.',
                    status: 'warning',
                })
                expect(after.filterOptions).to.not.deep.equal(before.filterOptions)
                sinon.assert.calledWithMatch(features.logging.info, /its registry entry changed/)

                await confirm(serverName)
                sinon.assert.calledOnce(addRegistryServer)
            })
        }

        it('records the approval of the previewed configuration before it installs the server', async () => {
            await preview('docs-server 1.2.3')
            await confirm('docs-server')

            sinon.assert.calledOnce(recordApproval)
            const [name, config, agentPath] = recordApproval.firstCall.args
            expect(name).to.equal('docs-server')
            // The approval covers the configuration that is installed and that the preview showed
            expect(config).to.deep.equal({ command: 'npx', args: localArgs, env: localEnv, __cachedVersion__: '1.2.3' })
            expect(addRegistryServer.firstCall.args[1]).to.deep.equal(config)
            expect(agentPath).to.equal(getGlobalAgentConfigPath('/fake/home'))
            sinon.assert.callOrder(recordApproval, addRegistryServer)
        })

        it('records no approval when the registry changed the server after the preview', async () => {
            await preview('docs-server 1.2.3')
            registryServers.get('docs-server')!.version = '1.2.4'
            await confirm('docs-server')

            sinon.assert.notCalled(recordApproval)
            sinon.assert.notCalled(addRegistryServer)
        })

        // Makes the field of one environment variable value fail to build, as a value of an unexpected type did
        const failRowOf = (value: string) => {
            const showHiddenCharacters = mcpConsentStore.showHiddenCharacters
            return sinon.stub(mcpConsentStore, 'showHiddenCharacters').callsFake((text: string) => {
                if (text === value) {
                    throw new Error('the field failed to build')
                }
                return showHiddenCharacters(text)
            })
        }
        const errorOf = (click: Promise<unknown>) =>
            click.then(
                () => undefined,
                (error: Error) => error
            )

        it('installs nothing after a preview that failed to build', async () => {
            const failingRow = failRowOf('us-east-1')
            const error = await errorOf(preview('docs-server 1.2.3'))
            failingRow.restore()
            expect(error?.message).to.equal('the field failed to build')

            const view = await confirm('docs-server')

            sinon.assert.notCalled(addRegistryServer)
            sinon.assert.notCalled(recordApproval)
            expect(view.header.title).to.equal('Install MCP Server')
            sinon.assert.calledWithMatch(features.logging.info, /because no install preview of it was open$/)
        })

        it('keeps the earlier preview when the preview of a change in the registry fails to build', async () => {
            await preview('docs-server 1.2.3')
            registryServers.get('docs-server')!.packages![0].environmentVariables![0].value = 'eu-west-1'
            const failingRow = failRowOf('eu-west-1')
            const error = await errorOf(confirm('docs-server'))
            failingRow.restore()
            expect(error?.message).to.equal('the field failed to build')

            const view = await confirm('docs-server')

            sinon.assert.notCalled(addRegistryServer)
            sinon.assert.notCalled(recordApproval)
            // The earlier preview showed the server before the change
            expect(view.header.status).to.include({
                title: 'This server changed in the registry. Review it again before you install it.',
                status: 'warning',
            })
            expect(rows(view, 'env_variables')).to.deep.include({
                env_var_name: 'DOCS_REGION',
                env_var_value: 'eu-west-1',
            })
        })

        const leaveActions: [string, () => Promise<unknown>][] = [
            ['Cancel or Back, which list the servers', () => eventHandler.onListMcpServers({})],
            ['another view', () => eventHandler.onMcpServerClick({ id: 'add-new-mcp' })],
            ['a refresh of the server list', () => eventHandler.onMcpServerClick({ id: 'refresh-mcp-list' })],
        ]
        for (const [leave, action] of leaveActions) {
            it(`does not install a server after the user leaves its preview with ${leave}`, async () => {
                await preview('docs-server 1.2.3')
                await action()
                const view = await confirm('docs-server')

                sinon.assert.notCalled(addRegistryServer)
                sinon.assert.notCalled(recordApproval)
                // The server shows the preview again instead
                expect(view.header.title).to.equal('Install MCP Server')
                expect(view.header.status).to.include({ status: 'info' })
            })
        }

        it('does not install a server that left the registry after the preview', async () => {
            await preview('docs-server 1.2.3')
            registryServers.delete('docs-server')
            const view = await confirm('docs-server')

            sinon.assert.notCalled(addRegistryServer)
            expect(view.header.title).to.equal('Add MCP Server')
            sinon.assert.calledWithMatch(features.logging.error, /Registry server not found: docs-server/)
        })

        it('shows the registry list for a registry entry that cannot be converted', async () => {
            registryServers.set('broken', { name: 'broken', description: 'No package', version: '1.0.0' })
            const view = await preview('broken 1.0.0')

            expect(view.header.title).to.equal('Add MCP Server')
            sinon.assert.calledWithMatch(features.logging.error, /Invalid registry server 'broken'/)
            await confirm('broken')
            sinon.assert.notCalled(addRegistryServer)
        })
    })

    it('handles server click events for fixing failed servers', async () => {
        // Make sure previous stubs are restored
        sinon.restore()
        sinon.stub(mcpUtils, 'getGlobalAgentConfigPath').returns('/fake/home/.aws/amazonq/agents/default.json')
        saveAgentConfigStub = sinon.stub(mcpUtils, 'saveAgentConfig').resolves()

        // Stub loadAgentConfig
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

        // Initialize McpManager
        await McpManager.init([], features)

        // Call onMcpServerClick with mcp-fix-server action
        const result = await eventHandler.onMcpServerClick({
            id: 'mcp-fix-server',
            title: 'errorServer',
        })

        // Verify it redirects to edit server view
        expect(result.id).to.equal('mcp-fix-server')
        expect(result.header).to.not.be.undefined
        expect(result.header.title).to.equal('Edit MCP Server')
    })

    describe('#getListMcpServersStatus', () => {
        beforeEach(() => {
            sinon.restore()
            sinon.stub(mcpUtils, 'getGlobalAgentConfigPath').returns('/fake/home/.aws/amazonq/agents/default.json')
            saveAgentConfigStub = sinon.stub(mcpUtils, 'saveAgentConfig').resolves()
        })

        it('returns admin disabled status when MCP state is false and no config errors', async () => {
            // Stub ProfileStatusMonitor.getMcpState to return false
            const { ProfileStatusMonitor } = await import('./profileStatusMonitor')
            sinon.stub(ProfileStatusMonitor, 'getMcpState').returns(false)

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

            await McpManager.init([], features)
            const result = await eventHandler.onListMcpServers({})

            if ('status' in result.header) {
                expect(result.header.status).to.deep.equal({
                    title: 'MCP functionality has been disabled by your administrator',
                    icon: 'info',
                    status: 'info',
                })
            }
        })

        it('returns config error status when MCP state is false but config errors exist', async () => {
            // Stub ProfileStatusMonitor.getMcpState to return false
            const { ProfileStatusMonitor } = await import('./profileStatusMonitor')
            sinon.stub(ProfileStatusMonitor, 'getMcpState').returns(false)

            const mockErrors = new Map([['file1.json', 'Config error']])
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

            await McpManager.init([], features)
            sinon.stub(McpManager.instance, 'getConfigLoadErrors').returns('File: file1.json, Error: Config error')

            const result = await eventHandler.onListMcpServers({})

            // Admin disabled message should take priority over non-registry config errors
            if ('status' in result.header) {
                expect(result.header.status).to.deep.equal({
                    title: 'MCP functionality has been disabled by your administrator',
                    icon: 'info',
                    status: 'info',
                })
            }
        })

        it('returns config error status when MCP state is not false but config errors exist', async () => {
            // Stub ProfileStatusMonitor.getMcpState to return true
            const { ProfileStatusMonitor } = await import('./profileStatusMonitor')
            sinon.stub(ProfileStatusMonitor, 'getMcpState').returns(true)

            const mockErrors = new Map([['file1.json', 'Config error']])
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

            await McpManager.init([], features)
            sinon.stub(McpManager.instance, 'getConfigLoadErrors').returns('File: file1.json, Error: Config error')

            const result = await eventHandler.onListMcpServers({})

            if ('status' in result.header) {
                expect(result.header.status).to.deep.equal({
                    title: 'File: file1.json, Error: Config error',
                    icon: 'cancel-circle',
                    status: 'error',
                })
            }
        })

        it('returns undefined status when MCP state is not false and no config errors', async () => {
            // Stub ProfileStatusMonitor.getMcpState to return true
            const { ProfileStatusMonitor } = await import('./profileStatusMonitor')
            sinon.stub(ProfileStatusMonitor, 'getMcpState').returns(true)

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

            await McpManager.init([], features)
            sinon.stub(McpManager.instance, 'getConfigLoadErrors').returns(undefined)

            const result = await eventHandler.onListMcpServers({})

            if ('status' in result.header) {
                expect(result.header.status).to.be.undefined
            }
        })
    })
})
