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
  shadow?: boolean // Dependency is shadowed/replaced/deduped by another version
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

  protected async parseDependenciesTree(jsonBlob: string): Promise<YarnDependency> {
    log.debug({ jsonBlobLength: jsonBlob.length }, "parseDependenciesTree called")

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

    log.debug({ lineCount: lines.length }, "Parsed JSON lines")

    const parsed: YarnListTree[] | undefined = lines
      .filter((l: YarnListJsonLine) => l.type === "tree")
      .map(l => (l.data as any).trees)
      .shift()

    if (!parsed) {
      throw new Error(`Failed to extract Yarn tree: no "type":"tree" line found in \`yarn list\` output`)
    }

    log.debug({ parsedTreeCount: parsed.length }, "Extracted tree from yarn list output")

    const workspaceTree = await this.normalizeTree(parsed, this.rootDir)

    log.debug({ workspaceTreeCount: workspaceTree.length }, "normalizeTree completed")

    const dependencies = workspaceTree.reduce(
      (acc, cur) => {
        acc[cur.name] = cur
        return acc
      },
      {} as Record<string, YarnDependency>
    )

    log.debug({ dependencyCount: Object.keys(dependencies).length }, "Built dependencies object")

    return {
      name: ".",
      version: "unknown",
      path: this.rootDir,
      dependencies,
    }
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
            pkg: value.name,
            base: value.path,
            isOptionalDependency,
          }))!
        } catch (e) {
          if (isOptionalDependency) {
            log.debug({ pkg: value.name, base: value.path }, "Failed to resolve optional dependency, skipping")
            continue
          }
          log.error({ pkg: value.name, base: value.path }, "Failed to resolve module directory")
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

    await collect(tree.dependencies, false)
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
        path: (await this.resolveModuleDir({ pkg: dependency.name, base: dependency.path }))!,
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

  async normalizeTree(data: YarnListTree[], root: string): Promise<YarnDependency[]> {
    log.debug({ entry: true, dataLength: data.length, root }, "=== ENTERING normalizeTree ===")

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

    try {
      // First pass: identify which packages are actually installed
      // We need to be careful here - some packages like 'bindings' might be in the tree
      // only because they're transitive deps of optional packages that aren't installed
      log.debug({ treeItemCount: data.length, root }, "Starting first pass to identify installed packages")
      const installedPackages = new Set<string>()

      // Load root package.json to check which top-level packages are optional
      const rootPkgJson = await readPackageJson(root)
      log.debug({ rootPkgJson: rootPkgJson ? Object.keys(rootPkgJson) : null }, "Loaded root package.json")

      for (const item of data) {
        const { name } = this.parseNameVersion(item.name)
        const isRootOptional = !!rootPkgJson?.optionalDependencies?.[name]
        const isRootDependency = !!rootPkgJson?.dependencies?.[name] || isRootOptional

        log.debug({ name, fullName: item.name, isRootOptional, isRootDependency }, "Checking if package is installed")

        // Skip packages that aren't direct dependencies of the root
        // These are transitive deps that Yarn is showing at the top level due to hoisting
        if (!isRootDependency) {
          log.debug({ name }, "Not a root dependency, assuming it's a transitive/hoisted dep - will check later")
          continue
        }

        try {
          log.debug({ name, base: root, isRootOptional }, "About to call resolveModuleDir")
          const dir = await this.resolveModuleDir({
            pkg: name,
            base: root,
            isOptionalDependency: isRootOptional,
          })
          log.debug({ name, dir }, "resolveModuleDir returned")
          if (dir) {
            installedPackages.add(name)
            log.debug({ name, dir }, "Package is installed, added to installedPackages set")
          } else {
            log.debug({ name }, "Package resolved to null, not adding to installedPackages")
          }
        } catch (err: any) {
          log.debug({ name, error: err.message, stack: err.stack, isRootOptional }, "Package resolution threw error")
          if (!isRootOptional) {
            log.warn({ name, error: err.message }, "Non-optional package failed to resolve during first pass")
            throw err // Re-throw for non-optional packages
          }
        }
      }
      log.debug({ installedCount: installedPackages.size, installed: Array.from(installedPackages) }, "First pass complete")

      const parseTree = async (node: YarnListTree, parentDir: string, inheritedOptional: boolean): Promise<YarnDependency | undefined> => {
        const { name, version } = this.parseNameVersion(node.name)
        log.debug({ name, version, parentDir, inheritedOptional }, "Starting parseTree for node")

        const parentPkgJson = await readPackageJson(parentDir)
        const parentDeclaresOptional = !!parentPkgJson?.optionalDependencies?.[name]
        const effectiveOptional = inheritedOptional || parentDeclaresOptional
        log.debug({ name, parentDeclaresOptional, effectiveOptional }, "Determined optional status")

        let dir: string
        try {
          log.debug({ name, base: parentDir, isOptionalDependency: effectiveOptional }, "Attempting to resolve module dir")
          const resolved = await this.resolveModuleDir({
            pkg: name,
            base: parentDir,
            isOptionalDependency: effectiveOptional,
          })
          if (!resolved) {
            log.debug({ name, parentDir, effectiveOptional }, "resolveModuleDir returned null")
            if (effectiveOptional) {
              log.debug({ pkg: name, parentDir }, "Cannot access optional dependency, skipping")
              return undefined
            }
            throw new Error(`Module not found: ${name}`)
          }
          dir = resolved
          log.debug({ name, dir }, "Successfully resolved module directory")
        } catch (e: any) {
          log.debug({ name, error: e.message, effectiveOptional }, "resolveModuleDir threw error")
          if (effectiveOptional) {
            log.debug({ pkg: name, parentDir }, "Cannot access optional dependency, skipping")
            return undefined
          }
          throw e
        }

        const pkgJson = await readPackageJson(dir)
        if (!pkgJson) {
          log.debug({ name, dir }, "Could not read package.json, returning undefined")
          return undefined
        }

        const incompatibleOS = pkgJson.os && !pkgJson.os.includes(process.platform)
        const incompatibleCPU = pkgJson.cpu && !pkgJson.cpu.includes(process.arch)
        if (incompatibleOS || incompatibleCPU) {
          log.debug({ pkg: name, os: pkgJson.os, cpu: pkgJson.cpu }, "Skipping incompatible dependency")
          return undefined
        }

        const depType = this.getDependencyType(name, parentPkgJson)
        const isCurrentOptional = depType === "optional"
        const finalOptional = effectiveOptional || isCurrentOptional
        log.debug({ name, depType, isCurrentOptional, finalOptional }, "Determined final optional status")

        const dependencies: Record<string, YarnDependency> = {}
        const optionalDependencies: Record<string, YarnDependency> = {}

        if (Array.isArray(node.children)) {
          log.debug({ name, childCount: node.children.length }, "Processing children")
          for (const child of node.children) {
            const { name: childName } = this.parseNameVersion(child.name)
            log.debug({ parent: name, child: childName, shadow: child.shadow }, "Processing child node")

            // Shadowed dependencies are hoisted elsewhere in the tree
            // We need to find and reference them from the root level
            if (child.shadow === true) {
              log.debug({ childName, parent: name, finalOptional }, "Child is shadowed, attempting to resolve from root")

              try {
                log.debug({ childName, base: this.rootDir }, "Attempting to resolve shadowed dependency from root")
                // Try to resolve from root, as shadowed deps are typically hoisted
                const shadowedDir = await this.resolveModuleDir({
                  pkg: childName,
                  base: this.rootDir,
                  isOptionalDependency: finalOptional, // Use the parent's optional status
                })

                if (!shadowedDir) {
                  log.debug({ childName, parent: name, finalOptional }, "Shadowed dependency resolved to null")
                  if (!finalOptional) {
                    log.warn({ childName, parent: name }, "Non-optional shadowed dependency not found")
                  }
                  continue
                }

                log.debug({ childName, shadowedDir }, "Successfully resolved shadowed dependency")
                const shadowedPkgJson = await readPackageJson(shadowedDir)
                if (shadowedPkgJson) {
                  const shadowedDep: YarnDependency = {
                    name: childName,
                    version: shadowedPkgJson.version,
                    path: shadowedDir,
                    dependencies: undefined,
                    optionalDependencies: undefined,
                  }

                  if (finalOptional) {
                    optionalDependencies[childName] = shadowedDep
                    log.debug({ childName, parent: name }, "Added shadowed dep to optionalDependencies")
                  } else {
                    dependencies[childName] = shadowedDep
                    log.debug({ childName, parent: name }, "Added shadowed dep to dependencies")
                  }
                  log.debug({ child: childName, parent: name, shadowedDir }, "Resolved shadowed dependency from hoisted location")
                } else {
                  log.debug({ childName, shadowedDir }, "Could not read package.json for shadowed dependency")
                }
              } catch (error: any) {
                log.debug({ error: error.message, child: childName, parent: name, finalOptional }, "Failed to resolve shadowed dependency")
                if (!finalOptional) {
                  log.error({ error: error.message, child: childName, parent: name }, "Failed to resolve required shadowed dependency")
                  throw error
                }
              }
              continue
            }

            try {
              log.debug({ childName, parent: name, finalOptional }, "Recursively parsing non-shadowed child")
              const dep = await parseTree(child, dir, finalOptional)
              if (!dep) {
                log.debug({ childName, parent: name }, "parseTree returned undefined for child")
                continue
              }

              if (finalOptional) {
                optionalDependencies[dep.name] = dep
                log.debug({ childName, parent: name }, "Added child to optionalDependencies")
              } else {
                dependencies[dep.name] = dep
                log.debug({ childName, parent: name }, "Added child to dependencies")
              }
            } catch (error: any) {
              log.debug({ error: error.message, child: childName, parent: name, finalOptional }, "Error parsing child")
              if (finalOptional) {
                log.debug({ error: error.message, child: childName, parent: name }, "Failed to parse optional child, skipping")
                continue
              }
              log.error({ error: error.message, child: childName, parent: name }, "Failed to parse child dependency")
              throw error
            }
          }
        }

        const result = {
          name,
          version,
          path: dir,
          dependencies: Object.keys(dependencies).length ? dependencies : undefined,
          optionalDependencies: Object.keys(optionalDependencies).length ? optionalDependencies : undefined,
        }
        log.debug({ name, hasDeps: !!result.dependencies, hasOptDeps: !!result.optionalDependencies }, "Returning parsed node")
        return result
      }

      const results: YarnDependency[] = []
      log.debug({ topLevelCount: data.length }, "Starting to parse top-level items")
      for (const item of data) {
        const { name } = this.parseNameVersion(item.name)
        log.debug({ name, fullName: item.name, isInstalled: installedPackages.has(name) }, "Processing top-level item")
        // Skip top-level packages that aren't installed (likely optional deps)
        if (!installedPackages.has(name)) {
          log.debug({ pkg: name }, "Skipping uninstalled top-level package")
          continue
        }
        log.debug({ name }, "Parsing top-level item")
        const normalized = await parseTree(item, root, false)
        if (normalized) {
          results.push(normalized)
          log.debug({ name }, "Added normalized item to results")
        } else {
          log.debug({ name }, "parseTree returned undefined for top-level item")
        }
      }
      log.debug({ resultCount: results.length }, "normalizeTree complete")
      return results
    } catch (error: any) {
      log.error({ error: error.message, stack: error.stack }, "ERROR IN normalizeTree")
      throw error
    }
  }
}
