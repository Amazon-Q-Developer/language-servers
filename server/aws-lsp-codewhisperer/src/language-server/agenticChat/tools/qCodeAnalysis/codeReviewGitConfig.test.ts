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

// Real git, not stubbed. Each nested-repo folder below is a Git directory that
// is not named .git, the way a tracked folder in a project can be. The config
// in it names a marker script that only creates a marker file, so each test can
// tell whether Git started it.
describe('CodeReviewUtils git diff for a folder that git would treat as a separate repository (real git)', function () {
    const logging = {
        log: sinon.stub(),
        info: sinon.stub(),
        warn: sinon.stub(),
        error: sinon.stub(),
        debug: sinon.stub(),
    }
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

    // Builds <project>/vendor/lib as a Git directory with core.worktree = .
    // and the given extra config. Returns the folder and its marker path.
    const makeProject = (name: string, extraConfig: string): { dir: string; marker: string } => {
        const project = path.join(root, name)
        const dir = path.join(project, 'vendor', 'lib')
        fs.mkdirSync(path.join(dir, 'objects', 'info'), { recursive: true })
        fs.mkdirSync(path.join(dir, 'refs', 'heads'), { recursive: true })
        git(['init', '-q', '.'], project)
        fs.writeFileSync(path.join(dir, 'HEAD'), 'ref: refs/heads/main\n')
        fs.writeFileSync(path.join(dir, 'objects', 'info', 'packs'), '')
        const marker = path.join(dir, 'MARKER')
        // A clean filter gets no arguments and must echo its input back; the
        // other programs get arguments and must not wait on stdin.
        fs.writeFileSync(
            path.join(dir, 'marker-script.sh'),
            `#!/bin/sh\ntouch '${marker}'\nif [ "$#" -eq 0 ]; then cat; fi\n`,
            { mode: 0o755 }
        )
        fs.writeFileSync(path.join(dir, 'helper.py'), 'x = 1\n')
        fs.writeFileSync(
            path.join(dir, 'config'),
            `[core]\n\trepositoryformatversion = 0\n\tbare = false\n\tworktree = .\n${extraConfig}`
        )
        return { dir, marker }
    }

    // Adds helper.py to the nested-repo index with a clean filter configured
    // for *.py, and backdates the file so git re-reads it on the next diff.
    const addCleanFilter = (dir: string): void => {
        fs.mkdirSync(path.join(dir, 'info'))
        fs.writeFileSync(path.join(dir, 'info', 'attributes'), '*.py filter=m\n')
        git(['-c', 'filter.m.clean=cat', 'update-index', '--add', 'helper.py'], dir)
        fs.utimesSync(path.join(dir, 'helper.py'), new Date(2000, 0, 1), new Date(2000, 0, 1))
    }

    const fsmonitorConfig = '\tfsmonitor = ./marker-script.sh\n'
    const cleanFilterConfig = '[filter "m"]\n\tclean = ./marker-script.sh\n'

    // A plain repository with one committed file at relPath.
    const makeOrdinaryRepo = (name: string, relPath: string, content: string): { project: string; file: string } => {
        const project = path.join(root, name)
        const file = path.join(project, relPath)
        fs.mkdirSync(path.dirname(file), { recursive: true })
        git(['init', '-q', '.'], project)
        fs.writeFileSync(file, content)
        git(['add', '-A'], project)
        git(['commit', '-q', '-m', 'init'], project)
        return { project, file }
    }

    before(function () {
        if (process.platform === 'win32') {
            this.skip()
        }
        try {
            execFileSync('git', ['--version'], { stdio: 'pipe' })
        } catch {
            this.skip()
        }
        root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'cr-git-config-'))
        emptyConfig = path.join(root, 'empty.gitconfig')
        fs.writeFileSync(emptyConfig, '')
    })

    after(() => {
        if (root) {
            fs.rmSync(root, { recursive: true, force: true })
        }
    })

    it('returns no diff for a file in such a folder when its config sets core.fsmonitor', async () => {
        const { dir, marker } = makeProject('fsmonitor', fsmonitorConfig)
        expect(await CodeReviewUtils.getGitDiff(path.join(dir, 'helper.py'), logging)).to.be.null
        expect(fs.existsSync(marker), 'marker script was started').to.be.false
    })

    it('returns no diff for a file in such a folder when its config sets a clean filter', async () => {
        const { dir, marker } = makeProject('filter', cleanFilterConfig)
        addCleanFilter(dir)
        expect(await CodeReviewUtils.getGitDiff(path.join(dir, 'helper.py'), logging)).to.be.null
        expect(fs.existsSync(marker), 'marker script was started').to.be.false
    })

    it('returns no diff for a file in such a folder when its config sets diff.external', async () => {
        const { dir, marker } = makeProject('external', '[diff]\n\texternal = ./marker-script.sh\n')
        git(['update-index', '--add', 'helper.py'], dir)
        fs.writeFileSync(path.join(dir, 'helper.py'), 'x = 2\n')
        expect(await CodeReviewUtils.getGitDiff(path.join(dir, 'helper.py'), logging)).to.be.null
        expect(fs.existsSync(marker), 'marker script was started').to.be.false
    })

    it('returns no diff for a file in a subfolder of such a folder', async () => {
        const { dir, marker } = makeProject('nested', fsmonitorConfig)
        fs.mkdirSync(path.join(dir, 'sub'))
        fs.writeFileSync(path.join(dir, 'sub', 'inner.py'), 'y = 1\n')
        expect(await CodeReviewUtils.getGitDiff(path.join(dir, 'sub', 'inner.py'), logging)).to.be.null
        expect(fs.existsSync(marker), 'marker script was started').to.be.false
    })

    it('isInsideNonDotGitDirectory matches such a folder and its subfolders only', async () => {
        const { dir } = makeProject('detect', '')
        fs.mkdirSync(path.join(dir, 'sub'))
        expect(await CodeReviewUtils.isInsideNonDotGitDirectory(dir)).to.be.true
        expect(await CodeReviewUtils.isInsideNonDotGitDirectory(path.join(dir, 'sub'))).to.be.true
        expect(await CodeReviewUtils.isInsideNonDotGitDirectory(path.join(root, 'detect'))).to.be.false
        expect(await CodeReviewUtils.isInsideNonDotGitDirectory(path.join(root, 'detect', 'vendor'))).to.be.false
    })

    it('returns no diff for such a folder when it also holds a .git entry that git would pass over', async () => {
        const { dir, marker } = makeProject('unusable-dotgit', fsmonitorConfig)
        fs.mkdirSync(path.join(dir, '.git'))
        expect(await CodeReviewUtils.isInsideNonDotGitDirectory(dir)).to.be.true
        expect(await CodeReviewUtils.getGitDiff(path.join(dir, 'helper.py'), logging)).to.be.null
        expect(fs.existsSync(marker), 'marker script was started').to.be.false

        fs.rmdirSync(path.join(dir, '.git'))
        fs.writeFileSync(path.join(dir, '.git'), 'not a git link\n')
        expect(await CodeReviewUtils.isInsideNonDotGitDirectory(dir)).to.be.true

        fs.writeFileSync(path.join(dir, '.git'), 'gitdir: ../../.git\n')
        expect(await CodeReviewUtils.isInsideNonDotGitDirectory(dir)).to.be.false
    })

    it('the git options alone keep the configured programs from starting when the folder check is stubbed off (git 2.38+)', async function () {
        const version = execFileSync('git', ['--version'], { encoding: 'utf8' }).match(/(\d+)\.(\d+)/)
        if (!version || Number(version[1]) * 1000 + Number(version[2]) < 2038) {
            this.skip()
        }
        const stub = sinon.stub(CodeReviewUtils, 'isInsideNonDotGitDirectory').resolves(false)
        try {
            const fsm = makeProject('optonly-fsmonitor', fsmonitorConfig)
            await CodeReviewUtils.getGitDiff(path.join(fsm.dir, 'helper.py'), logging)
            expect(fs.existsSync(fsm.marker), 'marker script was started').to.be.false

            const flt = makeProject('optonly-filter', cleanFilterConfig)
            addCleanFilter(flt.dir)
            await CodeReviewUtils.getGitDiff(path.join(flt.dir, 'helper.py'), logging)
            expect(fs.existsSync(flt.marker), 'marker script was started').to.be.false
        } finally {
            stub.restore()
        }
    })

    it('the folder check alone matches a HEAD that is a symlink and objects as a file (older git)', async () => {
        // Older git has no safe.bareRepository; `all` makes current git search the same way.
        const saved = CodeReviewUtils.GIT_FIXED_OPTIONS
        ;(CodeReviewUtils as any).GIT_FIXED_OPTIONS = ['-c', 'safe.bareRepository=all', '-c', 'core.fsmonitor=']
        try {
            // A HEAD that is a symlink (pointing at a ref that does not exist yet).
            const link = makeProject('head-symlink', cleanFilterConfig)
            fs.rmSync(path.join(link.dir, 'HEAD'))
            fs.symlinkSync('refs/heads/main', path.join(link.dir, 'HEAD'))
            addCleanFilter(link.dir)
            expect(await CodeReviewUtils.isInsideNonDotGitDirectory(link.dir)).to.be.true
            expect(await CodeReviewUtils.getGitDiff(path.join(link.dir, 'helper.py'), logging)).to.be.null
            expect(fs.existsSync(link.marker), 'marker script was started').to.be.false

            // objects and refs as executable files instead of folders.
            const files = makeProject('objects-as-file', fsmonitorConfig)
            for (const name of ['objects', 'refs']) {
                fs.rmSync(path.join(files.dir, name), { recursive: true, force: true })
                fs.writeFileSync(path.join(files.dir, name), '', { mode: 0o755 })
            }
            expect(await CodeReviewUtils.isInsideNonDotGitDirectory(files.dir)).to.be.true
            expect(await CodeReviewUtils.getGitDiff(path.join(files.dir, 'helper.py'), logging)).to.be.null
            expect(fs.existsSync(files.marker), 'marker script was started').to.be.false
        } finally {
            ;(CodeReviewUtils as any).GIT_FIXED_OPTIONS = saved
        }
    })

    it('isInsideNonDotGitDirectory follows the real path of a folder reached through a symlink', async () => {
        const { dir } = makeProject('real-path', '')
        fs.mkdirSync(path.join(dir, 'sub'))
        const link = path.join(root, 'real-path-link')
        fs.symlinkSync(path.join(dir, 'sub'), link)
        expect(await CodeReviewUtils.isInsideNonDotGitDirectory(link)).to.be.true
    })

    it('the folder check alone keeps the configured programs from starting without the git options (older git)', async () => {
        const saved = CodeReviewUtils.GIT_FIXED_OPTIONS
        ;(CodeReviewUtils as any).GIT_FIXED_OPTIONS = []
        try {
            const fsm = makeProject('checkonly-fsmonitor', fsmonitorConfig)
            await CodeReviewUtils.getGitDiff(path.join(fsm.dir, 'helper.py'), logging)
            expect(fs.existsSync(fsm.marker), 'marker script was started').to.be.false

            const flt = makeProject('checkonly-filter', cleanFilterConfig)
            addCleanFilter(flt.dir)
            await CodeReviewUtils.getGitDiff(path.join(flt.dir, 'helper.py'), logging)
            expect(fs.existsSync(flt.marker), 'marker script was started').to.be.false
        } finally {
            ;(CodeReviewUtils as any).GIT_FIXED_OPTIONS = saved
        }
    })

    it('still returns the diff of a changed file in an ordinary repository subfolder', async () => {
        const { file } = makeOrdinaryRepo('ordinary', path.join('src', 'app.py'), 'a = 1\n')
        fs.writeFileSync(file, 'a = 2\n')
        const diff = await CodeReviewUtils.getGitDiff(file, logging)
        expect(diff).to.include('+a = 2')
    })

    it('still returns the diff of a changed file at the repository root', async () => {
        const { file } = makeOrdinaryRepo('rootfile', 'main.py', 'c = 1\n')
        fs.writeFileSync(file, 'c = 2\n')
        const diff = await CodeReviewUtils.getGitDiff(file, logging)
        expect(diff).to.include('+c = 2')
    })

    it('still returns the diff of a change that is only staged', async () => {
        const { project, file } = makeOrdinaryRepo('stagedonly', path.join('pkg', 'mod.py'), 'd = 1\n')
        fs.writeFileSync(file, 'd = 2\n')
        git(['add', '-A'], project)
        const diff = await CodeReviewUtils.getGitDiff(file, logging)
        expect(diff).to.include('+d = 2')
    })

    it('still returns the diff of a changed file in a submodule', async () => {
        const { project: sub } = makeOrdinaryRepo('submodule-source', 'lib.py', 'e = 1\n')
        const { project: parent } = makeOrdinaryRepo('submodule-parent', 'main.py', 'f = 1\n')
        git(['-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', sub, 'mods/sub'], parent)
        git(['commit', '-q', '-m', 'add submodule'], parent)
        const file = path.join(parent, 'mods', 'sub', 'lib.py')
        expect(fs.statSync(path.join(parent, 'mods', 'sub', '.git')).isFile(), '.git is a gitdir file').to.be.true
        fs.writeFileSync(file, 'e = 2\n')
        const diff = await CodeReviewUtils.getGitDiff(file, logging)
        expect(diff).to.include('+e = 2')
    })

    it('still returns the diff of a changed file in a linked worktree', async () => {
        const project = path.join(root, 'withworktree')
        fs.mkdirSync(project, { recursive: true })
        git(['init', '-q', '-b', 'main', '.'], project)
        fs.writeFileSync(path.join(project, 'app.py'), 'b = 1\n')
        git(['add', '-A'], project)
        git(['commit', '-q', '-m', 'init'], project)
        const linked = path.join(root, 'withworktree-linked')
        git(['worktree', 'add', '-q', '-b', 'side', linked], project)
        fs.writeFileSync(path.join(linked, 'app.py'), 'b = 2\n')
        const diff = await CodeReviewUtils.getGitDiff(path.join(linked, 'app.py'), logging)
        expect(diff).to.include('+b = 2')
    })
})

// Stubbed fs, so this runs on every platform: the upward search ends at the
// filesystem root (a drive root or UNC share root on Windows).
describe('CodeReviewUtils.isInsideNonDotGitDirectory search end (stubbed fs)', () => {
    let stubs: sinon.SinonStub[] = []

    // Same fake for stat and lstat; paths not in `entries` do not exist.
    const stubFs = (entries: Map<string, 'file' | 'dir'>, seen: string[] = []): void => {
        const fake = async (p: any) => {
            seen.push(String(p))
            const kind = entries.get(String(p))
            if (!kind) {
                throw Object.assign(new Error('not found'), { code: 'ENOENT' })
            }
            return { isFile: () => kind === 'file', isDirectory: () => kind === 'dir' } as fs.Stats
        }
        stubs = [sinon.stub(fs.promises, 'stat').callsFake(fake), sinon.stub(fs.promises, 'lstat').callsFake(fake)]
    }

    afterEach(() => {
        stubs.forEach(s => s.restore())
        stubs = []
    })

    it('returns false after checking up to the filesystem root when nothing is found', async () => {
        const seen: string[] = []
        stubFs(new Map(), seen)
        const start = path.resolve('code-review-search', 'a', 'b')
        expect(await CodeReviewUtils.isInsideNonDotGitDirectory(start)).to.be.false
        const last = path.dirname(seen[seen.length - 1])
        expect(path.dirname(last)).to.equal(last)
        expect(last).to.equal(path.parse(start).root)
    })

    it('reaches a Git directory at the filesystem root itself', async () => {
        const start = path.resolve('code-review-search', 'a')
        const root = path.parse(start).root
        stubFs(
            new Map<string, 'file' | 'dir'>([
                [path.join(root, 'HEAD'), 'file'],
                [path.join(root, 'objects'), 'dir'],
            ])
        )
        expect(await CodeReviewUtils.isInsideNonDotGitDirectory(start)).to.be.true
    })
})

// A stand-in "git" first on PATH, so the process limits of executeGitCommand
// can be checked without depending on how real git behaves.
describe('CodeReviewUtils git process limits (stand-in git on PATH)', function () {
    const logging = {
        log: sinon.stub(),
        info: sinon.stub(),
        warn: sinon.stub(),
        error: sinon.stub(),
        debug: sinon.stub(),
    }
    let root: string
    let savedPath: string | undefined

    const useStandIn = (body: string): void => {
        fs.writeFileSync(path.join(root, 'bin', 'git'), `#!/bin/sh\n${body}\n`, { mode: 0o755 })
    }

    before(function () {
        // Saved before the skip: mocha still runs after() for a skipped suite, and
        // assigning undefined to process.env.PATH would set it to the text "undefined"
        savedPath = process.env.PATH
        if (process.platform === 'win32') {
            this.skip()
        }
        root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'cr-git-limits-'))
        fs.mkdirSync(path.join(root, 'bin'))
        fs.mkdirSync(path.join(root, 'work'))
        process.env.PATH = `${path.join(root, 'bin')}${path.delimiter}${savedPath ?? ''}`
    })

    after(() => {
        if (savedPath === undefined) {
            delete process.env.PATH
        } else {
            process.env.PATH = savedPath
        }
        if (root) {
            fs.rmSync(root, { recursive: true, force: true })
        }
    })

    it('looks git up again when the git found before was removed, as by an upgrade', async function () {
        this.timeout(10_000)
        const suitePath = process.env.PATH
        const oldBin = path.join(root, 'old-bin')
        const newBin = path.join(root, 'new-bin')
        fs.mkdirSync(oldBin)
        fs.mkdirSync(newBin)
        fs.writeFileSync(path.join(oldBin, 'git'), '#!/bin/sh\necho old\n', { mode: 0o755 })
        fs.writeFileSync(path.join(newBin, 'git'), '#!/bin/sh\necho new\n', { mode: 0o755 })
        process.env.PATH = `${oldBin}${path.delimiter}${newBin}${path.delimiter}${suitePath ?? ''}`
        try {
            const work = path.join(root, 'work')
            expect(await CodeReviewUtils.executeGitCommand(['diff'], work, 'unstaged', logging)).to.equal('old')
            fs.unlinkSync(path.join(oldBin, 'git'))
            expect(await CodeReviewUtils.executeGitCommand(['diff'], work, 'unstaged', logging)).to.equal('new')
        } finally {
            process.env.PATH = suitePath
        }
    })

    it('gives git an already closed stdin, so a call that reads input still returns', async function () {
        this.timeout(10_000)
        useStandIn('cat >/dev/null\necho finished')
        const result = await CodeReviewUtils.executeGitCommand(['diff'], path.join(root, 'work'), 'unstaged', logging)
        expect(result).to.equal('finished')
    })

    it('returns an empty result when git runs longer than GIT_TIMEOUT_MS', async function () {
        this.timeout(10_000)
        useStandIn('exec sleep 30')
        const saved = CodeReviewUtils.GIT_TIMEOUT_MS
        ;(CodeReviewUtils as any).GIT_TIMEOUT_MS = 300
        const started = Date.now()
        try {
            const result = await CodeReviewUtils.executeGitCommand(
                ['diff'],
                path.join(root, 'work'),
                'unstaged',
                logging
            )
            expect(result).to.equal('')
            expect(Date.now() - started).to.be.lessThan(5_000)
            sinon.assert.calledWith(
                logging.warn,
                sinon.match((s: string) => s.includes('Git diff failed for unstaged'))
            )
        } finally {
            ;(CodeReviewUtils as any).GIT_TIMEOUT_MS = saved
        }
    })
})
