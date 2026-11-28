const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');

test('logout button is accessible and invokes the session logout path', () => {
  const html = fs.readFileSync(require.resolve('../frontend/index.html'), 'utf8');
  const app = fs.readFileSync(require.resolve('../frontend/js/app.js'), 'utf8');
  assert.match(html, /id="logout-button"[^>]*aria-label="Log out"/);
  assert.match(app, /getElementById\("logout-button"\)\.addEventListener\("click", logout\)/);
  assert.match(app, /localStorage\.removeItem\("token"\);\s*localStorage\.removeItem\("usid"\);/);
  assert.match(app, /try \{ ws\.close\(\); \} catch \(_\) \{\}/);
  assert.match(app, /if \(!await flushMessageHistory\(\)\)/);
});
