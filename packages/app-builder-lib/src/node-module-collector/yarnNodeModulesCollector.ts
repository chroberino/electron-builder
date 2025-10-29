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
  shadow?: boolean
  color?: string
  hint?: any
  depth?: number
}

export class YarnNodeModulesCollector extends NodeModulesCollector<YarnDependency, YarnDependency> {
  public readonly installOptions = {
    manager: PM.YARN,
    lockfile: "yarn.lock",
  }

  protected getArgs(): string[] {
    return ["list", "--production", "--json", "--depth=Infinity", "--no-progress"]
  }

  protected async getTreeFromWorkspaces(tree: YarnDependency): Promise<YarnDependency> {
    const appPkgPath = path.join(this.rootDir, "package.json")
    const appPkg = await readJson(appPkgPath).catch(() => ({}))
    const appName = appPkg.name

    if (tree.dependencies && appName) {
      for (const [key, dep] of Object.entries(tree.dependencies)) {
        if (dep.name === appName) {
          log.debug({ name: dep.name, path: dep.path }, "skipping root app package from dependency tree")
          delete tree.dependencies[key]
        }
      }
    }

    return tree
  }

  protected async collectAllDependencies(tree: YarnDependency) {
    const traverseDeps = async (deps: YarnDependency["dependencies"] | YarnDependency["optionalDependencies"] = {}, isOptional: boolean) => {
      for (const [, dep] of Object.entries(deps)) {
        let resolvedPath: string

        try {
          resolvedPath = (await this.resolveModuleDir({ dependency: dep, isOptionalDependency: isOptional }))!
        } catch (err: any) {
          if (isOptional) {
            log.debug({ pkg: this.cacheKey(dep) }, "failed to resolve optional dependency, skipping")
            continue
          } else {
            log.error({ pkg: this.cacheKey(dep) }, "failed to resolve module directory")
            throw err
          }
        }

        // Extract actual resolved version
        let resolvedVersion = dep.version
        const versionMatch = resolvedPath.match(/[/\\]node_modules[/\\][^@]+@([^/\\]+)[/\\]/)
        if (versionMatch) {
          resolvedVersion = versionMatch[1]
          if (resolvedVersion !== dep.version) {
            log.debug({ name: dep.name, declared: dep.version, resolved: resolvedVersion }, "resolved actual version from path")
          }
        }

        const m: YarnDependency = {
          ...dep,
          version: resolvedVersion,
          path: resolvedPath,
          dependencies: {},
          optionalDependencies: {},
        }

        const moduleKey = this.cacheKey(m)
        if (this.allDependencies.has(moduleKey)) {
          continue
        }

        log.debug({ name: m.name, version: m.version, path: m.path }, "collecting dependency")
        this.allDependencies.set(moduleKey, m)

        // Recurse
        await traverseDeps(dep.dependencies, false)
        await traverseDeps(dep.optionalDependencies, true)
      }
    }

    await traverseDeps(tree.dependencies, false)
    await traverseDeps(tree.optionalDependencies, true)
  }

  protected async extractProductionDependencyGraph(tree: YarnDependency, dependencyId: string): Promise<void> {
    if (this.productionGraph[dependencyId]) {
      return
    }

    const productionDeps = await Promise.all(
      Object.entries(tree.dependencies || {}).map(async ([, dependency]) => {
        const resolvedPath = await this.resolveModuleDir({ dependency })
        const dep = { ...dependency, path: resolvedPath! }
        const childDependencyId = this.packageVersionString(dep)

        log.debug({ parent: dependencyId, child: childDependencyId, path: dep.path }, "processing production dependency")
        await this.extractProductionDependencyGraph(dep, childDependencyId)

        return childDependencyId
      })
    )

    this.productionGraph[dependencyId] = { dependencies: productionDeps }
  }

  protected getDependencyType(pkgName: string, parentPkgJson: any): "prod" | "dev" | "optional" {
    if (parentPkgJson.optionalDependencies?.[pkgName]) {
      return "optional"
    } else if (parentPkgJson.devDependencies?.[pkgName]) {
      return "dev"
    } else if (parentPkgJson.dependencies?.[pkgName]) {
      return "prod"
    } else {
      return "prod"
    }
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

    const parsedTree = lines
      .filter(l => l.type === "tree")
      .map(l => l.data.trees)
      .shift()

    if (!parsedTree) {
      throw new Error(`Failed to extract Yarn tree: no "type":"tree" line found`)
    }

    log.debug({ root: this.rootDir, nodes: parsedTree.length }, "normalizing yarn dependency tree")
    const normalizedTree = await this.normalizeTree(parsedTree)
    return { name: ".", version: "unknown", path: this.rootDir, dependencies: normalizedTree }
  }

  private async normalizeTree(tree: YarnListTree[], seen = new Set<string>()): Promise<Record<string, YarnDependency>> {
    const normalized: Record<string, YarnDependency> = {}

    for (const node of tree) {
      const match = node.name.match(/^(.*)@([^@]+)$/)
      if (!match) {
        log.debug({ name: node.name }, "invalid node name format, skipping")
        continue
      }

      const [, pkgName, version] = match
      const id = `${pkgName}@${version}`

      if (seen.has(id)) {
        log.debug({ name: pkgName, version }, "already normalized, skipping")
        continue
      }

      if (node.shadow && node.color === "dim") {
        log.debug({ name: pkgName, version }, "skipping shadow node")
        continue
      }

      seen.add(id)

      const dep: YarnDependency = {
        name: pkgName,
        version,
        path: path.join(this.rootDir, "node_modules", pkgName),
        dependencies: {},
        optionalDependencies: {},
      }

      log.debug({ name: pkgName, version }, "normalizing dependency")
      if (node.children?.length) {
        for (const child of node.children) {
          const childDeps = await this.normalizeTree([child], seen)
          for (const [childName, childDep] of Object.entries(childDeps)) {
            dep.dependencies![childName] = childDep
          }
        }
      }

      normalized[pkgName] = dep
    }

    return normalized
  }
}
