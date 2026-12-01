import { execFileSync, spawnSync } from "node:child_process"
import { createRequire } from "node:module"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const root = fileURLToPath(new URL("../", import.meta.url))
const require = createRequire(import.meta.url)
const excludedDirectories = new Set([".agents", ".claude", ".figma", ".impeccable", "node_modules", "dist", "build", "coverage"])
const batchBudget = 12_000

function isOwnedSource(file) {
  if (file === "vite.config.ts" || file === "src/index.css") return true
  if (!file.startsWith("src/") || file.startsWith("src/imports/") || !/\.tsx?$/.test(file)) {
    return false
  }

  return !file.split("/").slice(1, -1).some(
    (directory) => directory.startsWith(".tmp-") || excludedDirectories.has(directory),
  )
}

function main(args) {
  const check = args.length === 1 && args[0] === "--check"
  if (args.length && !check) throw new Error("Usage: node scripts/format.mjs [--check]")

  const tracked = execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8" })
  const files = [...new Set(tracked.split("\0").filter(isOwnedSource))]
  if (!files.length) throw new Error("No tracked files matched the formatting scope.")

  const manifest = require.resolve("prettier/package.json")
  const { bin, version } = require(manifest)
  const cli = join(dirname(manifest), typeof bin === "string" ? bin : bin.prettier)
  const options = [check ? "--check" : "--write", "--config", ".prettierrc.json", "--no-editorconfig"]
  console.log(`Prettier ${version} (${check ? "check" : "write"}) on ${files.length} tracked files.`)

  let exitCode = 0
  let batch = []
  let length = 0
  function flush() {
    const result = spawnSync(process.execPath, [cli, ...options, ...batch], {
      cwd: root,
      stdio: "inherit",
    })
    if (result.error) throw result.error
    if (result.signal) throw new Error(`Prettier terminated with signal ${result.signal}.`)
    if (result.status === 1 && check) {
      exitCode = 1
    } else if (result.status !== 0) {
      console.error(`Prettier failed with exit code ${result.status}.`)
      return result.status ?? 1
    }
    batch = []
    length = 0
    return 0
  }

  for (const file of files) {
    // Leave room for the executable and flags, and conservatively account for quoting.
    const cost = Math.max(2 * file.length, Buffer.byteLength(file)) + 3
    if (length + cost > batchBudget && batch.length) {
      const status = flush()
      if (status) return status
    }
    batch.push(file)
    length += cost
  }

  return flush() || exitCode
}

try {
  process.exitCode = main(process.argv.slice(2))
} catch (error) {
  console.error(`Formatting failed: ${error.message}`)
  process.exitCode = 1
}
