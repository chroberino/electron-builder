import { log } from "builder-util"
import { readJson } from "fs-extra"
import * as path from "path"
import { NodeModulesCollector } from "./nodeModulesCollector"
import { PM } from "./packageManager"
import { YarnDependency } from "./types"

type YarnListJsonLine =
  | {
      type: "tree"
      data: {
        type: "list"
        trees: YarnListTree[]
      }
    }
  | {
      type: "info" | "warning" | "error"
      data: string
    }

interface YarnListTree {
  name: string // e.g. "lodash@4.17.21"
  children: YarnListTree[]
  // "shadow": true => Dependency is shadowed, replaced/deduped by another version.
  shadow?: boolean
}

export class YarnNodeModulesCollector extends NodeModulesCollector<YarnDependency, YarnDependency> {
  public readonly installOptions = {
    manager: PM.YARN,
    lockfile: "yarn.lock",
  }

  protected getArgs(): string[] {
    return ["list", "--production", "--json", "--depth=Infinity", "--no-progress"]
  }

  protected async parseDependenciesTree(jsonBlob: string): Promise<YarnDependency> {
    const lines = jsonBlob
      .split("\n")
      .map(l => l.trim())
      .filter(Boolean)
      .map(l => {
        try {
          return JSON.parse(l)
        } catch {
          return undefined
        }
      })
      .filter(Boolean) as YarnListJsonLine[]

    const parsed: YarnListTree[] | undefined = lines
      .filter((l: YarnListJsonLine) => l.type === "tree")
      .map(l => (l.data as any).trees)
      .shift()
    if (!parsed) {
      throw new Error(`Failed to extract Yarn tree: no "type":"tree" line found in \`yarn list\` output: ${lines}`)
    }

    const workspaceTree = await this.normalizeTree(parsed, this.rootDir)

    const dependencies = workspaceTree.reduce(
      (acc, cur) => {
        // if (cur.path === this.rootDir) {
        //   return acc // skip root project entry
        // }
        acc[cur.name] = cur
        return acc
      },
      {} as Record<string, YarnDependency>
    )

    return {
      name: ".", // root package name stub
      version: "unknown",
      path: this.rootDir,
      dependencies,
    }
  }

  protected async getTreeFromWorkspaces(tree: YarnDependency): Promise<YarnDependency> {
    // Load the app's own package name
    const appPkgPath = path.join(this.rootDir, "package.json")
    const appPkg = await readJson(appPkgPath).catch(() => ({}))
    const appName = appPkg.name

    // Only exclude the current app's own package (e.g. @packageManager/app)
    if (tree.dependencies && appName) {
      for (const [key, dep] of Object.entries(tree.dependencies)) {
        if (dep.name === appName) {
          log.debug({ name: dep.name, path: dep.path }, "Skipping root app package from dependency tree")
          delete tree.dependencies[key]
        }
      }
    }

    return tree
  }

  protected async collectAllDependencies(tree: YarnDependency) {
    const collect = async (deps: YarnDependency["dependencies"] | YarnDependency["optionalDependencies"] = {}, isOptionalDependency: boolean) => {
      for (const [, value] of Object.entries(deps)) {
        let p: string
        try {
          p = await this.resolveModuleDir({ pkg: value.name, base: value.path, isOptionalDependency })
        } catch (e) {
          if (isOptionalDependency) {
            // ignore. optional dependency may not be installed (we throw in resolveModuleDir in this case)
            log.debug({ pkg: value.name, base: value.path }, "failed to resolve module directory, but this is an optional dependency, so ignoring")
            continue
          }
          log.error({ pkg: value.name, base: value.path }, "failed to resolve module directory")
          throw e
        }
        const m = {
          ...value,
          path: p,
        }
        const moduleKey = this.moduleKeyGenerator(m)
        if (this.allDependencies.has(moduleKey)) {
          continue
        }
        this.allDependencies.set(moduleKey, m)
        await this.collectAllDependencies(m)
      }
    }
    // Collect regular dependencies
    await collect(tree.dependencies, false)
    // Collect optional dependencies if they exist
    await collect(tree.optionalDependencies, true)
  }

  protected async extractProductionDependencyGraph(tree: YarnDependency, dependencyId: string): Promise<void> {
    if (this.productionGraph[dependencyId]) {
      return
    }
    const productionDeps = Object.entries(tree.dependencies || {}).map(async ([, dependency]) => {
      const childDependencyId = this.moduleKeyGenerator(dependency)
      const dep = {
        ...dependency,
        name: dependency.name,
        path: await this.resolveModuleDir({ pkg: dependency.name, base: dependency.path }),
      }
      await this.extractProductionDependencyGraph(dep, childDependencyId)
      return childDependencyId
    })
    this.productionGraph[dependencyId] = { dependencies: await Promise.all(productionDeps) }
  }

  protected getDependencyType(pkgName: string, pkgJson: any): "prod" | "dev" | "optional" {
    log.debug({ pkgName, pkgJson: JSON.stringify(pkgJson, null, 2) }, "determining dependency type")
    if (pkgJson.optionalDependencies?.[pkgName]) {
      return "optional"
    }
    if (pkgJson.devDependencies?.[pkgName]) {
      return "dev"
    }
    if (pkgJson.dependencies?.[pkgName]) {
      return "prod"
    }
    log.warn({ pkg: pkgName }, "unable to determine dependency type, defaulting to prod")
    return "prod" // default to prod if not specified
  }

  // holy hell, yarn's tree output is a nightmare to parsd
  async normalizeTree(data: YarnListTree[], root: string): Promise<YarnDependency[]> {
    const readPackageJson = async (dir: string) => {
      if (this.pkgJsonCache.has(dir)) return this.pkgJsonCache.get(dir)
      try {
        const json = await readJson(path.join(dir, "package.json"))
        this.pkgJsonCache.set(dir, json)
        return json
      } catch {
        return null
      }
    }

    const parseTree = async (node: YarnListTree, parentDir: string, inheritedOptional: boolean): Promise<YarnDependency | undefined> => {
      const { name, version } = this.parseNameVersion(node.name)

      const parentPkgJson = await readPackageJson(parentDir)
      const parentDeclaresOptional = !!parentPkgJson?.optionalDependencies?.[name]
      const effectiveOptional = inheritedOptional || parentDeclaresOptional

      // Resolve module dir first, even for optional deps
      let dir: string
      try {
        dir = await this.resolveModuleDir({
          pkg: name,
          base: parentDir,
          isOptionalDependency: effectiveOptional,
        })
      } catch (e) {
        if (effectiveOptional) {
          log.debug({ pkg: name, parentDir }, "Cannot access optional dependency, skipping")
          return undefined
        }
        throw e
      }

      const pkgJson = await readPackageJson(dir)
      if (!pkgJson) return undefined

      // Only skip if OS/CPU fields are incompatible with the current machine
      const incompatibleOS = pkgJson.os && !pkgJson.os.includes(process.platform)
      const incompatibleCPU = pkgJson.cpu && !pkgJson.cpu.includes(process.arch)
      if (incompatibleOS || incompatibleCPU) {
        log.debug({ pkg: name, os: pkgJson.os, cpu: pkgJson.cpu }, "Skipping incompatible dependency")
        return undefined
      }

      const depType = this.getDependencyType(name, pkgJson)
      const isCurrentOptional = depType === "optional"
      const finalOptional = effectiveOptional || depType !== "prod" || isCurrentOptional

      const dependencies: Record<string, YarnDependency> = {}
      const optionalDependencies: Record<string, YarnDependency> = {}

      if (Array.isArray(node.children)) {
        for (const child of node.children) {
          const { name: childName } = this.parseNameVersion(child.name)

          if (child.shadow === true) {
            if (finalOptional) {
              const existingDep = dependencies[childName] || optionalDependencies[childName]
              if (existingDep && !optionalDependencies[childName]) {
                optionalDependencies[childName] = existingDep
                delete dependencies[childName]
                log.debug({ child: childName, parent: name }, "Marked shadowed dep as optional due to optional parent")
              }
            }
            continue
          }

          try {
            const dep = await parseTree(child, dir, finalOptional)
            if (!dep) continue

            if (finalOptional) {
              optionalDependencies[dep.name] = dep
            } else {
              dependencies[dep.name] = dep
            }
          } catch (error: any) {
            if (finalOptional) {
              log.debug({ error: error.message, child: childName, parent: name }, "Failed to parse child, parent optional, skipping")
              continue
            }
            log.error({ error: error.message, child: childName, parent: name }, "Failed to parse child dependency")
            throw error
          }
        }
      }

      return {
        name,
        version,
        path: dir,
        dependencies: Object.keys(dependencies).length ? dependencies : undefined,
        optionalDependencies: Object.keys(optionalDependencies).length ? optionalDependencies : undefined,
      }
    }

    const results: YarnDependency[] = []
    for (const item of data) {
      const normalized = await parseTree(item, root, false)
      if (normalized) results.push(normalized)
    }
    return results
  }
}
