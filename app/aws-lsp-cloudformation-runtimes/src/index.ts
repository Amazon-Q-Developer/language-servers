import {
    CloudFormationServer,
    CloudFormationServerProps,
    CloudFormationServiceProps,
    createCloudFormationService,
    jsonSchemaUrl,
} from '@aws/lsp-cloudformation'
import { httpsUtils } from '@aws/lsp-core'
import { ProposedFeatures, createConnection } from 'vscode-languageserver/node'
import { createJsonSchemaResolver } from './schemaResolver'

const connection = createConnection(ProposedFeatures.all)

const serviceProps: CloudFormationServiceProps = {
    displayName: CloudFormationServer.serverId,
    defaultSchemaUri: jsonSchemaUrl,
    uriResolver: createJsonSchemaResolver(jsonSchemaUrl),
}

const cloudformationService = createCloudFormationService(serviceProps)

const props: CloudFormationServerProps = {
    connection,
    cloudformationService: cloudformationService,
}

async function getFileAsync(url: string): Promise<string> {
    const response = await httpsUtils.requestContent(url)
    return response.content
}

export const server = new CloudFormationServer(props)
