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
  // Nothing leaves the machine. LINE answers the way it answers the fake
  // token these tests carry (401); any other host is refused.
  outboundService: (req) => /^https:\/\/api(-data)?\.line\.me\//.test(req.url)
    ? new Response('{"message":"Authentication failed (offline test stub)."}', { status: 401, headers: { 'content-type': 'application/json' } })
    : new Response('offline test', { status: 503 }),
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
const refused = (r) => r.status === 401 || r.status === 403 || r.body?.data?.success === false || /Forbidden/.test(JSON.stringify(r.body));
const allowed = (r) => r.status === 200 && !/Forbidden/.test(JSON.stringify(r.body));

const PW_ADMIN = 'Manager#Test2026';
const PW_SUPER = 'Owner#Test2026x';
const PW_ADMIN1 = 'Operator#Test2026';

await build({ entryPoints: ['src/auth.ts'], bundle: true, format: 'esm', platform: 'neutral', outfile: join(outDir, 'auth.mjs'), logLevel: 'error' });
const ns = await mf.getDurableObjectNamespace('ROCKET_STATE');
const stub = ns.get(ns.idFromName('rocket-global-state'));
const credOf = async (name) => JSON.parse((await stub.multi([`ADMIN_CRED_${name.toLowerCase()}`]))[0] || 'null');
// Session call with the auth store reported down (test environment only).
const downRpc = async (session, functionName, args = []) => {
  const res = await mf.dispatchFetch('http://localhost/api/run', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-test-auth-store-down': '1' },
    body: JSON.stringify({ functionName, args, adminSession: session }),
  });
  return { status: res.status, body: await res.json() };
};

console.log('\nADMIN ROLES HARNESS\n');

console.log('[1] Production as it was: "Admin" is the Super Admin');
{
  const r = await keyRpc('adminSetAccount', ['Admin', 'superadmin', PW_ADMIN]);
  check('server key can create a login', r?.data?.success === true, JSON.stringify(r).slice(0, 200));
  const limited = await keyRpc('adminSetAccount', ['Admin2', 'admin', PW_ADMIN1]);
  check('a new limited (admin) login can no longer be created', limited?.data?.success === false, JSON.stringify(limited).slice(0, 160));
  // A legacy Admin1 as production may hold it: limited role, no session generation.
  await keyRpc('adminSetAccount', ['Admin1', 'manager', PW_ADMIN1]);
  const legacy = await credOf('Admin1');
  delete legacy.gen;
  await stub.writeMany([['ADMIN_CRED_admin1', JSON.stringify({ ...legacy, role: 'admin' })]]);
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

console.log('\n[4] A token issued before the move stops working at once');
{
  const any = await sessionRpc(staleSession, 'adminStateStats');
  check('stale token: refused with 401 even for an Admin-level action', any.status === 401 && /SessionRevoked/.test(JSON.stringify(any.body)), `${any.status} ${JSON.stringify(any.body).slice(0, 120)}`);
  const dash = await sessionRpc(staleSession, 'getDashboardData');
  check('stale token: dashboard (private read) refused with 401', dash.status === 401, String(dash.status));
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

console.log('\n[6] The stored legacy Admin1 (limited role) gets nothing, even before it is retired');
{
  const op = await login('Admin1', PW_ADMIN1);
  check('legacy Admin1 cannot sign in with its password', !op?.session, JSON.stringify(op)?.slice(0, 160));
  // A token it was issued before the deploy (no generation, limited role).
  const { issueSessionToken } = await import(join(outDir, 'auth.mjs'));
  const oldTok = await issueSessionToken('Admin1', 'admin', 'test_session_secret_0123456789');
  for (const [fn, args] of [['getDashboardData', []], ['adminSetPlayerBalance', ['PL000001', 100]], ['adminReservePayout', ['PL000001', 100, 'req_x', true]], ['adminCompletePayout', ['TX1']]]) {
    const r = await sessionRpc(oldTok, fn, args);
    check(`  pre-deploy Admin1 token refused: ${fn}`, r.status === 401, `${r.status} ${JSON.stringify(r.body).slice(0, 100)}`);
  }
  const rec = await mf.dispatchFetch('http://localhost/api/run', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ functionName: 'adminResetPasswordWithRecoveryCode', args: ['Admin1', 'AAAAA-BBBBB', 'New#Admin1Pw99'] }),
  });
  check('  legacy Admin1 cannot use the recovery path', (await rec.json())?.data?.success !== true);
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
  const down = await downRpc(s, 'adminDeleteAccount', ['Admin1']);
  check('with the auth store down, retirement is refused (503, retryable), not reported done', down.status === 503 && down.body?.retryable === true, `${down.status} ${JSON.stringify(down.body).slice(0, 120)}`);
  check('  and the login is untouched', !(await credOf('Admin1'))?.retiredAt);
  const ok = await sessionRpc(s, 'adminDeleteAccount', ['Admin1']);
  check('Super Admin retires Admin1', ok.body?.data?.success === true && ok.body?.data?.alreadyRetired === false, JSON.stringify(ok.body).slice(0, 160));
  const marker = await credOf('Admin1');
  check('  a retirement marker stays, with no password or codes', !!marker?.retiredAt && marker.hash === '' && marker.recoveryCodes.length === 0, JSON.stringify(marker)?.slice(0, 160));
  const again = await sessionRpc(s, 'adminDeleteAccount', ['Admin1']);
  check('retiring it again is harmless (repeatable deploy step)', again.body?.data?.success === true && again.body?.data?.alreadyRetired === true, JSON.stringify(again.body).slice(0, 160));
  const never = await sessionRpc(s, 'adminDeleteAccount', ['nobody']);
  check('retiring a login that never existed is refused', never.body?.data?.success === false, JSON.stringify(never.body).slice(0, 160));
  const gone = await login('Admin1', PW_ADMIN1);
  check('Admin1 can no longer log in', !gone?.session, JSON.stringify(gone)?.slice(0, 160));
  const envPw = await login('admin1', 'Retired#Admin1Pw');
  check('old ADMIN_PASSWORD_1 does not recreate Admin1', !envPw?.session, JSON.stringify(envPw)?.slice(0, 160));
  const envKey = await login('admin1', 'retired_admin1_key');
  check('old ADMIN1_API_KEY does not log in', !envKey?.session, JSON.stringify(envKey)?.slice(0, 160));
}

console.log('\n[8b] Retire, downgrade and re-create a synthetic Admin: old sessions stop at once');
{
  const s = (await login('superadmin', PW_SUPER))?.session;
  await sessionRpc(s, 'adminSetAccount', ['teamlead', 'manager', 'Teamlead#Pw2026']);
  const t1 = (await login('teamlead', 'Teamlead#Pw2026'))?.session;
  check('synthetic Admin can read the dashboard', (await sessionRpc(t1, 'adminStateStats')).status === 200);
  // Role change ends the session.
  await sessionRpc(s, 'adminSetAccountRole', ['teamlead', 'superadmin']);
  check('  after a role change the old session gets 401', (await sessionRpc(t1, 'adminStateStats')).status === 401);
  await sessionRpc(s, 'adminSetAccountRole', ['teamlead', 'manager']);
  const t2 = (await login('teamlead', 'Teamlead#Pw2026'))?.session;
  check('  signing in again works', (await sessionRpc(t2, 'adminStateStats')).status === 200);
  // Retirement ends it, money actions included.
  await sessionRpc(s, 'adminDeleteAccount', ['teamlead']);
  for (const fn of ['getDashboardData', 'adminStateStats', 'adminSetBankDetails']) {
    check(`  after retirement the session gets 401: ${fn}`, (await sessionRpc(t2, fn, fn === 'adminSetBankDetails' ? ['กสิกรไทย', '1234567890', 'x'] : [])).status === 401);
  }
  check('  the retired login cannot sign in', !(await login('teamlead', 'Teamlead#Pw2026'))?.session);
  // Re-created under the same name: the old session still does not come back.
  await sessionRpc(s, 'adminSetAccount', ['teamlead', 'manager', 'Teamlead#Pw2027']);
  check('  re-created under the same name, the old session stays refused', (await sessionRpc(t2, 'adminStateStats')).status === 401);
  const t3 = (await login('teamlead', 'Teamlead#Pw2027'))?.session;
  check('  the new login works', (await sessionRpc(t3, 'adminStateStats')).status === 200);
  // Password change ends other sessions; the one returned by the change works.
  const ch = await sessionRpc(t3, 'adminChangePassword', ['Teamlead#Pw2027', 'Teamlead#Pw2028']);
  check('  after a password change the earlier session gets 401', (await sessionRpc(t3, 'adminStateStats')).status === 401);
  check('  and the session from the change works', (await sessionRpc(ch.body?.data?.session, 'adminStateStats')).status === 200, JSON.stringify(ch.body).slice(0, 120));
  // Store unavailable: a session is refused with a retryable 503, not let through.
  const d = await downRpc(ch.body?.data?.session, 'adminStateStats');
  check('  with the auth store down a session is refused (503), not trusted', d.status === 503, String(d.status));
}

console.log('\n[8c] In-flight writes after retirement (Codex Round 14 exit test)');
{
  const s = (await login('superadmin', PW_SUPER))?.session;
  // A player with a balance.
  const P = { shortId: 'PL0000F1', lineUserId: 'Uffff00000000000000000000000000f1', displayName: 'Flight', balance: 5000, registeredAt: 1, updatedAt: 1 };
  // The account a console row shows; a signed-in console sends it with every
  // player edit (Codex audit Round 47, R46-04).
  const SHOWN = { accountId: '', registeredAt: 1 };
  await stub.writeMany([
    [`USER_${P.lineUserId}`, JSON.stringify(P)], [`USER_${P.shortId}`, JSON.stringify(P)],
    [`RAW_LINE_${P.shortId}`, P.lineUserId], ['PLAYERS_LIST', JSON.stringify([P])],
  ]);
  const balanceOf = async () => JSON.parse((await stub.multi([`USER_${P.lineUserId}`]))[0] || '{}').balance;
  const bankOf = async () => (await stub.multi(['PAYMENT_BANK_DETAILS']))[0];
  const paused = (session, functionName, args, header) => mf.dispatchFetch('http://localhost/api/run', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...header },
    body: JSON.stringify({ functionName, args, adminSession: session }),
  }).then(async (r) => ({ status: r.status, body: await r.json() }));

  await sessionRpc(s, 'adminSetAccount', ['flightops', 'manager', 'Flightops#Pw2026']);
  const f = (await login('flightops', 'Flightops#Pw2026'))?.session;

  // 1. A balance edit and a receiving-account change pass their session check,
  //    then the login is retired before they write.
  const bankBefore = await bankOf();
  const balWrite = paused(f, 'adminSetPlayerBalance', [P.shortId, 9999, '', 5000, SHOWN], { 'x-test-pause-ms': '600' });
  const bankWrite = paused(f, 'adminSetBankDetails', ['กสิกรไทย', '9999999999', 'ผิดบัญชี'], { 'x-test-pause-ms': '600' });
  await new Promise((r) => setTimeout(r, 150));
  const ret = await sessionRpc(s, 'adminDeleteAccount', ['flightops']);
  check('retirement lands while both writes are in flight', ret.body?.data?.success === true, JSON.stringify(ret.body).slice(0, 120));
  const [b1, b2] = await Promise.all([balWrite, bankWrite]);
  check('  the in-flight balance edit is refused (401)', b1.status === 401, `${b1.status} ${JSON.stringify(b1.body).slice(0, 140)}`);
  check('  and the balance did not change', (await balanceOf()) === 5000, String(await balanceOf()));
  check('  the in-flight receiving-account change is refused (401)', b2.status === 401, `${b2.status} ${JSON.stringify(b2.body).slice(0, 140)}`);
  check('  and the receiving account did not change', (await bankOf()) === bankBefore);
  check('  the retirement marker remains and the old session stays invalid',
    !!(await credOf('flightops'))?.retiredAt && (await sessionRpc(f, 'adminStateStats')).status === 401);

  // 2. A role change (by a Super Admin) reads the login, then the login is
  //    retired, then the role change tries to write its earlier snapshot.
  await sessionRpc(s, 'adminSetAccount', ['flightops2', 'manager', 'Flightops2#Pw2026']);
  const roleWrite = paused(s, 'adminSetAccountRole', ['flightops2', 'superadmin'], { 'x-test-pause-write-ms': '600' });
  await new Promise((r) => setTimeout(r, 150));
  const ret2 = await keyRpc('adminDeleteAccount', ['flightops2']);
  const rw = await roleWrite;
  check('a delayed role change after retirement is refused, not saved', rw.body?.data?.success === false, JSON.stringify(rw.body).slice(0, 160));
  const m2 = await credOf('flightops2');
  check('  the retirement marker remains (not overwritten by the old snapshot)', ret2?.data?.success === true && !!m2?.retiredAt && m2.role === 'manager', JSON.stringify(m2)?.slice(0, 120));

  // 3. The login's own password change reads the login, then it is retired.
  await sessionRpc(s, 'adminSetAccount', ['flightops3', 'manager', 'Flightops3#Pw2026']);
  const f3 = (await login('flightops3', 'Flightops3#Pw2026'))?.session;
  const pwWrite = paused(f3, 'adminChangePassword', ['Flightops3#Pw2026', 'Flightops3#Pw2027'], { 'x-test-pause-write-ms': '600' });
  await new Promise((r) => setTimeout(r, 150));
  await keyRpc('adminDeleteAccount', ['flightops3']);
  const pw = await pwWrite;
  check('a delayed password change after retirement is refused', pw.status === 401 || pw.body?.data?.success === false, `${pw.status} ${JSON.stringify(pw.body).slice(0, 140)}`);
  check('  the marker remains and neither password signs in',
    !!(await credOf('flightops3'))?.retiredAt && !(await login('flightops3', 'Flightops3#Pw2027'))?.session && !(await login('flightops3', 'Flightops3#Pw2026'))?.session);

  // 4. A current login doing the same paused write still succeeds.
  const s2 = (await login('superadmin', PW_SUPER))?.session;
  const ok = await paused(s2, 'adminSetPlayerBalance', [P.shortId, 6000, '', 5000, SHOWN], { 'x-test-pause-ms': '300' });
  check('a current login\'s paused balance edit still goes through', ok.status === 200 && (await balanceOf()) === 6000, `${ok.status} ${JSON.stringify(ok.body).slice(0, 140)} bal=${await balanceOf()}`);
  const okRole = await paused(s2, 'adminSetAccountRole', ['Admin', 'manager'], { 'x-test-pause-write-ms': '200' });
  check('  and an unchallenged paused login update still saves', okRole.body?.data?.success === true, JSON.stringify(okRole.body).slice(0, 140));
}

console.log('\n[8d] A failed login write leaves memory and storage on the old record (Codex Round 16)');
{
  const s = (await login('superadmin', PW_SUPER))?.session;
  await sessionRpc(s, 'adminSetAccount', ['diskfail', 'manager', 'Diskfail#Pw2026']);
  const before = (await stub.multi(['ADMIN_CRED_diskfail']))[0];
  // Read straight from SQLite, not through the object's cache.
  const onDisk = async () => {
    const r = await stub.testSqlPeek('ADMIN_CRED_diskfail');
    return r;
  };
  check('test hook is available in the test environment', (await stub.testFailNextCommit()) === true);
  const failed = await keyRpc('adminDeleteAccount', ['diskfail']);
  check('  retirement with a failing write is not reported done', failed?.data?.success !== true, JSON.stringify(failed).slice(0, 160));
  check('  the object still serves the original record', (await stub.multi(['ADMIN_CRED_diskfail']))[0] === before);
  check('  durable storage still holds the original record', (await onDisk()) === before);
  check('  the login still signs in (nothing half-retired)', Boolean((await login('diskfail', 'Diskfail#Pw2026'))?.session));
  const retry = await keyRpc('adminDeleteAccount', ['diskfail']);
  const cached = JSON.parse((await stub.multi(['ADMIN_CRED_diskfail']))[0] || 'null');
  const disk = JSON.parse((await onDisk()) || 'null');
  check('  a retry then retires it, in the object and on disk', retry?.data?.success === true && retry?.data?.alreadyRetired === false && !!cached?.retiredAt && !!disk?.retiredAt && cached.gen === disk.gen, JSON.stringify({ r: retry?.data, c: !!cached?.retiredAt, d: !!disk?.retiredAt }));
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
