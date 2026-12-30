/** Run: node --test "${CLAUDE_PLUGIN_ROOT}/scripts/deadcode.test.mjs" */
import { strict as assert } from 'node:assert'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, describe, it } from 'node:test'
import { findDead } from './deadcode.mjs'

const temps = []
after(() => temps.forEach(d => rmSync(d, { recursive: true, force: true })))

/** {name: verdict} for a repo with these files. */
function dead(files) {
  const dir = mkdtempSync(join(tmpdir(), 'deadcode-')); temps.push(dir)
  execFileSync('git', ['init', '-q'], { cwd: dir })
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true })
    writeFileSync(join(dir, path), text)
  }
  return Object.fromEntries(findDead(dir).candidates.map(c => [c.name, c.verdict]))
}

describe('findDead', () => {
  it('TypeScript: unused, test-only, and a comment or a doc is not a use', () => {
    assert.deepEqual(dead({
      'src/a.ts': 'export function gone() {}\nexport const probed = 1\nexport const used = 2\n// gone() was nice\n',
      'src/b.ts': "import { used } from './a'\nconsole.log(used)\n",
      'src/a.test.ts': "import { probed } from './a'\n",
      'README.md': 'call gone()\n',
    }), { gone: 'unused', probed: 'test-only' })
  })

  it('Vue: a component used in kebab-case is alive, an unmentioned one is not', () => {
    assert.deepEqual(dead({
      'src/UserCard.vue': '<template><b/></template>\n', 'src/OldCard.vue': '<template><b/></template>\n',
      'src/App.vue': '<template><user-card/></template>\n', 'src/main.js': "import App from './App.vue'\n",
    }), { OldCard: 'file-unreferenced' })
  })

  it('PHP: scopes, accessors and discovered commands are called by convention', () => {
    assert.deepEqual(dead({
      'app/Models/Post.php': '<?php\nclass Post {\n  public function scopeActive($q) {}\n  public function getFullNameAttribute() {}\n  public function scopeOld($q) {}\n  public function dropped() {}\n}\n',
      'app/Console/Commands/SyncAll.php': '<?php\nclass SyncAll {}\n',
      'resources/views/x.blade.php': '{{ Post::active()->first()->full_name }}\n',
    }), { scopeOld: 'unused', dropped: 'unused' })
  })

  it('Python: a decorated function is registered, not dead', () => {
    assert.deepEqual(dead({
      'src/api.py': '@app.get("/x")\ndef route_x():\n    pass\n\n@staticmethod\ndef lost():\n    pass\n',
    }), { lost: 'unused' })
  })

  it('Rust: trait methods are skipped and inline tests count as tests', () => {
    assert.deepEqual(dead({
      'src/lib.rs': 'impl Visitor for V {\n    fn visit_unit(self) {}\n}\nfn helper() {}\nfn lonely() {}\n#[cfg(test)]\nmod tests {\n    fn t() { helper(); }\n}\n',
    }), { helper: 'test-only', lonely: 'unused' })
  })
})
