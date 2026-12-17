const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const { readdirSync, readFileSync } = require('node:fs')
const { setTimeout: sleep } = require('node:timers/promises')

function previousVersion({ GITHUB_EVENT_NAME, BEFORE }, git) {
  if (GITHUB_EVENT_NAME === 'workflow_dispatch') return
  let manifest
  if (BEFORE && !/^0+$/.test(BEFORE)) {
    try {
      manifest = git('show', BEFORE + ':package.json')
    } catch {
      console.log(`Cannot read package.json at ${BEFORE}, using HEAD^`)
    }
  }
  return JSON.parse(manifest ?? git('show', 'HEAD^:package.json')).version
}

function releaseNotes(changelog, version) {
  const section = changelog.split(/^## /m).find(entry => entry.startsWith(version + '\n'))
  const notes = section?.slice(version.length).trim()
  assert(notes, `Missing release notes for ${version}`)
  return notes
}

function isOlder(version, latest) {
  const [a, b] = [version, latest].map(value => value.split('.').map(Number))
  const index = a.findIndex((part, i) => part !== b[i])
  return index !== -1 && a[index] < b[index]
}

async function release(
  { version, previousVersion, sha, backfill, dispatch, pending, changelog },
  { npmVersion, publish, github, wait = sleep, log = console.log }
) {
  if (backfill) version = '0.1.0'
  else if (version === previousVersion) return log(`No version change (${version}), skipping release.`)

  assert.match(version, /^\d+\.\d+\.\d+$/)
  const tag = 'v' + version
  const published = await npmVersion(version)
  if (backfill) {
    assert.equal(published?.gitHead, '4e55c48b36b47407e680096ade01f6b7a568b543', 'Unexpected npm gitHead for 0.1.0')
    assert.equal(published.dist?.shasum, 'dd3f0a273ec8975fbbf77187bc769b4e5ec18432', 'Unexpected npm shasum for 0.1.0')
    sha = published.gitHead
  } else if (published) {
    assert(published.gitHead, `Missing npm gitHead for ${version}`)
    if (published.gitHead !== sha) {
      return log(`${version} was already published from another commit (${published.gitHead}), skipping release.`)
    }
  }

  const ref = await github('git/ref/tags/' + tag)
  if (ref) assert.equal(ref.object.sha, sha, `${tag} points to a different commit`)
  const notes = releaseNotes(changelog, version)
  const latest = backfill ? undefined : (await npmVersion('latest'))?.version
  const older = Boolean(latest && isOlder(version, latest))
  if (!published) {
    assert(!(dispatch && pending), `Pending changesets are not in the ${version} changelog, merge the version PR first`)
    await publish(older ? 'previous' : undefined)
    let gitHead
    for (const delay of [0, 1000, 2000, 4000, 8000, 15000, 15000, 15000]) {
      if (delay) await wait(delay)
      gitHead = (await npmVersion(version))?.gitHead
      if (gitHead) break
    }
    assert.equal(gitHead, sha, `Could not verify npm gitHead for ${version}`)
  }
  if (!ref) await github('git/refs', { ref: 'refs/tags/' + tag, sha })
  if (!await github('releases/tags/' + tag)) {
    await github('releases', {
      tag_name: tag, target_commitish: sha, name: tag, body: notes,
      make_latest: backfill || older ? 'false' : 'true'
    })
  } else if (published && ref) {
    log(`${version} is already published, tagged and released.`)
  }
}

async function request(url, options) {
  const response = await fetch(url, options)
  if (response.status === 404 && !options?.body) return null
  if (!response.ok) throw new Error(`${url} returned ${response.status}: ${await response.text()}`)
  return response.json()
}

async function main() {
  const { name, version } = require('../package.json')
  const git = (...args) => execFileSync('git', args, { encoding: 'utf8', stdio: 'pipe' }).trim()
  const sha = git('rev-parse', 'HEAD')
  assert.equal(sha, process.env.GITHUB_SHA)
  await release({
    version,
    previousVersion: previousVersion(process.env, git),
    sha,
    backfill: process.env.BACKFILL === 'true',
    dispatch: process.env.GITHUB_EVENT_NAME === 'workflow_dispatch',
    pending: readdirSync('.changeset').some(file => file.endsWith('.md') && file !== 'README.md'),
    changelog: readFileSync('CHANGELOG.md', 'utf8')
  }, {
    npmVersion: version => request(`https://registry.npmjs.org/${encodeURIComponent(name)}/${version}`),
    publish: tag => execFileSync('npm', ['publish', ...(tag ? ['--tag', tag] : [])], { stdio: 'inherit' }),
    github: (path, data) => request(`https://api.github.com/repos/${process.env.GITHUB_REPOSITORY}/${path}`, {
      method: data ? 'POST' : 'GET',
      headers: { Authorization: 'Bearer ' + process.env.GITHUB_TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify(data)
    })
  })
}

if (require.main === module) main()

module.exports = { previousVersion, release }
