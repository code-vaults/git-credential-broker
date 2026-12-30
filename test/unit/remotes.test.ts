/** Reading remotes against a real repository with real remotes. */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, describe, it } from 'node:test'

import { listRemotes, remoteRepo } from '../../packages/client/src/commands/remotes.ts'

describe('reading a checkout remote', () => {
  let dir = ''

  before(() => {
    dir = mkdtempSync(join(tmpdir(), 'remotes-'))
    const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, stdio: 'ignore' })
    git('init', '-q')
    git('remote', 'add', 'origin', 'git@github.com:me/git-credential-broker.git')
    git('remote', 'add', 'upstream', 'https://github.com/code-vaults/git-credential-broker.git')
  })

  after(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  it('reads an SSH url and an HTTPS one the same way', () => {
    assert.deepEqual(remoteRepo('origin', dir), {
      owner: 'me',
      repo: 'git-credential-broker',
      host: 'github.com',
    })
    assert.deepEqual(remoteRepo('upstream', dir), {
      owner: 'code-vaults',
      repo: 'git-credential-broker',
      host: 'github.com',
    })
  })

  it('lists the remotes in the order git does', () => {
    assert.deepEqual(listRemotes(dir), ['origin', 'upstream'])
  })
})

describe('what a remote URL is allowed to look like', () => {
  let dir = ''

  before(() => {
    dir = mkdtempSync(join(tmpdir(), 'remotes-forms-'))
    const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, stdio: 'ignore' })
    git('init', '-q')
    git('remote', 'add', 'ported', 'https://git.example.com:8443/me/thing.git')
    git('remote', 'add', 'ssh-ported', 'ssh://git@git.example.com:2222/me/thing.git')
    git('remote', 'add', 'prefixed', 'https://git.example.com/gitlab/group/thing.git')
    git('remote', 'add', 'local', '/srv/git/thing.git')
    git('remote', 'add', 'files', 'file:///srv/git/thing.git')
  })

  after(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  it('does not read a port as an owner, and keeps it in an HTTP(S) host', () => {
    assert.deepEqual(remoteRepo('ported', dir), {
      owner: 'me',
      repo: 'thing',
      host: 'git.example.com:8443',
    })
  })

  it('drops an SSH port, because host SSH config owns the port', () => {
    assert.deepEqual(remoteRepo('ssh-ported', dir), {
      owner: 'me',
      repo: 'thing',
      host: 'git.example.com',
    })
  })

  it('does not read a directory as a host', () => {
    assert.equal(remoteRepo('local', dir), undefined)
    assert.equal(remoteRepo('files', dir), undefined)
    assert.equal(remoteRepo('prefixed', dir), undefined)
  })
})
