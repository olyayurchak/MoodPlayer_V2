import { readFileSync } from "node:fs"
import { findPackageJSON } from "node:module"
import { expect, it } from "vitest"
import { MEDIAPIPE_WASM_VERSION } from "./mediapipe"

it("pins the WASM runtime to the installed MediaPipe Tasks Vision version", () => {
  const manifest = findPackageJSON("@mediapipe/tasks-vision", import.meta.url)
  if (!manifest) throw new Error("MediaPipe Tasks Vision package metadata was not found")
  expect(JSON.parse(readFileSync(manifest, "utf8"))).toHaveProperty(
    "version",
    MEDIAPIPE_WASM_VERSION,
  )
})
