// ── Environment Bindings & KV ──
export interface Env {
  /** Strongly-consistent authoritative state store (single global instance) */
  ROCKET_STATE: DurableObjectNamespace;
  KV_CACHE: KVNamespace;   // legacy cold mirror / migration fallback
  KV_ORDERS: KVNamespace;   // immutable per-order records (KV_ORDERS is write-once, read-later)
  LINE_EVENTS_QUEUE?: Queue<QueueMessage>;
  
  // Secrets
  LINE_CHANNEL_SECRET: string;
  LINE_CHANNEL_ACCESS_TOKEN: string;

  /** Server-to-server admin secret. NEVER sent to the browser. */
  ADMIN_API_KEY: string;

  /**
   * HMAC key used to sign admin session tokens. Deliberately independent of
   * ADMIN_API_KEY so the two can be rotated separately.
   */
  SESSION_SECRET: string;

  /** Console login passwords. Distinct from the API keys above. */
  ADMIN_PASSWORD?: string;

  ADMIN_USERNAME?: string;        // Super Admin username override (optional)
  GOOGLE_SERVICE_ACCOUNT_JSON?: string;

  // Configuration vars
  /** "off" = no Quick Reply chips in DMs (the rich menu replaces them). */
  DM_QUICK_REPLY?: string;
  ENVIRONMENT?: string;
  SPREADSHEET_ID?: string;
  GAS_FALLBACK_URL?: string;
  SLIP_API_KEY?: string;
  SLIP_API_URL?: string;
  ADMIN_LINE_USER_IDS?: string;
  /** Public https origin of this deployment (card icons). Defaults to the request's origin. */
  PUBLIC_BASE_URL?: string;
}

// ── Queue Message Structure ──
export interface QueueMessage {
  id: string;
  receivedAt: number;
  event: LineEvent;
}

// ── LINE Messaging API Types ──
export interface LineWebhookPayload {
  destination?: string;
  events: LineEvent[];
}

export interface LineSource {
  type: 'user' | 'group' | 'room';
  userId?: string;
  groupId?: string;
  roomId?: string;
}

export interface LineEvent {
  type: 'message' | 'postback' | 'unsend' | 'join' | 'leave' | 'follow' | 'unfollow' | 'messageEdited';
  mode?: 'active' | 'standby';
  timestamp: number;
  source: LineSource;
  replyToken?: string;
  /** UUID injected by the webhook for end-to-end dedup between inline + queue paths */
  webhookEventId?: string;
  deliveryContext?: { isRedelivery?: boolean };
  message?: LineMessage;
  postback?: LinePostback;
  unsend?: {
    messageId: string;
  };
}

export interface LineMessage {
  id: string;
  type: 'text' | 'image' | 'video' | 'audio' | 'file' | 'location' | 'sticker';
  text?: string;
}

export interface LinePostback {
  data: string;
  params?: Record<string, string>;
}

// ── Application Domain Models ──
export interface Order {
  orderNumber: string;
  /** The account openings (PlayerProfile.accountId) the order was settled with (R46-01). */
  creatorAccountId?: string;
  matcherAccountId?: string;
  creatorId: string;
  creatorName: string;
  creatorLineUserId?: string;
  matcherId?: string | null;
  matcherName?: string | null;
  matcherLineUserId?: string | null;
  side: 'low' | 'high'; // 'low' = ล/ถ/ต่ำ, 'high' = ชล/สูง
  amount: number;
  betType: 'range' | 'custom_range' | 'pre_quote';
  rangeMin?: number;
  rangeMax?: number;
  status: 'pending_match' | 'pending_hold' | 'matched' | 'matched_paired' | 'cancelled' | 'resolved' | 'settled' | 'void' | 'PRE_CHARGE' | 'refunding';
  groupId?: string | null;
  userTypedCmd?: string | null;
  rocketName?: string | null;
  /** Rocket name on the result card when this order was settled. */
  settledRoundName?: string;
  /** Public launch text for corrected results. Older orders lack this snapshot. */
  settledQuoteLine?: string;
  offset?: number;
  createdAt: number;
  matchedAt?: number | null;
  winnerSide?: 'low' | 'high' | 'draw';
  winnerName?: string | null;
  finalTime?: number | null;
  settledAt?: number;
  id?: string;
  playerLowId?: string | null;
  playerLowName?: string | null;
  playerHighId?: string | null;
  playerHighName?: string | null;
  timestamp?: string;
  /**
   * Set when this order is the unfilled remainder of a partially matched order.
   * The matched portion keeps the original number and settles on its own; this
   * is a separate, still-open order for the balance, so it must carry a
   * distinct orderNumber — ORDER_<n> is a KV key and both order lists dedupe
   * on it, so reusing the parent's number would silently drop the remainder.
   */
  parentOrderNumber?: string | null;
  /**
   * Set when the admin's quote assigns a real range to a pre-quote order that
   * was already matched. Before this the order held only `offset` and had no
   * range at all, so it could never be settled.
   */
  offsetConfirmedAt?: number;
  /**
   * ชตย (ช่างต่อยยกเลิก) on a self-opened custom range: if the ช่าง announces a
   * price for this rocket, the order is cancelled and both sides refunded in
   * full, matched or not. Only ever set on betType 'custom_range'.
   */
  isChotoy?: boolean;
  /** The loser's stake on a settled order — what the winner won gross. */
  grossWinAmount?: number;
  /**
   * Platform rake withheld at settlement: 10% of `grossWinAmount`.
   * Zero on a draw, where both stakes are returned in full.
   */
  commission?: number;
  /**
   * Total credited to the winner at settlement: their own stake back plus
   * `grossWinAmount` less `commission` — i.e. 1.9x for a decisive result.
   */
  payout?: number;
  /**
   * The rocket round this order was opened in (`RocketRound.roundId`). Matching
   * checks it, so an order left over from a previous rocket can never be taken
   * into, or settled on, the next one. Absent on orders from before round IDs.
   */
  roundId?: string | null;
  /**
   * The other half of an auto-matched pair. The low order carries the duel and
   * settles; the high order is its `matched_paired` mirror, holds no stake of
   * its own, and is closed in the same step that finishes the low order.
   */
  pairedOrderNumber?: string | null;
  /** ID of the in-flight round snapshot when this order is parked while Rocket B opens. */
  inFlightRoundId?: string | null;
}

export interface InFlightRound {
  roundId: string;
  name: string;
  targetMin: number;
  targetMax: number;
  isChotoy: boolean;
  quoteReleased: boolean;
  launchedAt: number;
  matchedOrders: Order[];
}

export interface PlayerProfile {
  shortId: string;
  lineUserId: string;
  displayName: string;
  balance: number;
  bankName?: string;
  accountNumber?: string;
  accountName?: string;
  /** When the payout account was last set, and by whom (24 h payout check). */
  bankUpdatedAt?: number;
  bankUpdatedBy?: 'player' | 'admin';
  /** The account it replaced, so the admin can compare before paying. */
  previousBank?: { bankName: string; accountNumber: string; accountName: string } | null;
  registeredAt: number;
  updatedAt: number;
  /**
   * Set once when the account is opened (registration or the ledger's create
   * step) and never changed. A player deleted and registered again gets a new
   * one, so work read from the old account is refused on the new one even when
   * both were opened in the same millisecond (R42-01, R42-10). Older records
   * have none; for them registeredAt is compared instead.
   */
  accountId?: string;
  /** Old records: the account number before accountNumber existed. */
  bankAccount?: string;
}

export interface Transaction {
  id: string;
  playerId: string;
  lineUserId?: string;
  playerName: string;
  requestedAmount: number;
  actualAmount: number;
  slipRef?: string;
  status: 'pending' | 'success' | 'escalated' | 'rejected' | 'reserved' | 'sending';
  reviewReason?: string;
  /**
   * The slip scanner verified this slip, but the credit could not be written.
   * `requestedAmount` is the amount the slip proves, and approving the entry
   * takes the claim on `slipRef` so the same slip cannot be credited again.
   */
  slipVerified?: boolean;
  /**
   * The slip's bank reference was already credited from another submission.
   * Such an entry can only be rejected; approving it would pay twice.
   */
  slipDuplicate?: boolean;
  /** Paid to an account that is not ours: rejected on arrival, never credited. */
  slipInvalid?: boolean;
  /** LINE message id of the slip image, so the console can show it and rescan it. */
  messageId?: string;
  /**
   * Automatic re-check of a slip the scanner could not verify on arrival
   * (usually a Bangkok Bank transfer the bank had not published yet).
   * `nextAt` is absent once the retries are used up or have stopped.
   */
  slipRetry?: { attempts: number; nextAt?: number };
  /** The account a held slip arrived for; a re-check credits only that one (R42-01). */
  accountRef?: { accountId: string; registeredAt: number };
  timestamp: string;
  type: 'deposit' | 'withdraw' | 'transfer';
  createdAt: number;
}

export interface RocketRound {
  /** Unique per rocket. Names repeat ("บั้งไฟสด"), so they cannot identify a round. */
  roundId?: string;
  name: string;
  targetMin: number;
  targetMax: number;
  status: 'ACTIVE' | 'CLOSED' | 'RESOLVED' | 'VOID';
  isChotoy: boolean;
  quoteReleased: boolean;
  updatedAt: number;
}
