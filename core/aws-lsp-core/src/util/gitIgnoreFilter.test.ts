import * as assert from 'assert'
import * as path from 'path'
import { Workspace } from '@aws/language-server-runtimes/server-interface'
import { GitIgnoreFilter } from './gitIgnoreFilter'

describe('GitIgnoreFilter', () => {
    const rootPath = path.resolve('gitignore-filter-root')
    const inRoot = (...segments: string[]) => path.join(rootPath, ...segments)

    function workspaceWith(gitIgnoreFiles: Record<string, string>): Workspace {
        return {
            fs: {
                readFile: async (filePath: string) => {
                    const content = gitIgnoreFiles[filePath]
                    if (content === undefined) {
                        throw new Error(`unexpected read of ${filePath}`)
                    }
                    return content
                },
            },
        } as unknown as Workspace
    }

    async function filter(gitIgnoreFiles: Record<string, string>, files: string[]): Promise<string[]> {
        const workspace = workspaceWith(gitIgnoreFiles)
        const gitIgnoreFilter = await GitIgnoreFilter.build(rootPath, Object.keys(gitIgnoreFiles), workspace)
        return gitIgnoreFilter.filterFiles(files)
    }

    it('applies the patterns of the root .gitignore file to the whole tree', async () => {
        const kept = await filter({ [inRoot('.gitignore')]: 'build/\n*.log\n' }, [
            inRoot('src', 'a.cs'),
            inRoot('build', 'a.cs'),
            inRoot('a.log'),
            inRoot('sub', 'b.log'),
        ])

        assert.deepStrictEqual(kept, [inRoot('src', 'a.cs')])
    })

    it('applies an anchored pattern relative to the folder of its .gitignore file', async () => {
        const kept = await filter({ [inRoot('sub', '.gitignore')]: '/x.cs\n' }, [
            inRoot('x.cs'),
            inRoot('sub', 'x.cs'),
            inRoot('sub', 'deeper', 'x.cs'),
        ])

        assert.deepStrictEqual(kept, [inRoot('x.cs'), inRoot('sub', 'deeper', 'x.cs')])
    })

    it('applies the patterns of a nested .gitignore file only inside its folder', async () => {
        const kept = await filter({ [inRoot('sub', '.gitignore')]: '*.tmp\nout/\n' }, [
            inRoot('a.tmp'),
            inRoot('other', 'a.tmp'),
            inRoot('sub2', 'a.tmp'),
            inRoot('out', 'a.cs'),
            inRoot('sub', 'a.tmp'),
            inRoot('sub', 'deeper', 'b.tmp'),
            inRoot('sub', 'out', 'a.cs'),
            inRoot('sub', 'a.cs'),
        ])

        assert.deepStrictEqual(kept, [
            inRoot('a.tmp'),
            inRoot('other', 'a.tmp'),
            inRoot('sub2', 'a.tmp'),
            inRoot('out', 'a.cs'),
            inRoot('sub', 'a.cs'),
        ])
    })

    it('keeps a file only when every .gitignore file that covers it accepts it', async () => {
        const kept = await filter(
            {
                [inRoot('.gitignore')]: '*.log\n',
                [inRoot('sub', '.gitignore')]: '/generated/\n',
            },
            [
                inRoot('generated', 'a.cs'),
                inRoot('sub', 'generated', 'a.cs'),
                inRoot('sub', 'a.log'),
                inRoot('sub', 'a.cs'),
            ]
        )

        assert.deepStrictEqual(kept, [inRoot('generated', 'a.cs'), inRoot('sub', 'a.cs')])
    })

    it('rejects a relative .gitignore path', async () => {
        // The workspace can read the file, so only the path check can make build reject
        const workspace = workspaceWith({ '.gitignore': '*.cs\n' })

        await assert.rejects(GitIgnoreFilter.build(rootPath, ['.gitignore'], workspace), {
            message: 'GitIgnoreFilter requires absolute .gitignore paths',
        })
    })

    it('rejects an ignore file that is not named .gitignore', async () => {
        for (const ignoreFile of [
            inRoot('.git', 'info', 'exclude'),
            inRoot('.gitignore_global'),
            inRoot('exclude.gitignore'),
        ]) {
            // The workspace can read the file, so only the name check can make build reject
            const workspace = workspaceWith({ [ignoreFile]: '*.cs\n' })

            await assert.rejects(GitIgnoreFilter.build(rootPath, [ignoreFile], workspace), {
                message: 'GitIgnoreFilter requires files named .gitignore',
            })
        }
    })

    it('throws an error for a relative path to filter', async () => {
        const workspace = workspaceWith({ [inRoot('.gitignore')]: '*.cs\n' })
        const gitIgnoreFilter = await GitIgnoreFilter.build(rootPath, [inRoot('.gitignore')], workspace)

        assert.throws(() => gitIgnoreFilter.filterFiles(['secret.cs']), {
            message: 'GitIgnoreFilter requires absolute file paths',
        })
    })

    it('applies a .gitignore file whose path has a .. segment to its normalized folder', async () => {
        // Joined by hand, because path.join would remove the .. segment
        const gitIgnoreFile = [rootPath, 'sub', '..', '.gitignore'].join(path.sep)

        const kept = await filter({ [gitIgnoreFile]: 'secret.cs\n' }, [inRoot('secret.cs'), inRoot('public.cs')])

        assert.deepStrictEqual(kept, [inRoot('public.cs')])
    })

    // On Windows a backslash is a separator, so a folder cannot have this name there
    if (process.platform !== 'win32') {
        it('applies a .gitignore file in a folder named \\ only inside that folder', async () => {
            const kept = await filter({ [path.join(rootPath, '\\', '.gitignore')]: '*.cs\n' }, [
                inRoot('Program.cs'),
                inRoot('src', 'Program.cs'),
                path.join(rootPath, '\\', 'Inside.cs'),
            ])

            assert.deepStrictEqual(kept, [inRoot('Program.cs'), inRoot('src', 'Program.cs')])
        })
    }
})
