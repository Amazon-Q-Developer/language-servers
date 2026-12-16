import { Workspace } from '@aws/language-server-runtimes/server-interface'
import { GitIgnoreAcceptor } from '@gerhobbelt/gitignore-parser'
import * as parser from '@gerhobbelt/gitignore-parser'
import * as path from 'path'

type GitIgnoreRelativeAcceptor = {
    folderPath: string
    acceptor: GitIgnoreAcceptor
}

export class GitIgnoreFilter {
    private acceptors: GitIgnoreRelativeAcceptor[]

    private constructor(acceptors: GitIgnoreRelativeAcceptor[]) {
        this.acceptors = acceptors
    }

    /**
     * @param rootPath Not used: each .gitignore file applies to the folder that contains it.
     * @param gitIgnoreFiles Absolute paths of the .gitignore files to apply. build rejects a relative path and a file
     * that is not named `.gitignore`, such as `.git/info/exclude`. Each file applies to its normalized folder:
     * `/r/sub/../.gitignore` applies to `/r`. A file named `.gitignore` whose folder holds none of the files passed to
     * filterFiles, such as a global excludes file, excludes nothing and raises no error.
     */
    public static async build(
        rootPath: string,
        gitIgnoreFiles: string[],
        workspace: Workspace
    ): Promise<GitIgnoreFilter> {
        const acceptors: GitIgnoreRelativeAcceptor[] = []

        for (const file of gitIgnoreFiles) {
            if (!path.isAbsolute(file)) {
                throw new Error('GitIgnoreFilter requires absolute .gitignore paths')
            }
            if (path.basename(file) !== '.gitignore') {
                throw new Error('GitIgnoreFilter requires files named .gitignore')
            }
            const fileContent = await workspace.fs.readFile(file)
            const gitIgnoreAcceptor = parser.compile(fileContent)

            // As in Git, the patterns of a .gitignore file apply relative to the folder that contains it. Unlike Git, a
            // pattern in a nested file cannot include again a file that a .gitignore file above it excludes.
            acceptors.push({
                folderPath: path.normalize(path.dirname(file)),
                acceptor: gitIgnoreAcceptor,
            })
        }

        return new GitIgnoreFilter(acceptors)
    }

    /**
     * @param files Absolute paths of the files to filter. A relative path throws an error. Each path is normalized
     * before the .gitignore files are applied to it.
     * @returns the paths in `files`, as given, that every .gitignore file that covers them accepts
     */
    public filterFiles(files: string[]) {
        return files.filter(file => {
            if (!path.isAbsolute(file)) {
                throw new Error('GitIgnoreFilter requires absolute file paths')
            }
            const normalizedFile = path.normalize(file)
            return this.acceptors.every(acceptor => {
                const systemDependantRelativePath = path.relative(acceptor.folderPath, normalizedFile)
                // Decided from path.relative alone: pathUtils.isInDirectory reads a backslash as a separator even on
                // Linux and macOS, where it can be part of a folder name
                const isBelowFolder =
                    systemDependantRelativePath !== '' &&
                    systemDependantRelativePath !== '..' &&
                    !systemDependantRelativePath.startsWith('..' + path.sep) &&
                    !path.isAbsolute(systemDependantRelativePath)
                if (!isBelowFolder) {
                    // .gitignore file is responsible only for it's subfolders
                    return true
                }
                // careful with Windows, if ignore pattern is `build`
                // the library accepts `build\file.js`, but does not accept `build/file.js`
                const posixPath = systemDependantRelativePath.split(path.sep).join(path.posix.sep)
                return acceptor.acceptor.accepts(posixPath)
            })
        })
    }
}
