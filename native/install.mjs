// Postinstall for the hybrid native addon.
//
// Goal: `npm install` is all an end user runs. Three tiers, in order:
//   1. native/index.node already exists (local build) — do nothing.
//   2. A bundled prebuild matches this platform/arch
//      (native/prebuilds/<platform>-<arch>/index.node) — copy it into
//      place.
//   3. No prebuild, but the Rust sources are present and cargo is
//      available — build locally (same flags as native/build.sh).
// If none of these work, exit 0 silently: the TS bridge falls back to
// the stock TypeScript implementation when the addon is missing, so a
// failed native install must never break `npm install`.
import { copyFileSync, existsSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const nativeDir = dirname(fileURLToPath(import.meta.url))
const target = join(nativeDir, 'index.node')

const tryPrebuild = () => {
	const prebuild = join(nativeDir, 'prebuilds', `${process.platform}-${process.arch}`, 'index.node')
	if (!existsSync(prebuild)) {
		return false
	}

	copyFileSync(prebuild, target)
	return true
}

const tryLocalBuild = () => {
	if (!existsSync(join(nativeDir, 'Cargo.toml'))) {
		return false
	}

	const probe = spawnSync('cargo', ['--version'], { stdio: 'ignore' })
	if (probe.error || probe.status !== 0) {
		return false
	}

	// A local build runs on the user's own machine, so target-cpu=native
	// is correct here (hardware crypto uses the native CPU features); only the shipped
	// prebuilds use the portable baseline.
	const build = spawnSync('cargo', ['build', '--release'], {
		cwd: nativeDir,
		stdio: 'ignore',
		timeout: 10 * 60 * 1000,
		env: { ...process.env, RUSTFLAGS: '-C target-cpu=native' }
	})
	if (build.error || build.status !== 0) {
		return false
	}

	const artifact =
		process.platform === 'darwin'
			? join(nativeDir, 'target', 'release', 'libbaileys_native.dylib')
			: process.platform === 'win32'
				? join(nativeDir, 'target', 'release', 'baileys_native.dll')
				: join(nativeDir, 'target', 'release', 'libbaileys_native.so')
	if (!existsSync(artifact)) {
		return false
	}

	copyFileSync(artifact, target)
	return true
}

try {
	if (!existsSync(target)) {
		tryPrebuild() || tryLocalBuild()
	}
} catch {
	// Never fail the install: TS fallback covers a missing addon.
}

process.exit(0)
