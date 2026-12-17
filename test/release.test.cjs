const assert = require('node:assert/strict')
const { test } = require('node:test')
const { previousVersion, release } = require('../scripts/release.cjs')
const { needsChangeset } = require('../scripts/check-changeset.cjs')

const sha = 'a'.repeat(40)
const original = '4e55c48b36b47407e680096ade01f6b7a568b543'
const shasum = 'dd3f0a273ec8975fbbf77187bc769b4e5ec18432'
const input = {
  version: '0.1.1', previousVersion: '0.1.0', sha,
  changelog: '# Stack\n\n## 0.1.1\n\n### Patch Changes\n\n- Fix setup.\n\n## 0.1.0\n\n- First release.\n'
}

function registry({ gitHead, tag, released, publishHead = sha, dist, lag = 0, latest } = {}) {
  const writes = []
  const delays = []
  const logs = []
  return {
    writes, delays, logs,
    wait: delay => delays.push(delay),
    log: message => logs.push(message),
    npmVersion(version) {
      if (version === 'latest') return latest && { version: latest }
      if (!gitHead || lag-- > 0) return null
      return { gitHead, dist }
    },
    publish(tag) {
      writes.push(tag ? ['publish', tag] : 'publish')
      gitHead = publishHead
    },
    github(path, data) {
      if (data) writes.push([path, data])
      else if (path.startsWith('git/ref/tags/')) return tag && { object: { sha: tag } }
      else if (path.startsWith('releases/tags/')) return released
      else assert.fail(path)
    }
  }
}

const createTag = ['git/refs', { ref: 'refs/tags/v0.1.1', sha }]
const createRelease = ['releases', {
  tag_name: 'v0.1.1', target_commitish: sha, name: 'v0.1.1', body: '### Patch Changes\n\n- Fix setup.', make_latest: 'true'
}]

test('releases a version changed earlier in the push even with later changesets', async () => {
  const git = (command, path) => {
    assert.equal(command, 'show')
    return JSON.stringify({ version: path === original + ':package.json' ? '0.1.0' : '0.1.1' })
  }
  const before = previousVersion({ GITHUB_EVENT_NAME: 'push', BEFORE: original }, git)
  const api = registry()
  await release({ ...input, previousVersion: before, pending: true }, api)
  assert.deepEqual(api.writes, ['publish', createTag, createRelease])
})

test('falls back to the parent for a missing, zero or unavailable push base', () => {
  const git = (command, path) => {
    if (path === sha + ':package.json') throw new Error('unreachable')
    assert.equal(path, 'HEAD^:package.json')
    return '{"version":"0.1.0"}'
  }
  for (const BEFORE of [undefined, '0'.repeat(40), sha]) {
    assert.equal(previousVersion({ GITHUB_EVENT_NAME: 'push', BEFORE }, git), '0.1.0')
  }
})

test('a manual dispatch checks the version at the tip against npm', async () => {
  const tip = { ...input, previousVersion: previousVersion({ GITHUB_EVENT_NAME: 'workflow_dispatch' }, assert.fail) }
  const api = registry()
  await release(tip, api)
  assert.deepEqual(api.writes, ['publish', createTag, createRelease])
  const published = registry({ gitHead: original })
  await release(tip, published)
  assert.deepEqual(published.writes, [])
})

test('a manual dispatch refuses to publish while changesets are pending', async () => {
  const tip = { ...input, previousVersion: undefined, dispatch: true, pending: true }
  const api = registry()
  await assert.rejects(release(tip, api), /Pending changesets/)
  assert.deepEqual(api.writes, [])
  const finish = registry({ gitHead: sha })
  await release(tip, finish)
  assert.deepEqual(finish.writes, [createTag, createRelease])
})

test('leaves a version published from another commit alone', async () => {
  const api = registry({ gitHead: original })
  await release(input, api)
  assert.deepEqual(api.writes, [])
  assert.match(api.logs[0], /already published from another commit/)
})

test('ordinary pushes skip unchanged versions even when unpublished', async () => {
  const api = registry()
  await release({ ...input, previousVersion: input.version }, api)
  assert.deepEqual(api.writes, [])
  assert.match(api.logs[0], /No version change/)
})

test('retries only missing steps after publishing', async () => {
  const published = registry({ gitHead: sha })
  await release(input, published)
  assert.deepEqual(published.writes, [createTag, createRelease])

  const tagged = registry({ gitHead: sha, tag: sha })
  await release(input, tagged)
  assert.deepEqual(tagged.writes, [createRelease])

  const done = registry({ gitHead: sha, tag: sha, released: true })
  await release(input, done)
  assert.deepEqual(done.writes, [])
  assert.match(done.logs[0], /already published, tagged and released/)
})

test('rejects a conflicting tag or missing release notes before publishing', async () => {
  const api = registry({ tag: original })
  await assert.rejects(release(input, api), /different commit/)
  assert.deepEqual(api.writes, [])
  const missing = registry()
  await assert.rejects(release({ ...input, changelog: '' }, missing), /Missing release notes/)
  assert.deepEqual(missing.writes, [])
})

test('waits for npm to return the published commit and stops after a minute', async () => {
  const slow = registry({ lag: 3 })
  await release(input, slow)
  assert.deepEqual(slow.delays, [1000, 2000, 4000])
  assert.deepEqual(slow.writes, ['publish', createTag, createRelease])

  const missing = registry({ lag: Infinity })
  await assert.rejects(release(input, missing), /verify npm gitHead/)
  assert.equal(missing.delays.reduce((total, delay) => total + delay, 0), 60000)
  assert.deepEqual(missing.writes, ['publish'])
})

test('never tags an unverified publish', async () => {
  const api = registry({ publishHead: original })
  await assert.rejects(release(input, api), /verify npm gitHead/)
  assert.deepEqual(api.writes, ['publish'])
})

test('backfills only the verified 0.1.0 npm commit without publishing', async () => {
  const api = registry({ gitHead: original, dist: { shasum } })
  const backfill = { ...input, backfill: true }
  await release(backfill, { ...api, npmVersion(version) {
    assert.equal(version, '0.1.0')
    return api.npmVersion(version)
  } })
  assert.deepEqual(api.writes, [
    ['git/refs', { ref: 'refs/tags/v0.1.0', sha: original }],
    ['releases', { tag_name: 'v0.1.0', target_commitish: original, name: 'v0.1.0', body: '- First release.', make_latest: 'false' }]
  ])
  const missing = registry()
  await assert.rejects(release(backfill, missing), /Unexpected npm gitHead/)
  assert.deepEqual(missing.writes, [])
  const mismatch = registry({ gitHead: original, dist: { shasum: 'bad' } })
  await assert.rejects(release(backfill, mismatch), /Unexpected npm shasum/)
  assert.deepEqual(mismatch.writes, [])
})

test('a late release of an older version keeps npm and GitHub latest on the newer one', async () => {
  const late = { ...createRelease[1], make_latest: 'false' }
  const api = registry({ latest: '0.2.0' })
  await release(input, api)
  assert.deepEqual(api.writes, [['publish', 'previous'], createTag, ['releases', late]])

  const retry = registry({ gitHead: sha, latest: '0.2.0' })
  await release(input, retry)
  assert.deepEqual(retry.writes, [createTag, ['releases', late]])

  const newer = registry({ latest: '0.1.0' })
  await release(input, newer)
  assert.deepEqual(newer.writes, ['publish', createTag, createRelease])
})

test('requires changesets for source, published files and package runtime changes', () => {
  const pkg = require('../package.json')
  for (const path of ['src/cli.ts', 'dist/cli.js']) assert(needsChangeset(pkg, pkg, [path]))
  for (const field of ['bin', 'engines', 'files', 'dependencies']) {
    assert(needsChangeset(pkg, { ...pkg, [field]: {} }, ['package.json']))
  }
  const tooling = { ...pkg, scripts: { test: 'new test' }, devDependencies: {} }
  assert(!needsChangeset(pkg, tooling, ['README.md', 'test/stack.test.cjs', '.github/workflows/ci.yml', 'package.json']))
})
