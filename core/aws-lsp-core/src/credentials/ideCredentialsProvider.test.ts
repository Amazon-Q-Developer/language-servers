/*!
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

import * as assert from 'assert'
import { randomBytes } from 'crypto'
import { CompactEncrypt, EncryptJWT } from 'jose'
import { IdeCredentialsProvider } from './ideCredentialsProvider'
import { IamCredentials, credentialsProtocolMethodNames } from './credentialsProvider'
import { NoCredentialsError } from './error/noCredentialsError'
import { Connection } from 'vscode-languageserver'
import * as sinon from 'sinon'

describe('IdeCredentialsProvider', function () {
    let provider: IdeCredentialsProvider
    let mockConnection: sinon.SinonStubbedInstance<Connection>

    beforeEach(function () {
        mockConnection = {
            console: {
                info: sinon.stub(),
                log: sinon.stub(),
                warn: sinon.stub(),
                error: sinon.stub(),
            },
            onRequest: sinon.stub(),
        } as any
        provider = new IdeCredentialsProvider(mockConnection as any)
    })

    describe('validateIamCredentialsFields', function () {
        it('throws error when accessKeyId is missing', function () {
            const credentials = {
                secretAccessKey: 'secret',
            } as IamCredentials

            assert.throws(() => provider['validateIamCredentialsFields'](credentials), /Missing property: accessKeyId/)
        })

        it('throws error when secretAccessKey is missing', function () {
            const credentials = {
                accessKeyId: 'key',
            } as IamCredentials

            assert.throws(
                () => provider['validateIamCredentialsFields'](credentials),
                /Missing property: secretAccessKey/
            )
        })
    })

    describe('initialize', function () {
        it('registers credential push handlers when IAM credentials are provided', function () {
            const props = {
                credentials: {
                    providesIam: true,
                },
            }

            provider.initialize(props)

            assert(mockConnection.onRequest.called)
        })

        it('does not register handlers when no credentials config provided', function () {
            const props = {}

            provider.initialize(props)

            assert(!mockConnection.onRequest.called)
        })
    })

    describe('hasCredentials', function () {
        it('returns false when no credentials are set', function () {
            // IdeCredentialsProvider doesn't expose hasCredentials directly
            // Test through resolveIamCredentials instead
            assert.strictEqual(provider['pushedCredentials'], undefined)
            assert.strictEqual(provider['pushedToken'], undefined)
        })
    })

    describe('getCredentials', function () {
        it('throws NoCredentialsError when no credentials available', async function () {
            try {
                await provider.resolveIamCredentials({} as any)
                throw new Error('Expected error was not thrown')
            } catch (error) {
                assert.strictEqual((error as Error).constructor.name, 'NoCredentialsError')
            }
        })
    })

    describe('decodeCredentialsRequestToken', function () {
        const key = randomBytes(32)
        let connection: any
        let jwtProvider: IdeCredentialsProvider

        // Encrypts the payload like the host does, unless another key management algorithm or key is given.
        function encrypt(payload: object, alg: string = 'dir', encryptionKey: Uint8Array = key): Promise<string> {
            return new CompactEncrypt(new TextEncoder().encode(JSON.stringify(payload)))
                .setProtectedHeader({ alg, enc: 'A256GCM' })
                .encrypt(encryptionKey)
        }

        function decode(token: string): Promise<unknown> {
            return jwtProvider['decodeCredentialsRequestToken']({ data: token })
        }

        beforeEach(function () {
            connection = {
                console: { info: sinon.stub(), log: sinon.stub(), warn: sinon.stub(), error: sinon.stub() },
                onRequest: sinon.stub(),
                onNotification: sinon.stub(),
            }
            jwtProvider = new IdeCredentialsProvider(connection, key.toString('base64'), 'JWT')
        })

        it('returns the data of a token that is encrypted with the session key', async function () {
            assert.deepStrictEqual(await decode(await encrypt({ data: { token: 'token' } })), { token: 'token' })
        })

        for (const alg of ['A256KW', 'A256GCMKW']) {
            it(`rejects a token whose content key is wrapped with ${alg}`, async function () {
                await assert.rejects(decode(await encrypt({ data: { token: 'token' } }, alg)), {
                    code: 'ERR_JOSE_ALG_NOT_ALLOWED',
                })
            })
        }

        it('rejects a token that is encrypted with another key', async function () {
            await assert.rejects(decode(await encrypt({ data: { token: 'token' } }, 'dir', randomBytes(32))), {
                code: 'ERR_JWE_DECRYPTION_FAILED',
            })
        })

        it('rejects a token without data', async function () {
            await assert.rejects(decode(await encrypt({ token: 'token' })), /JWT payload data not found/)
        })

        it('rejects an expired token', async function () {
            const token = await new EncryptJWT({ data: { token: 'token' } })
                .setProtectedHeader({ alg: 'dir', enc: 'A256GCM' })
                .setExpirationTime(Math.floor(Date.now() / 1000) - 60)
                .encrypt(key)

            await assert.rejects(decode(token), { code: 'ERR_JWT_EXPIRED' })
        })

        it('removes the bearer token when the host pushes a token with another algorithm', async function () {
            jwtProvider.initialize({ credentials: { providesBearerToken: true } })
            const pushBearerToken = connection.onRequest
                .getCalls()
                .find(
                    (call: sinon.SinonSpyCall) => call.args[0] === credentialsProtocolMethodNames.iamBearerTokenUpdate
                ).args[1]

            await pushBearerToken({ data: await encrypt({ data: { token: 'token' } }) })
            assert.deepStrictEqual(await jwtProvider.resolveBearerToken({} as any), { token: 'token' })

            await pushBearerToken({ data: await encrypt({ data: { token: 'other token' } }, 'A256KW') })
            await assert.rejects(jwtProvider.resolveBearerToken({} as any), NoCredentialsError)
        })
    })
})
