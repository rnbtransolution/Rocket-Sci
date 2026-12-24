import { Env, InFlightRound, LineEvent, Order, PlayerProfile, RocketRound, Transaction } from './types.js';
import { state, TxnSpec, TxnResult } from './state.js';
import { slipClaims } from './slipRef.js';
import { scanSlipImage } from './slipScanner.js';
import { isUsableGroupId, ordersForGroup } from './lineGroups.js';
import { getPaymentBank } from './paymentBank.js';
import {
  generateOrderFlex,
  generateMatchNotificationFlex,
  generateMatchMismatchFlex,
  generateBalanceFlex,
  generatePendingBoardFlex,
  generateRuleGuideFlex,
  generateMainMenuQuickReply,
  generateMainMenuFlex,
  attachMainMenuQuickReply,
  stripQuickReply,
  mainMenuQuickReplyItems,
  generateDepositFlex,
  generateTypedAmountHintFlex,
  generateDepositInvoiceFlex,
  generateBankRequestFlex,
  generateBankOnFileFlex,
  generateNoWithdrawalFlex,
  generateNoticeFlex,
  generateOrderCancelFlex,
  generateInsufficientBalanceFlex,
  generateSlipReceivedFlex,
  generateSlipCreditedFlex,
  generateDailySummaryFlex,
} from './flexTemplates.js';

/** Statuses of an order that is over: its number is free to be reused. */
const FINISHED_ORDER_STATUSES = ['cancelled', 'settled', 'resolved', 'void'];

/**
 * Why no new rocket may be opened (nor this one reopened or re-priced) yet:
 * the round's settlement stopped part-way and must be finished first, on the
 * same flight time. Opening the next rocket used to park the unpaid pairs and
 * lose that lock, so they could be settled on a different time. Null = clear.
 */
export function unfinishedSettlementBlock(round: any): string | null {
  const p = round && round.partialSettlement;
  if (!p || round.status !== 'CLOSED') return null;
  const paid = Array.isArray(p.orderNumbers) ? p.orderNumbers.length : 0;
  return `บั้งไฟ "${round.name || 'บั้งไฟสด'}" จ่ายผลไปแล้ว ${paid} แผล แต่ยังจ่ายไม่ครบ — กดตัดสินผลซ้ำด้วยเวลาเดิม ${p.finalSeconds} วิ ให้ครบก่อน`;
}

/** A rocket that is already settled or voided: Final Call on it means nothing. */
export function isFinishedRound(round: any): boolean {
  return !round || round.status === 'RESOLVED' || round.status === 'VOID';
}

/** True while the board holds any open order or live duel. */
export async function boardHasOrders(env: Env): Promise<boolean> {
  const [pending, matched] = await Promise.all([getPendingOrdersList(env), getMatchedOrdersList(env)]);
  return pending.length > 0 || matched.some((o) => o && o.status === 'matched');
}

/**
 * A bare "ต 1234" naming an order that finished this recently is not read as
 * an amount (see the explicit-order branch of the match commands).
 */
const RECENT_FINISHED_ORDER_MS = 24 * 60 * 60 * 1000;

/**
 * Order number and stake typed with no space: "5937100" = take #5937 for 100.
 * Order numbers are always 4 digits (1000–9999), so the first 4 are the order
 * and the rest is the stake. The stake may not start with 0: "ต 15000" stays a 15,000 take
 * even while #1500 is open, because round amounts always end in zeros.
 * Shape only — the caller still checks that the order is live.
 */
export function splitJoinedOrderAmount(digits: string): { orderNo: string; amount: number } | null {
  const m = /^([1-9]\d{3})([1-9]\d{0,5})$/.exec(digits);
  return m ? { orderNo: m[1], amount: parseInt(m[2], 10) } : null;
}

/** "5937100", "ต5937100", "ต 5937100", "#5937100", "ต #5937100 แต้ม". */
const JOINED_ORDER_AMOUNT_REGEX = /^(?:(?:ต|ติด|รับ|เค|ดีล)\s*)?#?(\d{5,10})(?:\s*(?:pt|แต้ม))?$/i;

/** An order that is still on the board or in a live duel. */
async function isLiveOrder(orderNo: string, env: Env, groupId: string | null = null): Promise<boolean> {
  const rec = await getOrderRecord(orderNo, env);
  return !!rec && !FINISHED_ORDER_STATUSES.includes(String(rec.status)) && takeableFrom(rec, groupId);
}

/**
 * Each LINE group plays its own board. A take typed in a group may only reach
 * an order opened in that same group; an order from another group, or one with
 * no group, is treated as not there. A private chat carries no group, so DM
 * takes keep their old reach (a separate policy question).
 */
function takeableFrom(order: Pick<Order, 'groupId'> | null | undefined, groupId: string | null): boolean {
  return !groupId || order?.groupId === groupId;
}

/** How long a "you were already told" marker for a group tap is kept. */
const GROUP_NOTICE_ONCE_MS = 24 * 60 * 60 * 1000;

/**
 * Should a refusal for a tap made in the LINE group be sent?
 *
 * From the group every private notice is a push to the player's DM, and each
 * push uses the OA's monthly quota. Players tap a taken order's card again and
 * again, and each tap used to push the same "already matched" card. Now the
 * first tap for a given key is answered and repeats are silent. A DM tap is
 * always answered: it uses the reply token, which is free.
 */
async function firstGroupNotice(env: Env, groupId: string | null, key: string): Promise<boolean> {
  if (!groupId) return true;
  try {
    return await state(env).claimExclusive(`NOTICE:${key}`, { at: Date.now() }, GROUP_NOTICE_ONCE_MS);
  } catch {
    return true;
  }
}

/** Largest ± shift (seconds) a player may put on the ช่าง price, e.g. +50ชล. Client request 16 Dec 2026 (was ±5/±10 only). */
export const MAX_QUOTE_OFFSET = 50;

/** Any whole second from ±1 to ±MAX_QUOTE_OFFSET. 0 is not an offset (type the bare word). */
export function isValidQuoteOffset(n: number): boolean {
  return Number.isInteger(n) && n !== 0 && Math.abs(n) <= MAX_QUOTE_OFFSET;
}

/** Order keywords that bet on the high side (ช่างไล่). Every other keyword is the low side. */
const HIGH_SIDE_WORDS = ['ช่างไล่', 'ชล', 'ล', 'ลง', 'สูง', 'ไล่'];

export const RULE_GUIDE_TEXT = `[กติกาการเล่น]

1. เล่นราคาช่าง (ทายตามราคาที่ช่างเสนอ)
รูปแบบ: [ปรับราคา][คำย่อ][แต้ม] พิมพ์ติดกันได้เลย
เช่น ชล500 · +10ชล500 · -5ถ500

ทายว่าชนะ (สูง / ช่างไล่): ช่างไล่ · ชล · ไล่ · ลง
ทายว่าแพ้ (ต่ำ / ช่างถอย): ช่างยัง · ช่างถอย · ชย · ชถ · ยัง · ย · ถอย · ถ
ปรับราคาใส่ไว้หน้าคำย่อ ได้ตั้งแต่ ±1 ถึง ±50 วินาที

2. เปิดราคาเอง (ใช้ได้เมื่อช่างไม่ต่อยราคา · ต้องมีเครดิตพอ)
รูปแบบ: [ช่วงราคา][คำย่อ][แต้ม] พิมพ์ติดกันได้เลย
ช่วงราคาห่างกันได้ไม่เกิน 80 วิ
• 300-350ล500 ทายฝั่งไล่
• 350-400ถ500 ทายฝั่งถอย

ช่างต่อยยกเลิก (ชตย): ต่อท้ายด้วย ชตย เช่น 300-350ล500ชตย
เว้นวรรคก่อน ชตย หรือไม่ก็ได้
ถ้าช่างต่อยราคาภายหลัง แผลนี้ยกเลิกและคืนแต้มเต็มทั้งสองฝั่ง แม้จับคู่แล้ว`;

/**
 * Verify whether a LINE user has administrative privileges for chat commands
 */
async function isSenderLineAdmin(userId: string | undefined, env: Env): Promise<boolean> {
  if (!userId) return false;
  const envAdmins = (env.ADMIN_LINE_USER_IDS || '').split(',').map(s => s.trim()).filter(Boolean);
  if (envAdmins.includes(userId)) return true;
  try {
    const cachedAdminsStr = await state(env).get('ADMIN_LINE_USER_IDS');
    if (cachedAdminsStr) {
      const cachedAdmins = cachedAdminsStr.split(',').map(s => s.trim()).filter(Boolean);
      if (cachedAdmins.includes(userId)) return true;
    }
  } catch (_) {}
  return false;
}

// ── Admin chat (console ↔ player DM) ──

/**
 * Reply tokens of DM events in progress, mapped to the player's LINE user id,
 * so a bot reply sent with that token can be filed in the player's chat thread.
 * Tokens are unique and single-use; entries are removed when the event ends.
 */
const DM_REPLY_TARGETS = new Map<string, string>();

/**
 * Reply tokens of approved-group events in progress that nothing has used yet.
 * replyToLine removes a token before using it; what is left when the event ends
 * goes to the state store, where the next group card can use it as a free
 * reply instead of a push (a push costs one quota message per group member).
 */
const UNUSED_GROUP_TOKENS = new Map<string, { groupId: string; at: number }>();
/** One spare token a second per group is plenty; saves a state call per chat message. */
const GROUP_TOKEN_OFFER_GAP_MS = 1000;
const GROUP_TOKEN_OFFERED = new Map<string, number>();
/** A free reply LINE has not answered by then is given up and the card is pushed. */
const GROUP_REPLY_TIMEOUT_MS = 3000;

async function offerUnusedGroupToken(token: string, env: Env): Promise<void> {
  const spare = UNUSED_GROUP_TOKENS.get(token);
  UNUSED_GROUP_TOKENS.delete(token);
  if (!spare) return;
  const now = Date.now();
  if (now - (GROUP_TOKEN_OFFERED.get(spare.groupId) || 0) < GROUP_TOKEN_OFFER_GAP_MS) return;
  if (GROUP_TOKEN_OFFERED.size >= 200) GROUP_TOKEN_OFFERED.clear();
  GROUP_TOKEN_OFFERED.set(spare.groupId, now);
  await state(env).offerGroupReply(spare.groupId, token, spare.at);
}

/**
 * Send a group card as a free reply if an unused token is at hand. Never waits
 * for one: false means "push it now". Tries a single token, so a stale one
 * costs one short request.
 */
async function replyToGroupIfPossible(groupId: string, messages: any[], env: Env): Promise<boolean> {
  try {
    const replyToken = await state(env).takeGroupReply(groupId);
    if (!replyToken) return false;
    const res = await fetch('https://api.line.me/v2/bot/message/reply', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${env.LINE_CHANNEL_ACCESS_TOKEN}`,
      },
      body: JSON.stringify({ replyToken, messages }),
      signal: AbortSignal.timeout(GROUP_REPLY_TIMEOUT_MS),
    });
    if (res.ok) return true;
    console.warn(`[LINE group reply] status=${res.status}, pushing instead: ${await res.text()}`);
  } catch (err: any) {
    console.warn('[LINE group reply] failed, pushing instead:', err?.message || err);
  }
  return false;
}

/** One-line summary of a LINE message object for the admin chat thread. */
export function summarizeLineMessage(payload: any): { type: string; text: string } {
  if (payload == null) return { type: 'text', text: '' };
  if (typeof payload === 'string') return { type: 'text', text: payload };
  if (payload.type === 'text') return { type: 'text', text: String(payload.text || '') };
  if (payload.type === 'flex') return { type: 'card', text: String(payload.altText || 'การ์ด') };
  if (payload.type === 'bubble' || payload.type === 'carousel') {
    return { type: 'card', text: String(payload.header?.contents?.[0]?.text || payload.altText || 'การ์ด') };
  }
  return { type: String(payload.type || 'other'), text: String(payload.altText || payload.text || `[${payload.type || 'ข้อความ'}]`) };
}

/**
 * File one message in a player's chat thread. Never throws: chat history is a
 * convenience for the admin and must not hold up betting or money handling.
 */
export async function recordDirectMessage(
  env: Env,
  userId: string,
  entry: { from: 'user' | 'admin' | 'bot'; type: string; text: string; messageId?: string; by?: string; at?: number },
  displayName?: string | null
): Promise<void> {
  if (!userId || !userId.startsWith('U')) return;
  try {
    let name = displayName || null;
    if (!name && entry.from === 'user') {
      try {
        const cached = await state(env).get(`USER_${userId}`);
        if (cached) name = JSON.parse(cached).displayName || null;
      } catch (_) {}
    }
    const at = entry.at || Date.now();
    await state(env).dmAppend(userId, {
      id: `${at}-${Math.random().toString(36).slice(2, 8)}`,
      at,
      from: entry.from,
      type: entry.type,
      text: String(entry.text || '').slice(0, 2000),
      ...(entry.messageId ? { messageId: entry.messageId } : {}),
      ...(entry.by ? { by: entry.by } : {}),
    }, name);
  } catch (err) {
    console.warn('[recordDirectMessage] failed:', err);
  }
}

/**
 * Cloudflare Worker Queue & Background Event Processor
 * Executes all order validation, atomic balance locking, and LINE API calls with sub-second latency.
 */
export async function processLineEvent(event: LineEvent, env: Env, ctx?: ExecutionContext): Promise<void> {
  const src = event.source || {};
  const dmUser = !src.groupId && !src.roomId && src.userId ? src.userId : null;
  if (dmUser && event.type === 'message') {
    const m: any = event.message || {};
    const entry =
      m.type === 'text'
        ? { type: 'text', text: String(m.text || '') }
        : m.type === 'image'
          ? { type: 'image', text: '[รูปภาพ]', messageId: m.id }
          : m.type === 'sticker'
            ? { type: 'sticker', text: '[สติกเกอร์]' }
            : { type: String(m.type || 'other'), text: `[${m.type || 'ข้อความ'}]` };
    const task = recordDirectMessage(env, dmUser, { from: 'user', at: Number(event.timestamp) || Date.now(), ...entry });
    if (ctx) ctx.waitUntil(task); else await task;
  }
  if (dmUser && event.replyToken) DM_REPLY_TARGETS.set(event.replyToken, dmUser);
  try {
    await handleLineEvent(event, env, ctx);
  } finally {
    if (event.replyToken) DM_REPLY_TARGETS.delete(event.replyToken);
    if (event.replyToken && UNUSED_GROUP_TOKENS.has(event.replyToken)) {
      const task = offerUnusedGroupToken(event.replyToken, env).catch(() => {});
      if (ctx) ctx.waitUntil(task); else await task;
    }
    // A player first seen in the group keeps a placeholder name when LINE
    // would not give the bot their profile (not a friend of the OA yet). Once
    // they deal with the OA one to one (add it, deposit, any DM), ask again.
    if (dmUser && event.type !== 'unfollow') {
      const task = refreshPlaceholderName(dmUser, env, ctx, event.type === 'follow').catch(() => {});
      if (ctx) ctx.waitUntil(task); else await task;
    }
  }
}

/**
 * The names the bot gives a player before it knows their LINE name:
 * "ผู้เล่น #ABCD" (registration) and a bare "ผู้เล่น" (older copies).
 */
export function isPlaceholderName(name: unknown): boolean {
  const n = String(name ?? '').trim();
  return n === '' || /^ผู้เล่น(?:\s*#[0-9A-Za-z]{1,8})?$/.test(n);
}

/** When a player's placeholder name was last looked up, per Worker instance. */
const NAME_REFRESH_TRIED = new Map<string, number>();
const NAME_REFRESH_GAP_MS = 10 * 60 * 1000;
const NAME_REFRESH_MAX_TRACKED = 5000;

/**
 * Replace a player's placeholder name with their LINE display name. Only a
 * placeholder is ever replaced: a name an admin typed in stays (ifNameIs),
 * and so does a payout account changed meanwhile (expectAccount). Looked up
 * at most once per NAME_REFRESH_GAP_MS per player unless `force` (the player
 * has just added the OA). Never creates a player. Returns the new name, or
 * null when nothing changed.
 */
export async function refreshPlaceholderName(
  userId: string, env: Env, ctx?: ExecutionContext, force = false
): Promise<string | null> {
  if (!userId || !userId.startsWith('U') || !env.LINE_CHANNEL_ACCESS_TOKEN) return null;
  const now = Date.now();
  const last = NAME_REFRESH_TRIED.get(userId);
  if (!force && last !== undefined && now - last < NAME_REFRESH_GAP_MS) return null;
  if (NAME_REFRESH_TRIED.size >= NAME_REFRESH_MAX_TRACKED) NAME_REFRESH_TRIED.clear();
  NAME_REFRESH_TRIED.set(userId, now);

  const profile = await storedProfileOf(env, undefined, userId);
  if (!profile || !isPlaceholderName(profile.displayName)) return null;
  const placeholder = String(profile.displayName ?? '');

  const r = await fetch(`https://api.line.me/v2/bot/profile/${userId}`, {
    headers: { Authorization: `Bearer ${env.LINE_CHANNEL_ACCESS_TOKEN}` },
  });
  if (!r.ok) return null;
  const data = (await r.json().catch(() => null)) as any;
  const lineName = typeof data?.displayName === 'string' ? data.displayName.trim() : '';
  if (!lineName || isPlaceholderName(lineName)) return null;

  const res = await updatePlayerFields(env, userId, {
    displayName: lineName,
    ifNameIs: placeholder,
    expectAccount: accountRefOf(profile),
  }, ctx);
  return res.ok ? lineName : null;
}

async function handleLineEvent(event: LineEvent, env: Env, ctx?: ExecutionContext): Promise<void> {
  const source = event.source || {};
  const userId = source.userId;
  const groupId = source.groupId || source.roomId || null;
  const isGroup = !!groupId;

  // A group or room event without its ID would otherwise be handled as a
  // private chat, where a take can reach every group's board. Only an event
  // LINE marks as a one-to-one chat gets private-chat scope.
  if ((source.type === 'group' && !source.groupId) || (source.type === 'room' && !source.roomId)) return;
  if (!groupId && source.type !== 'user') return;

  if (groupId) {
    if (!isUsableGroupId(groupId)) return;
    if (event.type === 'leave') {
      await state(env).manageGroup(groupId, 'forget');
      return;
    }
    if (!await state(env).manageGroup(groupId, 'observe')) return;
    if (event.replyToken && !event.deliveryContext?.isRedelivery) {
      UNUSED_GROUP_TOKENS.set(event.replyToken, { groupId, at: Math.min(Date.now(), Number(event.timestamp) || Date.now()) });
    }
  }

  // ── Universal Inbound Chat Log (admin conversation monitor feed) ──
  // Previously inbound user messages were never recorded anywhere — only
  // admin-sent messages were — leaving the dashboard chat feed blind.
  if (event.type === 'message' && userId) {
    const msgType = event.message?.type || 'unknown';
    const displayText =
      msgType === 'text'
        ? (event.message?.text || '').trim()
        : msgType === 'image'
          ? '[รูปภาพ]'
          : `[${msgType}]`;
    const evtTime = new Date(event.timestamp || Date.now()).toLocaleTimeString('th-TH', { timeZone: 'Asia/Bangkok',
      hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
    });
    const logTask = async () => {
      let displayName = 'ผู้เล่น';
      try {
        const cached = await state(env).get(`USER_${userId}`);
        if (cached) displayName = JSON.parse(cached).displayName || displayName;
      } catch (_) {}
      await logUserMessage(env, {
        timestamp: evtTime,
        userId,
        displayName,
        sender: 'user',
        text: displayText || '[empty]',
        type: msgType,
      });
    };
    if (ctx) {
      ctx.waitUntil(logTask());
    } else {
      logTask().catch(() => {});
    }
  }

  if (event.type === 'message' && event.message?.type === 'text') {
    const text = (event.message.text || '').trim();
    const replyToken = event.replyToken;

    // ── 0. Utility Command: !groupid ──
    if (text.toLowerCase() === '!groupid' && replyToken) {
      if (groupId) {
        const gidFlex = generateNoticeFlex('LINE Group ID', groupId, 'info');
        await replyToLine(replyToken, gidFlex, env, false);
      } else {
        const warnFlex = generateNoticeFlex('ใช้ในกลุ่มเท่านั้น', 'คำสั่งนี้ใช้ได้เฉพาะในกลุ่ม LINE', 'error');
        await replyToLine(replyToken, warnFlex, env, true);
      }
      return;
    }

    if (!userId) return;

    // Resolve Player Profile with KV caching
    const profile = await getOrCreatePlayerProfile(userId, env, ctx);

    // ── 1. Balance Inspection ("เช็คยอด", "คงเหลือ", "balance", "สอบถามยอด", "ยอด", "ยอดเงิน", "ดูยอด", "กระเป๋า") ──
    const clean = text.replace(/\s+/g, '').toLowerCase();
    const balanceKeywords = ['เช็คยอด', 'คงเหลือ', 'balance', 'สอบถามยอด', 'ยอด', 'ยอดเงิน', 'ดูยอด', 'กระเป๋า', 'กระเป๋าเงิน'];
    if (balanceKeywords.includes(clean)) {
      const balanceFlex = generateBalanceFlex(profile.displayName, profile.balance);
      await deliverPrivateNotice(userId, replyToken, groupId, balanceFlex, env, profile.displayName, ctx);
      return;
    }

    // ── 1.1 Main Menu ("เมนู", "เมนูหลัก", "menu", "เริ่ม", "start", "ช่วยเหลือ", "help") ──
    const menuKeywords = ['เมนู', 'เมนูหลัก', 'menu', 'เริ่ม', 'start', 'ช่วยเหลือ', 'help'];
    if (menuKeywords.includes(clean)) {
      const menuPayload = generateMainMenuFlex(profile.displayName, profile.balance);
      await deliverPrivateNotice(userId, replyToken, groupId, menuPayload, env, profile.displayName, ctx);
      return;
    }

    // ── 1.2 Deposit Intent ("ฝากเงิน", "เติมเงิน", "deposit", "เติมเครดิต", "ฝาก") ──
    //
    // No amount is requested. The player transfers whatever they want and sends
    // the slip; the scanner reads the amount off it. Asking for a number first
    // only created a second source of truth that could disagree with the slip.
    const depositKeywords = ['ฝากเงิน', 'เติมเงิน', 'deposit', 'เติมเครดิต', 'ฝาก'];
    if (depositKeywords.includes(clean)) {
      const bank = await getPaymentBank(env);
      const depositFlex = generateDepositFlex(bank);
      await deliverPrivateNotice(userId, replyToken, groupId, depositFlex, env, profile.displayName, ctx);
      return;
    }

    // ── 1.25 Order number and stake joined ("5937100" = ต 5937 100) ──
    // Runs before the typed-amount hint, which would otherwise answer a joined
    // take in DM with deposit steps. Only taken when the first 4 digits are a
    // live order, so a deposit amount or any other number keeps its old meaning.
    // With ต/# in front and 7+ digits it can only be a take, so a closed or
    // unknown order still goes to handleMatchOrder and the player hears why.
    {
      const joinedText = text.replace(/,/g, '');
      const joined = joinedText.match(JOINED_ORDER_AMOUNT_REGEX);
      const split = joined ? splitJoinedOrderAmount(joined[1]) : null;
      const saysTake = /^(?:ต|ติด|รับ|เค|ดีล|#)/i.test(joinedText);
      if (split && ((saysTake && joined![1].length >= 7) || (await isLiveOrder(split.orderNo, env, groupId)))) {
        await handleMatchOrder(split.orderNo, split.amount, profile, userId, groupId, replyToken, env, ctx);
        return;
      }
    }

    // ── 1.3 Typed Amount ("1000", "ฝาก 1000") ──
    //
    // Kept only to answer the question gracefully. This used to open a deposit
    // transaction with a requested amount, which is what the slip scanner then
    // had to be reconciled against; now the amount is irrelevant, so the reply
    // just re-explains the procedure instead of silently creating a record the
    // player never asked for.
    const cleanWithoutCommas = clean.replace(/,/g, '');
    const pureNumRegex = /^(\d+)\s*(?:บาท|thb|pt)?$/i;
    const depositTextRegex = /^(?:ฝาก|ฝากเงิน|เติม|เติมเงิน)\s*(\d+)\s*(?:บาท|thb|pt)?$/i;
    const typedAmount =
      !isGroup && pureNumRegex.test(cleanWithoutCommas)
        ? parseInt(cleanWithoutCommas.match(pureNumRegex)![1], 10)
        : depositTextRegex.test(cleanWithoutCommas)
          ? parseInt(cleanWithoutCommas.match(depositTextRegex)![1], 10)
          : null;

    if (typedAmount !== null) {
      const bank = await getPaymentBank(env);
      // A purpose-built card rather than generateNoticeFlex. As a single text
      // node the numbered steps could not hang their wrapped lines under the
      // step text, so it rendered as a ragged blob on a phone.
      const hintFlex = generateTypedAmountHintFlex(bank);
      await deliverPrivateNotice(userId, replyToken, groupId, hintFlex, env, profile.displayName, ctx);
      return;
    }

    // ── 1.4 Payout account ("บัญชีรับเงิน", or the details themselves) ──
    //
    // There is no self-service withdrawal: the admin transfers every player's
    // points by hand each evening after 20:00, to the account stored here.
    const bankKeywords = ['บัญชีรับเงิน', 'บัญชี', 'เลขบัญชี', 'บัญชีธนาคาร'];
    if (bankKeywords.includes(clean)) {
      const payload = hasPayoutAccount(profile)
        ? generateBankOnFileFlex(profile.bankName!, profile.accountNumber!, profile.accountName || profile.displayName)
        : generateBankRequestFlex();
      await deliverPrivateNotice(userId, replyToken, groupId, payload, env, profile.displayName, ctx);
      return;
    }
    const bankDetails = parseBankAccountText(text, !isGroup);
    if (bankDetails) {
      // Only the account changes, on the account this message was read for,
      // and the player hears "saved" only when it was (R40-01, R40-10).
      // The payout account read with this message must still be the one on
      // record: a console edit saved in between is not replaced by it (R42-03).
      const edit = await updatePlayerFields(env, userId, {
        bank: bankDetails, by: 'player', expectAccount: accountRefOf(profile), expectBank: payoutAccountRead(profile),
      }, ctx);
      const card = edit.profile
        ? generateBankOnFileFlex(edit.profile.bankName || '', edit.profile.accountNumber || '', edit.profile.accountName || '', true)
        : edit.reason === 'bank_changed'
          ? generateNoticeFlex('บันทึกบัญชีไม่สำเร็จ', 'บัญชีรับเงินของคุณเพิ่งถูกแก้ไขโดยแอดมิน จึงยังไม่บันทึกบัญชีจากข้อความนี้ พิมพ์ "บัญชีรับเงิน" เพื่อดูบัญชีปัจจุบัน แล้วส่งใหม่หากต้องการเปลี่ยน', 'error')
          : generateNoticeFlex('บันทึกบัญชีไม่สำเร็จ', 'ระบบยังบันทึกบัญชีรับเงินไม่ได้ในขณะนี้ กรุณาส่งใหม่อีกครั้ง หรือติดต่อแอดมิน', 'error');
      await deliverPrivateNotice(userId, replyToken, groupId, card, env, profile.displayName, ctx);
      return;
    }
    const bankProblem = bankAccountNearMiss(text, !isGroup);
    if (bankProblem) {
      await deliverPrivateNotice(
        userId,
        replyToken,
        groupId,
        generateNoticeFlex('บันทึกบัญชีไม่ได้', `${bankProblem}\n\nรูปแบบ: ธนาคาร เลขบัญชี ชื่อบัญชี\nเช่น กสิกร 012-3-45678-9 สมชาย ใจดี`, 'error'),
        env,
        profile.displayName,
        ctx
      );
      return;
    }

    // ── 1.5 "ถอน" — withdrawal is not a player action any more ──
    if (/^(?:ถอน|ถอนเงิน|ถอนยอด|withdraw)(?:\d+)?(?:บาท|thb|pt)?$/i.test(cleanWithoutCommas)) {
      await deliverPrivateNotice(userId, replyToken, groupId, generateNoWithdrawalFlex(hasPayoutAccount(profile)), env, profile.displayName, ctx);
      return;
    }

    // ── 1.1 Live Betting Board ("กระดานดวล", "แผลค้าง", "เปิดรอคู่", "รอคู่", "กระดาน", "board") ──
    const boardRegex = /^(?:📊\s*)?(กระดานดวล|แผลค้าง|เปิดรอคู่|รอคู่|กระดาน|board)$/i;
    if (boardRegex.test(clean) || boardRegex.test(text)) {
      const pendingList = await getPendingOrdersList(env);
      // Priced orders and the ones waiting for the ช่าง's price; the card
      // keeps them in separate sections.
      const boardFlex = generatePendingBoardFlex(groupId ? ordersForGroup(pendingList, groupId) : pendingList);
      await deliverPrivateNotice(userId, replyToken, groupId, boardFlex, env, profile.displayName, ctx);
      return;
    }

    // ── 1.2 Rule Guide ("กติกา", "rule", "rules", "วิธีเล่น", "คู่มือ") ──
    const ruleRegex = /^(?:📖\s*)?(กติกา|rule|rules|วิธีเล่น|คู่มือ)$/i;
    if (ruleRegex.test(clean) || ruleRegex.test(text)) {
      const ruleFlex = generateRuleGuideFlex();
      await deliverPrivateNotice(userId, replyToken, groupId, ruleFlex, env, profile.displayName, ctx);
      return;
    }

    // ── 1.3 Admin/System Command: Clear Board & Cache ("ล้างกระดาน", "เคลียร์แผล", "ล้างแคช", "clearboard") ──
    const clearRegex = /^(?:🧹\s*)?(ล้างกระดาน|เคลียร์กระดาน|ล้างแผล|เคลียร์แผล|ล้างแคช|เคลียร์แคช|clearboard|resetboard|clearcache)$/i;
    if (clearRegex.test(clean) || clearRegex.test(text)) {
      if (!(await isSenderLineAdmin(userId, env))) {
        const unauthFlex = generateNoticeFlex('ไม่มีสิทธิ์ใช้คำสั่งนี้', 'คำสั่งล้างกระดานใช้ได้เฉพาะแอดมิน', 'error');
        if (replyToken) await replyToLine(replyToken, unauthFlex, env, !isGroup);
        return;
      }
      const res = await clearAllPendingOrders(env);
      const clearFlex = generateNoticeFlex(
        'ล้างกระดานแล้ว',
        `ลบแผลรอคู่ ${res.cleared} รายการ กระดานพร้อมเริ่มรอบใหม่`,
        'success'
      );
      if (replyToken) {
        await replyToLine(replyToken, clearFlex, env, !isGroup);
      } else {
        await pushToLine(userId, clearFlex, env);
      }
      return;
    }

    // ── 2. Cancel Order ("ยกเลิก [orderNo]" or "ยกเลิก") ──
    const cancelRegex = /^(ยกเลิก|cancel)(?:\s*#?(\d{2,6}))?$/i;
    if (cancelRegex.test(clean) || cancelRegex.test(text)) {
      const match = text.match(cancelRegex) || clean.match(cancelRegex);
      let targetNo = match ? match[2] : null;

      if (!targetNo) {
        // Auto-find caller's latest pending open bet
        const pendingList = await getPendingOrdersList(env);
        const myPending = pendingList.find((o) => o.creatorId === profile.shortId);
        if (myPending) {
          targetNo = myPending.orderNumber;
        } else {
          const noOrderFlex = generateNoticeFlex('ไม่พบแผลที่ยกเลิกได้', 'คุณไม่มีแผลที่รอคู่อยู่', 'error', 'หรือพิมพ์ "ยกเลิก [เลขออเดอร์]" เช่น ยกเลิก 5189');
          await deliverPrivateNotice(userId, replyToken, groupId, noOrderFlex, env, profile.displayName, ctx);
          return;
        }
      }

      const cancelRes = await cancelOrder(targetNo, profile, env, ctx);
      if (cancelRes.success) {
        // Use the balance cancelOrder read back from the authoritative record,
        // not the profile snapshot this handler started with.
        const cancelFlex = generateOrderCancelFlex(targetNo, cancelRes.amount || 0, cancelRes.balance ?? profile.balance);
        await deliverPrivateNotice(userId, replyToken, groupId, cancelFlex, env, profile.displayName, ctx);
      } else {
        // Tapping ยกเลิก on a locked order again and again: tell them once.
        if (cancelRes.message !== LEDGER_UNAVAILABLE_TEXT
            && !(await firstGroupNotice(env, groupId, `cancel:${targetNo}:${profile.shortId}`))) return;
        const cancelErrFlex = generateNoticeFlex('ยกเลิกไม่ได้', cancelRes.message, 'error');
        await deliverPrivateNotice(userId, replyToken, groupId, cancelErrFlex, env, profile.displayName, ctx);
      }
      return;
    }

    // ── 3. Accept/Match Bet Commands ──
    // Formats supported:
    // A) "ต 695066 500", "ต #695066 500", "695066 500" (Order Number + Amount)
    const orderAndAmountRegex = /^(?:(ต|ติด|รับ|เค|ดีล)\s*)?#?(\d{4,6})\s+(\d+)(?:\s*(?:pt|แต้ม))?$/i;
    // B) "ต #695066", "ต 695066", "#695066" (Explicit Order Number)
    const explicitOrderRegex = /^(?:(ต|ติด|รับ|เค|ดีล)\s*)#?(\d{4,6})$/i;
    const hashOnlyRegex = /^#(\d{4,6})$/i;
    // C) "ต 500", "ต500", "ติด 200" (Keyword + Amount for latest pending bet)
    const keywordAndAmountRegex = /^(?:(ต|ติด|รับ|เค|ดีล)\s*)(\d{1,5})(?:\s*(?:pt|แต้ม))?$/i;
    // D) Just "ต", "ติด", "รับ", "ดีล" (Match latest pending bet full amount)
    const pureKeywordRegex = /^(ต|ติด|รับ|เค|ดีล)$/i;

    if (
      orderAndAmountRegex.test(text) ||
      hashOnlyRegex.test(text) ||
      explicitOrderRegex.test(text) ||
      keywordAndAmountRegex.test(text) ||
      pureKeywordRegex.test(clean)
    ) {
      let targetOrderNo: string | undefined;
      let matchAmt: number | undefined;

      if (orderAndAmountRegex.test(text)) {
        const match = text.match(orderAndAmountRegex)!;
        targetOrderNo = match[2];
        matchAmt = parseInt(match[3], 10);
      } else if (hashOnlyRegex.test(text)) {
        const match = text.match(hashOnlyRegex)!;
        targetOrderNo = match[1];
        matchAmt = undefined;
      } else if (explicitOrderRegex.test(text)) {
        const match = text.match(explicitOrderRegex)!;
        const numStr = match[2];
        // 6 digits or explicitly formatted with # is an order number
        if (numStr.length >= 6 || text.includes('#')) {
          targetOrderNo = numStr;
          matchAmt = undefined;
        } else {
          // An order number only while that order is live. Numbers are reused
          // and finished orders are kept for 30 days, so "ต 1000" (take 1000)
          // used to hit an old settled #1000 and answer "ตัดสินผลไปแล้ว".
          const exists = await getOrderRecord(numStr, env);
          const finishedAt = exists
            ? Number((exists as any).settledAt || (exists as any).refundedAt || (exists as any).cancelledAt
                || (exists as any).updatedAt || exists.createdAt) || 0
            : 0;
          const liveOrRecent = !!exists && (!FINISHED_ORDER_STATUSES.includes(String(exists.status))
            || Date.now() - finishedAt < RECENT_FINISHED_ORDER_MS);
          if (liveOrRecent && !takeableFrom(exists, groupId)) {
            // Another group's order: never read as a stake on this board, and
            // answered exactly like a missing order number (no status shown).
            targetOrderNo = numStr;
            matchAmt = undefined;
          } else if (exists && !FINISHED_ORDER_STATUSES.includes(String(exists.status))) {
            targetOrderNo = numStr;
            matchAmt = undefined;
          } else if (exists && Date.now() - finishedAt < RECENT_FINISHED_ORDER_MS) {
            // Ambiguous: most likely a tap on an older board card for #numStr,
            // which used to send a bare "ต 1234". Taking it as 1234 pt would
            // match a different order with real money, so ask instead.
            if (await firstGroupNotice(env, groupId, `ambiguous:${numStr}:${Number(exists.createdAt) || 0}:${profile.shortId}`)) {
              const askFlex = generateNoticeFlex(
                `แผล #${numStr} ปิดไปแล้ว`,
                `ถ้าต้องการรับดวล ${parseInt(numStr, 10).toLocaleString()} แต้มจากแผลล่าสุด พิมพ์ "ต ${numStr} แต้ม"`,
                'warning',
                'พิมพ์ "กระดานดวล" เพื่อดูแผลที่ยังว่าง'
              );
              await deliverPrivateNotice(userId, replyToken, groupId, askFlex, env, profile.displayName, ctx);
            }
            return;
          } else {
            // Treat as amount for latest open bet
            targetOrderNo = undefined;
            matchAmt = parseInt(numStr, 10);
          }
        }
      } else if (keywordAndAmountRegex.test(text)) {
        const match = text.match(keywordAndAmountRegex)!;
        targetOrderNo = undefined;
        matchAmt = parseInt(match[2], 10);
      } else if (pureKeywordRegex.test(clean)) {
        targetOrderNo = undefined;
        matchAmt = undefined;
      }

      await handleMatchOrder(targetOrderNo, matchAmt, profile, userId, groupId, replyToken, env, ctx);
      return;
    }

    // ── 4. Order Creation Formulas (e.g. "ล500", "ล 500", "ชล500", "+10ชล500", "300-350ล100") ──
    const betRegex = /^(?:([+-]?\d+)\s*)?(ช่างไล่|ช่างยัง|ช่างยั่ง|ช่างถอย|ชล|ชถ|ชย|ชต|ลง|ล|ยัง|ยั่ง|ย|ถอย|ถ|สูง|ต่ำ|ไล่)\s*(\d+)?(?:\s*(?:pt|แต้ม))?$/i;
    const rangeBetRegex = /^(\d+)\s*[-/]\s*(\d+)\s*(ช่างไล่|ช่างยัง|ช่างยั่ง|ช่างถอย|ชล|ชถ|ชย|ชต|ลง|ล|ยัง|ยั่ง|ย|ถอย|ถ|สูง|ต่ำ|ไล่)\s*(\d+)?(?:\s*(?:pt|แต้ม))?(?:\s*(ชตย))?$/i;

    // Thousands separators are stripped before matching. Players type "ชล1,000"
    // — it is how every other amount in this system is written, and the
    // deposit and withdrawal paths already accept it — but these two patterns
    // were tested against the raw text, so a comma made the whole message fall
    // through to "no match" with no explanation. Matching the normalised form
    // keeps one way of writing an amount across the whole OA.
    // `handleCreateOrder` re-derives its captures from the same normalised
    // string, so the comma can never survive into the parsed amount.
    const betText = text.replace(/,/g, '');

    // "ยัง", "ลง" and the "ช่าง…" words are everyday chat ("ยัง" = not yet,
    // "ช่างไล่!" is cheering). Bare, they would open a 500 pt order by default,
    // so these words only count as an order when a stake follows them.
    const bareChatWord = /^(ยัง|ลง|ช่างไล่|ช่างยัง|ช่างยั่ง|ช่างถอย)$/;

    // ชตย only means something on a self-opened range. On a quote order it
    // would be silently dropped, so tell the player instead of guessing.
    const chotoyStripped = betText.replace(/\s*ชตย$/, '');
    if (chotoyStripped !== betText && betRegex.test(chotoyStripped)) {
      const chotoyQuoteFlex = generateNoticeFlex(
        'ใส่ ชตย ไม่ได้กับราคาช่าง',
        'ชตย ใช้ได้เฉพาะตอนเปิดราคาเอง\nเช่น 300-350ล500 ชตย',
        'error'
      );
      await answerOrderRefusal(userId, replyToken, groupId, chotoyQuoteFlex, env, profile.displayName, ctx);
      return;
    }

    if ((betRegex.test(betText) && !bareChatWord.test(betText)) || rangeBetRegex.test(betText)) {
      await handleCreateOrder(betText, betRegex, rangeBetRegex, profile, userId, groupId, replyToken, env, ctx);
      return;
    }

    // ── 5. Admin Commands (e.g. "เปิด [ชื่อ]", "ปิดรอบ") ──
    // Only "เปิดรอบ <ชื่อ>". This used to accept any admin message starting
    // with เปิด or รอบ, so chat such as "รอบนี้ราคาดี" or "เปิดเลย" closed the
    // rocket on the board and opened a new one.
    const openRoundRegex = /^เปิดรอบ\s*(\S.{0,39})$/;
    if (openRoundRegex.test(text)) {
      if (!(await isSenderLineAdmin(userId, env))) {
        const unauthFlex = generateNoticeFlex('ไม่มีสิทธิ์ใช้คำสั่งนี้', 'คำสั่งเปิดรอบใช้ได้เฉพาะแอดมิน', 'error');
        if (replyToken) await replyToLine(replyToken, unauthFlex, env, !isGroup);
        return;
      }
      const match = text.match(openRoundRegex);
      const roundName = match ? match[1].trim() : 'รอบดวลสด';
      // Second layer: the rocket on the board must be finished or closed
      // (ปิดรับดวล) first, and any half-paid settlement completed.
      const curStr = await state(env).get('ACTIVE_ROUND');
      const cur = curStr ? JSON.parse(curStr) : null;
      const blocked = unfinishedSettlementBlock(cur)
        || (cur && cur.status === 'ACTIVE' && (await boardHasOrders(env))
          ? `บั้งไฟ "${cur.name || 'บั้งไฟสด'}" ยังเปิดรับดวลและมีแผลอยู่ — พิมพ์ "ปิดรับดวล" ก่อน แล้วค่อยเปิดรอบใหม่`
          : null);
      if (blocked) {
        const refuse = generateNoticeFlex('ยังเปิดรอบใหม่ไม่ได้', blocked, 'warning');
        if (replyToken) await replyToLine(replyToken, refuse, env, !isGroup);
        else await pushToLine(userId, refuse, env);
        return;
      }
      // Park the previous rocket first, exactly as the Admin Console does. This
      // used to overwrite ACTIVE_ROUND in place: the previous rocket's matched
      // orders stayed on the board and settled on the NEXT rocket's flight
      // time, and its unpriced pre-quote orders took the next rocket's quote.
      const parked = await parkCurrentRoundToInFlight(env, ctx, false);
      await state(env).put('ACTIVE_ROUND', JSON.stringify({
        roundId: newRoundId(),
        name: roundName,
        targetMin: 330,
        targetMax: 380,
        status: 'ACTIVE',
        isChotoy: false,
        quoteReleased: false,
        updatedAt: Date.now(),
      }));
      if (replyToken) {
        // The quote is not released yet, so no price is shown: plain ชล/ชถ
        // orders wait for it, and only self-priced ranges are live now.
        const parkedNote = parked.parkedRound
          ? `\nรอบก่อนหน้า (${parked.parkedRound.name}) ${parked.parkedRound.matchedOrders.length} คู่ รอตัดสินผลแยก`
          : '';
        const openFlex = generateNoticeFlex(
          `เปิดรอบ ${roundName}`,
          `เปิดรับดวลแล้ว รอแอดมินประกาศราคาช่าง\nเปิดราคาเองได้ เช่น 300-350ล500${parkedNote}`,
          'info'
        );
        await replyToLine(replyToken, openFlex, env, !isGroup);
      }
      return;
    }

    if (clean === 'ปิดรอบ' || clean === 'ปิดรับดวล' || clean === 'ล็อครอบ' || clean === '3-2-go' || clean === '32go') {
      if (!(await isSenderLineAdmin(userId, env))) {
        const unauthFlex = generateNoticeFlex('ไม่มีสิทธิ์ใช้คำสั่งนี้', 'คำสั่งปิดรอบใช้ได้เฉพาะแอดมิน', 'error');
        if (replyToken) await replyToLine(replyToken, unauthFlex, env, !isGroup);
        return;
      }
      const roundStr = await state(env).get('ACTIVE_ROUND');
      let roundName = 'รอบดวลสด';
      let quoteReleased = false;
      // A settled or voided rocket stays finished: flipping it back to CLOSED
      // made the next price continue the old rocket under its old id.
      const before = roundStr ? JSON.parse(roundStr) : null;
      if (isFinishedRound(before)) {
        const doneFlex = generateNoticeFlex('รอบนี้จบไปแล้ว', 'ไม่มีรอบที่เปิดรับดวลอยู่ — เปิดรอบใหม่ก่อน', 'warning');
        if (replyToken) await replyToLine(replyToken, doneFlex, env, !isGroup);
        else await pushToLine(userId, doneFlex, env);
        return;
      }
      if (roundStr) {
        const round = JSON.parse(roundStr) as RocketRound;
        round.status = 'CLOSED';
        roundName = round.name;
        quoteReleased = round.quoteReleased === true;
        await state(env).put('ACTIVE_ROUND', JSON.stringify(round));
      }
      // Same as the Admin Console's Final Call: with no quote announced, every
      // pre-quote order — matched ones included — is cancelled and both sides
      // refunded. This path used to skip that, leaving matched pre-quote orders
      // with no price to settle on.
      if (!quoteReleased) await cancelHeldPreQuoteOrders(env, ctx);
      const { cleared } = await clearAllPendingOrders(env, ctx);
      const closeFlex = generateNoticeFlex(
        `ปิดรับดวล ${roundName}`,
          `ล็อกรอบแล้ว ล้างแผลที่รอคู่ ${cleared} แผล\nรอประกาศผลการแข่งขัน`,
        'warning'
      );
      if (replyToken) {
        await replyToLine(replyToken, closeFlex, env, !isGroup);
      } else {
        await pushToLine(userId, closeFlex, env);
      }
      return;
    }

    // ── Admin: daily duel summary ("สรุปวันนี้", "สรุปผลวันนี้", "สรุปรายวัน") ──
    if (clean === 'สรุปวันนี้' || clean === 'สรุปผลวันนี้' || clean === 'สรุปรายวัน') {
      if (!(await isSenderLineAdmin(userId, env))) {
        const unauthFlex = generateNoticeFlex('ไม่มีสิทธิ์ใช้คำสั่งนี้', 'คำสั่งสรุปผลประจำวันใช้ได้เฉพาะแอดมิน', 'error');
        if (replyToken) await replyToLine(replyToken, unauthFlex, env, !isGroup);
        return;
      }
      const day = bangkokDay();
      const orders = await getDailySettledOrders(day, env);
      const summary = generateDailySummaryFlex(day, groupId ? ordersForGroup(orders, groupId) : orders);
      if (!(replyToken && (await replyToLine(replyToken, summary, env, !isGroup)))) {
        await pushToLine(groupId || userId, summary, env);
      }
      return;
    }

    // ── Fallback for Unrecognized Private Messages ──
    if (!isGroup) {
      const fallbackFlex = generateNoticeFlex(
        'Bangfai Commander',
        'เลือกรายการจากเมนูด้านล่าง',
        'info',
        'เช็คยอด • ฝากเงิน • บัญชีรับเงิน • กติกา • กระดานดวล'
      );
      await deliverPrivateNotice(userId, replyToken, null, fallbackFlex, env, profile.displayName, ctx);
      return;
    }
  }

  // ── Follow Event (User Adds or Unblocks Bot) ──
  if (event.type === 'follow' && userId) {
    const profile = await getOrCreatePlayerProfile(userId, env, ctx);
    const welcomeFlex = generateNoticeFlex(
      `ยินดีต้อนรับ ${profile.displayName}`,
      'เช็คยอด ฝากเงิน แจ้งบัญชีรับเงิน และดูกติกาได้จากเมนูด้านล่าง',
      'info'
    );
    await deliverPrivateNotice(userId, event.replyToken, null, welcomeFlex, env, profile.displayName, ctx);
    return;
  }

  // ── Image Message Handler (Slip Upload → auto-credit) ──
  if (event.type === 'message' && event.message?.type === 'image' && userId) {
    await handleSlipUpload(event, userId, env, ctx);
    return;
  }

  // ── Postback Event (from Button Click in LINE) ──
  if (event.type === 'postback' && event.postback?.data && userId) {
    const params = new URLSearchParams(event.postback.data);
    const action = params.get('action');
    if (action === 'match_order') {
      const orderNo = params.get('order_id') || '';
      const amount = parseInt(params.get('amount') || '0', 10);
      const profile = await getOrCreatePlayerProfile(userId, env, ctx);
      await handleMatchOrder(orderNo, amount || undefined, profile, userId, groupId, event.replyToken, env, ctx);
    }
  }
}

// ── Internal Business Handlers ──

async function handleCreateOrder(
  text: string,
  betRegex: RegExp,
  rangeBetRegex: RegExp,
  profile: PlayerProfile,
  userId: string,
  groupId: string | null,
  replyToken: string | undefined,
  env: Env,
  ctx?: ExecutionContext
): Promise<void> {
  let side: 'low' | 'high' = 'low';
  let amount = 500;
  let rangeMin = 330;
  let rangeMax = 380;
  let isCustom = false;
  let offsetDelta = 0;
  // ชตย: the player's own range is cancelled, and both sides refunded, if the
  // ช่าง announces a price for this rocket (see cancelChotoyOrdersOnQuote).
  let isChotoy = false;

  // Resolve target group for broadcasting order cards
  const storedActive = await state(env).get('ACTIVE_GROUP_ID');
  const activeGroupId = isUsableGroupId(storedActive) ? storedActive.trim() : null;
  const targetGroupId = groupId || activeGroupId || null;

  if (!targetGroupId) {
    const noGroupFlex = generateNoticeFlex(
      'ไม่พบกลุ่ม LINE',
      'ยังไม่มีกลุ่มที่เปิดใช้งาน ส่งคำสั่งนี้ในกลุ่มดวล',
      'warning'
    );
    await deliverPrivateNotice(
      userId,
      replyToken,
      null,
      noGroupFlex,
      env,
      profile.displayName,
      ctx
    );
    return;
  }

  // 1. Parallel fetch of ACTIVE_ROUND, PENDING_ORDERS_LIST, MATCHED_ORDERS_LIST & IN_FLIGHT_ROUNDS
  const [roundStr, pendingList, matchedList, inFlightRounds] = await Promise.all([
    state(env).get('ACTIVE_ROUND'),
    getPendingOrdersList(env),
    getMatchedOrdersList(env),
    getInFlightRounds(env),
  ]);
  let round = roundStr ? (JSON.parse(roundStr) as RocketRound) : null;
  let roundPinnable = round !== null;

  // Auto-initialise ONLY when there is no round at all (fresh install, or the key
  // was never written). This previously also revived VOID and RESOLVED rounds,
  // which meant a PLAYER placing an order could silently reopen a round the
  // admin had just voided — the lock undone by a bet arriving from the group.
  // Ending a round must require an explicit admin action ("เปิดรอบ" /
  // adminOpenRound); nothing a player does may reopen it.
  if (!round) {
    round = {
      roundId: newRoundId(),
      name: 'ช่างบั้งไฟสด',
      targetMin: 330,
      targetMax: 380,
      status: 'ACTIVE',
      isChotoy: false,
      quoteReleased: false,
      updatedAt: Date.now(),
    };
    if (ctx) {
      ctx.waitUntil(state(env).put('ACTIVE_ROUND', JSON.stringify(round)).catch(() => {}));
    } else {
      state(env).put('ACTIVE_ROUND', JSON.stringify(round)).catch(() => {});
    }
  }

  // Refuse orders on any round that is not open. Previously only 'CLOSED' was
  // checked, so VOID and RESOLVED rounds accepted bets until the block above
  // quietly revived them.
  if (round.status !== 'ACTIVE') {
    const closedFlex = generateNoticeFlex(
      'ปิดรับออเดอร์แล้ว',
      'รอบนี้ล็อกระหว่างการแข่งขัน รอเปิดรอบถัดไป',
      'warning'
    );
    await answerOrderRefusal(userId, replyToken, groupId, closedFlex, env, profile.displayName, ctx, true);
    return;
  }

  if (rangeBetRegex.test(text)) {
    const match = text.match(rangeBetRegex)!;
    rangeMin = parseInt(match[1], 10);
    rangeMax = parseInt(match[2], 10);
    const cmd = match[3];
    side = HIGH_SIDE_WORDS.includes(cmd) ? 'high' : 'low';
    amount = match[4] ? parseInt(match[4], 10) : 500;
    isCustom = true;
    isChotoy = Boolean(match[5]);
  } else if (betRegex.test(text)) {
    const match = text.match(betRegex)!;
    const cmd = match[2];
    side = HIGH_SIDE_WORDS.includes(cmd) ? 'high' : 'low';
    amount = match[3] ? parseInt(match[3], 10) : 500;
    if (match && match[1]) {
      const rawOffset = match[1].replace('+', '').trim();
      offsetDelta = parseInt(rawOffset, 10) || 0;
      if (!isValidQuoteOffset(offsetDelta)) {
        const offsetFlex = generateNoticeFlex(
          'ปรับราคาช่างไม่ถูกต้อง',
          `ปรับได้ตั้งแต่ ±1 ถึง ±${MAX_QUOTE_OFFSET} วินาที\nเช่น +3ชล · -7ชถ · +25ชล · -50ชถ`,
          'error'
        );
        await answerOrderRefusal(userId, replyToken, groupId, offsetFlex, env, profile.displayName, ctx);
        return;
      }
    }
  }

  if (amount < 50 || amount > 50000) {
    const limitFlex = generateNoticeFlex(
      'ยอดดวลไม่อยู่ในเกณฑ์',
      `ยอดดวลต้องอยู่ระหว่าง 50–50,000 pt\nคุณระบุ ${amount.toLocaleString()} pt`,
      'error'
    );
    await answerOrderRefusal(userId, replyToken, groupId, limitFlex, env, profile.displayName, ctx);
    return;
  }

  if (isCustom) {
    if (rangeMin >= rangeMax) {
      const rangeFlex = generateNoticeFlex(
        'ช่วงเวลาไม่ถูกต้อง',
        `ระบุจากต่ำไปสูง เช่น 300-350\nคุณระบุ ${rangeMin}-${rangeMax}`,
        'error'
      );
      await answerOrderRefusal(userId, replyToken, groupId, rangeFlex, env, profile.displayName, ctx);
      return;
    }
    if (rangeMax - rangeMin > 80) {
      const diff = rangeMax - rangeMin;
      const rangeSpanFlex = generateNoticeFlex(
        'ช่วงราคาห่างเกินไป',
        `ช่วงราคาห่างกันได้ไม่เกิน 80 วิ\nคุณระบุ ${rangeMin}-${rangeMax} (ห่าง ${diff} วิ)`,
        'error'
      );
      await answerOrderRefusal(userId, replyToken, groupId, rangeSpanFlex, env, profile.displayName, ctx);
      return;
    }
  }

  if (profile.balance < amount) {
    const needed = amount - profile.balance;
    const insufficientFlex = generateInsufficientBalanceFlex(profile.balance, needed);
    await deliverPrivateNotice(userId, replyToken, groupId, insufficientFlex, env, profile.displayName, ctx);
    return;
  }

  // 2. Order numbers already in use on the board, in matched orders and in flight.
  const existingNumbers = new Set<string>([
    ...pendingList.map((o) => o.orderNumber),
    ...matchedList.map((o) => o.orderNumber),
    ...inFlightRounds.flatMap((r) => (r.matchedOrders || []).map((o) => o.orderNumber)),
  ]);
  const pickOrderNumber = () => {
    let n = Math.floor(1000 + Math.random() * 9000).toString();
    for (let attempt = 0; attempt < 30 && existingNumbers.has(n); attempt++) {
      n = Math.floor(1000 + Math.random() * 9000).toString();
    }
    return n;
  };

  // 3-5. Build the order and commit it together with the stake debit and the
  // board entry, as ONE atomic step. These used to be three separate writes of
  // values computed from snapshots: two bets sent together both passed the
  // balance test and both debited from the same starting balance, and orders
  // created in the same second overwrote each other's PENDING_ORDERS_LIST
  // write — the stake was taken but the order vanished from the board, so it
  // could be neither matched nor refunded. Retried only on an order-number
  // collision or a quote released mid-flight.
  let newOrder!: Order;
  let isPreQuote = false;
  let committed: TxnResult | null = null;
  for (let attempt = 0; attempt < 5; attempt++) {
    const orderNumber = pickOrderNumber();
    const quoteReleased = !!(round && round.quoteReleased === true);
    // The ช่าง has already priced this rocket, so the ชตย condition has
    // already happened: the order would be cancelled the moment it opened.
    if (isChotoy && quoteReleased) {
      const chotoyLateFlex = generateNoticeFlex(
        'ช่างต่อยราคาแล้ว',
        `เปิดแผล ชตย ไม่ได้ ราคาช่าง ${round?.targetMin}-${round?.targetMax} วิ\nเล่นราคาช่างได้เลย เช่น ชล500 · ชถ500`,
        'warning'
      );
      await answerOrderRefusal(userId, replyToken, groupId, chotoyLateFlex, env, profile.displayName, ctx);
      return;
    }
    isPreQuote = !isCustom && !quoteReleased;
    newOrder = {
      orderNumber,
      creatorId: profile.shortId,
      creatorName: profile.displayName,
      creatorLineUserId: profile.lineUserId,
      side,
      amount,
      betType: isPreQuote ? 'pre_quote' : (isCustom ? 'custom_range' : 'range'),
      rangeMin: isPreQuote ? undefined : (isCustom ? rangeMin : ((round?.targetMin || 330) + offsetDelta)),
      rangeMax: isPreQuote ? undefined : (isCustom ? rangeMax : ((round?.targetMax || 380) + offsetDelta)),
      status: isPreQuote ? 'pending_hold' : 'pending_match',
      groupId: targetGroupId,
      userTypedCmd: text,
      rocketName: round?.name || null,
      roundId: round?.roundId ?? null,
      // Kept on every ราคาช่าง order, so a corrected price can move it (see
      // reRangeBandOrdersOnRequote). A player's own range has no offset.
      offset: isCustom ? undefined : offsetDelta,
      ...(isCustom && isChotoy ? { isChotoy: true } : {}),
      createdAt: Date.now(),
      id: `bet_${orderNumber}`,
      playerLowId: side === 'low' ? profile.shortId : null,
      playerLowName: side === 'low' ? profile.displayName : null,
      playerHighId: side === 'high' ? profile.shortId : null,
      playerHighName: side === 'high' ? profile.displayName : null,
    };

    const res = await ledger(env, {
      // The round is re-checked inside the commit: a Final Call landing while
      // this message was in flight must still refuse it, and a quote released
      // in the meantime must not leave a pre-quote order stranded on hold.
      // Not pinned on the very first order of a fresh install: the auto-created
      // round above is still being written in the background.
      round: { expectStatus: ['ACTIVE'], expectQuoteReleased: quoteReleased, ...(roundPinnable && round?.roundId ? { expectRoundId: round.roundId } : {}) },
      orders: [{ orderNumber, create: newOrder }],
      // The stake comes from the account this message was read for: one
      // deleted and opened again while the message waited is a different
      // account and is not charged (R48-02).
      balances: [{ shortId: profile.shortId, lineUserId: profile.lineUserId, delta: -amount, requireSufficient: true, expectAccount: accountRefOf(profile) }],
      lists: [{ key: 'PENDING_ORDERS_LIST', op: 'upsert', orderNumber }],
    }, ctx);

    if (res.ok) { committed = res; break; }
    if (res.reason === 'order_exists') { existingNumbers.add(orderNumber); continue; }
    if (res.reason === 'round_changed' && res.current) { round = res.current as RocketRound; roundPinnable = true; continue; }

    let failFlex: any;
    if (res.reason === 'round_closed') {
      failFlex = generateNoticeFlex(
        'ปิดรับออเดอร์แล้ว',
      'รอบนี้ล็อกระหว่างการแข่งขัน รอเปิดรอบถัดไป',
        'warning'
      );
    } else if (res.reason === 'insufficient') {
      const have = Number(res.current?.balance) || 0;
      failFlex = generateInsufficientBalanceFlex(have, amount - have);
    } else if (res.reason === 'stale_account') {
      failFlex = generateNoticeFlex('เปิดแผลไม่สำเร็จ', STALE_ACCOUNT_BET_TEXT, 'warning');
    } else {
      failFlex = generateNoticeFlex('เปิดแผลไม่สำเร็จ', LEDGER_UNAVAILABLE_TEXT, 'warning');
    }
    if (res.reason === 'insufficient' || res.reason === 'stale_account') {
      await deliverPrivateNotice(userId, replyToken, groupId, failFlex, env, profile.displayName, ctx);
    } else {
      await answerOrderRefusal(userId, replyToken, groupId, failFlex, env, profile.displayName, ctx, res.reason === 'round_closed');
    }
    return;
  }
  if (!committed) {
    await answerOrderRefusal(userId, replyToken, groupId,
      generateNoticeFlex('เปิดแผลไม่สำเร็จ', LEDGER_UNAVAILABLE_TEXT, 'warning'), env, profile.displayName, ctx);
    return;
  }
  const orderNumber = newOrder.orderNumber;
  profile.balance = balanceAfter(committed, profile.shortId) ?? profile.balance - amount;

  // 6. Generate Group Flex Card in-memory (< 0.1ms)
  const flexCard = generateOrderFlex(newOrder);

  let cardDispatched = false;
  if (groupId) {
    // ── Order created in LINE Group: Dispatch directly to the Group Chat ──
    if (replyToken) {
      cardDispatched = await replyToLine(replyToken, flexCard, env, false);
    }
    if (!cardDispatched && targetGroupId) {
      const pushRes = await pushToLine(targetGroupId, flexCard, env);
      cardDispatched = !!pushRes.success;
    }

    // STRICT USER RULE: Never send private DM confirmation when order is created in a LINE Group.
    // The group received the Order Flex card. Sending DM wastes monthly LINE push quota.
  } else {
    // ── Order created in 1-on-1 private chat (DM): ──
    // 1) Broadcast Order Flex to the main Group
    if (targetGroupId) {
      if (ctx) {
        ctx.waitUntil(pushToLine(targetGroupId, flexCard, env).catch((e) => console.error(e)));
      } else {
        pushToLine(targetGroupId, flexCard, env).catch(() => {});
      }
    }

    // 2) Send private confirmation to the player in DM
    const confirmFlex = isPreQuote
      ? generateNoticeFlex(
          `ออเดอร์ #${orderNumber} รอราคาช่าง`,
          `หักเครดิต ${amount.toLocaleString()} pt แล้ว\nลงกระดานอัตโนมัติเมื่อแอดมินประกาศราคา`,
          'info'
        )
      : generateNoticeFlex(
          `เปิดแผล #${orderNumber} แล้ว`,
          `${newOrder.userTypedCmd || ''} · หักเครดิต ${amount.toLocaleString()} pt\nยอดคงเหลือ ${profile.balance.toLocaleString()} pt`,
          'out'
        );

    if (replyToken) {
      await replyToLine(replyToken, confirmFlex, env, true);
    } else if (userId && userId.startsWith('U')) {
      if (ctx) {
        ctx.waitUntil(pushToLine(userId, confirmFlex, env).catch((e) => console.error(e)));
      } else {
        pushToLine(userId, confirmFlex, env).catch(() => {});
      }
    }
  }

  if (ctx) {
    ctx.waitUntil(
      state(env).put(
        'LAST_ORDER_CREATE_DEBUG',
        JSON.stringify({
          orderNumber,
          cmd: text,
          amount,
          userId,
          groupId,
          targetGroupId,
          cardDispatched,
          time: new Date().toISOString(),
        })
      ).catch(() => {})
    );
  }
}

/** The one reply for an order number this player cannot see: missing, or another group's. */
function notFoundFlex(orderNo: string | undefined): any {
  const msg = orderNo ? `ไม่พบออเดอร์ #${orderNo}` : 'ยังไม่มีแผลรอคู่ พิมพ์ ชล หรือ ชถ ในกลุ่มเพื่อเปิดแผลใหม่';
  return generateMatchMismatchFlex(orderNo, msg, 'พิมพ์ "ต <เลขออเดอร์>" เพื่อรับแผลที่ยังว่าง');
}

async function handleMatchOrder(
  orderNo: string | undefined,
  matchAmt: number | undefined,
  profile: PlayerProfile,
  userId: string,
  groupId: string | null,
  replyToken: string | undefined,
  env: Env,
  ctx?: ExecutionContext
): Promise<void> {
  const roundStr = await state(env).get('ACTIVE_ROUND');
  const round = roundStr ? (JSON.parse(roundStr) as RocketRound) : null;
  if (round && round.status !== 'ACTIVE') {
    const closedFlex = generateNoticeFlex(
      'ปิดรับดวลแล้ว',
      'รอบนี้ล็อกระหว่างการแข่งขัน รอเปิดรอบถัดไป',
      'warning'
    );
    await answerOrderRefusal(userId, replyToken, groupId, closedFlex, env, profile.displayName, ctx, true);
    return;
  }

  const resolvedNo = await resolveOrderNumber(orderNo, profile.shortId, env, groupId);
  const found = resolvedNo ? await getOrderRecord(resolvedNo, env) : null;
  // An order from another group gets the very same reply as a missing one,
  // so this group learns nothing about the other board.
  const order = found && takeableFrom(found, groupId) ? found : null;
  if (!resolvedNo || !order) {
    await deliverPrivateNotice(userId, replyToken, groupId, notFoundFlex(orderNo || resolvedNo || undefined), env, profile.displayName, ctx);
    return;
  }

  // A pre-quote order (pending_hold) IS matchable before the price is announced.
  // It has no range yet; it is confirmed when the admin sends the quote, and
  // cancelled with both sides refunded if the admin never sends one. So it must
  // not be rejected here the way a cancelled order is.
  const isPreQuoteHeld = order.status === 'pending_hold' && order.betType === 'pre_quote';
  // One refusal per player per order (the number is reused later, so the
  // order's createdAt is part of the key).
  const orderNoticeKey = `order:${resolvedNo}:${Number(order.createdAt) || 0}:${profile.shortId}`;
  if (order.status !== 'pending_match' && !isPreQuoteHeld) {
    // The two players of a matched order already have the match card; a
    // second tap from either of them gets no reply at all.
    const isMatched = order.status === 'matched' || order.status === 'matched_paired';
    if (isMatched && (order.matcherId === profile.shortId || order.creatorId === profile.shortId)) return;
    if (!(await firstGroupNotice(env, groupId, orderNoticeKey))) return;
    // Each status gets its own explanation. This used to be a two-way ternary
    // that called everything which was not `matched` "cancelled" — so an order
    // merely WAITING for the rocket price to be announced was reported as
    // cancelled. Players were tapping a live order and being told it no longer
    // existed.
    let reason: string;
    let hint: string;
    if (order.status === 'matched' || order.status === 'matched_paired') {
      reason = 'แผลนี้มีคู่ดวลแล้ว';
      hint = 'พิมพ์ "กระดานดวล" เพื่อดูแผลที่ยังว่าง';
    } else if (order.status === 'settled' || order.status === 'resolved') {
      reason = 'แผลนี้ตัดสินผลไปแล้ว';
      hint = 'พิมพ์ "กระดานดวล" เพื่อดูแผลที่ยังว่าง';
    } else {
      reason = 'แผลนี้ถูกยกเลิกไปแล้ว';
      hint = 'พิมพ์ "กระดานดวล" เพื่อดูแผลที่ยังว่าง';
    }
    await deliverPrivateNotice(userId, replyToken, groupId, generateMatchMismatchFlex(resolvedNo, reason, hint), env, profile.displayName, ctx);
    return;
  }

  if (order.creatorId === profile.shortId) {
    if (!(await firstGroupNotice(env, groupId, orderNoticeKey))) return;
    await deliverPrivateNotice(userId, replyToken, groupId, generateMatchMismatchFlex(resolvedNo, 'รับแผลของตัวเองไม่ได้', 'เลือกแผลของผู้เล่นอื่น'), env, profile.displayName, ctx);
    return;
  }

  // ── Partial match validation ──
  //
  // A matcher may take any portion of an open order, not only the whole thing.
  // This port previously rejected anything but an exact match, which silently
  // removed the partial-match feature the board advertises: the GAS reference
  // enforced these rules (Code.gs ~2255):
  //
  //   * at least 100pt — below that the match is not worth the round trip
  //   * at least 20% of the order — stops five 100pt players fragmenting a
  //     500pt order into dust, and keeps the remainder worth offering
  //   * never more than the order amount — the remainder belongs to the
  //     creator, not the matcher
  const MIN_MATCH_POINTS = 100;
  const MIN_MATCH_RATIO = 0.20;

  // The floors only limit a PARTIAL take. An order can be opened from 50 pt, and
  // its card's full-take button sends "ต <no> <amount>": with the floors applied
  // to that too, an order under 100 pt could never be taken from its own card.
  if (matchAmt !== undefined && matchAmt !== Number(order.amount)) {
    if (matchAmt < MIN_MATCH_POINTS) {
      const msg = `ยอดดวลขั้นต่ำคือ ${MIN_MATCH_POINTS.toLocaleString()} pt (คุณระบุ ${matchAmt.toLocaleString()} pt)`;
      await deliverPrivateNotice(userId, replyToken, groupId, generateMatchMismatchFlex(resolvedNo, msg, `พิมพ์ "ต <เลข order> <ยอด>" โดยยอดไม่ต่ำกว่า ${MIN_MATCH_POINTS} pt`), env, profile.displayName, ctx);
      return;
    }
    const minRatio = Math.max(MIN_MATCH_POINTS, Math.round(order.amount * MIN_MATCH_RATIO));
    if (matchAmt < minRatio) {
      const msg = `รับได้ขั้นต่ำ ${Math.round(MIN_MATCH_RATIO * 100)}% ของแผล คือ ${minRatio.toLocaleString()} pt (คุณระบุ ${matchAmt.toLocaleString()} pt)`;
      await deliverPrivateNotice(userId, replyToken, groupId, generateMatchMismatchFlex(resolvedNo, msg, `พิมพ์ "ต ${resolvedNo} ${minRatio.toLocaleString()}" หรือมากกว่า สูงสุด ${order.amount.toLocaleString()} pt`), env, profile.displayName, ctx);
      return;
    }
    if (matchAmt > order.amount) {
      const msg = `ยอดรับดวล (${matchAmt.toLocaleString()} pt) เกินยอดของ Order #${resolvedNo} (รับได้สูงสุด ${order.amount.toLocaleString()} pt)`;
      await deliverPrivateNotice(userId, replyToken, groupId, generateMatchMismatchFlex(resolvedNo, msg, `พิมพ์ "ต ${resolvedNo} <ยอด>" โดยยอดไม่เกิน ${order.amount.toLocaleString()} pt`), env, profile.displayName, ctx);
      return;
    }
  }

  // The portion this matcher actually takes. Undefined = take the whole order.
  const effectiveAmt = matchAmt !== undefined ? matchAmt : order.amount;
  const isPartial = effectiveAmt < order.amount;
  const remainingAmount = order.amount - effectiveAmt;
  if (profile.balance < effectiveAmt) {
    const needed = effectiveAmt - profile.balance;
    const msg = `เครดิตไม่พอ (มี ${profile.balance.toLocaleString()} pt | ขาด ${needed.toLocaleString()} pt)`;
    await deliverPrivateNotice(userId, replyToken, groupId, generateMatchMismatchFlex(resolvedNo, msg, 'พิมพ์ "ฝากเงิน" เพื่อเติมเครดิต'), env, profile.displayName, ctx);
    return;
  }

  // ── Commit the match ──
  //
  // One atomic step: the order must still be open, unchanged, and not the
  // matcher's own; the matcher must still have the credit; then the matcher is
  // debited, any untaken remainder goes back to the creator, and the order
  // moves from the pending board to the matched list. The checks above used a
  // snapshot and are only a fast path for a friendly message.
  //
  // This replaces a separate MATCH claim followed by independent writes. That
  // claim did stop two matchers taking one order, but nothing stopped the
  // creator's "ยกเลิก" (or an admin cancel) running in between: the creator was
  // refunded while the matcher was charged for an order that was then
  // overwritten back to "matched".
  const originalAmount = order.amount;
  const matchedAt = Date.now();
  const matchPatch: Partial<Order> = {
    amount: effectiveAmt,
    status: 'matched',
    matcherId: profile.shortId,
    matcherName: profile.displayName,
    matcherLineUserId: profile.lineUserId,
    matchedAt,
    // Both players named on the record: the creator keeps their side, the
    // matcher takes the other. The P2P report and the admin portal read these.
    playerLowId: order.side === 'low' ? order.creatorId : profile.shortId,
    playerLowName: order.side === 'low' ? order.creatorName : profile.displayName,
    playerHighId: order.side === 'high' ? order.creatorId : profile.shortId,
    playerHighName: order.side === 'high' ? order.creatorName : profile.displayName,
  };

  // Bound to the current rocket: the round must still be the one read above,
  // and the order must belong to it. An order carried over from a previous
  // rocket can otherwise be matched now and settle on this rocket's time.
  const roundId = round?.roundId;
  const res = await ledger(env, {
    round: { expectStatus: ['ACTIVE'], ...(roundId ? { expectRoundId: roundId } : {}) },
    orders: [{
      orderNumber: resolvedNo,
      expectCreatedAt: Number(order.createdAt) || 0,
      expectStatus: ['pending_match', 'pending_hold'],
      // Orders from before round IDs carry none and are not pinned.
      // A group take also pins the order's group, checked again inside the commit.
      ...((roundId && order.roundId) || groupId
        ? { expectFields: { ...(roundId && order.roundId ? { roundId } : {}), ...(groupId ? { groupId } : {}) } }
        : {}),
      expectAmount: originalAmount,
      rejectCreatorId: profile.shortId,
      patch: matchPatch as Record<string, unknown>,
      // The creator was charged the full order when it opened; the part nobody
      // took goes straight back to them.
      credits: isPartial && remainingAmount > 0 ? [{ who: 'creator', delta: remainingAmount }] : [],
    }],
    // As above: only the account this message was read for (R48-02).
    balances: [{ shortId: profile.shortId, lineUserId: profile.lineUserId, delta: -effectiveAmt, requireSufficient: true, expectAccount: accountRefOf(profile) }],
    lists: [
      { key: 'PENDING_ORDERS_LIST', op: 'remove', orderNumber: resolvedNo },
      { key: 'MATCHED_ORDERS_LIST', op: 'upsert', orderNumber: resolvedNo },
    ],
  }, ctx);

  if (!res.ok) {
    let msg: string;
    let hint = 'พิมพ์ "กระดานดวล" เพื่อดูแผลที่ยังว่าง';
    const curStatus = res.current?.status;
    // A double tap: the first tap matched this order a moment ago, so the
    // second one finds it taken by this same player. Nothing to tell them.
    if (res.reason === 'order_status' && res.current?.matcherId === profile.shortId) return;
    // The order is gone or was never takeable: same once-per-order rule as above.
    if (['order_status', 'own_order', 'order_field'].includes(String(res.reason))
        && !(await firstGroupNotice(env, groupId, orderNoticeKey))) return;
    if (res.reason === 'stale_account') {
      msg = STALE_ACCOUNT_BET_TEXT;
    } else if (res.reason === 'round_closed') {
      await answerOrderRefusal(userId, replyToken, groupId,
        generateNoticeFlex('ปิดรับดวลแล้ว', 'รอบนี้ล็อกระหว่างการแข่งขัน รอเปิดรอบถัดไป', 'warning'), env, profile.displayName, ctx, true);
      return;
    } else if (res.reason === 'round_changed') {
      msg = 'เปลี่ยนรอบบั้งไฟระหว่างทำรายการ กรุณาลองใหม่';
    } else if (res.reason === 'order_field' && groupId && res.current?.groupId !== groupId) {
      await deliverPrivateNotice(userId, replyToken, groupId, notFoundFlex(orderNo || resolvedNo), env, profile.displayName, ctx);
      return;
    } else if (res.reason === 'order_field') {
      msg = 'แผลนี้เป็นของบั้งไฟรอบก่อน รับดวลในรอบนี้ไม่ได้';
    } else if (res.reason === 'order_status' && (curStatus === 'matched' || curStatus === 'matched_paired')) {
      msg = 'แผลนี้ถูกรับไปโดยผู้เล่นอื่นแล้ว';
    } else if (res.reason === 'order_status') {
      msg = 'แผลนี้ถูกยกเลิกไปแล้ว';
    } else if (res.reason === 'own_order') {
      msg = 'รับแผลของตัวเองไม่ได้';
      hint = 'เลือกแผลของผู้เล่นอื่น';
    } else if (res.reason === 'insufficient') {
      const have = Number(res.current?.balance) || 0;
      msg = `เครดิตไม่พอ (มี ${have.toLocaleString()} pt | ขาด ${(effectiveAmt - have).toLocaleString()} pt)`;
      hint = 'พิมพ์ "ฝากเงิน" เพื่อเติมเครดิต';
    } else if (res.reason === 'order_amount' || res.reason === 'order_replaced') {
      msg = 'แผลนี้มีการเปลี่ยนแปลงระหว่างทำรายการ กรุณาลองใหม่';
    } else {
      msg = LEDGER_UNAVAILABLE_TEXT;
    }
    await deliverPrivateNotice(userId, replyToken, groupId, generateMatchMismatchFlex(resolvedNo, msg, hint), env, profile.displayName, ctx);
    return;
  }

  Object.assign(order, res.orders[resolvedNo] || matchPatch);
  profile.balance = balanceAfter(res, profile.shortId) ?? profile.balance - effectiveAmt;
  const remainderRefunded = isPartial ? remainingAmount : 0;

  // Generate match card
  const matchFlex = generateMatchNotificationFlex(order);

  // Match notification: NEVER send to LINE Group. Send ONLY to DM of both creator and matcher.
  const creatorLineId = (await lineIdForShort(env, order.creatorId)) || order.creatorLineUserId;
  const matchPromises: Promise<any>[] = [];

  if (!groupId && replyToken) {
    // Matched directly inside 1-on-1 DM: reply in DM (with push fallback)
    matchPromises.push(
      replyToLine(replyToken, matchFlex, env, true).then((ok) => {
        if (!ok && userId && userId.startsWith('U')) {
          return pushToLine(userId, matchFlex, env);
        }
      })
    );
  } else if (userId && userId.startsWith('U')) {
    // Matched from LINE Group (or DM without replyToken): push directly to matcher's DM
    matchPromises.push(pushToLine(userId, matchFlex, env));
  }

  // Push match card to creator's DM
  if (creatorLineId && creatorLineId !== userId) {
    matchPromises.push(pushToLine(creatorLineId, matchFlex, env));
  }

  // Tell the creator what happened to the rest of their points. They were
  // charged the full amount when the order opened, so silence here leaves them
  // thinking 500pt is still riding on this order when in fact only the matched
  // portion is — and that 300pt is already back in their balance.
  if (isPartial && creatorLineId) {
    const remainderFlex = generateNoticeFlex(
      `ออเดอร์ #${resolvedNo} ถูกรับบางส่วน`,
      `รับไป ${effectiveAmt.toLocaleString()} จาก ${originalAmount.toLocaleString()} pt\n` +
      `ส่วนที่ไม่ถูกรับ ${remainderRefunded.toLocaleString()} pt คืนเข้ากระเป๋าคุณแล้ว`,
      'in',
      'ต้องการเล่นต่อ เปิดแผลใหม่ได้ทันที'
    );
    matchPromises.push(pushToLine(creatorLineId, remainderFlex, env));
  }

  if (ctx) {
    ctx.waitUntil(Promise.all(matchPromises));
  } else {
    await Promise.all(matchPromises);
  }
}

/** Why a matched order cannot be cancelled. Sent to the player's DM, never the group. */
export const MATCHED_ORDER_LOCKED_TEXT = (orderNo: string) =>
  `ออเดอร์ #${orderNo} ต่อติดแล้วและถูกล็อก ยกเลิกไม่ได้\nรอประกาศผลตามเวลาบั้งไฟ`;

async function cancelOrder(
  orderNo: string,
  profile: PlayerProfile,
  env: Env,
  ctx?: ExecutionContext
): Promise<{ success: boolean; message: string; amount?: number; balance?: number }> {
  const resolvedNo = await resolveOrderNumber(orderNo, null, env);
  if (!resolvedNo) return { success: false, message: `ไม่พบออเดอร์ #${orderNo}` };

  const order = await getOrderRecord(resolvedNo, env);
  if (!order) return { success: false, message: `ไม่พบออเดอร์ #${resolvedNo}` };

  // A matched order is locked for everyone — creator, matcher, or anyone
  // tapping the card's Cancel button — so this is checked before ownership:
  // the matcher used to be told only "not your order".
  if (order.status === 'matched' || order.status === 'matched_paired') {
    return { success: false, message: MATCHED_ORDER_LOCKED_TEXT(resolvedNo) };
  }
  if (order.creatorId !== profile.shortId) {
    return { success: false, message: 'ยกเลิกได้เฉพาะเจ้าของแผล' };
  }
  if (order.status !== 'pending_match' && order.status !== 'pending_hold') {
    return { success: false, message: `ออเดอร์ #${resolvedNo} อยู่ในสถานะ ${order.status} ยกเลิกไม่ได้` };
  }

  // The checks above are only for a friendly message. The refund re-checks the
  // stored order — still unmatched, still this player's — in the same atomic
  // step that credits the stake, so a match or an admin cancel arriving at the
  // same moment cannot also go through.
  const refund = await refundOrderOnce(order, env, ctx, 'player_cancel', {
    allowedStatuses: ['pending_match', 'pending_hold'],
    expectCreatorId: profile.shortId,
  });

  if (!refund.refunded) {
    const now = refund.order?.status;
    if (refund.reason === 'claim_unavailable') {
      return { success: false, message: LEDGER_UNAVAILABLE_TEXT };
    }
    if (now === 'matched' || now === 'matched_paired') {
      return { success: false, message: MATCHED_ORDER_LOCKED_TEXT(resolvedNo) };
    }
    return {
      success: false,
      message: `ออเดอร์ #${resolvedNo} ถูกยกเลิกไปแล้ว คืนเครดิตครั้งแรกเรียบร้อย`,
    };
  }

  const currentBalance = refund.newCreatorBalance ?? profile.balance + refund.amount;
  return {
    success: true,
    amount: refund.amount,
    balance: currentBalance,
    message: `ยกเลิกออเดอร์ #${resolvedNo} แล้ว คืน +${refund.amount.toLocaleString()} pt\nยอดคงเหลือ ${currentBalance.toLocaleString()} pt`,
  };
}

/**
 * A player sent a slip image.
 *
 * The slip is the source of truth: the amount credited is the amount the slip
 * proves, not anything the player typed beforehand. This replaces a stub that
 * created a transaction with `requestedAmount: 1000` hardcoded and always
 * escalated it to an admin.
 *
 * A picture without a slip QR is not a deposit and is left out. Every other
 * failure lands in the Admin Console with the reason attached, so a slip the scanner cannot read is still a deposit the operator can settle —
 * the player is never left with money transferred and nothing to show for it.
 */
async function handleSlipUpload(
  event: LineEvent,
  userId: string,
  env: Env,
  ctx?: ExecutionContext
): Promise<void> {
  const profile = await getOrCreatePlayerProfile(userId, env, ctx);
  const messageId = event.message?.id || '';
  const groupId = event.source?.groupId || null;
  const replyToken = event.replyToken;

  const nowStr = new Date().toLocaleTimeString('th-TH', { timeZone: 'Asia/Bangkok', hour12: false });
  // Random part from the platform CSPRNG: 900 suffixes per millisecond could repeat.
  const txId = `TX${Date.now().toString(36).toUpperCase()}${crypto.randomUUID().replace(/-/g, '').slice(0, 10).toUpperCase()}`;

  // `verifiedAmount` is passed only for a slip the scanner verified but the
  // ledger could not credit: the entry then carries the amount the slip proves,
  // so the admin's Approve credits it (it used to be 0 and credit nothing).
  const escalate = async (
    detail: string,
    playerMessage: string,
    slipRef = '',
    verifiedAmount = 0,
    slipRetry?: Transaction['slipRetry'],
    title = 'ได้รับสลิปแล้ว · รอแอดมินตรวจ',
    extra: Partial<Transaction> = {}
  ) => {
    const tx: Transaction = {
      id: txId,
      playerId: profile.shortId,
      lineUserId: profile.lineUserId,
      playerName: profile.displayName,
      requestedAmount: verifiedAmount > 0 ? verifiedAmount : 0,
      actualAmount: 0,
      slipRef: slipRef || messageId,
      status: 'escalated',
      reviewReason: detail,
      ...(verifiedAmount > 0 && slipRef ? { slipVerified: true } : {}),
      ...(messageId ? { messageId } : {}),
      ...(slipRetry ? { slipRetry } : {}),
      // Every held slip records the account it arrived for, so approving it
      // later cannot credit an account deleted and opened again since
      // (R44-02). Only the retry entries used to carry it.
      accountRef: accountRefOf(profile),
      ...extra,
      timestamp: nowStr,
      type: 'deposit',
      createdAt: Date.now(),
    };
    await addTransaction(tx, env, ctx);
    await deliverPrivateNotice(
      userId,
      replyToken,
      groupId,
      generateNoticeFlex(
        title,
        playerMessage,
        extra.status === 'rejected' ? 'error' : 'warning',
        extra.status === 'rejected' || hasPayoutAccount(profile) ? undefined : 'ส่งเลขบัญชีรับเงินด้วย: ธนาคาร เลขบัญชี ชื่อบัญชี'
      ),
      env,
      profile.displayName,
      ctx
    );
  };

  // Scanning takes a few seconds. In the private chat LINE's own "typing"
  // animation shows meanwhile, not a message: the reply token works once and
  // replies are free, while a push counts against the monthly quota. Spending
  // the token on "checking…" meant the result was lost once the quota ran out.
  if (!groupId) await showTyping(userId, env);

  const scan = await scanSlipImage(messageId, env);

  // Not a slip: no deposit entry, no re-checks. A picture sent in the player's
  // own chat stays there for the admin to see.
  if (!scan.ok && scan.notSlip) {
    if (!groupId) {
      await deliverPrivateNotice(
        userId, replyToken, groupId,
        generateNoticeFlex('ไม่พบ QR ของสลิปในรูปนี้', scan.message, 'info'),
        env, profile.displayName, ctx
      );
    }
    return;
  }

  if (!scan.ok) {
    if (scan.retryable && messageId) {
      // Usually a Bangkok Bank transfer sent seconds ago: the bank has not
      // published it yet. retryPendingSlips() checks the same image again and
      // credits it; the admin only gets it if every retry fails.
      await escalate(
        `${scan.detail} — auto re-check scheduled (${SLIP_RETRY_AFTER_MIN.join(', ')} min)`,
        'ธนาคารยังไม่ยืนยันรายการนี้ (ธนาคารกรุงเทพมักช้ากว่าปกติไม่กี่นาที)\n' +
          `ระบบจะตรวจซ้ำและเติมเครดิตให้อัตโนมัติภายใน ${SLIP_RETRY_AFTER_MIN[SLIP_RETRY_AFTER_MIN.length - 1]} นาที\n` +
          'ไม่ต้องส่งสลิปซ้ำ',
        '',
        0,
        { attempts: 0, nextAt: Date.now() + SLIP_RETRY_AFTER_MIN[0] * 60_000 },
        'ได้รับสลิปแล้ว · รอธนาคารยืนยัน',
        { accountRef: accountRefOf(profile) }
      );
      return;
    }
    if (scan.invalid) {
      // Paid to someone else's account: recorded as rejected, no credit.
      await escalate(scan.detail, scan.message, scan.refCode || '', 0, undefined, 'สลิปไม่ถูกต้อง · ไม่เติมเครดิต',
        { status: 'rejected', slipInvalid: true });
      return;
    }
    await escalate(scan.detail, scan.message, scan.refCode || '');
    return;
  }

  // GUARD 3 — the same slip must never credit twice.
  //
  // The player re-sending a slip, LINE redelivering the webhook, or two uploads
  // racing would all otherwise credit the same reference again. The claim on
  // the slip reference, the credit and the ledger entry are one atomic step:
  // previously the claim was taken first and the credit written separately, so
  // a failure in between burned the slip with nothing credited and no record.
  const tx: Transaction = {
    id: txId,
    playerId: profile.shortId,
    lineUserId: profile.lineUserId,
    playerName: profile.displayName,
    requestedAmount: scan.amount,
    actualAmount: scan.amount,
    slipRef: scan.refCode,
    status: 'success',
    reviewReason: `Auto-approved via slip scanner. Ref: ${scan.refCode}`,
    timestamp: nowStr,
    type: 'deposit',
    createdAt: Date.now(),
  };
  const credit = await ledger(env, {
    // Exact + alias claims, kept 400 days (see slipRef.ts).
    claims: slipClaims(scan.refCode, {
      amount: scan.amount,
      playerId: profile.shortId,
      lineUserId: profile.lineUserId,
      messageId,
      at: Date.now(),
    }),
    // Credited only to the account the slip arrived for: one deleted and
    // opened again while the slip was being read is a different account, and
    // the slip waits for a person with its scan kept (R42-01).
    balances: [{ shortId: profile.shortId, lineUserId: profile.lineUserId, delta: scan.amount, expectAccount: accountRefOf(profile) }],
    transactions: [{ id: txId, insert: tx }],
  }, ctx);

  if (!credit.ok) {
    if (credit.reason === 'claimed') {
      await escalate(
        `Duplicate slip reference ${scan.refCode} — already submitted before`,
        `สลิปนี้เคยใช้แล้ว จึงไม่เติมเครดิตซ้ำ\nเลขอ้างอิง ${scan.refCode}\nหากไม่ถูกต้อง แจ้งแอดมิน`,
        scan.refCode,
        0,
        undefined,
        undefined,
        { slipDuplicate: true }
      );
    } else {
      // Nothing was credited and the slip was not consumed; hand it to an admin.
      await escalate(
        `Slip ${scan.refCode} verified (${scan.amount}) but auto-credit failed: ${credit.reason} — approve manually`,
        'เติมเครดิตอัตโนมัติไม่ได้ในขณะนี้ แอดมินจะตรวจและเติมให้',
        scan.refCode,
        scan.amount
      );
    }
    return;
  }
  profile.balance = balanceAfter(credit, profile.shortId) ?? profile.balance + scan.amount;
  mirrorTransactionToSheets(tx, env, ctx);

  // The payer's account off the slip is kept only when it is complete. Thai
  // bank slips mask the number (xxx-x-x1234-x), and a masked number is useless
  // for the evening payout, so the card below asks the player for it instead.
  const slipAccount = fullAccountNumber(scan.sender?.account);
  if (!hasPayoutAccount(profile) && slipAccount && scan.sender?.name) {
    // Filled in only if the stored record still has no account: one the
    // player or the console set after this profile was read is kept (R40-02).
    const filled = await updatePlayerFields(env, userId, {
      bank: { bankName: bankDisplayName(scan.sender.bank || '') || scan.sender.bank || '', accountNumber: slipAccount, accountName: scan.sender.name },
      ifNoAccount: true,
      expectAccount: accountRefOf(profile),
    }, ctx);
    if (filled.profile) {
      profile.bankName = filled.profile.bankName;
      profile.accountNumber = filled.profile.accountNumber;
      profile.accountName = filled.profile.accountName;
    }
  }

  await deliverPrivateNotice(
    userId,
    replyToken,
    groupId,
    generateSlipCreditedFlex(scan.amount, profile.balance, scan.refCode, payoutAccountView(profile)),
    env,
    profile.displayName,
    ctx
  );
}

// ── Automatic slip re-check ──

/**
 * Minutes after the slip arrived at which a held slip is scanned again.
 * Bangkok Bank publishes a transfer a few minutes after it is made, so a slip
 * sent straight away fails the first check and passes a little later.
 */
export const SLIP_RETRY_AFTER_MIN = [2, 5, 10];

/**
 * Re-scan every held deposit whose next re-check is due (run by the cron every
 * minute). A slip that now verifies is credited under the same SLIP:<ref> claim
 * as every other path, in one step with the status change, so it can never be
 * credited twice even if an admin approves or rescans it at the same moment.
 * After the last retry the entry simply stays with the admin, as before.
 */
export async function retryPendingSlips(env: Env, ctx?: ExecutionContext, now = Date.now()): Promise<{ checked: number; credited: number }> {
  const txs = await getTransactionsList(env);
  const due = txs.filter((t) =>
    t && t.type === 'deposit' && t.status === 'escalated' &&
    t.slipRetry && typeof t.slipRetry.nextAt === 'number' && t.slipRetry.nextAt <= now &&
    t.messageId
  );
  let credited = 0;
  for (const tx of due) {
    if (await retryOneSlip(tx, env, ctx, now)) credited++;
  }
  return { checked: due.length, credited };
}

async function retryOneSlip(tx: Transaction, env: Env, ctx: ExecutionContext | undefined, now: number): Promise<boolean> {
  const attempts = (tx.slipRetry?.attempts || 0) + 1;
  const nextMin = SLIP_RETRY_AFTER_MIN[attempts];
  const nextAt = nextMin !== undefined ? tx.createdAt + nextMin * 60_000 : undefined;
  const label = `Auto re-check ${attempts}/${SLIP_RETRY_AFTER_MIN.length}`;

  // An entry queued before held slips recorded their account cannot show
  // which opening of the account it was for. It is not credited by itself:
  // the admin checks it (R44-01).
  if (!tx.accountRef || typeof tx.accountRef !== 'object') {
    await ledger(env, {
      transactions: [{
        id: tx.id,
        mustExist: true,
        expectStatusNotIn: ['success', 'rejected'],
        patch: {
          slipRetry: { attempts },
          reviewReason: 'Queued before the account check: not re-checked automatically — confirm the player still holds the same account, then approve or reject',
        },
      }],
    }, ctx);
    return false;
  }

  // Book the attempt before the slow scan, so an overlapping cron run does not
  // pick up the same entry. Fails quietly if an admin has settled it meanwhile.
  const booked = await ledger(env, {
    transactions: [{
      id: tx.id,
      mustExist: true,
      expectStatusNotIn: ['success', 'rejected'],
      patch: { slipRetry: { attempts, ...(nextAt !== undefined ? { nextAt } : {}) } },
    }],
  }, ctx);
  if (!booked.ok) return false;

  const scan = await scanSlipImage(String(tx.messageId), env, Number(tx.createdAt) || now);

  if (!scan.ok && (scan.invalid || scan.notSlip)) {
    const closed = await ledger(env, {
      transactions: [{
        id: tx.id,
        mustExist: true,
        expectStatusNotIn: ['success', 'rejected'],
        patch: {
          status: 'rejected',
          ...(scan.invalid ? { slipInvalid: true } : {}),
          reviewReason: `${label}: ${scan.detail}`,
          slipRetry: { attempts },
          ...(scan.refCode ? { slipRef: scan.refCode } : {}),
        },
      }],
    }, ctx);
    const line = String(tx.lineUserId || '');
    if (closed.ok && line.startsWith('U')) {
      await pushToLine(line, generateNoticeFlex(
        scan.notSlip ? 'ไม่พบ QR ของสลิปในรูปนี้' : 'สลิปไม่ถูกต้อง · ไม่เติมเครดิต', scan.message, scan.notSlip ? 'info' : 'error'), env).catch(() => null);
    }
    return false;
  }

  if (!scan.ok) {
    const stop = !scan.retryable || nextAt === undefined;
    await ledger(env, {
      transactions: [{
        id: tx.id,
        mustExist: true,
        expectStatusNotIn: ['success', 'rejected'],
        patch: {
          reviewReason: stop
            ? `${label} failed, needs admin: ${scan.detail}`
            : `${label} failed, next at ${new Date(nextAt!).toLocaleTimeString('th-TH', { hour12: false, timeZone: 'Asia/Bangkok' })}: ${scan.detail}`,
          slipRetry: { attempts, ...(stop ? {} : { nextAt }) },
          ...(scan.refCode ? { slipRef: scan.refCode } : {}),
        },
      }],
    }, ctx);
    return false;
  }

  const res = await ledger(env, {
    claims: slipClaims(scan.refCode, { amount: scan.amount, playerId: tx.playerId, lineUserId: tx.lineUserId, txId: tx.id, messageId: tx.messageId, at: now }),
    transactions: [{
      id: tx.id,
      mustExist: true,
      expectStatusNotIn: ['success', 'rejected'],
      patch: {
        status: 'success',
        requestedAmount: scan.amount,
        actualAmount: scan.amount,
        slipRef: scan.refCode,
        slipVerified: true,
        slipRetry: { attempts },
        reviewReason: `Auto-approved on ${label.toLowerCase()}. Ref: ${scan.refCode}`,
      },
    }],
    balances: [{ shortId: tx.playerId, lineUserId: tx.lineUserId, delta: scan.amount, expectAccount: tx.accountRef }],
  }, ctx);

  if (!res.ok) {
    if (res.reason !== 'tx_status') {
      // Already credited from another submission (possibly someone else's), or
      // the ledger refused: stop retrying and leave it for the admin to judge.
      await ledger(env, {
        transactions: [{
          id: tx.id,
          mustExist: true,
          expectStatusNotIn: ['success', 'rejected'],
          patch: {
            slipRetry: { attempts },
            ...(res.reason === 'claimed' ? { slipRef: scan.refCode, slipDuplicate: true } : {}),
            reviewReason: res.reason === 'claimed'
              ? `${label}: duplicate slip reference ${scan.refCode} — already credited from another submission; check who before approving`
              : res.reason === 'stale_account'
              ? `${label}: slip ${scan.refCode} (${scan.amount}) was sent before this account was deleted and opened again — not credited; owner decides`
              : `${label}: slip ${scan.refCode} verified (${scan.amount}) but credit failed: ${res.reason} — approve manually`,
          },
        }],
      }, ctx);
    }
    return false;
  }

  const done = res.transactions[tx.id] || tx;
  mirrorTransactionToSheets(done as Transaction, env, ctx);
  const after = res.balances[0]?.after;
  const line = res.balances[0]?.lineUserId || (String(tx.lineUserId || '').startsWith('U') ? tx.lineUserId! : '');
  if (line && line.startsWith('U')) {
    const profile = await getOrCreatePlayerProfile(line, env, ctx).catch(() => null);
    const card = generateSlipCreditedFlex(scan.amount, after ?? profile?.balance ?? 0, scan.refCode, profile ? payoutAccountView(profile) : null);
    await pushToLine(line, card, env).catch((e) => console.error('[slip retry] push failed', e));
  }
  return true;
}

// ── Payout account helpers ──

/** Canonical bank names, keyed by what players type (lower-case, no spaces/dots). */
const BANK_ALIASES: Record<string, string> = {
  'กสิกร': 'กสิกรไทย', 'กสิกรไทย': 'กสิกรไทย', 'kbank': 'กสิกรไทย', 'kasikorn': 'กสิกรไทย', 'กสก': 'กสิกรไทย',
  'ไทยพาณิชย์': 'ไทยพาณิชย์', 'ไทยพาณิช': 'ไทยพาณิชย์', 'scb': 'ไทยพาณิชย์',
  'กรุงเทพ': 'กรุงเทพ', 'bbl': 'กรุงเทพ', 'bangkokbank': 'กรุงเทพ',
  'กรุงไทย': 'กรุงไทย', 'ktb': 'กรุงไทย',
  'กรุงศรี': 'กรุงศรีอยุธยา', 'กรุงศรีอยุธยา': 'กรุงศรีอยุธยา', 'bay': 'กรุงศรีอยุธยา', 'krungsri': 'กรุงศรีอยุธยา',
  'ทหารไทยธนชาต': 'ทหารไทยธนชาต', 'ทหารไทย': 'ทหารไทยธนชาต', 'ธนชาต': 'ทหารไทยธนชาต', 'ทีทีบี': 'ทหารไทยธนชาต', 'ttb': 'ทหารไทยธนชาต', 'tmb': 'ทหารไทยธนชาต',
  'ออมสิน': 'ออมสิน', 'gsb': 'ออมสิน',
  'ธกส': 'ธ.ก.ส.', 'baac': 'ธ.ก.ส.',
  'อาคารสงเคราะห์': 'อาคารสงเคราะห์', 'ธอส': 'อาคารสงเคราะห์', 'ghb': 'อาคารสงเคราะห์',
  'ซีไอเอ็มบี': 'ซีไอเอ็มบี', 'cimb': 'ซีไอเอ็มบี',
  'ยูโอบี': 'ยูโอบี', 'uob': 'ยูโอบี',
  'แลนด์แอนด์เฮ้าส์': 'แลนด์ แอนด์ เฮ้าส์', 'lhb': 'แลนด์ แอนด์ เฮ้าส์', 'lh': 'แลนด์ แอนด์ เฮ้าส์',
  'เกียรตินาคิน': 'เกียรตินาคินภัทร', 'เกียรตินาคินภัทร': 'เกียรตินาคินภัทร', 'kkp': 'เกียรตินาคินภัทร',
  'ทิสโก้': 'ทิสโก้', 'tisco': 'ทิสโก้',
  'อิสลาม': 'อิสลามแห่งประเทศไทย', 'ibank': 'อิสลามแห่งประเทศไทย',
  'พร้อมเพย์': 'พร้อมเพย์', 'promptpay': 'พร้อมเพย์',
};

/** A known bank's display name, or '' when the text names no bank we know. */
export function bankDisplayName(raw: string): string {
  const k = String(raw || '').toLowerCase().replace(/[\s.]/g, '').replace(/^ธนาคาร/, '').replace(/^ธ(?=[ก-๙])/, '');
  return BANK_ALIASES[k] || '';
}

/** Digits of an account number that is complete (10–15 digits, not masked). */
export function fullAccountNumber(raw: string | undefined): string {
  const s = String(raw || '').trim();
  if (!s || /[xX*•]/.test(s)) return '';
  const digits = s.replace(/[\s-]/g, '');
  return /^\d{10,15}$/.test(digits) ? digits : '';
}

/** A payout account set or changed within this window is flagged on the payout page. */
export const RECENT_BANK_CHANGE_MS = 24 * 3600_000;

/**
 * Set a player's payout account and remember what it replaced. Money leaves
 * the platform to this account every evening, so a change made shortly before
 * a payout (for example from a LINE account someone else has taken over) must
 * be visible to the admin. Same account again = no change recorded.
 */
export function applyPayoutAccount(
  profile: PlayerProfile,
  next: { bankName: string; accountNumber: string; accountName: string },
  by: 'player' | 'admin',
  now = Date.now()
): void {
  const digits = (v?: string) => String(v || '').replace(/\D/g, '');
  const oldNo = digits(profile.accountNumber);
  const changed = oldNo !== digits(next.accountNumber) || String(profile.bankName || '') !== String(next.bankName || '');
  if (changed) {
    profile.previousBank = oldNo
      ? { bankName: profile.bankName || '', accountNumber: profile.accountNumber || '', accountName: profile.accountName || '' }
      : null;
    profile.bankUpdatedAt = now;
    profile.bankUpdatedBy = by;
  }
  profile.bankName = next.bankName;
  profile.accountNumber = next.accountNumber;
  profile.accountName = next.accountName;
}

export function hasPayoutAccount(p: PlayerProfile): boolean {
  return !!(p.bankName && fullAccountNumber(p.accountNumber));
}

function payoutAccountView(p: PlayerProfile): { bankName: string; accountNumber: string; accountName: string } | null {
  return hasPayoutAccount(p)
    ? { bankName: p.bankName!, accountNumber: p.accountNumber!, accountName: p.accountName || p.displayName }
    : null;
}

/**
 * Read a payout account from a chat message.
 *
 *   บัญชี กสิกร 0123456789 สมชาย          (the old command, still accepted)
 *   กสิกร 012-3-45678-9 สมชาย ใจดี        (what the bot now asks for)
 *   ธนาคารไทยพาณิชย์ 1234567890 นายเอ บี
 *
 * Without the "บัญชี" prefix the bank must be one we recognise and the message
 * must come from a DM, so a bet typed in the group is never read as a bank
 * account.
 */
export function parseBankAccountText(input: string, isDm: boolean): { bankName: string; accountNumber: string; accountName: string } | null {
  const t = String(input || '').trim().replace(/\s+/g, ' ');
  const m = t.match(/^(?:(บัญชีรับเงิน|บัญชี|ลงทะเบียนบัญชี|bank)\s*)?(ธนาคาร\s*)?([^\d\s]+)\s+([\d][\d\s-]{8,22}\d)\s+(\S.*)$/i);
  if (!m) return null;
  const prefixed = !!m[1];
  if (!prefixed && !isDm) return null;
  const accountNumber = fullAccountNumber(m[4]);
  if (!accountNumber) return null;
  const known = bankDisplayName(m[3]);
  if (!known && !prefixed) return null;
  const accountName = m[5].trim();
  if (accountName.length < 2 || /\d{3,}/.test(accountName)) return null;
  return { bankName: known || m[3], accountNumber, accountName };
}

/**
 * A DM that is clearly an attempt to send a payout account (a bank we know, or
 * the "บัญชี" prefix, then a number and a name) but whose number is not a
 * complete account number. Returns what to tell the player, or '' when the
 * message is not such an attempt. Without this the player got the generic menu
 * card and no hint that the number was one digit short.
 */
export function bankAccountNearMiss(input: string, isDm: boolean): string {
  if (!isDm) return '';
  const t = String(input || '').trim().replace(/\s+/g, ' ');
  const m = t.match(/^(?:(บัญชีรับเงิน|บัญชี|ลงทะเบียนบัญชี|bank)\s*)?(ธนาคาร\s*)?([^\d\s]+)\s+([\dxX*•][\dxX*•\s-]{2,30}[\dxX*•])(?:\s+(\S.*))?$/i);
  if (!m) return '';
  if (!m[1] && !bankDisplayName(m[3])) return '';
  const raw = m[4];
  if (/[xX*•]/.test(raw)) return 'เลขบัญชีถูกปิดบางหลัก (xxx) กรุณาพิมพ์เลขบัญชีเต็มทุกหลัก';
  const digits = raw.replace(/[\s-]/g, '');
  if (digits.length < 10) return `เลขบัญชี ${digits} มี ${digits.length} หลัก ซึ่งไม่ครบ\nเลขบัญชีธนาคารมีอย่างน้อย 10 หลัก กรุณาตรวจแล้วส่งใหม่`;
  if (digits.length > 15) return `เลขบัญชี ${digits} ยาวเกินไป (${digits.length} หลัก) กรุณาตรวจแล้วส่งใหม่`;
  if (!m[5] || m[5].trim().length < 2) return 'กรุณาใส่ชื่อบัญชีต่อท้ายเลขบัญชีด้วย';
  return '';
}

// ── Pending Orders & Lookup Helpers ──

/**
 * Cancels all unmatched pending orders from KV_CACHE and KV_ORDERS and refunds creators.
 * Preserves matched orders waiting for flight time settlement.
 */
export async function clearAllPendingOrders(env: Env, ctx?: ExecutionContext): Promise<{ cleared: number }> {
  let clearedCount = 0;
  try {
    // Each order is refunded and taken off the board in its own atomic step.
    // The board used to be blanked first and refunded afterwards: an order
    // created in between disappeared from the index with its stake held and was
    // never refunded, and a match landing mid-sweep was overwritten to
    // "cancelled" after the matcher had paid.
    const pendingOrders = await getPendingOrdersList(env);
    for (const item of pendingOrders) {
      if (!item || !item.orderNumber) continue;
      const order = await getOrderRecord(item.orderNumber, env);
      if (!order) continue;
      const refund = await refundOrderOnce(order, env, ctx, 'clear_pending', {
        allowedStatuses: ['pending_match', 'pending_hold', 'refunding'],
      });
      if (refund.refunded) clearedCount++;
    }
    console.log(`[Worker] clearAllPendingOrders: Cancelled and refunded ${clearedCount} pending unmatched + held pre-quote orders.`);
  } catch (err) {
    console.error('[Worker] clearAllPendingOrders error:', err);
  }
  return { cleared: clearedCount };
}

/**
 * Identity of an order for the purpose of "has this already been refunded?".
 *
 * Order numbers are random 4-digit values that get reused over time (see
 * handleCreateOrder, which only avoids colliding with orders that are pending
 * *right now*), so the number alone is not an identity. `createdAt` is, and
 * every order carries one — including the ones already stored, which is what
 * lets this guard apply to live data without a migration.
 */
function refundClaimKey(order: Order): string {
  return `${order.orderNumber}@${Number(order.createdAt) || 0}`;
}

export interface RefundOutcome {
  /** True only for the caller that actually moved the money. */
  refunded: boolean;
  /** Why nothing was credited. */
  reason?: 'already_refunded' | 'claim_unavailable' | 'not_refundable' | 'party_missing' | 'needs_review';
  amount: number;
  creatorCredited: boolean;
  matcherCredited: boolean;
  newCreatorBalance?: number;
  /** The order as stored after the refund (or as found, when refused). */
  order?: Order;
}

/**
 * True when a refund did not go through and the order is still holding stake:
 * the ledger was unreachable, or a party of the order has no player record.
 * (An order that was already refunded, settled or cancelled is not owed one.)
 */
export function refundStillOwed(r: RefundOutcome): boolean {
  if (r.refunded) return false;
  return r.reason === 'claim_unavailable' || r.reason === 'party_missing' || r.reason === 'needs_review';
}

/** Refusals that leave an order's stake held until a person has looked at it. */
const REVIEW_REASONS = new Set(['bad_amount', 'order_party_missing', 'order_party_conflict', 'identity_conflict', 'owner_review', 'corrupt_record']);

/** Statuses in which an order holds no stake: it was settled, refunded, or is the mirror of another. */
const REFUND_DONE_STATUSES = new Set(['cancelled', 'settled', 'resolved', 'void', 'matched_paired']);

/** Every status from which an order still holds stake that can be returned. */
const REFUNDABLE_STATUSES = ['pending_match', 'pending_hold', 'matched', 'refunding'];

export interface RefundConditions {
  /** Statuses the stored order must be in. Defaults to every refundable one. */
  allowedStatuses?: string[];
  expectFields?: Record<string, unknown>;
  expectMissingFields?: string[];
  expectCreatorId?: string;
}

/**
 * Refund an order AT MOST ONCE, from any cancellation path.
 *
 * Every way an order can be cancelled — the player typing "ยกเลิก", the Admin
 * Console cancel button, clearing the pending board, auto-cancelling held
 * pre-quote orders, voiding the round — funnels through here.
 *
 * It is one atomic ledger step: the STORED order must still be refundable,
 * then it is marked cancelled, both stakes are credited from the stored amount
 * and parties, and it leaves both board lists. Deciding from the caller's copy
 * was the defect behind two separate losses: a settled order could be
 * "cancelled" by an admin and both players refunded on top of the payout, and
 * a creator's cancel could land between someone matching the order and the
 * match being written — refunding the creator while the matcher's stake stayed
 * charged.
 *
 * The legacy REFUND claim is still taken in the same step, so an order that an
 * earlier version of this code already refunded can never be refunded again.
 */
export async function refundOrderOnce(
  order: Order,
  env: Env,
  ctx?: ExecutionContext,
  source = 'unknown',
  conditions: RefundConditions = {}
): Promise<RefundOutcome> {
  const claimKey = refundClaimKey(order);
  const res = await ledger(env, {
    claims: [{
      key: `REFUND:${claimKey}`,
      payload: {
        orderNumber: order.orderNumber,
        createdAt: Number(order.createdAt) || 0,
        amount: Number(order.amount) || 0,
        creatorId: order.creatorId || null,
        matcherId: order.matcherId || null,
        source,
        claimedAt: Date.now(),
      },
    }],
    orders: [{
      orderNumber: order.orderNumber,
      expectCreatedAt: Number(order.createdAt) || 0,
      expectStatus: conditions.allowedStatuses || REFUNDABLE_STATUSES,
      expectFields: conditions.expectFields,
      expectMissingFields: conditions.expectMissingFields,
      expectCreatorId: conditions.expectCreatorId,
      refund: true,
      patch: { refundSource: source },
    }],
    lists: [
      { key: 'PENDING_ORDERS_LIST', op: 'remove', orderNumber: order.orderNumber },
      { key: 'MATCHED_ORDERS_LIST', op: 'remove', orderNumber: order.orderNumber },
    ],
  }, ctx);

  if (!res.ok) {
    return {
      refunded: false,
      reason: res.reason === 'unavailable' || res.reason === 'error'
        ? 'claim_unavailable'
        : res.reason === 'claimed' ? 'already_refunded'
        // No order record to refund from: nothing proves the stake was ever
        // returned, so it is still owed until a person finds out (R42-06).
        // A record replaced by a newer order of the same number was finished
        // first (a number is reused only after that). A finished status is
        // not owed, and a live status this caller may not refund (a player
        // cancelling a matched order) is refused as before; a status that is
        // neither is a record nobody can read the stake from.
        : res.reason === 'order_not_found' ? 'needs_review'
        : res.reason === 'order_status' && !REFUND_DONE_STATUSES.has(String(res.current?.status)) &&
          !REFUNDABLE_STATUSES.includes(String(res.current?.status)) ? 'needs_review'
        // A creator or matcher with no player record: nothing was credited to
        // either side, so the order still holds both stakes.
        : res.reason === 'player_not_found' ? 'party_missing'
        // The stored order cannot prove its stake or who staked, or a party's
        // records conflict: still held, for a person to settle. A void that
        // meets one is not finished (R40-04).
        : REVIEW_REASONS.has(String(res.reason)) ? 'needs_review' : 'not_refundable',
      amount: Number(res.current?.amount ?? order.amount) || 0,
      creatorCredited: false,
      matcherCredited: false,
      order: res.current as Order | undefined,
    };
  }

  const stored = res.orders[order.orderNumber] as Order;
  Object.assign(order, stored);
  const amount = Number(stored.amount) || 0;
  // Read from the balances the commit moved, by either id: an order that
  // names its players only by LINE id was refunded but reported as not
  // credited, and the matcher was not told (R40-11).
  const creatorAfter = balanceAfter(res, stored.creatorId, stored.creatorLineUserId);
  const matcherAfter = balanceAfter(res, stored.matcherId, stored.matcherLineUserId);
  return {
    refunded: true,
    amount,
    creatorCredited: amount > 0 && creatorAfter !== undefined,
    matcherCredited: amount > 0 && matcherAfter !== undefined,
    newCreatorBalance: creatorAfter,
    order: stored,
  };
}

/**
 * Credit (or debit) a player outside of any order — kept for callers that move
 * credit on their own. Atomic; returns false when nothing moved.
 */
export async function refundPlayerPoints(
  shortId: string,
  lineUserId: string | undefined,
  amount: number,
  env: Env,
  ctx?: ExecutionContext
): Promise<boolean> {
  if (amount <= 0) return true;
  const res = await ledger(env, { balances: [{ shortId, lineUserId, delta: amount }] }, ctx);
  if (!res.ok) console.error(`[Worker] refundPlayerPoints ${shortId} +${amount} failed: ${res.reason}`);
  return res.ok;
}

/**
 * Cancels every PRE-QUOTE order when the round ends without an official quote,
 * and refunds the stake to both parties.
 *
 * Pre-quote orders are matchable before the price is announced, so by the time
 * a round closes without a quote they can be in EITHER state:
 *
 *   * `pending_hold` — created, nobody has taken them yet. Refund the creator.
 *   * `matched`      — taken by another player before the quote arrived. Both
 *                      sides have a stake held and both must be refunded.
 *
 * This previously only looked at the pending index and only for `pending_hold`,
 * so a matched pre-quote order was skipped entirely: neither side was refunded
 * and neither was the order closed. That is money held against an order that
 * could never settle.
 *
 * Deliberately scoped by `betType === 'pre_quote'`, never by status alone: a
 * self-quoted custom-range order is valid with or without an admin quote and
 * must survive this untouched.
 */
export async function cancelHeldPreQuoteOrders(env: Env, ctx?: ExecutionContext): Promise<{ cancelled: number; cancelledOrderNumbers: string[] }> {
  let cancelledCount = 0;
  const cancelledOrderNumbers: string[] = [];
  try {
    const [pendingList, matchedList] = await Promise.all([
      getPendingOrdersList(env),
      getMatchedOrdersList(env),
    ]);

    // Still a pre-quote AND never confirmed by a quote → nobody ever priced it.
    //
    // The `offsetConfirmedAt` test matters as much as the betType one. A matched
    // pre-quote order KEEPS betType 'pre_quote' after its quote lands — that is
    // how it stays identifiable — so keying on betType alone would cancel and
    // refund every pre-quote order in a round that quoted perfectly normally.
    // `offsetConfirmedAt` is stamped by releaseHeldPreQuoteOrders at the moment
    // the quote assigns a real range, so its presence means "running, settle it".
    const isUnquotedPreQuote = (o: any) =>
      Boolean(o) && o.betType === 'pre_quote' && !o.offsetConfirmedAt;
    const candidates: Order[] = [];
    const seen = new Set<string>();
    for (const o of [...pendingList, ...matchedList]) {
      if (!isUnquotedPreQuote(o) || !o.orderNumber || seen.has(o.orderNumber)) continue;
      seen.add(o.orderNumber);
      candidates.push(o);
    }

    for (const item of candidates) {
      try {
        const order = await getOrderRecord(item.orderNumber, env);
        if (!order) continue;
        const amt = Number(order.amount) || 0;

        // Atomic: still an unquoted pre-quote, still open or matched — then
        // cancelled, BOTH sides credited from the stored order, and removed from
        // both lists. If the player or admin already cancelled it, nothing moves
        // and nobody is told about a refund that is not happening.
        const refund = await refundOrderOnce(order, env, ctx, 'cancel_held_pre_quote', {
          allowedStatuses: ['pending_hold', 'matched'],
          expectFields: { betType: 'pre_quote' },
          expectMissingFields: ['offsetConfirmedAt'],
        });
        if (!refund.refunded) continue;
        cancelledCount++;
        cancelledOrderNumbers.push(order.orderNumber);

        // Both parties are owed a refund on a matched pre-quote order, so both
        // hear about it.
        const parties: Array<{ id: string; lineId?: string | null; name?: string | null }> = [
          { id: order.creatorId, lineId: order.creatorLineUserId, name: order.creatorName },
        ];
        if (order.matcherId) {
          parties.push({ id: order.matcherId, lineId: order.matcherLineUserId, name: order.matcherName });
        }

        await Promise.all(parties.map(async (p) => {
          if (!p.id) return;
          const rawLine = (await lineIdForShort(env, p.id)) || p.lineId || p.id;
          const cancelPreQuoteFlex = generateNoticeFlex(
            `ยกเลิกออเดอร์ #${order.orderNumber} อัตโนมัติ`,
            `จบรอบโดยไม่มีการประกาศราคาช่าง\nคืนเครดิต +${amt.toLocaleString()} pt แล้ว`,
            'in'
          );
          await deliverPrivateNotice(
            rawLine,
            undefined,
            order.groupId || null,
            cancelPreQuoteFlex,
            env,
            p.name || undefined
          );
        }));
      } catch (err) {
        console.error(`[Worker] cancelHeldPreQuoteOrders #${item.orderNumber}:`, err);
      }
    }

    console.log(`[Worker] cancelHeldPreQuoteOrders: Cancelled + refunded ${cancelledCount} pre-quote orders.`);
  } catch (err) {
    console.error('[Worker] cancelHeldPreQuoteOrders error:', err);
  }
  return { cancelled: cancelledCount, cancelledOrderNumbers };
}

/**
 * ชตย (ช่างต่อยยกเลิก): a player who opens their own range with ชตย is betting
 * only on the case where the ช่าง never prices the rocket. When the ช่าง does
 * announce a price, every ชตย order on the board is cancelled and BOTH sides
 * get their full stake back, matched or not (owner's decision, 11 Nov 2026).
 * This is the one case where a matched order is cancelled on its own; it
 * happens only through the quote, never at a player's or admin's request.
 *
 * Must run after ACTIVE_ROUND is written with quoteReleased: true. An order
 * committed before that write is on a list read here; one arriving after it
 * fails the order commit's quoteReleased check and is refused instead.
 */
export async function cancelChotoyOrdersOnQuote(env: Env, ctx?: ExecutionContext): Promise<{ cancelled: number; cancelledOrderNumbers: string[] }> {
  let cancelledCount = 0;
  const cancelledOrderNumbers: string[] = [];
  try {
    const [pendingList, matchedList] = await Promise.all([
      getPendingOrdersList(env),
      getMatchedOrdersList(env),
    ]);
    const seen = new Set<string>();
    const candidates: Order[] = [];
    for (const o of [...pendingList, ...matchedList]) {
      if (!o || !o.orderNumber || o.isChotoy !== true || o.betType !== 'custom_range' || seen.has(o.orderNumber)) continue;
      seen.add(o.orderNumber);
      candidates.push(o);
    }

    for (const item of candidates) {
      try {
        const order = await getOrderRecord(item.orderNumber, env);
        if (!order) continue;
        const amt = Number(order.amount) || 0;
        const refund = await refundOrderOnce(order, env, ctx, 'cancel_chotoy_on_quote', {
          allowedStatuses: ['pending_match', 'matched'],
          expectFields: { betType: 'custom_range', isChotoy: true },
        });
        if (!refund.refunded) continue;
        cancelledCount++;
        cancelledOrderNumbers.push(order.orderNumber);

        const parties: Array<{ id: string; lineId?: string | null; name?: string | null }> = [
          { id: order.creatorId, lineId: order.creatorLineUserId, name: order.creatorName },
        ];
        if (order.matcherId) {
          parties.push({ id: order.matcherId, lineId: order.matcherLineUserId, name: order.matcherName });
        }
        await Promise.all(parties.map(async (p) => {
          if (!p.id) return;
          const rawLine = (await lineIdForShort(env, p.id)) || p.lineId || p.id;
          const chotoyFlex = generateNoticeFlex(
            `ยกเลิก #${order.orderNumber} (ชตย)`,
            `ช่างต่อยราคาแล้ว แผล ชตย ยกเลิกตามกติกา\nคืนเครดิต +${amt.toLocaleString()} pt แล้ว`,
            'in'
          );
          await deliverPrivateNotice(rawLine, undefined, order.groupId || null, chotoyFlex, env, p.name || undefined);
        }));
      } catch (err) {
        console.error(`[Worker] cancelChotoyOrdersOnQuote #${item.orderNumber}:`, err);
      }
    }
    console.log(`[Worker] cancelChotoyOrdersOnQuote: cancelled + refunded ${cancelledCount} ชตย orders.`);
  } catch (err) {
    console.error('[Worker] cancelChotoyOrdersOnQuote error:', err);
  }
  return { cancelled: cancelledCount, cancelledOrderNumbers };
}

/**
 * Applies the officially released ราคาช่าง band (minVal-maxVal) to all held pre-quote orders:
 *  - Converts pending_hold pre_quote orders to real band ± offset, status -> pending_match
 *  - Re-adds them to the pending board
 *  - Auto-matches same-amount opposite-side pairs, notifying both players via DM.
 * Called from adminBroadcastQuote whenever a price tier is officially released.
 */
export async function releaseHeldPreQuoteOrders(
  minVal: number,
  maxVal: number,
  env: Env,
  ctx?: ExecutionContext,
  rocketName?: string
): Promise<{ converted: number; matched: number; confirmedMatched: number }> {
  const bandMin = Number(minVal) || 330;
  const bandMax = Number(maxVal) || 380;
  const rName = (rocketName && typeof rocketName === 'string') ? rocketName : 'บั้งไฟสด';
  const [pending, matchedNow] = await Promise.all([getPendingOrdersList(env), getMatchedOrdersList(env)]);
  const candidates = new Set<string>();
  for (const o of [...pending, ...matchedNow]) {
    if (o && o.orderNumber && o.betType === 'pre_quote') candidates.add(o.orderNumber);
  }

  let converted = 0;
  let confirmedMatched = 0;
  const convertedOrders: Order[] = [];
  const confirmedMatchedOrders: Order[] = [];

  // Each order is moved by a compare-and-set on its STORED status, so a match
  // landing at the same moment is never overwritten back to the pending board.
  // An order that is matched between our read and our write is retried once as
  // a matched pre-quote, which still needs its real range.
  for (const orderNumber of candidates) {
    for (let attempt = 0; attempt < 2; attempt++) {
      const order = await getOrderRecord(orderNumber, env);
      if (!order || order.betType !== 'pre_quote') break;
      const offset = Number(order.offset) || 0;
      const range = { rangeMin: bandMin + offset, rangeMax: bandMax + offset, rocketName: rName };

      if (order.status === 'pending_hold') {
        // Not yet taken: becomes an ordinary range order on the board.
        const res = await ledger(env, {
          orders: [{
            orderNumber,
            expectCreatedAt: Number(order.createdAt) || 0,
            expectStatus: ['pending_hold'],
            expectFields: { betType: 'pre_quote' },
            patch: { ...range, betType: 'range', status: 'pending_match' },
          }],
          lists: [{ key: 'PENDING_ORDERS_LIST', op: 'upsert', orderNumber }],
        }, ctx);
        if (res.ok) { convertedOrders.push(res.orders[orderNumber]); converted++; break; }
        if (res.reason === 'order_status') continue;
        break;
      }

      if (order.status === 'matched') {
        // Already matched before the price: keeps betType 'pre_quote' (that is
        // how cancelHeldPreQuoteOrders recognises it) and gains its range. A
        // corrected re-quote re-applies the range, as before.
        const res = await ledger(env, {
          orders: [{
            orderNumber,
            expectCreatedAt: Number(order.createdAt) || 0,
            expectStatus: ['matched'],
            expectFields: { betType: 'pre_quote' },
            patch: { ...range, offsetConfirmedAt: Date.now() },
          }],
          lists: [{ key: 'MATCHED_ORDERS_LIST', op: 'upsert', orderNumber }],
        }, ctx);
        if (res.ok) { confirmedMatchedOrders.push(res.orders[orderNumber]); confirmedMatched++; }
      }
      break;
    }
  }

  // Auto-match same-amount opposite-side pairs
  const matched = await autoMatchPendingPairs(env, ctx);

  // Notify each converted player via DM only that their pre-quote order is now active
  const notifyPromises = convertedOrders.map(async (o) => {
    const rawLine = (await lineIdForShort(env, o.creatorId)) || o.creatorLineUserId || o.creatorId;
    const releaseFlex = generateNoticeFlex(
      `ราคาช่าง ${bandMin}-${bandMax}s`,
        `ออเดอร์ #${o.orderNumber} (${o.amount.toLocaleString()} pt ${o.side === 'low' ? 'ชถ/ต่ำ' : 'ชล/สูง'}) ลงกระดานแล้ว รอคู่`,
        'info'
    );
    return deliverPrivateNotice(
      rawLine,
      undefined,
      null,
      releaseFlex,
      env,
      o.creatorName
    );
  });

  // Notify both players via DM only (never LINE Group) using the unified green แมตช์สำเร็จ card style
  for (const o of confirmedMatchedOrders) {
    notifyPromises.push((async () => {
      const confirmFlex = generateMatchNotificationFlex(o);
      const tasks: Promise<any>[] = [];
      const cLine = (await lineIdForShort(env, o.creatorId)) || o.creatorLineUserId;
      if (cLine) tasks.push(pushToLine(cLine, confirmFlex, env));
      if (o.matcherId) {
        const mLine = (await lineIdForShort(env, o.matcherId)) || o.matcherLineUserId;
        if (mLine && mLine !== cLine) tasks.push(pushToLine(mLine, confirmFlex, env));
      }
      await Promise.all(tasks);
    })());
  }

  await Promise.all(notifyPromises);

  console.log(`[Worker] releaseHeldPreQuoteOrders: released ${converted} held pre-quote orders, confirmed ${confirmedMatched} already-matched pre-quote orders, auto-matched ${matched} pairs.`);
  return { converted, matched, confirmedMatched };
}

/**
 * A second price for a rocket that is already priced: the ช่าง corrected it, or
 * the admin mistyped the first one.
 *
 * Every ราคาช่าง order is a bet on "the ช่าง price, plus or minus an offset" —
 * its card shows what the player typed (ชล500, ชถ500 +5), never the seconds. So
 * all of them follow the corrected price, matched or not. Before this only the
 * pairs matched ahead of the first price moved (releaseHeldPreQuoteOrders);
 * anything opened or matched after it stayed on the withdrawn price, and two
 * duels on the same rocket could be settled on different bands.
 *
 * A player's own range (custom_range) is what they typed and is never touched.
 * Only orders of this round move. No credit moves.
 */
export async function reRangeBandOrdersOnRequote(
  oldBand: { min: number; max: number },
  newBand: { min: number; max: number },
  roundId: string,
  env: Env,
  ctx?: ExecutionContext,
  rocketName?: string
): Promise<{ pending: number; matched: number }> {
  const out = { pending: 0, matched: 0 };
  if (!roundId || !(newBand.min > 0) || !(newBand.max > 0)) return out;

  const [pending, matchedNow] = await Promise.all([getPendingOrdersList(env), getMatchedOrdersList(env)]);
  const candidates = new Set<string>();
  for (const o of [...pending, ...matchedNow]) {
    if (o && o.orderNumber && o.betType === 'range' && o.roundId === roundId) candidates.add(o.orderNumber);
  }

  const movedPending: Order[] = [];
  const movedMatched: Order[] = [];

  for (const orderNumber of candidates) {
    for (let attempt = 0; attempt < 2; attempt++) {
      const order = await getOrderRecord(orderNumber, env);
      if (!order || order.betType !== 'range' || order.roundId !== roundId) break;
      if (order.status !== 'pending_match' && order.status !== 'matched') break;

      // Orders from before the offset was stored: read it off the old price.
      // Both ends must agree and be a real offset, or the order is left alone.
      let offset = Number(order.offset);
      if (order.offset === undefined || order.offset === null || !Number.isFinite(offset)) {
        const dMin = Number(order.rangeMin) - oldBand.min;
        const dMax = Number(order.rangeMax) - oldBand.max;
        if (!Number.isFinite(dMin) || dMin !== dMax) break;
        offset = dMin;
      }
      if (offset !== 0 && !isValidQuoteOffset(offset)) break;

      const rangeMin = newBand.min + offset;
      const rangeMax = newBand.max + offset;
      if (Number(order.rangeMin) === rangeMin && Number(order.rangeMax) === rangeMax) break;

      const patch = { rangeMin, rangeMax, offset, ...(rocketName ? { rocketName } : {}), requotedAt: Date.now() };
      const isMatched = order.status === 'matched';
      const ops: any[] = [{
        orderNumber,
        expectCreatedAt: Number(order.createdAt) || 0,
        expectStatus: [order.status],
        expectFields: { betType: 'range' },
        patch,
      }];
      // The mirror of an auto-matched pair shows the same duel; keep it in step.
      if (isMatched && order.pairedOrderNumber) {
        const mirror = await getOrderRecord(String(order.pairedOrderNumber), env);
        if (mirror && mirror.status === 'matched_paired' && String(mirror.pairedOrderNumber || '') === orderNumber) {
          ops.push({ orderNumber: mirror.orderNumber, expectCreatedAt: Number(mirror.createdAt) || 0, expectStatus: ['matched_paired'], patch });
        }
      }
      const res = await ledger(env, {
        orders: ops,
        lists: [{ key: isMatched ? 'MATCHED_ORDERS_LIST' : 'PENDING_ORDERS_LIST', op: 'upsert', orderNumber }],
      }, ctx);
      if (res.ok) {
        (isMatched ? movedMatched : movedPending).push(res.orders[orderNumber] as Order);
        break;
      }
      // Matched (or cancelled) between the read and the write: look again once.
      if (res.reason === 'order_status') continue;
      console.error(`[Worker] reRangeBandOrdersOnRequote: #${orderNumber} not moved (${res.reason})`);
      break;
    }
  }
  out.pending = movedPending.length;
  out.matched = movedMatched.length;

  // DM only. One notice per player for their open orders, the match card again
  // for each duel so both sides hold the band it will be settled on.
  const lineOf = async (id?: string | null, fallback?: string | null) =>
    (id ? await lineIdForShort(env, id) : null) || fallback || '';
  const tasks: Promise<any>[] = [];
  const byCreator = new Map<string, Order[]>();
  for (const o of movedPending) {
    if (!byCreator.has(o.creatorId)) byCreator.set(o.creatorId, []);
    byCreator.get(o.creatorId)!.push(o);
  }
  for (const [creatorId, list] of byCreator) {
    tasks.push((async () => {
      const to = await lineOf(creatorId, list[0].creatorLineUserId);
      if (!to) return;
      const lines = list.map((o) => `#${o.orderNumber} ${Number(o.amount).toLocaleString()} pt ${o.side === 'low' ? 'ชถ/ต่ำ' : 'ชล/สูง'} · ${o.rangeMin}-${o.rangeMax}s`);
      await pushToLine(to, generateNoticeFlex(`ราคาช่างแก้เป็น ${newBand.min}-${newBand.max}s`, `แผลที่รอคู่ปรับตามราคาใหม่แล้ว\n${lines.join('\n')}`, 'info'), env);
    })());
  }
  for (const o of movedMatched) {
    tasks.push((async () => {
      const flex = generateMatchNotificationFlex(o);
      const cLine = await lineOf(o.creatorId, o.creatorLineUserId);
      const mLine = await lineOf(o.matcherId, o.matcherLineUserId);
      const sends: Promise<any>[] = [];
      if (cLine) sends.push(pushToLine(cLine, flex, env));
      if (mLine && mLine !== cLine) sends.push(pushToLine(mLine, flex, env));
      await Promise.all(sends);
    })());
  }
  await Promise.all(tasks.map((t) => t.catch((e) => console.error('[Worker] re-quote notice failed:', e))));

  if (out.pending || out.matched) {
    console.log(`[Worker] reRangeBandOrdersOnRequote: ${oldBand.min}-${oldBand.max} -> ${newBand.min}-${newBand.max}, moved ${out.pending} open and ${out.matched} matched orders.`);
  }
  return out;
}

/**
 * Pairs up pending_match orders of the same amount on opposite sides (low vs high),
 * marks both as matched to each other, refund-agnostic (balances already held),
 * and notifies both players via DM with the match flex.
 */
export async function autoMatchPendingPairs(env: Env, ctx?: ExecutionContext): Promise<number> {
  try {
    const pending = await getPendingOrdersList(env);
    if (pending.length < 2) return 0;

    // Group by exact amount AND rangeMin AND rangeMax so different offsets never collide
    const byKey = new Map<string, Order[]>();
    for (const o of pending) {
      if (!o || o.status !== 'pending_match') continue;
      const key = `${Number(o.amount)}:${o.rangeMin ?? ''}:${o.rangeMax ?? ''}`;
      if (!byKey.has(key)) byKey.set(key, []);
      byKey.get(key)!.push(o);
    }

    let paired = 0;

    for (const [, group] of byKey) {
      const lows = group.filter((o) => o.side === 'low').sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
      const highs = group.filter((o) => o.side === 'high').sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
      if (lows.length === 0 || highs.length === 0) continue;

      const usedHighs = new Set<string>();
      for (const low of lows) {
        const high = highs.find((h) => !usedHighs.has(h.orderNumber) && h.creatorId !== low.creatorId);
        if (!high) continue;
        usedHighs.add(high.orderNumber);

        // Both orders flip in ONE compare-and-set: each must still be open on
        // its stored record. Without it a player taking either order by hand at
        // the same moment produced two matches over the same stakes. The low
        // order becomes the settled record (matcher = the high creator); the
        // high order is kept as its mirror, `matched_paired`, and never settles.
        // No credit moves: both creators already paid their stake.
        const now = Date.now();
        const lowPatch = {
          status: 'matched',
          pairedOrderNumber: high.orderNumber,
          matcherId: high.creatorId,
          matcherName: high.creatorName,
          matcherLineUserId: high.creatorLineUserId,
          matchedAt: now,
          playerLowId: low.creatorId,
          playerLowName: low.creatorName,
          playerHighId: high.creatorId,
          playerHighName: high.creatorName,
        };
        const highPatch = {
          status: 'matched_paired',
          pairedOrderNumber: low.orderNumber,
          matcherId: low.creatorId,
          matcherName: low.creatorName,
          matcherLineUserId: low.creatorLineUserId,
          matchedAt: now,
          playerLowId: low.creatorId,
          playerLowName: low.creatorName,
          playerHighId: high.creatorId,
          playerHighName: high.creatorName,
        };
        const res = await ledger(env, {
          orders: [
            { orderNumber: low.orderNumber, expectCreatedAt: Number(low.createdAt) || 0, expectStatus: ['pending_match'], expectAmount: Number(low.amount), patch: lowPatch },
            { orderNumber: high.orderNumber, expectCreatedAt: Number(high.createdAt) || 0, expectStatus: ['pending_match'], expectAmount: Number(high.amount), patch: highPatch },
          ],
          lists: [
            { key: 'PENDING_ORDERS_LIST', op: 'remove', orderNumber: low.orderNumber },
            { key: 'PENDING_ORDERS_LIST', op: 'remove', orderNumber: high.orderNumber },
            { key: 'MATCHED_ORDERS_LIST', op: 'upsert', orderNumber: low.orderNumber },
          ],
        }, ctx);
        if (!res.ok) {
          // One of them was taken or cancelled meanwhile; leave both as they are.
          usedHighs.delete(high.orderNumber);
          continue;
        }
        const matchedLow = res.orders[low.orderNumber] as Order;

        const matchFlex = generateMatchNotificationFlex(matchedLow);
        const lowNotify = (await lineIdForShort(env, low.creatorId)) || low.creatorLineUserId || low.creatorId;
        const highNotify = (await lineIdForShort(env, high.creatorId)) || high.creatorLineUserId || high.creatorId;
        await Promise.all([
          pushToLine(lowNotify, matchFlex, env),
          pushToLine(highNotify, matchFlex, env),
        ]);
        paired++;
      }
    }

    console.log(`[Worker] autoMatchPendingPairs: auto-matched ${paired} pairs.`);
    return paired;
  } catch (err) {
    console.error('[Worker] autoMatchPendingPairs error:', err);
    return 0;
  }
}

/**
 * Voids the entire round: cancels BOTH pending_match and matched orders,
 * refunding 100% of points to both creator and matcher.
 */
export async function voidAllRoundOrders(env: Env, ctx?: ExecutionContext): Promise<{ voided: number; failed: number }> {
  let voidedCount = 0;
  let failedCount = 0;
  try {
    // Read strictly: a list that cannot be read is not an empty board, and a
    // listed order with no record is not refunded (R42-06). Both are counted
    // as not refunded, so the round is not reported as voided.
    const lists = await Promise.all(['PENDING_ORDERS_LIST', 'MATCHED_ORDERS_LIST'].map(async (key) => {
      const raw = await state(env).get(key);
      if (raw === null || raw === undefined) return [] as Order[];
      try {
        const v = JSON.parse(raw);
        // A list whose text writes a key twice (an entry's createdAt as 1 and
        // as 3) says two things about an order: nothing is refunded from it
        // (R46-02).
        if (Array.isArray(v) && !hasDuplicateKeys(raw)) return v as Order[];
      } catch (_) { /* counted below */ }
      console.error(`[Worker] voidAllRoundOrders: ${key} cannot be read; not voided`);
      failedCount++;
      return [] as Order[];
    }));

    // Every entry is checked before anything is refunded, grouped by order
    // number (R46-06): the first entry of a number used to decide alone, so
    // a second entry of a different order was never looked at, and an entry
    // with no createdAt was pinned to the record's own.
    const byNumber = new Map<string, Order[]>();
    for (const item of lists.flat()) {
      if (item === null || item === undefined) continue;
      // An entry with no order number cannot be refunded or de-listed: it is
      // counted, not skipped, so the close is not reported done (R44-04).
      if (typeof item !== 'object' || typeof item.orderNumber !== 'string' || !item.orderNumber.trim()) {
        console.error('[Worker] voidAllRoundOrders: an index entry has no order number; needs review');
        failedCount++;
        continue;
      }
      if (!byNumber.has(item.orderNumber)) byNumber.set(item.orderNumber, []);
      byNumber.get(item.orderNumber)!.push(item);
    }
    for (const [no, items] of byNumber) {
      const stamps = new Set(items.map((x) => (x.createdAt === undefined || x.createdAt === null ? 'none' : String(Number(x.createdAt)))));
      if (stamps.has('none') || stamps.size > 1) {
        console.error(`[Worker] voidAllRoundOrders: ${no} is listed ${stamps.has('none') ? 'without the time it was made' : 'for more than one order'}; needs review`);
        failedCount++;
        continue;
      }
      const item = items[0];
      const order = await getOrderRecord(item.orderNumber, env);
      if (!order) {
        console.error(`[Worker] voidAllRoundOrders: ${item.orderNumber} is listed but has no order record; needs review`);
        failedCount++;
        continue;
      }
      // The entry names the order it was made for by its createdAt. A newer
      // order filed under the same number is not this entry's, and is not
      // refunded from it: the record compared with itself always matched
      // (R44-05).
      if (Number(item.createdAt) !== Number(order.createdAt)) {
        console.error(`[Worker] voidAllRoundOrders: ${item.orderNumber} is listed for an older order (createdAt ${item.createdAt}, record ${order.createdAt}); needs review`);
        failedCount++;
        continue;
      }
      // One atomic step per order: refunds both sides from the stored record
      // and removes it from both lists.
      const refund = await refundOrderOnce({ ...order, createdAt: item.createdAt }, env, ctx, 'void_round');
      if (refund.refunded) voidedCount++;
      else if (refundStillOwed(refund)) failedCount++;
    }

    console.log(`[Worker] voidAllRoundOrders: Voided and refunded ${voidedCount} orders 100%.`);
  } catch (err) {
    console.error('[Worker] voidAllRoundOrders error:', err);
    failedCount++;
  }
  return { voided: voidedCount, failed: failedCount };
}

export async function getPendingOrdersList(env: Env): Promise<Order[]> {
  try {
    const cached = await state(env).get('PENDING_ORDERS_LIST');
    if (cached !== null) {
      const list = JSON.parse(cached) as Order[];
      return list.filter((o) => o && (o.status === 'pending_match' || o.status === 'pending_hold'));
    }
    // Fallback removed: KV_ORDERS.list is too slow for the hot path.
    // PENDING_ORDERS_LIST is the primary index.
    return [];
  } catch (err) {
    console.error('[Worker] getPendingOrdersList error:', err);
    return [];
  }
}

// Index-list helpers. Each is one atomic list edit inside the Durable Object
// (a read-modify-write here lost entries when two orders changed in the same
// moment), and none expire: an index entry that silently expired took a held
// stake with it.
async function editOrderList(key: string, op: 'upsert' | 'remove', orderNumber: string, env: Env, cap?: number): Promise<void> {
  const res = await ledger(env, { lists: [{ key, op, orderNumber: orderNumber.trim().replace(/^#/, ''), cap }] });
  if (!res.ok) console.error(`[Worker] ${key} ${op} #${orderNumber} failed: ${res.reason}`);
}

export async function addToPendingOrdersList(order: Order, env: Env): Promise<void> {
  await editOrderList('PENDING_ORDERS_LIST', 'upsert', order.orderNumber, env);
}

export async function removeFromPendingOrdersList(orderNo: string, env: Env): Promise<void> {
  await editOrderList('PENDING_ORDERS_LIST', 'remove', orderNo, env);
}

export async function addToMatchedOrdersList(order: Order, env: Env): Promise<void> {
  await editOrderList('MATCHED_ORDERS_LIST', 'upsert', order.orderNumber, env);
}

export async function removeFromMatchedOrdersList(orderNo: string, env: Env): Promise<void> {
  await editOrderList('MATCHED_ORDERS_LIST', 'remove', orderNo, env);
}

export async function getMatchedOrdersList(env: Env): Promise<Order[]> {
  try {
    const cached = await state(env).get('MATCHED_ORDERS_LIST');
    return cached ? JSON.parse(cached) : [];
  } catch (err) {
    console.error('[Worker] getMatchedOrdersList error:', err);
    return [];
  }
}

export async function getInFlightRounds(env: Env): Promise<InFlightRound[]> {
  try {
    const cached = await state(env).get('IN_FLIGHT_ROUNDS');
    if (!cached) return [];
    const parsed = JSON.parse(cached);
    return Array.isArray(parsed) ? parsed : [];
  } catch (err) {
    console.error('[Worker] getInFlightRounds error:', err);
    return [];
  }
}

/**
 * IN_FLIGHT_ROUNDS read strictly, for steps that move money: null when it
 * cannot be read or is not a list of rounds. getInFlightRounds answers []
 * for that, and closing the round then took the parked pairs as none
 * (R44-04).
 */
export async function readInFlightRoundsStrict(env: Env): Promise<InFlightRound[] | null> {
  const raw = await state(env).get('IN_FLIGHT_ROUNDS');
  if (raw === null || raw === undefined) return [];
  try {
    const v = JSON.parse(raw);
    if (!Array.isArray(v)) return null;
    if (v.some((r) => r !== null && (typeof r !== 'object' || Array.isArray(r) || (r.matchedOrders !== undefined && !Array.isArray(r.matchedOrders))))) return null;
    return v.filter((r) => r !== null);
  } catch (_) {
    return null;
  }
}

export async function saveInFlightRounds(rounds: InFlightRound[], env: Env): Promise<void> {
  try {
    await state(env).put('IN_FLIGHT_ROUNDS', JSON.stringify(rounds));
  } catch (err) {
    console.error('[Worker] saveInFlightRounds error:', err);
  }
}

/** A fresh, unique rocket-round ID. Every path that opens a new rocket must use one. */
export function newRoundId(): string {
  return `RND_${Date.now()}_${Math.floor(1000 + Math.random() * 9000)}`;
}

/** Calendar day in Thailand (UTC+7, no DST), e.g. "2026-10-25". */
export function bangkokDay(ts: number = Date.now()): string {
  return new Date(ts + 7 * 3600_000).toISOString().slice(0, 10);
}

/** Index key of every order settled on one Thai calendar day. */
export function dailySettledKey(day: string): string {
  return `SETTLED_DAY_${day}`;
}

/** Orders settled on `day`, newest first. */
export async function getDailySettledOrders(day: string, env: Env): Promise<Order[]> {
  try {
    const raw = await state(env).get(dailySettledKey(day));
    const list = raw ? JSON.parse(raw) : [];
    return Array.isArray(list) ? list.filter((o: any) => o && o.status === 'settled') : [];
  } catch (err) {
    console.error('[Worker] getDailySettledOrders error:', err);
    return [];
  }
}

/**
 * Parks the current rocket round (Rocket A) and its locked matched orders into
 * `IN_FLIGHT_ROUNDS` so that the active betting board (`ACTIVE_ROUND`,
 * `PENDING_ORDERS_LIST`, `MATCHED_ORDERS_LIST`) is 100% free and isolated for
 * the next rocket (Rocket B) while Rocket A is still in the air awaiting
 * flight-time settlement.
 *
 * Unquoted pre-quote orders and unmatched pending orders of Rocket A are
 * cancelled and refunded 100% first, so only locked matched orders travel into
 * the in-flight settlement queue.
 */
export async function parkCurrentRoundToInFlight(
  env: Env,
  ctx?: ExecutionContext,
  forcePark: boolean = false
): Promise<{ parkedRound: InFlightRound | null; refundedPending: number; refundedUnquoted: number }> {
  const roundStr = await state(env).get('ACTIVE_ROUND');
  const round: RocketRound = roundStr
    ? JSON.parse(roundStr)
    : { name: 'บั้งไฟสด', targetMin: 330, targetMax: 380, status: 'ACTIVE', isChotoy: false, quoteReleased: false, updatedAt: Date.now() };

  // A forced park records the rocket as in flight even with no matched orders.
  // Only a rocket that is open or past Final Call can be in flight: forcing it
  // after the round was already RESOLVED / VOID left an empty parked round the
  // admin then had to void by hand.
  const mayForce = forcePark && (round.status === 'ACTIVE' || round.status === 'CLOSED');

  // Lock Rocket A before touching its orders. Parking used to run with the
  // round still ACTIVE, so a "ต" landing mid-park matched an order of Rocket A
  // into the list that then became Rocket B's — and it settled on Rocket B's
  // flight time. The caller opens the next round afterwards.
  if (round.status === 'ACTIVE') {
    await state(env).put('ACTIVE_ROUND', JSON.stringify({ ...round, status: 'CLOSED', updatedAt: Date.now() }));
  }

  let refundedUnquoted = 0;
  if (round.quoteReleased !== true) {
    const unq = await cancelHeldPreQuoteOrders(env, ctx);
    refundedUnquoted = unq.cancelled;
  }

  const pendingRes = await clearAllPendingOrders(env, ctx);
  const refundedPending = pendingRes.cleared;

  const roundId = `FLT_${Date.now()}_${Math.floor(100 + Math.random() * 900)}`;
  // Every still-matched order moves into the parked round and the matched
  // board is emptied, in one atomic step inside the Durable Object.
  const parkedRound = (await state(env).parkMatched({
    roundId,
    name: round.name || 'บั้งไฟสด',
    targetMin: Number(round.targetMin) || 330,
    targetMax: Number(round.targetMax) || 380,
    isChotoy: Boolean(round.isChotoy),
    quoteReleased: Boolean(round.quoteReleased),
  }, mayForce)) as InFlightRound | null;

  return { parkedRound, refundedPending, refundedUnquoted };
}

/**
 * Voids a specific parked In-Flight round (e.g., Rocket A misfired mid-flight)
 * and refunds 100% of its matched orders without touching Rocket B's active
 * betting board.
 */
export async function voidInFlightRound(
  roundId: string,
  env: Env,
  ctx?: ExecutionContext
): Promise<{ found: boolean; voided: number; failed: number; roundName?: string }> {
  const inFlightList = await getInFlightRounds(env);
  const target = inFlightList.find((r) => r.roundId === roundId);
  if (!target) {
    return { found: false, voided: 0, failed: 0 };
  }

  // Refund first, remove the round last. In the other order a failure part-way
  // left orders with stakes held and no round left to void or settle them.
  // Each refund is idempotent, so retrying a half-finished void is safe.
  let voidedCount = 0;
  let failedCount = 0;
  for (const item of target.matchedOrders || []) {
    if (item === null || item === undefined) continue;
    // A parked pair with no order number cannot be refunded: the round stays
    // parked for a person to check, instead of being removed with the stakes
    // still held (R44-04).
    if (typeof item !== 'object' || typeof item.orderNumber !== 'string' || !item.orderNumber.trim()) {
      console.error(`[Worker] voidInFlightRound: ${roundId} holds a pair with no order number; needs review`);
      failedCount++;
      continue;
    }
    // The parked snapshot's createdAt pins the refund to THIS order even if its
    // number has since been reused; the amounts come from the stored record.
    const refund = await refundOrderOnce(item, env, ctx, 'void_in_flight', {
      allowedStatuses: ['matched', 'refunding'],
    });
    if (refund.refunded) voidedCount++;
    else if (refundStillOwed(refund)) failedCount++;
  }

  // A refund that could not be written leaves that pair's stakes held. The
  // round stays parked so the void can be run again; it used to be removed
  // regardless, and the pair was then left with nothing to void or settle it.
  if (failedCount === 0) await state(env).removeInFlight(roundId);
  return { found: true, voided: voidedCount, failed: failedCount, roundName: target.name };
}

async function resolveOrderNumber(
  inputNo: string | undefined | null,
  excludeCreatorId: string | null,
  env: Env,
  groupId: string | null = null
): Promise<string | null> {
  // If no specific order number passed, find the latest pending open bet
  // on this group's own board.
  if (!inputNo || inputNo.trim() === '') {
    const pendingList = (await getPendingOrdersList(env)).filter((o) => takeableFrom(o, groupId));
    if (!pendingList || pendingList.length === 0) return null;
    const candidate = pendingList.find((o) => !excludeCreatorId || o.creatorId !== excludeCreatorId);
    return candidate ? candidate.orderNumber : pendingList[0].orderNumber;
  }

  const cleanNo = inputNo.trim().replace(/^#/, '');

  // 1. Direct KV lookup
  const direct = await getOrderRecord(cleanNo, env);
  if (direct) return cleanNo;

  // 2. Pending list exact match
  const pendingList = await getPendingOrdersList(env);
  const foundPending = pendingList.find((o) => o.orderNumber === cleanNo);
  if (foundPending) return foundPending.orderNumber;

    // 3. Fallback: Scan KV_ORDERS prefix removed for performance.
    return null;

  return null;
}

// ── User Profile, Transactions & Group Helpers ──

/**
 * Choose which of two duplicate player records supplies the balance.
 * Prefers the record with the newer `updatedAt`; falls back to the existing
 * value when timestamps are missing or equal.
 */
function pickNewerBalance(existing: any, incoming: any): number {
  const existingBal = Number(existing?.balance) || 0;
  const incomingBal = Number(incoming?.balance) || 0;
  const hasIncoming = incoming?.balance !== undefined && !Number.isNaN(Number(incoming.balance));
  if (!hasIncoming) return existingBal;

  const existingAt = Number(existing?.updatedAt) || 0;
  const incomingAt = Number(incoming?.updatedAt) || 0;
  // No comparable timestamps on either side: keep prior behaviour (incoming wins).
  if (!existingAt || !incomingAt || incomingAt >= existingAt) return incomingBal;
  return existingBal;
}

export function deduplicatePlayers(list: any[]): any[] {
  if (!Array.isArray(list)) return [];
  const map = new Map<string, any>();

  for (const p of list) {
    if (!p) continue;
    const lineId = (p.lineUserId && String(p.lineUserId).trim().startsWith('U')) ? String(p.lineUserId).trim() : '';
    const shortId = (p.shortId && String(p.shortId).trim().startsWith('PL')) ? String(p.shortId).trim() :
                    (p.id && String(p.id).trim().startsWith('PL')) ? String(p.id).trim() : '';

    // Find if this player already exists under lineId, shortId, or id
    let existingKey: string | null = null;
    for (const [k, item] of map.entries()) {
      const matchLine = lineId && item.lineUserId && item.lineUserId === lineId;
      const matchShort = shortId && (item.shortId === shortId || item.id === shortId);
      const matchId = (p.id && (item.id === p.id || item.shortId === p.id));
      if (matchLine || matchShort || matchId) {
        existingKey = k;
        break;
      }
    }

    const primaryKey = lineId || shortId || p.id || (p.displayName || p.name);
    if (!primaryKey) continue;

    if (existingKey) {
      const existing = map.get(existingKey);
      // Merge records: preserve all non-empty fields, prioritize highest balance or newest
      const merged = {
        ...existing,
        ...p,
        id: shortId || existing.shortId || existing.id || primaryKey,
        shortId: shortId || existing.shortId || existing.id || primaryKey,
        lineUserId: lineId || existing.lineUserId || '',
        name: p.displayName || p.name || existing.displayName || existing.name || 'ผู้เล่น',
        displayName: p.displayName || p.name || existing.displayName || existing.name || 'ผู้เล่น',
        // Balance: the NEWER record wins, not merely the later one in the array.
        // syncWithSheets appends Google Sheets rows after the live KV rows, and
        // that Sheets mirror is written on a throttle, so "last in array" used
        // to let a stale sheet row overwrite the authoritative live balance —
        // making the Admin Console briefly show an old number after an approval.
        balance: pickNewerBalance(existing, p),
        bankName: p.bankName || existing.bankName || '',
        accountNumber: p.accountNumber || p.bankAccount || existing.accountNumber || existing.bankAccount || '',
        bankAccount: p.bankAccount || p.accountNumber || existing.bankAccount || existing.accountNumber || '',
        accountName: p.accountName || existing.accountName || p.displayName || p.name || '',
        // As stored, 0 when unknown: the console sends it back as proof of
        // the account it showed (R46-09).
        registeredAt: Number(existing.registeredAt) || Number(p.registeredAt) || 0,
        updatedAt: Math.max(existing.updatedAt || 0, p.updatedAt || 0),
      };
      map.set(existingKey, merged);
    } else {
      map.set(primaryKey, {
        ...p,
        id: shortId || p.id || primaryKey,
        shortId: shortId || p.id || primaryKey,
        lineUserId: lineId || p.lineUserId || '',
        name: p.displayName || p.name || 'ผู้เล่น',
        displayName: p.displayName || p.name || 'ผู้เล่น',
        balance: Number(p.balance) || 0,
        bankName: p.bankName || '',
        accountNumber: p.accountNumber || p.bankAccount || '',
        bankAccount: p.bankAccount || p.accountNumber || '',
        accountName: p.accountName || p.displayName || p.name || '',
        registeredAt: Number(p.registeredAt) || 0,
        updatedAt: Number(p.updatedAt) || 0,
      });
    }
  }
  return Array.from(map.values());
}

/** A directory row or record left out of the player list, and why. */
export interface HeldPlayerRow { id: string; reason: string }

/** The player list as the console shows it (see getPlayersView). */
export async function getPlayersList(env: Env): Promise<any[]> {
  return (await getPlayersView(env)).players;
}

/**
 * The player list, with the rows and records left out of it and why. A row
 * the Durable Object holds back (another owner, a balance that cannot be
 * read, duplicates that disagree) and a record whose balance cannot be read
 * are not accounts to pay; they are returned in `held` so the console can
 * show that something needs checking (R40-12, R42-08). The player records
 * are scanned only when there is no directory at all: when every row was
 * held, the list used to be rebuilt from the records with nothing shown.
 */
export async function getPlayersView(env: Env): Promise<{ players: any[]; held: HeldPlayerRow[] }> {
  const held: HeldPlayerRow[] = [];
  try {
    let list: any[] = [];
    let directoryPresent = false;
    const view = (env as any).ROCKET_STATE ? await state(env).playerDirectory() : null;
    if (view) {
      if (!view.ok) throw new Error(`player directory unreadable: ${view.reason || 'unknown'}`);
      list = view.rows || [];
      held.push(...(view.held || []));
      directoryPresent = list.length > 0 || held.length > 0;
    } else {
      const cached = await state(env).get('PLAYERS_LIST');
      if (cached) {
        try { list = JSON.parse(cached); } catch (_) {}
      }
      // Without the Durable Object, at least a balance that cannot be read
      // is not listed as 0.
      if (Array.isArray(list)) {
        list = list.filter((p) => {
          if (p && typeof p === 'object' && balanceReadable(p.balance)) return true;
          held.push({ id: p && typeof p === 'object' ? String(p.shortId || p.id || p.lineUserId || '') : '', reason: 'balance unreadable' });
          return false;
        });
      } else list = [];
      directoryPresent = list.length > 0 || held.length > 0;
    }

    if (!directoryPresent) {
      const scanRes = await state(env).list({ prefix: 'USER_' });
      if (scanRes.keys && scanRes.keys.length > 0) {
        const promises = scanRes.keys.map(k => state(env).get(k.name));
        const raws = await Promise.all(promises);
        // Only records that belong under their own key, with a balance that
        // can be read, are listed (R38-08, R42-08); the rest are held for a
        // person to check, not shown as accounts or as 0.
        // Grouped by player as the ledger groups them: a short id claimed by
        // records of two different owners is nobody's account, and a
        // player's two records must agree (R44-08).
        list = [];
        const byShort = new Map<string, Array<{ key: string; rec: any }>>();
        raws.forEach((r, i) => {
          if (!r) return;
          const key = scanRes.keys[i].name;
          try {
            const rec = JSON.parse(r) as PlayerProfile;
            if (!recordFitsKey(key, rec)) held.push({ id: key.slice(5), reason: 'record does not match its key' });
            else if (!balanceReadable((rec as any)?.balance)) held.push({ id: key.slice(5), reason: 'balance unreadable' });
            else {
              const sid = String(rec.shortId || key.slice(5));
              if (!byShort.has(sid)) byShort.set(sid, []);
              byShort.get(sid)!.push({ key, rec });
            }
          } catch (_) {
            held.push({ id: key.slice(5), reason: 'record unreadable' });
          }
        });
        for (const [sid, recs] of byShort) {
          const ownerOf = (x: any) => (typeof x.lineUserId === 'string' && x.lineUserId.trim()) || String(x.shortId || '');
          const owners = new Set(recs.map(({ rec }) => ownerOf(rec)));
          if (owners.size > 1) {
            held.push({ id: sid, reason: `records of ${[...owners].join(' and ')} share this short id` });
            continue;
          }
          const lineRec = recs.find(({ key }) => key.slice(5).startsWith('U'))?.rec || null;
          const shortRec = recs.find(({ key }) => !key.slice(5).startsWith('U'))?.rec || null;
          const why = recs.length > 2 ? 'more than two records' : splitProblem(lineRec, shortRec);
          if (why) { held.push({ id: sid, reason: why }); continue; }
          list.push(mergeSplit(lineRec, shortRec));
        }
      }
    }
    for (const h of held) console.warn(`[Worker] getPlayersList: ${h.id || '?'} held back (${h.reason})`);

    // Read-only. This used to save the rebuilt / de-duplicated list back, a
    // read-modify-write from outside the DO. The console polls this every few
    // seconds, so a poll that read the list just before a Factory Reset
    // deleted it wrote every player and balance straight back, and returning
    // players were then restored from it with their old credit. PLAYERS_LIST
    // is written only by the DO (saveProfile / txn), atomically.
    const dedupedList = deduplicatePlayers(list).filter((p) => {
      // Two different payout numbers on one record: listed with neither
      // (R44-09).
      if (payoutNumberOf(p) !== null) return true;
      held.push({ id: String(p.shortId || p.id || p.lineUserId || ''), reason: 'two payout numbers on one record' });
      return false;
    });

    const avatars = ['🐉', '🐯', '🦅', '🦁', '🐻', '🐼', '🦊', '🦉'];
    const players = dedupedList.map((p, idx) => ({
      id: p.shortId || p.id || p.lineUserId,
      shortId: p.shortId || p.id,
      name: p.displayName || p.name || 'ผู้เล่น',
      displayName: p.displayName || p.name || 'ผู้เล่น',
      balance: Number(p.balance) || 0,
      joinDate: p.registeredAt ? new Date(p.registeredAt).toLocaleDateString('th-TH', { timeZone: 'Asia/Bangkok' }) : '-',
      bankName: p.bankName || '',
      bankAccount: payoutNumberOf(p) || '',
      accountName: p.accountName || p.displayName || p.name || '',
      // The opening of the account this row shows; a console edit sends it
      // back so it cannot land on an account opened again since (R44-02).
      accountId: typeof p.accountId === 'string' ? p.accountId : '',
      registeredAt: Number(p.registeredAt) || 0,
      // Payout-account change record (payout page flags a change < 24 h).
      bankUpdatedAt: Number(p.bankUpdatedAt) || 0,
      bankUpdatedBy: p.bankUpdatedBy || '',
      previousBank: p.previousBank || null,
      isUser: false,
      avatar: avatars[idx % avatars.length],
      lineUserId: p.lineUserId || '',
    }));
    return { players, held };
  } catch (err) {
    console.error('[Worker] getPlayersList error:', err);
    return { players: [], held };
  }
}

/**
 * Change a player's name or payout account by one of their ids, in the
 * ledger's own step (RocketStateDO.editPlayer): the stored record is read and
 * only the named fields change, so a copy read earlier can never re-create a
 * deleted player or put back an older account (R40-01, R40-02). Returns the
 * stored profile when it was written; otherwise the reason, and nothing is
 * written. There is no KV fallback.
 */
export async function updatePlayerFields(
  env: Env, id: string, patch: Record<string, unknown>, ctx?: ExecutionContext
): Promise<{ ok: boolean; profile?: PlayerProfile; reason?: string }> {
  try {
    const r = await state(env).editPlayer(id, patch);
    if (r?.ok && r.profile) {
      syncBalanceToSheets(env, r.profile, ctx);
      return { ok: true, profile: r.profile as PlayerProfile };
    }
    console.error(`[Worker] updatePlayerFields: ${id} not changed (${r?.reason || 'unknown'})`);
    return { ok: false, reason: r?.reason || 'error' };
  } catch (err) {
    if (/actor_revoked|auth_store_unavailable/.test(String((err as Error)?.message || ''))) throw err;
    console.error('[Worker] updatePlayerFields error:', err);
    return { ok: false, reason: 'unavailable' };
  }
}

/**
 * Retired (R40-01, R40-02, R40-07): always false, nothing written. It saved
 * a whole profile copy, which re-created a player deleted in between and put
 * back an older payout account, and without the Durable Object it wrote
 * keys one by one over other players' records. A stored player is changed
 * with updatePlayerFields; players are created by registration (LINE) or by
 * the ledger's create step (console).
 */
export async function savePlayerProfile(
  profile: PlayerProfile, _env: Env, _ctx?: ExecutionContext, _opts: { createOnly?: boolean } = {}
): Promise<boolean> {
  console.error(`[Worker] savePlayerProfile is retired; ${profile?.shortId || '?'} not saved (use updatePlayerFields)`);
  return false;
}

/**
 * The Google Sheet is a reporting copy (owner decision, 18 Dec 2026): the
 * ledger is the only source of truth and nothing reads balances back from the
 * sheet. Every update carries a version (send time, ms) so the sheet keeps the
 * newest one when updates arrive out of order, and the original event time so
 * a late update does not move a row to another day. A write counts only when
 * Apps Script answers success; it is retried twice, then logged in
 * SHEET_SYNC_FAILURES for the comparison check (`syncWithSheets`).
 */
/**
 * Sheet version = the ledger revision the Durable Object stamped on the record
 * or profile when it was committed (`_rev`), so a delayed old value always
 * carries its old version. A value with no revision gets 1: it fills an empty
 * sheet row but never replaces anything the ledger has versioned.
 */
export function sheetVersionOf(v: { _rev?: unknown; rev?: unknown } | null | undefined): number {
  return Number(v?._rev) || Number(v?.rev) || 1;
}

export async function postToSheets(env: Env, body: Record<string, unknown>, label: string): Promise<boolean> {
  if (!env.GAS_FALLBACK_URL) return false;
  const delays = [0, 2000, 6000];
  let lastError = '';
  for (const wait of delays) {
    if (wait) await new Promise((r) => setTimeout(r, wait));
    try {
      const res = await fetch(env.GAS_FALLBACK_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain;charset=utf-8' },
        body: JSON.stringify({ ...body, apiKey: env.ADMIN_API_KEY }),
      });
      const type = res.headers.get('content-type') || '';
      if (!res.ok || !type.includes('json')) { lastError = `HTTP ${res.status}`; continue; }
      const json: any = await res.json().catch(() => null);
      const data = json?.data;
      if (!json || json.success === false || data?.success === false || data?.ok === false) {
        lastError = String(json?.error || data?.error || 'rejected');
        // A refusal by the script (bad key, unknown function) will not pass on retry.
        if (/key|unknown function|unauthor/i.test(lastError)) break;
        continue;
      }
      return true;
    } catch (e) {
      lastError = String((e as Error)?.message || e);
    }
  }
  console.warn(`[Worker] Sheets ${label} not written: ${lastError}`);
  try {
    const raw = await state(env).get('SHEET_SYNC_FAILURES');
    const list = raw ? (JSON.parse(raw) as unknown[]) : [];
    list.unshift({ at: Date.now(), label, error: lastError.slice(0, 200) });
    await state(env).put('SHEET_SYNC_FAILURES', JSON.stringify(list.slice(0, 200)));
  } catch (_) { /* the log is best effort */ }
  return false;
}

/** Offload a balance to the Google Sheets mirror in the background — throttled per user. */
export function syncBalanceToSheets(
  env: Env,
  p: { lineUserId?: string; shortId?: string; balance?: number; after?: number; displayName?: string; rev?: number; _rev?: number },
  ctx?: ExecutionContext
): void {
  if (!env.GAS_FALLBACK_URL || !p.lineUserId) return;
  const lineUserId = p.lineUserId;
  const balance = p.after ?? p.balance;
  // The ledger's own short id goes along, so the sheet files the balance on
  // this player's row. Deriving it from the LINE id there matched a
  // hand-made player's row (PL123456) and wrote over their balance (R32-04).
  const shortId = typeof p.shortId === 'string' && p.shortId.startsWith('PL') ? p.shortId : '';
  // The version is the revision the balance was committed under.
  const send = (bal: number | undefined, name: string | undefined, version: number) =>
    postToSheets(env, {
      functionName: 'adminSetPlayerBalance',
      args: [lineUserId, bal, name, true, version, shortId],
    }, `balance ${lineUserId}`);
  const runGasSync = async () => {
    if (!(await isGasSyncThrottled('SAVE', lineUserId, env))) {
      await send(balance, p.displayName, sheetVersionOf(p));
      return;
    }
    // Throttled: this change is not sent now. Dropping it left the sheet on an
    // older balance whenever a player's last move of a burst fell inside the
    // window (bet at 0s, payout at 5s: the sheet kept the post-bet figure).
    // One trailing sync per window sends whatever the balance is by then.
    if (!ctx || (await isGasSyncThrottled('TRAIL', lineUserId, env))) return;
    await new Promise((r) => setTimeout(r, (GAS_SYNC_THROTTLE_SECONDS + 1) * 1000));
    const raw = await state(env).get(`USER_${lineUserId}`).catch(() => null);
    if (!raw) return;
    try {
      const latest = JSON.parse(raw) as PlayerProfile;
      if (!recordFitsKey(`USER_${lineUserId}`, latest) || !balanceReadable((latest as any).balance)) return;
      await send(Number(latest.balance) || 0, latest.displayName, sheetVersionOf(latest as any));
    } catch (_) {}
  };
  if (ctx) {
    ctx.waitUntil(runGasSync());
  } else {
    runGasSync().catch(() => {});
  }
}

/**
 * Run one atomic ledger transaction (see RocketStateDO.txn). This is the ONLY
 * way player credit may change: the balance check and the debit/credit happen
 * in the same indivisible step as the order or ledger change they belong to.
 */
export async function ledger(env: Env, spec: TxnSpec, ctx?: ExecutionContext): Promise<TxnResult> {
  const res = await state(env).txn(spec);
  if (res.ok) {
    for (const b of res.balances) syncBalanceToSheets(env, b, ctx);
  } else if (res.reason === 'unavailable' || res.reason === 'error') {
    console.error(`[Worker] ledger txn failed: ${res.reason} ${res.detail || ''}`);
  }
  return res;
}

/**
 * A ledger commit whose outcome can always be settled. It carries a one-off
 * receipt claim; if the answer from the Durable Object is lost (the commit may
 * have landed), the receipt is settled: `settled` is 'committed' (it landed),
 * 'not_committed' (it did not, and now never can) or 'unknown' (the store
 * could not be reached to tell). Audit R32-02, 19 Dec 2026: a lost answer
 * used to be reported to the admin as "balance unchanged".
 */
export async function ledgerWithReceipt(
  env: Env, spec: TxnSpec, ctx?: ExecutionContext
): Promise<TxnResult & { settled?: 'committed' | 'not_committed' | 'unknown'; receipt?: any }> {
  const receipt = `ADMINOP_${crypto.randomUUID()}`;
  const res = await ledger(env, { ...spec, receipt }, ctx);
  if (res.ok || !res.uncertain) return res;
  const settled = await state(env).settleReceipt(receipt);
  return { ...res, settled: settled.state, receipt: settled.payload };
}

/**
 * After a commit is confirmed late, send the Sheets mirror exactly what that
 * commit wrote: each journal entry by its own id (the stored record, with its
 * revision), and each balance it set. Nothing is looked up by player or
 * amount, and nothing new is written to the ledger (R33-03). The mirror keys
 * entries by id and version, so sending one twice changes nothing.
 */
export async function mirrorRecovered(env: Env, receipt: any, ctx?: ExecutionContext): Promise<{ sent: number; pending: number }> {
  const out = { sent: 0, pending: 0 };
  if (!receipt || receipt.committed !== true) return out;
  const copies: any[] = Array.isArray(receipt.entries) ? receipt.entries : [];
  for (const id of Array.isArray(receipt.transactions) ? receipt.transactions : []) {
    // The permanent record first; failing that, the copy the commit stored
    // in its receipt (R34-06).
    const rec = (await getTxRecord(String(id), env).catch(() => null)) || copies.find((c) => c && c.id === id) || null;
    if (rec) {
      mirrorTransactionToSheets(rec as Transaction, env, ctx);
      out.sent++;
      continue;
    }
    // Neither can be read: never dropped silently. It is listed with the
    // failed Sheets writes (shown in the comparison check) by id, for a
    // re-send that adds nothing to the ledger, and the caller is told.
    out.pending++;
    try {
      const raw = await state(env).get('SHEET_SYNC_FAILURES');
      const list = raw ? (JSON.parse(raw) as unknown[]) : [];
      list.unshift({ at: Date.now(), label: `transaction ${id} (confirmed late, not mirrored)`, txId: String(id), error: 'record not readable' });
      await state(env).put('SHEET_SYNC_FAILURES', JSON.stringify(list.slice(0, 200)));
    } catch (_) { /* the warning below still reaches the caller */ }
  }
  for (const b of Array.isArray(receipt.balances) ? receipt.balances : []) {
    // The balance this commit left, with its revision: a later change has a
    // higher revision and is not undone by this copy.
    syncBalanceToSheets(env, { lineUserId: b.lineUserId || b.shortId, shortId: b.shortId, after: Number(b.after) || 0, rev: Number(b.rev) || 0 }, ctx);
  }
  return out;
}

// One LINE user id rule for creating a player, the admin chat and every
// console lookup (R32-07, R33-05). See lineId.ts.
export { isLineUserId, cleanLineUserId } from './lineId.js';
import { balanceReadable } from './balance.js';
import { payoutNumberOf, splitProblem, mergeSplit } from './playerRecord.js';
import { hasDuplicateKeys } from './rawJson.js';
import { txStillOpen } from './txStatus.js';
import { isLineUserId as isLineUserIdLocal } from './lineId.js';

/**
 * The LINE user behind a player id, by the rule the ledger uses (R33-02).
 * A LINE id is returned as is. For a short id, the player record's own owner
 * field decides: a hand-made player (owner PL…) has no LINE user, whatever a
 * RAW_LINE link says. RAW_LINE_<id> is used only when the record names no
 * owner (legacy) or there is no record. Used to address notices, so a stale
 * link can never send one player's money messages to another.
 */
export async function lineIdForShort(env: Env, id: string | null | undefined): Promise<string> {
  const key = String(id || '').trim();
  if (!key) return '';
  // Only a well-formed LINE id is ever a target (R34-07).
  if (isLineUserIdLocal(key)) return key;
  const [rec, link, dirRaw] = await Promise.all([
    state(env).get(`USER_${key}`), state(env).get(`RAW_LINE_${key}`), state(env).get('PLAYERS_LIST'),
  ]);
  let owner = '';
  if (rec) { try { owner = String(JSON.parse(rec)?.lineUserId || '').trim(); } catch (_) { owner = ''; } }
  if (owner) return isLineUserIdLocal(owner) ? owner : '';
  const line = link || '';
  if (!isLineUserIdLocal(line)) return '';
  // A link alone is not proof (R34-01): the LINE user's own record must be
  // filed under this id, and no directory row for this id may name anyone else.
  const lineRec = await state(env).get(`USER_${line}`);
  let filed = '';
  if (lineRec) { try { filed = String(JSON.parse(lineRec)?.shortId || ''); } catch (_) { filed = ''; } }
  if (filed !== key) return '';
  let dir: any[] = [];
  try { dir = dirRaw ? JSON.parse(dirRaw) : []; } catch (_) { dir = []; }
  if (Array.isArray(dir) && dir.some((p) => p && (p.shortId === key || p.id === key) && String(p.lineUserId || '').trim() && String(p.lineUserId).trim() !== line)) return '';
  return line;
}

/**
 * Which opening of an account a profile was read from (see
 * PlayerProfile.accountId). Sent with work that lands later, so it is refused
 * on an account deleted and opened again in between (R42-01, R42-10).
 */
export function accountRefOf(p: PlayerProfile): { accountId: string; registeredAt: number } {
  return { accountId: typeof p.accountId === 'string' ? p.accountId : '', registeredAt: Number(p.registeredAt) || 0 };
}

/** The payout account a profile shows, as the ledger compares it. */
function payoutAccountRead(p: PlayerProfile): { bankName: string; accountNumber: string; accountName: string } {
  return { bankName: String(p.bankName || ''), accountNumber: payoutNumberOf(p) ?? String(p.accountNumber || ''), accountName: String(p.accountName || '') };
}

/** The stored profile for a player id pair, read without creating anything. */
export async function storedProfileOf(env: Env, shortId?: string, lineUserId?: string): Promise<PlayerProfile | null> {
  // Both records of the pair are read, and must agree, as the ledger reads
  // them: the first one found showed 0 while the ledger paid from 888
  // (R44-08).
  const found: Array<PlayerProfile | null> = [];
  for (const key of [lineUserId && lineUserId.startsWith('U') ? lineUserId : '', shortId || '']) {
    if (!key) { found.push(null); continue; }
    try {
      const raw = await state(env).get(`USER_${key}`);
      if (!raw) { found.push(null); continue; }
      const rec = JSON.parse(raw) as PlayerProfile;
      // A record that does not belong under the key it was read from is not
      // this player's (R38-08): never answered as their account. Nor is one
      // that names a different id of the pair asked for: S/A read from a
      // USER_S that belongs to B was answered as B (R40-12).
      if (!recordFitsKey(`USER_${key}`, rec)) return null;
      const owner = typeof rec.lineUserId === 'string' ? rec.lineUserId.trim() : '';
      // Asked for S/A, the record must name A (or, an old record, nobody): a
      // hand-made player S that names itself is not A's (R42-08).
      if (lineUserId && lineUserId.startsWith('U') && owner && owner !== lineUserId) return null;
      if (shortId && rec.shortId && String(rec.shortId) !== shortId) return null;
      // A balance that cannot be read is not shown as an account (R42-08).
      if (!balanceReadable((rec as any).balance)) return null;
      found.push(rec);
    } catch (_) {
      return null;
    }
  }
  const [byLine, byShort] = found;
  if (byLine && byShort && splitProblem(byLine, byShort)) return null;
  const rec = mergeSplit(byLine, byShort) as PlayerProfile | null;
  if (rec && payoutNumberOf(rec) === null) return null;
  return rec;
}

/**
 * Does a stored player record belong under the key it was read from? Under a
 * LINE id it must name that user or nobody; under a short id it must carry
 * that short id. A record that fails is shown nowhere as an account and is
 * never used as a message target or a balance copy (R38-08).
 */
export function recordFitsKey(key: string, rec: any): boolean {
  if (!rec || typeof rec !== 'object') return false;
  const id = key.replace(/^USER_/, '');
  const owner = typeof rec.lineUserId === 'string' ? rec.lineUserId.trim() : '';
  if (id.startsWith('U')) return !owner || owner === id;
  return !rec.shortId || String(rec.shortId) === id;
}

/** The authoritative order record (Durable Object first, legacy KV_ORDERS adopted on a miss). */
export async function getOrderRecord(orderNumber: string, env: Env): Promise<Order | null> {
  return (await state(env).getOrder(orderNumber)) as Order | null;
}

/** The balance a txn left a player on, from its result, found by short id or LINE id. */
function balanceAfter(res: TxnResult, shortId?: string | null, lineUserId?: string | null): number | undefined {
  const b = res.balances.find((x) =>
    (shortId && x.shortId === shortId) || (lineUserId && String(lineUserId).startsWith('U') && x.lineUserId === lineUserId));
  return b ? b.after : undefined;
}

/** Player-facing text when a bet was read for an account opened again since. */
const STALE_ACCOUNT_BET_TEXT = 'บัญชีของคุณเพิ่งถูกเปิดใหม่ระหว่างทำรายการ จึงยังไม่ได้หักเครดิต กรุณาส่งคำสั่งอีกครั้ง';

/** Player-facing text for a ledger failure that is not a business rule. */
const LEDGER_UNAVAILABLE_TEXT = 'ระบบกำลังประมวลผลรายการจำนวนมาก ลองใหม่ในไม่กี่วินาที';

/**
 * Per-user GAS sync throttle. Google Sheets is a reporting mirror, not the live
 * ledger — the Live platform never reads it for authoritative state, so the hot
 * path is kept off slow (1-6s) GAS round-trips.
 *
 * Window reduced from 60s to 10s. Sheets was previously up to a full minute
 * behind, and `syncWithSheets` merges those rows into the dashboard, so an admin
 * reading the console shortly after an approval could see the pre-approval
 * figure. 10s keeps the mirror current enough to be a faithful audit trail
 * while still absorbing the burst traffic of a betting round.
 *
 * Fail-open by design: if the throttle check itself errors, prefer syncing.
 */
const GAS_SYNC_THROTTLE_SECONDS = 10;

async function isGasSyncThrottled(scope: string, userId: string, env: Env): Promise<boolean> {
  try {
    const key = `GAS_SYNC_${scope}_${userId}`;
    if (await state(env).get(key)) return true;
    await state(env).put(key, '1', { expirationTtl: GAS_SYNC_THROTTLE_SECONDS });
    return false;
  } catch (_) {
    return false;
  }
}

/** Like getTransactionsList, but from the Durable Object only, and null when it cannot be read. */
export async function getTransactionsListStrict(env: Env): Promise<Transaction[] | null> {
  try {
    const cached = await state(env).getStrict('TRANSACTIONS_LIST');
    return cached ? JSON.parse(cached) : [];
  } catch (err) {
    console.error('[Worker] getTransactionsListStrict error:', err);
    return null;
  }
}

/** The permanent record of one ledger entry (null = none). Throws if the ledger cannot be read. */
export async function getTxRecord(id: string, env: Env): Promise<Transaction | null> {
  const raw = await state(env).getStrict(`TXREC_${id}`);
  return raw ? JSON.parse(raw) : null;
}

/**
 * As getTxRecordsForDays, also counting index entries whose record is missing.
 * Stops reading once more than `max` ids are indexed (truncated: true), so an
 * oversized period is refused without loading it all.
 */
export async function getTxRecordsForDaysChecked(days: string[], env: Env, max = Infinity): Promise<{ records: Transaction[]; missing: number; truncated: boolean }> {
  const lists = await state(env).multiStrict(days.map((d) => `TXDAY_${d}`));
  const ids = [...new Set(lists.flatMap((raw) => (raw ? (JSON.parse(raw) as string[]) : [])))];
  if (ids.length > max) return { records: [], missing: 0, truncated: true };
  const records: Transaction[] = [];
  let missing = 0;
  for (let i = 0; i < ids.length; i += 200) {
    const chunk = await state(env).multiStrict(ids.slice(i, i + 200).map((id) => `TXREC_${id}`));
    for (const raw of chunk) {
      if (raw) records.push(JSON.parse(raw));
      else missing++;
    }
  }
  return { records, missing, truncated: false };
}

/** Every ledger entry created or paid on these Bangkok days, from the permanent records. */
export async function getTxRecordsForDays(days: string[], env: Env): Promise<Transaction[]> {
  const lists = await state(env).multiStrict(days.map((d) => `TXDAY_${d}`));
  const ids = [...new Set(lists.flatMap((raw) => (raw ? (JSON.parse(raw) as string[]) : [])))];
  const out: Transaction[] = [];
  for (let i = 0; i < ids.length; i += 200) {
    const chunk = await state(env).multiStrict(ids.slice(i, i + 200).map((id) => `TXREC_${id}`));
    for (const raw of chunk) if (raw) out.push(JSON.parse(raw));
  }
  return out;
}

export async function getTransactionsList(env: Env): Promise<Transaction[]> {
  try {
    const cached = await state(env).get('TRANSACTIONS_LIST');
    if (cached) {
      return JSON.parse(cached);
    }
    return [];
  } catch (err) {
    console.error('[Worker] getTransactionsList error:', err);
    return [];
  }
}

/**
 * Record an inbound user message into the CHAT_LOGS dashboard feed.
 * Previously the ONLY chat-log writer was the admin-send path in index.ts —
 * inbound LINE user messages were never logged anywhere, leaving the admin
 * conversation monitor permanently blind under the queue architecture.
 * Mirrors appendChatLog() in index.ts (admin sender) with sender: 'user'.
 */
export async function logUserMessage(
  env: Env,
  log: { timestamp: string; userId: string; displayName: string; sender: string; text: string; type: string }
): Promise<void> {
  try {
    const stored = await state(env).appendChatLog(log);
    if (!stored) {
      const raw = await state(env).get('CHAT_LOGS');
      const logs = raw ? JSON.parse(raw) : [];
      logs.push(log);
      await state(env).put('CHAT_LOGS', JSON.stringify(logs.slice(-100)));
    }
  } catch (err) {
    console.warn('[logUserMessage Error]:', err);
  }
}

export async function addTransaction(tx: Transaction, env: Env, ctx?: ExecutionContext): Promise<void> {
  try {
    // Atomic upsert — a deposit/withdrawal arriving from LINE OA can never be
    // clobbered by a concurrent Admin Console approval on the same ledger.
    let stored = await state(env).upsertTransaction(tx);
    // Same reasoning as savePlayerProfile: the fallback rewrites the whole
    // ledger list from a snapshot and trims it to 100, which can drop requests
    // still waiting for an admin. Only used when there is no Durable Object.
    if (!stored && (env as any).ROCKET_STATE) {
      stored = await state(env).upsertTransaction(tx);
      if (!stored) {
        console.error(`[Worker] addTransaction: could not record ${tx.id}`);
        return;
      }
    }
    if (!stored) {
      const list = await getTransactionsList(env);
      // As in the Durable Object: an entry that may still hold money
      // (open, or a status that is not text) is never trimmed; only
      // finished entries age out past 100 (Round 51, same rule Round 53).
      let finals = 0;
      const updated = [tx, ...list.filter(t => t && t.id !== tx.id)].filter((t) => txStillOpen(t) || ++finals <= 100);
      await state(env).put('TRANSACTIONS_LIST', JSON.stringify(updated));
    }
    // The mirror sends the stored record (see below): if this write was
    // refused because the entry is finished, the sheet gets the finished state.
    mirrorTransactionToSheets(tx, env, ctx);
  } catch (err) {
    console.error('[Worker] addTransaction error:', err);
  }
}

/** Copy a ledger entry to the Google Sheets reporting mirror (background, best-effort). */
export function mirrorTransactionToSheets(tx: Transaction, env: Env, ctx?: ExecutionContext): void {
  try {
    if (env.GAS_FALLBACK_URL) {
      // `mirrorTransaction` writes one row per transaction id and updates it
      // when the status changes; an older version never replaces a newer one,
      // and the row's date is the entry's own time (paid time for payouts).
      const send = (tx: Transaction) => postToSheets(env, {
        functionName: 'mirrorTransaction',
        args: [
          tx.id,
          tx.playerId,
          tx.playerName,
          tx.requestedAmount,
          tx.actualAmount,
          tx.slipRef || '',
          tx.status,
          tx.reviewReason || '',
          sheetVersionOf(tx as any),
          Number((tx as any).paidAt) || Number(tx.createdAt) || Date.now(),
        ],
      }, `transaction ${tx.id}`);
      // A copy without a revision came from the caller, not the ledger: send
      // the stored record instead, so the version is the committed one.
      const syncPromise = (tx as any)._rev
        ? send(tx)
        : getTxRecord(tx.id, env).catch(() => null).then((rec) => send((rec as Transaction) || tx));
      if (ctx) ctx.waitUntil(syncPromise);
    }
  } catch (err) {
    console.error('[Worker] addTransaction error:', err);
  }
}

/**
 * The player for a LINE user, registered on first contact.
 *
 * Finding and registering happen in one Durable Object step
 * (registerLinePlayer): the short id is chosen there, after checking every
 * place an id can be held (USER_ records, RAW_LINE links, the directory), so
 * a registration can never take an existing player's id or credit, and two
 * registrations at once can never share one (audit R33-01, R33-07).
 *
 * Throws when the store cannot confirm the player. Nothing is returned that
 * is not stored, so no welcome or reply goes out for an account that does
 * not exist. A lost answer is retried: the step is idempotent per LINE id.
 */
export async function getOrCreatePlayerProfile(userId: string, env: Env, ctx?: ExecutionContext): Promise<PlayerProfile> {
  const id = String(userId || '').trim();
  if (id.startsWith('PL')) {
    // A short id is looked up, never created.
    const raw = await state(env).get(`USER_${id.toUpperCase()}`);
    if (!raw) throw new Error(`player_not_found: ${id}`);
    return JSON.parse(raw) as PlayerProfile;
  }
  if (!id.startsWith('U')) throw new Error('player_registration_refused: not a LINE user id');

  let res: { ok: boolean; status?: string; reason?: string; profile?: any } | null = null;
  let lastError: unknown = null;
  for (let attempt = 0; attempt < 3 && !res; attempt++) {
    try {
      res = await state(env).registerLinePlayer(id, '');
    } catch (err) {
      lastError = err;
    }
  }
  if (!res) throw new Error(`player_registration_unavailable: ${String((lastError as Error)?.message || lastError)}`);
  if (!res.ok || !res.profile) throw new Error(`player_registration_refused: ${res.reason || 'unknown'}`);
  const profile = res.profile as PlayerProfile;

  if (res.status !== 'existing') {
    syncBalanceToSheets(env, profile as any, ctx);
    // The real LINE name, fetched in the background so the user is not kept waiting.
    if (res.status === 'created' && env.LINE_CHANNEL_ACCESS_TOKEN) {
      const placeholder = profile.displayName;
      const fetchLineProfileTask = async () => {
        try {
          const r = await fetch(`https://api.line.me/v2/bot/profile/${id}`, {
            headers: { Authorization: `Bearer ${env.LINE_CHANNEL_ACCESS_TOKEN}` },
          });
          if (r.ok) {
            const data = (await r.json()) as any;
            if (data?.displayName && data.displayName !== placeholder) {
              // Only the name, only while it is still the placeholder, and only
              // on the account just registered: a slower answer used to save
              // the whole profile back over a payout account or a rename set
              // in the meantime (R40-02).
              await updatePlayerFields(env, id, { displayName: data.displayName, ifNameIs: placeholder, expectAccount: accountRefOf(profile) }, ctx);
            }
          }
        } catch (_) {}
      };
      if (ctx) ctx.waitUntil(fetchLineProfileTask());
      else fetchLineProfileTask().catch(() => {});
    }
  }
  return profile;
}


// ── LINE HTTP Dispatchers ──

/**
 * DM chips can be switched off once the LINE rich menu (tools/rich-menu) is
 * live, since the rich menu sends the same words. wrangler.toml var
 * DM_QUICK_REPLY: "off" drops the chips from every DM; anything else keeps them.
 * Group messages never carry chips either way.
 */
function dmQuickReplyOn(env: Env): boolean {
  return String(env.DM_QUICK_REPLY || 'on').trim().toLowerCase() !== 'off';
}

async function replyToLine(replyToken: string, payload: any, env: Env, attachQuickReply = false): Promise<boolean> {
  UNUSED_GROUP_TOKENS.delete(replyToken);
  try {
    const processed = attachQuickReply ? attachMainMenuQuickReply(payload) : stripQuickReply(payload);
    let messageObj: any;
    if (typeof processed === 'string') {
      messageObj = { type: 'text', text: processed };
    } else if (processed && processed.type === 'flex') {
      messageObj = processed;
    } else if (processed && (processed.type === 'bubble' || processed.type === 'carousel')) {
      const altText = processed.header?.contents?.[0]?.text || processed.altText || 'Bangfai Commander';
      messageObj = { type: 'flex', altText, contents: processed };
    } else if (processed && processed.type === 'text') {
      messageObj = processed;
    } else {
      messageObj = { type: 'text', text: String(processed) };
    }

    if (attachQuickReply && dmQuickReplyOn(env)) {
      if (!messageObj.quickReply || !Array.isArray(messageObj.quickReply.items) || messageObj.quickReply.items.length === 0) {
        messageObj.quickReply = { items: mainMenuQuickReplyItems() };
      }
    } else {
      // Explicitly delete quickReply if attachQuickReply is false (e.g. Group messages)
      delete messageObj.quickReply;
    }

    const messages = [messageObj];
    const res = await fetch('https://api.line.me/v2/bot/message/reply', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${env.LINE_CHANNEL_ACCESS_TOKEN}`,
      },
      body: JSON.stringify({ replyToken, messages }),
    });
    if (!res.ok) {
      const errBody = await res.text();
      console.error(`[LINE Reply Error] status=${res.status}: ${errBody}`);
      try {
        await state(env).put('LAST_LINE_ERROR', JSON.stringify({
          action: 'replyToLine',
          status: res.status,
          error: errBody,
          replyToken,
          time: new Date().toISOString()
        }));
      } catch (_) {}
      return false;
    }
    const dmTarget = DM_REPLY_TARGETS.get(replyToken);
    if (dmTarget) {
      const sum = summarizeLineMessage(messageObj);
      await recordDirectMessage(env, dmTarget, { from: 'bot', type: sum.type, text: sum.text });
    }
    try {
      state(env).put('LAST_LINE_SUCCESS', JSON.stringify({
        action: 'replyToLine',
        status: res.status,
        time: new Date().toISOString()
      })).catch(() => {});
    } catch (_) {}
    return true;
  } catch (err: any) {
    console.error('[LINE Reply Exception]:', err?.message || err);
    try {
      await state(env).put('LAST_LINE_ERROR', JSON.stringify({
        action: 'replyToLine',
        status: 'exception',
        error: err?.message || String(err),
        time: new Date().toISOString()
      }));
    } catch (_) {}
    return false;
  }
}

export async function pushToLine(to: string, payload: any, env: Env, opts: { skipChatLog?: boolean; plainText?: boolean } = {}): Promise<{ success: boolean; code?: number; error?: string }> {
  if (/^[CR][0-9a-f]{32}$/i.test(to) && (!isUsableGroupId(to) || !await state(env).manageGroup(to, 'check'))) {
    return { success: false, error: 'กลุ่มยังไม่ได้รับอนุญาต' };
  }
  try {
    const isUserDM = !!(to && to.startsWith('U'));
    // plainText: an admin typing to a player is sent as an ordinary chat
    // bubble, not re-styled into a notice card.
    const processed = opts.plainText
      ? { type: 'text', text: typeof payload === 'string' ? payload : String(payload?.text || '') }
      : isUserDM ? attachMainMenuQuickReply(payload) : stripQuickReply(payload);
    let messageObj: any;
    if (typeof processed === 'string') {
      messageObj = { type: 'text', text: processed };
    } else if (processed && processed.type === 'flex') {
      messageObj = processed;
    } else if (processed && (processed.type === 'bubble' || processed.type === 'carousel')) {
      const altText = processed.header?.contents?.[0]?.text || processed.altText || 'Bangfai Commander';
      messageObj = { type: 'flex', altText, contents: processed };
    } else if (processed && processed.type === 'text') {
      messageObj = processed;
    } else {
      messageObj = { type: 'text', text: String(processed) };
    }

    if (isUserDM && dmQuickReplyOn(env)) {
      if (!messageObj.quickReply || !Array.isArray(messageObj.quickReply.items) || messageObj.quickReply.items.length === 0) {
        messageObj.quickReply = { items: mainMenuQuickReplyItems() };
      }
    } else {
      // Groups (C...) and Rooms (R...) must NEVER carry floating Quick Reply menus
      delete messageObj.quickReply;
    }

    const messages = [messageObj];
    if (!isUserDM && await replyToGroupIfPossible(to, messages, env)) {
      state(env).put('LAST_LINE_SUCCESS', JSON.stringify({
        action: 'replyToGroup',
        to,
        status: 200,
        time: new Date().toISOString()
      })).catch(() => {});
      return { success: true, code: 200 };
    }
    const res = await fetch('https://api.line.me/v2/bot/message/push', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${env.LINE_CHANNEL_ACCESS_TOKEN}`,
      },
      body: JSON.stringify({ to, messages }),
    });
    if (!res.ok) {
      const errBody = await res.text();
      console.error(`[LINE Push Error] to=${to} status=${res.status}: ${errBody}`);
      try {
        await state(env).put('LAST_LINE_ERROR', JSON.stringify({
          action: 'pushToLine',
          to,
          status: res.status,
          error: errBody,
          time: new Date().toISOString()
        }));
      } catch (_) {}
      if (res.status === 429 || errBody.includes('monthly limit')) {
        return {
          success: false,
          code: 429,
          error: 'โควต้าส่งข้อความของบัญชี LINE OA ประจำเดือนนี้เต็มแล้ว (300/300 ข้อความ) กรุณาอัปเกรดแพ็กเกจเป็น Basic/Pro ที่ manager.line.biz ครับ',
        };
      }
      if (res.status === 400 && (errBody.includes('Failed to send messages') || errBody.includes('Bad Request'))) {
        return {
          success: false,
          code: 400,
          error: `บอท LINE OA ไม่ได้อยู่ในกลุ่มเป้าหมาย (${to.slice(-6)}) หรือยังไม่ได้เชิญบอทเข้ากลุ่มนี้`,
        };
      }
      return {
        success: false,
        code: res.status,
        error: `LINE API Error (HTTP ${res.status}): ${errBody}`,
      };
    }
    if (isUserDM && !opts.skipChatLog) {
      const sum = summarizeLineMessage(messageObj);
      await recordDirectMessage(env, to, { from: 'bot', type: sum.type, text: sum.text });
    }
    try {
      await state(env).put('LAST_LINE_SUCCESS', JSON.stringify({
        action: 'pushToLine',
        to,
        status: res.status,
        time: new Date().toISOString()
      }));
    } catch (_) {}
    return { success: true, code: 200 };
  } catch (err: any) {
    console.error(`[LINE Push Exception] to=${to}:`, err?.message || err);
    try {
      await state(env).put('LAST_LINE_ERROR', JSON.stringify({
        action: 'pushToLine',
        to,
        status: 'exception',
        error: err?.message || String(err),
        time: new Date().toISOString()
      }));
    } catch (_) {}
    return { success: false, error: err?.message || 'Network exception' };
  }
}

/** LINE's typing animation in a one-to-one chat. Not a message, no quota; failing is harmless. */
async function showTyping(userId: string, env: Env): Promise<void> {
  await fetch('https://api.line.me/v2/bot/chat/loading/start', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${env.LINE_CHANNEL_ACCESS_TOKEN}` },
    body: JSON.stringify({ chatId: userId, loadingSeconds: 20 }),
    signal: AbortSignal.timeout(3000),
  }).catch(() => null);
}

/** How long one "betting is closed" answer in the group speaks for the next ones. */
const GROUP_CLOSED_NOTICE_MS = 20_000;

/**
 * Answer an order the bot could not take because of the round or the way it
 * was typed. Typed in the group, it is answered there with the message's own
 * reply token: free, and seen even when the push quota is used up (owner,
 * 24 Dec 2026). Only for text that says nothing about the player: credit,
 * account and match notices go through deliverPrivateNotice.
 *
 * `roundClosed`: at Final Call everyone types at once, so the group gets one
 * such answer per GROUP_CLOSED_NOTICE_MS and the order cards stay in view.
 */
async function answerOrderRefusal(
  userId: string,
  replyToken: string | undefined,
  groupId: string | null,
  payload: any,
  env: Env,
  displayName?: string,
  ctx?: ExecutionContext,
  roundClosed = false
): Promise<void> {
  if (groupId && replyToken) {
    if (roundClosed) {
      const first = await state(env)
        .claimExclusive(`NOTICE:group-closed:${groupId}`, { at: Date.now() }, GROUP_CLOSED_NOTICE_MS)
        .catch(() => true);
      if (!first) return;
    }
    if (await replyToLine(replyToken, payload, env)) return;
  }
  await deliverPrivateNotice(userId, replyToken, groupId, payload, env, displayName, ctx);
}

async function deliverPrivateNotice(
  userId: string,
  replyToken: string | undefined,
  groupId: string | null,
  payload: any,
  env: Env,
  displayName?: string,
  ctx?: ExecutionContext
): Promise<void> {
  // Resolve raw LINE userId if PL-shortId was passed
  let targetLineId = userId;
  if (userId && userId.startsWith('PL')) {
    const raw = await lineIdForShort(env, userId);
    if (raw) targetLineId = raw;
  }

  // ── 1. If in 1-on-1 private chat with LINE OA (DM) ──
  if (!groupId) {
    const enriched = attachMainMenuQuickReply(payload);
    let replyOk = false;
    if (replyToken) {
      replyOk = await replyToLine(replyToken, enriched, env, true);
    }
    if (!replyOk && targetLineId && targetLineId.startsWith('U')) {
      const res = await pushToLine(targetLineId, enriched, env);
      replyOk = !!(res && res.success);
    }
    try {
      await state(env).put('LAST_DELIVERY_DEBUG', JSON.stringify({
        userId,
        targetLineId,
        hasReplyToken: !!replyToken,
        replyOk,
        payloadType: typeof payload === 'object' ? payload?.type : 'primitive',
        altText: payload?.altText || '',
        time: new Date().toISOString()
      }));
    } catch (_) {}
    return;
  }

  // ── 2. If interaction originated in a LINE Group ──
  // STRICT USER RULE: Any private-related message must ONLY be responded in DM.
  // The LINE Group is reserved exclusively for order matching cards only.
  // Never broadcast personal balance, private notices or cancellations into the group.
  // The one exception is answerOrderRefusal above.
  if (targetLineId && targetLineId.startsWith('U')) {
    const enriched = attachMainMenuQuickReply(payload);
    const dmPush = pushToLine(targetLineId, enriched, env);
    if (ctx) {
      ctx.waitUntil(dmPush);
    } else {
      dmPush.catch((e) => console.error('[deliverPrivateNotice DM push error]:', e));
    }
  }
}

export async function addToSettledOrdersList(order: Order, env: Env): Promise<void> {
  await editOrderList('SETTLED_ORDERS_LIST', 'upsert', order.orderNumber, env, 100);
}

export async function getSettledOrdersList(env: Env): Promise<Order[]> {
  try {
    const cached = await state(env).get('SETTLED_ORDERS_LIST');
    return cached ? JSON.parse(cached) : [];
  } catch (err) {
    console.error('[Worker] getSettledOrdersList error:', err);
    return [];
  }
}
