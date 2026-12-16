/**
 * Regression harness for the three admin roles (16 Dec 2026).
 *
 *   superadmin — everything, including the Factory Reset PIN and Factory Reset.
 *   manager    — shown as "Admin": bank accounts, LINE groups, audits; NOT the
 *                PIN and NOT Factory Reset.
 *   admin      — Admin1, the limited operator.
 *
 * It walks the same steps as the production switch: create the new superadmin
 * login with the server key, move the existing "Admin" login to manager, and
 * check that a session token issued BEFORE the move can no longer reach the PIN
 * or the reset (tokens keep their role for 8 hours).
 *
 * Passwords here are test values only.
 *
 * Run: node admin-roles-harness.mjs
 */

import { build } from 'esbuild';
import { Miniflare } from 'miniflare';
import { mkdtempSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

const ADMIN_KEY = 'test_admin_key';

let pass = 0, fail = 0;
const check = (name, ok, detail = '') => {
  if (ok) { pass++; console.log(`  PASS  ${name}`); }
  else { fail++; console.log(`  FAIL  ${name}${detail ? ' — ' + detail : ''}`); }
};

const outDir = mkdtempSync(join(tmpdir(), 'admin-roles-harness-'));
const bundlePath = join(outDir, 'worker.mjs');
await build({
  entryPoints: ['src/index.ts'],
  bundle: true, format: 'esm', platform: 'neutral',
  mainFields: ['module', 'main'], conditions: ['worker', 'browser'],
  external: ['cloudflare:workers'], outfile: bundlePath,
  banner: {
    js: `{ const __s=function(n){return this.get(this.idFromName(n));};
          Object.defineProperty(Object.prototype,'getByName',
            {value:__s,configurable:true,writable:true,enumerable:false}); }`,
  },
  logLevel: 'error',
});

const mf = new Miniflare({
  modules: true, scriptPath: bundlePath, modulesRoot: outDir,
  compatibilityDate: '2024-09-01', compatibilityFlags: ['nodejs_compat'],
  kvNamespaces: { KV_CACHE: 'ar-c', KV_ORDERS: 'ar-o' },
  durableObjects: { ROCKET_STATE: { className: 'RocketStateDO', useSQLite: true } },
  bindings: {
    ADMIN_API_KEY: ADMIN_KEY, SESSION_SECRET: 'test_session_secret_0123456789',
    LINE_CHANNEL_SECRET: 'test_secret', LINE_CHANNEL_ACCESS_TOKEN: 't',
    ADMIN_USERNAME: 'admin', ENVIRONMENT: 'test',
    // Retired 16 Dec 2026: still set here to prove they no longer get anyone in.
    ADMIN1_API_KEY: 'retired_admin1_key', ADMIN_PASSWORD_1: 'Retired#Admin1Pw', ADMIN1_USERNAME: 'admin1',
  },
});

// Server key call (how the first Super Admin account is created).
const keyRpc = async (functionName, args = []) => {
  const res = await mf.dispatchFetch('http://localhost/api/run', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-admin-key': ADMIN_KEY },
    body: JSON.stringify({ functionName, args }),
  });
  return res.json();
};
// Console call with a session token, as App.jsx sends it.
const sessionRpc = async (session, functionName, args = []) => {
  const res = await mf.dispatchFetch('http://localhost/api/run', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ functionName, args, adminSession: session }),
  });
  return { status: res.status, body: await res.json() };
};
const login = async (user, pass) => {
  const res = await mf.dispatchFetch('http://localhost/api/run', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ functionName: 'adminLogin', args: [user, pass] }),
  });
  return (await res.json())?.data;
};
const refused = (r) => r.status === 403 || r.body?.data?.success === false || /Forbidden/.test(JSON.stringify(r.body));
const allowed = (r) => r.status === 200 && !/Forbidden/.test(JSON.stringify(r.body));

const PW_ADMIN = 'Manager#Test2026';
const PW_SUPER = 'Owner#Test2026x';
const PW_ADMIN1 = 'Operator#Test2026';

console.log('\nADMIN ROLES HARNESS\n');

console.log('[1] Production as it was: "Admin" is the Super Admin');
{
  const r = await keyRpc('adminSetAccount', ['Admin', 'superadmin', PW_ADMIN]);
  check('server key can create a login', r?.data?.success === true, JSON.stringify(r).slice(0, 200));
  await keyRpc('adminSetAccount', ['Admin1', 'admin', PW_ADMIN1]);
}
const oldAdmin = await login('Admin', PW_ADMIN);
check('Admin logs in as superadmin before the switch', oldAdmin?.role === 'superadmin', JSON.stringify(oldAdmin)?.slice(0, 200));
const staleSession = oldAdmin?.session;

console.log('\n[2] Create the new superadmin login');
{
  const r = await keyRpc('adminSetAccount', ['superadmin', 'superadmin', PW_SUPER]);
  check('superadmin login created', r?.data?.success === true, JSON.stringify(r).slice(0, 200));
  check('8 recovery codes come back once', r?.data?.recoveryCodes?.length === 8, String(r?.data?.recoveryCodes?.length));
  check('no forced password change', r?.data?.status?.mustChange === false, JSON.stringify(r?.data?.status));
  const weak = await keyRpc('adminSetAccount', ['weakling', 'admin', 'short']);
  check('weak password refused', weak?.data?.success === false, JSON.stringify(weak).slice(0, 160));
  const badRole = await keyRpc('adminSetAccount', ['someone', 'owner', PW_SUPER]);
  check('unknown role refused', badRole?.data?.success === false, JSON.stringify(badRole).slice(0, 160));
  const badName = await keyRpc('adminSetAccount', ['a b', 'admin', PW_SUPER]);
  check('bad username refused', badName?.data?.success === false, JSON.stringify(badName).slice(0, 160));
}

console.log('\n[3] Move "Admin" to manager (keeps its password)');
{
  const r = await keyRpc('adminSetAccountRole', ['Admin', 'manager']);
  check('role change accepted', r?.data?.success === true && r?.data?.status?.role === 'manager', JSON.stringify(r).slice(0, 200));
  const missing = await keyRpc('adminSetAccountRole', ['nobody', 'manager']);
  check('role change on a missing login refused', missing?.data?.success === false, JSON.stringify(missing).slice(0, 160));
}

console.log('\n[4] A token issued before the move cannot reach the PIN or the reset');
{
  check('stale token: set PIN refused', refused(await sessionRpc(staleSession, 'adminSetDangerPin', ['5839'])));
  check('stale token: PIN status refused', refused(await sessionRpc(staleSession, 'adminGetDangerPinStatus')));
  check('stale token: Factory Reset refused', refused(await sessionRpc(staleSession, 'resetGoogleSheetsDatabase', ['5839'])));
  check('stale token: account set-up refused', refused(await sessionRpc(staleSession, 'adminSetAccount', ['x1x', 'superadmin', PW_SUPER])));
}

console.log('\n[5] Admin (manager) after logging in again');
const mgr = await login('Admin', PW_ADMIN);
check('same password still works', Boolean(mgr?.session), JSON.stringify(mgr)?.slice(0, 200));
check('role is manager', mgr?.role === 'manager', mgr?.role);
{
  const s = mgr?.session;
  check('Admin: storage stats allowed (audit)', allowed(await sessionRpc(s, 'adminStateStats')));
  const bank = await sessionRpc(s, 'adminSetBankDetails', ['กสิกรไทย', '1234567890', 'บจก. ทดสอบ']);
  check('Admin: bank details allowed', !/Forbidden/.test(JSON.stringify(bank.body)), JSON.stringify(bank.body).slice(0, 160));
  check('Admin: set PIN refused', refused(await sessionRpc(s, 'adminSetDangerPin', ['5839'])));
  check('Admin: PIN status refused', refused(await sessionRpc(s, 'adminGetDangerPinStatus')));
  check('Admin: Factory Reset refused', refused(await sessionRpc(s, 'resetGoogleSheetsDatabase', ['5839'])));
  check('Admin: account set-up refused', refused(await sessionRpc(s, 'adminSetAccountRole', ['Admin', 'superadmin'])));
}

console.log('\n[6] Admin1 (limited) is unchanged');
const op = await login('Admin1', PW_ADMIN1);
check('Admin1 role is admin', op?.role === 'admin', op?.role);
{
  const s = op?.session;
  check('Admin1: storage stats refused', refused(await sessionRpc(s, 'adminStateStats')));
  const bank = await sessionRpc(s, 'adminSetBankDetails', ['กสิกรไทย', '1234567890', 'บจก. ทดสอบ']);
  check('Admin1: bank details refused', /Forbidden/.test(JSON.stringify(bank.body)), JSON.stringify(bank.body).slice(0, 160));
  check('Admin1: set PIN refused', refused(await sessionRpc(s, 'adminSetDangerPin', ['5839'])));
  check('Admin1: Factory Reset refused', refused(await sessionRpc(s, 'resetGoogleSheetsDatabase', ['5839'])));
}

console.log('\n[7] Super Admin has everything');
const sup = await login('superadmin', PW_SUPER);
check('superadmin logs in with full scope', sup?.role === 'superadmin' && Boolean(sup?.session) && !sup?.requiresPasswordChange, JSON.stringify(sup)?.slice(0, 200));
{
  const s = sup?.session;
  check('Super Admin: storage stats allowed', allowed(await sessionRpc(s, 'adminStateStats')));
  const setPin = await sessionRpc(s, 'adminSetDangerPin', ['5839']);
  check('Super Admin: set PIN allowed', setPin.body?.data?.success === true, JSON.stringify(setPin.body).slice(0, 160));
  const st = await sessionRpc(s, 'adminGetDangerPinStatus');
  check('Super Admin: PIN status shows configured', st.body?.data?.configured === true, JSON.stringify(st.body).slice(0, 160));
  const self = await sessionRpc(s, 'adminSetAccountRole', ['superadmin', 'manager']);
  check('Super Admin cannot move own login down', self.body?.data?.success === false, JSON.stringify(self.body).slice(0, 160));
  const reset = await sessionRpc(s, 'resetGoogleSheetsDatabase', ['5839']);
  check('Super Admin: Factory Reset with PIN succeeds', reset.body?.data?.success === true, JSON.stringify(reset.body).slice(0, 200));
}

console.log('\n[8] Admin1 is retired');
{
  const keyCall = await mf.dispatchFetch('http://localhost/api/run', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'x-admin-key': 'retired_admin1_key' },
    body: JSON.stringify({ functionName: 'adminStateStats', args: [] }),
  });
  const keyBody = JSON.stringify(await keyCall.json());
  check('old ADMIN1_API_KEY no longer authenticates', keyCall.status === 401 || keyCall.status === 403 || /Unauthorized|Forbidden/.test(keyBody), `${keyCall.status} ${keyBody.slice(0, 120)}`);
  const del = await sessionRpc(mgr?.session, 'adminDeleteAccount', ['Admin1']);
  check('Admin cannot delete a login', refused(del), JSON.stringify(del.body).slice(0, 160));
  const s = (await login('superadmin', PW_SUPER))?.session;
  const self = await sessionRpc(s, 'adminDeleteAccount', ['superadmin']);
  check('Super Admin cannot delete own login', self.body?.data?.success === false, JSON.stringify(self.body).slice(0, 160));
  const ok = await sessionRpc(s, 'adminDeleteAccount', ['Admin1']);
  check('Super Admin deletes Admin1', ok.body?.data?.success === true, JSON.stringify(ok.body).slice(0, 160));
  const again = await sessionRpc(s, 'adminDeleteAccount', ['Admin1']);
  check('deleting a missing login is refused', again.body?.data?.success === false, JSON.stringify(again.body).slice(0, 160));
  const gone = await login('Admin1', PW_ADMIN1);
  check('Admin1 can no longer log in', !gone?.session, JSON.stringify(gone)?.slice(0, 160));
  const envPw = await login('admin1', 'Retired#Admin1Pw');
  check('old ADMIN_PASSWORD_1 does not recreate Admin1', !envPw?.session, JSON.stringify(envPw)?.slice(0, 160));
  const envKey = await login('admin1', 'retired_admin1_key');
  check('old ADMIN1_API_KEY does not log in', !envKey?.session, JSON.stringify(envKey)?.slice(0, 160));
}

console.log('\n[9] Logins survive the Factory Reset');
{
  const again = await login('superadmin', PW_SUPER);
  check('superadmin still logs in', again?.role === 'superadmin', JSON.stringify(again)?.slice(0, 160));
  const m = await login('Admin', PW_ADMIN);
  check('Admin still logs in as manager', m?.role === 'manager', JSON.stringify(m)?.slice(0, 160));
}

await mf.dispose();
console.log(`\nRESULT\n  ${pass} passed, ${fail} failed\n`);
process.exit(fail ? 1 : 0);
