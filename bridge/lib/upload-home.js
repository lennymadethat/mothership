'use strict';
const path = require('path');
const paths = require('./paths');

const SLUG_RE = /^[a-z][a-z0-9-]{0,31}$/;

function resolveUploadHome(agent, opts = {}) {
  const shared = opts.sharedDir || path.join(paths.repoRoot, 'bridge', 'data', 'uploads');
  const slug = typeof agent === 'string' ? agent.trim().toLowerCase() : '';
  if (!slug || !SLUG_RE.test(slug)) return { dir: shared, home: 'shared' };
  const agentRoot = opts.agentRoot || paths.AGENT_ROOT;
  return { dir: path.join(agentRoot, slug, 'uploads'), home: 'agent' };
}

module.exports = { resolveUploadHome };
