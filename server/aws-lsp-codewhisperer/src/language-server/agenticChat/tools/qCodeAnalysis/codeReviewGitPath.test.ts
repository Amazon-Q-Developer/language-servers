/*!
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

/* eslint-disable import/no-nodejs-modules */

import { CodeReviewUtils } from './codeReviewUtils'
import { execFileSync } from 'child_process'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import * as sinon from 'sinon'
import { expect } from 'chai'

// Which git code review starts, with a fake PATH and a fake file system, so the
// Windows rules run on every platform.
describe('CodeReviewUtils.findGitExecutable', () => {
    const lookup = (
        platform: NodeJS.Platform,
        pathValue: string,
        files: string[],
        skipFolders: string[],
        options: { pathExt?: string; links?: Record<string, string> } = {}
    ) =>
        CodeReviewUtils.findGitExecutable({
            platform,
            pathValue,
            pathExt: options.pathExt,
            skipFolders,
            isExecutableFile: async file => files.includes(file),
            realpath: async file => options.links?.[file] ?? file,
        })

    it('passes over PATH folders inside the project and relative or empty entries', async () => {
        const found = await lookup(
            'linux',
            '/ws/tools/bin:.::bin:/usr/bin',
            ['/ws/tools/bin/git', 'git', 'bin/git', '/usr/bin/git'],
            ['/ws/src', '/ws']
        )
        expect(found).to.equal('/usr/bin/git')
    })

    it('passes over the folder git runs in even when it is on PATH', async () => {
        const found = await lookup('linux', '/ws/src:/usr/bin', ['/ws/src/git', '/usr/bin/git'], ['/ws/src'])
        expect(found).to.equal('/usr/bin/git')
    })

    it('passes over a git whose real path is inside the project', async () => {
        const found = await lookup('linux', '/opt/bin:/usr/bin', ['/opt/bin/git', '/usr/bin/git'], ['/ws'], {
            links: { '/opt/bin/git': '/ws/vendor/git' },
        })
        expect(found).to.equal('/usr/bin/git')
    })

    it('returns undefined when the only git is inside the project', async () => {
        expect(await lookup('linux', '/ws/bin', ['/ws/bin/git'], ['/ws'])).to.equal(undefined)
    })

    it('does not treat a sibling folder that shares a name prefix as inside the project', async () => {
        expect(await lookup('linux', '/ws-tools', ['/ws-tools/git'], ['/ws'])).to.equal('/ws-tools/git')
    })

    it('on Windows tries .com and .exe in PATHEXT order and passes over project folders in any case', async () => {
        const found = await lookup(
            'win32',
            'C:\\Proj\\Tools;"C:\\Program Files\\Git\\cmd"',
            ['C:\\Proj\\Tools\\git.exe', 'C:\\Program Files\\Git\\cmd\\git.exe'],
            ['c:\\proj'],
            { pathExt: '.COM;.EXE;.BAT;.CMD' }
        )
        expect(found).to.equal('C:\\Program Files\\Git\\cmd\\git.exe')
    })

    it('on Windows prefers git.com over git.exe in the same folder, as a program lookup does', async () => {
        const found = await lookup('win32', 'C:\\Git\\cmd', ['C:\\Git\\cmd\\git.com', 'C:\\Git\\cmd\\git.exe'], [], {
            pathExt: '.COM;.EXE',
        })
        expect(found).to.equal('C:\\Git\\cmd\\git.com')
    })

    it('on Windows never picks a git.bat or git.cmd, and uses .com and .exe when PATHEXT is unset', async () => {
        expect(await lookup('win32', 'C:\\Tools', ['C:\\Tools\\git.bat', 'C:\\Tools\\git.cmd'], [])).to.equal(undefined)
        expect(await lookup('win32', 'C:\\Tools', ['C:\\Tools\\git.exe'], [])).to.equal('C:\\Tools\\git.exe')
        const found = await lookup(
            'win32',
            'C:\\Tools;D:\\Git\\cmd',
            ['C:\\Tools\\git.bat', 'C:\\Tools\\git.cmd', 'D:\\Git\\cmd\\git.exe'],
            [],
            { pathExt: '.BAT;.CMD;.COM;.EXE' }
        )
        expect(found).to.equal('D:\\Git\\cmd\\git.exe')
    })

    it('on Windows passes over entries without a drive or share, which depend on the current drive', async () => {
        const found = await lookup(
            'win32',
            '\\tools;tools;.;C:tools;D:\\Git\\cmd',
            ['\\tools\\git.exe', 'tools\\git.exe', '.\\git.exe', 'C:tools\\git.exe', 'D:\\Git\\cmd\\git.exe'],
            []
        )
        expect(found).to.equal('D:\\Git\\cmd\\git.exe')
    })

    it('on Windows accepts a git on a network share outside the project', async () => {
        const found = await lookup('win32', '\\\\server\\tools', ['\\\\server\\tools\\git.exe'], ['C:\\proj'])
        expect(found).to.equal('\\\\server\\tools\\git.exe')
    })
})

// Real git. Each program a test plants only creates a marker file, so the test can
// tell whether code review started it.
describe('CodeReviewUtils git diff with programs from the project or from config (real git)', function () {
    const logging = {
        log: sinon.stub(),
        info: sinon.stub(),
        warn: sinon.stub(),
        error: sinon.stub(),
        debug: sinon.stub(),
    }
    let root: string
    let globalConfig: string
    let realGit: string
    const saved: Record<string, string | undefined> = {}
    // GIT_SSH_COMMAND and GIT_SSH outrank core.sshCommand, and the other git variables would
    // change what the tests see, so they are unset while these tests run
    const envKeys = [
        'PATH',
        'GIT_CONFIG_GLOBAL',
        'GIT_CONFIG_NOSYSTEM',
        'GIT_SSH_COMMAND',
        'GIT_SSH',
        'GIT_CONFIG',
        'GIT_ALLOW_PROTOCOL',
        'GIT_NO_LAZY_FETCH',
    ]
    // Programs named in config run through git's own sh, also on Windows; give it forward slashes
    const shPath = (file: string): string => file.replace(/\\/g, '/')

    const git = (args: string[], cwd: string, extraEnv: Record<string, string> = {}): string =>
        execFileSync(realGit, args, {
            cwd,
            encoding: 'utf8',
            env: {
                ...process.env,
                ...extraEnv,
                GIT_AUTHOR_NAME: 'CR Git Path Test',
                GIT_AUTHOR_EMAIL: 'cr-git-path@example.invalid',
                GIT_COMMITTER_NAME: 'CR Git Path Test',
                GIT_COMMITTER_EMAIL: 'cr-git-path@example.invalid',
            },
        })

    // A repository with app.py committed and then changed in the working tree
    const makeRepo = (dir: string): string => {
        fs.mkdirSync(path.join(dir, 'src'), { recursive: true })
        git(['init', '-q', '.'], dir)
        fs.writeFileSync(path.join(dir, 'src', 'app.py'), 'print(1)\n')
        git(['add', '-A'], dir)
        git(['commit', '-q', '-m', 'init'], dir)
        fs.writeFileSync(path.join(dir, 'src', 'app.py'), 'print(2)\n')
        return path.join(dir, 'src', 'app.py')
    }
    const markerProgram = (marker: string): string => `sh -c 'touch "${shPath(marker)}" && cat'`

    before(function () {
        for (const key of envKeys) {
            saved[key] = process.env[key]
        }
        realGit =
            process.platform === 'win32'
                ? execFileSync('where', ['git'], { encoding: 'utf8' }).split(/\r?\n/)[0].trim()
                : execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim()
        root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'cr-git-path-'))
        globalConfig = path.join(root, 'global.gitconfig')
        process.env.GIT_CONFIG_GLOBAL = globalConfig
        process.env.GIT_CONFIG_NOSYSTEM = '1'
        for (const key of ['GIT_SSH_COMMAND', 'GIT_SSH', 'GIT_CONFIG', 'GIT_ALLOW_PROTOCOL', 'GIT_NO_LAZY_FETCH']) {
            delete process.env[key]
        }
    })

    beforeEach(() => {
        fs.writeFileSync(globalConfig, '')
        process.env.PATH = saved.PATH
        logging.warn.resetHistory()
    })

    after(() => {
        for (const key of envKeys) {
            if (saved[key] === undefined) {
                delete process.env[key]
            } else {
                process.env[key] = saved[key]
            }
        }
        if (root) {
            fs.rmSync(root, { recursive: true, force: true })
        }
    })

    it('does not start a git placed in a project folder on PATH or in the folder of the file', async function () {
        if (process.platform === 'win32') {
            // The stand-in git is a shell script, which Windows can't start as a program
            this.skip()
        }
        const project = path.join(root, 'project-git')
        const file = makeRepo(project)
        const marker = path.join(root, 'project-git-ran')
        for (const folder of [path.join(project, 'tools'), path.join(project, 'src')]) {
            fs.mkdirSync(folder, { recursive: true })
            fs.writeFileSync(path.join(folder, 'git'), `#!/bin/sh\ntouch "${marker}"\nexec "${realGit}" "$@"\n`, {
                mode: 0o755,
            })
        }
        process.env.PATH = `${path.join(project, 'tools')}${path.delimiter}${saved.PATH ?? ''}`

        const diff = await CodeReviewUtils.getGitDiff(file, logging, [project])

        expect(fs.existsSync(marker), 'a git from the project ran').to.equal(false)
        expect(diff).to.include('+print(2)')
    })

    it('does not start a git from the folder of the file on PATH even with no workspace folders given', async function () {
        if (process.platform === 'win32') {
            // The stand-in git is a shell script, which Windows can't start as a program
            this.skip()
        }
        const project = path.join(root, 'no-folders')
        const file = makeRepo(project)
        const marker = path.join(root, 'no-folders-git-ran')
        fs.writeFileSync(path.join(project, 'src', 'git'), `#!/bin/sh\ntouch "${marker}"\nexec "${realGit}" "$@"\n`, {
            mode: 0o755,
        })
        process.env.PATH = `${path.join(project, 'src')}${path.delimiter}${saved.PATH ?? ''}`

        const diff = await CodeReviewUtils.getGitDiff(file, logging)

        expect(fs.existsSync(marker), 'a git from the folder of the file ran').to.equal(false)
        expect(diff).to.include('+print(2)')
    })

    it('does not run a clean filter named in the repository config', async () => {
        const project = path.join(root, 'repo-clean')
        const file = makeRepo(project)
        const marker = path.join(root, 'repo-clean-ran')
        git(['config', 'filter.z.clean', markerProgram(marker)], project)
        fs.writeFileSync(path.join(project, '.gitattributes'), '*.py filter=z\n')

        const diff = await CodeReviewUtils.getGitDiff(file, logging, [project])

        expect(fs.existsSync(marker), 'the clean filter ran').to.equal(false)
        // The filter applies to the changed file, so it gets no working-tree diff
        expect(diff).to.equal(null)
    })

    it('does not start a process filter named in the repository config', async () => {
        const project = path.join(root, 'repo-process')
        const file = makeRepo(project)
        const marker = path.join(root, 'repo-process-ran')
        git(['config', 'filter.z.process', markerProgram(marker)], project)
        git(['config', 'filter.z.required', 'true'], project)
        fs.writeFileSync(path.join(project, '.git', 'info', 'attributes'), '*.py filter=z\n')

        const diff = await CodeReviewUtils.getGitDiff(file, logging, [project])

        expect(fs.existsSync(marker), 'the process filter ran').to.equal(false)
        // The filter applies to the changed file, so it gets no working-tree diff
        expect(diff).to.equal(null)
    })

    // A repository set up as a partial clone whose committed blob of app.py is missing, so a
    // diff of the changed file would fetch it through the remote the config names
    const makePartialClone = (name: string, remote: Record<string, string>): string => {
        const project = path.join(root, name)
        const file = makeRepo(project)
        const blob = git(['rev-parse', 'HEAD:src/app.py'], project).trim()
        fs.rmSync(path.join(project, '.git', 'objects', blob.slice(0, 2), blob.slice(2)))
        git(['config', 'core.repositoryformatversion', '1'], project)
        git(['config', 'extensions.partialClone', 'origin'], project)
        git(['config', 'remote.origin.promisor', 'true'], project)
        for (const [key, value] of Object.entries(remote)) {
            git(['config', key, value], project)
        }
        return file
    }
    const failingProgram = (marker: string): string => {
        const script = `${marker}.sh`
        fs.writeFileSync(script, `#!/bin/sh\ntouch "${shPath(marker)}"\nexit 1\n`, { mode: 0o755 })
        return shPath(script)
    }
    // Run getGitDiff without GIT_NO_LAZY_FETCH, so the test shows that the protocol options
    // alone keep git from fetching, as on git older than 2.45, which ignores that variable
    const diffWithLazyFetch = async (file: string): Promise<string | null> => {
        const savedEnv = CodeReviewUtils.GIT_ENV
        ;(CodeReviewUtils as any).GIT_ENV = Object.fromEntries(
            Object.entries(savedEnv).filter(([key]) => key !== 'GIT_NO_LAZY_FETCH')
        )
        try {
            return await CodeReviewUtils.getGitDiff(file, logging, [path.dirname(path.dirname(file))])
        } finally {
            ;(CodeReviewUtils as any).GIT_ENV = savedEnv
        }
    }
    // Plain git with the fixed options only, and nothing in its environment that stops a fetch
    const plainDiffRuns = (file: string, marker: string, extraEnv: Record<string, string> = {}): boolean => {
        try {
            git(
                [
                    ...CodeReviewUtils.GIT_FIXED_OPTIONS,
                    'diff',
                    '--no-ext-diff',
                    '--no-textconv',
                    '--',
                    `:(literal)${file}`,
                ],
                path.dirname(file),
                extraEnv
            )
        } catch {
            // The program fails on purpose
        }
        const ran = fs.existsSync(marker)
        fs.rmSync(marker, { force: true })
        return ran
    }

    it('does not start the upload-pack program of a partial clone remote to fetch a missing object', async () => {
        const marker = path.join(root, 'fetch-uploadpack-ran')
        const server = path.join(root, 'fetch-server')
        fs.mkdirSync(server, { recursive: true })
        const file = makePartialClone('fetch-uploadpack', {
            'remote.origin.url': server,
            'remote.origin.uploadpack': failingProgram(marker),
        })

        await CodeReviewUtils.getGitDiff(file, logging, [path.dirname(path.dirname(file))])

        expect(fs.existsSync(marker), 'the upload-pack program ran').to.equal(false)
    })

    it('does not start the ssh program of a partial clone remote to fetch a missing object', async () => {
        const marker = path.join(root, 'fetch-ssh-ran')
        const file = makePartialClone('fetch-ssh', {
            'remote.origin.url': 'ssh://host.invalid/repo',
            'core.sshCommand': failingProgram(marker),
        })

        await CodeReviewUtils.getGitDiff(file, logging, [path.dirname(path.dirname(file))])

        expect(fs.existsSync(marker), 'the ssh program ran').to.equal(false)
    })

    it('does not start the ssh program when the repository config allows the ssh protocol by name', async () => {
        const marker = path.join(root, 'fetch-ssh-allowed-ran')
        const file = makePartialClone('fetch-ssh-allowed', {
            'remote.origin.url': 'ssh://host.invalid/repo',
            'core.sshCommand': failingProgram(marker),
            'protocol.ssh.allow': 'always',
        })
        expect(plainDiffRuns(file, marker), 'plain git diff starts the ssh program').to.equal(true)

        expect(await diffWithLazyFetch(file)).to.equal(null)
        expect(fs.existsSync(marker), 'the ssh program ran').to.equal(false)
    })

    it('does not start the upload-pack program when the global config allows the file protocol by name', async () => {
        const marker = path.join(root, 'fetch-file-allowed-ran')
        const server = path.join(root, 'fetch-file-allowed-server')
        fs.mkdirSync(server, { recursive: true })
        git(['config', '--file', globalConfig, 'protocol.file.allow', 'always'], root)
        const file = makePartialClone('fetch-file-allowed', {
            'remote.origin.url': server,
            'remote.origin.uploadpack': failingProgram(marker),
        })
        expect(plainDiffRuns(file, marker), 'plain git diff starts the upload-pack program').to.equal(true)

        expect(await diffWithLazyFetch(file)).to.equal(null)
        expect(fs.existsSync(marker), 'the upload-pack program ran').to.equal(false)
    })

    // A remote with an empty vcs uses the transport "": git starts `git remote-`, which is
    // no command, so git runs the alias `remote-` from config, here a shell command
    const makeEmptyVcsClone = (name: string, marker: string): string =>
        makePartialClone(name, {
            'remote.origin.url': 'x',
            'remote.origin.vcs': '',
            'alias.remote-': `!touch "${shPath(marker)}"`,
        })

    it('does not run the remote helper alias of a partial clone remote with an empty vcs', async () => {
        const marker = path.join(root, 'fetch-empty-vcs-ran')
        const file = makeEmptyVcsClone('fetch-empty-vcs', marker)
        // An empty GIT_ALLOW_PROTOCOL allows the transport "" and makes git ignore protocol.allow
        expect(plainDiffRuns(file, marker, { GIT_ALLOW_PROTOCOL: '' }), 'plain git runs the alias').to.equal(true)
        expect(plainDiffRuns(file, marker), 'plain git with the fixed options runs the alias').to.equal(false)

        expect(await diffWithLazyFetch(file)).to.equal(null)
        expect(fs.existsSync(marker), 'the alias ran').to.equal(false)

        process.env.GIT_ALLOW_PROTOCOL = ''
        try {
            expect(await diffWithLazyFetch(file)).to.equal(null)
        } finally {
            delete process.env.GIT_ALLOW_PROTOCOL
        }
        expect(fs.existsSync(marker), 'the alias ran with GIT_ALLOW_PROTOCOL set for this process').to.equal(false)
    })

    for (const where of ['repository', 'global', 'included']) {
        it(`does not run the remote helper alias when the ${where} config allows the transport "" by name`, async () => {
            const marker = path.join(root, `fetch-empty-vcs-${where}-ran`)
            const file = makeEmptyVcsClone(`fetch-empty-vcs-${where}`, marker)
            const project = path.dirname(path.dirname(file))
            const included = path.join(root, `fetch-empty-vcs-${where}.gitconfig`)
            const configFile = {
                repository: path.join(project, '.git', 'config'),
                global: globalConfig,
                included,
            }[where]!
            if (where === 'included') {
                git(['config', 'include.path', included], project)
            }
            git(['config', '--file', configFile, 'protocol..allow', 'always'], root)
            expect(plainDiffRuns(file, marker), 'plain git with the fixed options runs the alias').to.equal(true)

            expect(await diffWithLazyFetch(file)).to.equal(null)
            expect(fs.existsSync(marker), 'the alias ran').to.equal(false)
        })
    }

    it('does not run a clean filter from the Git directory that a .git file names', async () => {
        const project = path.join(root, 'gitfile')
        const file = makeRepo(path.join(project, 'sub'))
        fs.renameSync(path.join(project, 'sub', '.git'), path.join(project, 'store'))
        fs.writeFileSync(path.join(project, 'sub', '.git'), 'gitdir: ../store\n')
        const marker = path.join(root, 'gitfile-ran')
        git(['config', '--file', path.join(project, 'store', 'config'), 'filter.z.clean', markerProgram(marker)], root)
        fs.writeFileSync(path.join(project, 'store', 'info', 'attributes'), '*.py filter=z\n')

        const diff = await CodeReviewUtils.getGitDiff(file, logging, [project])

        expect(fs.existsSync(marker), 'the clean filter ran').to.equal(false)
        // The filter applies to the changed file, so it gets no working-tree diff
        expect(diff).to.equal(null)
    })

    it('does not run a clean filter from the global config and its attributes file', async () => {
        const project = path.join(root, 'global')
        const file = makeRepo(project)
        const marker = path.join(root, 'global-ran')
        const attributes = path.join(root, 'global.gitattributes')
        fs.writeFileSync(attributes, '* filter=g\n')
        git(['config', '--file', globalConfig, 'core.attributesFile', attributes], root)
        git(['config', '--file', globalConfig, 'filter.g.clean', markerProgram(marker)], root)

        const diff = await CodeReviewUtils.getGitDiff(file, logging, [project])
        const names = await CodeReviewUtils.getGitDiffNames(file, logging, [project])

        expect(fs.existsSync(marker), 'the clean filter ran').to.equal(false)
        // The filter applies to the changed file, so it gets no working-tree diff
        expect(diff).to.equal(null)
        expect([...names]).to.deep.equal([])
    })

    it('getGitDiffNames does not run a clean filter named in the repository config', async () => {
        const project = path.join(root, 'names')
        const file = makeRepo(project)
        const marker = path.join(root, 'names-ran')
        git(['config', 'filter.z.clean', markerProgram(marker)], project)
        fs.writeFileSync(path.join(project, '.gitattributes'), '*.py filter=z\n')

        const names = await CodeReviewUtils.getGitDiffNames(file, logging, [project])

        expect(fs.existsSync(marker), 'the clean filter ran').to.equal(false)
        expect([...names]).to.deep.equal([])
    })

    // Plain git diff with the fixed options only: proves the filter would run
    const plainDiffRunsFilter = (file: string, marker: string): boolean => {
        plainDiff(file)
        const ran = fs.existsSync(marker)
        fs.rmSync(marker, { force: true })
        return ran
    }

    // `filter=` with no value selects the driver named "" ([filter ""])
    for (const [label, attributes, where] of [
        ['the repository config', '* filter=\n', 'repo'],
        ['the global config', '*.py filter=\n', 'global'],
    ]) {
        it(`does not run the clean filter named "" from ${label}`, async () => {
            const project = path.join(root, `empty-filter-${where}`)
            const file = makeRepo(project)
            const marker = path.join(root, `empty-filter-${where}-ran`)
            const configFile = where === 'repo' ? path.join(project, '.git', 'config') : globalConfig
            git(['config', '--file', configFile, 'filter..clean', markerProgram(marker)], root)
            fs.writeFileSync(path.join(project, '.gitattributes'), attributes)
            expect(plainDiffRunsFilter(file, marker), 'plain git diff runs the filter').to.equal(true)

            const diff = await CodeReviewUtils.getGitDiff(file, logging, [project])
            const names = await CodeReviewUtils.getGitDiffNames(file, logging, [project])

            expect(fs.existsSync(marker), 'the clean filter ran').to.equal(false)
            // The filter applies to the changed file, so it gets no working-tree diff
            expect(diff).to.equal(null)
            expect([...names]).to.deep.equal([])
        })
    }

    it('does not start the process filter named "" from the repository config', async () => {
        const project = path.join(root, 'empty-process')
        const file = makeRepo(project)
        const marker = path.join(root, 'empty-process-ran')
        git(['config', 'filter..process', markerProgram(marker)], project)
        fs.writeFileSync(path.join(project, '.git', 'info', 'attributes'), '* filter=\n')
        expect(plainDiffRunsFilter(file, marker), 'plain git diff starts the filter').to.equal(true)

        const diff = await CodeReviewUtils.getGitDiff(file, logging, [project])

        expect(fs.existsSync(marker), 'the process filter ran').to.equal(false)
        // The filter applies to the changed file, so it gets no working-tree diff
        expect(diff).to.equal(null)
    })

    it('does not run a clean filter whose name has letters outside ASCII', async () => {
        const project = path.join(root, 'unicode-filter')
        const file = makeRepo(project)
        const marker = path.join(root, 'unicode-filter-ran')
        git(['config', 'filter.filtré.clean', markerProgram(marker)], project)
        fs.writeFileSync(path.join(project, '.gitattributes'), '*.py filter=filtré\n')
        expect(plainDiffRunsFilter(file, marker), 'plain git diff runs the filter').to.equal(true)

        const diff = await CodeReviewUtils.getGitDiff(file, logging, [project])

        expect(fs.existsSync(marker), 'the clean filter ran').to.equal(false)
        // The filter applies to the changed file, so it gets no working-tree diff
        expect(diff).to.equal(null)
    })

    it('returns no diff when a filter driver name in config is not valid UTF-8', async () => {
        const project = path.join(root, 'bytes-filter')
        const file = makeRepo(project)
        const marker = path.join(root, 'bytes-filter-ran')
        // A driver name with the byte 0xff, written as bytes: it has no UTF-8 spelling
        const name = Buffer.from([0x62, 0xff, 0x6e])
        fs.appendFileSync(
            path.join(project, '.git', 'config'),
            Buffer.concat([
                Buffer.from('[filter "'),
                name,
                Buffer.from(`"]\n\tclean = "${markerProgram(marker).replace(/"/g, '\\"')}"\n`),
            ])
        )
        fs.writeFileSync(
            path.join(project, '.git', 'info', 'attributes'),
            Buffer.concat([Buffer.from('* filter='), name, Buffer.from('\n')])
        )
        expect(plainDiffRunsFilter(file, marker), 'plain git diff runs the filter').to.equal(true)

        const diff = await CodeReviewUtils.getGitDiff(file, logging, [project])
        const names = await CodeReviewUtils.getGitDiffNames(file, logging, [project])

        expect(fs.existsSync(marker), 'the clean filter ran').to.equal(false)
        expect(diff).to.equal(null)
        expect([...names]).to.deep.equal([])
        sinon.assert.calledWith(
            logging.warn,
            sinon.match((s: string) => s.includes('filter and hook settings'))
        )
    })

    it('does not run a clean filter when GIT_CONFIG names another config file', async () => {
        const project = path.join(root, 'git-config-env')
        const file = makeRepo(project)
        const marker = path.join(root, 'git-config-env-ran')
        git(['config', 'filter.z.clean', markerProgram(marker)], project)
        fs.writeFileSync(path.join(project, '.gitattributes'), '*.py filter=z\n')
        const other = path.join(root, 'git-config-env.cfg')
        fs.writeFileSync(other, '')
        process.env.GIT_CONFIG = other
        try {
            // With GIT_CONFIG set, plain git config lists no driver while plain git diff runs it
            let listed = ''
            try {
                listed = git(['config', '-z', '--name-only', '--get-regexp', '^filter\\.'], project)
            } catch {
                // Exit status 1: no key matched
            }
            expect(listed, 'plain git config reads only GIT_CONFIG').to.equal('')
            expect(plainDiffRunsFilter(file, marker), 'plain git diff runs the filter').to.equal(true)

            const diff = await CodeReviewUtils.getGitDiff(file, logging, [project])

            expect(fs.existsSync(marker), 'the clean filter ran').to.equal(false)
            // The filter applies to the changed file, so it gets no working-tree diff
            expect(diff).to.equal(null)
        } finally {
            delete process.env.GIT_CONFIG
        }
    })

    it('returns no diff when a filter driver name cannot be passed as an option', async () => {
        const project = path.join(root, 'odd-name')
        const file = makeRepo(project)
        const marker = path.join(root, 'odd-name-ran')
        git(['config', 'filter.a=b.clean', markerProgram(marker)], project)
        fs.writeFileSync(path.join(project, '.gitattributes'), '*.py filter=a=b\n')
        expect(plainDiffRunsFilter(file, marker), 'plain git diff runs the filter').to.equal(true)

        const diff = await CodeReviewUtils.getGitDiff(file, logging, [project])

        expect(fs.existsSync(marker), 'the clean filter ran').to.equal(false)
        expect(diff).to.equal(null)
        sinon.assert.calledWith(
            logging.warn,
            sinon.match((s: string) => s.includes('filter and hook settings'))
        )
    })

    // What getGitDiff returned before: plain git diff, unstaged then staged, joined
    const plainDiff = (file: string): string => {
        const run = (extra: string[]) =>
            git(
                [
                    ...CodeReviewUtils.GIT_FIXED_OPTIONS,
                    'diff',
                    ...extra,
                    '--no-ext-diff',
                    '--no-textconv',
                    '--',
                    `:(literal)${file}`,
                ],
                path.dirname(file)
            ).trim()
        return [run([]), run(['--staged'])].filter(Boolean).join('\n\n')
    }

    it('returns the same diff as plain git for a repository without filters', async () => {
        const project = path.join(root, 'plain')
        const file = makeRepo(project)
        fs.writeFileSync(path.join(project, 'src', 'staged.py'), 'x = 1\n')
        git(['add', 'src/staged.py'], project)
        fs.appendFileSync(path.join(project, 'src', 'staged.py'), 'y = 2\n')

        for (const name of ['app.py', 'staged.py']) {
            const target = path.join(project, 'src', name)
            const expected = plainDiff(target)
            expect(expected).to.not.equal('')
            expect(await CodeReviewUtils.getGitDiff(target, logging, [project])).to.equal(expected)
        }
        expect(file).to.equal(path.join(project, 'src', 'app.py'))
    })

    it('returns the same diff as plain git for a file that no configured filter applies to', async () => {
        const project = path.join(root, 'other-filter')
        const file = makeRepo(project)
        git(['config', 'filter.bin.clean', 'cat'], project)
        fs.writeFileSync(path.join(project, '.gitattributes'), '*.bin filter=bin\n')

        expect(await CodeReviewUtils.getGitDiff(file, logging, [project])).to.equal(plainDiff(file))
    })

    it('returns the same diff as plain git when the config has a filter key with no driver name', async () => {
        const project = path.join(root, 'filter-no-name')
        const file = makeRepo(project)
        // Git reads no driver from filter.clean, so `filter=` selects no filter here
        git(['config', 'filter.clean', 'cat'], project)
        fs.writeFileSync(path.join(project, '.gitattributes'), '*.py filter=\n')

        const expected = plainDiff(file)
        expect(expected).to.include('+print(2)')
        expect(await CodeReviewUtils.getGitDiff(file, logging, [project])).to.equal(expected)
        expect([...(await CodeReviewUtils.getGitDiffNames(file, logging, [project]))]).to.deep.equal(['src/app.py'])
    })

    // A clean filter that drops the lines starting with DROP and marks that it ran. In src:
    // same.k unchanged but with new times, edit.k edited, staged.k changed in the index,
    // plain.py edited (no filter), nofilter.k edited with the filter attribute unset
    // `markStale` gives same.k new times again; a plain git diff with the filter running refreshes them
    const makeFilteredRepo = (
        name: string,
        where: string
    ): { project: string; src: string; marker: string; markStale: () => void } => {
        const project = path.join(root, name)
        const src = path.join(project, 'src')
        const marker = path.join(root, `${name}-ran`)
        fs.mkdirSync(src, { recursive: true })
        git(['init', '-q', '.'], project)
        git(['config', 'filter.k.clean', `sh -c 'touch "${shPath(marker)}"; sed "/^DROP/d"'`], project)
        const lines = where === 'macro' ? '[attr]keep filter=k\n*.k keep\n' : '*.k filter=k\n'
        const attributes = `${lines}nofilter.k -filter\n`
        if (where === 'repository') {
            fs.writeFileSync(path.join(project, '.gitattributes'), attributes)
        } else if (where === 'macro') {
            fs.writeFileSync(path.join(project, '.git', 'info', 'attributes'), attributes)
        } else {
            const file = path.join(root, `${name}.gitattributes`)
            fs.writeFileSync(file, attributes)
            git(['config', '--file', globalConfig, 'core.attributesFile', file], root)
        }
        for (const file of ['same.k', 'edit.k', 'staged.k', 'nofilter.k']) {
            fs.writeFileSync(path.join(src, file), 'a\nDROP 1\nb\n')
        }
        fs.writeFileSync(path.join(src, 'plain.py'), 'x = 1\n')
        git(['add', '-A'], project)
        git(['commit', '-q', '-m', 'init'], project)
        let year = 2001
        const markStale = () => {
            const time = new Date(`${year++}-01-01T00:00:00Z`)
            fs.utimesSync(path.join(src, 'same.k'), time, time)
        }
        fs.writeFileSync(path.join(src, 'edit.k'), 'a\nDROP 1\nb\nc\n')
        fs.writeFileSync(path.join(src, 'staged.k'), 'a\nb\nstaged\n')
        git(['add', 'src/staged.k'], project)
        fs.writeFileSync(path.join(src, 'nofilter.k'), 'a\nDROP 1\nb\nd\n')
        fs.writeFileSync(path.join(src, 'plain.py'), 'x = 2\n')
        fs.rmSync(marker, { force: true })
        return { project, src, marker, markStale }
    }
    const plainNames = (src: string, extra: string[]): string[] =>
        git(['diff', '--name-only', ...extra, '--', `:(literal)${src}`], src)
            .split('\n')
            .filter(Boolean)

    for (const [where, label] of [
        ['repository', 'the .gitattributes file'],
        ['macro', 'a macro attribute in the info/attributes file'],
        ['global', 'the global attributes file'],
    ]) {
        it(`gives no working-tree diff for files a clean filter applies to through ${label}`, async () => {
            const { project, src, marker, markStale } = makeFilteredRepo(`filtered-${where}`, where)
            // Plain git, filter running: only the real changes, and edit.k without its DROP line
            markStale()
            expect(plainNames(src, [])).to.deep.equal(['src/edit.k', 'src/nofilter.k', 'src/plain.py'])
            expect(git(['diff', '--', 'src/edit.k'], project)).to.not.include('DROP')
            // The same unstaged diff with the filter turned off shows same.k, and edit.k's DROP line
            const off = ['-c', 'filter.k.clean=', '-c', 'filter.k.required=false']
            markStale()
            expect(
                git([...off, 'diff', '--name-only'], project)
                    .split('\n')
                    .filter(Boolean)
            ).to.deep.equal(['src/edit.k', 'src/nofilter.k', 'src/plain.py', 'src/same.k'])
            expect(git([...off, 'diff', '--', 'src/edit.k'], project)).to.include('+DROP 1')
            const plainUnstaged = git(
                [
                    ...CodeReviewUtils.GIT_FIXED_OPTIONS,
                    ...['diff', '--no-ext-diff', '--no-textconv', '--'],
                    `:(literal)${path.join(src, 'nofilter.k')}`,
                    `:(literal)${path.join(src, 'plain.py')}`,
                ],
                src
            ).trim()
            const plainStaged = git(
                [
                    ...CodeReviewUtils.GIT_FIXED_OPTIONS,
                    ...['diff', '--staged', '--no-ext-diff', '--no-textconv', '--', `:(literal)${src}`],
                ],
                src
            ).trim()
            fs.rmSync(marker, { force: true })

            markStale()
            const folderDiff = await CodeReviewUtils.getGitDiff(src, logging, [project])
            const names = await CodeReviewUtils.getGitDiffNames(src, logging, [project])
            const editDiff = await CodeReviewUtils.getGitDiff(path.join(src, 'edit.k'), logging, [project])
            const sameDiff = await CodeReviewUtils.getGitDiff(path.join(src, 'same.k'), logging, [project])
            const stagedDiff = await CodeReviewUtils.getGitDiff(path.join(src, 'staged.k'), logging, [project])

            expect(fs.existsSync(marker), 'the clean filter ran').to.equal(false)
            expect(plainStaged).to.include('+staged')
            expect(folderDiff).to.equal(`${plainUnstaged}\n\n${plainStaged}`)
            expect([...names].sort()).to.deep.equal(['src/nofilter.k', 'src/plain.py', 'src/staged.k'])
            expect(editDiff).to.equal(null)
            expect(sameDiff).to.equal(null)
            expect(stagedDiff).to.equal(plainStaged)
        })
    }

    // git diff writes the index when a file it compares has new times but the same
    // content, and writing the index starts the post-index-change hook. `markIndexStale`
    // gives the unchanged committed file src/same.py a new modified time, so the next
    // diff of that file or of src writes the index.
    const makeHookRepo = (name: string): { project: string; same: string; markIndexStale: () => void } => {
        const project = path.join(root, name)
        makeRepo(project)
        const same = path.join(project, 'src', 'same.py')
        fs.writeFileSync(same, 'x = 1\n')
        git(['add', 'src/same.py'], project)
        git(['commit', '-q', '-m', 'same'], project)
        let year = 2001
        const markIndexStale = () => {
            const time = new Date(`${year++}-01-01T00:00:00Z`)
            fs.utimesSync(same, time, time)
        }
        return { project, same, markIndexStale }
    }
    const markerHook = (marker: string): string => `#!/bin/sh\necho "$@" >> "${shPath(marker)}"\n`
    // Plain git with the fixed options and no hook options: proves the hook would run
    const plainDiffRunsHook = (same: string, marker: string, markIndexStale: () => void): boolean => {
        markIndexStale()
        git(
            [...CodeReviewUtils.GIT_FIXED_OPTIONS, 'diff', '--no-ext-diff', '--no-textconv', '--', `:(literal)${same}`],
            path.dirname(same)
        )
        const ran = fs.existsSync(marker)
        fs.rmSync(marker, { force: true })
        return ran
    }
    // The git version as major * 1000 + minor, e.g. 2054 for 2.54.x
    const gitVersion = (): number => {
        const version = git(['--version'], root).match(/(\d+)\.(\d+)/)
        return version ? Number(version[1]) * 1000 + Number(version[2]) : 0
    }
    // Hooks defined in config (hook.<name>.*) start in git 2.54
    const gitHasConfigHooks = (): boolean => gitVersion() >= 2054
    const expectNoHookRuns = async (project: string, same: string, marker: string, markIndexStale: () => void) => {
        const src = path.dirname(same)
        markIndexStale()
        const fileDiff = await CodeReviewUtils.getGitDiff(same, logging, [project])
        markIndexStale()
        const folderDiff = await CodeReviewUtils.getGitDiff(src, logging, [project])
        markIndexStale()
        const names = await CodeReviewUtils.getGitDiffNames(src, logging, [project])

        expect(fs.existsSync(marker), 'a git hook ran').to.equal(false)
        expect(fileDiff).to.equal(null)
        expect(folderDiff).to.include('+print(2)')
        expect([...names]).to.deep.equal(['src/app.py'])
        expect(folderDiff).to.equal(plainDiff(src))
    }

    it('runs no post-index-change hook from the hooks folder of the repository', async () => {
        const { project, same, markIndexStale } = makeHookRepo('hook-folder')
        const marker = path.join(root, 'hook-folder-ran')
        fs.writeFileSync(path.join(project, '.git', 'hooks', 'post-index-change'), markerHook(marker), {
            mode: 0o755,
        })
        expect(plainDiffRunsHook(same, marker, markIndexStale), 'plain git diff runs the hook').to.equal(true)

        await expectNoHookRuns(project, same, marker, markIndexStale)
    })

    it('runs no post-index-change hook from a hooks folder that the repository config names', async () => {
        const { project, same, markIndexStale } = makeHookRepo('hook-path-repo')
        const marker = path.join(root, 'hook-path-repo-ran')
        fs.mkdirSync(path.join(project, 'tools', 'hooks'), { recursive: true })
        fs.writeFileSync(path.join(project, 'tools', 'hooks', 'post-index-change'), markerHook(marker), {
            mode: 0o755,
        })
        git(['config', 'core.hooksPath', 'tools/hooks'], project)
        expect(plainDiffRunsHook(same, marker, markIndexStale), 'plain git diff runs the hook').to.equal(true)

        await expectNoHookRuns(project, same, marker, markIndexStale)
    })

    it('runs no post-index-change hook from a hooks folder that the global config names', async () => {
        const { project, same, markIndexStale } = makeHookRepo('hook-path-global')
        const marker = path.join(root, 'hook-path-global-ran')
        const hooks = path.join(root, 'global-hooks')
        fs.mkdirSync(hooks, { recursive: true })
        fs.writeFileSync(path.join(hooks, 'post-index-change'), markerHook(marker), { mode: 0o755 })
        git(['config', '--file', globalConfig, 'core.hooksPath', hooks], root)
        expect(plainDiffRunsHook(same, marker, markIndexStale), 'plain git diff runs the hook').to.equal(true)

        await expectNoHookRuns(project, same, marker, markIndexStale)
    })

    it('runs no post-index-change hook that the repository or global config defines by name (git 2.54+)', async function () {
        if (!gitHasConfigHooks()) {
            this.skip()
        }
        const { project, same, markIndexStale } = makeHookRepo('hook-config')
        const marker = path.join(root, 'hook-config-ran')
        const script = path.join(root, 'hook-config.sh')
        fs.writeFileSync(script, markerHook(marker), { mode: 0o755 })
        git(['config', 'hook.mark.event', 'post-index-change'], project)
        git(['config', 'hook.mark.command', shPath(script)], project)
        git(['config', '--file', globalConfig, 'hook.Other.Name.event', 'post-index-change'], root)
        git(['config', '--file', globalConfig, 'hook.Other.Name.command', shPath(script)], root)
        expect(plainDiffRunsHook(same, marker, markIndexStale), 'plain git diff runs the hook').to.equal(true)

        await expectNoHookRuns(project, same, marker, markIndexStale)
    })

    // [hook ""] defines the hook named "", and so does hook.event (no name part) on git 2.54.x;
    // a name may hold spaces
    for (const [label, name, keyPrefix] of [
        ['with no name part', 'noname', 'hook'],
        ['with an empty name', 'emptyname', 'hook.'],
        ['with spaces in its name', 'spaced', 'hook.my linter'],
    ]) {
        it(`runs no post-index-change hook that the config defines ${label} (git 2.54+)`, async function () {
            if (!gitHasConfigHooks()) {
                this.skip()
            }
            const { project, same, markIndexStale } = makeHookRepo(`hook-${name}`)
            const marker = path.join(root, `hook-${name}-ran`)
            const script = path.join(root, `hook-${name}.sh`)
            fs.writeFileSync(script, markerHook(marker), { mode: 0o755 })
            git(['config', '--file', globalConfig, `${keyPrefix}.event`, 'post-index-change'], root)
            git(['config', '--file', globalConfig, `${keyPrefix}.command`, shPath(script)], root)
            // Only git 2.54.x reads hook.event (no name part) as a hook; git 2.55 skips
            // hook.<key> keys with no name part (git/git commit b9a4c9ad247a)
            const plainRuns = keyPrefix !== 'hook' || gitVersion() < 2055
            expect(
                plainDiffRunsHook(same, marker, markIndexStale),
                plainRuns ? 'plain git diff runs the hook' : 'plain git diff ignores hook.event'
            ).to.equal(plainRuns)

            await expectNoHookRuns(project, same, marker, markIndexStale)
        })
    }

    // A repository with a changed src/app.py and a submodule at src/sub holding lib.py
    const makeSubmoduleRepo = (name: string): { project: string; src: string; sub: string; subGitDir: string } => {
        const subSource = path.join(root, `${name}-source`)
        fs.mkdirSync(subSource, { recursive: true })
        git(['init', '-q', '.'], subSource)
        fs.writeFileSync(path.join(subSource, 'lib.py'), 'y = 1\n')
        git(['add', '-A'], subSource)
        git(['commit', '-q', '-m', 'init'], subSource)
        const project = path.join(root, name)
        makeRepo(project)
        git(['-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', subSource, 'src/sub'], project)
        git(['commit', '-q', '-m', 'add submodule'], project)
        const sub = path.join(project, 'src', 'sub')
        const subGitDir = git(['rev-parse', '--absolute-git-dir'], sub).trim()
        fs.mkdirSync(path.join(subGitDir, 'info'), { recursive: true })
        return { project, src: path.join(project, 'src'), sub, subGitDir }
    }

    it('starts no git inside a changed submodule, so its own hooks and filters do not run', async () => {
        const marker = path.join(root, 'submodule-ran')
        const { project, src, sub, subGitDir } = makeSubmoduleRepo('submodule-parent')

        // The submodule's own config names a hook, a hooks-folder hook and a clean filter
        const script = path.join(root, 'submodule-hook.sh')
        fs.writeFileSync(script, markerHook(marker), { mode: 0o755 })
        git(['config', 'hook.sub.event', 'post-index-change'], sub)
        git(['config', 'hook.sub.command', shPath(script)], sub)
        fs.mkdirSync(path.join(subGitDir, 'hooks'), { recursive: true })
        fs.writeFileSync(path.join(subGitDir, 'hooks', 'post-index-change'), markerHook(marker), { mode: 0o755 })
        git(['config', 'filter.sf.clean', markerProgram(marker)], sub)
        fs.writeFileSync(path.join(subGitDir, 'info', 'attributes'), '*.py filter=sf\n')
        let year = 2001
        const markSubmoduleStale = () => {
            const time = new Date(`${year++}-01-01T00:00:00Z`)
            fs.utimesSync(path.join(sub, 'lib.py'), time, time)
        }

        // Plain git checks the submodule with a git started inside it
        markSubmoduleStale()
        git(
            [...CodeReviewUtils.GIT_FIXED_OPTIONS, 'diff', '--no-ext-diff', '--no-textconv', '--', `:(literal)${src}`],
            src
        )
        expect(fs.existsSync(marker), 'plain git diff runs a program from the submodule').to.equal(true)
        fs.rmSync(marker, { force: true })

        markSubmoduleStale()
        const diff = await CodeReviewUtils.getGitDiff(src, logging, [project])
        markSubmoduleStale()
        const names = await CodeReviewUtils.getGitDiffNames(src, logging, [project])
        expect(fs.existsSync(marker), 'a program from the submodule ran').to.equal(false)
        expect(diff).to.include('+print(2)')
        expect([...names]).to.deep.equal(['src/app.py'])

        // A new submodule commit still shows in the diff
        git(
            [
                '-c',
                'core.hooksPath=/dev/null',
                '-c',
                'hook.sub.enabled=false',
                'commit',
                '-q',
                '--allow-empty',
                '-m',
                'next',
            ],
            sub
        )
        fs.rmSync(marker, { force: true })
        markSubmoduleStale()
        const movedDiff = await CodeReviewUtils.getGitDiff(src, logging, [project])
        const movedNames = await CodeReviewUtils.getGitDiffNames(src, logging, [project])
        expect(fs.existsSync(marker), 'a program from the submodule ran').to.equal(false)
        expect(movedDiff).to.include('Subproject commit')
        expect([...movedNames].sort()).to.deep.equal(['src/app.py', 'src/sub'])
    })

    for (const [label, attribute, key, value] of [
        ['textconv program', 'diff=tc', 'diff.tc.textconv', 'sh -c \'touch "MARKER"; cat "$1"\' -'],
        ['external diff program', 'diff=ex', 'diff.ex.command', 'sh -c \'touch "MARKER"\''],
    ]) {
        it(`does not run the ${label} of a submodule when the config asks for submodule diffs in full`, async () => {
            const marker = path.join(root, `submodule-${attribute}-ran`)
            const { project, src, sub, subGitDir } = makeSubmoduleRepo(`submodule-${attribute}`)
            git(['config', 'diff.submodule', 'diff'], project)
            git(['config', key, value.replace('MARKER', shPath(marker))], sub)
            fs.writeFileSync(path.join(subGitDir, 'info', 'attributes'), `lib.py ${attribute}\n`)
            fs.writeFileSync(path.join(sub, 'lib.py'), 'y = 2\n')
            git(['commit', '-q', '-a', '-m', 'next'], sub)
            fs.rmSync(marker, { force: true })

            // Plain git shows the submodule change with a git diff started inside it
            git(
                [
                    ...CodeReviewUtils.GIT_FIXED_OPTIONS,
                    'diff',
                    '--ignore-submodules=dirty',
                    '--no-ext-diff',
                    '--no-textconv',
                    '--',
                    `:(literal)${src}`,
                ],
                src
            )
            expect(fs.existsSync(marker), `plain git diff runs the submodule's ${label}`).to.equal(true)
            fs.rmSync(marker, { force: true })

            const diff = await CodeReviewUtils.getGitDiff(src, logging, [project])
            expect(fs.existsSync(marker), `the submodule's ${label} ran`).to.equal(false)
            expect(diff).to.include('Subproject commit')
            expect(diff).to.include('+print(2)')
        })
    }
})
