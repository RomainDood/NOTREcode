import { assert, describe, it } from '@effect/vitest'
import { localMainMoveOf } from '../src/local-main-guard.ts'

/**
 * Agents land through the queue: a shell command that moves or publishes the repository's local `main` bookmark is
 * refused before `shell.run` spawns it. The reading is textual like the git guard, so `cd`/wrappers/assignments are
 * peeled off and a command that only mentions the words stays allowed.
 */
describe('localMainMoveOf', () => {
  it('recognizes jj commands that move or create the local main bookmark', () => {
    assert.strictEqual(localMainMoveOf('jj bookmark set main -r @'), 'jj bookmark set main -r @')
    assert.strictEqual(localMainMoveOf('jj bookmark set -r @ main'), 'jj bookmark set -r @ main')
    assert.strictEqual(localMainMoveOf('jj bookmark move main --to @'), 'jj bookmark move main --to @')
    assert.strictEqual(localMainMoveOf('jj bookmark create main -r @'), 'jj bookmark create main -r @')
    assert.strictEqual(localMainMoveOf('jj bookmark delete main'), 'jj bookmark delete main')
    assert.strictEqual(localMainMoveOf('jj bookmark s main -r @'), 'jj bookmark s main -r @')
    assert.strictEqual(
      localMainMoveOf('jj --ignore-working-copy bookmark set --allow-backwards main -r main@origin'),
      'jj --ignore-working-copy bookmark set --allow-backwards main -r main@origin',
    )
  })

  it('recognizes rewrites and pushes that would move main', () => {
    assert.strictEqual(localMainMoveOf('jj rebase -s main -d main@origin'), 'jj rebase -s main -d main@origin')
    assert.strictEqual(localMainMoveOf('jj rebase --branch main --onto main@origin'), 'jj rebase --branch main --onto main@origin')
    assert.strictEqual(localMainMoveOf('jj squash --into main'), 'jj squash --into main')
    assert.strictEqual(localMainMoveOf('jj squash -t main'), 'jj squash -t main')
    assert.strictEqual(localMainMoveOf('jj abandon main'), 'jj abandon main')
    assert.strictEqual(localMainMoveOf('jj describe main -m x'), 'jj describe main -m x')
    assert.strictEqual(localMainMoveOf('jj git push --bookmark main'), 'jj git push --bookmark main')
    assert.strictEqual(localMainMoveOf('jj git push -b main'), 'jj git push -b main')
  })

  it('recognizes git commands that move or push refs/heads/main', () => {
    assert.strictEqual(localMainMoveOf('git update-ref refs/heads/main deadbeef'), 'git update-ref refs/heads/main deadbeef')
    assert.strictEqual(localMainMoveOf('git branch -f main HEAD'), 'git branch -f main HEAD')
    assert.strictEqual(localMainMoveOf('git branch -M main'), 'git branch -M main')
    assert.strictEqual(localMainMoveOf('git push origin main'), 'git push origin main')
    assert.strictEqual(localMainMoveOf('git push origin HEAD:refs/heads/main'), 'git push origin HEAD:refs/heads/main')
    assert.strictEqual(localMainMoveOf('git switch -C main'), 'git switch -C main')
  })

  it('reads through wrappers, assignments and command separators', () => {
    assert.strictEqual(localMainMoveOf('cd repo && jj bookmark set main -r @'), 'jj bookmark set main -r @')
    assert.strictEqual(localMainMoveOf('FOO=1 sudo jj bookmark set main -r @'), 'FOO=1 sudo jj bookmark set main -r @')
    assert.strictEqual(localMainMoveOf('/usr/bin/git push origin main'), '/usr/bin/git push origin main')
  })

  it('leaves commands that do not move main alone', () => {
    assert.strictEqual(localMainMoveOf('jj bookmark set feature -r @'), undefined)
    assert.strictEqual(localMainMoveOf('jj bookmark set feature -r main'), undefined)
    assert.strictEqual(localMainMoveOf('jj rebase -d main'), undefined)
    assert.strictEqual(localMainMoveOf('jj new main'), undefined)
    assert.strictEqual(localMainMoveOf('jj log -r main'), undefined)
    assert.strictEqual(localMainMoveOf('jj git push --bookmark thread-1'), undefined)
    assert.strictEqual(localMainMoveOf('git push origin feature'), undefined)
    assert.strictEqual(localMainMoveOf('git branch --list main'), undefined)
    assert.strictEqual(localMainMoveOf('git branch --contains main'), undefined)
    assert.strictEqual(localMainMoveOf('git branch --merged main'), undefined)
    assert.strictEqual(localMainMoveOf('git branch feature main'), undefined)
    assert.strictEqual(localMainMoveOf('jj describe -m main -r @'), undefined)
    assert.strictEqual(localMainMoveOf('echo "jj bookmark set main -r @"'), undefined)
  })
})
