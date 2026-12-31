import { assert, test } from 'orca/testing'
import {
  buildGitCommandSpec,
  detectWslTarget,
  isValidWslDistroName,
  parseWslUncPath
} from './wsl-git.ts'

test('isValidWslDistroName accepts safe distro names and rejects injection payloads', () => {
  assert.equal(isValidWslDistroName('Ubuntu'), true)
  assert.equal(isValidWslDistroName('Ubuntu-24.04'), true)
  assert.equal(isValidWslDistroName('Debian_12'), true)
  assert.equal(isValidWslDistroName('openSUSE-Leap-15.5'), true)
  assert.equal(isValidWslDistroName('Arch.Linux'), true)

  assert.equal(isValidWslDistroName(''), false)
  assert.equal(isValidWslDistroName('.'), false)
  assert.equal(isValidWslDistroName('..'), false)
  assert.equal(isValidWslDistroName('-e'), false)
  assert.equal(isValidWslDistroName('--exec'), false)
  assert.equal(isValidWslDistroName('Ubuntu 24.04'), false)
  assert.equal(isValidWslDistroName('Ubuntu; rm -rf /'), false)
  assert.equal(isValidWslDistroName('Ubuntu&&whoami'), false)
  assert.equal(isValidWslDistroName('Ubuntu$(id)'), false)
  assert.equal(isValidWslDistroName('Ubuntu/sub'), false)
  assert.equal(isValidWslDistroName('Ubuntu\\sub'), false)
  assert.equal(isValidWslDistroName('Ubuntu\n--exec'), false)
  assert.equal(isValidWslDistroName('Ubuntu\0evil'), false)
  assert.equal(isValidWslDistroName('a'.repeat(129)), false)
})

test('parseWslUncPath handles wsl.localhost, wsl$, forward-slash, case-insensitive, and root paths', () => {
  assert.deepEqual(parseWslUncPath('\\\\wsl.localhost\\Ubuntu-24.04\\home\\dev\\repo'), {
    distro: 'Ubuntu-24.04',
    linuxPath: '/home/dev/repo'
  })
  assert.deepEqual(parseWslUncPath('\\\\wsl$\\Debian\\srv\\app\\'), {
    distro: 'Debian',
    linuxPath: '/srv/app'
  })
  assert.deepEqual(parseWslUncPath('\\\\WSL.LOCALHOST\\Ubuntu\\home\\dev\\my project'), {
    distro: 'Ubuntu',
    linuxPath: '/home/dev/my project'
  })
  assert.deepEqual(parseWslUncPath('//wsl.localhost/Ubuntu-22.04/home/dev/worktree'), {
    distro: 'Ubuntu-22.04',
    linuxPath: '/home/dev/worktree'
  })
  assert.deepEqual(parseWslUncPath('//wsl$/Arch/opt/code/'), {
    distro: 'Arch',
    linuxPath: '/opt/code'
  })
  assert.deepEqual(parseWslUncPath('\\\\wsl.localhost\\Ubuntu'), {
    distro: 'Ubuntu',
    linuxPath: '/'
  })
  assert.deepEqual(parseWslUncPath('//wsl$/Ubuntu/'), {
    distro: 'Ubuntu',
    linuxPath: '/'
  })

  // Non-WSL paths and invalid distro names must return null.
  assert.equal(parseWslUncPath('\\\\fileserver\\share\\repo'), null)
  assert.equal(parseWslUncPath('C:\\Users\\dev\\repo'), null)
  assert.equal(parseWslUncPath('/home/dev/repo'), null)
  assert.equal(parseWslUncPath('\\\\wsl.localhost\\Bad Distro\\home\\dev'), null)
  assert.equal(parseWslUncPath('\\\\wsl.localhost\\Ubuntu;id\\home\\dev'), null)
  assert.equal(parseWslUncPath('\\\\wsl.localhost\\..\\etc'), null)
  assert.equal(parseWslUncPath('\\\\wsl.localhost\\Ubuntu\\home\\dev\0evil'), null)
})

test('detectWslTarget detects UNC paths, explicit wslDistro Linux paths, and Windows drive mounts', () => {
  assert.deepEqual(detectWslTarget('\\\\wsl.localhost\\Ubuntu-24.04\\home\\dev\\proj'), {
    isWsl: true,
    distro: 'Ubuntu-24.04',
    linuxPath: '/home/dev/proj',
    originalPath: '\\\\wsl.localhost\\Ubuntu-24.04\\home\\dev\\proj'
  })

  assert.deepEqual(detectWslTarget('/home/dev/proj/', 'Ubuntu-22.04'), {
    isWsl: true,
    distro: 'Ubuntu-22.04',
    linuxPath: '/home/dev/proj',
    originalPath: '/home/dev/proj/'
  })

  assert.deepEqual(detectWslTarget('C:\\Users\\dev\\proj', 'Debian'), {
    isWsl: true,
    distro: 'Debian',
    linuxPath: '/mnt/c/Users/dev/proj',
    originalPath: 'C:\\Users\\dev\\proj'
  })

  assert.deepEqual(detectWslTarget('D:\\', 'Debian'), {
    isWsl: true,
    distro: 'Debian',
    linuxPath: '/mnt/d',
    originalPath: 'D:\\'
  })

  // Invalid wslDistro metadata is strictly rejected.
  assert.deepEqual(detectWslTarget('/home/dev/proj', 'Ubuntu; whoami'), {
    isWsl: false,
    distro: null,
    linuxPath: null,
    originalPath: '/home/dev/proj'
  })

  // Non-WSL network UNC share is never treated as WSL even when wslDistro is supplied.
  assert.deepEqual(detectWslTarget('\\\\fileserver\\share\\repo', 'Ubuntu'), {
    isWsl: false,
    distro: null,
    linuxPath: null,
    originalPath: '\\\\fileserver\\share\\repo'
  })

  // Native paths without wslDistro stay non-WSL.
  assert.deepEqual(detectWslTarget('C:\\Users\\dev\\repo', null), {
    isWsl: false,
    distro: null,
    linuxPath: null,
    originalPath: 'C:\\Users\\dev\\repo'
  })
  assert.deepEqual(detectWslTarget('/Users/dev/repo'), {
    isWsl: false,
    distro: null,
    linuxPath: null,
    originalPath: '/Users/dev/repo'
  })
})

test('buildGitCommandSpec routes Windows WSL targets through wsl.exe with shell-free argv', () => {
  const inputArgs = ['status', '--porcelain', '--branch']
  const uncSpec = buildGitCommandSpec(
    '\\\\wsl.localhost\\Ubuntu-24.04\\home\\dev\\workspace',
    inputArgs,
    { platform: 'win32' }
  )
  assert.deepEqual(uncSpec, {
    bin: 'wsl.exe',
    args: [
      '-d',
      'Ubuntu-24.04',
      '--',
      'git',
      '-C',
      '/home/dev/workspace',
      'status',
      '--porcelain',
      '--branch'
    ],
    isWsl: true,
    distro: 'Ubuntu-24.04'
  })
  assert.equal(uncSpec.cwd, undefined)
  assert.deepEqual(inputArgs, ['status', '--porcelain', '--branch'])

  // Explicit wslDistro metadata + Linux path on Windows routes through wsl.exe.
  const metaSpec = buildGitCommandSpec('/home/dev/repo', ['rev-list', '--count', 'main..HEAD'], {
    wslDistro: 'Debian',
    platform: 'win32'
  })
  assert.deepEqual(metaSpec, {
    bin: 'wsl.exe',
    args: ['-d', 'Debian', '--', 'git', '-C', '/home/dev/repo', 'rev-list', '--count', 'main..HEAD'],
    isWsl: true,
    distro: 'Debian'
  })

  // Native Windows path without WSL stays on host git with cwd.
  const winNativeSpec = buildGitCommandSpec('C:\\work\\repo', ['status', '--porcelain'], {
    platform: 'win32'
  })
  assert.deepEqual(winNativeSpec, {
    bin: 'git',
    args: ['status', '--porcelain'],
    cwd: 'C:\\work\\repo',
    isWsl: false,
    distro: null
  })

  // Non-Windows hosts never emit wsl.exe.
  const linuxSpec = buildGitCommandSpec('/home/dev/repo', ['status'], {
    wslDistro: 'Ubuntu-24.04',
    platform: 'linux'
  })
  assert.deepEqual(linuxSpec, {
    bin: 'git',
    args: ['status'],
    cwd: '/home/dev/repo',
    isWsl: false,
    distro: null
  })

  // Malicious distro name never produces a wsl.exe command.
  const unsafeSpec = buildGitCommandSpec('/home/dev/repo', ['status'], {
    wslDistro: 'Ubuntu; rm -rf /',
    platform: 'win32'
  })
  assert.equal(unsafeSpec.bin, 'git')
  assert.equal(unsafeSpec.isWsl, false)
  assert.equal(unsafeSpec.distro, null)
})
