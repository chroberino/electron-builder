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
          p = (await this.resolveModuleDir({
            dependency: value,
            isOptionalDependency,
          }))!
        } catch (e) {
          if (isOptionalDependency) {
            log.debug({ pkg: this.cacheKey(value) }, "Failed to resolve optional dependency, skipping")
            continue
          }
          log.error({ pkg: this.cacheKey(value) }, "Failed to resolve module directory")
          throw e
        }

        // 🧩 Try to extract the *actual resolved version* from the pnpm or yarn path.
        let resolvedVersion = value.version
        const versionMatch =
          p.match(/[/\\]node_modules[/\\][^@]+@([^/\\]+)[/\\]/) // fallback for yarn classic
        if (versionMatch) {
          resolvedVersion = versionMatch[1]
          if (resolvedVersion !== value.version) {
            log.debug({ name: value.name, declared: value.version, resolved: resolvedVersion }, "Resolved actual version from path")
          }
        }

        const m: YarnDependency = {
          ...value,
          version: resolvedVersion,
          path: p,
        }

        const moduleKey = this.cacheKey(m)
        if (this.allDependencies.has(moduleKey)) {
          continue
        }

        this.allDependencies.set(moduleKey, m)
        await this.collectAllDependencies(m)
      }
    }

    await collect(tree.dependencies, false)
    await collect(tree.optionalDependencies, true)
  }

  protected async extractProductionDependencyGraph(tree: YarnDependency, dependencyId: string): Promise<void> {
    if (this.productionGraph[dependencyId]) {
      return
    }

    const productionDeps = Object.entries(tree.dependencies || {}).map(async ([, dependency]) => {
      const childDependencyId = this.packageVersionString(dependency)
      const resolvedPath = (await this.resolveModuleDir({ dependency }))!
      const dep = {
        ...dependency,
        path: resolvedPath,
      }
      await this.extractProductionDependencyGraph(dep, childDependencyId)
      return childDependencyId
    })

    this.productionGraph[dependencyId] = { dependencies: await Promise.all(productionDeps) }
  }

  protected getDependencyType(pkgName: string, parentPkgJson: any): "prod" | "dev" | "optional" {
    if (parentPkgJson.optionalDependencies?.[pkgName]) {
      return "optional"
    }
    if (parentPkgJson.devDependencies?.[pkgName]) {
      return "dev"
    }
    if (parentPkgJson.dependencies?.[pkgName]) {
      return "prod"
    }
    return "prod"
  }

  protected parseDependenciesTree(jsonBlob: string): Promise<YarnDependency> {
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

    // Find the first tree in Yarn list JSON
    const parsedTree: YarnListTree[] | undefined = lines
      .filter(l => l.type === "tree")
      .map(l => (l.data as any).trees)
      .shift()

    if (!parsedTree) {
      throw new Error(`Failed to extract Yarn tree: no "type":"tree" line found`)
    }

    // Normalize tree without relying on allDependencies
    const normalizedTree = this.normalizeTree(parsedTree)

    // Convert normalizedTree into YarnDependency format
    const dependencies: Record<string, YarnDependency> = {}
    for (const [name, dep] of Object.entries(normalizedTree)) {
      dependencies[name] = dep
    }

    return Promise.resolve({
      name: ".",
      version: "unknown",
      path: this.rootDir,
      dependencies,
    })
  }

  /**
   * Recursively normalize YarnListTree into YarnDependency objects
   */

  private normalizeTree(tree: YarnListTree[], seen = new Set<string>()): Record<string, YarnDependency> {
    const normalized: Record<string, YarnDependency> = {}

    for (const node of tree) {
      // Extract "name@version"
      const match = node.name.match(/^(.*)@([^@]+)$/)
      if (!match) {
        log.debug({ name: node.name }, "invalid node name format")
        continue
      }

      const [, pkgName, version] = match
      const id = `${pkgName}@${version}`

      // Skip shadow-only duplicates (these are Yarn artifacts for hoisted deps)
      const isShadow = node.shadow && node.color === "dim"
      if (isShadow) {
        log.debug({ pkgName, version }, "skipping shadow node")
        continue
      }

      if (seen.has(id)) continue
      seen.add(id)

      // Try to find dependency metadata (for path resolution)
      const depKey = [...this.allDependencies.keys()].find(key => {
        const [nameKey, versionKey] = key.split("::")
        return nameKey === pkgName && versionKey === version
      })

      const dep = depKey ? this.allDependencies.get(depKey) : undefined

      const normalizedDep: YarnDependency = {
        name: pkgName,
        version,
        path: dep?.path ?? path.join(this.rootDir, "node_modules", pkgName),
        dependencies: {},
        optionalDependencies: {},
      }

      log.debug({ name: pkgName, version }, "+ normalize")

      // Recurse for non-shadow children
      if (node.children && node.children.length > 0) {
        for (const child of node.children) {
          const childMatch = child.name.match(/^(.*)@([^@]+)$/)
          if (!childMatch) continue
          const [, childName, childVersion] = childMatch
          if (child.shadow && child.color === "dim") continue // skip shadow placeholders

          log.debug({ parent: pkgName, childName, childVersion }, "  + normalize child")
          const childDeps = this.normalizeTree([child], seen)
          for (const [childDepName, childDep] of Object.entries(childDeps)) {
            normalizedDep.dependencies![childDepName] = childDep
          }
        }
      }

      normalized[pkgName] = normalizedDep
    }

    return normalized
  }
}
