import { jwtDecrypt } from 'jose'
import { CancellationToken, Connection } from 'vscode-languageserver'
import { AwsInitializationOptions } from '../initialization/awsInitializationOptions'
import { BearerToken, CredentialsProvider, IamCredentials, credentialsProtocolMethodNames } from './credentialsProvider'
import { CredentialsEncoding } from './encryption'
import { NoCredentialsError } from './error/noCredentialsError'
import { UpdateCredentialsRequest } from './updateCredentialsRequest'

/**
 * Receives credentials from IDE extensions, and decrypts them for use by language server components.
 *
 * PROOF OF CONCEPT: Browser hosts might have a more simplified provider, assuming they already have credentials available.
 */
export class IdeCredentialsProvider implements CredentialsProvider {
    private key: Buffer | undefined
    private credentialsEncoding: CredentialsEncoding | undefined
    private pushedCredentials: IamCredentials | undefined
    private pushedToken: BearerToken | undefined

    private pushedAtxToken: BearerToken | undefined

    constructor(
        private readonly connection: Connection,
        key?: string,
        credentialsEncoding?: CredentialsEncoding
    ) {
        this.connection.console.info(`Server: I was initialized with credentials encoding: ${credentialsEncoding}`)
        this.credentialsEncoding = credentialsEncoding
        if (key) {
            this.key = Buffer.from(key, 'base64')
            this.connection.console.info('Server: I was initialized with an encryption key')
        } else {
            this.connection.console.info("Server: I didn't get an encryption key. Functionality will be limited.")
        }
    }

    /**
     * Intended to be called when the language server is initialized.
     * If the client provides credentials, handlers are registered.
     */
    public initialize(props: AwsInitializationOptions) {
        this.registerCredentialsPushHandlers(props)
    }

    private async registerCredentialsPushHandlers(props: AwsInitializationOptions) {
        if (props.credentials?.providesIam) {
            this.registerIamCredentialsPushHandlers()
        }

        if (props.credentials?.providesBearerToken) {
            this.registerBearerTokenPushHandlers()
        }
    }

    private registerIamCredentialsPushHandlers(): void {
        this.connection.console.info('Server: Registering IAM credentials push handlers')

        // Handle when host sends us credentials to use
        this.connection.onRequest(
            credentialsProtocolMethodNames.iamCredentialsUpdate,
            async (request: UpdateCredentialsRequest) => {
                try {
                    const rawCredentials = await this.decodeCredentialsRequestToken<
                        IamCredentials & { expireTime?: Date }
                    >(request)

                    // Normalize legacy expireTime field to standard expiration field
                    const iamCredentials: IamCredentials = {
                        ...rawCredentials,
                        expiration: rawCredentials.expiration || rawCredentials.expireTime,
                    }

                    this.validateIamCredentialsFields(iamCredentials)

                    this.pushedCredentials = iamCredentials
                    this.connection.console.info('Server: The language server received updated credentials data.')
                } catch (error) {
                    this.pushedCredentials = undefined
                    this.connection.console.error(
                        `Server: Failed to set credentials: ${error}. Server credentials have been removed.`
                    )
                }
            }
        )

        // Handle when host tells us we have no credentials to use
        this.connection.onNotification(credentialsProtocolMethodNames.iamCredentialsDelete, () => {
            this.pushedCredentials = undefined
            this.connection.console.info('Server: The language server credentials have been removed.')
        })
    }

    /**
     * Throws an error if credentials fields are missing
     */
    private validateIamCredentialsFields(credentials: IamCredentials): void {
        // Currently this is a proof of concept
        // TODO : validate that iamCredentials fields are actually set
        if (credentials.accessKeyId === undefined) {
            throw new Error('Missing property: accessKeyId')
        }
        if (credentials.secretAccessKey === undefined) {
            throw new Error('Missing property: secretAccessKey')
        }
    }

    private registerBearerTokenPushHandlers(): void {
        this.connection.console.info('Server: Registering bearer token push handlers')

        // Handle when host sends us credentials to use
        this.connection.onRequest(
            credentialsProtocolMethodNames.iamBearerTokenUpdate,
            async (request: UpdateCredentialsRequest) => {
                try {
                    const bearerToken = await this.decodeCredentialsRequestToken<BearerToken>(request)

                    this.validateBearerTokenFields(bearerToken)

                    this.pushedToken = bearerToken
                    this.connection.console.info('Server: The language server received an updated bearer token.')
                } catch (error) {
                    this.pushedToken = undefined
                    this.connection.console.error(
                        `Server: Failed to set bearer token: ${error}. Server bearer token has been removed.`
                    )
                }
            }
        )

        // Handle when host tells us we have no credentials to use
        this.connection.onNotification(credentialsProtocolMethodNames.iamBearerTokenDelete, () => {
            this.pushedToken = undefined
            this.connection.console.info('Server: The language server bearer token has been removed.')
        })
    }

    /**
     * Throws an error if credentials fields are missing
     */
    private validateBearerTokenFields(bearerToken: BearerToken): void {
        // Currently this is a proof of concept
        // TODO : validate that BearerToken fields are actually set
        if (bearerToken.token === undefined) {
            throw new Error('Missing property: token')
        }
    }

    /**
     * Provides IAM based credentials. Throws NoCredentialsError if no credentials are available
     */
    public async resolveIamCredentials(token: CancellationToken): Promise<IamCredentials> {
        if (!this.pushedCredentials) {
            throw new NoCredentialsError()
        }

        return this.pushedCredentials
    }

    /**
     * Provides a bearer token. Throws NoCredentialsError if bearer token is not available
     */
    public async resolveBearerToken(token: CancellationToken): Promise<BearerToken> {
        if (!this.pushedToken) {
            throw new NoCredentialsError()
        }

        return this.pushedToken
    }

    /**
     * Provides a atx bearer token. Throws NoCredentialsError if bearer token is not available
     */
    public async resolveAtxBearerToken(token: CancellationToken): Promise<BearerToken> {
        if (!this.pushedAtxToken) {
            throw new NoCredentialsError()
        }

        return this.pushedAtxToken
    }

    private async decodeCredentialsRequestToken<T>(request: UpdateCredentialsRequest): Promise<T> {
        if (!this.key) {
            throw new Error('no encryption key')
        }

        if (this.credentialsEncoding === 'JWT') {
            // The host encrypts with the session key itself (alg 'dir', enc 'A256GCM'). Accept only that, so a
            // token that wraps a content key with the session key (A256KW, A256GCMKW) is rejected. jose still
            // checks the exp and nbf claims when a token has them.
            const result = await jwtDecrypt(request.data, this.key, {
                keyManagementAlgorithms: ['dir'],
                contentEncryptionAlgorithms: ['A256GCM'],
            })

            if (!result.payload.data) {
                throw new Error('JWT payload data not found')
            }

            return result.payload.data as T
        }

        throw new Error(`Token encoding not implemented: ${this.credentialsEncoding}`)
    }
}
