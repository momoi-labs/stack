const assert = require('node:assert/strict')
const { randomBytes } = require('node:crypto')
const { appendFileSync, existsSync, readFileSync, renameSync, writeFileSync } = require('node:fs')
const { createServer } = require('node:http')
const { join } = require('node:path')

const { STACK_DIR: dir, STACK_ID: id, STACK_HOME: home, STACK_LOGIN_HELPER } = process.env
const helper = require(STACK_LOGIN_HELPER)
const role = process.argv[2]
assert.equal(dir, join(process.env.XDG_RUNTIME_DIR, 'stack', id))
assert.equal(home, join(dir, 'home'))
if (role !== 'smoke' && role !== 'down') assert(!existsSync(dir + '/ready'))
appendFileSync('called', role + '\n')

function serve() {
  const password = randomBytes(32).toString('hex')
  const session = randomBytes(32).toString('hex')
  writeFileSync(dir + '/password', password, { mode: 0o600 })
  const server = createServer(async (request, response) => {
    if (request.method === 'POST' && request.url === '/login') {
      let body = ''
      for await (const chunk of request) body += chunk
      if (new URLSearchParams(body).get('password') !== password) return response.writeHead(403).end()
      return response.writeHead(303, { 'Set-Cookie': 'session=' + session + '; HttpOnly', Location: '/account' }).end()
    }
    if (request.url === '/account') {
      if (request.headers.cookie !== 'session=' + session) return response.writeHead(401).end()
      appendFileSync('visits', 'account\n')
      return response.end('Signed in')
    }
    response.setHeader('Content-Type', 'text/html')
    response.end('<form method="post" action="/login"><input type="password" name="password"></form>')
  })
  server.listen(0, '127.0.0.1', () => {
    const host = process.argv[3] || '127.0.0.1'
    writeFileSync(dir + '/url.tmp', 'http://' + host + ':' + server.address().port)
    renameSync(dir + '/url.tmp', dir + '/url')
  })
}

async function checkSession() {
  const login = role === 'login'
  const { page, context } = await helper.open(login ? { url: readFileSync(dir + '/url', 'utf8') } : helper.read())
  try {
    if (login) {
      await page.evaluate(password => {
        document.querySelector('input').value = password
        document.forms[0].requestSubmit()
      }, readFileSync(dir + '/password', 'utf8'))
      await page.waitForURL('**/account')
    }
    assert.equal(await page.locator('body').innerText(), 'Signed in')
    if (login) await helper.save(page)
  } finally {
    await context.close()
  }
}

if (role === 'serve') serve()
if (role === 'login' || role === 'smoke') checkSession().catch(() => process.exit(1))
if (role === 'cli') writeFileSync(dir + '/cli.env', 'STACK_CLI_FIRST=["example","list"]\n')
