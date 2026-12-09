# MoodPlayer agent guidelines

Use this guide for repository work across coding agents.

## Scope and product decisions

- Inspect the existing implementation, relevant tests, and Git status before editing. Work on one focused task at a time and preserve unrelated local changes, Git LFS assets, and original Figma references.
- Preserve approved UX, visual design, responsive behavior, and accessibility. Reuse existing dependencies, components, and ownership boundaries before proposing alternatives.
- Keep camera acquisition and release, face analysis, gesture recognition, audio playback, mood mapping, and theme styling in their existing areas of responsibility.
- Keep camera frames on-device. Do not upload, persist, or log them. Preserve stream, model, and callback cleanup across cancellation, retry, and navigation.
- Describe facial-cue analysis as an experimental playlist suggestion. Manual mood selection follows the scan, and camera-free entry remains an unresolved product decision. Keep standard UI alternatives for gesture actions.
- Obtain explicit owner approval before major refactoring, dependency replacement, file deletion, significant UX changes, destructive Git operations, pushes, or deployments.

## Development and verification

- For a fresh clone, follow the [README quick start](README.md#quick-start) for the toolchain, Git LFS hydration, installation, and local server. In a managed environment, check whether a preview server is already running and reuse it when available.
- Follow the [engineering guide](docs/ENGINEERING.md) for architecture, Prettier, Oxlint, Vitest, TypeScript, build, and CI conventions. Run checks relevant to the change and validate the Git diff before declaring success.
- Report what was changed, which checks ran, what passed, and any limitations or unresolved issues. Distinguish local checks from hosted CI, Preview builds from runtime checks, and automated browser evidence from physical-device testing.

## Product and design references

Use the [product brief](PRODUCT.md) for the current flow and product decisions and the [design system](DESIGN.md) for approved treatments and responsive behavior. The [original Figma guidelines](guidelines/Guidelines.md) capture historical design inputs. Consult them for design intent and use current documentation and implementation for verified behavior.
