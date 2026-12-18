import test from 'node:test';
import assert from 'node:assert/strict';

import {
  getDashboardAuth,
  authenticateHeader,
  checkDashboardAuth,
  dashboardUnauthorized
} from '../src/auth.js';

function basicHeader(user, pass) {
  return 'Basic ' + Buffer.from(`${user}:${pass}`).toString('base64');
}

test('getDashboardAuth reads Workers and Node style env names', () => {
  assert.equal(getDashboardAuth({}), null);
  assert.equal(getDashboardAuth({ BT_DASHBOARD_PASSWORD: '' }), null);

  assert.deepEqual(getDashboardAuth({ BT_DASHBOARD_PASSWORD: 'secret' }), {
    user: 'admin',
    password: 'secret'
  });
  assert.deepEqual(getDashboardAuth({ BT_DASHBOARD_PASSWORD: 'secret', BT_DASHBOARD_USER: 'stary' }), {
    user: 'stary',
    password: 'secret'
  });
  // Node style names also work
  assert.deepEqual(getDashboardAuth({ DASHBOARD_PASSWORD: 'nodepass' }), {
    user: 'admin',
    password: 'nodepass'
  });
});

test('authenticateHeader accepts only the configured credentials', () => {
  const config = { user: 'admin', password: 'secret' };
  assert.equal(authenticateHeader(basicHeader('admin', 'secret'), config), true);
  assert.equal(authenticateHeader(basicHeader('admin', 'wrong'), config), false);
  assert.equal(authenticateHeader(basicHeader('other', 'secret'), config), false);
  assert.equal(authenticateHeader('', config), false);
  assert.equal(authenticateHeader(null, config), false);
  assert.equal(authenticateHeader('Bearer abc', config), false);
  assert.equal(authenticateHeader('Basic not-base64!!', config), false);
  // auth disabled -> always true
  assert.equal(authenticateHeader(null, null), true);
  assert.equal(authenticateHeader('garbage', null), true);
});

test('passwords containing a colon are supported', () => {
  const config = { user: 'admin', password: 'a:b:c' };
  assert.equal(authenticateHeader(basicHeader('admin', 'a:b:c'), config), true);
});

test('checkDashboardAuth works with a Web Request', () => {
  const config = { user: 'admin', password: 'secret' };
  const ok = new Request('https://tracker.test/dashboard', {
    headers: { Authorization: basicHeader('admin', 'secret') }
  });
  const bad = new Request('https://tracker.test/dashboard');
  assert.equal(checkDashboardAuth(ok, config), true);
  assert.equal(checkDashboardAuth(bad, config), false);
  assert.equal(checkDashboardAuth(bad, null), true);
});

test('dashboardUnauthorized returns 401 with a Basic challenge', async () => {
  const res = dashboardUnauthorized();
  assert.equal(res.status, 401);
  assert.match(res.headers.get('www-authenticate') || '', /^Basic realm=/);
  assert.match(await res.text(), /Authentication required/);
});
