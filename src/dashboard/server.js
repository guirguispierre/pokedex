const express = require('express');
const path = require('path');
const crypto = require('crypto');
const rateLimit = require('express-rate-limit');
const firestore = require('../services/firestore');
const { isFilled } = require('../config/featureGates');
const { serializeIssue, publicRecipePage, queryLimit } = require('./data');

function apiAuth(env) {
  const expected = isFilled(env.DASHBOARD_API_KEY) ? Buffer.from(env.DASHBOARD_API_KEY) : null;
  const production = env.NODE_ENV === 'production' || Boolean(env.DYNO);
  return (req, res, next) => {
    res.set('Cache-Control', 'no-store');
    if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.ip)) {
      return res.status(403).json({ error: 'The issue dashboard is local only.' });
    }
    if (!expected) {
      if (production) return res.status(403).json({ error: 'Issue access requires a configured dashboard key.' });
      if (req.get('Forwarded') || req.get('X-Forwarded-For') || req.get('X-Forwarded-Host')) {
        return res.status(403).json({ error: 'Forwarded requests require a dashboard key.' });
      }
      return next();
    }
    const provided = Buffer.from(req.get('X-API-Key') || '');
    if (provided.length !== expected.length || !crypto.timingSafeEqual(provided, expected)) {
      return res.status(401).json({ error: 'Invalid or missing API key.' });
    }
    next();
  };
}

function requireStorage(req, res, next) {
  if (!firestore.isEnabled()) return res.status(503).json({ error: 'Dashboard data is unavailable.' });
  next();
}

function createDashboard(env) {
  const app = express();
  app.disable('x-powered-by');
  app.use((_req, res, next) => {
    res.set({
      'Content-Security-Policy': "base-uri 'none'; frame-ancestors 'none'; form-action 'none'; object-src 'none'; connect-src 'self'; img-src 'self' data:",
      'Referrer-Policy': 'no-referrer',
      'X-Content-Type-Options': 'nosniff',
    });
    next();
  });
  app.use(rateLimit({
    // Count the connecting peer, never the contents of forwarding headers.
    keyGenerator: req => req.socket.remoteAddress,
    windowMs: 60_000,
    max: 60,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Rate limit exceeded. Try again later.' },
  }));

  // Serve static frontend
  app.use(express.static(path.join(__dirname, 'public')));

  app.get('/api/recipes', requireStorage, async (req, res) => {
    try {
      const { tag, source, search, limit } = req.query;
      if ([tag, source, search].some(Array.isArray)) {
        return res.status(400).json({ error: 'Specify each recipe filter only once' });
      }
      // Filters apply to the most-shared recipes within the requested limit.
      const approved = await firestore.getApprovedRecipes(queryLimit(limit, 200));
      res.json(publicRecipePage(approved, { tag, source, search }));
    } catch (err) {
      console.error('Recipes API error:', err);
      res.status(500).json({ error: 'Failed to fetch recipes' });
    }
  });

  // Apply auth to all remaining API routes (rate limiting is global)
  app.use('/api', apiAuth(env), requireStorage);

  app.get('/api/issues', async (req, res) => {
    try {
      const { status, priority, category, limit: limitParam } = req.query;
      if ([status, priority, category].some(Array.isArray)) {
        return res.status(400).json({ error: 'Specify each issue filter only once' });
      }
      let issues = await firestore.getAllIssues(queryLimit(limitParam, 100));

      if (status) issues = issues.filter(i => i.status === status);
      if (priority) issues = issues.filter(i => i.priority === priority);
      if (category) issues = issues.filter(i => i.category === category);

      res.json({ issues: issues.map(serializeIssue), total: issues.length });
    } catch (err) {
      console.error('Dashboard API error:', err);
      res.status(500).json({ error: 'Failed to fetch issues' });
    }
  });

  // API: Get stats
  app.get('/api/stats', async (req, res) => {
    try {
      const counts = await firestore.getIssueCounts();
      res.json(counts);
    } catch (err) {
      res.status(500).json({ error: 'Failed to fetch stats' });
    }
  });

  // API: Get single issue
  app.get('/api/issues/:id', async (req, res) => {
    try {
      const id = req.params.id;
      if (!id || id.length > 128 || !/^[a-zA-Z0-9_-]+$/.test(id)) {
        return res.status(400).json({ error: 'Invalid issue ID format' });
      }

      const issue = await firestore.getIssueById(id);
      if (!issue) return res.status(404).json({ error: 'Issue not found' });

      res.json(serializeIssue(issue));
    } catch (err) {
      res.status(500).json({ error: 'Failed to fetch issue' });
    }
  });

  app.use('/api', (req, res) => res.status(404).json({ error: 'Unknown API route' }));

  // Catch-all: serve frontend for SPA routing
  app.use((req, res) => {
    const reqPath = req.path;
    // Serve recipes page for /recipes route
    if (reqPath === '/recipes' || reqPath === '/recipes/') {
      return res.sendFile(path.join(__dirname, 'public', 'recipes.html'));
    }
    res.sendFile(path.join(__dirname, 'public', 'index.html'));
  });
  return app;
}

function startDashboard(env = process.env) {
  if (env.DYNO && !env.DASHBOARD_PORT) return null;
  const port = Number(env.DASHBOARD_PORT || 3000);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    console.warn('[dashboard] invalid DASHBOARD_PORT; dashboard disabled.');
    return null;
  }
  const app = createDashboard(env);
  const server = app.listen(port, '127.0.0.1', (err) => {
    if (err) return;
    console.log(`Dashboard running at http://127.0.0.1:${server.address().port}`);
  });
  server.on('error', () => console.warn('[dashboard] unable to listen; dashboard disabled.'));
  return server;
}

module.exports = { startDashboard };
