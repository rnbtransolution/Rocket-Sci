import { Env } from './types.js';
import { getBankSettings } from './paymentBank.js';

/**
 * ─────────────────────────────────────────────────────────────────────────────
 * Slip Scanner — read a Thai bank slip and credit the amount it actually shows
 * ─────────────────────────────────────────────────────────────────────────────
 *
 * Ported from the Google Apps Script mirror (Code.gs, ~line 1800-2040), which
 * is the battle-tested implementation of exactly this flow. The Worker version
 * existed only as a stub that hardcoded `requestedAmount: 1000` and always
 * escalated to an admin, so the "credit what the slip says" behaviour only ever
 * existed in GAS.
 *
 * The four anti-fraud guards from GAS are preserved verbatim, because they are
 * the reason this is safe to run unattended:
 *
 *   1. No readable reference code  → screenshot / edited / cropped image.
 *   2. Amount missing or zero      → nothing was verified.
 *   3. Duplicate `transRef`        → the same slip submitted twice. Enforced
 *      here with an exclusive Durable Object claim rather than GAS's
 *      `checkIfRefExists` + ScriptLock, which is the same guarantee but also
 *      holds across regions and deployments.
 *   4. Slip older than 24 hours    → stale slip replay. A missing, unreadable
 *      or future transfer time is held for an admin too.
 *   5. Receiver not one of our deposit accounts (added 18 Dec 2026) → a real
 *      transfer that went somewhere else. Held for an admin.
 *
 * If the API itself is unreachable or the subscription has lapsed, this returns
 * a failure with `escalate: true` so the deposit lands in the Admin Console for
 * manual review instead of the player's money disappearing.
 */

export interface SlipSender {
  bank?: string;
  account?: string;
  name?: string;
}

export type SlipScanResult =
  | {
      ok: true;
      refCode: string;
      amount: number;
      dateTime?: string;
      sender?: SlipSender;
      /** The receiving account as the slip shows it (masked). */
      receiver?: string;
    }
  | {
      ok: false;
      /** Player-facing Thai explanation. */
      message: string;
      /** Admin-facing detail for the review queue. */
      detail: string;
      /** Always true today: every failure is routed to an admin. */
      escalate: true;
      /** True when the API was the problem rather than the slip. */
      apiFailure?: boolean;
      /**
       * The bank's reference, when the slip was read but failed a later guard.
       * Kept on the review entry so an approval still takes the one claim per
       * transfer and cannot credit the same slip twice.
       */
      refCode?: string;
      /**
       * The same image may pass a few minutes later: the bank had not published
       * the transfer yet (Bangkok Bank is often minutes behind), the image could
       * not be downloaded, or the slip API had a hiccup. These are re-checked
       * automatically before an admin has to look. A slip that failed one of the
       * guards (no reference, no amount, too old) is never retried.
       */
      retryable?: boolean;
      /**
       * Paid to an account that is not ours, confirmed by Slip2Go AND by the
       * slip itself. Owner rule (18 Dec 2026): such a slip is invalid, never
       * credited, and not left for an admin to approve.
       */
      invalid?: boolean;
      /**
       * Slip2Go found no QR in the picture (code 400001). Thai bank slips
       * always carry one, so this is an ordinary photo or a cropped slip:
       * not a deposit, nothing for an admin to approve.
       */
      notSlip?: boolean;
    };

/** Slip2Go "QR Code is missing." (sent with HTTP 400). */
const NO_QR_CODE = '400001';
/** Slip2Go "QR Code is not support.": some other QR, possibly a wallet slip. */
const OTHER_QR_CODE = '200406';


const SLIP_API_URL = 'https://connect.slip2go.com/api/verify-slip/qr-base64/info';
/** GAS rejects slips older than this. Kept identical. */
const SLIP_MAX_AGE_HOURS = 24;

function asRecord(v: any): any | null {
  return v && typeof v === 'object' ? v : null;
}

/** Slip2Go returns the amount as a number, a string, or `{ amount: n }`. */
function extractAmount(data: any): number {
  if (!data) return 0;
  const d = asRecord(data);
  const raw = asRecord(d?.rawSlip);

  const candidates = [d?.amount, d?.amountInSlip, raw?.amount, raw?.amountInSlip];
  for (const c of candidates) {
    if (c === undefined || c === null) continue;
    const obj = asRecord(c);
    const n = Number(obj ? obj.amount : c);
    if (Number.isFinite(n) && n > 0) return n;
  }
  return 0;
}

function extractDateTime(data: any): string {
  if (!data) return '';
  const d = asRecord(data);
  const raw = asRecord(d?.rawSlip);
  return String(
    d?.dateTime || raw?.date || raw?.transDate || d?.date || d?.transDate || ''
  ).trim();
}

/** The payer, which doubles as the player's bank details for a future withdrawal. */
function extractSender(data: any): SlipSender | undefined {
  if (!data) return undefined;
  const d = asRecord(data);
  const raw = asRecord(d?.rawSlip);
  const sender = asRecord(d?.sender) || asRecord(raw?.sender);
  if (!sender) return undefined;

  const bank = asRecord(sender.bank);
  const account = asRecord(sender.account);
  const accountBank = asRecord(account?.bank);

  const out: SlipSender = {
    bank: String(bank?.abbr || bank?.name || bank?.id || '').trim() || undefined,
    account: String(accountBank?.account || account?.value || account?.number || '').trim() || undefined,
    name: String(account?.name || sender.name || '').trim() || undefined,
  };
  return out.bank || out.account ? out : undefined;
}

/** The receiving account off the slip: masked number ("xxx-x-x1234-x") and name. */
function extractReceiver(data: any): { account: string; name: string; bankId: string } {
  const d = asRecord(data);
  const raw = asRecord(d?.rawSlip);
  const receiver = asRecord(d?.receiver) || asRecord(raw?.receiver);
  const account = asRecord(receiver?.account);
  return {
    account: String(asRecord(account?.bank)?.account || '').trim(),
    name: String(account?.name || '').trim(),
    bankId: String(asRecord(receiver?.bank)?.id || '').trim(),
  };
}

/**
 * Does the masked receiver number on a slip fit one of our deposit accounts?
 * Banks mask most digits ("xxx-x-x1234-x"). The mask must have exactly as many
 * places as the configured number, every digit shown must sit in the same
 * place, and at least 4 must be shown. A mask of another width is not judged
 * here at all (it goes to an admin): "these digits appear somewhere in the
 * number" does not identify a payee.
 */
export function receiverMatches(masked: string, configured: string): boolean {
  const m = String(masked || '').toLowerCase().replace(/[^0-9x]/g, '');
  const c = String(configured || '').replace(/\D/g, '');
  const shown = m.replace(/x/g, '');
  if (!m || !c || shown.length < 4 || m.length !== c.length) return false;
  for (let i = 0; i < m.length; i++) if (m[i] !== 'x' && m[i] !== c[i]) return false;
  return true;
}

/**
 * Banks we can check a receiver for: Slip2Go's accountType code for its
 * checkReceiver condition, and the bank id slips carry (receiver.bank.id).
 * These are all 29 receiving banks in Slip2Go's API guide (Dec 2026). A
 * deposit account at a bank not listed here is never auto-credited.
 * Keep autoSlip in the console's bankList.js the same.
 */
const RECEIVER_BANKS: Array<{ match: RegExp; accountType: string; bankId: string }> = [
  { match: /กสิกร|\bkbank\b|kasikorn/i, accountType: '01004', bankId: '004' },
  { match: /กรุงไทย|ktb|krungthai/i, accountType: '01006', bankId: '006' },
  { match: /ไทยพาณิชย์|\bscb\b|siam commercial/i, accountType: '01014', bankId: '014' },
  { match: /กรุงเทพ|\bbbl\b|bangkok ?bank/i, accountType: '01002', bankId: '002' },
  { match: /กรุงศรี|\bbay\b|krungsri|ayudhya/i, accountType: '01025', bankId: '025' },
  { match: /ทหารไทย|ธนชาต|ทีทีบี|\bttb\b|\btmb\b|thanachart/i, accountType: '01011', bankId: '011' },
  { match: /ออมสิน|\bgsb\b|government savings/i, accountType: '01030', bankId: '030' },
  { match: /ธ\.?\s?ก\.?\s?ส|เพื่อการเกษตร|\bbaac\b/i, accountType: '01034', bankId: '034' },
  { match: /อาคารสงเคราะห์|ธอส|\bghb\b|government housing/i, accountType: '01033', bankId: '033' },
  { match: /อิสลาม|\bibank\b|islamic bank/i, accountType: '01066', bankId: '066' },
  { match: /ซีไอเอ็มบี|\bcimb\b/i, accountType: '01022', bankId: '022' },
  { match: /ยูโอบี|\buob\b|united overseas/i, accountType: '01024', bankId: '024' },
  { match: /แลนด์|\blhb?\b|\blh bank\b|land and houses/i, accountType: '01073', bankId: '073' },
  { match: /เกียรตินาคิน|\bkkp\b|kiatnakin/i, accountType: '01069', bankId: '069' },
  { match: /ทิสโก|\btisco\b/i, accountType: '01067', bankId: '067' },
  { match: /ไทยเครดิต|\btcrb\b|thai credit/i, accountType: '01071', bankId: '071' },
  { match: /คลิกซ์|\bclicx\b/i, accountType: '01088', bankId: '088' },
  { match: /ธพว|\bsme\b/i, accountType: '01098', bankId: '098' },
  { match: /ไอซีบีซี|\bicbc\b/i, accountType: '01070', bankId: '070' },
  { match: /แห่งประเทศจีน|\bboc\b|bank of china/i, accountType: '01052', bankId: '052' },
  { match: /สแตนดาร์ดชาร์เตอร์ด|\bscbt\b|standard chartered/i, accountType: '01020', bankId: '020' },
  { match: /ซิตี้|\bciti/i, accountType: '01017', bankId: '017' },
  { match: /เอชเอสบีซี|\bhsbc\b/i, accountType: '01031', bankId: '031' },
  { match: /มิซูโฮ|\bmizuho\b/i, accountType: '01039', bankId: '039' },
  { match: /ซูมิโตโม|\bsmbc\b|sumitomo/i, accountType: '01018', bankId: '018' },
  { match: /เจพีมอร์แกน|\bjpm|jp ?morgan/i, accountType: '01008', bankId: '008' },
  { match: /ดอยซ์|deutsche/i, accountType: '01032', bankId: '032' },
  { match: /บีเอ็นพี|\bbnp/i, accountType: '01045', bankId: '045' },
  { match: /อินเดียนโอเวอร์ซีส์|\biob\b|indian overseas/i, accountType: '01029', bankId: '029' },
];
/** The one bank a saved name means. None, or more than one, is not guessed at. */
export function receiverBankOf(bankName: string): { accountType: string; bankId: string } | null {
  const hits = RECEIVER_BANKS.filter((b) => b.match.test(String(bankName || '')));
  return hits.length === 1 ? { accountType: hits[0].accountType, bankId: hits[0].bankId } : null;
}

/**
 * The slip itself shows a receiver that is not one of ours: another bank, or
 * our bank with a mask of the same width whose shown digits do not fit any of
 * our accounts there. A missing number or a mask of another width proves
 * nothing either way.
 */
export function receiverDefinitelyOther(
  rc: { account: string; bankId: string },
  ours: Array<{ accountNumber: string; bankId: string }>
): boolean {
  if (!rc.bankId || ours.length === 0) return false;
  if (!ours.some((a) => a.bankId === rc.bankId)) return true;
  const m = String(rc.account || '').toLowerCase().replace(/[^0-9x]/g, '');
  if (m.replace(/x/g, '').length < 4) return false;
  const sameWidth = ours.filter((a) => a.bankId === rc.bankId && a.accountNumber.length === m.length);
  return sameWidth.length > 0 && !sameWidth.some((a) => receiverMatches(m, a.accountNumber));
}

/**
 * Our deposit accounts that can be checked: digits, bank code and bank id.
 * `complete` is false when a saved account had to be left out: a slip that
 * fits none of the others may then still have been paid to us.
 */
async function checkableAccounts(env: Env): Promise<{ ours: Array<{ accountNumber: string; accountType: string; bankId: string }>; complete: boolean }> {
  const bank = await getBankSettings(env).catch(() => null);
  if (!bank || !bank.configured) return { ours: [], complete: false };
  const saved = (bank.accounts || []).filter(Boolean);
  const ours = saved
    .map((a: any) => ({ a, b: receiverBankOf(a.bankName) }))
    .filter(({ a, b }) => b && String(a.accountNumber || '').replace(/\D/g, '').length >= 6)
    .map(({ a, b }) => ({ accountNumber: String(a.accountNumber).replace(/\D/g, ''), accountType: b!.accountType, bankId: b!.bankId }));
  return { ours, complete: ours.length === saved.length };
}

/** Slip2Go answers 200000 "Slip found." or 200200 "Slip is valid." for a real transfer. */
const SLIP_OK_CODES = new Set(['200000', '200200']);
/** A slip time this far ahead of when it reached us is not trusted. */
const SLIP_MAX_FUTURE_MINUTES = 10;

/**
 * Download the slip image from LINE's content endpoint.
 * The message id is enough; no extra API call is needed to get the URL.
 */
async function downloadSlipImage(messageId: string, env: Env): Promise<{ base64: string; mimeType: string } | null> {
  if (!env.LINE_CHANNEL_ACCESS_TOKEN) return null;

  const metaRes = await fetch(`https://api-data.line.me/v2/bot/message/${messageId}/content`, {
    headers: { Authorization: `Bearer ${env.LINE_CHANNEL_ACCESS_TOKEN}` },
  }).catch(() => null);
  if (!metaRes || !metaRes.ok) return null;

  const buffer = await metaRes.arrayBuffer();
  if (!buffer || buffer.byteLength === 0) return null;

  const mimeType = (metaRes.headers.get('content-type') || 'image/jpeg').split(';')[0].trim();
  const bytes = new Uint8Array(buffer);
  let binary = '';
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return { base64: btoa(binary), mimeType };
}

/** The answer for a picture without a slip QR. */
function noSlipQr(): SlipScanResult {
  return {
    ok: false,
    escalate: true,
    notSlip: true,
    message: 'หากโอนเงินแล้ว ส่งสลิปเต็มใบจากแอปธนาคาร ให้เห็น QR ชัด\nถ้ายังไม่ได้ พิมพ์แจ้งแอดมินในแชตนี้',
    detail: 'No slip QR in the picture: not a bank slip',
  };
}

/**
 * Read a slip image and return what it proves, or why it cannot be trusted.
 * Never throws — every failure mode is returned so the caller can escalate.
 */
export async function scanSlipImage(
  messageId: string,
  env: Env,
  /** When the slip reached the bot; an admin rescan judges the age from this, not from now. */
  receivedAt: number = Date.now()
): Promise<SlipScanResult> {
  if (!env.SLIP_API_KEY) {
    return {
      ok: false,
      escalate: true,
      apiFailure: true,
      message: 'ระบบสแกนสลิปอัตโนมัติยังไม่เปิดใช้งาน\nส่งให้แอดมินตรวจแล้ว รอสักครู่',
      detail: 'SLIP_API_KEY is not configured on the Worker',
    };
  }

  const image = await downloadSlipImage(messageId, env);
  if (!image) {
    return {
      ok: false,
      escalate: true,
      apiFailure: true,
      retryable: true,
      message: 'ดาวน์โหลดรูปสลิปไม่ได้\nส่งสลิปใหม่อีกครั้ง หรือรอแอดมินตรวจ',
      detail: `Could not download LINE message content for ${messageId}`,
    };
  }

  const endpoint = env.SLIP_API_URL || SLIP_API_URL;
  const dataUri = `data:${image.mimeType};base64,${image.base64}`;
  // Ask Slip2Go itself to confirm the money went to one of our accounts. It
  // answers 200200 "Slip is valid" only when a listed receiver matched, and
  // 200401 when none did. Without a checkable account nothing is sent and
  // the slip cannot be auto-credited (guard 5 below).
  const { ours, complete } = await checkableAccounts(env);
  const checkCondition = ours.length > 0
    ? { checkReceiver: ours.map((a) => ({ accountType: a.accountType, accountNumber: a.accountNumber })) }
    : undefined;

  let response: Response;
  try {
    response = await fetch(endpoint, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${env.SLIP_API_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ payload: { imageBase64: dataUri, ...(checkCondition ? { checkCondition } : {}) } }),
    });
  } catch (err: any) {
    return {
      ok: false,
      escalate: true,
      apiFailure: true,
      retryable: true,
      message: 'ระบบตรวจสลิปขัดข้อง\nส่งให้แอดมินตรวจแล้ว รอสักครู่',
      detail: `Slip API connectivity failure: ${err?.message || String(err)}`,
    };
  }

  const responseText = await response.text().catch(() => '');

  if (!response.ok) {
    let detail = responseText.slice(0, 300) || `HTTP ${response.status}`;
    let errorCode = '';
    try {
      const parsed = JSON.parse(responseText);
      errorCode = String(parsed?.code ?? '');
      detail = parsed?.error?.message || parsed?.message || detail;
    } catch { /* keep the raw text */ }

    if (errorCode === NO_QR_CODE) return noSlipQr();

    // Bangkok Bank publishes transfers late; that is a bank-side delay, not a
    // bad slip. GAS has a dedicated message for it, and it is worth keeping —
    // it stops a temporary outage looking like the player's mistake.
    const isBangkokPending = /Bangkok Bank/i.test(detail) && /pending/i.test(detail);
    const isExpired = response.status === 403 || /expired|SERVICE_EXPIRED/i.test(detail);

    return {
      ok: false,
      escalate: true,
      apiFailure: true,
      // A lapsed subscription or a rejected key will not fix itself in ten minutes.
      retryable: !isExpired && response.status !== 401,
      message: isBangkokPending
        ? 'ธนาคารกรุงเทพอัปเดตข้อมูลช้ากว่าปกติ ระบบยังตรวจสลิปไม่ได้\nส่งให้แอดมินแล้ว จะเติมเครดิตโดยเร็ว'
        : isExpired
          ? 'ระบบสแกนสลิปอัตโนมัติอยู่ระหว่างปรับปรุง\nส่งให้แอดมินตรวจแล้ว'
          : `ระบบตรวจสลิปขัดข้อง (HTTP ${response.status})\nส่งให้แอดมินตรวจแล้ว`,
      detail: `Slip API HTTP ${response.status}: ${detail}`,
    };
  }

  let payload: any;
  try {
    payload = JSON.parse(responseText);
  } catch {
    return {
      ok: false,
      escalate: true,
      apiFailure: true,
      retryable: true,
      message: 'อ่านผลตรวจสลิปไม่สำเร็จ\nส่งให้แอดมินตรวจแล้ว',
      detail: `Slip API returned non-JSON: ${responseText.slice(0, 200)}`,
    };
  }

  const data = asRecord(payload?.data);
  // Only the provider's own success codes count. Slip2Go also returns a data
  // object (with a referenceId) for "Slip not found" and "Slip is fraud", so
  // the presence of data proves nothing on its own.
  const code = String(payload?.code ?? '');
  const isSuccess = SLIP_OK_CODES.has(code) && Boolean(data);

  // The provider says the receiver is not one of ours. If the slip agrees,
  // the slip is invalid: no credit, no admin approval. If the slip looks like
  // ours after all (e.g. the provider wanted the number in another format),
  // the two disagree and an admin checks it against the bank statement. The
  // same goes when one of our accounts could not be part of the check.
  if (code === '200401') {
    const ref = String(data?.transRef || '').trim();
    const rc = extractReceiver(data);
    const shown = `${rc.account || 'no account'} bank ${rc.bankId || '?'} ${rc.name}`;
    if (complete && receiverDefinitelyOther(rc, ours)) {
      return {
        ok: false,
        escalate: true,
        invalid: true,
        ...(ref ? { refCode: ref } : {}),
        message: 'สลิปนี้โอนเข้าบัญชีที่ไม่ใช่บัญชีรับฝากของเรา\nจึงไม่เติมเครดิต\nหากโอนผิดบัญชี โปรดติดต่อธนาคารของคุณ',
        detail: `Slip ${ref || '(no ref)'}: INVALID, paid to another account (${shown}); provider and slip agree`,
      };
    }
    return {
      ok: false,
      escalate: true,
      ...(ref ? { refCode: ref } : {}),
      message: 'ระบบยืนยันบัญชีปลายทางไม่ได้\nส่งให้แอดมินตรวจแล้ว',
      detail: `Slip ${ref || '(no ref)'}: provider says the receiver does not match, but the slip shows ${shown}; check the bank statement`,
    };
  }

  if (code === NO_QR_CODE) return noSlipQr();

  if (!isSuccess) {
    const apiMessage = String(payload?.message || payload?.error?.message || '').trim();
    const unreadable = payload?.code === '200500' || /QR|อ่านไม่|ไม่พบข้อมูลสลิป/i.test(apiMessage);
    // Slip2Go answers "not found" (and sometimes "Slip is fraud", code 200500)
    // for a genuine Bangkok Bank transfer checked within minutes of being made;
    // the same image passes once the bank publishes it. Seen 23 Nov 2026.
    return {
      ok: false,
      escalate: true,
      // Another kind of QR will not turn into a bank slip in ten minutes.
      retryable: code !== OTHER_QR_CODE,
      message: unreadable
        ? 'สแกนสลิปไม่ผ่าน: ไม่พบข้อมูลในระบบธนาคาร หรือ QR ไม่ชัด\nส่งให้แอดมินตรวจแล้ว'
        : `สแกนสลิปไม่ผ่าน: ${apiMessage || 'ยืนยันสลิปนี้ไม่ได้'}\nส่งให้แอดมินตรวจแล้ว`,
      detail: `Slip API check failed: ${apiMessage || JSON.stringify(payload).slice(0, 200)}`,
    };
  }

  // GUARD 1 — a genuine bank slip always carries the bank's own transaction
  // reference (transRef). Slip2Go's referenceId is its lookup id, not the
  // bank's, so it cannot stand in for it in the one-credit-per-transfer claim.
  const refCode = String(data?.transRef || asRecord(data?.rawSlip)?.transRef || '').trim();
  if (!refCode) {
    return {
      ok: false,
      escalate: true,
      message:
        'สลิปไม่มีรหัสอ้างอิงธุรกรรม อาจเป็นภาพแคปหน้าจอหรือถูกตัดต่อ\nส่งสลิปจากแอปธนาคารโดยตรง',
      detail: 'Slip has no transaction reference code (screenshot or edited image)',
    };
  }

  // GUARD 2 — nothing to credit means nothing was verified.
  const amount = extractAmount(data);
  if (!(amount > 0)) {
    return {
      ok: false,
      escalate: true,
      refCode,
      message: 'ไม่พบยอดเงินในสลิป\nส่งให้แอดมินตรวจเป็นกรณีพิเศษ',
      detail: `Slip ${refCode} has no verifiable amount`,
    };
  }

  // GUARD 4 — the transfer time must be readable, within the last 24 hours
  // and not in the future. A slip without a usable time used to pass.
  const dateTime = extractDateTime(data);
  const slipMs = dateTime ? new Date(dateTime).getTime() : NaN;
  if (!dateTime || Number.isNaN(slipMs)) {
    return {
      ok: false,
      escalate: true,
      refCode,
      message: 'อ่านเวลาโอนในสลิปไม่ได้\nส่งให้แอดมินตรวจแล้ว',
      detail: `Slip ${refCode} has no readable transfer time (${dateTime || 'missing'})`,
    };
  }
  const ageHours = (receivedAt - slipMs) / (60 * 60 * 1000);
  if (ageHours > SLIP_MAX_AGE_HOURS) {
    return {
      ok: false,
      escalate: true,
      refCode,
      message: `สลิปหมดอายุ (วันที่ ${dateTime})\nรับเฉพาะสลิปที่โอนภายใน ${SLIP_MAX_AGE_HOURS} ชั่วโมง`,
      detail: `Stale slip rejected: ${dateTime} is older than ${SLIP_MAX_AGE_HOURS}h`,
    };
  }
  if (-ageHours * 60 > SLIP_MAX_FUTURE_MINUTES) {
    return {
      ok: false,
      escalate: true,
      refCode,
      message: 'เวลาโอนในสลิปไม่ถูกต้อง\nส่งให้แอดมินตรวจแล้ว',
      detail: `Slip ${refCode} time ${dateTime} is in the future`,
    };
  }

  // GUARD 5 — the money must have gone to one of OUR deposit accounts, as
  // confirmed by BOTH the provider (200200 for our checkReceiver condition)
  // and the slip itself (same bank, masked number of the same width with the
  // shown digits in the same places). Anything less goes to an admin, who
  // checks it against the incoming entries on the bank statement.
  const receiver = extractReceiver(data);
  const shownAs = `${receiver.account || '(no account number)'} bank ${receiver.bankId || '?'} ${receiver.name}`.trim();
  if (ours.length === 0) {
    return {
      ok: false,
      escalate: true,
      refCode,
      message: 'ได้รับสลิปแล้ว\nแอดมินจะตรวจและเติมเครดิตให้',
      detail: `Slip ${refCode}: no deposit account at a supported bank is configured, receiver ${shownAs} not checked`,
    };
  }
  if (code !== '200200') {
    return {
      ok: false,
      escalate: true,
      refCode,
      message: 'ระบบยืนยันบัญชีปลายทางไม่ได้\nส่งให้แอดมินตรวจแล้ว',
      detail: `Slip ${refCode}: provider answered ${code} without confirming the receiver condition (${shownAs})`,
    };
  }
  const localMatch = ours.some((a) => a.bankId === receiver.bankId && receiverMatches(receiver.account, a.accountNumber));
  if (!localMatch) {
    return {
      ok: false,
      escalate: true,
      refCode,
      message: 'บัญชีปลายทางในสลิปไม่ตรงกับบัญชีรับฝาก\nส่งให้แอดมินตรวจแล้ว',
      detail: `Slip ${refCode}: receiver ${shownAs} does not match a deposit account`,
    };
  }

  return { ok: true, refCode, amount, dateTime, sender: extractSender(data), receiver: receiver.account };
}

export const SLIP_GUARD_MAX_AGE_HOURS = SLIP_MAX_AGE_HOURS;
