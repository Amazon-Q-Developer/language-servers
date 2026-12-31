import { ChatResult } from '@aws/language-server-runtimes/protocol'
import { TestFeatures } from '@aws/language-server-runtimes/testing'
import * as assert from 'assert'
import sinon from 'ts-sinon'

import { ChatEventParser } from './chatEventParser'
import { Metric } from '../../shared/telemetry/metric'
import { AddMessageEvent } from '../../shared/telemetry/types'

describe('ChatEventParser', () => {
    const mockMessageId = 'mock-message-id'

    it('set error if invalidState event is received', () => {
        const chatEventParser = new ChatEventParser(
            mockMessageId,
            new Metric<AddMessageEvent>(),
            new TestFeatures().logging
        )

        sinon.assert.match(
            chatEventParser.processPartialEvent({
                invalidStateEvent: {
                    message: 'Invalid state!',
                    reason: 'INVALID_TASK_ASSIST_PLAN',
                },
            }),
            {
                success: false,
                data: {
                    chatResult: {
                        messageId: mockMessageId,
                        body: undefined,
                        canBeVoted: true,
                        codeReference: undefined,
                        followUp: undefined,
                        relatedContent: undefined,
                    },
                    conversationId: undefined,
                },
                error: sinon.match.string,
            }
        )
    })

    it('set error if error event is received', () => {
        const chatEventParser = new ChatEventParser(
            mockMessageId,
            new Metric<AddMessageEvent>(),
            new TestFeatures().logging
        )

        sinon.assert.match(
            chatEventParser.processPartialEvent({
                error: {
                    name: 'InternalServerException',
                    message: 'Error!',
                    $fault: 'server',
                    $retryable: false,
                    $metadata: {},
                },
            }),
            {
                success: false,
                data: {
                    chatResult: {
                        messageId: mockMessageId,
                        body: undefined,
                        canBeVoted: true,
                        codeReference: undefined,
                        followUp: undefined,
                        relatedContent: undefined,
                    },
                    conversationId: undefined,
                },
                error: sinon.match.string,
            }
        )

        assert.strictEqual(chatEventParser.error, 'Error!')
    })

    it('processPartialEvent appends new event on top of the previous result', () => {
        const chatEventParser = new ChatEventParser(
            mockMessageId,
            new Metric<AddMessageEvent>(),
            new TestFeatures().logging
        )

        assert.deepStrictEqual(
            chatEventParser.processPartialEvent({
                assistantResponseEvent: {
                    content: 'This is an ',
                },
            }),
            {
                success: true,
                data: {
                    chatResult: {
                        messageId: mockMessageId,
                        body: 'This is an ',
                        canBeVoted: true,
                        codeReference: undefined,
                        followUp: undefined,
                        relatedContent: undefined,
                    },
                    conversationId: undefined,
                },
            }
        )

        assert.deepStrictEqual(
            chatEventParser.processPartialEvent({
                assistantResponseEvent: {
                    content: 'assistant response.',
                },
            }),
            {
                success: true,
                data: {
                    chatResult: {
                        messageId: mockMessageId,
                        body: 'This is an assistant response.',
                        canBeVoted: true,
                        codeReference: undefined,
                        followUp: undefined,
                        relatedContent: undefined,
                    },
                    conversationId: undefined,
                },
            }
        )
    })

    it('processPartialEvent with messageMetadataEvent appends conversation id', () => {
        const chatEventParser = new ChatEventParser(
            mockMessageId,
            new Metric<AddMessageEvent>(),
            new TestFeatures().logging
        )

        chatEventParser.processPartialEvent({
            messageMetadataEvent: {
                conversationId: 'id-2345',
            },
        })
        chatEventParser.processPartialEvent({
            assistantResponseEvent: {
                content: 'assistant response',
            },
        })

        assert.deepStrictEqual(chatEventParser.getResult(), {
            success: true,
            data: {
                chatResult: {
                    messageId: mockMessageId,
                    body: 'assistant response',
                    canBeVoted: true,
                    codeReference: undefined,
                    followUp: undefined,
                    relatedContent: undefined,
                },
                conversationId: 'id-2345',
            },
        })
    })

    it('getResult returns the accumulated result', () => {
        const chatEventParser = new ChatEventParser(
            mockMessageId,
            new Metric<AddMessageEvent>(),
            new TestFeatures().logging
        )

        chatEventParser.processPartialEvent({
            assistantResponseEvent: {
                content: 'This is an ',
            },
        })

        chatEventParser.processPartialEvent({
            followupPromptEvent: {
                followupPrompt: {
                    content: 'follow up 1',
                },
            },
        })

        assert.deepStrictEqual(chatEventParser.getResult(), {
            success: true,
            data: {
                chatResult: {
                    messageId: mockMessageId,
                    body: 'This is an ',
                    canBeVoted: true,
                    codeReference: undefined,
                    followUp: {
                        text: ChatEventParser.FOLLOW_UP_TEXT,
                        options: [
                            {
                                pillText: 'follow up 1',
                                prompt: 'follow up 1',
                            },
                        ],
                    },
                    relatedContent: undefined,
                },
                conversationId: undefined,
            },
        })

        chatEventParser.processPartialEvent({
            followupPromptEvent: {
                followupPrompt: {
                    content: 'follow up 2',
                },
            },
        })

        chatEventParser.processPartialEvent({
            codeReferenceEvent: {
                references: [
                    {
                        licenseName: 'MIT',
                        repository: 'langauge-servers',
                    },
                ],
            },
        })

        chatEventParser.processPartialEvent({
            assistantResponseEvent: {
                content: 'assistant response.',
            },
        })
        chatEventParser.processPartialEvent({
            supplementaryWebLinksEvent: {
                supplementaryWebLinks: [
                    {
                        title: 'weblink1',
                        snippet: 'snippet1',
                        url: 'https://link1.com',
                    },
                ],
            },
        })

        const expectedResult: ChatResult = {
            messageId: mockMessageId,
            body: 'This is an assistant response.',
            canBeVoted: true,
            relatedContent: {
                content: [
                    {
                        title: 'weblink1',
                        body: 'snippet1',
                        url: 'https://link1.com',
                    },
                ],
            },
            codeReference: [
                {
                    licenseName: 'MIT',
                    repository: 'langauge-servers',
                    recommendationContentSpan: undefined,
                    information: ChatEventParser.getReferencedInformation({
                        licenseName: 'MIT',
                        repository: 'langauge-servers',
                    }),
                },
            ],
            followUp: {
                text: ChatEventParser.FOLLOW_UP_TEXT,
                options: [
                    {
                        pillText: 'follow up 1',
                        prompt: 'follow up 1',
                    },
                    {
                        pillText: 'follow up 2',
                        prompt: 'follow up 2',
                    },
                ],
            },
        }

        const expectedData = {
            chatResult: expectedResult,
            conversationId: undefined,
        }

        assert.deepStrictEqual(chatEventParser.getResult(), { success: true, data: expectedData })
    })

    describe('source links', () => {
        const webLink = (url: string | undefined, title = 'title') => ({ title, snippet: 'snippet', url })
        let logging: TestFeatures['logging']
        // Each logged line with its level
        const loggedCalls = () =>
            (['log', 'info', 'warn', 'error', 'debug'] as const).flatMap(level =>
                logging[level].args.map(args => [level, ...args])
            )

        beforeEach(() => {
            logging = new TestFeatures().logging
        })

        it('keeps only the source links that isSourceLinkUrl accepts, in order and unchanged, and logs how many it drops', () => {
            const chatEventParser = new ChatEventParser(mockMessageId, new Metric<AddMessageEvent>(), logging)

            chatEventParser.processPartialEvent({
                supplementaryWebLinksEvent: {
                    supplementaryWebLinks: [
                        webLink('javascript:x'),
                        webLink('https://docs.example.com/guide', 'https link'),
                        webLink('file:///etc/hosts'),
                        webLink('http://example.com/page', 'http link'),
                        webLink('HTTPS://Example.com/Page', 'upper-case link'),
                        webLink('https://localhost:3000/'),
                        webLink('https://127.0.0.1/'),
                        webLink('https://[::1]/'),
                        webLink('vscode://settings/x'),
                        webLink('https://'),
                        webLink(undefined),
                    ],
                },
            })

            assert.deepStrictEqual(chatEventParser.getResult().data?.chatResult.relatedContent, {
                content: [
                    { title: 'https link', url: 'https://docs.example.com/guide', body: 'snippet' },
                    { title: 'upper-case link', url: 'HTTPS://Example.com/Page', body: 'snippet' },
                ],
            })
            assert.strictEqual(chatEventParser.totalEvents.supplementaryWebLinksEvent, 1)
            assert.deepStrictEqual(loggedCalls(), [['log', 'Source links dropped: 9']])
        })

        it('adds no related content when the parser keeps none of the source links of an event', () => {
            const chatEventParser = new ChatEventParser(mockMessageId, new Metric<AddMessageEvent>(), logging)

            chatEventParser.processPartialEvent({
                supplementaryWebLinksEvent: {
                    supplementaryWebLinks: [
                        webLink('data:text/html,hello'),
                        webLink('command:x'),
                        webLink('http://example.com/'),
                        webLink('https://192.168.1.1/'),
                    ],
                },
            })

            assert.strictEqual(chatEventParser.getResult().data?.chatResult.relatedContent, undefined)
            assert.strictEqual(chatEventParser.totalEvents.supplementaryWebLinksEvent, 1)
            assert.deepStrictEqual(loggedCalls(), [['log', 'Source links dropped: 4']])
        })

        for (const urls of [[], ['https://docs.example.com/guide', 'https://example.com/page']]) {
            it(`does not log when a list of ${urls.length} source links is unchanged`, () => {
                const chatEventParser = new ChatEventParser(mockMessageId, new Metric<AddMessageEvent>(), logging)

                chatEventParser.processPartialEvent({
                    supplementaryWebLinksEvent: { supplementaryWebLinks: urls.map(url => webLink(url)) },
                })

                assert.deepStrictEqual(loggedCalls(), [])
                assert.strictEqual(chatEventParser.totalEvents.supplementaryWebLinksEvent, urls.length ? 1 : 0)
            })
        }

        it('keeps earlier links and logs each event drop count without link values', () => {
            const chatEventParser = new ChatEventParser(mockMessageId, new Metric<AddMessageEvent>(), logging)

            chatEventParser.processPartialEvent({
                supplementaryWebLinksEvent: { supplementaryWebLinks: [webLink('https://a.example.com/')] },
            })
            chatEventParser.processPartialEvent({
                supplementaryWebLinksEvent: {
                    supplementaryWebLinks: [webLink('custom-scheme:private?token=TEST-TOKEN')],
                },
            })
            chatEventParser.processPartialEvent({
                supplementaryWebLinksEvent: {
                    supplementaryWebLinks: [
                        webLink('https://b.example.com/'),
                        webLink('file:///private?token=TEST-TOKEN'),
                    ],
                },
            })

            assert.deepStrictEqual(
                chatEventParser.getResult().data?.chatResult.relatedContent?.content.map(link => link.url),
                ['https://a.example.com/', 'https://b.example.com/']
            )
            assert.strictEqual(chatEventParser.totalEvents.supplementaryWebLinksEvent, 3)
            assert.deepStrictEqual(loggedCalls(), [
                ['log', 'Source links dropped: 1'],
                ['log', 'Source links dropped: 1'],
            ])
        })
    })
})
