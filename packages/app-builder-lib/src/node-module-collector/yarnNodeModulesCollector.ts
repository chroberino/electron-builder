import { log } from "builder-util"
import * as fs from "fs-extra"
import * as path from "path"
import type { PM } from "./packageManager"
import { NodeModulesCollector } from "./nodeModulesCollector"
import type { YarnDependency } from "./types"

export class YarnNodeModulesCollector extends NodeModulesCollector<YarnDependency, YarnDependency> {
  public readonly installOptions = {
    manager: "yarn" as PM,
    lockfile: "yarn.lock",
  }

  protected getArgs(): string[] {
    // Use yarn list so Corepack/Yarn is honored (production-only, full depth, JSON)
    return ["list", "--production", "--json", "--depth=Infinity", "--no-progress"]
  }

  protected async parseDependenciesTree(jsonBlob: string): Promise<YarnDependency> {
    try {
      const parsed = JSON.parse(jsonBlob)
      log.debug(null, "parseDependenciesTree(): JSON parsed successfully")
      return Promise.resolve(this.transformTree(parsed))
    } catch (err: any) {
      log.error({ err: err.message, blobSnippet: jsonBlob.slice(0, 200) }, "parseDependenciesTree() failed")
      throw err
    }
  }

  private transformTree(obj: any, parentPath = this.rootDir): YarnDependency {
    const dep: YarnDependency = {
      name: obj.name || "root",
      version: obj.version || "0.0.0",
      path: parentPath,
      dependencies: {},
      optionalDependencies: obj.optionalDependencies || {},
    }

    if (obj.dependencies) {
      for (const [childName, childObj] of Object.entries(obj.dependencies)) {
        dep.dependencies![childName] = this.transformTree(childObj as any, parentPath)
      }
    }

    return dep
  }

  protected async extractProductionDependencyGraph(tree: YarnDependency, dependencyId: string): Promise<void> {
    log.debug({ dependencyId }, "extractProductionDependencyGraph(): start")
    const traverse = (dep: YarnDependency, parentKey?: string) => {
      const key = this.moduleKeyGenerator(dep)
      if (!this.productionGraph[key]) {
        this.productionGraph[key] = { dependencies: [] }
      }
      if (parentKey) {
        this.productionGraph[parentKey].dependencies.push(key)
      }

      if (dep.dependencies) {
        for (const child of Object.values(dep.dependencies)) {
          traverse(child, key)
        }
      }
    }
    traverse(tree)
    log.debug({ nodeCount: Object.keys(this.productionGraph).length }, "extractProductionDependencyGraph(): done")
    return Promise.resolve()
  }

  protected async collectAllDependencies(tree: YarnDependency): Promise<void> {
    log.debug(null, "collectAllDependencies(): start")
    const visit = async (dep: YarnDependency) => {
      const key = this.moduleKeyGenerator(dep)
      if (this.allDependencies.has(key)) return
      this.allDependencies.set(key, dep)

      if (dep.dependencies) {
        for (const child of Object.values(dep.dependencies)) {
          await visit(child)
        }
      }
    }
    await visit(tree)
    log.debug({ count: this.allDependencies.size }, "collectAllDependencies(): done")
  }

  /**
   * Override `resolveModuleDir` from base to add detailed tracing + optional skip handling.
   */
  protected async resolveModuleDir(options: any): Promise<string | null> {
    const { pkg, base, virtualPath, isOptionalDependency } = options
    log.debug({ pkg, base, virtualPath, isOptionalDependency }, "resolveModuleDir(): start")

    try {
      return await super.resolveModuleDir(options)
    } catch (err: any) {
      if (isOptionalDependency) {
        log.warn({ pkg, err: err.message }, "Optional dependency could not be resolved — skipping")
        return null
      }
      log.error({ pkg, base, err: err.message }, "resolveModuleDir() hard failure")
      throw err
    }
  }
}
