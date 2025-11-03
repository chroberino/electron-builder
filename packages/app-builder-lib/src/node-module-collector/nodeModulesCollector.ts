import { exists, log, retry, TmpDir } from "builder-util"
import { exec, spawn } from "child_process"
import * as fs from "fs-extra"
import { createWriteStream } from "fs-extra"
import { Lazy } from "lazy-val"
import * as path from "path"
import { promisify } from "util"
import { hoist, type HoisterResult, type HoisterTree } from "./hoist"
import { getPackageManagerCommand, PM } from "./packageManager"
import type { Dependency, DependencyGraph, NodeModuleInfo, ResolveModuleOptions } from "./types"
import { CancellationToken } from "builder-util-runtime"

const execAsync = promisify(exec)

export abstract class NodeModulesCollector<ProdDepType extends Dependency<ProdDepType, OptionalDepType>, OptionalDepType> {
  protected allDependencies: Map<string, ProdDepType> = new Map()
  protected productionGraph: DependencyGraph = {}
  protected pkgJsonCache: Map<string, string> = new Map()
  protected memoResolvedModules = new Map<string, Promise<string | null>>()

  protected isHoisted = new Lazy<boolean>(async () => {
    const command = getPackageManagerCommand(this.installOptions.manager)

    try {
      const config = await this.asyncExec(command, ["config", "list"])
      const lines = Object.fromEntries(config.split("\n").map(line => line.split("=").map(s => s.trim())))

      if (lines["node-linker"] === "hoisted") {
        log.info({ manager: this.installOptions.manager }, "node_modules are hoisted")
        return true
      }
    } catch (error: any) {
      log.info({ error: error.message }, "error checking if node modules are hoisted, falling back to non-hoisted")
    }

    return false
  })

  constructor(
    protected readonly rootDir: string,
    private readonly tempDirManager: TmpDir
  ) { }

  public async getNodeModules({ cancellationToken, packageName }: { cancellationToken: CancellationToken; packageName: string }): Promise<NodeModuleInfo[]> {
    const tree: ProdDepType = await this.getDependenciesTree(this.installOptions.manager)

    if (cancellationToken.cancelled) {
      throw new Error("getNodeModules cancelled after fetching dependency tree")
    }

    await this.collectAllDependencies(tree)

    const realTree: ProdDepType = await this.getTreeFromWorkspaces(tree)
    await this.extractProductionDependencyGraph(realTree, packageName)

    if (cancellationToken.cancelled) {
      throw new Error("getNodeModules cancelled after building production graph")
    }

    const hoisterResult: HoisterResult = hoist(this.transformToHoisterTree(this.productionGraph, packageName), { check: true })

    const nodeModules: NodeModuleInfo[] = await this._getNodeModules(hoisterResult.dependencies)
    log.info({ packageName, depCount: nodeModules.length }, "node modules collection complete")

    return nodeModules
  }

  public abstract readonly installOptions: {
    manager: PM
    lockfile: string
  }

  protected abstract getArgs(): string[]
  protected abstract parseDependenciesTree(jsonBlob: string): Promise<ProdDepType>
  protected abstract extractProductionDependencyGraph(tree: Dependency<ProdDepType, OptionalDepType>, dependencyId: string): Promise<void>
  protected abstract collectAllDependencies(tree: Dependency<ProdDepType, OptionalDepType>): Promise<void>

  protected async getDependenciesTree(pm: PM): Promise<ProdDepType> {
    const command = getPackageManagerCommand(pm)
    const args = this.getArgs()

    const tempOutputFile = await this.tempDirManager.getTempFile({
      prefix: path.basename(command, path.extname(command)),
      suffix: "output.json",
    })

    return retry(
      async () => {
        await this.streamCollectorCommandToJsonFile(command, args, this.rootDir, tempOutputFile)

        const shellOutput = await fs.readFile(tempOutputFile, { encoding: "utf8" })
        log.info({ shellOutput }, "PM list output")
        return await this.parseDependenciesTree(shellOutput)
      },
      {
        retries: 1,
        interval: 2000,
        backoff: 2000,
        shouldRetry: async (error: any) => {
          const logFields = { error: error.message, tempOutputFile, cwd: this.rootDir }

          if (!(await exists(tempOutputFile))) {
            log.info(logFields, "dependency tree output file missing, retrying")
            return true
          }

          const fileContent = await fs.readFile(tempOutputFile, { encoding: "utf8" })
          if (fileContent.trim().length === 0) {
            log.info(logFields, "dependency tree output file empty, retrying")
            return true
          }

          if (error.message?.includes("Unexpected end of JSON input")) {
            log.info({ ...logFields, fileContent }, "JSON parse error in dependency tree, retrying")
            return true
          }

          log.error({ message: error.message, cwd: this.rootDir, fileContent }, "error parsing dependencies tree")
          return false
        },
      }
    )
  }

  protected async resolveModuleDir(options: ResolveModuleOptions<ProdDepType>): Promise<string | null> {
    const { dependency, virtualPath, isOptionalDependency = false } = options
    const base = dependency.path
    const pkg = dependency.name
    const cacheKey = `${this.cacheKey(dependency)}::${virtualPath ?? ""}`

    // Check cache
    const cached = this.memoResolvedModules.get(cacheKey)
    if (cached !== undefined) {
      const result = await cached
      if (result || isOptionalDependency) {
        return result
      }
      throw new Error(`Module not found in memoized modules: ${pkg}`)
    }

    // Resolve and memoize
    const resolver = (async (): Promise<string | null> => {
      // 1. Try standard Node resolution
      try {
        const resolvedEntry = require.resolve(pkg, { paths: [base, this.rootDir] })
        let dir = path.dirname(resolvedEntry)

        while (dir !== path.dirname(dir)) {
          if (await exists(path.join(dir, "package.json"))) {
            log.info({ pkg, dir }, "resolved module via standard Node resolution")
            return dir
          }
          dir = path.dirname(dir)
        }
      } catch (err: any) {
        // Special case: if the error is about missing exports but we can find the package.json,
        // treat it as a success (common for @types packages)
        if (err.message?.includes('No "exports" main defined')) {
          // Extract the package.json path from the error message
          const pkgJsonMatch = err.message.match(/in (.+package\.json)/)
          if (pkgJsonMatch) {
            const pkgJsonPath = pkgJsonMatch[1]
            const dir = path.dirname(pkgJsonPath)
            if (await exists(pkgJsonPath)) {
              log.debug({ pkg, dir }, "resolved module via error message (no exports main)")
              return dir
            }
          }
        }

        log.debug({ pkg, base, err: err.message }, "standard require.resolve failed")
      }

      // 2. Handle file: and file:// protocol or pnpm-style virtual paths
      // Try file: protocol for virtualPath
      if (virtualPath?.startsWith("file:")) {
        const filePath = virtualPath.replace(/^file:(\/\/)?/, "")
        const normalizedPath = filePath.replace(/\//g, path.sep)

        // Build candidate paths
        const candidatePaths: string[] = []

        // Relative to dependency's location
        if (path.isAbsolute(filePath)) {
          candidatePaths.push(filePath)
        } else {
          candidatePaths.push(path.resolve(base, normalizedPath))
        }

        // Relative to root node_modules
        candidatePaths.push(path.resolve(this.rootDir, "node_modules", normalizedPath))

        // Relative to root
        candidatePaths.push(path.resolve(this.rootDir, normalizedPath))

        // Extract package name from various pnpm path patterns
        let pkgName: string | null = null

        // Pattern 1: .pnpm/@types+fs-extra@9.0.13/node_modules/@types/fs-extra
        const pnpmMatch1 = normalizedPath.match(/\.pnpm[/\\][^/\\]+[/\\]node_modules[/\\](.+)$/)
        if (pnpmMatch1) {
          pkgName = pnpmMatch1[1].replace(/\\/g, '/')
        }

        // Pattern 2: @types+node@22.13.17/node_modules/@types/node
        const pnpmMatch2 = normalizedPath.match(/([^/\\]+@[^/\\]+)[/\\]node_modules[/\\](.+)$/)
        if (pnpmMatch2 && !pkgName) {
          pkgName = pnpmMatch2[2].replace(/\\/g, '/')
        }

        if (pkgName) {
          log.error({ normalizedPath, extractedPkgName: pkgName }, "extracted package name from pnpm path")

          // Try in rootDir
          candidatePaths.push(path.resolve(this.rootDir, "node_modules", pkgName))

          // Walk up from base to find node_modules
          let current = base
          const visited = new Set<string>()
          while (current && !visited.has(current)) {
            visited.add(current)
            candidatePaths.push(path.join(current, "node_modules", pkgName))
            const next = path.dirname(current)
            if (next === current) break
            current = next
          }
        }

        log.error({ pkg, virtualPath, candidatePaths }, "trying to resolve file dependency")

        // Try each candidate path
        for (const candidatePath of candidatePaths) {
          try {
            // First check if package.json exists before trying realpath
            const pkgJsonPath = path.join(candidatePath, "package.json")
            if (await exists(pkgJsonPath)) {
              const resolvedPath = await fs.realpath(candidatePath)
              log.error({ pkg, resolvedPath }, "resolved file dependency")
              return resolvedPath
            }
          } catch {
            // Try next candidate
            continue
          }
        }

        // None of the candidates worked
        if (isOptionalDependency) {
          log.error({ pkg, virtualPath, candidatePaths }, "optional file dependency not found")
          return null
        }

        log.error({ pkg, virtualPath, searchPaths: candidatePaths }, "cannot resolve file dependency")
        throw new Error(`Cannot resolve file dependency ${virtualPath}`)
      }

      // 3. Traverse node_modules hierarchy manually
      let current = base
      const visited = new Set<string>()

      while (current && !visited.has(current)) {
        visited.add(current)
        const dir = path.join(current, "node_modules", pkg)
        if (await exists(path.join(dir, "package.json"))) {
          log.info({ pkg, dir }, "resolved module in node_modules hierarchy")
          return dir
        }

        const next = path.dirname(current)
        if (next === current) {
          break
        }
        current = next
      }

      // 4. Check root node_modules
      const rootDir = path.join(this.rootDir, "node_modules", pkg)
      if (await exists(path.join(rootDir, "package.json"))) {
        log.info({ pkg, dir: rootDir }, "resolved module in root node_modules")
        return rootDir
      }

      // 5. Check Yarn cache (for completeness)
      const yarnCache = path.join(this.rootDir, ".yarn", "cache")
      if (await exists(yarnCache)) {
        const entries = await fs.readdir(yarnCache)
        const match = entries.find(e => e.startsWith(`${pkg}-`))
        if (match) {
          const entry = path.join(yarnCache, match)
          log.info({ pkg, entry }, "resolved module in yarn cache")
          return entry
        }
      }

      // 6. Not found
      if (isOptionalDependency) {
        log.info({ pkg }, "optional dependency not found, returning null")
        return null
      }

      throw new Error(`Module not found: ${pkg}`)
    })()

    this.memoResolvedModules.set(cacheKey, resolver)
    return await resolver
  }

  protected cacheKey(pkg: ProdDepType): string {
    const rel = path.relative(this.rootDir, pkg.path)
    return `${pkg.name}::${pkg.version}::${rel ?? "."}`
  }

  protected packageVersionString(pkg: ProdDepType): string {
    return `${pkg.name}@${pkg.version}`
  }

  /**
   * Parse a dependency identifier like "@scope/pkg@1.2.3" or "pkg@1.2.3"
   */
  protected parseNameVersion(identifier: string): { name: string; version: string } {
    const lastAt = identifier.lastIndexOf("@")
    if (lastAt <= 0) {
      // fallback for scoped packages or malformed strings
      return { name: identifier, version: "unknown" }
    }
    const name = identifier.slice(0, lastAt)
    const version = identifier.slice(lastAt + 1)
    return { name, version }
  }

  protected async getTreeFromWorkspaces(tree: ProdDepType): Promise<ProdDepType> {
    if (tree.workspaces && tree.dependencies) {
      const packageJson: Dependency<string, string> = await fs.readJson(path.join(this.rootDir, "package.json"))
      const dependencyName = packageJson.name

      for (const [key, value] of Object.entries(tree.dependencies)) {
        if (key === dependencyName) {
          log.info({ key, path: value.path }, "returning workspace tree for root dependency")
          return value
        }
      }
    }

    return tree
  }

  private transformToHoisterTree(obj: DependencyGraph, key: string, nodes: Map<string, HoisterTree> = new Map()): HoisterTree {
    let node = nodes.get(key)
    const { name, version } = this.parseNameVersion(key)

    if (!node) {
      node = {
        name,
        identName: name,
        reference: version,
        dependencies: new Set<HoisterTree>(),
        peerNames: new Set<string>(),
      }

      nodes.set(key, node)

      const deps = (obj[key] || {}).dependencies || []
      for (const dep of deps) {
        const child = this.transformToHoisterTree(obj, dep, nodes)
        node.dependencies.add(child)
      }
    }

    return node
  }

  private async _getNodeModules(dependencies: Set<HoisterResult>): Promise<NodeModuleInfo[]> {
    const result: NodeModuleInfo[] = []

    if (dependencies.size === 0) {
      return result
    }

    for (const dep of dependencies.values()) {
      for (const version of dep.references) {
        const depKey = [...this.allDependencies.keys()].find(key => {
          const [nameKey, versionKey] = key.split("::")
          return nameKey === dep.name && versionKey === version
        })

        const resolvedDep = depKey ? this.allDependencies.get(depKey) : undefined
        const p = resolvedDep?.path

        if (!resolvedDep || !p) {
          log.info({ name: dep.name, version }, "cannot find path for dependency")
          continue
        }

        if (!(await exists(p))) {
          log.info({ name: dep.name, version, path: p }, "dependency path does not exist")
          continue
        }

        const node: NodeModuleInfo = {
          name: dep.name,
          version,
          dir: p,
        }

        // Recursively process child HoisterResult nodes
        const childDeps: NodeModuleInfo[] = []

        for (const child of dep.dependencies) {
          // Wrap child in a Set so all references are iterated
          const children = await this._getNodeModules(new Set([child]))
          childDeps.push(...children)
        }

        if (childDeps.length > 0) {
          node.dependencies = childDeps
        }

        result.push(node)
      }
    }

    // Ensure deterministic order
    return result.sort((a, b) => a.name.localeCompare(b.name))
  }

  async asyncExec(command: string, args: string[], cwd: string = this.rootDir): Promise<string> {
    const payload = await execAsync([`"${command}"`, ...args].join(" "), { cwd, maxBuffer: 100 * 1024 * 1024 }) // 100MB buffer LOL, some projects can have extremely large dependency trees
    return payload.stdout.trim()
  }

  async streamCollectorCommandToJsonFile(command: string, args: string[], cwd: string, tempOutputFile: string) {
    const execName = path.basename(command, path.extname(command))
    const isWindowsScriptFile = process.platform === "win32" && path.extname(command).toLowerCase() === ".cmd"
    if (isWindowsScriptFile) {
      // If the command is a Windows script file (.cmd), we need to wrap it in a .bat file to ensure it runs correctly with cmd.exe
      // This is necessary because .cmd files are not directly executable in the same way as .bat files.
      // We create a temporary .bat file that calls the .cmd file with the provided arguments. The .bat file will be executed by cmd.exe.
      const tempBatFile = await this.tempDirManager.getTempFile({
        prefix: execName,
        suffix: ".bat",
      })
      const batScript = `@echo off\r\n"${command}" %*\r\n` // <-- CRLF required for .bat
      await fs.writeFile(tempBatFile, batScript, { encoding: "utf8" })
      command = "cmd.exe"
      args = ["/c", tempBatFile, ...args]
    }

    await new Promise<void>((resolve, reject) => {
      const outStream = createWriteStream(tempOutputFile)

      const child = spawn(command, args, {
        cwd,
        shell: false, // required to prevent console logs polution from shell profile loading when `true`
      })

      let stderr = ""
      child.stdout.pipe(outStream)
      child.stderr.on("data", chunk => {
        stderr += chunk.toString()
      })
      child.on("error", err => {
        reject(new Error(`Node module collector spawn failed: ${err.message}`))
      })

      child.on("close", code => {
        outStream.close()
        // https://github.com/npm/npm/issues/17624
        if (code === 1 && "npm" === execName.toLowerCase() && args.includes("list")) {
          // This is a known issue with npm list command, it can return code 1 even when the command is "technically" successful
          if (this.installOptions.manager === PM.NPM) {
            log.info({ code, stderr }, "`npm list` returned non-zero exit code, but it MIGHT be expected (https://github.com/npm/npm/issues/17624). Check stderr for details.")
          }
          return resolve()
        }
        if (code !== 0) {
          return reject(new Error(`Node module collector process exited with code ${code}:\n${stderr}`))
        }
        resolve()
      })
    })
  }
}
