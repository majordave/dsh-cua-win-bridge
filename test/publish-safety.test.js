import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import * as icon from '../lib/app-icon.js'
import * as bridge from '../lib/index.js'

test('app name never appears literally in the PowerShell script', () => {
  const name = 'Evil\u2019; Remove-Item C:\\x; \u2018'
  const script = icon.buildPowerShellScript(name)
  assert.equal(script.includes('Remove-Item'), false)
  assert.ok(script.includes(Buffer.from(name, 'utf8').toString('base64')))
})

test('icon lookup requires an exact application name', () => {
  assert.equal(icon.buildPowerShellScript('Notepad').includes('-like'), false)
})

test('installDir accepts a WSL path and produces Windows launch paths', () => {
  const config = bridge.resolveConfig({ installDir: '/mnt/c/Tools/dsh cua' })
  assert.equal(config.args[0], 'C:\\Tools\\dsh cua\\node_modules\\@deepseek-ai\\dsh\\lib\\bin.js')
  assert.equal(config.env.DSH_HOME, 'C:\\Tools\\dsh cua\\.dsh-home')
  assert.equal(config.env.DSH_CUA_CONSENT, 'elicit')
})

test('installation is detected in the parent directory of the plugin', () => {
  const root = mkdtempSync(join(tmpdir(), 'cua-install-'))
  try {
    assert.equal(bridge.detectInstallDir(join(root, 'plugin')), undefined)
    const lib = join(root, 'node_modules', '@deepseek-ai', 'dsh', 'lib')
    mkdirSync(lib, { recursive: true })
    writeFileSync(join(lib, 'bin.js'), '')
    assert.equal(bridge.detectInstallDir(join(root, 'plugin')), root)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
