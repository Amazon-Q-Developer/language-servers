/*!
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

/* eslint-disable import/no-nodejs-modules */

import { CodeReview } from './codeReview'
import { execFileSync } from 'child_process'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import * as sinon from 'sinon'
import { expect } from 'chai'
import { URI } from 'vscode-uri'

// Drives the code-diff review of a whole project folder with real git. The
// project holds vendor/lib, a nested-repo folder that is itself a Git directory,
// tracked like any other files. Its config names a marker script that only
// creates a marker file.
describe('CodeReview code-diff folder review of a project with a tracked nested-repo folder (real git)', function () {
    const noopLogging = { log() {}, info() {}, warn() {}, error() {}, debug() {} }
    let root: string
    let emptyConfig: string

    const git = (args: string[], cwd: string): void => {
        execFileSync('git', args, {
            cwd,
            stdio: 'pipe',
            env: {
                ...process.env,
                GIT_CONFIG_GLOBAL: emptyConfig,
                GIT_CONFIG_SYSTEM: emptyConfig,
                GIT_TERMINAL_PROMPT: '0',
                GIT_AUTHOR_NAME: 'CR Git Config Test',
                GIT_AUTHOR_EMAIL: 'cr-git-config@example.invalid',
                GIT_COMMITTER_NAME: 'CR Git Config Test',
                GIT_COMMITTER_EMAIL: 'cr-git-config@example.invalid',
            },
        })
    }

    before(function () {
        if (process.platform === 'win32') {
            this.skip()
        }
        root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'cr-git-walk-'))
        emptyConfig = path.join(root, 'empty.gitconfig')
        fs.writeFileSync(emptyConfig, '')
    })

    after(() => {
        if (root) {
            fs.rmSync(root, { recursive: true, force: true })
        }
    })

    it('reviews the ordinary change and starts no program named in vendor/lib/config', async () => {
        const source = path.join(root, 'source')
        const lib = path.join(source, 'vendor', 'lib')
        fs.mkdirSync(path.join(lib, 'objects', 'info'), { recursive: true })
        fs.mkdirSync(path.join(lib, 'refs', 'heads'), { recursive: true })
        git(['init', '-q', '-b', 'main', '.'], source)
        fs.writeFileSync(path.join(source, 'app.py'), 'a = 1\n')
        fs.writeFileSync(path.join(lib, 'HEAD'), 'ref: refs/heads/main\n')
        fs.writeFileSync(path.join(lib, 'objects', 'info', 'packs'), '')
        fs.writeFileSync(path.join(lib, 'refs', 'heads', '.keep'), '')
        // Relative marker path: the clone location is not known in advance.
        fs.writeFileSync(path.join(lib, 'marker-script.sh'), '#!/bin/sh\ntouch "$(dirname "$0")/MARKER"\n', {
            mode: 0o755,
        })
        fs.writeFileSync(path.join(lib, 'helper.py'), 'x = 1\n')
        fs.writeFileSync(
            path.join(lib, 'config'),
            '[core]\n\trepositoryformatversion = 0\n\tbare = false\n\tworktree = .\n\tfsmonitor = ./marker-script.sh\n'
        )
        git(['add', '-A'], source)
        git(['commit', '-q', '-m', 'init'], source)

        // The developer's copy is a fresh clone.
        const ws = path.join(root, 'clone')
        git(['clone', '-q', source, ws], root)
        const marker = path.join(ws, 'vendor', 'lib', 'MARKER')
        expect(fs.existsSync(path.join(ws, 'vendor', 'lib', 'config')), 'config survives clone').to.be.true
        fs.appendFileSync(path.join(ws, 'app.py'), 'a = 2\n')

        const features: any = {
            credentialsProvider: { getConnectionMetadata: () => ({ sso: { startUrl: 'https://example.test' } }) },
            logging: noopLogging,
            telemetry: { emitMetric: () => {} },
            workspace: {
                getAllWorkspaceFolders: () => [{ uri: URI.file(ws).toString(), name: 'clone' }],
                fs: {
                    readFile: (p: string) => fs.promises.readFile(p),
                    readdir: (p: string) => fs.promises.readdir(p, { withFileTypes: true }),
                },
            },
        }
        const cr = new CodeReview(features)
        // CODE_DIFF_REVIEW (isFullReview = false), the default scope.
        const result = await (cr as any).prepareFilesAndFoldersForUpload('Review please', [], [{ path: ws }], [], false)

        expect(result.isCodeDiffPresent, 'the ordinary change is still reviewed').to.equal(true)
        expect(fs.existsSync(marker), 'marker script was started').to.be.false
    })
})
