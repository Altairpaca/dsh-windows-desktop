import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))

test('engines.dsh covers the tested 0.2/0.3/0.4 window', () => {
  // The original 0.2 window also admits 0.3.0-rc.5 under DSH's
  // includePrerelease rule; the new segment is limited to the verified 0.4.0
  // line. 0.3.0-rc.5 and 0.4.0-alpha.1 were verified through the real Loader.
  assert.equal(pkg.engines.dsh, '>=0.2.2-rc.1 <0.3.0 || >=0.4.0-alpha.1 <0.4.1-0')
})
