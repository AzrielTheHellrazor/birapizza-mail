import { execFileSync } from 'node:child_process'
import { mkdtempSync, utimesSync, writeFileSync } from 'node:fs'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { connect, createServer, type Server } from 'node:tls'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { silentLogger } from '../src/lib/logger.js'
import { TlsFiles } from '../src/lib/tls-files.js'

const dir = mkdtempSync(join(tmpdir(), 'tls-files-'))
const keyFile = join(dir, 'key.pem')
const certFile = join(dir, 'cert.pem')

/** Writes a fresh self-signed pair for `cn` and bumps the mtime so the change is seen. */
function issue(cn: string, bump: number) {
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-days',
      '1',
      '-subj',
      `/CN=${cn}`,
      '-keyout',
      keyFile,
      '-out',
      certFile,
    ],
    { stdio: 'ignore' },
  )
  const t = new Date(Date.now() + bump * 1000)
  utimesSync(keyFile, t, t)
  utimesSync(certFile, t, t)
}

/** Common name of the certificate a TLS server presents. */
function peerCn(port: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const s = connect({ port, host: '127.0.0.1', rejectUnauthorized: false }, () => {
      const cn = s.getPeerCertificate().subject.CN
      s.end()
      resolve(Array.isArray(cn) ? (cn[0] ?? '') : (cn ?? ''))
    })
    s.on('error', reject)
  })
}

let server: Server
let port: number

beforeAll(() => issue('one.example.test', 0))
afterAll(() => server?.close())

describe('TlsFiles', () => {
  it('reloads a renewed pair, updates the shared object and notifies listeners', async () => {
    const files = new TlsFiles(keyFile, certFile, silentLogger)
    const material = files.material
    server = createServer({ key: material.key, cert: material.cert }, (s) => s.end())
    files.onChange((m) => server.setSecureContext({ key: m.key, cert: m.cert }))
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
    port = (server.address() as AddressInfo).port
    expect(await peerCn(port)).toBe('one.example.test')

    expect(files.check()).toBe(false)

    const before = material.cert
    let calls = 0
    files.onChange(() => calls++)
    issue('two.example.test', 10)
    expect(files.check()).toBe(true)
    expect(calls).toBe(1)
    expect(files.material).toBe(material)
    expect(material.cert.equals(before)).toBe(false)
    expect(await peerCn(port)).toBe('two.example.test')
  })

  it('keeps the working pair when the new files are broken', () => {
    issue('three.example.test', 20)
    const files = new TlsFiles(keyFile, certFile, silentLogger)
    const good = files.material.cert
    writeFileSync(certFile, 'not a certificate')
    const t = new Date(Date.now() + 30_000)
    utimesSync(certFile, t, t)
    expect(files.check()).toBe(false)
    expect(files.material.cert.equals(good)).toBe(true)
  })
})
