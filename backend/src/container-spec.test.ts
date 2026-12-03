import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { defaultSpec, mergeSpec, userSpec, type SpecRules } from './container-spec.ts'
import { minecraft } from './templates/minecraft.ts'

const custom: SpecRules = { locked: [], reservedEnv: () => false, allowedRepositories: ['node', 'ghcr.io/acme/bot'] }
const managed: SpecRules = { locked: minecraft.lockedSpec, reservedEnv: minecraft.reservedEnv, allowedRepositories: [] }

describe('mergeSpec', () => {
  it('accepts allowed images by tag or digest', () => {
    assert.equal(mergeSpec(defaultSpec, { image: 'node:22' }, custom).image, 'node:22')
    const digest = 'ghcr.io/acme/bot@sha256:' + 'a'.repeat(64)
    assert.equal(mergeSpec(defaultSpec, { image: digest }, custom).image, digest)
  })

  it('rejects images outside the allowed repositories', () => {
    for (const image of ['nodejs:22', 'node', 'ghcr.io/acme/bot-evil:1', 'docker.io/library/node:22']) {
      assert.throws(() => mergeSpec(defaultSpec, { image }, custom), /allowed repository/, image)
    }
  })

  it('requires an image unless the template fixes it', () => {
    assert.throws(() => mergeSpec(defaultSpec, {}, custom), /spec.image is required/)
    assert.deepEqual(mergeSpec(defaultSpec, { env: { A: '1' } }, managed).env, { A: '1' })
  })

  it('rejects reserved and platform environment names', () => {
    assert.throws(() => mergeSpec(defaultSpec, { image: 'node:22', env: { AZCLOUD_SQL_HOST: 'x' } }, custom))
    assert.throws(() => mergeSpec(defaultSpec, { env: { EULA: 'FALSE' } }, managed))
    assert.throws(() => mergeSpec(defaultSpec, { env: { RCON_PORT: '1' } }, managed))
    assert.throws(() => mergeSpec(defaultSpec, { image: 'node:22', env: { 'BAD-NAME': 'x' } }, custom))
  })

  it('rejects fields locked by the template', () => {
    assert.throws(() => mergeSpec(defaultSpec, { image: 'node:22' }, managed), /fixed by the template/)
    assert.throws(() => mergeSpec(defaultSpec, { runAsUser: 0 }, custom), /1 to 65535/)
  })

  it('validates the mount path', () => {
    for (const mountPath of ['/', 'data', '/proc', '/sys/fs', '/dev', '/a/../b', '/a//b']) {
      assert.throws(() => mergeSpec(defaultSpec, { image: 'node:22', mountPath }, custom), /mountPath/, mountPath)
    }
    assert.equal(mergeSpec(defaultSpec, { image: 'node:22', mountPath: '/home/runner/_work' }, custom).mountPath, '/home/runner/_work')
  })

  it('stores only the fields a user controls', () => {
    const spec = mergeSpec(defaultSpec, { env: { A: '1' } }, managed)
    assert.deepEqual(userSpec(spec, managed.locked), { env: { A: '1' } })
  })
})
