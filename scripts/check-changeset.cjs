const { execFileSync } = require('node:child_process')
const { matchesGlob } = require('node:path')
const { isDeepStrictEqual } = require('node:util')
const { readChangesets } = require('@changesets/read')

function runtime(pkg) {
  const fields = [
    'name', 'bin', 'type', 'main', 'exports', 'imports', 'files', 'engines', 'os', 'cpu', 'libc',
    'dependencies', 'optionalDependencies', 'peerDependencies', 'peerDependenciesMeta',
    'bundledDependencies', 'bundleDependencies'
  ]
  const { preinstall, install, postinstall } = pkg.scripts ?? {}
  return [...fields.map(field => pkg[field]), preinstall, install, postinstall]
}

function needsChangeset(before, after, paths) {
  if (!isDeepStrictEqual(runtime(before), runtime(after))) return true
  return paths.some(path => path.startsWith('src/') || after.files.some(pattern =>
    matchesGlob(path, pattern) || matchesGlob(path, pattern + '/**')))
}

async function check(base) {
  const git = (...args) => execFileSync('git', args, { encoding: 'utf8' })
  const before = JSON.parse(git('show', base + ':package.json'))
  const after = require('../package.json')
  const paths = git('diff', '--no-renames', '--name-only', '-z', base).split('\0')
  if (!needsChangeset(before, after, paths)) return

  const added = git('diff', '--diff-filter=A', '--name-only', '-z', base, '--', '.changeset').split('\0')
  const changesets = await readChangesets(process.cwd())
  if (!changesets.some(({ id }) => added.includes(`.changeset/${id}.md`))) {
    throw new Error('Run npx changeset or npx changeset --empty and include the new file in this PR.')
  }
}

if (require.main === module) check(process.argv[2])

module.exports = { needsChangeset }
