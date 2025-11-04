import * as path from "path"
import { NodeModulesCollector } from "./nodeModulesCollector"
import { PM } from "./packageManager"
import { NpmDependency } from "./types"
import { readJson } from "fs-extra"
import { log } from "builder-util"

type PackageJson = {
  name: string
  version: string
  dependencies?: Record<string, string>
  devDependencies?: Record<string, string>
  peerDependencies?: Record<string, string>
  optionalDependencies?: Record<string, string>
  workspaces?: string[] | { packages: string[] }
}

export class NpmNodeModulesCollector extends NodeModulesCollector<NpmDependency, string> {
  public readonly installOptions = {
    manager: PM.NPM,
    lockfile: "package-lock.json",
  }

  protected getArgs(): string[] {
    return ["list", "-a", "--include", "prod", "--include", "optional", "--omit", "dev", "--json", "--long", "--silent"]
  }

  protected getDependenciesTree(pm: PM): Promise<NpmDependency> {
    try {
      return super.getDependenciesTree(pm)
    } catch (error: any) {
      log.error({ error: error.message }, "error getting dependencies tree, falling back to manual construction")
      return this.buildNodeModulesTreeManually(this.rootDir)
    }
  }

  protected async collectAllDependencies(tree: NpmDependency) {
    for (const [, value] of Object.entries(tree.dependencies || {})) {
      const name: string | undefined = value.name || undefined
      if (!name) {
        log.warn({ value }, "skipping dependency with no name")
        continue
      }

      // Skip @types packages - they're type-only and not needed at runtime
      if (name.startsWith("@types/")) {
        log.info({ name }, "skipping @types package")
        continue
      }

      const { _dependencies = {}, dependencies = {}, resolved } = value
      const isDuplicateDep = Object.keys(_dependencies).length > 0 && Object.keys(dependencies).length === 0
      if (isDuplicateDep) {
        continue
      }
      const m = {
        ...value,
        path: tree.path,
      }

      try {
        m.path = (await this.resolveModuleDir({ dependency: m, virtualPath: resolved }))!
      } catch (err: any) {
        // If we can't resolve it and it's a type-related package, skip it
        if (name.includes("-types") || resolved?.includes("@types+")) {
          log.info({ name, err: err.message }, "skipping unresolvable type package")
          continue
        }
        throw err
      }

      this.allDependencies.set(this.cacheKey(m), m)
      await this.collectAllDependencies(m)
    }

    // Collect optional dependencies if they exist
    for (const [key, value] of Object.entries(tree.optionalDependencies || {})) {
      // Skip @types packages
      if (key.startsWith("@types/")) {
        log.info({ name: key }, "skipping @types optional package")
        continue
      }

      const m = {
        name: key,
        version: value,
        path: tree.path,
        resolved: tree.path,
      }
      let p: string | null
      try {
        p = await this.resolveModuleDir({ dependency: m, virtualPath: value, isOptionalDependency: true })
      } catch {
        // ignore. optional dependency may not be installed (we throw in resolveModuleDir in this case)
        continue
      }

      if (!p) {
        continue
      }

      m.path = p
      m.resolved = p
      const moduleKey = this.cacheKey(m)
      if (this.allDependencies.has(moduleKey)) {
        continue
      }
      this.allDependencies.set(moduleKey, m)
    }
  }

  protected async extractProductionDependencyGraph(tree: NpmDependency, dependencyId: string): Promise<void> {
    if (this.productionGraph[dependencyId]) {
      return
    }

    const { _dependencies: prodDependencies = {}, dependencies = {} } = tree
    const isDuplicateDep = Object.keys(prodDependencies).length > 0 && Object.keys(dependencies).length === 0
    const resolvedDeps = isDuplicateDep ? (this.allDependencies.get(dependencyId)?.dependencies ?? {}) : dependencies

    this.productionGraph[dependencyId] = { dependencies: [] }

    const productionDeps = Object.entries(resolvedDeps)
      .filter(([packageName]) => {
        // Filter out @types packages
        if (packageName.startsWith("@types/")) {
          return false
        }
        return prodDependencies[packageName]
      })
      .map(async ([, dependency]) => {
        const childDependencyId = this.packageVersionString(dependency)
        const dep = {
          ...dependency,
          path: (await this.resolveModuleDir({ dependency, virtualPath: dependency.resolved }))!,
        }
        await this.extractProductionDependencyGraph(dep, childDependencyId)
        return childDependencyId
      })

    this.productionGraph[dependencyId] = { dependencies: await Promise.all(productionDeps) }
  }
  protected async parseDependenciesTree(jsonBlob: string): Promise<NpmDependency> {
    return Promise.resolve(JSON.parse(jsonBlob))
  }

  /**
   * Builds a dependency tree using only package.json dependencies and optionalDependencies.
   * This skips devDependencies and does not walk the node_modules filesystem.
   */
  protected async buildNodeModulesTreeManually(baseDir: string): Promise<NpmDependency> {
    const visited = new Set<string>()

    const buildFromPackage = async (pkgDir: string): Promise<NpmDependency> => {
      log.info({ pkgDir }, "building dependency node from package.json")
      const pkgPath = path.join(pkgDir, "package.json")
      const pkg: PackageJson = await readJson(pkgPath)

      const base = { name: pkg.name, version: pkg.version, path: pkgDir }
      const id = this.packageVersionString(base)

      if (visited.has(id)) {
        return base
      }
      visited.add(id)

      const prodDeps: Record<string, NpmDependency> = {}

      for (const [name, version] of Object.entries(pkg.dependencies || {})) {
        const p = await this.resolveModuleDir({ dependency: { name, version, path: pkgDir }, virtualPath: version })
        prodDeps[name] = await buildFromPackage(p!)
      }

      return {
        ...base,
        dependencies: Object.keys(prodDeps).length ? prodDeps : undefined,
        optionalDependencies: pkg.optionalDependencies,
      }
    }

    return await buildFromPackage(baseDir)
  }
}
