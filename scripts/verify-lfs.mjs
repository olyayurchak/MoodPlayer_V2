import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { createReadStream } from "node:fs"
import { lstat } from "node:fs/promises"

const { files } = JSON.parse(
  execFileSync("git", ["lfs", "ls-files", "--json", "HEAD"], { encoding: "utf8" }),
)

if (!files.length) throw new Error("No committed Git LFS pointers found")

for (const { name, oid, oid_type: oidType, size } of files) {
  const stat = await lstat(name)
  if (!stat.isFile() || stat.size !== size) {
    throw new Error(
      `Git LFS payload size or file type mismatch for ${name} (expected ${size} bytes, found ${stat.size})`,
    )
  }

  const hash = createHash("sha256")
  for await (const chunk of createReadStream(name)) hash.update(chunk)
  if (oidType !== "sha256" || hash.digest("hex") !== oid) {
    throw new Error(`Git LFS SHA-256 mismatch for ${name}`)
  }
}

console.log(`Verified ${files.length} Git LFS payloads against committed pointers`)
