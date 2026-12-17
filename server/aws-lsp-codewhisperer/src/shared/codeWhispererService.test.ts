/*!
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

import {
    CredentialsProvider,
    CredentialsType,
    Workspace,
    Logging,
    SDKInitializator,
    TextDocument,
    Position,
    CancellationToken,
    InlineCompletionWithReferencesParams,
} from '@aws/language-server-runtimes/server-interface'
import * as sinon from 'sinon'
import * as assert from 'assert'
import {
    CodeWhispererServiceBase,
    CodeWhispererServiceToken,
    CodeWhispererServiceIAM,
    GenerateSuggestionsRequest,
    GenerateSuggestionsResponse,
    isIAMRequest,
    isTokenRequest,
} from './codeWhispererService'
import { RecentEditTracker } from '../language-server/inline-completion/tracker/codeEditTracker'
import { CodeWhispererSupplementalContext } from './models/model'
import { GenerateCompletionsCommand, SupplementalContext } from '@amzn/codewhisperer-runtime'

describe('CodeWhispererService', function () {
    let sandbox: sinon.SinonSandbox
    let mockCredentialsProvider: sinon.SinonStubbedInstance<CredentialsProvider>
    let mockWorkspace: sinon.SinonStubbedInstance<Workspace>
    let mockLogging: sinon.SinonStubbedInstance<Logging>
    let mockSDKInitializator: sinon.SinonStubbedInstance<SDKInitializator>

    beforeEach(function () {
        sandbox = sinon.createSandbox()

        mockCredentialsProvider = {
            getCredentials: sandbox.stub(),
            hasCredentials: sandbox.stub(),
            refresh: sandbox.stub(),
        } as any

        mockWorkspace = {
            getWorkspaceFolder: sandbox.stub(),
            getWorkspaceFolders: sandbox.stub(),
        } as any

        mockLogging = {
            debug: sandbox.stub(),
            error: sandbox.stub(),
            info: sandbox.stub(),
            warn: sandbox.stub(),
            log: sandbox.stub(),
        }

        mockSDKInitializator = {
            initialize: sandbox.stub(),
        } as any
    })

    afterEach(function () {
        sandbox.restore()
    })

    describe('CodeWhispererServiceBase', function () {
        let service: CodeWhispererServiceBase

        beforeEach(function () {
            // Create a concrete implementation for testing abstract class
            class TestCodeWhispererService extends CodeWhispererServiceBase {
                client: any = {}

                getCredentialsType(): CredentialsType {
                    return 'iam'
                }

                override async scheduleABTestingFetching(): Promise<void> {
                    return
                }

                async constructSupplementalContext(
                    document: TextDocument,
                    position: Position,
                    workspace: Workspace,
                    recentEditTracker: RecentEditTracker,
                    logging: Logging,
                    cancellationToken: CancellationToken,
                    opentabs: InlineCompletionWithReferencesParams['openTabFilepaths'],
                    config: { includeRecentEdits: boolean }
                ): Promise<
                    | {
                          supContextData: CodeWhispererSupplementalContext
                          items: SupplementalContext[]
                      }
                    | undefined
                > {
                    return undefined
                }

                // Add public getters for protected properties
                get testCodeWhispererRegion() {
                    return this.codeWhispererRegion
                }

                get testCodeWhispererEndpoint() {
                    return this.codeWhispererEndpoint
                }

                async generateCompletionsAndEdits(): Promise<GenerateSuggestionsResponse> {
                    return {
                        suggestions: [],
                        responseContext: { requestId: 'test', codewhispererSessionId: 'test' },
                    }
                }

                async generateSuggestions(): Promise<GenerateSuggestionsResponse> {
                    return {
                        suggestions: [],
                        responseContext: { requestId: 'test', codewhispererSessionId: 'test' },
                    }
                }

                clearCachedSuggestions(): void {}
            }

            service = new TestCodeWhispererService('us-east-1', 'https://codewhisperer.us-east-1.amazonaws.com')
        })

        describe('constructor', function () {
            it('should initialize with region and endpoint', function () {
                assert.strictEqual((service as any).testCodeWhispererRegion, 'us-east-1')
                assert.strictEqual(
                    (service as any).testCodeWhispererEndpoint,
                    'https://codewhisperer.us-east-1.amazonaws.com'
                )
            })
        })

        describe('request tracking', function () {
            it('should abort all inflight requests', function () {
                const mockController1 = new AbortController()
                const mockController2 = new AbortController()
                const abortSpy1 = sandbox.spy(mockController1, 'abort')
                const abortSpy2 = sandbox.spy(mockController2, 'abort')

                service.inflightRequests.add(mockController1)
                service.inflightRequests.add(mockController2)

                service.abortInflightRequests()

                assert.strictEqual(abortSpy1.calledOnce, true)
                assert.strictEqual(abortSpy2.calledOnce, true)
                assert.strictEqual(service.inflightRequests.size, 0)
            })
        })

        describe('generateItemId', function () {
            it('should generate unique item IDs', function () {
                const id1 = service.generateItemId()
                const id2 = service.generateItemId()

                assert.strictEqual(typeof id1, 'string')
                assert.strictEqual(typeof id2, 'string')
                assert.notStrictEqual(id1, id2)
            })
        })
    })

    describe('CodeWhispererServiceIAM', function () {
        let service: CodeWhispererServiceIAM

        beforeEach(function () {
            // Mock the createCodeWhispererSigv4Client function to avoid real client creation
            const mockClient = {
                send: sandbox.stub().resolves({
                    recommendations: [],
                    $metadata: {
                        requestId: 'test-request-id',
                    },
                    $httpHeaders: {
                        'x-amzn-sessionid': 'test-session-id',
                    },
                }),
                middlewareStack: {
                    add: sandbox.stub(),
                },
            }

            // Mock the client creation
            const createClientStub = sandbox.stub(
                require('../client/sigv4/codewhisperer'),
                'createCodeWhispererSigv4Client'
            )
            createClientStub.returns(mockClient)

            service = new CodeWhispererServiceIAM(
                mockCredentialsProvider as any,
                {} as any, // workspace parameter
                mockLogging as any,
                'us-east-1',
                'https://codewhisperer.us-east-1.amazonaws.com',
                mockSDKInitializator as any
            )
        })

        describe('getCredentialsType', function () {
            it('should return iam credentials type', function () {
                assert.strictEqual(service.getCredentialsType(), 'iam')
            })
        })

        describe('generateSuggestions', function () {
            it('should call client.generateRecommendations and process response', async function () {
                const mockRequest: GenerateSuggestionsRequest = {
                    fileContext: {
                        filename: 'test.js',
                        programmingLanguage: { languageName: 'javascript' },
                        leftFileContent: 'const x = ',
                        rightFileContent: '',
                    },
                    maxResults: 5,
                }

                const result = await service.generateSuggestions(mockRequest)

                assert.strictEqual(Array.isArray(result.suggestions), true)
                assert.strictEqual(typeof result.responseContext.requestId, 'string')
                assert.strictEqual(typeof result.responseContext.codewhispererSessionId, 'string')
            })

            it('should add customizationArn to request if set', async function () {
                service.customizationArn = 'test-arn'

                const mockRequest: GenerateSuggestionsRequest = {
                    fileContext: {
                        filename: 'test.js',
                        programmingLanguage: { languageName: 'javascript' },
                        leftFileContent: 'const x = ',
                        rightFileContent: '',
                    },
                    maxResults: 5,
                }

                await service.generateSuggestions(mockRequest)

                // Verify that the client was called with the customizationArn
                const clientCall = (service.client.send as sinon.SinonStub).getCall(0)
                assert.strictEqual(clientCall.args[0].input.customizationArn, 'test-arn')
            })

            it('should include serviceType in response', async function () {
                const mockRequest: GenerateSuggestionsRequest = {
                    fileContext: {
                        filename: 'test.js',
                        programmingLanguage: { languageName: 'javascript' },
                        leftFileContent: 'const x = ',
                        rightFileContent: '',
                    },
                    maxResults: 5,
                }

                const result = await service.generateSuggestions(mockRequest)
                assert.strictEqual(result.responseContext.authType, 'iam')
            })
        })

        describe('Request Type Guards', function () {
            it('should identify IAM vs Token requests', function () {
                const iamRequest = {
                    fileContext: {
                        filename: 'test.js',
                        programmingLanguage: { languageName: 'javascript' },
                        leftFileContent: '',
                        rightFileContent: '',
                    },
                }
                const tokenRequest = { ...iamRequest, editorState: {} }

                assert.strictEqual(isIAMRequest(iamRequest), true)
                assert.strictEqual(isTokenRequest(tokenRequest), true)
            })
        })
    })

    describe('CodeWhispererServiceToken', function () {
        let service: CodeWhispererServiceToken
        let mockClient: any

        beforeEach(function () {
            // Mock the token client
            mockClient = {
                // The service sends a GenerateCompletionsCommand through the client
                send: sandbox.stub().resolves({
                    completions: [
                        {
                            content: 'console.log("hello");',
                            references: [],
                        },
                    ],
                    $metadata: {
                        requestId: 'test-request-id',
                        httpHeaders: { 'x-amzn-sessionid': 'test-session-id' },
                    },
                }),
                config: {
                    update: sandbox.stub(),
                },
            }

            // Mock the client creation
            const createTokenClientStub = sandbox.stub(
                require('../client/token/codewhisperer'),
                'createCodeWhispererTokenClient'
            )
            createTokenClientStub.returns(mockClient)

            // Mock bearer credentials
            mockCredentialsProvider.getCredentials.returns({
                token: 'mock-bearer-token',
            })

            service = new CodeWhispererServiceToken(
                mockCredentialsProvider as any,
                mockWorkspace as any,
                mockLogging as any,
                'us-east-1',
                'https://codewhisperer.us-east-1.amazonaws.com',
                mockSDKInitializator as any,
                undefined
            )
        })

        describe('getCredentialsType', function () {
            it('should return bearer credentials type', function () {
                assert.strictEqual(service.getCredentialsType(), 'bearer')
            })
        })

        describe('generateSuggestions', function () {
            it('should call client.generateCompletions and process response', async function () {
                const mockRequest: GenerateSuggestionsRequest = {
                    fileContext: {
                        filename: 'test.js',
                        programmingLanguage: { languageName: 'javascript' },
                        leftFileContent: 'const x = ',
                        rightFileContent: '',
                    },
                    maxResults: 5,
                }

                const result = await service.generateSuggestions(mockRequest)

                assert.strictEqual(mockClient.send.calledOnce, true)
                assert.ok(mockClient.send.firstCall.args[0] instanceof GenerateCompletionsCommand)
                assert.strictEqual(Array.isArray(result.suggestions), true)
                assert.strictEqual(typeof result.responseContext.requestId, 'string')
                assert.strictEqual(typeof result.responseContext.codewhispererSessionId, 'string')
            })

            it('should add customizationArn to request if set', async function () {
                service.customizationArn = 'test-arn'

                const mockRequest: GenerateSuggestionsRequest = {
                    fileContext: {
                        filename: 'test.js',
                        programmingLanguage: { languageName: 'javascript' },
                        leftFileContent: 'const x = ',
                        rightFileContent: '',
                    },
                    maxResults: 5,
                }

                await service.generateSuggestions(mockRequest)

                const clientCall = mockClient.send.getCall(0)
                assert.strictEqual(clientCall.args[0].input.customizationArn, 'test-arn')
            })

            it('should process profile ARN with withProfileArn method', async function () {
                const mockRequest: GenerateSuggestionsRequest = {
                    fileContext: {
                        filename: 'test.js',
                        programmingLanguage: { languageName: 'javascript' },
                        leftFileContent: 'const x = ',
                        rightFileContent: '',
                    },
                    maxResults: 5,
                }

                const withProfileArnStub = sandbox.stub(service, 'withProfileArn' as any)
                withProfileArnStub.returns(mockRequest)

                await service.generateSuggestions(mockRequest)

                assert.strictEqual(withProfileArnStub.calledOnceWith(mockRequest), true)
            })

            const leftText = 'const left = "left-marker-value"\nconst token = '
            const rightText = '\nconst right = "right-marker-value"\n'

            async function generateAndReadLog(response: object) {
                ;(service as any).client = {
                    send: sandbox.stub().resolves({ ...response, $metadata: { requestId: 'test-request-id' } }),
                }
                const result = await service.generateSuggestions({
                    fileContext: {
                        filename: 'test.js',
                        programmingLanguage: { languageName: 'javascript' },
                        leftFileContent: leftText,
                        rightFileContent: rightText,
                    },
                    maxResults: 1,
                })
                const logged = mockLogging.info
                    .getCalls()
                    .map((call: sinon.SinonSpyCall) => String(call.args[0]))
                    .join('\n')
                // The file text of the request is logged only as its lengths
                assert.ok(!logged.includes('left-marker-value') && !logged.includes('right-marker-value'), logged)
                assert.ok(logged.includes(`"leftContextLength": ${leftText.length},`), logged)
                assert.ok(logged.includes(`rightContextLength: ${rightText.length},`), logged)
                return { result, logged }
            }

            it('logs the length of the first suggestion, not its text', async function () {
                const suggestion = 'const token = "suggestion-marker-value"'
                const { result, logged } = await generateAndReadLog({
                    completions: [{ content: suggestion, references: [] }],
                })

                assert.strictEqual(result.suggestions[0].content, suggestion)
                assert.ok(logged.includes(`"firstSuggestionLength": ${suggestion.length} characters`), logged)
                assert.ok(!logged.includes('suggestion-marker-value'), logged)
            })

            it('logs the length of the first edit suggestion, not its text', async function () {
                const suggestion = 'const token = "edit-marker-value"'
                const { result, logged } = await generateAndReadLog({
                    predictions: [{ edit: { content: suggestion, references: [] } }],
                })

                assert.strictEqual(result.suggestions[0].content, suggestion)
                assert.ok(logged.includes(`"firstSuggestionLength": ${suggestion.length} characters`), logged)
                assert.ok(!logged.includes('edit-marker-value'), logged)
            })

            it('logs that there is no suggestion when the response has none', async function () {
                const { logged } = await generateAndReadLog({ completions: [] })

                assert.ok(logged.includes('"firstSuggestionLength": No suggestion'), logged)
            })

            it('logs a length of 0 for a first suggestion without content', async function () {
                const { logged } = await generateAndReadLog({ completions: [{ references: [] }] })

                assert.ok(logged.includes('"firstSuggestionLength": 0 characters'), logged)
            })
        })

        describe('createSubscriptionToken', function () {
            function stubResponse(response: object) {
                ;(service as any).client = {
                    send: sandbox.stub().resolves({
                        ...response,
                        // The token client adds the HTTP response headers to $metadata as httpHeaders
                        $metadata: {
                            requestId: 'sub-request-id',
                            httpStatusCode: 200,
                            httpHeaders: { 'x-sub-header': 'sub-header-value' },
                        },
                    }),
                }
            }

            function errorLog() {
                return mockLogging.error
                    .getCalls()
                    .map((call: sinon.SinonSpyCall) => String(call.args[0]))
                    .join('\n')
            }

            it('logs status, token presence, request ID and HTTP status but not the token, header value or client token when the URL is missing', async function () {
                stubResponse({ status: 'ACTIVE', token: 'sub-token-value' })

                const r = await service.createSubscriptionToken({ clientToken: 'sub-client-token' } as any)

                assert.strictEqual(r.token, 'sub-token-value')
                const logged = errorLog()
                assert.ok(!logged.includes('sub-token-value'), logged)
                assert.ok(!logged.includes('sub-header-value'), logged)
                assert.ok(!logged.includes('sub-client-token'), logged)
                assert.ok(logged.includes('status: ACTIVE'), logged)
                assert.ok(logged.includes('hasToken: true'), logged)
                assert.ok(logged.includes('requestId: sub-request-id'), logged)
                assert.ok(logged.includes('httpStatusCode: 200'), logged)
            })

            it('logs hasToken false when the response has no token', async function () {
                stubResponse({ status: 'INACTIVE' })

                await service.createSubscriptionToken({} as any)

                const logged = errorLog()
                assert.ok(logged.includes('status: INACTIVE'), logged)
                assert.ok(logged.includes('hasToken: false'), logged)
            })

            it('does not log a missing URL when the response has a verification URL', async function () {
                stubResponse({ status: 'INACTIVE', encodedVerificationUrl: 'https://example.com/verify' })

                await service.createSubscriptionToken({} as any)

                assert.ok(!errorLog().includes('setpaidtier'), errorLog())
            })

            it('does not log a missing URL for a status-only request', async function () {
                stubResponse({ status: 'ACTIVE' })

                await service.createSubscriptionToken({ statusOnly: true } as any)

                assert.ok(!errorLog().includes('setpaidtier'), errorLog())
            })

            it('logs a missing URL for a request that is not status-only', async function () {
                stubResponse({ status: 'INACTIVE' })

                await service.createSubscriptionToken({ statusOnly: false } as any)

                assert.ok(errorLog().includes('setpaidtier: no encodedVerificationUrl'), errorLog())
            })
        })
    })
})
