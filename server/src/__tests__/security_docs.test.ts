import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';

// dist/__tests__ -> repository root
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const read = (rel: string) => fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');

describe('SEC-24 security documentation matches the code and its tests', () => {
  it('every test SECURITY.md cites for a guarantee exists', () => {
    const doc = read('SECURITY.md');
    const cited = Array.from(new Set(Array.from(doc.matchAll(/server\/src\/__tests__\/[A-Za-z0-9_]+\.test\.ts/g), (m) => m[0])));
    assert.ok(cited.length >= 10, 'SECURITY.md maps its guarantees to tests');
    for (const rel of cited) {
      assert.ok(fs.existsSync(path.join(REPO_ROOT, rel)), `${rel} is cited in SECURITY.md but does not exist`);
    }
    for (const section of ['Threat model and trust levels', 'Safe remote exposure', 'Where each guarantee is tested']) {
      assert.ok(doc.includes(section), `SECURITY.md has a "${section}" section`);
    }
  });

  it('no document repeats claims the code does not keep', () => {
    const stale: Array<[RegExp, string]> = [
      [/strictly local-first/i, 'remote features (Peer Mesh, devices, agents) exist; describe the trust levels instead'],
      [/0600\s+`?bridge\.key/i, 'file modes are not enforced on Windows'],
      [/unconditionally filter(s|ed)? out Private Mode/i, 'Private Mode filtering is not unconditional'],
      [/--host\s+0\.0\.0\.0/i, 'never recommend a non-loopback bind'],
    ];
    for (const rel of ['SECURITY.md', 'README.md', 'AGENTS.md', 'CONTRIBUTING.md', 'mcp/README.md', 'llms.txt', 'skills/media-hub/SKILL.md']) {
      if (!fs.existsSync(path.join(REPO_ROOT, rel))) continue;
      const text = read(rel);
      for (const [rx, why] of stale) {
        assert.equal(rx.test(text), false, `${rel} matches ${rx}: ${why}`);
      }
    }
  });

  it('every secrets.json key the daemon reads is in the example template', () => {
    const example = JSON.parse(read('config/secrets.example.json'));
    const vaultSrc = read('server/src/vault.ts');
    const readKeys = Array.from(vaultSrc.matchAll(/\bsecrets\.([A-Za-z0-9_]+)/g), (m) => m[1]).filter(
      (k) => k !== 'agent_remote_token' && k !== 'json'
    );
    assert.ok(readKeys.length >= 10, 'found the keys vault.ts reads');
    for (const key of new Set(readKeys)) {
      assert.ok(key in example, `config/secrets.example.json documents ${key}`);
    }
  });
});
