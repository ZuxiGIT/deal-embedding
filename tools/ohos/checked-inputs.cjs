'use strict';
// Fixed declarations a capability-free supplied `experience` compile requires.
// These are identities only: the bytes are always read from the canonical
// repository/dependency source and staged, never copied into this module.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const FORMAT = 'embedding-ohos-checked-inputs-v1';
const APPLICATION = Object.freeze({
  module: 'experience', source: 'experience.deal', view: 'experience.dealui',
});
// Frozen Android ExperienceCompiler.kt writes these exact declaration files
// into the project. Capability contracts are deliberately absent here.
const EXTERNALS = Object.freeze([
  Object.freeze({ specifier: 'embedding/graphics', file: 'graphics.d.deal',
    dependency: 'embedding', source: 'api/graphics.d.deal' }),
  Object.freeze({ specifier: 'embedding/day', file: 'day.d.deal',
    dependency: 'embedding', source: 'api/day.d.deal' }),
  Object.freeze({ specifier: 'embedding/probe', file: 'probe.d.deal',
    dependency: 'embedding', source: 'api/probe.d.deal' }),
  Object.freeze({ specifier: 'embedding/session', file: 'session.d.deal',
    dependency: 'embedding', source: 'core/host/session.d.deal' }),
  Object.freeze({ specifier: 'host/storage', file: 'storage.d.deal',
    dependency: 'ui', source: 'ui/host/storage.d.deal' }),
]);
// Fixed implementation supplied to checked compilation. The composer imports
// this identity even when no provider is granted, so it is staged from its
// canonical source with the same provenance as the declaration closure.
const IMPLEMENTATIONS = Object.freeze([
  Object.freeze({ identity: 'embedding.policy', file: 'embedding/policy.deal',
    dependency: 'embedding', source: 'core/embedding-policy.deal' }),
]);

function sha256(bytes) {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

// Stage exact canonical bytes. `roots` maps the two dependency names used by
// the inventory (`embedding`, `ui`) to their admitted checkout roots.
function stage(target, roots) {
  const externals = {};
  for (const item of EXTERNALS) {
    const source = path.join(roots[item.dependency], item.source);
    const bytes = fs.readFileSync(source);
    const relative = 'checked-inputs/' + item.file;
    const staged = path.join(target, relative);
    fs.mkdirSync(path.dirname(staged), { recursive: true });
    fs.writeFileSync(staged, bytes);
    externals[item.specifier] = {
      path: relative, file: item.file, source, sha256: sha256(bytes),
    };
  }
  const implementations = {};
  for (const item of IMPLEMENTATIONS) {
    const source = path.join(roots[item.dependency], item.source);
    const bytes = fs.readFileSync(source);
    const relative = 'checked-inputs/' + item.file;
    const staged = path.join(target, relative);
    fs.mkdirSync(path.dirname(staged), { recursive: true });
    fs.writeFileSync(staged, bytes);
    implementations[item.identity] = {
      path: relative, file: item.file, source, sha256: sha256(bytes),
    };
  }
  return { format: FORMAT, application: { ...APPLICATION }, externals, implementations };
}

module.exports = { FORMAT, APPLICATION, EXTERNALS, IMPLEMENTATIONS, sha256, stage };
