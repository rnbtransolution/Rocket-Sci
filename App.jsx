import { FinanceReport } from './FinanceReport.jsx';
import { useFinanceReport, txStamp, txTime } from './useFinanceReport.js';
import { Fragment, useState, useEffect, useRef, useCallback } from 'react';
import AdminLockScreen from './AdminLockScreen.jsx';
import PasswordPanel from './PasswordPanel.jsx';
import { useAdminDialog } from './AdminDialog.jsx';
import { 
  Send, 
  CheckCircle, 
  AlertTriangle, 
  XCircle, 
  Rocket, 
  Layers, 
  Clock, 
  Database,
  Users,
  FileText,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  Info,
  ShieldAlert,
  Trophy,
  Search,
  Radio,
  Megaphone,
  LogOut,
  KeyRound,
  Cloud,
  Landmark,
  Banknote,
  ChevronDown,
  Check,
  MessageCircle,
  LayoutGrid,
  Timer
} from 'lucide-react';
import { CorrectionPanel, PayoutPanel } from './MoneyPanels.jsx';
import ChatPanel from './ChatPanel.jsx';
import SlipReviewModal from './SlipReviewModal.jsx';
import { AccountSummary, BankLogo, BankName, BankPicker } from './BankPicker.jsx';
import { accountProblem } from './bankList.js';
import { bankOf } from './banks.js';
import { storedBankRef, isWithdrawalTx } from './slipRefs.js';
import { applyPlayerEdit, editedBalance } from './playerEdit.js';

const INITIAL_PLAYERS = [];

// Keyboard shortcuts for the console pages, shown on the home tiles.
const SHORTCUT_TABS = {
  '0': 'home', '1': 'next_rocket', '2': 'quote', '3': 'bets', '4': 'settle',
  '5': 'broadcast', '6': 'chat', '7': 'review', '8': 'payout', '9': 'players',
};
const shortcutOf = (tab) => Object.keys(SHORTCUT_TABS).find((k) => SHORTCUT_TABS[k] === tab) || null;

// Clears the private lists from memory on logout or session expiry. Set by the
// console component once its state exists.
let wipeHandler = null;
const setWipePrivateState = (fn) => { wipeHandler = fn; };
const wipePrivateState = () => { if (wipeHandler) wipeHandler(); };

// Toast ids: a plain counter outside the component.
let toastCounter = 0;
const nextToastId = () => { toastCounter += 1; return toastCounter; };

// Admin credentials are NEVER read from the frontend environment.
//
// Vite inlines every VITE_* value into the JavaScript bundle at build time, so
// reading passwords or the admin API key here published them to every visitor
// in the page source. Usernames remain as harmless UI hints; all passwords and
// role decisions are resolved server-side during login.
const SUPER_ADMIN_USERNAME = import.meta.env.VITE_SUPER_ADMIN_USERNAME || import.meta.env.VITE_ADMIN_USERNAME || '';

// Roles (16 Dec 2026): 'superadmin' = everything incl. the Factory Reset PIN and
// Factory Reset; 'manager' = shown as "Admin", everything except those two;
// 'admin' = a limited operator (no login uses it since Admin1 was retired).
// The Worker enforces the same split.
const isFullAdminRole = (role) => role === 'superadmin' || role === 'manager';
const adminRoleLabel = (role, username = '') => {
  if (role === 'superadmin') return 'Super Admin';
  if (role === 'manager') return 'Admin';
  return `Admin${username ? ` (${username})` : ''}`;
};

export default function App() {
  const isGASHost = typeof window !== 'undefined' && (
    window.location.hostname.includes('googleusercontent.com') ||
    window.location.hostname.includes('script.google.com')
  );
  const isGAS = isGASHost || (
    typeof window !== 'undefined' &&
    !!(window.google && window.google.script && window.google.script.run) &&
    !window.isNodeJS
  );
  const isGitHubPages = typeof window !== 'undefined' && window.location.hostname.includes('github.io');
  const CF_WORKER_BASE_URL = 'https://rocket-science-cf-worker.rnbtransolution.workers.dev';

  // Resilient API Base URL resolution:
  // 1. Inside GAS iframe: empty string (routes via google.script.run)
  // 2. Local Vite dev (localhost / 127.0.0.1): the Worker started with
  //    `npm run dev` in cloudflare-worker (wrangler dev, http://localhost:8787).
  //    The old Express server on :3001 no longer exists (audit M04).
  // 3. Explicit VITE_API_BASE_URL environment variable if configured
  // 4. Default fallback: same-origin ''
  const getApiBaseUrl = () => {
    if (typeof window !== 'undefined') {
      const stored = localStorage.getItem('rocket_api_base_url');
      if (stored) return stored.replace(/\/+$/, '');
      const { hostname } = window.location;
      if (hostname === 'localhost' || hostname === '127.0.0.1') {
        return import.meta.env.VITE_API_BASE_URL || 'http://localhost:8787';
      }
    }
    // Authoritative Cloudflare Worker Edge API (sub-second response across GAS, GitHub Pages, and web portals)
    return import.meta.env.VITE_API_BASE_URL || CF_WORKER_BASE_URL;
  };
  const API_BASE_URL = getApiBaseUrl();

  // ── Admin session ──
  // The browser holds a short-lived signed session token, NOT the admin API key.
  // The key used to be read from VITE_ADMIN_API_KEY, which Vite inlines into the
  // bundle at build time — publishing the admin credential to every visitor.
  // sessionStorage (not localStorage) keeps it out of persistent disk storage and
  // clears on tab close.
  const getAdminSession = () => {
    if (typeof window === 'undefined') return '';
    return sessionStorage.getItem('rocket_admin_session') || '';
  };
  const clearAdminSession = () => {
    if (typeof window === 'undefined') return;
    sessionStorage.removeItem('rocket_admin_session');
    sessionStorage.removeItem('rocket_admin_auth');
    sessionStorage.removeItem('rocket_admin_role');
    sessionStorage.removeItem('rocket_admin_user');
    // Private dashboard data (players, money, chats) is no longer cached on
    // disk; remove the copy older versions left behind.
    try { localStorage.removeItem('rocket_sci_dashboard_cache'); } catch { /* ignore */ }
    // Logout, expiry or a revoked session all end here: drop the private
    // lists from memory too (registered once the state exists below).
    wipePrivateState();
  };

  const runBackendFunction = async (functionName, args = []) => {
    // An error the Worker itself gave is its answer, not a failed connection.
    const answered = (message) => Object.assign(new Error(message), { workerAnswered: true });
    const targetBase = API_BASE_URL || CF_WORKER_BASE_URL;
    const targetUrl = `${targetBase}/api/run`;
    const session = getAdminSession();
    const headers = {
      'Content-Type': 'application/json',
      ...(session ? { 'x-admin-session': session } : {}),
    };

    try {
      const res = await fetch(targetUrl, {
        method: 'POST',
        headers,
        body: JSON.stringify({ functionName, args, adminSession: session || undefined, adminRole }),
      });

      const contentType = res.headers.get('content-type') || '';
      if (!contentType.includes('application/json')) {
        throw new Error(res.status === 404 ? 'ไม่พบ API Endpoint' : 'ระบบขัดข้อง');
      }

      const json = await res.json();
      if (res.status === 401 && getAdminSession() === session) {
        // Session missing, expired or revoked — drop it and bounce to login.
        // Only if it is still the session that made this request: a late 401
        // for an old session must not log out whoever has signed in since.
        clearAdminSession();
        setAdminAuthenticated(false);
      }
      if (getAdminSession() !== session) throw answered('เปลี่ยนผู้ใช้แล้ว คำขอเดิมไม่มีผล');
      if (!res.ok) throw answered(json.error || 'เกิดข้อผิดพลาด');
      return json.data;
    } catch (fetchErr) {
      // The Worker answered (a refusal, 401, 409): that is final. Retrying it
      // through Apps Script showed a refused delete as done (Round 55 review).
      if (fetchErr?.workerAnswered) throw fetchErr;
      // Legacy GAS cannot honor a result destination or safely replay a payout.
      // A reset goes through the Worker only: Apps Script alone would clear
      // the sheet while the ledger keeps every player (R36-08).
      if (functionName.startsWith('adminBroadcast') || [
        'adminResolveBets', 'adminResolveInFlightRound', 'adminCorrectFlightTime', 'adminVoidInFlightRound',
        'adminOpenNextRocket', 'sendAdminMessageToLine', 'adminTestPushGroupMessage', 'adminGetDailySummary',
        'resetGoogleSheetsDatabase',
        // Account commands: only the ledger checks the account the screen
        // showed. Apps Script would edit or delete the sheet row by id alone,
        // and the sheet would no longer match the ledger.
        'adminSetPlayerBalance', 'adminSetPlayerBank', 'adminUpdatePlayerName', 'adminDeletePlayer',
      ].includes(functionName)) throw fetchErr;
      // Fallback to GAS if network fetch fails and running inside Google Apps Script iframe
      if (isGAS && typeof window !== 'undefined' && window.google?.script?.run) {
        let gasRun = window.google.script.run;
        return new Promise((resolve, reject) => {
          const runner = gasRun
            .withSuccessHandler((res) => resolve(res))
            .withFailureHandler((err) => reject(new Error(err?.message || 'เกิดข้อผิดพลาด')));
          if (typeof runner[functionName] === 'function') {
            runner[functionName](...args);
          } else if (typeof runner.executeAdminAction === 'function') {
            runner.executeAdminAction(functionName, args);
          } else {
            reject(new Error(`ไม่พบฟังก์ชัน ${functionName}`));
          }
        });
      }
      throw fetchErr;
    }
  };

  // Security and Mode States
  const [playerUserId] = useState(() => {
    if (typeof window !== 'undefined') {
      const urlParams = new URLSearchParams(window.location.search);
      const uid = urlParams.get('userId');
      if (uid) {
        return uid.trim().toLowerCase() === 'user' ? 'user' : uid.trim();
      }
    }
    return null;
  });
  const [adminAuthenticated, setAdminAuthenticated] = useState(() => {
    if (typeof window !== 'undefined') {
      return sessionStorage.getItem('rocket_admin_auth') === 'true';
    }
    return false;
  });
  const [adminRole, setAdminRole] = useState(() => {
    if (typeof window !== 'undefined') {
      const storedRole = sessionStorage.getItem('rocket_admin_role');
      if (storedRole) return storedRole;
      const storedUser = sessionStorage.getItem('rocket_admin_user');
      if (storedUser && storedUser.toLowerCase() === 'admin') return 'manager';
      if (storedUser && storedUser.toLowerCase() === 'superadmin') return 'superadmin';
    }
    return 'admin';
  });
  const [usernameInput, setUsernameInput] = useState(() => {
    if (typeof window !== 'undefined') {
      return sessionStorage.getItem('rocket_admin_user') || '';
    }
    return '';
  });
  const [passwordInput, setPasswordInput] = useState('');
  const [loginError, setLoginError] = useState('');

  // ── Password lifecycle ──
  // Set when login reports an expired/forced-change password. While true the
  // console is locked to the change-password screen — the server also refuses
  // to mint a normal session, so this is convenience, not the enforcement.
  const [mustChangePassword, setMustChangePassword] = useState(false);
  const [passwordStatus, setPasswordStatus] = useState(null);
  const [resetMode, setResetMode] = useState(false);
  // Voluntary password change opened from the header. Without this the
  // change-password screen was only reachable when a password had already
  // expired, so a normal admin had no way to rotate on their own schedule.
  const [showPasswordChange, setShowPasswordChange] = useState(false);
  const [showRecoveryCodes, setShowRecoveryCodes] = useState(false);

  // Fetch expiry/counts so the header can warn before the 30-day hard block.
  // Only called from handlers, so a plain function: wrapped in useCallback it
  // was rebuilt every render anyway (runBackendFunction changes each render).
  const refreshPasswordStatus = async () => {
    if (!getAdminSession()) return;
    try {
      const res = await runBackendFunction('adminGetPasswordStatus', []);
      if (res && res.status) setPasswordStatus(res.status);
    } catch {
      // Non-fatal — the header simply omits the expiry hint.
    }
  };

  // Logging out is reversible, so it no longer asks first.
  const handleAdminLogout = () => {
    // Drops the session token too, so a shared machine keeps nothing usable.
    clearAdminSession();
    setAdminAuthenticated(false);
    setAdminRole('admin');
    setPasswordInput('');
    addToast('ออกจากระบบแล้ว', 'info');
  };

  // The dashboard used to be cached in localStorage, which left players,
  // balances and chats on a shared computer after logout. It now lives in
  // memory only; any old copy is deleted on load.
  const getInitialCache = () => {
    try {
      if (typeof window !== 'undefined') localStorage.removeItem('rocket_sci_dashboard_cache');
    } catch {
      // ignore
    }
    return null;
  };

  const deduplicatePlayersList = (list) => {
    if (!Array.isArray(list)) return [];
    const map = new Map();
    for (const p of list) {
      if (!p) continue;
      const lineId = (p.lineUserId && String(p.lineUserId).trim().startsWith('U')) ? String(p.lineUserId).trim() : '';
      const shortId = (p.shortId && String(p.shortId).trim().startsWith('PL')) ? String(p.shortId).trim() :
                      (p.id && String(p.id).trim().startsWith('PL')) ? String(p.id).trim() : '';

      let existingKey = null;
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
        map.set(existingKey, {
          ...existing,
          ...p,
          id: shortId || existing.shortId || existing.id || primaryKey,
          shortId: shortId || existing.shortId || existing.id || primaryKey,
          lineUserId: lineId || existing.lineUserId || '',
          name: p.name || p.displayName || existing.name || existing.displayName || 'ผู้เล่น',
          displayName: p.displayName || p.name || existing.displayName || existing.name || 'ผู้เล่น',
          balance: (p.balance !== undefined && !isNaN(Number(p.balance))) ? Number(p.balance) : (Number(existing.balance) || 0),
          bankName: p.bankName || existing.bankName || '',
          bankAccount: p.bankAccount || p.accountNumber || existing.bankAccount || existing.accountNumber || '',
          accountName: p.accountName || existing.accountName || p.displayName || p.name || '',
          avatar: existing.avatar || p.avatar || '🐉',
        });
      } else {
        map.set(primaryKey, {
          ...p,
          id: shortId || p.id || primaryKey,
          shortId: shortId || p.id || primaryKey,
          lineUserId: lineId || p.lineUserId || '',
          name: p.name || p.displayName || 'ผู้เล่น',
          displayName: p.displayName || p.name || 'ผู้เล่น',
          balance: Number(p.balance) || 0,
          bankName: p.bankName || '',
          bankAccount: p.bankAccount || p.accountNumber || '',
          accountName: p.accountName || p.displayName || p.name || '',
          avatar: p.avatar || '🐉',
        });
      }
    }
    return Array.from(map.values());
  };

  const initialCache = getInitialCache();

  const [players, setPlayers] = useState(() => deduplicatePlayersList(initialCache?.players || INITIAL_PLAYERS));
  const [transactions, setTransactions] = useState(initialCache?.transactions || []);
  const [bets, setBets] = useState(initialCache?.bets || []);
  const [storageWarning, setStorageWarning] = useState(null);
  // Directory rows and player records the server left out of the list
  // (another owner, a balance it cannot read, duplicates that disagree).
  const [playersHeld, setPlayersHeld] = useState([]);
  useEffect(() => {
    setWipePrivateState(() => {
      setPlayers(INITIAL_PLAYERS);
      setTransactions([]);
      setBets([]);
    });
  });
  
  const [flights, setFlights] = useState([]);
  
  // Dashboard & Navigation controls (default to quote setup first)
  const [adminTab, changeAdminTab] = useState('home'); // 'home' | 'quote' | 'settle' | 'bets' | 'review' | 'players' | 'logs' | 'broadcast' | 'bank'
  const [customBroadcastText, setCustomBroadcastText] = useState('');
  // Admin chat: inbox (polled for the nav badge) and a player to open from the player list.
  const [dmInbox, setDmInbox] = useState({ threads: [], unreadTotal: 0 });
  const [chatOpenUserId, setChatOpenUserId] = useState(null);
  // Daily duel summary: the Thai calendar day to summarise, and its preview.
  const bangkokToday = () => new Date(Date.now() + 7 * 3600 * 1000).toISOString().slice(0, 10);
  const [summaryDay, setSummaryDay] = useState(bangkokToday);
  const [summaryPreview, setSummaryPreview] = useState(null);
  const [summaryBusy, setSummaryBusy] = useState(false);
  const [isSendingBroadcast, setIsSendingBroadcast] = useState(false);
  const [betStatusFilter, setBetStatusFilter] = useState('all'); // 'all' | 'matched' | 'pending_match' | 'cancelled' | 'resolved'
  const [betSearchQuery, setBetSearchQuery] = useState('');
  const [toasts, setToasts] = useState([]);
  const { ask, dialog } = useAdminDialog();
  const [accountMenuOpen, setAccountMenuOpen] = useState(false);

  // Transaction filtering & search & detail modal states
  const [txSearchQuery, setTxSearchQuery] = useState('');
  const [txStatusFilter, setTxStatusFilter] = useState('all'); // 'all' | 'escalated' | 'success' | 'rejected'
  const [txTypeFilter, setTxTypeFilter] = useState('all'); // 'all' | 'deposit' | 'withdrawal'
  const [txDetailModal, setTxDetailModal] = useState(null);

  // Player bank edit modal state
  const [bankEditModal, setBankEditModal] = useState(null);
  const [bankEditForm, setBankEditForm] = useState({ bankName: '', bankAccount: '', accountName: '' });
  const [bankEditSaving, setBankEditSaving] = useState(false);

  // The account players are told to transfer deposits to, shown by the LINE OA
  // deposit screen. Editable here so an account change is a form submission
  // rather than a code change plus redeploy — and so the operator can see what
  // players are actually being told without reading the source.
  const [paymentBank, setPaymentBank] = useState({ bankName: '', accountNumber: '', accountName: '', note: '' });
  const [bankError, setBankError] = useState(false);
  const [bankSlots, setBankSlots] = useState([]);
  const [bankIndex, setBankIndex] = useState(0);
  const [activeBank, setActiveBank] = useState(0);
  const [paymentBankSaving, setPaymentBankSaving] = useState(false);
  // Second factor for the irreversible Factory Reset. Held only long enough to
  // save — the PIN itself is never fetched back or cached, only its existence.
  const [dangerPin, setDangerPin] = useState('');
  const [dangerPinSaving, setDangerPinSaving] = useState(false);

  // Load the deposit account once authenticated, and save changes back.
  useEffect(() => {
    if (!adminAuthenticated) return;
    let cancelled = false;
    runBackendFunction('adminGetBankDetails', [])
      .then((res) => {
        if (cancelled) return;
        if (!res?.bank || !Array.isArray(res.accounts)) throw new Error('Bank settings unavailable');
        setBankError(false);
        setBankSlots(res.accounts);
        setActiveBank(res.active || 0);
        setBankIndex(res.active || 0);
        setPaymentBank({
          bankName: res.bank.bankName || '',
          accountNumber: res.bank.accountNumber || '',
          accountName: res.bank.accountName || '',
          note: res.bank.note || '',
        });
      })
      .catch(() => {
        if (cancelled) return;
        setBankSlots([]);
        setBankError(true);
      });
    return () => { cancelled = true; };
    // Loads once per sign-in. runBackendFunction is a new function on every
    // render (it reads the current role and API base), so listing it would
    // refetch the bank settings after every render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [adminAuthenticated]);

  const handleSavePaymentBank = async () => {
    const isLive = bankIndex === activeBank;
    const ok = await ask({
      title: `บันทึกบัญชี ${bankIndex + 1}: ตรวจให้ตรงกับสมุดบัญชี`,
      body: (
        <AccountSummary
          {...paymentBank}
          previous={bankSlots[bankIndex]?.accountNumber}
          note={isLive ? 'ผู้เล่นที่กดฝากเงินใน LINE จะเห็นบัญชีนี้ทันที' : 'ยังไม่แสดงใน LINE จนกว่าจะกด “ใช้บัญชีนี้รับเงิน”'}
        />
      ),
      confirmLabel: 'ถูกต้อง บันทึก',
      cancelLabel: 'กลับไปแก้',
    });
    if (!ok) return;
    setPaymentBankSaving(true);
    try {
      const res = await runBackendFunction('adminSetBankDetails', [
        paymentBank.bankName,
        paymentBank.accountNumber,
        paymentBank.accountName,
        paymentBank.note,
        bankIndex,
      ]);
      if (res && res.success === false) {
        addToast(`บันทึกไม่สำเร็จ: ${res.error || 'ข้อมูลไม่ครบถ้วน'}`, 'danger');
        return;
      }
      if (!res?.bank) throw new Error('ไม่พบข้อมูลบัญชี');
      setBankSlots(slots => slots.map((b, i) => i === bankIndex ? res.bank : b));
      const live = typeof res.active === 'number' ? res.active : activeBank;
      setActiveBank(live);
      setPaymentBank({ ...res.bank, note: res.bank.note || '' });
      addToast(live === bankIndex
        ? `บันทึกบัญชี ${bankIndex + 1} แล้ว ผู้เล่นเห็นบัญชีนี้ใน LINE ทันที`
        : `บันทึกบัญชี ${bankIndex + 1} แล้ว ยังไม่ได้ใช้ใน LINE (กด "ใช้บัญชีนี้รับเงิน" เพื่อสลับ)`, 'success');
    } catch (err) {
      addToast(`บันทึกไม่สำเร็จ: ${err?.message || err}`, 'danger');
    } finally {
      setPaymentBankSaving(false);
    }
  };

  // Switching is its own action: picking an account to edit never changes
  // what players are told.
  const handleSwitchPaymentBank = async (i) => {
    const bank = bankSlots[i];
    if (!bank) return;
    const ok = await ask({
      title: `ใช้บัญชี ${i + 1} รับเงินฝาก`,
      body: `${bank.bankName} ${bank.accountNumber}\n${bank.accountName}\nผู้เล่นที่กดฝากเงินใน LINE จะเห็นบัญชีนี้ทันที`,
      confirmLabel: 'ใช้บัญชีนี้',
    });
    if (!ok) return;
    setPaymentBankSaving(true);
    try {
      const res = await runBackendFunction('adminSetActiveBank', [i]);
      if (!res?.success) throw new Error(res?.error || 'สลับบัญชีไม่สำเร็จ');
      setActiveBank(res.active);
      addToast(`ตอนนี้ LINE แสดงบัญชี ${res.active + 1}: ${res.bank.bankName} ${res.bank.accountNumber}`, 'success');
    } catch (err) {
      addToast(`สลับบัญชีไม่สำเร็จ: ${err?.message || err}`, 'danger');
    } finally {
      setPaymentBankSaving(false);
    }
  };

  const handleSaveDangerPin = async () => {
    setDangerPinSaving(true);
    try {
      await runBackendFunction('adminSetDangerPin', [dangerPin]);
      setDangerPin('');
      addToast('ตั้งค่า PIN ยืนยันเรียบร้อย', 'success');
    } catch (err) {
      addToast(`บันทึกไม่สำเร็จ: ${err?.message || err}`, 'danger');
    } finally {
      setDangerPinSaving(false);
    }
  };

  // Player full-edit modal (rename + balance + delete)
  const [playerEditModal, setPlayerEditModal] = useState(null); // { player }
  // balance is kept as the typed text: an empty field must not become 0.
  const [playerEditForm, setPlayerEditForm] = useState({ name: '', balance: '' });
  const [playerEditSaving, setPlayerEditSaving] = useState(false);

  // Create player modal
  const [createPlayerModal, setCreatePlayerModal] = useState(false);
  const [createPlayerForm, setCreatePlayerForm] = useState({ lineId: '', name: '', balance: 0 });
  const [createPlayerSaving, setCreatePlayerSaving] = useState(false);

  // Delete confirmation
  const [confirmDelete, setConfirmDelete] = useState(null); // { player }
  const [deleteSaving, setDeleteSaving] = useState(false);
  
  
  // Rocket telemetry states
  const [rocketName, setRocketName] = useState(''); // Technician / Rocket Team Name (entered manually by admin)
  const [targetMin, setTargetMin] = useState(''); // Range Min (entered manually by admin)
  const [targetMax, setTargetMax] = useState(''); // Range Max (entered manually by admin)
  /**
   * Fields the admin has typed into. A ref, not state: the poll reads it on
   * every tick and a state update would re-run the effect that owns the poll.
   * Set once on first edit, so live server data stops overwriting the input
   * while it is being edited. Cleared when a quote is published, because that
   * legitimately changes what the admin should be working from.
   */
  const touchedFieldsRef = useRef({ rocketName: false, targetMin: false, targetMax: false });
  const markTouched = (field) => { touchedFieldsRef.current[field] = true; };
  const clearTouched = () => { touchedFieldsRef.current = { rocketName: false, targetMin: false, targetMax: false }; };
  const [quoteBetAmount, setQuoteBetAmount] = useState(''); // Bet Amount (entered manually by admin)
  const [quoteIsChotoy, setQuoteIsChotoy] = useState(false);

  const handleBroadcastFastQuote = async (overrideMin = null, overrideMax = null, overrideChotoy = null) => {
    const min = overrideMin !== null ? overrideMin : targetMin;
    const max = overrideMax !== null ? overrideMax : targetMax;
    const isChotoy = overrideChotoy !== null ? overrideChotoy : quoteIsChotoy;
    const name = rocketName.trim() || 'ช่างบั้งไฟสด';

    if (!min || !max || Number(min) >= Number(max)) {
      addToast('กรุณากรอกช่วงราคาช่างให้ถูกต้อง (Min ต้องน้อยกว่า Max) ก่อนประกาศออกราคาครับ', 'warning');
      return;
    }

    try {
      let res = await runBackendFunction('adminBroadcastQuote', [broadcastTargetGroup, name, min, max, isChotoy]);
      // After Final Call the board still holds the rocket in the air. A price
      // now corrects THAT rocket, so it takes a deliberate second step.
      if (res && res.needsConfirm === 'correct_closed_price') {
        const ok = await ask({
          title: `แก้ราคาของ "${res.roundName}" ที่ปิดรับดวลแล้ว?`,
          items: [
            `ราคาเดิม ${res.oldMin}-${res.oldMax} วิ → ราคาใหม่ ${min}-${max} วิ`,
            'คู่ดวลราคาช่างของลำนี้ทุกคู่จะย้ายไปราคาใหม่ และแจ้งผู้เล่นทาง DM',
            'ถ้าจะประกาศราคาบั้งไฟลำถัดไป ให้กดยกเลิก แล้วไปที่ "เปิดบั้งไฟ" ก่อน',
          ],
          tone: 'danger',
          typeToConfirm: 'แก้ราคา',
          confirmLabel: 'แก้ราคาลำนี้',
        });
        if (!ok) return;
        res = await runBackendFunction('adminBroadcastQuote', [broadcastTargetGroup, name, min, max, isChotoy, true]);
      }
      if (res && res.success === false) {
        addToast(`ส่งไม่สำเร็จ: ${res.error || 'โควตาเต็ม'}`, 'warning');
      } else {
        // Quote published: the round's authoritative values now match what is
        // on screen, so the inputs are released and the poll may manage them
        // again for the next round.
        clearTouched();
        addToast(`ประกาศราคาสำเร็จ (${min}-${max}s)`, 'success');
      }
    } catch {
      addToast('ส่งไม่สำเร็จ', 'danger');
    }
  };
  const [customRocketTime, setCustomRocketTime] = useState(''); // Manual entry by admin (blank default)
  const [, setFlightLogs] = useState([]);
  const [settlementResult, setSettlementResult] = useState(null); // Settle results popup summary
  const [activeGroupId, setActiveGroupId] = useState(null); // Active connected LINE Group ID
  const [pendingGroups, setPendingGroups] = useState([]);
  const [blockedGroups, setBlockedGroups] = useState([]);
  const [changingGroup, setChangingGroup] = useState(false);
  const [lineGroups, setLineGroups] = useState([]); // List of active connected LINE Groups
  // Each result gets a fresh destination, independent of the next rocket's quote.
  const resultGroups = lineGroups.map(({ id, name }) => ({
    value: id,
    label: `${name && name !== id ? name : 'กลุ่ม LINE'} (#${id.slice(-4)})`,
  }));
  const resultGroupField = {
    name: 'resultGroup',
    label: 'ส่งการ์ดผลไปยังกลุ่ม LINE',
    type: 'select',
    options: resultGroups.length > 1 ? [
      { value: '', label: 'เลือกกลุ่มที่จะรับผล' },
      ...resultGroups,
      { value: 'ALL', label: `ทุกกลุ่มดวล (${resultGroups.length} กลุ่ม)` },
    ] : resultGroups.length ? resultGroups : [{ value: 'NONE', label: 'ไม่มีกลุ่มที่เชื่อมต่อ · ไม่ส่งการ์ดกลุ่ม' }],
    defaultValue: resultGroups.length > 1 ? '' : resultGroups[0]?.value ?? 'NONE',
    validate: (value) => value ? null : 'กรุณาเลือกกลุ่มที่จะรับผล',
  };
  // Do not carry a choice of ALL from one page to another.
  const [destination, setDestination] = useState('');
  const setAdminTab = (tab) => {
    if (tab !== adminTab) {
      setDestination('');
      setSummaryPreview(null);
    }
    changeAdminTab(tab);
  };
  const broadcastTargetGroup = resultGroups.length === 1 ? resultGroups[0].value
    : resultGroups.length > 1 && resultGroupField.options.some(o => o.value === destination) ? destination : '';
  const destinationLabel = resultGroupField.options.find(o => o.value === broadcastTargetGroup)?.label || 'ยังไม่ได้เลือกกลุ่ม';
  const groupSelector = (id, label) => (
    <select
      id={id}
      aria-label={label}
      className={ui.input}
      value={broadcastTargetGroup}
      onChange={e => {
        setDestination(e.target.value);
        setSummaryPreview(null);
      }}
    >
      {!resultGroups.length && <option value="">ยังไม่มีกลุ่มที่เชื่อมต่อ</option>}
      {resultGroups.length > 0 && resultGroupField.options.map(({ value, label: name }) => (
        <option key={value} value={value} disabled={!value}>{value ? name : 'เลือกกลุ่ม LINE'}</option>
      ))}
    </select>
  );

  // Concurrent / In-Flight Rocket Rounds State (Rocket A in air while Rocket B opens)
  const [inFlightRounds, setInFlightRounds] = useState([]);
  const [roundStatus, setRoundStatus] = useState('IDLE');
  const [activeRoundObj, setActiveRoundObj] = useState(null);
  const [nextRocketName, setNextRocketName] = useState('');
  const [nextRocketMode, setNextRocketMode] = useState('pre_quote'); // 'pre_quote' | 'quote'
  const [nextRocketMin, setNextRocketMin] = useState('');
  const [nextRocketMax, setNextRocketMax] = useState('');
  const [nextRocketChotoy, setNextRocketChotoy] = useState(false);
  const [nextRocketBroadcast, setNextRocketBroadcast] = useState(true);
  const [isOpeningNextRocket, setIsOpeningNextRocket] = useState(false);
  const [inFlightTimes, setInFlightTimes] = useState({}); // { [roundId]: '' }
  const [settlingInFlightId, setSettlingInFlightId] = useState(null);

  // Detect live Node.js Express backend (localhost, Render, Vercel, Railway, or custom host)
  const isLiveBackend = typeof window !== 'undefined' && !isGAS;

  // Unified live-data: GAS uses polling RPC; GitHub Pages polls GAS directly; Node.js uses SSE
  useEffect(() => {
    // Only poll when authenticated as admin or viewing as specific player
    if (!adminAuthenticated && !playerUserId) {
      return;
    }

    const applyData = (data) => {
      if (!data) return;
      // A poll that was in flight when the admin logged out must not refill
      // the screen with private data.
      if (!playerUserId && !getAdminSession()) return;
      if (Array.isArray(data.players)) setPlayers(deduplicatePlayersList(data.players));
      if (Array.isArray(data.playersHeld)) setPlayersHeld(data.playersHeld);
      if (Array.isArray(data.transactions)) setTransactions(data.transactions);
      if (Array.isArray(data.bets)) setBets(data.bets);
      if (Array.isArray(data.flights)) setFlights(data.flights);
      if (Array.isArray(data.inFlightRounds)) setInFlightRounds(data.inFlightRounds);
      if (data.storageWarning !== undefined) setStorageWarning(data.storageWarning || null);
      if (data.roundStatus) setRoundStatus(data.roundStatus);
      if (data.activeGroupId !== undefined) setActiveGroupId(data.activeGroupId);
      setPendingGroups(data.pendingGroups || []);
      setBlockedGroups(data.blockedGroups || []);
      if (data.lineGroups && data.lineGroups.length > 0) {
        setLineGroups(data.lineGroups);
      } else if (data.activeGroupId) {
        setLineGroups([{ id: data.activeGroupId, name: `กลุ่มดวลสด LINE (#${data.activeGroupId.slice(-4)})`, lastMessage: 'เชื่อมต่อสำเร็จ', timestamp: 'Live' }]);
      } else if (Array.isArray(data.lineGroups)) {
        setLineGroups([]);
      }
      if (data.activeRound) {
        setActiveRoundObj(data.activeRound);
        if (data.activeRound.status) setRoundStatus(data.activeRound.status);
        // Do NOT write into a field the admin is currently editing.
        //
        // The poll runs every <600ms. Previously the round was copied into the
        // inputs whenever the local value was empty — and for the name, also
        // whenever it equalled the default string. So backspacing to empty (or
        // to the default) made the server value snap straight back within one
        // poll, and deleting a character looked impossible: the old text kept
        // reappearing. Once an admin touches a field it is theirs until the
        // round is explicitly reloaded below.
        const touched = touchedFieldsRef.current;
        if (data.activeRound.name && !touched.rocketName) {
          setRocketName(prev => (!prev || prev === 'ช่างบั้งไฟสด') ? data.activeRound.name : prev);
        }
        if (data.activeRound.targetMin && !touched.targetMin) {
          setTargetMin(prev => (!prev ? String(data.activeRound.targetMin) : prev));
        }
        if (data.activeRound.targetMax && !touched.targetMax) {
          setTargetMax(prev => (!prev ? String(data.activeRound.targetMax) : prev));
        }
        if (data.activeRound.isChotoy !== undefined) setQuoteIsChotoy(Boolean(data.activeRound.isChotoy));
      }
    };

    // ── Live Cloudflare Worker: sub-second adaptive polling (< 600ms) with zero-stacking ──
    // Cloudflare Worker holds the authoritative live KV state (bets, players, active round).
    // Direct edge polling delivers < 600ms updates on all hosts (GAS Web App, GitHub Pages, Local).
    let cancelled = false;
    const targetUrl = API_BASE_URL || CF_WORKER_BASE_URL;

    let lastEtagRef = null;

    const fetchFromBackend = async () => {
      try {
        const session = getAdminSession();
        const res = await fetch(`${targetUrl}/api/run`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(session ? { 'x-admin-session': session } : {}),
            // Ask the edge to skip the response body entirely when nothing changed.
            ...(lastEtagRef ? { 'If-None-Match': lastEtagRef } : {}),
          },
          body: JSON.stringify({ functionName: 'getDashboardData', adminSession: session || undefined }),
        });

        // Every answer below belongs to the session that asked; a late one
        // for an earlier session (logout, another login) is ignored.
        if (cancelled || getAdminSession() !== session) return 'unchanged';
        if (res.status === 401) {
          clearAdminSession();
          setAdminAuthenticated(false);
          return 'unchanged';
        }

        // 403 = the session is valid but not permitted to do this — in practice
        // a password-change (scope:'reset') token. Treating it as "unchanged"
        // is what let the console sit there permanently blank with no clue why
        // LINE OA deposits were not appearing; bounce the operator to the
        // password screen instead of showing a stale, empty dashboard.
        if (res.status === 403) {
          let requiresPasswordChange = true;
          try {
            const body403 = await res.clone().json();
            requiresPasswordChange = body403?.requiresPasswordChange !== false;
          } catch { /* default to the password-change path */ }
          if (requiresPasswordChange) {
            setPasswordStatus(null);
            setMustChangePassword(true);
          } else {
            clearAdminSession();
            setAdminAuthenticated(false);
          }
          return 'unchanged';
        }

        // 304 = state unchanged. Keep the previous data, skip the parse entirely.
        if (res.status === 304) return 'unchanged';

        if (res.ok) {
          const etag = res.headers.get('ETag');
          if (etag) lastEtagRef = etag;
          const json = await res.json();
          const payload = json?.data || json?.result || json;
          // Asked under one session, answered after logout or another login:
          // drop it rather than show one account's data to the next.
          if (cancelled || getAdminSession() !== session) return 'unchanged';
          if (payload && (payload.players || payload.activeRound || payload.bets)) {
            applyData(payload);
            return 'changed';
          }
        }
        return 'unchanged';
      } catch {
        // Network failure invalidates the cached ETag — the state may have moved on.
        lastEtagRef = null;
        // Fallback to GAS RPC only if network fetch to Worker fails and in GAS
        if (isGAS && typeof window !== 'undefined' && window.google?.script?.run) {
          const gas = window.google.script.run;
          if (typeof gas.getDashboardData === 'function') {
            gas.withSuccessHandler(applyData).getDashboardData();
          }
        }
        return 'unchanged';
      }
    };

    // ── Adaptive Polling Loop ──
    // Fast while state is actually moving (a LINE OA deposit or an admin action
    // lands within ~500ms, which is what makes the two platforms feel instant),
    // then backs off to 3s once things have been quiet for a while.
    //
    // A flat 500ms loop costs ~173k requests/day — past the Workers Free cap of
    // 100k on its own — so backing off when idle is what keeps a console left
    // open all day from exhausting the quota. Any real change resets to fast,
    // so responsiveness during active play is unchanged.
    let quietPolls = 0;
    const FAST_DELAY = 500;
    const MAX_DELAY = 3000;

    const pollLoop = async () => {
      while (!cancelled) {
        const outcome = await fetchFromBackend();
        quietPolls = outcome === 'changed' ? 0 : quietPolls + 1;
        const hidden = typeof document !== 'undefined' && document.hidden;
        // Ramp 500ms -> 1s -> 2s -> 3s across three idle polls.
        const delay = hidden
          ? 3000
          : Math.min(MAX_DELAY, FAST_DELAY * Math.pow(2, Math.min(quietPolls, 3)));
        await new Promise((r) => setTimeout(r, delay));
      }
    };

    pollLoop();

    // Return to full speed the moment the admin looks at the console again, so
    // backing off never costs perceived responsiveness.
    const onVisibilityChange = () => {
      if (typeof document !== 'undefined' && !document.hidden && !cancelled) {
        quietPolls = 0;
        fetchFromBackend();
      }
    };
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibilityChange);
    }

    return () => {
      cancelled = true;
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibilityChange);
      }
    };
  }, [isGAS, isLiveBackend, isGitHubPages, API_BASE_URL, adminAuthenticated, playerUserId]);

  // Toast notifications. Success/info hide after 4s and warnings after 6s;
  // errors stay until clicked so they can be read. At most 3 are shown.
  const TOAST_DURATION = { success: 4000, info: 4000, warning: 6000 };
  const addToast = (msg, type = 'info', duration = TOAST_DURATION[type] ?? 0) => {
    const id = nextToastId();
    setToasts(prev => [...prev, { id, msg, type }].slice(-3));
    if (duration > 0) {
      setTimeout(() => {
        setToasts(prev => prev.filter(t => t.id !== id));
      }, duration);
    }
    return id;
  };

  const removeToast = (id) => {
    if (!id) return;
    setToasts(prev => prev.filter(t => t.id !== id));
  };

  // Safe portal close & round-reset function (preserves player data & transaction history)
  const handleClosePortal = async () => {
    const activeMatched = bets.filter(b => b.status === 'matched');
    const pending = bets.filter(b => b.status === 'pending_match');
    const pendingPt = pending.reduce((sum, b) => sum + (Number(b.amount) || 0), 0);
    const ok = await ask({
      title: `ปิดรอบ “${activeRoundObj?.name || rocketName || 'รอบปัจจุบัน'}”?`,
      tone: activeMatched.length > 0 ? 'danger' : 'primary',
      items: [
        ...(activeMatched.length > 0
          ? [`แผลที่ต่อติดแล้ว ${activeMatched.length} แผลยังไม่ได้ตัดสินผล จะถูกยกเลิกและคืนเงินทั้งสองฝ่าย 100%`]
          : []),
        `คืนเงินแผลที่รอคู่ ${pending.length} แผล · ${pendingPt.toLocaleString()} pt`,
        'ล้างกระดานและเปิดรอบใหม่ทันที',
        'ข้อมูลผู้เล่น ยอดเครดิต และประวัติธุรกรรมไม่ถูกลบ',
      ],
      confirmLabel: activeMatched.length > 0 ? 'ปิดรอบและคืนเงินทุกแผล' : 'ปิดรอบ',
    });
    if (!ok) return;

    const loadingToastId = addToast('กำลังปิดรอบและรีเซ็ตระบบ...', 'info');
    try {
      const data = await runBackendFunction('adminCloseRound', []);
      removeToast(loadingToastId);
      if (data && data.success === false) {
        addToast(`ปิดรอบไม่สำเร็จ: ${data.message || data.error || 'เกิดข้อผิดพลาด'}`, 'danger');
        return;
      }

      // Clear local UI state
      setSettlementResult(null);
      setRocketName('');
      setTargetMin('');
      setTargetMax('');
      setQuoteBetAmount('');
      setQuoteIsChotoy(false);
      clearTouched();
      setCustomRocketTime('');
      setBets([]);
      setInFlightRounds([]);

      // Pull fresh data so balances & players reflect refunds immediately
      await forceSyncFreshData();

      const refunded = data?.clearedOrders ?? data?.clearedPending ?? 0;
      addToast(
        refunded > 0
          ? `ปิดรอบเรียบร้อย — คืนแต้ม ${refunded} แผลค้างอยู่ เปิดรอบใหม่แล้ว `
          : 'ปิดรอบและเปิดรอบใหม่เรียบร้อยแล้ว',
        'success'
      );
    } catch (err) {
      console.error('handleClosePortal error:', err);
      addToast('ปิดรอบไม่สำเร็จ:' + (err.message || err), 'danger');
    }
  };

  // Expose reset state for debug button (preventing reference error)
  const resetConsoleState = async () => {
    if (adminRole !== 'superadmin') {
      addToast('สิทธิ์ไม่เพียงพอ: บัญชีผู้ดูแลนี้ไม่มีสิทธิ์ล้างระเบียนข้อมูลระบบ (เฉพาะ Super Admin เท่านั้น)', 'danger');
      return;
    }

    // The reset is irreversible with no backup (the GAS mirror is unreachable),
    // so it requires typing the phrase AND the PIN. The PIN is re-checked
    // server-side: the dialog is a speed bump rather than the actual lock.
    const ok = await ask({
      title: 'ล้างข้อมูลทั้งระบบ (Factory Reset)',
      tone: 'danger',
      body: 'ลบถาวรข้อมูลผู้เล่น ยอดเครดิต ธุรกรรม ประวัติการเดิมพัน และบันทึกแชททั้งหมด ไม่มีการสำรองข้อมูลและย้อนกลับไม่ได้',
      typeToConfirm: 'DELETE',
      fields: [{
        name: 'pin',
        label: 'PIN ล้างข้อมูล (ตั้งไว้ในหัวข้อ “ความปลอดภัย” ไม่ใช่รหัสผ่าน)',
        type: 'password',
        validate: (v) => (v.trim() ? null : 'กรุณากรอก PIN'),
      }],
      confirmLabel: 'ลบข้อมูลทั้งหมด',
    });
    if (!ok) return;
    const pin = ok.values.pin;

    setSettlementResult(null);

    let resetLoadingToastId;
    try {
      resetLoadingToastId = addToast('กำลังล้างระเบียนข้อมูลระบบ (Factory Reset)...', 'info');
      const data = await runBackendFunction('resetGoogleSheetsDatabase', [pin]);
      removeToast(resetLoadingToastId);
      // Only an explicit success counts. A refusal (open entries, a reset
      // already running) or a partial reset is shown as such, and the screen
      // is reloaded from the server instead of being cleared.
      if (!data || data.success !== true) {
        const open = Array.isArray(data?.openEntries) ? data.openEntries : [];
        await ask({
          title: data?.incomplete ? 'ล้างระบบไม่ครบ' : 'ยังล้างระบบไม่ได้',
          tone: 'danger',
          body: data?.error || 'ระบบไม่ได้ยืนยันว่าล้างสำเร็จ',
          items: [
            ...open.slice(0, 10).map((t) => `${t.playerName || t.id} · ${typeof t.status !== 'string' ? 'สถานะอ่านไม่ได้ ต้องตรวจแก้' : t.status === 'escalated' || t.status === 'pending' ? 'ฝากรอตรวจ' : t.status === 'sending' ? 'กำลังโอน' : 'รอโอน'} · ${Number(t.amount || 0).toLocaleString()}`),
            ...(open.length > 10 ? [`และอีก ${open.length - 10} รายการ`] : []),
            ...(data?.remaining ? Object.entries(data.remaining).map(([k, n]) => `เหลือ ${k} ${n}`) : []),
            ...(data?.incomplete ? ['เงินยังถูกพักไว้ทั้งระบบ กดล้างระบบอีกครั้งเพื่อทำต่อจนครบ'] : []),
          ],
          confirmLabel: 'รับทราบ',
        });
        await forceSyncFreshData();
        return;
      }
      if (data.players) setPlayers(deduplicatePlayersList(data.players));
      if (data.transactions) setTransactions(data.transactions);
      if (data.bets) setBets(data.bets);
      setInFlightRounds([]);
      try {
        if (typeof window !== 'undefined') {
          localStorage.removeItem('rocket_sci_dashboard_cache');
        }
      } catch {
        // ignore cache removal error
      }
      addToast(data.message || 'ล้างระเบียนข้อมูลระบบ (Factory Reset) สำเร็จแล้ว', 'success');
      // Entries parked during the reset are in the new period: load them.
      if (data.restoredDuringReset) await forceSyncFreshData();
    } catch (err) {
      console.error("Failed to reset database:", err);
      addToast('เกิดข้อผิดพลาดในการล้างระเบียนระบบ: ' + (err.message || err), 'error');
    }
  };

  const forceSyncFreshData = async () => {
    const loadingToastId = addToast('กำลังดึงข้อมูลล่าสุดจากฐานข้อมูล...', 'info');
    const sessionAtStart = getAdminSession();
    try {
      if (typeof window !== 'undefined') {
        localStorage.removeItem('rocket_sci_dashboard_cache');
      }
      const d = await runBackendFunction('getDashboardData', []);
      removeToast(loadingToastId);
      if (d && getAdminSession() !== sessionAtStart) return;
      if (d) {
        if (Array.isArray(d.players)) setPlayers(deduplicatePlayersList(d.players));
        if (Array.isArray(d.transactions)) setTransactions(d.transactions);
        if (Array.isArray(d.bets)) setBets(d.bets);
        if (Array.isArray(d.inFlightRounds)) setInFlightRounds(d.inFlightRounds);
        if (d.roundStatus) setRoundStatus(d.roundStatus);
        if (d.activeRound) setActiveRoundObj(d.activeRound);
        if (d.activeGroupId !== undefined) setActiveGroupId(d.activeGroupId);
        if (d.lineGroups) setLineGroups(d.lineGroups);
        addToast('ดึงข้อมูลสดสำเร็จ', 'success');
      }
    } catch (e) {
      removeToast(loadingToastId);
      console.error('[Force Sync Error]:', e);
      addToast('ไม่สามารถดึงข้อมูลสดได้', 'error');
    }
  };

  // ── Concurrent Round Handlers: Open Rocket B while Rocket A is in the air ──
  const handleOpenNextRocket = async () => {
    const cleanName = (nextRocketName || '').trim() || 'บั้งไฟชุดต่อไป';
    if (nextRocketMode === 'quote') {
      const minNum = Number(nextRocketMin);
      const maxNum = Number(nextRocketMax);
      if (!minNum || !maxNum || minNum <= 0 || maxNum <= 0) {
        addToast('กรุณาระบุช่วงราคาเปิด (Min - Max) ให้ถูกต้องสำหรับโหมดออกราคาช่างทันที', 'warning');
        return;
      }
    }

    setIsOpeningNextRocket(true);
    try {
      const openArgs = [
        broadcastTargetGroup,
        cleanName,
        nextRocketMode,
        nextRocketMode === 'quote' ? Number(nextRocketMin) : 0,
        nextRocketMode === 'quote' ? Number(nextRocketMax) : 0,
        Boolean(nextRocketChotoy),
        Boolean(nextRocketBroadcast),
      ];
      let res = await runBackendFunction('adminOpenNextRocket', openArgs);
      // The rocket on the board is still taking bets (no Final Call yet).
      if (res && res.needsConfirm === 'close_open_round') {
        const ok = await ask({
          title: `ปิดรับดวล "${res.roundName}" แล้วเปิด "${cleanName}"?`,
          items: [
            `"${res.roundName}" ยังไม่ได้กดบั้งไฟออก/ปิดรับดวล`,
            'แผลที่ยังไม่มีคู่จะถูกยกเลิกและคืนแต้ม คู่ที่ต่อติดแล้วย้ายไปรอผลในคิวบั้งไฟบนฟ้า',
            'กลุ่ม LINE จะไม่ได้รับการ์ดบั้งไฟออก ถ้าต้องการให้กลุ่มรู้ ให้กด "บั้งไฟออกแล้ว" ก่อน',
          ],
          tone: 'danger',
          confirmLabel: 'ปิดรับดวลและเปิดลำถัดไป',
        });
        if (!ok) return;
        res = await runBackendFunction('adminOpenNextRocket', [...openArgs, true]);
      }
      if (res && res.success === false) {
        addToast(`เปิดรอบถัดไปไม่สำเร็จ: ${res.message || res.error || 'เกิดข้อผิดพลาด'}`, 'danger');
        return;
      }

      // Sync active rocket form fields to the newly opened Rocket B
      clearTouched();
      setRocketName(cleanName);
      if (nextRocketMode === 'quote') {
        setTargetMin(String(nextRocketMin));
        setTargetMax(String(nextRocketMax));
        setQuoteIsChotoy(Boolean(nextRocketChotoy));
      } else {
        setTargetMin('');
        setTargetMax('');
        setQuoteIsChotoy(false);
      }

      setNextRocketName('');
      setNextRocketMin('');
      setNextRocketMax('');
      setNextRocketChotoy(false);

      await forceSyncFreshData();

      if (res?.parkedRound) {
        addToast(`พักบั้งไฟ "${res.parkedRound.name}" (${res.parkedRound.matchedCount} คู่ดวล) ไว้รอผลเวลา และเปิดรับดวล "${cleanName}" สำเร็จ!`, 'success');
      } else {
        addToast(`เปิดรอบบั้งไฟใหม่ "${cleanName}" พร้อมรับออเดอร์แล้ว!`, 'success');
      }
    } catch (err) {
      console.error('handleOpenNextRocket error:', err);
      addToast('เปิดรอบบั้งไฟถัดไปไม่สำเร็จ:' + (err.message || err), 'danger');
    } finally {
      setIsOpeningNextRocket(false);
    }
  };

  const handleSettleInFlightRound = async (flt) => {
    const rawTime = inFlightTimes[flt.roundId];
    const finalSec = Number(rawTime);
    if (!rawTime || isNaN(finalSec) || finalSec <= 0) {
      addToast(`กรุณากรอกเวลาบินจริง (วินาที) ของบั้งไฟ "${flt.name}" ให้ถูกต้อง`, 'warning');
      return;
    }

    const ok = await ask({
      title: `ยืนยันผล “${flt.name}” ${finalSec} วิ?`,
      body: 'ระบบตัดสินทุกคู่ในรอบนี้ แต่ละกลุ่มจะเห็นเฉพาะคู่ดวลของกลุ่มตัวเอง',
      fields: [resultGroupField],
      confirmLabel: 'ยืนยันและตัดสินผล',
    });
    if (!ok) return;
    setSettlingInFlightId(flt.roundId);
    try {
      const res = await runBackendFunction('adminResolveInFlightRound', [flt.roundId, finalSec, ok.values.resultGroup]);
      if (res && res.success === false) {
        addToast(`ตัดสินผลไม่สำเร็จ: ${res.message || res.error || 'เกิดข้อผิดพลาด'}`, 'danger');
        return;
      }
      setInFlightTimes(prev => {
        const next = { ...prev };
        delete next[flt.roundId];
        return next;
      });
      if (res?.summary) {
        setSettlementResult(res.summary);
      }
      setFlightLogs(prev => [
        `[${new Date().toLocaleTimeString('th-TH', { timeZone: 'Asia/Bangkok' })}] ตัดสินบั้งไฟกลางอากาศ "${flt.name}" เวลา ${finalSec}s เคลียร์ ${res?.resolvedCount ?? 0} คู่ดวล`,
        ...prev,
      ]);
      await forceSyncFreshData();
      addToast(`ตัดสินผลบั้งไฟ "${flt.name}" (${finalSec} วินาที) และโอนแต้มเรียบร้อย! (ไม่กระทบแผลรอบปัจจุบัน)`, 'success');
    } catch (err) {
      console.error('handleSettleInFlightRound error:', err);
      addToast('ตัดสินผลไม่สำเร็จ:' + (err.message || err), 'danger');
    } finally {
      setSettlingInFlightId(null);
    }
  };

  const handleVoidInFlightRound = async (flt) => {
    const ok = await ask({
      title: `โมฆะบั้งไฟ “${flt.name}”`,
      tone: 'danger',
      items: [
        `คืนเงิน ${flt.matchedCount || (flt.matchedOrders || []).length} คู่ดวลของบั้งไฟนี้ 100% และย้อนกลับไม่ได้`,
        'ออเดอร์ของบั้งไฟรอบใหม่ที่กำลังเปิดรับอยู่ไม่ได้รับผลกระทบ',
      ],
      fields: [{ ...resultGroupField, label: 'ส่งประกาศโมฆะไปยังกลุ่ม LINE' }],
      confirmLabel: 'โมฆะและคืนเงิน',
    });
    if (!ok) return;
    setSettlingInFlightId(flt.roundId);
    try {
      const res = await runBackendFunction('adminVoidInFlightRound', [flt.roundId, ok.values.resultGroup]);
      if (res && res.success === false) {
        addToast(`โมฆะรอบไม่สำเร็จ: ${res.message || res.error || 'เกิดข้อผิดพลาด'}`, 'danger');
        return;
      }
      await forceSyncFreshData();
      addToast(`โมฆะบั้งไฟ "${flt.name}" และคืนแต้ม ${res?.voidedCount ?? 0} คู่ดวลเรียบร้อยแล้ว`, 'warning');
    } catch (err) {
      console.error('handleVoidInFlightRound error:', err);
      addToast('โมฆะรอบไม่สำเร็จ:' + (err.message || err), 'danger');
    } finally {
      setSettlingInFlightId(null);
    }
  };
  
  // Attach resetConsoleState and forceSyncFreshData to window context for global call safety
  useEffect(() => {
    if (typeof window !== 'undefined') {
      window.resetConsoleState = resetConsoleState;
      window.handleClosePortal = handleClosePortal;
      window.forceSyncFreshData = forceSyncFreshData;
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Cancel Bet Request
  const handleRequestCancelBet = async (betId) => {
    const bet = bets.find(b => b.id === betId);
    const ok = await ask({
      title: `ยกเลิกออเดอร์ #${bet?.orderNumber ?? betId}?`,
      items: [
        `คืนเงิน ${(bet?.amount || 0).toLocaleString()} pt ให้ ${bet?.creatorName || 'เจ้าของแผล'}`,
        'ผู้เล่นจะได้รับแจ้งทาง LINE',
      ],
      confirmLabel: `ยกเลิกและคืน ${(bet?.amount || 0).toLocaleString()} pt`,
    });
    if (!ok) return;
    try {
      const res = await runBackendFunction('adminRequestCancelBet', [betId]);
      if (res && res.success === false) {
        addToast(`ยกเลิกไม่สำเร็จ: ${res.message || res.error || 'ไม่ทราบสาเหตุ'}`, 'error');
        return;
      }
      addToast(`ยกเลิกออเดอร์ #${bet?.orderNumber ?? betId} แล้ว`, 'success');
      if (typeof window !== 'undefined' && typeof window.forceSyncFreshData === 'function') {
        window.forceSyncFreshData();
      }
    } catch (err) {
      console.error('[Cancel Bet Error]:', err);
      addToast('ยกเลิกไม่สำเร็จ: ' + (err.message || err), 'error');
    }
  };

  // Admin Manual Slip Reviews
  const handleAdminApproveReview = (txId, typedAmount, typedRef, accountConfirmed) => {
    const targetTx = transactions.find(t => t.id === txId);
    if (!targetTx || targetTx.status !== 'escalated') {
      addToast('รายการนี้ถูกดำเนินการไปแล้วหรือไม่อยู่ในสถานะรอตรวจสอบ', 'warning');
      return;
    }
    const isWd = txId.startsWith('WD') || targetTx.type === 'withdraw';
    const hasTyped = !isWd && typeof typedAmount === 'number' && typedAmount > 0;
    const approvedAmount = hasTyped ? typedAmount : (Number(targetTx.requestedAmount) || 0);
    // A deposit with no amount on record cannot be approved blind: open the
    // slip so the admin can rescan it or type the amount they checked.
    // A deposit with no bank reference on record (unreadable slip) or one
    // flagged as an already-credited slip also opens the slip first.
    if (!isWd && (!(approvedAmount > 0) || targetTx.slipDuplicate === true || (!storedBankRef(targetTx) && !typedRef))) {
      setTxDetailModal(targetTx);
      return;
    }

    // OPTIMISTIC UPDATE: Update React State Instantly (0ms response time for admin!)
    setTransactions(prev => prev.map(t => t.id === txId ? { ...t, status: 'success', actualAmount: approvedAmount, reviewReason: 'Manually approved by admin' } : t));
    if (!txId.startsWith('WD')) {
      setPlayers(prev => prev.map(p => p.id === targetTx.playerId ? { ...p, balance: (p.balance || 0) + approvedAmount } : p));
    }
    addToast(txId.startsWith('WD') ? `แอดมินอนุมัติคำขอถอนเงินยอด ${targetTx.requestedAmount} THB โอนเงินแล้วเรียบร้อย (ส่งข้อความ LINE บอกผู้เล่นแล้ว)` : `แอดมินอนุมัติเครดิตเติมเงินยอด ${approvedAmount} THB แมนนวลเรียบร้อย (ส่งข้อความ LINE บอกผู้เล่นแล้ว)`, 'success');

    // Run backend via Cloudflare Worker Edge API
    runBackendFunction('adminApproveTransaction', [txId, hasTyped ? typedAmount : null, typedRef || null, accountConfirmed === true])
      .then((res) => {
        if (res && res.success === false) throw new Error(res.error || 'อนุมัติไม่สำเร็จ');
        if (typeof window !== 'undefined' && typeof window.forceSyncFreshData === 'function') {
          window.forceSyncFreshData();
        }
      })
      .catch((err) => {
        console.error('[Background Approve Error]:', err);
        // Rollback on failure
        setTransactions(prev => prev.map(t => t.id === txId ? targetTx : t));
        if (!txId.startsWith('WD')) {
          setPlayers(prev => prev.map(p => p.id === targetTx.playerId ? { ...p, balance: (p.balance || 0) - approvedAmount } : p));
        }
        addToast('เกิดข้อผิดพลาดในการบันทึกหลังบ้าน:' + (err.message || err), 'error');
      });
  };

  const handleAdminRejectReview = (txId, reason) => {
    const targetTx = transactions.find(t => t.id === txId);
    if (!targetTx || targetTx.status !== 'escalated') {
      addToast('รายการนี้ถูกดำเนินการไปแล้วหรือไม่อยู่ในสถานะรอตรวจสอบ', 'warning');
      return;
    }

    // OPTIMISTIC UPDATE: Update React State Instantly (0ms response time for admin!)
    setTransactions(prev => prev.map(t => t.id === txId ? { ...t, status: 'rejected', reviewReason: reason } : t));
    if (txId.startsWith('WD')) {
      setPlayers(prev => prev.map(p => p.id === targetTx.playerId ? { ...p, balance: (p.balance || 0) + targetTx.requestedAmount } : p));
      addToast(`ปฏิเสธคำขอถอนเงินยอด ${targetTx.requestedAmount} THB และคืนเครดิตให้ผู้เล่นเรียบร้อย (ส่งข้อความ LINE บอกผู้เล่นแล้ว)`, 'info');
    } else {
      addToast('ปฏิเสธการโอนสลิปเรียบร้อย (ส่งข้อความ LINE บอกผู้เล่นแล้ว)', 'info');
    }

    // Run backend via Cloudflare Worker Edge API
    runBackendFunction('adminRejectTransaction', [txId, reason])
      .then(() => {
        if (typeof window !== 'undefined' && typeof window.forceSyncFreshData === 'function') {
          window.forceSyncFreshData();
        }
      })
      .catch((err) => {
        console.error('[Background Reject Error]:', err);
        // Rollback on failure
        setTransactions(prev => prev.map(t => t.id === txId ? targetTx : t));
        if (txId.startsWith('WD')) {
          setPlayers(prev => prev.map(p => p.id === targetTx.playerId ? { ...p, balance: (p.balance || 0) - targetTx.requestedAmount } : p));
        }
        addToast('เกิดข้อผิดพลาดในการบันทึกหลังบ้าน:' + (err.message || err), 'error');
      });
  };

  // Submit manual telemetry flight result (No flight animation, resolve immediately)
  const handleSubmitOnsiteResult = (finalTime, resultGroup) => {
    if (!finalTime || finalTime <= 0) {
      addToast('กรุณาระบุเวลาผลการบินของบั้งไฟให้ถูกต้อง', 'warning');
      return;
    }

    // A priced rocket settles on its announced price; only an unpriced one
    // needs the form fields filled in.
    if (!activeRoundObj?.quoteReleased && (!targetMin || !targetMax || Number(targetMin) >= Number(targetMax))) {
      addToast('กรุณาระบุช่วงราคาช่าง (Min ต้องน้อยกว่า Max) ก่อนชำระแต้มครับ', 'warning');
      return;
    }

    setFlightLogs(prev => [`[LAUNCHPAD] [${new Date().toLocaleTimeString('th-TH', { timeZone: 'Asia/Bangkok' })}] Manual telemetry result submitted: ${finalTime}s.`, ...prev]);

    resolveMatchedBets(finalTime, resultGroup);
  };

  /**
   * What settlement will do to every matched duel at `timeSec`, mirroring the
   * Worker's rules: below the order's range the low side wins, above it the
   * high side wins, inside it is a draw refunded in full. The winner gets their
   * stake back plus the loser's stake less a 10% fee (Math.round).
   */
  // The band a settlement of the board's rocket uses: the announced price, or
  // the form fields for a rocket that was never priced.
  const settleBand = () => (activeRoundObj?.quoteReleased && Number(activeRoundObj.targetMin) > 0 && Number(activeRoundObj.targetMax) > 0
    ? { min: Number(activeRoundObj.targetMin), max: Number(activeRoundObj.targetMax) }
    : { min: Number(targetMin) || 330, max: Number(targetMax) || 380 });

  const computePayouts = (timeSec, tMin, tMax) => bets.filter(b => b.status === 'matched').map(b => {
    const minSec = Number.isFinite(Number(b.rangeMin)) && Number(b.rangeMin) > 0 ? Number(b.rangeMin) : tMin;
    const maxSec = Number.isFinite(Number(b.rangeMax)) && Number(b.rangeMax) > 0 ? Number(b.rangeMax) : tMax;
    const isLowOrder = b.side === 'low';
    const lowName = b.playerLowName || (isLowOrder ? b.creatorName : b.matcherName) || 'ฝั่งต่ำ';
    const highName = b.playerHighName || (!isLowOrder ? b.creatorName : b.matcherName) || 'ฝั่งสูง';
    const winnerSide = timeSec < minSec ? 'low' : timeSec > maxSec ? 'high' : 'draw';
    const amt = Number(b.amount) || 0;
    const commission = winnerSide !== 'draw' ? Math.round(amt * 0.10) : 0;
    const payout = winnerSide !== 'draw' ? amt + (amt - commission) : amt;
    return {
      orderNumber: b.orderNumber,
      winnerSide,
      winnerName: winnerSide === 'low' ? lowName : winnerSide === 'high' ? highName : `เสมอ (${lowName} & ${highName} คืนทุน)`,
      loserName: winnerSide === 'low' ? highName : winnerSide === 'high' ? lowName : '',
      lowName,
      highName,
      rangeMin: minSec,
      rangeMax: maxSec,
      amount: amt,
      commission,
      payout,
    };
  });

  // Settling pays real money: state the totals and ask before calling the Worker.
  const handleConfirmSettle = async (timeSec, preview, totals) => {
    const ok = await ask({
      title: `ยืนยันผล ${timeSec} วิ?`,
      // A round with no matched pair still reports its flight time to the group.
      items: preview.length > 0 ? [
        ...(inFlightRounds.length > 0 ? [`ผลนี้เป็นของ "${activeRoundObj?.name || rocketName || 'ลำบนกระดาน'}" ไม่ใช่ลำที่บินอยู่ (${inFlightRounds.map((f) => f.name).join(', ')}) — เวลาของลำที่บินอยู่ให้กรอกที่การ์ดของลำนั้น`] : []),
        `ตัดสินผล ${preview.length} คู่ของรอบ ${activeRoundObj?.name || rocketName || 'ปัจจุบัน'}`,
        `จ่ายผู้ชนะรวม ${totals.paid.toLocaleString()} pt · คืนคู่เสมอ ${totals.refund.toLocaleString()} pt`,
        `ค่าธรรมเนียมรวม ${totals.fee.toLocaleString()} pt`,
        'แต่ละกลุ่มจะเห็นเฉพาะคู่ดวลของกลุ่มตัวเอง ระบบยังตัดสินทุกคู่ในรอบนี้',
      ] : [
        `รอบ ${activeRoundObj?.name || rocketName || 'ปัจจุบัน'} ไม่มีคู่ที่ต่อติด ไม่มีการจ่ายแต้ม`,
      ],
      fields: [resultGroupField],
      confirmLabel: preview.length > 0 ? `ยืนยันและจ่าย ${preview.length} คู่` : 'ยืนยันและส่งผลเวลา',
    });
    if (ok) handleSubmitOnsiteResult(timeSec, ok.values.resultGroup);
  };

  // Settle bets and calculate payouts (instant, no animations)
  const resolveMatchedBets = async (finalTime, resultGroup) => {
    const timeSec = Number(finalTime);
    // The Worker settles on the price announced to the group; the form fields
    // can hold an edit that was never published.
    const { min: tMin, max: tMax } = settleBand();
    const name = rocketName || 'ช่างบั้งไฟสด';

    setFlightLogs(prev => [`Telemetry link settled. Final Air Time: ${finalTime}s.`, ...prev]);

    const payouts = computePayouts(timeSec, tMin, tMax);

    setSettlementResult({
      rocketName: name,
      finalTime: finalTime,
      targetMin: tMin,
      targetMax: tMax,
      outcome: timeSec < tMin ? 'LOW' : timeSec > tMax ? 'HIGH' : 'RANGE',
      payouts: payouts
    });

    try {
      const data = await runBackendFunction('adminResolveBets', [finalTime, tMin, tMax, activeRoundObj?.roundId || '', resultGroup]);
      if (data && data.success === false) {
        // Partly settled or refused: nothing is paid twice, so a retry is safe.
        addToast(`ตัดสินผลไม่สำเร็จ: ${data.error || data.message || 'ไม่ทราบสาเหตุ'}`, 'error');
        forceSyncFreshData();
        return;
      }
      // The round is over and a new one will be opened: release the fields so
      // the live poll may populate them again from the next round's quote.
      clearTouched();
      if (data) {
        if (data.bets) setBets(data.bets);
        if (data.players) setPlayers(deduplicatePlayersList(data.players));
        if (data.transactions) setTransactions(data.transactions);
      }
      forceSyncFreshData();
      addToast(`ตัดสินผล ${name} ที่ ${finalTime} วิ แล้ว (${data?.resolvedCount ?? payouts.length} คู่)`, 'success');
    } catch (e) {
      console.error('Settlement backend error:', e);
      addToast(`เกิดข้อผิดพลาดในการบันทึกผลการตัดสิน: ${e?.message || 'ระบบหลังบ้านไม่ตอบสนอง'}`, 'error');
    }
  };


  // Security Checks
  // Poll the admin chat inbox: every 4 s on the chat tab, every 10 s elsewhere.
  const runForInbox = useRef(null);
  useEffect(() => { runForInbox.current = runBackendFunction; });
  const report = useFinanceReport(adminAuthenticated && adminTab === 'logs', runForInbox, transactions);
  const changeGroup = async (gid, approve, name = '') => {
    const label = name ? `${name} (${gid})` : gid;
    const ok = await ask({
      title: approve ? 'อนุญาตกลุ่ม LINE' : 'ให้บอทออกจากกลุ่ม LINE',
      body: approve
        ? `${label}\nกลุ่มนี้จะเล่นดวลและรับประกาศทุกอย่างได้ทันที`
        : `${label}\nบอทจะออกจากกลุ่มจริง ต้องให้คนในกลุ่มเชิญบอทกลับเข้ามาใหม่เท่านั้น`,
      tone: approve ? 'primary' : 'danger',
      confirmLabel: approve ? 'อนุญาต' : 'ออกจากกลุ่ม',
      // Leaving an approved group cannot be undone from the console.
      typeToConfirm: !approve && lineGroups.some(g => g.id === gid) ? 'ออกจากกลุ่ม' : undefined,
    });
    if (!ok) return;
    setChangingGroup(true);
    try {
      const result = await runBackendFunction(approve ? 'adminApproveGroup' : 'adminRemoveGroup', [gid]);
      if (!result?.success) throw new Error(result?.error || 'ดำเนินการไม่สำเร็จ');
      const data = await runBackendFunction('getDashboardData');
      setPendingGroups(data.pendingGroups || []);
      setBlockedGroups(data.blockedGroups || []);
      setActiveGroupId(data.activeGroupId);
      setLineGroups(data.lineGroups || []);
      addToast(approve ? 'อนุญาตกลุ่มแล้ว' : 'บอทออกจากกลุ่มแล้ว', 'success');
    } catch (err) {
      addToast(err.message, 'danger');
    } finally {
      setChangingGroup(false);
    }
  };
  const refreshDmInbox = useCallback(async () => {
    try {
      const res = await runForInbox.current('getDmInbox', []);
      if (res?.success) setDmInbox({ threads: res.threads || [], unreadTotal: res.unreadTotal || 0 });
    } catch {
      // Retried on the next tick.
    }
  }, []);
  useEffect(() => {
    if (!adminAuthenticated || playerUserId) return undefined;
    refreshDmInbox();
    const t = setInterval(() => {
      if (document.visibilityState === 'visible') refreshDmInbox();
    }, adminTab === 'chat' ? 4000 : 10000);
    return () => clearInterval(t);
  }, [adminAuthenticated, playerUserId, adminTab, refreshDmInbox]);

  // Number keys jump between pages at peak time (see SHORTCUT_TABS). Ignored
  // while typing, with a modifier key, or while any overlay (dialog, slip
  // review, account menu) is open.
  useEffect(() => {
    if (!adminAuthenticated || playerUserId) return undefined;
    const onKey = (e) => {
      if (e.metaKey || e.ctrlKey || e.altKey || e.repeat) return;
      const el = e.target;
      const tag = el?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el?.isContentEditable) return;
      if (document.querySelector('.fixed.inset-0')) return;
      const tab = SHORTCUT_TABS[e.key];
      if (!tab) return;
      e.preventDefault();
      if (tab === 'review') setTxStatusFilter('escalated');
      if (tab !== adminTab) {
        setDestination('');
        setSummaryPreview(null);
      }
      changeAdminTab(tab);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [adminAuthenticated, playerUserId, adminTab]);

  if (playerUserId) {
    const matchedPlayer = players.find(p => p.id === playerUserId) || {
      name: playerUserId,
      balance: 0,
      bankName: '-',
      bankAccount: '-',
      accountName: '-'
    };
    const playerTransactions = transactions.filter(t => t.playerId === playerUserId);
    const playerBets = bets.filter(b => {
      const isLow = b.side === 'low';
      const lowId = b.playerLowId || (isLow ? (b.creatorId || b.creatorLineUserId) : (b.matcherId || b.matcherLineUserId));
      const highId = b.playerHighId || (!isLow && b.side === 'high' ? (b.creatorId || b.creatorLineUserId) : (b.matcherId || b.matcherLineUserId));
      return lowId === playerUserId || highId === playerUserId || b.creatorId === playerUserId || b.creatorLineUserId === playerUserId || b.matcherId === playerUserId || b.matcherLineUserId === playerUserId;
    });

    return (
      <PlayerDashboard 
        player={matchedPlayer} 
        transactions={playerTransactions} 
        bets={playerBets} 
        playerUserId={playerUserId}
        players={players}
      />
    );
  }

  // Voluntary rotation from the header. Back navigates to the console.
  if (showPasswordChange && !mustChangePassword) {
    return (
      <PasswordPanel
        mode="change"
        username={sessionStorage.getItem('rocket_admin_user') || ''}
        status={passwordStatus}
        runBackendFunction={runBackendFunction}
        onSessionUpgraded={(res) => {
          if (res?.role) setAdminRole(res.role);
          if (res?.username) setUsernameInput(res.username);
        }}
        onCancel={() => setShowPasswordChange(false)}
        onDone={() => {
          setShowPasswordChange(false);
          refreshPasswordStatus();
          addToast('เปลี่ยนรหัสผ่านเรียบร้อย', 'success');
        }}
      />
    );
  }

  // Regenerate recovery codes without touching the password.
  if (showRecoveryCodes && !mustChangePassword) {
    return (
      <PasswordPanel
        mode="regenerate"
        username={sessionStorage.getItem('rocket_admin_user') || ''}
        status={passwordStatus}
        runBackendFunction={runBackendFunction}
        onCancel={() => setShowRecoveryCodes(false)}
        onDone={() => {
          setShowRecoveryCodes(false);
          refreshPasswordStatus();
          addToast('สร้าง Recovery Codes ใหม่เรียบร้อย', 'success');
        }}
      />
    );
  }

  // Password expired / forced rotation — the console is unreachable until the
  // admin sets a new one. The server enforces this too; this is the UI half.
  if (mustChangePassword) {
    return (
      <PasswordPanel
        mode="change"
        username={usernameInput || sessionStorage.getItem('rocket_admin_user') || ''}
        forced
        status={passwordStatus}
        runBackendFunction={runBackendFunction}
        onSessionUpgraded={(res) => {
          // The password-change session was scope:'reset'; the upgraded token
          // is full-scope. Mirror the new identity so the header badge and the
          // role-gated actions agree with what the server now accepts.
          if (res?.username) setUsernameInput(res.username);
          if (res?.role) setAdminRole(res.role);
        }}
        onDone={() => {
          setMustChangePassword(false);
          setPasswordStatus(null);
          addToast('เปลี่ยนรหัสผ่านเรียบร้อย', 'success');
        }}
      />
    );
  }

  if (!adminAuthenticated) {
    return (
      <>
        {resetMode ? (
          <PasswordPanel
            mode="reset"
            runBackendFunction={runBackendFunction}
            onSessionUpgraded={(res) => {
              // A recovery-code reset authenticates the operator outright —
              // drop them straight into the console instead of the login form.
              if (res?.username) setUsernameInput(res.username);
              if (res?.role) setAdminRole(res.role);
              setAdminAuthenticated(true);
            }}
            onCancel={() => setResetMode(false)}
            onDone={() => {
              setResetMode(false);
              addToast('รีเซ็ตรหัสผ่านเรียบร้อย กรุณาเข้าสู่ระบบใหม่', 'success');
            }}
          />
        ) : (
          <AdminLockScreen 
            usernameInput={usernameInput}
            setUsernameInput={setUsernameInput}
            passwordInput={passwordInput}
            setPasswordInput={setPasswordInput}
            loginError={loginError}
            setLoginError={setLoginError}
            setAdminAuthenticated={setAdminAuthenticated}
            setAdminRole={setAdminRole}
            adminUsername={SUPER_ADMIN_USERNAME}
            runBackendFunction={runBackendFunction}
            onForgotPassword={() => { setResetMode(true); setLoginError(''); }}
            onLoginResult={(res) => {
              // Surface expiry/forced-change and first-run recovery codes.
              if (res && res.status) setPasswordStatus(res.status);
              if (res && res.requiresPasswordChange) setMustChangePassword(true);
            }}
          />
        )}
      </>
    );
  }

  // Worker/GAS report an open round as 'ACTIVE'; legacy builds used 'OPEN'.
  const isRoundOpen = roundStatus === 'ACTIVE' || roundStatus === 'OPEN';

  // Where the current rocket is in its life, so the console can point at the
  // next thing to do. Display only: it reads round state and never changes it.
  // The side menu (รอบแข่ง) uses the same four steps, names and order, so a
  // step and its page always read the same.
  const FLOW_STEPS = [
    { n: 1, tab: 'next_rocket', label: 'เปิดบั้งไฟ', hint: 'ยังไม่มีรอบที่เปิดรับ เริ่มจากตั้งชื่อบั้งไฟแล้วเปิดรอบ', action: 'ไปเปิดบั้งไฟ' },
    { n: 2, tab: 'quote', label: 'ออกราคาช่าง', hint: 'รอบเปิดแล้ว ผู้เล่นเปิดแผลล่วงหน้าได้ ประกาศราคาช่างเมื่อช่างต่อยราคา', action: 'ไปออกราคาช่าง' },
    { n: 3, tab: 'bets', label: 'กระดานดวล · ปิดรับ', hint: 'กำลังรับดวล พอบั้งไฟขึ้นให้กด “บั้งไฟออกแล้ว” ที่หน้ากระดานดวล เพื่อปิดรับทันที', action: 'ไปกระดานดวล' },
    { n: 4, tab: 'settle', label: 'ป้อนผลเวลา', hint: 'ปิดรับแล้ว ใส่เวลาบินเพื่อตัดสินผลและจ่ายแต้ม ถ้าจะเปิดลำถัดไประหว่างที่ลำนี้ยังบินอยู่ ให้กด “เปิดบั้งไฟ” ก่อนประกาศราคา', action: 'ไปป้อนผลเวลา' },
  ];
  const flowCurrent = isRoundOpen
    ? (activeRoundObj?.quoteReleased ? 3 : 2)
    : roundStatus === 'CLOSED' ? 4 : 1;
  const flowStep = FLOW_STEPS[flowCurrent - 1];
  const stepOfTab = (tab) => FLOW_STEPS.find((st) => st.tab === (tab === 'rocket' ? 'quote' : tab));
  // Round state of a step: done, where the round is now, or not reached yet.
  const stepState = (n) => (n < flowCurrent ? 'done' : n === flowCurrent ? 'now' : 'later');

  // Step 3: lock the round and tell the group the rocket is up. Same call as
  // the card on ประกาศและสรุปรายวัน; kept here so กระดานดวล has it too.
  const closeForLaunch = async (group) => {
    try {
      const res = await runBackendFunction('adminBroadcastRocketLaunched', [group]);
      if (res && res.success === false) {
        addToast(`ส่งไม่สำเร็จ: ${res.error || 'โควตาเต็ม'}`, 'warning');
      } else {
        await forceSyncFreshData();
        addToast('บั้งไฟออกแล้ว & ปิดรับดวลเรียบร้อย!', 'warning');
      }
    } catch {
      addToast('ส่งไม่สำเร็จ', 'danger');
    }
  };

  const StepDot = ({ n, size = 'md' }) => {
    const st = stepState(n);
    const dim = size === 'sm' ? 'w-5 h-5 text-[11px]' : 'w-6 h-6 text-[12px]';
    const tone = st === 'now' ? 'bg-[#4F46E5] text-white' : st === 'done' ? 'bg-[#E6F8F0] text-[#047857]' : 'bg-[#F1F5F9] text-[#526077]';
    return (
      <span className={`${dim} rounded-full shrink-0 inline-flex items-center justify-center font-semibold ${tone}`} style={{ aspectRatio: '1 / 1' }}>
        {st === 'done' ? <Check size={size === 'sm' ? 12 : 13} /> : n}
      </span>
    );
  };

  const NAV_GROUPS = ['รอบแข่ง', 'ผู้เล่น', 'การเงิน', 'การตั้งค่า'];
  const navItems = [
    {
      id: 'next_rocket',
      color: '#1E293B',
      desc: 'ตั้งชื่อลำ เปิดรับแผล',
      activeMatch: (t) => t === 'next_rocket',
      label: FLOW_STEPS[0].label,
      step: 1,
      icon: Rocket,
      section: 'รอบแข่ง',
      badge: inFlightRounds.length > 0 ? `${inFlightRounds.length} บินอยู่` : null,
      attention: inFlightRounds.length > 0,
    },
    {
      id: 'quote',
      color: '#0369A1',
      desc: 'ประกาศช่วงเวลาราคา',
      activeMatch: (t) => t === 'quote' || t === 'rocket',
      label: FLOW_STEPS[1].label,
      step: 2,
      icon: Layers,
      section: 'รอบแข่ง',
    },
    {
      id: 'bets',
      color: '#6D28D9',
      desc: 'ดูคู่ดวล กดบั้งไฟออก',
      activeMatch: (t) => t === 'bets',
      label: FLOW_STEPS[2].label,
      step: 3,
      icon: Trophy,
      section: 'รอบแข่ง',
      badge: bets.filter(b => b.status === 'matched' || b.status === 'pending_match').length || null,
    },
    {
      id: 'settle',
      color: '#047857',
      desc: 'ใส่เวลาบิน ตัดสินผล',
      activeMatch: (t) => t === 'settle',
      label: FLOW_STEPS[3].label,
      step: 4,
      icon: Timer,
      section: 'รอบแข่ง',
      badge: inFlightRounds.length > 0 ? inFlightRounds.length : null,
      attention: inFlightRounds.length > 0,
    },
    {
      id: 'broadcast',
      color: '#C81E1E',
      desc: 'ส่งข้อความ โมฆะรอบ',
      activeMatch: (t) => t === 'broadcast',
      label: 'ประกาศและสรุปรายวัน',
      tileLines: ['ประกาศ', 'และสรุปรายวัน'],
      icon: Radio,
      section: 'รอบแข่ง',
      divider: true,
    },
    {
      id: 'chat',
      color: '#0F766E',
      desc: 'ตอบข้อความผู้เล่น',
      activeMatch: (t) => t === 'chat',
      label: 'แชตผู้เล่น',
      icon: MessageCircle,
      section: 'ผู้เล่น',
      badge: dmInbox.unreadTotal || null,
      attention: dmInbox.unreadTotal > 0,
    },
    {
      id: 'review',
      color: '#B45309',
      desc: 'สลิปที่ระบบตรวจไม่ผ่าน',
      activeMatch: (t) => t === 'review',
      onClick: () => { setAdminTab('review'); setTxStatusFilter('escalated'); },
      label: 'สลิปรอตรวจ',
      icon: FileText,
      section: 'การเงิน',
      badge: transactions.filter(t => t.status === 'escalated').length || null,
      attention: transactions.some(t => t.status === 'escalated'),
    },
    {
      id: 'payout',
      color: '#047857',
      desc: 'โอนเงินให้ผู้เล่น',
      activeMatch: (t) => t === 'payout',
      label: 'จ่ายเงินรายวัน',
      icon: Banknote,
      section: 'การเงิน',
    },
    {
      id: 'players',
      color: '#0369A1',
      desc: 'เครดิตและประวัติ',
      activeMatch: (t) => t === 'players',
      label: 'ผู้เล่นและเครดิต',
      icon: Users,
      section: 'การเงิน',
      badge: players.length || null,
    },
    {
      id: 'logs',
      color: '#4F46E5',
      desc: 'ยอดรวม ส่งออก PDF',
      activeMatch: (t) => t === 'logs',
      onClick: () => { setAdminTab('logs'); setTxStatusFilter('all'); },
      label: 'สรุปการเงินและธุรกรรม',
      tileLines: ['สรุปการเงิน', 'และธุรกรรม'],
      icon: Database,
      section: 'การเงิน',
    },
    {
      id: 'bank',
      color: '#BE185D',
      desc: 'บัญชีที่ผู้เล่นโอนเข้า',
      activeMatch: (t) => t === 'bank',
      label: 'บัญชีรับเงิน',
      icon: Landmark,
      section: 'การตั้งค่า',
    },
  ];
  const homeNav = { id: 'home', label: 'หน้าหลัก', icon: LayoutGrid, section: null };
  const openNav = (item) => (item.onClick ? item.onClick() : setAdminTab(item.id));
  // One sidebar row: coloured icon, short name, and a count when there is one.
  // The step the round is on gets a small "ตอนนี้" tag.
  const sideNavButton = (item, isActive, onClick) => {
    const IconComp = item.icon;
    const isNow = item.step && item.step === flowCurrent;
    const hasBadge = item.badge !== null && item.badge !== undefined;
    return (
      <button
        key={item.id}
        onClick={onClick}
        aria-current={isActive ? 'page' : undefined}
        className={`w-full min-h-[36px] [@media(max-height:800px)]:min-h-[30px] flex items-center justify-between gap-2 pl-3 pr-2 border-l-[3px] text-left text-sm cursor-pointer ${
          isActive ? 'bg-[#1B2A47] border-[#38BDF8] text-white font-semibold' : 'border-transparent text-[#C6D0E0] hover:bg-[#131D33] hover:text-white'
        }`}
      >
        <span className="flex items-center gap-2.5 min-w-0">
          <IconComp size={20} className="shrink-0" style={{ color: isActive ? '#FFFFFF' : (item.color ? `color-mix(in srgb, ${item.color} 45%, white)` : '#C9CED6') }} />
          <span className="truncate">{item.label}</span>
        </span>
        {isNow ? (
          <span className="shrink-0 px-1.5 py-0.5 rounded bg-[#0369A1] text-white text-[11px] font-semibold">ตอนนี้</span>
        ) : hasBadge && (
          <span className={`text-[11px] font-mono tabular-nums shrink-0 ${
            item.attention ? 'px-1.5 py-0.5 rounded bg-[#FBBF24] text-[#0F172A] font-semibold' : 'text-[#94A3B8]'
          }`}>
            {item.badge}
          </span>
        )}
      </button>
    );
  };
  const activeNav = adminTab === 'home' ? homeNav : navItems.find((item) => item.activeMatch(adminTab));
  const isConnected = Boolean(window.isNodeJS || isGAS);
  const roundStateLabel = isRoundOpen
    ? (activeRoundObj?.quoteReleased ? 'เปิดราคาแล้ว' : 'รอราคาช่าง')
    : roundStatus === 'CLOSED' ? 'ปิดรับแทง' : roundStatus === 'IDLE' || !roundStatus ? 'ยังไม่เปิดรอบ' : roundStatus;
  const headerBtn = 'min-h-[40px] px-3.5 rounded-md border border-[#E2E8F0] bg-[#F1F5F9] text-[13px] font-semibold text-[#0F172A] hover:bg-[#E2E8F0] inline-flex items-center gap-1.5 cursor-pointer whitespace-nowrap shrink-0';
  const menuItem = 'w-full min-h-[44px] px-3 py-2 flex items-center gap-2.5 text-left text-[13px] font-medium text-[#0F172A] hover:bg-[#EEF2F7] cursor-pointer';
  const passwordExpiringSoon = passwordStatus?.daysUntilExpiry !== undefined && passwordStatus.daysUntilExpiry <= 7;

  const flowOnStepTab = stepOfTab(adminTab)?.n === flowStep.n;

  // Preset announcements for the free-text box. Keep the wording clear of
  // "NNN-NNN" and of the words the Worker treats as commands when an admin
  // sends them (ปิดรับดวล, เปิดรอบ, กติกา ...): those act on the round.
  const QUICK_MESSAGES = [
    { label: 'วิธีรับแผล (จับคู่)', text: '🎯 วิธีรับแผลจับคู่ดวล ทำได้ 2 วิธี\n1️⃣ กดปุ่มยอดบนการ์ดแผลที่ต้องการได้เลย 👆\n2️⃣ พิมพ์เลขออเดอร์ เว้นวรรค แล้วตามด้วยเครดิตที่จะดวล เช่น 1234 500\n💰 รับได้ขั้นต่ำ 100 เครดิต' },
    { label: 'บั้งไฟพร้อมแล้ว เชิญเปิดแผล', text: `🚀 บั้งไฟ ${rocketName || activeRoundObj?.name || 'รอบใหม่'} พร้อมแล้ว เปิดแผลเล่นได้เลยครับ 🔥` },
    { label: 'บั้งไฟกำลังขึ้นแท่นยิง', text: '📣 เตรียมพร้อม! บั้งไฟกำลังขึ้นติดตั้งบนแท่นยิง 🚀 โปรดเตรียมแต้มให้พร้อมสำหรับการท้าดวล 💪' },
    { label: 'พักเบรก 15 นาที', text: '☕ ประกาศจากสนาม: ขณะนี้อยู่ในช่วงพักเบรก 15 นาที ⏱️ จะเริ่มเปิดรับดวลรอบถัดไปเร็ว ๆ นี้ครับ' },
    { label: 'ฝนตก พักการยิงชั่วคราว', text: '🌧️ ประกาศจากสนาม: เนื่องจากสภาพอากาศมีฝนตก จึงขอพักการปล่อยบั้งไฟชั่วคราว ⏸️ เมื่อพร้อมจะแจ้งให้ทราบครับ' },
    { label: 'จบการแข่งขันประจำวัน', text: '🏁 สรุปผลการแข่งขันและการดวลประจำวันเสร็จสิ้นเรียบร้อย ขอบพระคุณสมาชิกทุกท่านที่ร่วมสนุกครับ 🙏' },
  ];

  // Shared console styles for redesigned pages.
  const ui = {
    panel: 'bg-white border border-[#DCE3EC] border-t-[3px] border-t-[var(--page)] rounded-lg',
    panelHead: 'flex flex-wrap items-center justify-between gap-3 px-4 py-3.5 border-b border-[#DCE3EC]',
    h2: 'm-0 text-base font-semibold text-[#0F172A]',
    sub: 'text-[13px] text-[#526077]',
    label: 'text-[13px] font-medium text-[#0F172A]',
    input: 'w-full min-h-[44px] px-3 rounded-md border border-[#C3CDDA] bg-white text-[15px] text-[#0F172A] outline-none focus:border-[#4F46E5] focus:ring-2 focus:ring-[#4F46E5]/20',
    primary: 'min-h-[44px] px-4 rounded-md border border-[#4F46E5] bg-[#4F46E5] hover:bg-[#4338CA] text-white text-sm font-semibold inline-flex items-center justify-center gap-2 cursor-pointer disabled:opacity-50',
    secondary: 'min-h-[36px] px-3 rounded-md border border-[#C3CDDA] bg-white hover:bg-[#EEF2F7] text-[13px] font-medium text-[#0F172A] inline-flex items-center gap-1.5 cursor-pointer',
    th: 'py-2.5 px-3 text-[12px] font-medium text-[#526077] whitespace-nowrap',
    td: 'py-3 px-3 text-sm text-[#0F172A] whitespace-nowrap',
    chip: 'inline-flex items-center px-2 py-0.5 rounded text-[12px] font-semibold',
  };
  // The deposit account form can be saved: listed bank, right number of digits, a name.
  const depositReady = Boolean(bankOf(paymentBank.bankName)?.autoSlip && !accountProblem(paymentBank.bankName, paymentBank.accountNumber) && paymentBank.accountName.trim());

  // Home page: slips waiting for a check, and the five newest money entries.
  const escalatedSlips = transactions.filter(t => t.status === 'escalated').length;
  const latestMoney = [...transactions].sort((a, b) => txTime(b) - txTime(a)).slice(0, 5);
  const MONEY_STATUS = {
    success: { label: 'สำเร็จ', cls: 'text-[#6EE7B7]' },
    escalated: { label: 'รอตรวจ', cls: 'text-[#FCD34D]' },
    pending: { label: 'รอดำเนินการ', cls: 'text-[#FCD34D]' },
    sending: { label: 'กำลังโอน', cls: 'text-[#FCD34D]' },
    rejected: { label: 'ไม่ผ่าน', cls: 'text-[#FCA5A5]' },
  };
  const moneyText = (t, out) => {
    // A slip not credited yet has no scanned amount: show what was asked for.
    const n = Number((t.status === 'success' ? t.actualAmount : t.actualAmount || t.requestedAmount) ?? t.amount);
    if (!Number.isFinite(n)) return '-';
    return `${out && n > 0 ? '−' : ''}${n.toLocaleString()}`;
  };
  const STATUS_CHIP = {
    pending_match: { label: 'รอคู่', cls: 'bg-[#F1F5F9] text-[#334155]' },
    matched: { label: 'ต่อติด รอผล', cls: 'bg-[#E8EAFE] text-[#4F46E5]' },
    pending_cancel: { label: 'รอยกเลิก', cls: 'bg-[#FFF7E6] text-[#92400E]' },
    cancelled: { label: 'ยกเลิกแล้ว', cls: 'bg-[#EEF2F7] text-[#64748B]' },
    resolved: { label: 'ตัดสินแล้ว', cls: 'bg-[#E6F8F0] text-[#047857]' },
  };

  return (
    <div className="console-shell min-h-screen bg-[#F1F5F9] lg:pl-[250px] flex flex-col" style={{ '--page': activeNav?.color || '#0284C7' }}>
      {dialog}
      {/* Toast Manager */}
      <div className="fixed top-4 right-4 z-[999999] flex flex-col gap-2 max-w-sm w-80 pointer-events-none">
        {toasts.map(t => (
          <div 
            key={t.id} 
            onClick={() => removeToast(t.id)}
            role="alert"
            title="คลิกเพื่อปิด"
            className={`pointer-events-auto cursor-pointer select-none px-4 py-2.5 rounded-xl text-xs font-semibold flex items-center gap-2.5 shadow-lg border transition-all duration-200 hover:opacity-80 active:scale-95 ${
              t.type === 'success' ? 'bg-emerald-50 border-emerald-200 text-emerald-800' :
              t.type === 'danger' || t.type === 'error' ? 'bg-rose-50 border-rose-200 text-rose-800' :
              t.type === 'warning' ? 'bg-amber-50 border-amber-200 text-amber-800' :
              'bg-sky-50 border-sky-200 text-sky-800'
            }`}
          >
            <span className="shrink-0">
              {t.type === 'success' && <CheckCircle size={15} />}
              {(t.type === 'danger' || t.type === 'error') && <XCircle size={15} />}
              {t.type === 'warning' && <AlertTriangle size={15} />}
              {t.type === 'info' && <Info size={15} />}
            </span>
            <span className="leading-snug flex-1">{t.msg}</span>
          </div>
        ))}
      </div>

      {/* ═══ LEFT SIDEBAR NAVIGATION (fixed on desktop) ═══ */}
      <aside className="hidden lg:flex lg:fixed lg:inset-y-0 lg:left-0 lg:w-[250px] lg:z-40 flex-col select-none bg-[#0B1120] text-[#C6D0E0]">
        <div className="px-4 pt-4 pb-3 flex flex-col gap-2.5 border-b border-[#1E293B]">
          <button onClick={() => setAdminTab('home')} className="flex items-center gap-2.5 text-left text-white cursor-pointer">
            <Rocket size={26} strokeWidth={1.8} className="shrink-0 text-[#38BDF8]" />
            <span className="text-[18px] font-bold leading-normal whitespace-nowrap">Bangfai Commander</span>
          </button>
          <div className="px-2.5 py-1 border border-[#1D4E72] bg-[#0F2338] flex items-center justify-between gap-2 text-[12px]">
            <span className="font-semibold text-[#38BDF8] whitespace-nowrap">{adminRoleLabel(adminRole, usernameInput)}</span>
            <span className="text-[#94A3B8] truncate">
              {activeGroupId ? `LINE #${activeGroupId.slice(-6)}` : 'ยังไม่เชื่อม LINE'}
            </span>
          </div>
        </div>

        <nav aria-label="เมนูแอดมิน" className="flex-1 min-h-0 px-2.5 py-2.5 [@media(max-height:800px)]:py-1.5 flex flex-col gap-2 [@media(max-height:800px)]:gap-0.5 overflow-y-auto">
          {sideNavButton(homeNav, adminTab === 'home', () => setAdminTab('home'))}
          {NAV_GROUPS.map(group => (
            <div key={group} className="flex flex-col gap-px">
              <div className="px-3 pb-1 text-[12px] font-semibold text-[#8593A8]">{group}</div>
              {navItems
                .filter(item => item.section === group)
                .map(item => (
                  sideNavButton(item, item.activeMatch(adminTab), () => openNav(item))
                ))}
            </div>
          ))}
        </nav>

        <div className="px-3.5 py-3 border-t border-[#1E293B] flex flex-col gap-2">
          <button onClick={() => setAdminTab(flowStep.tab)} title={flowStep.hint} className="min-h-[42px] px-3 bg-[#0369A1] hover:bg-[#075985] text-white text-sm font-semibold cursor-pointer">
            {flowStep.action} →
          </button>
          <button onClick={handleClosePortal} title="ปิดรอบปัจจุบันและเปิดรอบใหม่ โดยไม่ลบข้อมูลผู้เล่นหรือประวัติธุรกรรม" className="min-h-[42px] px-3 bg-[#C81E1E] hover:bg-[#A31616] text-white text-sm font-semibold cursor-pointer">
            ปิดรอบ
          </button>
        </div>
      </aside>

      {/* Main Content Wrapper */}
      <div className="w-full min-w-0 flex-1">
        {/* Page header */}
        <header className="w-full bg-white border-b border-[#DCE3EC] px-3.5 sm:px-6 py-3 flex flex-wrap items-center justify-between gap-3">
          <div className="min-w-0 flex items-center gap-3">
            {adminTab !== 'home' && (
              <button
                onClick={() => setAdminTab('home')}
                title="กลับหน้าหลัก (กด 0)"
                aria-label="กลับหน้าหลัก"
                className="w-10 h-10 shrink-0 rounded-md border border-[#C3CDDA] bg-white hover:bg-[#EEF2F7] inline-flex items-center justify-center cursor-pointer"
              >
                <LayoutGrid size={18} className="text-[#334155]" />
              </button>
            )}
            {activeNav?.color && <activeNav.icon size={30} strokeWidth={1.7} className="shrink-0" style={{ color: activeNav.color }} />}
            <div className="min-w-0">
              <h1 className="m-0 text-[22px] font-bold leading-normal text-[#0F172A] truncate">{activeNav?.label || 'หน้าหลัก'}</h1>
              {/* The round, on every page */}
              <div className="flex flex-wrap items-center gap-1.5 text-[12px] font-semibold">
                <span className="px-2 py-0.5 bg-[#EEF2FF] text-[#4338CA]">{activeRoundObj?.name || rocketName || 'ยังไม่ได้ตั้งชื่อบั้งไฟ'}</span>
                <span className={`px-2 py-0.5 ${isRoundOpen ? (activeRoundObj?.quoteReleased ? 'bg-[#E6F8F0] text-[#047857]' : 'bg-[#FFF7E6] text-[#92400E]') : 'bg-[#FEF0F0] text-[#C81E1E]'}`}>{roundStateLabel}</span>
                {inFlightRounds.length > 0 && (
                  <button onClick={() => setAdminTab('settle')} className="px-2 py-0.5 bg-[#FFF7E6] text-[#92400E] hover:underline cursor-pointer">
                    บนฟ้า {inFlightRounds.length} ลำ รอผลเวลา
                  </button>
                )}
              </div>
            </div>
            {!isConnected && (
              <span className="px-2 py-0.5 rounded text-[12px] font-semibold bg-[#E8EDF3] text-[#334155] whitespace-nowrap">โหมดทดลอง</span>
            )}
          </div>
          <div className="flex items-center gap-2 flex-wrap">
            <button onClick={forceSyncFreshData} className={headerBtn} title="ดึงข้อมูลล่าสุดจากฐานข้อมูลและล้างแคชในเบราว์เซอร์">
              <RefreshCw size={14} className="text-[#526077]" />
              <span>ซิงค์ข้อมูล</span>
            </button>
            <button onClick={handleClosePortal} className={`${headerBtn} lg:hidden`} title="ปิดรอบปัจจุบันและเปิดรอบใหม่ โดยไม่ลบข้อมูลผู้เล่นหรือประวัติธุรกรรม">
              <RotateCcw size={14} className="text-[#526077]" />
              <span>ปิดรอบ</span>
            </button>
            <div className="relative shrink-0">
              <button
                onClick={() => setAccountMenuOpen(o => !o)}
                aria-haspopup="menu"
                aria-expanded={accountMenuOpen}
                className={`${headerBtn} ${passwordExpiringSoon ? 'border-[#F3CB82] text-[#92400E]' : ''}`}
              >
                <KeyRound size={14} className="text-[#526077]" />
                <span>บัญชีและระบบ</span>
                {passwordExpiringSoon && (
                  <span className="px-1.5 py-0.5 rounded bg-[#FFF7E6] text-[#92400E] text-[11px] font-semibold">
                    รหัสผ่านเหลือ {passwordStatus.daysUntilExpiry} วัน
                  </span>
                )}
                <ChevronDown size={14} className="text-[#526077]" />
              </button>
              {accountMenuOpen && (
                <>
                  <div className="fixed inset-0 z-40" onClick={() => setAccountMenuOpen(false)} />
                  <div role="menu" className="absolute right-0 z-50 mt-1.5 w-64 py-1 rounded-md border border-[#C3CDDA] bg-white shadow-lg">
                    <div className="px-3 py-2 text-[12px] text-[#526077] border-b border-[#E8EDF3]">
                      เข้าใช้งานเป็น {adminRoleLabel(adminRole, usernameInput)}
                    </div>
                    <button
                      role="menuitem"
                      onClick={() => { setAccountMenuOpen(false); refreshPasswordStatus(); setShowPasswordChange(true); }}
                      className={menuItem}
                    >
                      <KeyRound size={15} className="text-[#526077] shrink-0" />
                      <span className="flex flex-col">
                        <span>เปลี่ยนรหัสผ่าน</span>
                        {passwordStatus?.daysUntilExpiry !== undefined && (
                          <span className={`text-[12px] ${passwordExpiringSoon ? 'text-[#92400E]' : 'text-[#64748B]'}`}>หมดอายุใน {passwordStatus.daysUntilExpiry} วัน</span>
                        )}
                      </span>
                    </button>
                    <button
                      role="menuitem"
                      onClick={() => { setAccountMenuOpen(false); refreshPasswordStatus(); setShowRecoveryCodes(true); }}
                      className={menuItem}
                    >
                      <ShieldCheck size={15} className="text-[#526077] shrink-0" />
                      <span className="flex flex-col">
                        <span>Recovery Codes</span>
                        <span className="text-[12px] text-[#64748B]">คงเหลือ {passwordStatus?.recoveryCodesRemaining ?? '-'} ชุด</span>
                      </span>
                    </button>
                    {adminRole === 'superadmin' && (
                      <button
                        role="menuitem"
                        onClick={() => { setAccountMenuOpen(false); resetConsoleState(); }}
                        className={`${menuItem} text-[#C81E1E] border-t border-[#E8EDF3]`}
                      >
                        <RotateCcw size={15} className="shrink-0" />
                        <span className="flex flex-col">
                          <span>ล้างข้อมูลระบบ</span>
                          <span className="text-[12px] text-[#64748B]">เฉพาะ Super Admin · ต้องใส่ PIN</span>
                        </span>
                      </button>
                    )}
                    <button
                      role="menuitem"
                      onClick={() => { setAccountMenuOpen(false); handleAdminLogout(); }}
                      className={`${menuItem} border-t border-[#E8EDF3]`}
                    >
                      <LogOut size={15} className="text-[#526077] shrink-0" />
                      <span>ออกจากระบบ</span>
                    </button>
                  </div>
                </>
              )}
            </div>
          </div>
        </header>

        {/* Mobile / tablet navigation (< lg): one swipeable row of icons */}
        {adminTab !== 'home' && <nav aria-label="เมนูแอดมิน" className="lg:hidden px-3.5 sm:px-6 pt-3 flex gap-1.5 overflow-x-auto pb-1">
          {[homeNav, ...navItems].map(item => {
            const IconComp = item.icon;
            const isActive = item.id === 'home' ? adminTab === 'home' : item.activeMatch(adminTab);
            const hasBadge = item.attention && item.badge !== null && item.badge !== undefined;
            return (
              <button
                key={item.id}
                onClick={() => (item.id === 'home' ? setAdminTab('home') : openNav(item))}
                aria-current={isActive ? 'page' : undefined}
                className={`relative shrink-0 min-h-[40px] px-3 rounded-full border flex items-center gap-1.5 text-[13px] whitespace-nowrap cursor-pointer ${
                  isActive ? 'bg-[#0F172A] border-[#0F172A] text-white font-semibold' : 'bg-white border-[#DCE3EC] text-[#0F172A]'
                }`}
              >
                <IconComp size={15} style={isActive ? undefined : { color: item.color || '#334155' }} />
                <span>{item.label}</span>
                {hasBadge && <span className="px-1.5 rounded-full bg-[#F0C46A] text-[#0F172A] text-[11px] font-semibold">{item.badge}</span>}
              </button>
            );
          })}
        </nav>}

        {/* Main Sandbox Grid (Standardized to corporate light 100% width column) */}
        <main className="w-full max-w-[1320px] p-3.5 sm:p-6 space-y-4">
          {storageWarning && (
            <p role="alert" className="rounded-lg border border-[#F5B5B5] bg-[#FEF0F0] px-4 py-2.5 text-sm font-medium text-[#C81E1E]">{storageWarning}</p>
          )}

          {/* Round steps: one row on the round pages */}
          {activeNav?.section === 'รอบแข่ง' && (
            <section aria-label="ขั้นตอนของรอบนี้" className="bg-white border border-[#DCE3EC] rounded-lg flex items-stretch overflow-hidden">
              <ol className="m-0 p-0 list-none flex-1 grid grid-cols-4 divide-x divide-[#E8EDF3]">
                {FLOW_STEPS.map((st) => {
                  const isCurrent = st.n === flowCurrent;
                  const isHere = stepOfTab(adminTab)?.n === st.n;
                  return (
                    <li key={st.n} className="min-w-0">
                      <button
                        onClick={() => setAdminTab(st.tab)}
                        title={isCurrent ? st.hint : undefined}
                        aria-current={isHere ? 'page' : isCurrent ? 'step' : undefined}
                        className={`w-full h-full min-h-[48px] px-2 sm:px-3 flex items-center justify-center sm:justify-start gap-2 cursor-pointer border-b-[3px] ${
                          isHere ? 'border-[#4F46E5] bg-white' : 'border-transparent'
                        } ${isCurrent ? 'bg-[#EEF2FF]' : isHere ? '' : 'bg-[#F8FAFC] hover:bg-white'}`}
                      >
                        <StepDot n={st.n} />
                        <span className={`hidden sm:inline text-[13px] leading-normal truncate ${
                          isHere || isCurrent ? 'font-semibold text-[#0F172A]' : 'text-[#526077]'
                        }`}>
                          {st.label}
                        </span>
                      </button>
                    </li>
                  );
                })}
              </ol>
              {!flowOnStepTab && (
                <button onClick={() => setAdminTab(flowStep.tab)} title={flowStep.hint} className="px-4 border-l border-[#DCE3EC] bg-[#4F46E5] hover:bg-[#4338CA] text-white text-[13px] font-semibold whitespace-nowrap cursor-pointer">
                  {flowStep.action} →
                </button>
              )}
            </section>
          )}

          {/* ═══ HOME: one tile per function ═══ */}
          {adminTab === 'home' && (
            <div className="space-y-4">
              <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
                <section aria-label="รอบปัจจุบัน" className="bg-white border border-[#DCE3EC] border-t-[3px] border-t-[#0284C7] p-4 flex flex-col gap-3">
                  <h2 className="m-0 text-[13px] font-semibold text-[#526077]">รอบปัจจุบัน</h2>
                  <div className="flex flex-wrap items-end justify-between gap-3">
                    <div className="min-w-0">
                      <div className="text-xl font-bold leading-normal text-[#0F172A] truncate">
                        {activeRoundObj?.name || rocketName || 'ยังไม่ได้ตั้งชื่อบั้งไฟ'}
                      </div>
                      <div className="text-sm text-[#526077]">
                        {isRoundOpen && activeRoundObj?.quoteReleased
                          ? <>ราคาช่าง <span className="font-mono font-semibold text-[#0F172A]">{activeRoundObj.targetMin}–{activeRoundObj.targetMax}</span> วินาที</>
                          : roundStateLabel}
                      </div>
                    </div>
                    <button onClick={() => setAdminTab(flowStep.tab)} title={flowStep.hint} className={ui.primary}>
                      {flowStep.action} →
                    </button>
                  </div>
                </section>

                <section aria-label="ตัวเลขสรุป" className="bg-white border border-[#DCE3EC] border-t-[3px] border-t-[#059669] p-4 flex flex-col gap-3">
                  <h2 className="m-0 text-[13px] font-semibold text-[#526077]">ภาพรวม</h2>
                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                    {[
                      { label: 'ต่อติด รอผล', value: bets.filter(b => b.status === 'matched').length, cls: 'bg-[#EFF8FF] border-[#B9DFF7] text-[#0369A1]' },
                      { label: 'รอคู่', value: bets.filter(b => b.status === 'pending_match').length, cls: 'bg-[#F5F1FF] border-[#DACFFB] text-[#6D28D9]' },
                      { label: 'ผู้เล่น', value: players.length, cls: 'bg-[#E6F8F0] border-[#A3E3C6] text-[#047857]' },
                      { label: 'สลิปรอตรวจ', value: escalatedSlips, cls: escalatedSlips > 0 ? 'bg-[#FEF0F0] border-[#F5B5B5] text-[#C81E1E]' : 'bg-[#F8FAFC] border-[#DCE3EC] text-[#526077]' },
                    ].map(m => (
                      <div key={m.label} className={`min-h-[72px] px-2 py-2 border flex flex-col items-center justify-center ${m.cls}`}>
                        <span className="text-2xl font-bold leading-tight tabular-nums">{m.value.toLocaleString()}</span>
                        <span className="text-[13px] text-[#334155] whitespace-nowrap">{m.label}</span>
                      </div>
                    ))}
                  </div>
                </section>
              </div>

              {/* The four round steps as large buttons. Each opens its page; none acts on the round. */}
              <section aria-label="ขั้นตอนของรอบ" className="bg-white border border-[#DCE3EC] p-4 flex flex-col gap-3">
                <h2 className="m-0 text-[13px] font-semibold text-[#526077]">ขั้นตอนของรอบ</h2>
                <div className="grid grid-cols-2 lg:grid-cols-4 gap-2.5">
                  {navItems.filter(item => item.step).map(item => {
                    const IconComp = item.icon;
                    const isNow = item.step === flowCurrent;
                    return (
                      <button
                        key={item.id}
                        onClick={() => openNav(item)}
                        style={{ backgroundColor: item.color }}
                        className={`relative min-h-[112px] px-3 pt-7 pb-3 text-white flex flex-col items-center justify-center gap-0.5 text-center cursor-pointer hover:brightness-110 ${isNow ? 'outline-[3px] outline-offset-2 outline-[#FBBF24]' : ''}`}
                      >
                        <span className="absolute top-2 left-2.5 text-[13px] font-mono font-semibold">{item.step}</span>
                        {isNow ? (
                          <span className="absolute top-2 right-2 px-1.5 py-0.5 bg-[#FBBF24] text-[#0F172A] text-[12px] font-semibold">ตอนนี้</span>
                        ) : item.attention && (
                          <span className="absolute top-2 right-2 px-1.5 py-0.5 bg-white text-[#0F172A] text-[12px] font-semibold">บนฟ้า {inFlightRounds.length}</span>
                        )}
                        <IconComp size={28} strokeWidth={1.7} />
                        <span className="text-[16px] font-bold leading-normal">{item.label}</span>
                        <span className="text-[13px] leading-snug">{item.desc}</span>
                      </button>
                    );
                  })}
                </div>
              </section>

              <section aria-label="เมนูอื่น" className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-7 gap-2.5">
                {navItems.filter(item => !item.step).map(item => {
                  const IconComp = item.icon;
                  const key = shortcutOf(item.id);
                  const showCount = item.badge !== null && item.badge !== undefined && item.badge !== 0;
                  return (
                    <button
                      key={item.id}
                      onClick={() => openNav(item)}
                      style={{ borderTopColor: item.color }}
                      className="relative min-h-[128px] px-2 pt-7 pb-3 border border-[#DCE3EC] border-t-[3px] bg-white hover:bg-[#F8FAFC] flex flex-col items-center justify-center gap-1.5 text-center cursor-pointer"
                    >
                      {key && (
                        <kbd className="hidden lg:inline absolute top-2 left-2.5 text-[13px] font-mono text-[#526077]">{key}</kbd>
                      )}
                      {showCount && (
                        <span className={`absolute top-2 right-2 min-w-[24px] px-1.5 py-0.5 text-[12px] font-semibold tabular-nums ${
                          item.attention ? 'bg-[#FBBF24] text-[#0F172A]' : 'bg-[#F1F5F9] text-[#334155]'
                        }`}>
                          {item.badge}
                        </span>
                      )}
                      <IconComp size={36} strokeWidth={1.6} style={{ color: item.color }} />
                      <span className="text-[15px] font-semibold leading-snug text-[#0F172A]">
                        {/* Thai has no spaces between words: wrap a long name only
                            between phrases, never inside one. */}
                        {(item.tileLines || item.label.split(' ')).map((part, i) => (
                          <Fragment key={i}>{i > 0 && (item.tileLines ? <wbr /> : ' ')}<span className="whitespace-nowrap">{part}</span></Fragment>
                        ))}
                      </span>
                    </button>
                  );
                })}
              </section>

              {/* Latest money entries */}
              <section aria-label="รายการเงินล่าสุด" className="bg-[#0B1120] text-[#C6D0E0]">
                <div className="px-4 py-2.5 bg-[#111A2E] flex flex-wrap items-center justify-between gap-2">
                  <h2 className="m-0 text-[14px] font-semibold text-white">รายการเงินล่าสุด</h2>
                  <button onClick={() => openNav(navItems.find(item => item.id === 'logs'))} className="min-h-[32px] px-3 bg-[#26344D] hover:bg-[#334461] text-white text-[13px] font-semibold cursor-pointer">
                    ดูทั้งหมด
                  </button>
                </div>
                {latestMoney.length === 0 ? (
                  <p className="m-0 px-4 py-4 text-[13px]">ยังไม่มีรายการ</p>
                ) : (
                  <ul className="m-0 px-4 py-2 list-none">
                    {latestMoney.map(t => {
                      const out = isWithdrawalTx(t);
                      const st = MONEY_STATUS[t.status];
                      return (
                        <li key={t.id} className="py-1 grid grid-cols-[1fr_auto] sm:grid-cols-[170px_1fr_110px_90px] items-center gap-x-3 text-[13px]">
                          <span className="hidden sm:block text-[#94A3B8] tabular-nums whitespace-nowrap">{txStamp(t)}</span>
                          <span className="truncate text-white">{t.playerName || t.playerId || t.id}</span>
                          <span className={`text-right font-semibold tabular-nums whitespace-nowrap ${t.status !== 'success' ? 'text-[#C6D0E0]' : out ? 'text-[#FCA5A5]' : 'text-[#6EE7B7]'}`}>{moneyText(t, out)}</span>
                          <span className={`hidden sm:block text-right ${st?.cls || ''}`}>{st?.label || t.status}</span>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </section>
              <p className="hidden lg:block m-0 text-[13px] text-[#526077]">กดเลข 0–9 บนคีย์บอร์ดเพื่อไปหน้านั้นทันที (0 = หน้าหลัก)</p>
            </div>
          )}
          {/* Tab panels contents container */}
          <div className="w-full space-y-6">

          {/* ═══ NEW TAB: CONCURRENT ROCKET B LAUNCHER & IN-FLIGHT ROCKET A QUEUE ═══ */}
          {adminTab === 'next_rocket' && (
            <div className="bg-white border border-[#DCE3EC] border-t-[3px] border-t-[var(--page)] rounded-lg p-4 space-y-5">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 border-b border-[#DCE3EC] pb-3">
                <div>
                  <h3 className="text-base font-semibold text-[#0F172A] flex items-center gap-2 font-heading">
                    <Rocket size={18} className="text-[#92400E]" />
                    เปิดบั้งไฟ
                  </h3>
                  <p className="text-xs text-[#526077] font-sans mt-0.5">
                    เปิดลำใหม่ได้ทุกเมื่อ ถ้าลำเดิมยังบินอยู่ คู่ดวลของลำนั้นย้ายไปรอผลในคิว ลำใหม่รับออเดอร์ได้ทันที เลขออเดอร์และราคาไม่ปนกัน
                  </p>
                </div>
              </div>

              {/* Current Active Rocket Status vs In-Flight Overview */}
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                <div className="p-4 rounded-lg bg-[#F8FAFC] border border-[#DCE3EC] space-y-2">
                  <div className="flex items-center justify-between">
                    <span className="text-[12px] font-semibold text-[#526077]">
                      ลำที่รับออเดอร์อยู่
                    </span>
                    <span
                      className={`px-2 py-0.5 rounded-full text-[12px] font-semibold ${
                        isRoundOpen
                          ? 'bg-[#CFF3E2] text-[#047857] border border-[#A3E3C6]'
                          : 'bg-[#FDDADA] text-[#A31616] border border-[#F5B5B5]'
                      }`}
                    >
                      {isRoundOpen
                        ? activeRoundObj?.quoteReleased
                          ? 'เปิดรับดวล (มีราคาช่างแล้ว)'
                          : 'เปิดรับแผลล่วงหน้า (รอราคาช่าง)'
                        : 'ปิดรับดวล (บั้งไฟออกแล้ว)'}
                    </span>
                  </div>
                  <div className="text-base font-semibold text-[#0F172A] font-heading">
                    {activeRoundObj?.name || rocketName || 'ยังไม่ได้กำหนดชื่อบั้งไฟ'}
                  </div>
                  <div className="flex flex-wrap gap-3 text-xs text-[#334155] font-sans pt-1">
                    <span>
                      ช่วงราคาช่าง:{' '}
                      <strong className="font-mono text-[#0F172A]">
                        {activeRoundObj?.quoteReleased
                          ? `${activeRoundObj.targetMin}-${activeRoundObj.targetMax}s`
                          : 'ยังไม่ปล่อยราคา'}
                      </strong>
                    </span>
                    <span>•</span>
                    <span>
                      คู่ดวลติดแล้ว:{' '}
                      <strong className="font-mono text-[#4F46E5]">
                        {bets.filter(b => b.status === 'matched').length} คู่
                      </strong>
                    </span>
                    <span>•</span>
                    <span>
                      รอคู่ดวล:{' '}
                      <strong className="font-mono text-[#92400E]">
                        {bets.filter(b => b.status === 'pending_match' || b.status === 'pending_hold').length} แผล
                      </strong>
                    </span>
                  </div>
                </div>

                <div className="p-4 rounded-lg bg-[#FFF7E6] border border-[#F3CB82] space-y-2">
                  <div className="flex items-center justify-between">
                    <span className="text-[12px] font-semibold text-[#92400E]">
                      ลำที่บินอยู่ รอผล
                    </span>
                    <span className="px-2 py-0.5 rounded-full text-[12px] font-semibold bg-[#FDE9C0] text-[#92400E]">
                      {inFlightRounds.length} ลำรอตัดสินผล
                    </span>
                  </div>
                  <p className="text-xs text-[#92400E] leading-relaxed">
                    เมื่อเปิดลำใหม่ คู่ดวลของลำเดิมจะย้ายมารอผลที่นี่อัตโนมัติ
                  </p>
                </div>
              </div>

              {/* STEP 1: OPEN ROCKET B FORM */}
              <div className="p-4 sm:p-5 rounded-lg bg-[#F8FAFC] via-white border border-[#C9CDFB] space-y-4">
                <div className="flex items-center justify-between flex-wrap gap-2 border-b border-[#C9CDFB] pb-2.5">
                  <div className="flex items-center gap-2">
                    <span className="w-6 h-6 rounded-lg bg-[#4F46E5] text-white font-semibold text-xs flex items-center justify-center">
                      1
                    </span>
                    <h4 className="text-sm font-semibold text-[#0F172A] font-heading">
                      เปิดลำถัดไป
                    </h4>
                  </div>
                  <span className="text-[12px] font-bold text-[#4F46E5]">
                    ลำปัจจุบันจะย้ายไปรอผลในคิว ถ้ามีคู่ที่ต่อติดอยู่
                  </span>
                </div>

                <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                  <div>
                    <label className="text-xs font-bold text-[#334155] block mb-1">
                      ชื่อบั้งไฟลำถัดไป
                    </label>
                    <input
                      type="text"
                      value={nextRocketName}
                      onChange={e => setNextRocketName(e.target.value)}
                      placeholder="เช่น เทพพนม 2 / สิงห์อีสาน (ลูกที่ 2)"
                      className="w-full px-3.5 py-2.5 bg-white border border-[#C3CDDA] rounded-lg text-sm font-bold text-[#0F172A] focus:outline-none focus:ring-2 focus:ring-[#4F46E5]/30"
                    />
                  </div>

                  <div>
                    <label className="text-xs font-bold text-[#334155] block mb-1">
                      วิธีเปิดรับออเดอร์
                    </label>
                    <div className="grid grid-cols-2 gap-2">
                      <button
                        type="button"
                        onClick={() => setNextRocketMode('pre_quote')}
                        className={`py-2.5 px-3 rounded-lg text-xs font-bold border text-left transition-all cursor-pointer ${
                          nextRocketMode === 'pre_quote'
                            ? 'bg-[#4F46E5] text-white border-[#C9CDFB]'
                            : 'bg-white text-[#334155] border-[#DCE3EC] hover:bg-[#F8FAFC]'
                        }`}
                      >
                        <div className="font-semibold">เปิดรับแผลล่วงหน้า</div>
                        <div className={`text-[12px] mt-0.5 ${nextRocketMode === 'pre_quote' ? 'text-sky-100' : 'text-[#64748B]'}`}>
                          เชิญเปิดแผลก่อน (ออกราคาช่างทีหลัง)
                        </div>
                      </button>

                      <button
                        type="button"
                        onClick={() => setNextRocketMode('quote')}
                        className={`py-2.5 px-3 rounded-lg text-xs font-bold border text-left transition-all cursor-pointer ${
                          nextRocketMode === 'quote'
                            ? 'bg-[#047857] text-white border-[#A3E3C6]'
                            : 'bg-white text-[#334155] border-[#DCE3EC] hover:bg-[#F8FAFC]'
                        }`}
                      >
                        <div className="font-semibold">ออกราคาช่างทันที</div>
                        <div className={`text-[12px] mt-0.5 ${nextRocketMode === 'quote' ? 'text-emerald-50' : 'text-[#64748B]'}`}>
                          กำหนดช่วงราคาแล้วเปิดดวลเลย
                        </div>
                      </button>
                    </div>
                  </div>
                </div>

                {nextRocketMode === 'quote' && (
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 p-3.5 bg-[#E6F8F0] border border-[#A3E3C6] rounded-lg">
                    <div>
                      <label className="text-[12px] font-bold text-[#047857] block mb-1">
                        ราคาต่ำสุด (วินาที)
                      </label>
                      <input
                        type="number"
                        value={nextRocketMin}
                        onChange={e => setNextRocketMin(e.target.value)}
                        placeholder="เช่น 330"
                        className="w-full px-3 py-2 bg-white border border-[#A3E3C6] rounded-lg text-sm font-mono font-semibold text-[#0F172A]"
                      />
                    </div>
                    <div>
                      <label className="text-[12px] font-bold text-[#047857] block mb-1">
                        ราคาสูงสุด (วินาที)
                      </label>
                      <input
                        type="number"
                        value={nextRocketMax}
                        onChange={e => setNextRocketMax(e.target.value)}
                        placeholder="เช่น 360"
                        className="w-full px-3 py-2 bg-white border border-[#A3E3C6] rounded-lg text-sm font-mono font-semibold text-[#0F172A]"
                      />
                    </div>
                    <div className="flex items-end">
                      <label className="flex items-center gap-2 cursor-pointer p-2.5 bg-white border border-[#A3E3C6] rounded-lg w-full">
                        <input
                          type="checkbox"
                          checked={nextRocketChotoy}
                          onChange={e => setNextRocketChotoy(e.target.checked)}
                          className="w-4 h-4 accent-[#4F46E5] rounded"
                        />
                        <span className="text-xs font-bold text-[#047857]">
                          โหมดช่อทอย (10 : 8)
                        </span>
                      </label>
                    </div>
                  </div>
                )}

                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pt-1">
                  <label className="flex items-center gap-2 text-xs font-bold text-[#334155] cursor-pointer">
                    <input
                      type="checkbox"
                      checked={nextRocketBroadcast}
                      onChange={e => setNextRocketBroadcast(e.target.checked)}
                      className="w-4 h-4 accent-[#4F46E5] rounded"
                    />
                    <span>
                      ประกาศเข้ากลุ่ม LINE
                    </span>
                  </label>

                  {nextRocketBroadcast && (
                    <div className="w-full sm:max-w-64">{groupSelector('next-target', 'กลุ่มรับประกาศเปิดลำถัดไป')}</div>
                  )}
                  <button
                    onClick={handleOpenNextRocket}
                    disabled={isOpeningNextRocket || (nextRocketBroadcast && !broadcastTargetGroup)}
                    className="py-3 px-6 bg-[#4F46E5] hover:bg-[#4F46E5] disabled:opacity-50 text-white font-semibold text-xs sm:text-sm rounded-lg transition-all flex items-center justify-center gap-2 cursor-pointer"
                  >
                    <Rocket size={16} />
                    <span>
                      {isOpeningNextRocket
                        ? 'กำลังสลับรอบและเปิดบั้งไฟถัดไป...'
                        : `เปิดลำถัดไป${nextRocketName ? ` · ${nextRocketName}` : ''}`}
                    </span>
                  </button>
                </div>
              </div>

              {/* STEP 2: IN-FLIGHT ROCKETS QUEUE (AWAITING FLIGHT RESULT SETTLEMENT) */}
              <div className="space-y-3">
                <div className="flex items-center justify-between border-b border-[#DCE3EC] pb-2">
                  <div className="flex items-center gap-2">
                    <span className="w-6 h-6 rounded-lg bg-[#B45309] text-white font-semibold text-xs flex items-center justify-center">
                      2
                    </span>
                    <h4 className="text-sm font-semibold text-[#0F172A] font-heading">
                      คิวบั้งไฟที่บินอยู่ รอป้อนผลเวลา
                    </h4>
                  </div>
                  <span className="text-[12px] font-bold text-[#526077]">
                    ตัดสินผลแยกเฉพาะลำ โดยไม่รบกวนออเดอร์ของบั้งไฟลูกใหม่
                  </span>
                </div>

                {inFlightRounds.length === 0 ? (
                  <div className="p-8 rounded-lg bg-[#F8FAFC] border border-dashed border-[#C3CDDA] text-center space-y-1.5">
                                        <div className="text-xs font-bold text-[#334155]">
                      ยังไม่มีบั้งไฟที่บินอยู่
                    </div>
                    <p className="text-[12px] text-[#526077] max-w-md mx-auto">
                      เมื่อเปิดลำถัดไป คู่ดวลของลำเดิมจะมารอป้อนผลเวลาที่นี่
                    </p>
                  </div>
                ) : (
                  <div className="space-y-3">
                    {inFlightRounds.map((flt, idx) => {
                      const inputTime = inFlightTimes[flt.roundId] || '';
                      const isSettlingThis = settlingInFlightId === flt.roundId;
                      return (
                        <div
                          key={flt.roundId}
                          className="p-4 rounded-lg bg-[#FFF7E6] border-2 border-[#F3CB82] space-y-3"
                        >
                          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 border-b border-[#F3CB82] pb-2.5">
                            <div className="flex items-center gap-2.5">
                              <span className="px-2.5 py-1 rounded-lg bg-[#B45309] text-white font-semibold text-xs font-mono">
                                ลำที่ #{idx + 1} บนฟ้า
                              </span>
                              <div>
                                <div className="text-sm font-semibold text-[#0F172A] font-heading flex items-center gap-2">
                                  <span>{flt.name}</span>
                                  {flt.isChotoy && (
                                    <span className="px-2 py-0.5 rounded bg-[#E8EAFE] text-[#0F172A] border border-[#C9CDFB] text-[12px] font-semibold">
                                      ช่อทอย 10:8
                                    </span>
                                  )}
                                </div>
                                <div className="text-[12px] text-[#334155] font-mono">
                                  ราคาช่าง: <strong>{flt.quoteReleased ? `${flt.targetMin} - ${flt.targetMax} วินาที` : 'P2P / ไม่มีราคาช่าง'}</strong> • คู่ดวลที่ติดแล้ว: <strong className="text-[#4F46E5]">{flt.matchedCount || (flt.matchedOrders || []).length} คู่</strong>
                                </div>
                              </div>
                            </div>

                            <button
                              onClick={() => handleVoidInFlightRound(flt)}
                              disabled={isSettlingThis}
                              className="self-start sm:self-auto px-3 py-1.5 rounded-lg bg-[#FEF0F0] hover:bg-[#C81E1E] text-[#C81E1E] hover:text-white border border-[#F5B5B5] text-xs font-bold transition-all cursor-pointer"
                            >
                              โมฆะเฉพาะลำนี้ & คืนแต้ม
                            </button>
                          </div>

                          {/* Matched Orders Preview inside this In-Flight Rocket */}
                          {Array.isArray(flt.matchedOrders) && flt.matchedOrders.length > 0 && (
                            <div className="flex flex-wrap gap-1.5">
                              {flt.matchedOrders.map(m => (
                                <span
                                  key={m.id || m.orderNumber}
                                  className="px-2 py-1 rounded-md bg-white border border-[#F3CB82] text-[12px] font-mono text-[#334155]"
                                >
                                  <strong>#{m.orderNumber}</strong>:{' '}
                                  <span className="text-[#4F46E5] font-bold">{m.playerLowName || 'ฝั่งต่ำ'}</span> vs{' '}
                                  <span className="text-[#C81E1E] font-bold">{m.playerHighName || 'ฝั่งสูง'}</span> ({m.amount} pt)
                                </span>
                              ))}
                            </div>
                          )}

                          {/* Settle Input Row */}
                          <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2.5 pt-1">
                            <div className="flex items-center gap-2 flex-1 bg-white px-3 py-2 rounded-lg border border-[#F3CB82]">
                              <Clock size={15} className="text-[#92400E] shrink-0" />
                              <span className="text-xs font-bold text-[#334155] whitespace-nowrap">
                                เวลาบินจริง ({flt.name}):
                              </span>
                              <input
                                type="number"
                                step="0.1"
                                value={inputTime}
                                onChange={e =>
                                  setInFlightTimes(prev => ({
                                    ...prev,
                                    [flt.roundId]: e.target.value,
                                  }))
                                }
                                placeholder="กรอกวินาที เช่น 348"
                                className="w-full font-mono font-semibold text-sm text-[#0F172A] focus:outline-none"
                              />
                              <span className="text-xs font-bold text-[#64748B] whitespace-nowrap">วินาที</span>
                            </div>

                            <button
                              onClick={() => handleSettleInFlightRound(flt)}
                              disabled={isSettlingThis}
                              className="py-2.5 px-5 bg-[#047857] hover:bg-[#047857] disabled:opacity-50 text-white font-semibold text-xs rounded-lg transition-all flex items-center justify-center gap-1.5 cursor-pointer whitespace-nowrap"
                            >
                              <CheckCircle size={15} />
                              <span>
                                {isSettlingThis
                                  ? 'กำลังตัดสินผล...'
                                  : `ตัดสินผลเวลาบิน "${flt.name}" (${inputTime || 0}s)`}
                              </span>
                            </button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            </div>
          )}

          {/* TAB 1: ONSITE TELEMETRY RECEIVER & MECHANIC QUOTE SETUP */}
          {(adminTab === 'quote' || adminTab === 'rocket') && (
            <section aria-labelledby="quote-title" className={ui.panel}>
              <div className={ui.panelHead}>
                <div className="flex flex-col gap-0.5">
                  <h2 id="quote-title" className={ui.h2}>ประกาศราคาช่าง</h2>
                  <span className={ui.sub}>ตั้งชื่อบั้งไฟและช่วงราคา แล้วประกาศลงกลุ่มดวล ราคาที่แอดมินเปิดไม่ใช้แต้ม</span>
                </div>
                <span className={ui.sub}>
                  กลุ่มปัจจุบัน:{' '}
                  {activeGroupId ? (
                    <span className="font-medium text-[#0F172A]">
                      {(() => {
                        const activeObj = lineGroups.find(g => g.id === activeGroupId);
                        const isRaw = !activeObj || !activeObj.name || activeObj.name.startsWith('C') || activeObj.name.includes(activeGroupId) || !isNaN(activeObj.name);
                        return !isRaw ? activeObj.name : `กลุ่มดวลสด (#${activeGroupId.slice(-4)})`;
                      })()}
                    </span>
                  ) : (
                    <span className="font-medium text-[#92400E]">ยังไม่มีกลุ่มที่เชื่อมต่อ</span>
                  )}
                </span>
              </div>

              <div className="p-4 flex flex-col gap-4">
                <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                  <div className="flex flex-col gap-1.5">
                    <label htmlFor="quote-name" className={ui.label}>ชื่อบั้งไฟ / ชื่อช่าง</label>
                    <input
                      id="quote-name"
                      type="text"
                      value={rocketName}
                      onChange={(e) => { markTouched('rocketName'); setRocketName(e.target.value); }}
                      className={ui.input}
                      placeholder="เช่น โชคน้องกวาง"
                    />
                  </div>
                  <div className="flex flex-col gap-1.5">
                    <label htmlFor="quote-min" className={ui.label}>ราคาต่ำสุด (วินาที)</label>
                    <input
                      id="quote-min"
                      type="number"
                      inputMode="numeric"
                      step="1"
                      value={targetMin}
                      onChange={(e) => { markTouched('targetMin'); setTargetMin(e.target.value); }}
                      className={`${ui.input} font-mono tabular-nums`}
                      placeholder="330"
                    />
                  </div>
                  <div className="flex flex-col gap-1.5">
                    <label htmlFor="quote-max" className={ui.label}>ราคาสูงสุด (วินาที)</label>
                    <input
                      id="quote-max"
                      type="number"
                      inputMode="numeric"
                      step="1"
                      value={targetMax}
                      onChange={(e) => { markTouched('targetMax'); setTargetMax(e.target.value); }}
                      className={`${ui.input} font-mono tabular-nums`}
                      placeholder="380"
                    />
                  </div>
                </div>

                <div className="grid grid-cols-1 md:grid-cols-3 gap-4 items-end">
                  <div className="flex flex-col gap-1.5">
                    <label htmlFor="quote-amount" className={ui.label}>แต้มดวลเริ่มต้น (pt)</label>
                    <input
                      id="quote-amount"
                      type="number"
                      inputMode="numeric"
                      step="50"
                      value={quoteBetAmount}
                      onChange={(e) => setQuoteBetAmount(e.target.value)}
                      className={`${ui.input} font-mono tabular-nums`}
                      placeholder="500"
                    />
                  </div>
                  <div className="flex flex-col gap-1.5">
                    <label htmlFor="quote-target" className={ui.label}>ประกาศลงกลุ่ม</label>
                    {groupSelector('quote-target', 'ประกาศลงกลุ่ม')}
                  </div>
                  <label htmlFor="quote-chotoy" className="min-h-[44px] flex items-center gap-2.5 px-3 rounded-md border border-[#C3CDDA] bg-white cursor-pointer">
                    <input
                      id="quote-chotoy"
                      type="checkbox"
                      checked={quoteIsChotoy}
                      onChange={(e) => setQuoteIsChotoy(e.target.checked)}
                      className="w-4 h-4 accent-[#4F46E5]"
                    />
                    <span className="text-sm text-[#0F172A]">ชตย (ช่างต่อยยกเลิก)</span>
                  </label>
                </div>

                <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
                  <button
                    type="button"
                    onClick={() => setAdminTab('broadcast')}
                    className="text-[13px] font-medium text-[#4F46E5] hover:underline cursor-pointer"
                  >
                    ประกาศอื่นและสรุปรายวัน
                  </button>
                  <button type="button" disabled={!broadcastTargetGroup} onClick={() => handleBroadcastFastQuote()} className={ui.primary}>
                    <Send size={15} />
                    <span>
                      ประกาศราคา{targetMin && targetMax ? ` ${targetMin}–${targetMax} วิ` : ''} ลง{broadcastTargetGroup === 'ALL' ? 'ทุกกลุ่ม' : 'กลุ่มที่เลือก'}
                    </span>
                  </button>
                </div>
              </div>
            </section>
          )}

          {/* TAB 2: FINAL RESULT TELEMETRY & ROUND SETTLEMENT */}
          {adminTab === 'settle' && (() => {
            const { min: tMinNum, max: tMaxNum } = settleBand();
            const hasTime = customRocketTime !== '' && Number(customRocketTime) > 0;
            const timeSec = Number(customRocketTime);
            const preview = hasTime ? computePayouts(timeSec, tMinNum || 330, tMaxNum || 380) : [];
            const totals = preview.reduce((acc, p) => {
              if (p.winnerSide === 'draw') acc.refund += p.amount * 2;
              else { acc.paid += p.payout; acc.fee += p.commission; }
              return acc;
            }, { paid: 0, refund: 0, fee: 0 });
            const zone = !hasTime ? null : timeSec < tMinNum ? 'low' : timeSec > tMaxNum ? 'high' : 'draw';
            const matchedCount = bets.filter(b => b.status === 'matched').length;
            const zoneCell = (id, range, text) => (
              <div className={`px-3 py-2.5 flex flex-col gap-0.5 ${zone === id ? 'bg-[#E8EAFE]' : 'bg-white'}`}>
                <span className="text-[12px] text-[#526077] font-mono">{range}</span>
                <span className={`text-[13px] ${zone === id ? 'font-semibold text-[#4F46E5]' : 'text-[#334155]'}`}>{text}</span>
              </div>
            );

            return (
              <div className="flex flex-col gap-5">
                {inFlightRounds.length > 0 && (
                  <section aria-labelledby="inflight-title" className={`${ui.panel} border-[#F3CB82]`}>
                    <div className={ui.panelHead}>
                      <div className="flex flex-col gap-0.5">
                        <h2 id="inflight-title" className={ui.h2}>บั้งไฟบนฟ้ารอตัดสินผล · {inFlightRounds.length} ลำ</h2>
                        <span className={ui.sub}>ตัดสินแยกจากรอบที่เปิดอยู่ ไม่กระทบแผลของรอบใหม่</span>
                      </div>
                      <button type="button" onClick={() => setAdminTab('next_rocket')} className="text-[13px] font-medium text-[#4F46E5] hover:underline cursor-pointer">
                        จัดการคิว
                      </button>
                    </div>
                    <div className="divide-y divide-[#E8EDF3]">
                      {inFlightRounds.map((flt) => {
                        const inputTime = inFlightTimes[flt.roundId] || '';
                        const isSettlingThis = settlingInFlightId === flt.roundId;
                        return (
                          <div key={flt.roundId} className="px-4 py-3 flex flex-wrap items-center justify-between gap-3">
                            <div className="flex flex-col">
                              <span className="text-sm font-medium text-[#0F172A]">{flt.name}</span>
                              <span className="text-[12px] text-[#526077]">
                                {flt.quoteReleased ? `ช่าง ${flt.targetMin}–${flt.targetMax} วิ` : 'ราคาเปิดเอง'} · {flt.matchedCount || (flt.matchedOrders || []).length} คู่
                              </span>
                            </div>
                            <div className="flex items-center gap-2">
                              <label htmlFor={`flt-${flt.roundId}`} className="sr-only">เวลาบินของ {flt.name}</label>
                              <input
                                id={`flt-${flt.roundId}`}
                                type="number"
                                inputMode="decimal"
                                step="0.1"
                                value={inputTime}
                                onChange={e => setInFlightTimes(prev => ({ ...prev, [flt.roundId]: e.target.value }))}
                                placeholder="เวลาบิน (วิ)"
                                className={`${ui.input} w-36 font-mono tabular-nums`}
                              />
                              <button type="button" onClick={() => handleSettleInFlightRound(flt)} disabled={isSettlingThis} className={`${ui.primary} whitespace-nowrap shrink-0`}>
                                {isSettlingThis ? 'กำลังตัดสิน' : 'ตัดสินผล'}
                              </button>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </section>
                )}

                <div className="grid grid-cols-1 lg:grid-cols-[360px_minmax(0,1fr)] gap-5 items-start">
                  <section aria-labelledby="settle-title" className={`${ui.panel} p-4 flex flex-col gap-4`}>
                    <div className="flex flex-col gap-0.5">
                      <h2 id="settle-title" className={ui.h2}>{activeRoundObj?.name || rocketName || 'รอบปัจจุบัน'}</h2>
                      <span className={ui.sub}>ต่อติดรอผล {matchedCount} คู่</span>
                    </div>
                    <div className="flex flex-col gap-1.5">
                      <label htmlFor="settle-time" className={ui.label}>เวลาบิน (วินาที)</label>
                      <input
                        id="settle-time"
                        type="number"
                        inputMode="decimal"
                        step="0.1"
                        value={customRocketTime}
                        onChange={(e) => setCustomRocketTime(e.target.value)}
                        className="w-full min-h-[64px] px-4 rounded-md border-2 border-[#4F46E5] bg-white font-mono text-[32px] font-medium text-[#0F172A] outline-none tabular-nums"
                        placeholder="0"
                      />
                    </div>
                    <div className="grid grid-cols-2 gap-3">
                      <div className="flex flex-col gap-1.5">
                        <label htmlFor="settle-min" className={ui.label}>ช่างต่ำสุด</label>
                        <input id="settle-min" type="number" step="1" value={targetMin}
                          onChange={(e) => { markTouched('targetMin'); setTargetMin(e.target.value); }}
                          className={`${ui.input} font-mono tabular-nums`} placeholder="330" />
                      </div>
                      <div className="flex flex-col gap-1.5">
                        <label htmlFor="settle-max" className={ui.label}>ช่างสูงสุด</label>
                        <input id="settle-max" type="number" step="1" value={targetMax}
                          onChange={(e) => { markTouched('targetMax'); setTargetMax(e.target.value); }}
                          className={`${ui.input} font-mono tabular-nums`} placeholder="380" />
                      </div>
                    </div>
                    <div className="grid grid-cols-3 gap-px bg-[#DCE3EC] border border-[#DCE3EC] rounded-md overflow-hidden">
                      {zoneCell('low', `< ${tMinNum || '-'}`, 'ต่ำชนะ')}
                      {zoneCell('draw', `${tMinNum || '-'}–${tMaxNum || '-'}`, 'เสมอ คืนเต็ม')}
                      {zoneCell('high', `> ${tMaxNum || '-'}`, 'สูงชนะ')}
                    </div>
                    <p className="m-0 text-[12px] text-[#526077]">ออเดอร์ที่เปิดราคาเองใช้ช่วงราคาของออเดอร์นั้น</p>
                  </section>

                  <section aria-labelledby="preview-title" className={ui.panel}>
                    <div className={ui.panelHead}>
                      <h2 id="preview-title" className={ui.h2}>ผลที่จะเกิดขึ้น</h2>
                      <span className={ui.sub}>{hasTime ? 'ยังไม่ได้จ่าย' : 'กรอกเวลาบินเพื่อดูผล'}</span>
                    </div>
                    <div className="overflow-x-auto">
                      <table className="w-full text-left border-collapse min-w-[620px]">
                        <thead className="border-b border-[#DCE3EC]">
                          <tr>
                            <th className={ui.th}>ออเดอร์</th>
                            <th className={ui.th}>ช่าง</th>
                            <th className={ui.th}>ชนะ</th>
                            <th className={ui.th}>แพ้</th>
                            <th className={`${ui.th} text-right`}>ยอดคู่ละ</th>
                            <th className={`${ui.th} text-right`}>ค่าธรรมเนียม</th>
                            <th className={`${ui.th} text-right`}>ผู้ชนะได้รับ</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-[#E8EDF3]">
                          {preview.length === 0 ? (
                            <tr>
                              <td colSpan={7} className="py-10 text-center text-sm text-[#526077]">
                                {matchedCount === 0 ? 'ไม่มีคู่ที่ต่อติดรอผล ส่งผลเวลาเข้ากลุ่มได้' : 'กรอกเวลาบินเพื่อดูผลของแต่ละคู่'}
                              </td>
                            </tr>
                          ) : preview.map((p) => (
                            <tr key={p.orderNumber}>
                              <td className={`${ui.td} font-mono font-medium`}>#{p.orderNumber}</td>
                              <td className={`${ui.td} font-mono tabular-nums text-[#334155]`}>{p.rangeMin}–{p.rangeMax}</td>
                              {p.winnerSide === 'draw' ? (
                                <td className={`${ui.td} text-[#526077]`} colSpan={2}>เสมอ · {p.lowName} · {p.highName}</td>
                              ) : (
                                <>
                                  <td className={`${ui.td} font-medium text-[#047857]`}>{p.winnerName} <span className="text-[#64748B] font-normal">· {p.winnerSide === 'low' ? 'ถ' : 'ชล'}</span></td>
                                  <td className={`${ui.td} text-[#C81E1E]`}>{p.loserName}</td>
                                </>
                              )}
                              <td className={`${ui.td} text-right font-mono tabular-nums`}>{p.amount.toLocaleString()}</td>
                              <td className={`${ui.td} text-right font-mono tabular-nums`}>{p.commission.toLocaleString()}</td>
                              <td className={`${ui.td} text-right font-mono tabular-nums font-semibold`}>
                                {p.winnerSide === 'draw' ? `คืน ${p.amount.toLocaleString()}` : p.payout.toLocaleString()}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>

                    <div className="m-4 p-4 rounded-md bg-[#F8FAFC] grid grid-cols-1 sm:grid-cols-3 gap-3">
                      {[
                        ['จ่ายผู้ชนะรวม', totals.paid],
                        ['คืนคู่เสมอ', totals.refund],
                        ['ค่าธรรมเนียมรวม', totals.fee],
                      ].map(([label, value]) => (
                        <div key={label} className="flex flex-col gap-0.5">
                          <span className="text-[12px] text-[#526077]">{label}</span>
                          <span className="font-mono tabular-nums text-xl font-medium text-[#0F172A]">{value.toLocaleString()} pt</span>
                        </div>
                      ))}
                    </div>

                    <div className="px-4 pb-4 flex flex-wrap items-center justify-end gap-3">
                      <span className="text-[13px] text-[#526077] mr-auto">เลือกกลุ่ม LINE ในขั้นตอนยืนยัน · คู่ที่จ่ายแล้วจะไม่ถูกจ่ายซ้ำ</span>
                      <button type="button" onClick={() => handleConfirmSettle(timeSec, preview, totals)} disabled={!hasTime} className={ui.primary}>
                        {!hasTime ? 'กรอกเวลาบินก่อน' : preview.length > 0 ? `ยืนยันผล ${timeSec} วิ · จ่าย ${preview.length} คู่` : `ส่งผลเวลา ${timeSec} วิ · ไม่มีคู่ดวล`}
                      </button>
                    </div>
                  </section>
                </div>

                <CorrectionPanel
                  resultGroupField={resultGroupField}
                  run={runBackendFunction}
                  ask={ask}
                  addToast={addToast}
                  ui={ui}
                  onDone={forceSyncFreshData}
                  refreshKey={flights.length}
                />

                {flights.length > 0 && (
                  <section aria-labelledby="history-title" className={ui.panel}>
                    <div className={ui.panelHead}>
                      <h2 id="history-title" className={ui.h2}>ประวัติออกผลในเซสชันนี้</h2>
                      <span className={ui.sub}>{flights.length} รอบ</span>
                    </div>
                    <div className="divide-y divide-[#E8EDF3]">
                      {flights.map(f => (
                        <div key={f.id} className="px-4 py-2.5 flex flex-wrap items-center justify-between gap-2 text-sm">
                          <span className="text-[#64748B] font-mono">{f.timestamp}</span>
                          <span className="font-mono tabular-nums text-[#0F172A]">{f.duration} วิ</span>
                          <span className="text-[#526077]">ตัดสิน {f.betsResolved} คู่</span>
                        </div>
                      ))}
                    </div>
                  </section>
                )}
              </div>
            );
          })()}

          {/* TAB 3: DEDICATED LIVE BETS & GAME CONTRACTS BOARD */}
          {adminTab === 'bets' && (() => {
            const filteredBets = bets.filter(b => {
              if (betStatusFilter === 'matched' && b.status !== 'matched') return false;
              if (betStatusFilter === 'pending_match' && b.status !== 'pending_match') return false;
              if (betStatusFilter === 'pending_cancel' && b.status !== 'pending_cancel') return false;
              if (betStatusFilter === 'cancelled' && b.status !== 'cancelled') return false;
              if (betStatusFilter === 'resolved' && b.status !== 'resolved') return false;
              if (betSearchQuery && betSearchQuery.trim()) {
                const q = betSearchQuery.trim().toLowerCase();
                const matchOrder = b.orderNumber && b.orderNumber.toString().toLowerCase().includes(q);
                const isLow = b.side === 'low';
                const lowName = b.playerLowName || (isLow ? b.creatorName : b.matcherName);
                const lowId = b.playerLowId || (isLow ? (b.creatorId || b.creatorLineUserId) : (b.matcherId || b.matcherLineUserId));
                const highName = b.playerHighName || (!isLow && b.side === 'high' ? b.creatorName : b.matcherName);
                const highId = b.playerHighId || (!isLow && b.side === 'high' ? (b.creatorId || b.creatorLineUserId) : (b.matcherId || b.matcherLineUserId));

                const matchLow = (lowName && String(lowName).toLowerCase().includes(q)) || (lowId && String(lowId).toLowerCase().includes(q));
                const matchHigh = (highName && String(highName).toLowerCase().includes(q)) || (highId && String(highId).toLowerCase().includes(q));
                if (!matchOrder && !matchLow && !matchHigh) return false;
              }
              return true;
            });

            const matchedCount = bets.filter(b => b.status === 'matched').length;
            const pendingCount = bets.filter(b => b.status === 'pending_match').length;
            const cancelCount = bets.filter(b => b.status === 'pending_cancel' || b.status === 'cancelled').length;
            const resolvedCount = bets.filter(b => b.status === 'resolved').length;
            const totalBetVolume = bets.reduce((sum, b) => sum + (b.amount || 0), 0);

            const filters = [
              { id: 'all', label: 'ทั้งหมด', count: bets.length },
              { id: 'pending_match', label: 'รอคู่', count: pendingCount },
              { id: 'matched', label: 'ต่อติด รอผล', count: matchedCount },
              { id: 'resolved', label: 'ตัดสินแล้ว', count: resolvedCount },
              { id: 'cancelled', label: 'ยกเลิก', count: cancelCount },
            ];
            const heldPt = bets.filter(b => b.status === 'pending_match' || b.status === 'matched').reduce((sum, b) => sum + (b.amount || 0), 0);

            return (
              <>
              {isRoundOpen && (
                <div className="bg-[#FFF9EE] border border-[#F3CB82] rounded-lg px-4 py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
                  <span className="text-[13px] text-[#0F172A]">
                    <span className="font-semibold">บั้งไฟขึ้นแล้ว?</span> กดปุ่มนี้ทันทีเพื่อปิดรับดวลทุกกลุ่ม แผลที่ไม่มีคู่คืนแต้มอัตโนมัติ
                  </span>
                  <div className="w-full sm:max-w-64">{groupSelector('launch-target', 'กลุ่มรับประกาศบั้งไฟออก')}</div>
                  <button
                    disabled={!broadcastTargetGroup}
                    onClick={() => closeForLaunch(broadcastTargetGroup)}
                    style={{ backgroundColor: '#B45309', color: '#ffffff' }}
                    className="min-h-[40px] px-4 rounded-md text-[13px] font-semibold shrink-0 cursor-pointer"
                  >
                    บั้งไฟออกแล้ว (ปิดรับดวล)
                  </button>
                </div>
              )}
              <section aria-labelledby="board-title" className={ui.panel}>
                <div className={ui.panelHead}>
                  <div className="flex flex-col gap-0.5">
                    <h2 id="board-title" className={ui.h2}>กระดานดวล</h2>
                    <span className={ui.sub}>
                      รอคู่ {pendingCount} · ต่อติด {matchedCount} · เครดิตที่ถูกกันไว้ <span className="font-mono tabular-nums">{heldPt.toLocaleString()}</span> pt · ยอดดวลทั้งหมด <span className="font-mono tabular-nums">{totalBetVolume.toLocaleString()}</span> pt
                    </span>
                  </div>
                  <div className="relative w-full sm:w-64">
                    <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-[#64748B]" />
                    <label htmlFor="board-search" className="sr-only">ค้นหา</label>
                    <input
                      id="board-search"
                      type="text"
                      placeholder="ค้นหาเลขออเดอร์หรือชื่อผู้เล่น"
                      value={betSearchQuery}
                      onChange={(e) => setBetSearchQuery(e.target.value)}
                      className={`${ui.input} min-h-[36px] pl-9 text-sm`}
                    />
                  </div>
                </div>

                <div className="px-4 pt-3">
                  <div role="group" aria-label="กรองสถานะ" className="inline-flex flex-wrap gap-1 p-1 rounded-md bg-[#F1F5F9]">
                    {filters.map((f) => (
                      <button
                        key={f.id}
                        type="button"
                        aria-pressed={betStatusFilter === f.id}
                        onClick={() => setBetStatusFilter(f.id)}
                        className={`min-h-[32px] px-3 rounded text-[13px] cursor-pointer ${
                          betStatusFilter === f.id ? 'bg-white text-[#0F172A] font-medium' : 'text-[#334155] hover:text-[#0F172A]'
                        }`}
                      >
                        {f.label} <span className="font-mono tabular-nums">{f.count}</span>
                      </button>
                    ))}
                  </div>
                </div>

                <div className="relative overflow-x-auto mt-3">
                  <table className="w-full text-left border-collapse min-w-[760px]">
                    <thead className="border-b border-[#DCE3EC]">
                      <tr>
                        <th className={ui.th}>ออเดอร์</th>
                        <th className={ui.th}>ฝั่งต่ำ (ชถ)</th>
                        <th className={ui.th}>ฝั่งสูง (ชล)</th>
                        <th className={`${ui.th} text-right`}>ยอด</th>
                        <th className={ui.th}>ช่าง</th>
                        <th className={ui.th}>สถานะ</th>
                        <th className={ui.th}><span className="sr-only">จัดการ</span></th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[#E8EDF3]">
                      {filteredBets.length === 0 ? (
                        <tr>
                          <td colSpan={7} className="py-10 text-center text-sm text-[#526077]">ไม่มีออเดอร์ที่ตรงกับตัวกรอง</td>
                        </tr>
                      ) : (
                        filteredBets.slice().reverse().map(b => {
                          const isLow = b.side === 'low';
                          const pLowName = b.playerLowName || (isLow ? b.creatorName : b.matcherName);
                          const pLowId = b.playerLowId || (isLow ? (b.creatorId || b.creatorLineUserId) : (b.matcherId || b.matcherLineUserId));
                          const pHighName = b.playerHighName || (!isLow && b.side === 'high' ? b.creatorName : b.matcherName);
                          const pHighId = b.playerHighId || (!isLow && b.side === 'high' ? (b.creatorId || b.creatorLineUserId) : (b.matcherId || b.matcherLineUserId));
                          const chip = STATUS_CHIP[b.status] || { label: b.status, cls: 'bg-[#F1F5F9] text-[#334155]' };
                          const player = (name, id) => name ? (
                            <span className="flex flex-col">
                              <span>{name}</span>
                              {id && <span className="text-[12px] text-[#64748B] font-mono">{id}</span>}
                            </span>
                          ) : <span className="text-[#64748B]">—</span>;
                          return (
                            <tr key={b.id || `bet_${b.orderNumber}`} className="hover:bg-[#F8FAFC]">
                              <td className={ui.td}>
                                <span className="font-mono font-medium">#{b.orderNumber}</span>
                                {b.timestamp && <span className="block text-[12px] text-[#64748B]">{b.timestamp}</span>}
                              </td>
                              <td className={ui.td}>{player(pLowName, pLowId)}</td>
                              <td className={ui.td}>{player(pHighName, pHighId)}</td>
                              <td className={`${ui.td} text-right font-mono tabular-nums`}>{b.amount?.toLocaleString()}</td>
                              <td className={`${ui.td} font-mono tabular-nums text-[#334155]`}>
                                {b.type === 'range'
                                  ? `${b.rangeMin > 1000 ? (b.rangeMin / 100) : b.rangeMin}–${b.rangeMax > 1000 ? (b.rangeMax / 100) : b.rangeMax}`
                                  : <span className="font-sans">ราคาช่าง {targetMin && targetMax ? `${targetMin}–${targetMax}` : ''}</span>}
                              </td>
                              <td className={ui.td}>
                                <span className={`${ui.chip} ${chip.cls}`}>{chip.label}</span>
                                {b.status === 'resolved' && b.winnerName && (
                                  <span className="block text-[12px] text-[#526077] mt-0.5">ชนะ: {b.winnerName}</span>
                                )}
                              </td>
                              <td className={`${ui.td} text-right`}>
                                {/* A matched duel can't be cancelled on its own: voiding the round is the only refund. */}
                                {b.status === 'pending_match' || b.status === 'pending_cancel' ? (
                                  <button type="button" onClick={() => handleRequestCancelBet(b.id)} className={ui.secondary}>
                                    ยกเลิกและคืนเงิน
                                  </button>
                                ) : b.status === 'matched' ? (
                                  <span className="text-[12px] text-[#64748B]">ล็อกจนตัดสินผล</span>
                                ) : null}
                              </td>
                            </tr>
                          );
                        })
                      )}
                    </tbody>
                  </table>
                </div>
                <p className="m-0 px-4 py-3 text-[13px] text-[#526077] border-t border-[#E8EDF3]">
                  แผลที่ต่อติดแล้วยกเลิกทีละแผลไม่ได้ ใช้ “โมฆะรอบ” ในหน้าประกาศเพื่อคืนเงินทั้งรอบ
                </p>
              </section>
              </>
            );
          })()}

          {/* TAB 4 & TAB 6: HIGH-DENSITY ENTERPRISE TRANSACTION CONTROL SUITE */}
          {(adminTab === 'review' || adminTab === 'logs') && (() => {
            const isReviewOnly = adminTab === 'review';
            const effectiveStatusFilter = isReviewOnly && txStatusFilter === 'all' ? 'escalated' : txStatusFilter;

            const filteredTxList = report.rows.filter(tx => {
              const isWithdrawal = isWithdrawalTx(tx);
              
              if (txTypeFilter === 'deposit' && isWithdrawal) return false;
              if (txTypeFilter === 'withdrawal' && !isWithdrawal) return false;

              if (effectiveStatusFilter === 'escalated' && tx.status !== 'escalated') return false;
              if (effectiveStatusFilter === 'success' && tx.status !== 'success') return false;
              if (effectiveStatusFilter === 'rejected' && tx.status !== 'rejected') return false;

              if (txSearchQuery.trim()) {
                const q = txSearchQuery.trim().toLowerCase();
                const matchId = tx.id && tx.id.toLowerCase().includes(q);
                const matchName = tx.playerName && tx.playerName.toLowerCase().includes(q);
                const matchPlayerId = tx.playerId && tx.playerId.toLowerCase().includes(q);
                const matchRef = tx.slipRef && tx.slipRef.toString().toLowerCase().includes(q);
                const matchReason = tx.reviewReason && tx.reviewReason.toString().toLowerCase().includes(q);
                if (!matchId && !matchName && !matchPlayerId && !matchRef && !matchReason) return false;
              }

              return true;
            });

            const escalatedCount = report.rows.filter(t => t.status === 'escalated').length;
            const successCount = report.rows.filter(t => t.status === 'success').length;
            const rejectedCount = report.rows.filter(t => t.status === 'rejected').length;

            return (
              <div className="bg-white border border-[#DCE3EC] border-t-[3px] border-t-[var(--page)] rounded-lg p-4 space-y-4">
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 border-b border-[#DCE3EC] pb-3">
                  <div>
                    <h3 className="text-base font-semibold text-[#0F172A] flex items-center gap-2 font-heading">
                      <FileText size={18} className={isReviewOnly ? 'text-amber-600' : 'text-slate-600'} />
                      {isReviewOnly ? 'สลิปรอตรวจสอบ' : 'สรุปการเงินและธุรกรรม'}
                    </h3>
                    <p className="text-xs text-[#526077] font-sans mt-0.5">
                      {isReviewOnly 
                        ? 'สลิปที่ระบบอ่านไม่ได้หรือยอดไม่ตรง รอแอดมินตรวจสอบและยืนยัน'
                        : 'เติมเงินจากสลิป การโอนจ่ายรายวัน การปรับยอด และการแก้ผล'}
                    </p>
                  </div>
                </div>

                {!isReviewOnly && <FinanceReport report={report} isWithdrawal={isWithdrawalTx} />}
                  {/* Filter & Search Bar */}
                  <div className="flex items-center justify-between gap-3 flex-wrap bg-[#F8FAFC] p-3 rounded-lg border border-[#DCE3EC]">
                    <div className="flex items-center gap-2 flex-wrap text-xs font-bold font-sans">
                      <span className="text-[#64748B] text-[12px]">สถานะ:</span>
                      <button 
                        onClick={() => setTxStatusFilter('all')}
                        className={`px-2.5 py-1 rounded-lg transition-all ${txStatusFilter === 'all' ? 'bg-[#0F172A] text-white' : 'bg-white text-[#334155] border border-[#DCE3EC] hover:bg-[#F1F5F9]'}`}
                      >
                        ทั้งหมด ({report.rows.length})
                      </button>
                      <button 
                        onClick={() => setTxStatusFilter('escalated')}
                        className={`px-2.5 py-1 rounded-lg transition-all flex items-center gap-1 ${txStatusFilter === 'escalated' ? 'bg-[#B45309] text-white' : 'bg-[#FFF7E6] text-[#92400E] border border-[#F3CB82] hover:bg-[#FDE9C0]'}`}
                      >
                        <span>รออนุมัติ</span>
                        {escalatedCount > 0 && <span className="bg-[#FDE9C0] text-[#92400E] text-[12px] px-1.5 py-0.2 rounded-full font-semibold">{escalatedCount}</span>}
                      </button>
                      <button 
                        onClick={() => setTxStatusFilter('success')}
                        className={`px-2.5 py-1 rounded-lg transition-all ${txStatusFilter === 'success' ? 'bg-[#047857] text-white' : 'bg-[#E6F8F0] text-[#047857] border border-[#A3E3C6] hover:bg-[#CFF3E2]'}`}
                      >
                        อนุมัติแล้ว ({successCount})
                      </button>
                      <button 
                        onClick={() => setTxStatusFilter('rejected')}
                        className={`px-2.5 py-1 rounded-lg transition-all ${txStatusFilter === 'rejected' ? 'bg-[#C81E1E] text-white' : 'bg-[#FEF0F0] text-[#C81E1E] border border-[#F5B5B5] hover:bg-[#FDDADA]'}`}
                      >
                        ปฏิเสธ ({rejectedCount})
                      </button>

                      <div className="h-4 w-px bg-[#F1F5F9] mx-1 hidden md:block"></div>

                      <span className="text-[#64748B] text-[12px] hidden md:inline">ประเภท:</span>
                      <button 
                        onClick={() => setTxTypeFilter('all')}
                        className={`px-2 py-1 rounded-lg text-[12px] transition-all ${txTypeFilter === 'all' ? 'bg-slate-700 text-white' : 'bg-white text-[#526077] border border-[#DCE3EC]'}`}
                      >
                        ทั้งหมด
                      </button>
                      <button 
                        onClick={() => setTxTypeFilter('deposit')}
                        className={`px-2 py-1 rounded-lg text-[12px] transition-all ${txTypeFilter === 'deposit' ? 'bg-[#047857] text-white' : 'bg-white text-[#047857] border border-[#A3E3C6]'}`}
                      >
                        ฝากเงิน
                      </button>
                      <button 
                        onClick={() => setTxTypeFilter('withdrawal')}
                        className={`px-2 py-1 rounded-lg text-[12px] transition-all ${txTypeFilter === 'withdrawal' ? 'bg-[#C81E1E] text-white' : 'bg-white text-[#C81E1E] border border-[#F5B5B5]'}`}
                      >
                        จ่ายเงิน
                      </button>
                    </div>

                    <div className="relative min-w-[240px] flex-1 md:flex-initial">
                      <input 
                        type="text" 
                        placeholder="ค้นหา TX ID / ชื่อผู้เล่น / LINE ID / Ref..." 
                        value={txSearchQuery}
                        onChange={e => setTxSearchQuery(e.target.value)}
                        className="w-full pl-3 pr-8 py-1.5 bg-white border border-[#C3CDDA] rounded-lg text-xs font-sans text-[#0F172A] focus:outline-none focus:ring-2 focus:ring-[#4F46E5]/30 shadow-2xs"
                      />
                      {txSearchQuery && (
                        <button 
                          onClick={() => setTxSearchQuery('')}
                          className="absolute right-2.5 top-1.5 text-[#64748B] hover:text-[#334155] font-bold text-xs"
                        >
                          ✕
                        </button>
                      )}
                    </div>
                  </div>

                {/* High-Density Compact Transaction Table */}
                <div className="overflow-x-auto rounded-lg border border-[#DCE3EC] bg-white">
                  <table className="w-full text-left font-sans text-xs border-collapse min-w-[850px]">
                    <thead className="bg-[#F1F5F9] text-[#334155] font-bold text-[12px]">
                      <tr className="border-b border-[#DCE3EC]">
                        <th className="py-2.5 px-3">TX ID / เวลา</th>
                        <th className="py-2.5 px-3">ผู้เล่น / LINE ID</th>
                        <th className="py-2.5 px-3 text-center">ประเภท</th>
                        <th className="py-2.5 px-3 text-right">ยอดสั่ง (THB)</th>
                        <th className="py-2.5 px-3 text-right">ยอดสแกนจริง</th>
                        <th className="py-2.5 px-3 text-center">สถานะ</th>
                        <th className="py-2.5 px-3">เลขอ้างอิง / หมายเหตุ</th>
                        <th className="py-2.5 px-3 text-center">จัดการ</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[#E8EDF3] text-[#334155]">
                      {filteredTxList.length === 0 ? (
                        <tr>
                          <td colSpan={8} className="py-10 text-center text-[#64748B] font-sans">
                            <p className="font-bold text-xs">-- ไม่พบรายการธุรกรรมตามเงื่อนไขที่เลือก --</p>
                          </td>
                        </tr>
                      ) : (
                        filteredTxList.map(tx => {
                          const isWithdrawal = isWithdrawalTx(tx);
                          
                          return (
                            <tr key={tx.id} className="hover:bg-[#F8FAFC] transition-colors">
                              <td className="py-2.5 px-3">
                                <div className="font-bold font-mono text-[#0F172A] text-[12px]">{tx.id}</div>
                                <div className="text-[12px] text-[#64748B] font-mono">{txStamp(tx)}</div>
                              </td>

                              <td className="py-2.5 px-3">
                                <div className="font-bold text-[#0F172A]">{tx.playerName}</div>
                                <div className="text-[12px] text-[#64748B] font-mono">{tx.playerId}</div>
                              </td>

                              <td className="py-2.5 px-3 text-center">
                                {tx.slipRef === 'RESULT_CORRECTION' ? (
                                  <span className="px-2 py-0.5 bg-[#FFF7E6] text-[#92400E] font-semibold rounded-md text-[12px]">แก้ผล</span>
                                ) : tx.slipRef === 'ADMIN_ADJUST' ? (
                                  <span className="px-2 py-0.5 bg-[#F1F5F9] text-[#334155] font-semibold rounded-md text-[12px]">ปรับยอด</span>
                                ) : isWithdrawal ? (
                                  <span className="px-2 py-0.5 bg-[#FDDADA] text-[#A31616] font-semibold rounded-md text-[12px] whitespace-nowrap">จ่ายเงิน</span>
                                ) : (
                                  <span className="px-2 py-0.5 bg-[#CFF3E2] text-[#047857] font-semibold rounded-md text-[12px] whitespace-nowrap">ฝากเงิน</span>
                                )}
                              </td>

                              <td className="py-2.5 px-3 text-right font-mono font-bold text-[#0F172A]">
                                {isWithdrawal ? `-${tx.requestedAmount}` : tx.requestedAmount}.00
                              </td>

                              <td className="py-2.5 px-3 text-right font-mono font-bold text-[#047857]">
                                {tx.actualAmount > 0 ? `${tx.actualAmount}.00` : <span className="text-[#64748B] italic">0.00</span>}
                              </td>

                              <td className="py-2.5 px-3 text-center">
                                {tx.status === 'success' && <span className="badge-success px-2 py-0.5 rounded-lg text-[12px] font-bold">อนุมัติแล้ว</span>}
                                {tx.status === 'escalated' && <span className="badge-warning px-2 py-0.5 rounded-lg text-[12px] font-bold">รออนุมัติ</span>}
                                {tx.status === 'rejected' && <span className="badge-high px-2 py-0.5 rounded-lg text-[12px] font-bold">✕ ปฏิเสธ</span>}
                                {tx.status === 'reserved' && <span className="badge-warning px-2 py-0.5 rounded-lg text-[12px] font-bold">จองยอด รอโอน</span>}
                              </td>

                              <td className="py-2.5 px-3 max-w-[220px]">
                                <div className="font-mono text-[12px] text-[#334155] font-bold truncate" title={tx.slipRef}>{tx.slipRef}</div>
                                <div className="text-[12px] text-[#526077] truncate" title={tx.reviewReason}>{tx.reviewReason}</div>
                              </td>

                              <td className="py-2.5 px-3 text-center">
                                <div className="flex items-center justify-center gap-1">
                                  {tx.status === 'escalated' && (
                                    <>
                                      <button 
                                        onClick={() => handleAdminApproveReview(tx.id)}
                                        className="px-2 py-1 bg-[#047857] hover:bg-emerald-500 text-white font-bold text-[12px] rounded-lg transition-all shadow-2xs"
                                        title="อนุมัติรายการ"
                                      >
                                        อนุมัติ
                                      </button>
                                      <button 
                                        onClick={() => handleAdminRejectReview(tx.id, isWithdrawal ? 'ปฏิเสธคำขอและส่งแต้มคืนเข้าบัญชี' : 'ปฏิเสธเนื่องจากไม่มียอดโอนจริง')}
                                        className="px-2 py-1 bg-[#FEF0F0] hover:bg-[#C81E1E] text-[#C81E1E] hover:text-white border border-[#F5B5B5] text-[12px] font-bold rounded-lg transition-all"
                                        title="ปฏิเสธรายการ"
                                      >
                                        ✕ ปฏิเสธ
                                      </button>
                                    </>
                                  )}
                                  <button 
                                    onClick={() => setTxDetailModal(tx)}
                                    className="px-2 py-1 bg-[#F1F5F9] hover:bg-[#F1F5F9] text-[#334155] text-[12px] font-bold rounded-lg transition-all border border-[#C3CDDA]"
                                    title="ดูสลิปและรายละเอียดเต็ม"
                                  >
                                    สลิป
                                  </button>
                                </div>
                              </td>
                            </tr>
                          );
                        })
                      )}
                    </tbody>
                  </table>
                </div>
              </div>
            );
          })()}

          {/* TAB 5: PLAYERS CREDIT */}
          {adminTab === 'payout' && (
            <PayoutPanel run={runBackendFunction} ask={ask} addToast={addToast} ui={ui} onDone={forceSyncFreshData} isSuper={adminRole === 'superadmin'} />
          )}

          {adminTab === 'chat' && (
            <ChatPanel
              run={runBackendFunction}
              addToast={addToast}
              ui={ui}
              inbox={dmInbox}
              players={players}
              refreshInbox={refreshDmInbox}
              openUserId={chatOpenUserId}
              onOpened={() => setChatOpenUserId(null)}
            />
          )}

          {adminTab === 'players' && (
            <div className="bg-white border border-[#DCE3EC] border-t-[3px] border-t-[var(--page)] rounded-lg p-4 space-y-4">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 border-b border-[#DCE3EC] pb-3">
                <div>
                  <h3 className="text-base font-semibold text-[#0F172A] flex items-center gap-2 font-heading">
                    <Users size={18} className="text-[#4F46E5]" />
                    จัดการบัญชีผู้เล่น
                  </h3>
                  <p className="text-xs text-[#526077] font-sans mt-0.5">
                    ตรวจสอบรายชื่อ แก้ไขเครดิต บัญชีธนาคาร หรือเพิ่มสมาชิกใหม่
                  </p>
                </div>
                <button
                  onClick={() => { 
                    // PL + M + 6 digits. PL keeps the shape the ledger and the
                    // Sheets mirror key players by (the old two-letter ids,
                    // e.g. AB123456, broke credit edits and sheet sync). The M
                    // is not a hex digit, so a hand-made id can never equal
                    // the PL id a LINE user gets from the end of their LINE id
                    // (audit R32-01: PL123456 could belong to either).
                    const randomId = 'PLM' + Math.floor(100000 + Math.random() * 900000).toString();
                    setCreatePlayerModal(true); 
                    setCreatePlayerForm({ lineId: randomId, name: '', balance: 0 }); 
                  }}
                  className="flex items-center gap-1.5 px-3 py-1.5 bg-[#4F46E5] hover:bg-[#4F46E5] text-white text-xs font-bold rounded-lg transition-all"
                >
                  <span>＋ เพิ่มผู้เล่น</span>
                </button>
              </div>

              {playersHeld.length > 0 && (
                <div role="alert" className="rounded-lg border border-[#F5B5B5] bg-[#FEF0F0] px-4 py-2.5 text-sm text-[#C81E1E]">
                  <p className="font-medium">มี {playersHeld.length} รายการที่ไม่ได้แสดงในตาราง เพราะข้อมูลขัดกันหรืออ่านยอดไม่ได้ ต้องตรวจก่อนจ่ายเงิน</p>
                  <ul className="mt-1 text-xs list-disc pl-5">
                    {playersHeld.slice(0, 10).map((h, i) => (
                      <li key={`${h.id}-${i}`}><span className="font-mono">{h.id || '(ไม่มีรหัส)'}</span> · {h.reason}</li>
                    ))}
                  </ul>
                </div>
              )}

              {/* Player Table */}
              <div className="overflow-x-auto rounded-lg border border-[#DCE3EC]">
                <table className="w-full text-left font-sans text-xs border-collapse min-w-[700px]">
                  <thead className="bg-[#F8FAFC]">
                    <tr className="border-b border-[#DCE3EC] text-[#526077] font-bold">
                      <th className="py-2.5 px-3">ผู้เล่น / LINE ID</th>
                      <th className="py-2.5 px-3 text-right">เครดิต</th>
                      <th className="py-2.5 px-3">ธนาคาร</th>
                      <th className="py-2.5 px-3">เลขบัญชี</th>
                      <th className="py-2.5 px-3 text-center">สถานะบัญชี</th>
                      <th className="py-2.5 px-3 text-center">จัดการ</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#E8EDF3]">
                    {players.map(p => {
                      const hasBank = !!(p.bankName && p.bankAccount);
                      return (
                        <tr key={p.shortId || p.lineUserId || p.id} className="hover:bg-[#EEF2FF] transition-colors group">
                          {/* Player name + ID */}
                          <td className="py-3 px-3">
                            <div className="flex items-center gap-2">
                              <span className="text-lg w-8 h-8 flex items-center justify-center bg-[#F1F5F9] rounded-full border border-[#DCE3EC] shrink-0">{p.avatar}</span>
                              <div>
                                <div className="font-bold text-[#0F172A]">{p.name}</div>
                                <div className="text-[12px] text-[#64748B] font-mono" title={p.id}>{p.id.length > 18 ? p.id.slice(0, 18) + '…' : p.id}</div>
                              </div>
                            </div>
                          </td>
                          {/* Balance */}
                          <td className="py-3 px-3 text-right">
                            <span className="font-semibold text-[#4F46E5] font-mono text-sm">{p.balance.toLocaleString()}</span>
                            <span className="text-[#64748B] ml-1 text-[12px]">pt</span>
                          </td>
                          {/* Bank */}
                          <td className="py-3 px-3">
                            {hasBank
                              ? <BankName name={p.bankName} className="font-semibold text-[#0F172A] whitespace-nowrap" />
                              : <span className="text-[#64748B] italic">—</span>}
                          </td>
                          {/* Account no */}
                          <td className="py-3 px-3 font-mono">
                            {hasBank ? p.bankAccount : <span className="text-[#64748B]">—</span>}
                          </td>
                          {/* Status */}
                          <td className="py-3 px-3 text-center">
                            {hasBank
                              ? <span className="inline-flex items-center gap-1 px-2 py-0.5 bg-[#E6F8F0] border border-[#A3E3C6] text-[#047857] rounded-full text-[12px] font-bold">ลงทะเบียนแล้ว</span>
                              : <span className="inline-flex items-center gap-1 px-2 py-0.5 bg-[#FFF7E6] border border-[#F3CB82] text-[#92400E] rounded-full text-[12px] font-bold">รอลงทะเบียน</span>}
                          </td>
                          {/* Actions */}
                          <td className="py-3 px-3">
                            <div className="flex items-center justify-center gap-1.5 flex-wrap">
                              {/* Open this player's LINE chat */}
                              {p.lineUserId && String(p.lineUserId).startsWith('U') && (
                                <button
                                  title="แชตกับผู้เล่น"
                                  onClick={() => { setChatOpenUserId(p.lineUserId); setAdminTab('chat'); }}
                                  className="px-2.5 py-1.5 bg-[#EEF2FF] border border-[#C9CDFB] text-[#4F46E5] text-[12px] font-bold rounded-lg hover:bg-[#E8EAFE] transition-all"
                                >
                                  แชต
                                </button>
                              )}
                              {/* Edit profile & balance */}
                              <button
                                title="แก้ไขชื่อ / เครดิต"
                                onClick={() => {
                                  setPlayerEditModal({ player: p });
                                  setPlayerEditForm({ name: p.name, balance: String(p.balance) });
                                }}
                                className="px-2.5 py-1.5 bg-[#EEF2FF] border border-[#C9CDFB] text-[#4F46E5] text-[12px] font-bold rounded-lg hover:bg-[#E8EAFE] transition-all"
                              >
                                แก้ไข
                              </button>
                              {/* Edit bank */}
                              <button
                                title="แก้ไขบัญชีธนาคาร"
                                onClick={() => {
                                  setBankEditModal({ player: p });
                                  setBankEditForm({ bankName: p.bankName || '', bankAccount: p.bankAccount || '', accountName: p.accountName || p.name || '' });
                                }}
                                className="px-2.5 py-1.5 bg-[#EEF2FF] border border-[#C9CDFB] text-[#4F46E5] text-[12px] font-bold rounded-lg hover:bg-[#E8EAFE] transition-all"
                              >
                                บัญชี
                              </button>
                              {/* Delete */}
                              <button
                                title="ลบผู้เล่น"
                                onClick={() => setConfirmDelete({ player: p })}
                                className="px-2.5 py-1.5 bg-[#FEF0F0] border border-[#F5B5B5] text-[#C81E1E] text-[12px] font-bold rounded-lg hover:bg-[#FDDADA] transition-all"
                              >
                                ลบ
                              </button>
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
                {players.length === 0 && (
                  <div className="py-10 text-center text-[#64748B] text-sm">ยังไม่มีผู้เล่นในระบบ — กด «เพิ่มผู้เล่น» เพื่อเริ่มต้น</div>
                )}
              </div>
            </div>
          )}

          {/* TAB 7: BROADCAST HUB & FIELD ADMIN HOTKEYS */}
          {/* TAB: DEPOSIT ACCOUNT — where the LINE OA deposit screen points players */}
          {adminTab === 'bank' && (
            <div className="bg-white border border-[#DCE3EC] border-t-[3px] border-t-[var(--page)] rounded-lg p-4 space-y-4">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 border-b border-[#DCE3EC] pb-3">
                <div>
                  <h3 className="text-base font-semibold text-[#0F172A] flex items-center gap-2 font-heading">
                    <Landmark size={18} className="text-[#4F46E5]" />
                    บัญชีรับเงินฝาก
                  </h3>
                  <p className="text-xs text-[#526077] mt-0.5">
                    ข้อมูลนี้คือบัญชีที่ข้อความ &ldquo;ฝาก&rdquo; ใน LINE OA แสดงให้ผู้เล่นโอนเงินเข้า
                  </p>
                </div>
              </div>

              <div className="rounded-lg border border-[#F3CB82] bg-[#FFF7E6] p-3 text-xs text-[#92400E] leading-relaxed">
                ตรวจสอบเลขบัญชีให้ถูกต้องก่อนบันทึก — ผู้เล่นจะโอนเงินตามข้อมูลชุดนี้ทันที
                และระบบจะเติมเครดิตอัตโนมัติจากยอดในสลิปที่ส่งมา
              </div>

              {bankError && <p role="alert" className="text-sm text-[#C81E1E]">โหลดบัญชีไม่สำเร็จ กรุณาตรวจสอบการเชื่อมต่อและรีเฟรช</p>}
              <section aria-label="บัญชีที่ผู้เล่นเห็นใน LINE" className="space-y-2">
                <h4 className="text-sm font-semibold text-[#0F172A]">บัญชีที่ผู้เล่นเห็นใน LINE ตอนนี้</h4>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                  {bankSlots.map((bank, i) => {
                    const live = activeBank === i;
                    return <div key={i} className={`rounded-lg border p-3 text-sm ${live ? 'border-[#047857] bg-[#E6F8F0]' : 'border-[#DCE3EC] bg-white'}`}>
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-semibold">บัญชี {i + 1}</span>
                        {live && <span className="text-xs font-bold text-[#047857]">ใช้งานอยู่</span>}
                      </div>
                      {bank ? <div className="mt-2 flex items-center gap-3 text-[#334155]">
                        <BankLogo name={bank.bankName} size={60} />
                        <div className="min-w-0">
                          <span className="block text-[15px] font-semibold text-[#0F172A]">{bank.bankName}</span>
                          <span className="block font-mono">{bank.accountNumber}</span>
                          <span className="block">{bank.accountName}</span>
                        </div>
                      </div> : <p className="mt-1 text-[#64748B]">ยังไม่ได้ตั้งค่า</p>}
                      {!live && bank && isFullAdminRole(adminRole) &&
                        <button disabled={paymentBankSaving} onClick={() => handleSwitchPaymentBank(i)}
                          className="mt-2 px-3 py-2 rounded-lg text-xs font-bold text-white bg-[#4F46E5]">ใช้บัญชีนี้รับเงิน</button>}
                    </div>;
                  })}
                </div>
              </section>
              <label className="block text-sm font-semibold">
                แก้ไขข้อมูลบัญชี
                <select className="block mt-1 w-full rounded-lg border border-[#DCE3EC] p-2"
                  value={bankIndex} disabled={paymentBankSaving || !bankSlots.length}
                  onChange={e => {
                    const i = Number(e.target.value);
                    setBankIndex(i);
                    setPaymentBank({ bankName: '', accountNumber: '', accountName: '', note: '', ...bankSlots[i] });
                  }}>
                  {bankSlots.map((bank, i) => <option key={i} value={i}>
                    บัญชี {i + 1}{activeBank === i ? ' (ใช้งานอยู่)' : ''}
                  </option>)}
                </select>
                <span className="text-xs font-normal">การบันทึกตรงนี้แก้เฉพาะข้อมูลบัญชีที่เลือก ไม่สลับบัญชีใน LINE</span>
              </label>
              <fieldset disabled={paymentBankSaving || !bankSlots.length || !isFullAdminRole(adminRole)} className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div className="block">
                  <span id="deposit-bank-label" className="block mb-1 text-xs font-bold text-[#334155]">ธนาคาร</span>
                  <BankPicker
                    key={bankIndex}
                    labelId="deposit-bank-label"
                    value={paymentBank.bankName}
                    onChange={bankName => setPaymentBank(p => ({ ...p, bankName }))}
                    payee
                  />
                  {paymentBank.bankName && !bankOf(paymentBank.bankName)?.autoSlip && (
                    <p className="m-0 mt-1.5 text-[13px] text-[#C81E1E]">ธนาคารเดิมไม่อยู่ในรายการที่รับเงินได้ กรุณาเลือกใหม่ก่อนบันทึก</p>
                  )}
                </div>
                <label className="block">
                  <span className="block mb-1 text-xs font-bold text-[#334155]">เลขบัญชี</span>
                  <input
                    type="text"
                    value={paymentBank.accountNumber}
                    onChange={(e) => setPaymentBank(p => ({ ...p, accountNumber: e.target.value }))}
                    placeholder="เช่น 123-4-56789-0"
                    inputMode="numeric"
                    className="w-full min-h-[44px] px-3 py-2 text-sm border border-[#C3CDDA] rounded-lg focus:outline-none focus:ring-2 focus:ring-[#4F46E5]/30"
                  />
                  {paymentBank.accountNumber && accountProblem(paymentBank.bankName, paymentBank.accountNumber) && (
                    <span role="alert" className="block mt-1.5 text-[13px] text-[#C81E1E]">{accountProblem(paymentBank.bankName, paymentBank.accountNumber)}</span>
                  )}
                </label>
                <label className="block sm:col-span-2">
                  <span className="text-xs font-bold text-[#334155]">ชื่อบัญชี</span>
                  <input
                    type="text"
                    value={paymentBank.accountName}
                    onChange={(e) => setPaymentBank(p => ({ ...p, accountName: e.target.value }))}
                    placeholder="เช่น สมชาย ใจดี"
                    className="mt-1 w-full px-3 py-2 text-sm border border-[#C3CDDA] rounded-lg focus:outline-none focus:ring-2 focus:ring-[#4F46E5]/30"
                  />
                </label>
                <label className="block sm:col-span-2">
                  <span className="text-xs font-bold text-[#334155]">หมายเหตุ (ถ้ามี)</span>
                  <input
                    type="text"
                    value={paymentBank.note}
                    onChange={(e) => setPaymentBank(p => ({ ...p, note: e.target.value }))}
                    placeholder="ข้อความเสริมใต้เลขบัญชี เช่น ชำระหมดค่าส่วนนี้"
                    className="mt-1 w-full px-3 py-2 text-sm border border-[#C3CDDA] rounded-lg focus:outline-none focus:ring-2 focus:ring-[#4F46E5]/30"
                  />
                </label>
              </fieldset>

              <div className="flex justify-end">
                <button
                  onClick={handleSavePaymentBank}
                  disabled={Boolean(paymentBankSaving || !bankSlots.length || !depositReady || !isFullAdminRole(adminRole))}
                  className={`px-4 py-2.5 rounded-lg text-sm font-bold text-white transition-all flex items-center gap-2 ${
                    paymentBankSaving || !depositReady ? 'bg-slate-500 cursor-not-allowed' : 'bg-[#4F46E5] hover:bg-[#4F46E5]'
                  }`}
                >
                  {paymentBankSaving ? <RefreshCw size={15} className="animate-spin" /> : <CheckCircle size={15} />}
                  {paymentBankSaving ? 'กำลังบันทึก...' : 'บันทึกบัญชีรับเงิน'}
                </button>
              </div>
            </div>
          )}

          {adminTab === 'bank' && adminRole === 'superadmin' && (
            <div className="bg-white border border-[#DCE3EC] border-t-[3px] border-t-[var(--page)] rounded-lg p-4 space-y-4">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 border-b border-[#DCE3EC] pb-3">
                <div className="flex items-center gap-2">
                  <ShieldAlert size={18} className="text-[#C81E1E]" />
                  <h3 className="text-base font-semibold text-[#0F172A]">PIN ยืนยันคำสั่งฉุกเฉิน</h3>
                </div>
                <span className="text-[12px] text-[#526077]">Super Admin เท่านั้น</span>
              </div>

              <div className="bg-[#FEF0F0] border border-[#F5B5B5] rounded-lg p-3 text-xs text-[#C81E1E] space-y-1">
                <p className="font-bold">การล้างระเบียนข้อมูล (Factory Reset) ไม่มีการสำรองข้อมูลและย้อนกลับไม่ได้</p>
                <p>ใช้ยืนยันการล้างข้อมูลทั้งระบบ ระบบจะไม่อนุญาตคำสั่งนี้จนกว่าจะตั้งค่า PIN (การโมฆะรอบและการแก้ผลเวลาไม่ต้องใช้ PIN แล้ว)</p>
                <p>PIN นี้ไม่เกี่ยวข้องกับรหัสผ่านของคุณ และจะถูกตรวจสอบบนเซิร์ฟเวอร์อีกครั้งก่อนดำเนินการ</p>
              </div>

              <label className="block">
                <span className="text-xs font-bold text-[#334155]">ตั้งค่า PIN (ตัวเลข 4 หลัก)</span>
                <input
                  type="password"
                  inputMode="numeric"
                  autoComplete="new-password"
                  value={dangerPin}
                  maxLength={4}
                  onChange={(e) => setDangerPin(e.target.value.replace(/[^\d]/g, '').slice(0, 4))}
                  placeholder="เช่น 5839"
                  className="mt-1 w-full px-3 py-2 text-sm border border-[#C3CDDA] rounded-lg focus:outline-none focus:ring-2 focus:ring-[#4F46E5]/30"
                />
              </label>

              <div className="flex justify-end">
                <button
                  onClick={handleSaveDangerPin}
                  disabled={dangerPinSaving}
                  className={`px-4 py-2.5 rounded-lg text-sm font-bold text-white transition-all flex items-center gap-2 ${
                    dangerPinSaving ? 'bg-slate-400 cursor-not-allowed' : 'bg-[#C81E1E] hover:bg-[#C81E1E]'
                  }`}
                >
                  {dangerPinSaving ? <RefreshCw size={15} className="animate-spin" /> : <ShieldAlert size={15} />}
                  {dangerPinSaving ? 'กำลังบันทึก...' : 'บันทึก PIN'}
                </button>
              </div>
            </div>
          )}

          {adminTab === 'broadcast' && (
            <div className="bg-white border border-[#DCE3EC] border-t-[3px] border-t-[var(--page)] rounded-lg p-4 space-y-4">
              {/* Target Group Selector (Applies to all actions in this tab) */}
              <div className="bg-[#EEF2FF] border border-[#C9CDFB] rounded-lg p-3 flex items-center justify-between flex-wrap gap-3">
                <div className="flex items-center gap-2">
                  <Users size={20} className="text-[#4F46E5]" />
                  <span className="text-sm font-semibold text-[#0F172A]">ส่งเข้ากลุ่ม</span>
                </div>
                <div className="w-full sm:w-80">
                  {groupSelector('broadcast-target', 'กลุ่มเป้าหมายการส่งข้อความ')}
                </div>
              </div>

              {/* SECTION 1: FIELD OPERATION & EMERGENCY HOTKEYS */}
              <div className="space-y-3">
                <div className="flex items-center justify-between border-b border-[#DCE3EC] pb-2">
                  <span className="text-sm font-semibold text-[#0F172A] font-heading flex items-center gap-1.5">
                    <span>1. คำสั่งด่วน</span>
                  </span>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
                  {/* Combined Rocket Launched + Final Call Card */}
                  <div className="bg-white border border-[#DCE3EC] rounded-lg p-3.5 space-y-2.5 flex flex-col justify-between">
                    <div className="space-y-1">
                      <div className="flex items-center justify-between gap-1 flex-wrap">
                        <span className="text-xs font-semibold text-[#0F172A] font-heading flex items-center gap-1">
                          <span>บั้งไฟออกแล้ว! (ปิดรับดวล)</span>
                        </span>
                        <span className="text-[12px] font-semibold px-2 py-0.5 bg-[#FDE9C0] text-[#92400E] rounded-md">
                          ปิดรับทันที
                        </span>
                      </div>
                    </div>
                    <div className="space-y-1.5">
                      <button disabled={!broadcastTargetGroup}
                        onClick={() => closeForLaunch(broadcastTargetGroup)}
                        style={{ backgroundColor: '#B45309', color: '#ffffff' }}
                        className="w-full py-2.5 px-3 bg-[#B45309] hover:bg-[#92400E] text-white rounded-lg text-xs font-semibold transition-all flex items-center justify-center gap-1.5 cursor-pointer"
                      >
                        <span className="text-white font-semibold">บั้งไฟออกแล้ว! (ปิดรับดวลทันที)</span>
                      </button>
                      <button
                        onClick={() => setAdminTab('next_rocket')}
                        className="w-full py-1.5 px-2.5 bg-white hover:bg-white text-[#92400E] border border-[#F3CB82] rounded-lg text-[12px] font-semibold transition-all flex items-center justify-center gap-1 cursor-pointer"
                      >
                        <Rocket size={12} className="text-[#92400E]" />
                        <span>เปิดบั้งไฟ (ลำถัดไป)</span>
                      </button>
                    </div>
                  </div>

                  {/* Void Round */}
                  <div className="bg-white border border-[#DCE3EC] rounded-lg p-3.5 space-y-2.5 flex flex-col justify-between">
                    <div className="space-y-1">
                      <div className="flex items-center justify-between">
                        <span className="text-xs font-semibold text-[#0F172A] font-heading">โมฆะรอบ</span>
                        <span className="text-[12px] font-bold px-2 py-0.5 bg-[#FDDADA] text-[#A31616] rounded-md">ฉุกเฉิน</span>
                      </div>
                    </div>
                    <button disabled={!broadcastTargetGroup}
                      onClick={async () => {
                        const roundLabel = activeRoundObj?.name || rocketName || 'โมฆะ';
                        const ok = await ask({
                          title: `โมฆะรอบ “${roundLabel}”`,
                          tone: 'danger',
                          body: 'ยกเลิกทุกแผลในรอบนี้และคืนเงินผู้เล่น 100% ย้อนกลับไม่ได้ และจะแจ้งเข้ากลุ่ม LINE',
                          confirmLabel: 'โมฆะและคืนเงิน',
                        });
                        if (!ok) return;
                        try {
                          const res = await runBackendFunction('adminBroadcastVoidRound', [broadcastTargetGroup]);
                          if (res && res.success === false) addToast(`ส่งไม่สำเร็จ: ${res.error || 'โควตาเต็ม'}`, 'warning');
                          else addToast('โมฆะรอบและคืนเงินแล้ว', 'success');
                        } catch (err) {
                          addToast(`โมฆะรอบไม่สำเร็จ: ${err.message || err}`, 'danger');
                        }
                      }}
                      className="w-full py-2 px-3 bg-[#C81E1E] hover:bg-[#C81E1E] text-white rounded-lg text-xs font-bold transition-all flex items-center justify-center gap-1.5 cursor-pointer"
                    >
                      <span>สั่งโมฆะรอบ & คืนแต้ม</span>
                    </button>
                  </div>

                  {/* Rule Guide */}
                  <div className="bg-white border border-[#DCE3EC] rounded-lg p-3.5 space-y-2.5 flex flex-col justify-between">
                    <div className="space-y-1">
                      <div className="flex items-center justify-between">
                        <span className="text-xs font-semibold text-[#0F172A] font-heading">คู่มือกติกา</span>
                        <span className="text-[12px] font-bold px-2 py-0.5 bg-[#E8EAFE] text-[#0F172A] rounded-md">กติกา</span>
                      </div>
                    </div>
                    <button disabled={!broadcastTargetGroup}
                      onClick={async () => {
                        try {
                          const res = await runBackendFunction('adminBroadcastRuleGuide', [broadcastTargetGroup]);
                          if (res && res.success === false) addToast(`ส่งไม่สำเร็จ: ${res.error || 'โควตาเต็ม'}`, 'warning');
                          else addToast('ส่งกติกาแล้ว', 'info');
                        } catch {
                          addToast('ส่งไม่สำเร็จ', 'danger');
                        }
                      }}
                      className="w-full py-2 px-3 bg-[#4F46E5] hover:bg-[#4F46E5] text-white rounded-lg text-xs font-bold transition-all flex items-center justify-center gap-1.5 cursor-pointer"
                    >
                      <span>ส่งคู่มือกติกาเข้ากลุ่ม</span>
                    </button>
                  </div>

                  {/* Daily Duel Summary */}
                  <div className="bg-white border border-[#DCE3EC] rounded-lg p-3.5 space-y-2.5 flex flex-col justify-between">
                    <div className="space-y-1">
                      <div className="flex items-center justify-between">
                        <span className="text-xs font-semibold text-[#0F172A] font-heading">สรุปผลประจำวัน</span>
                        <span className="text-[12px] font-bold px-2 py-0.5 bg-[#E8EAFE] text-[#0F172A] rounded-md">สรุปผล</span>
                      </div>
                    </div>
                    <div className="space-y-1.5">
                      <input
                        type="date"
                        value={summaryDay}
                        max={bangkokToday()}
                        onChange={(e) => { setSummaryDay(e.target.value); setSummaryPreview(null); }}
                        className="w-full py-1.5 px-2 bg-white border border-[#C9CDFB] rounded-lg text-[12px] font-bold text-[#0F172A]"
                      />
                      {summaryPreview?.target === broadcastTargetGroup && summaryPreview.day === summaryDay && (
                        <div className="bg-white border border-[#C9CDFB] rounded-lg p-2 space-y-1 max-h-40 overflow-y-auto">
                          {summaryPreview.rounds.length === 0 ? (
                            <p className="text-[12px] text-[#526077] text-center">ยังไม่มีคู่ดวลที่ตัดสินผลในวันนี้</p>
                          ) : (
                            summaryPreview.rounds.map((r) => (
                              <div key={r.key} className="flex items-center justify-between text-[12px] gap-2">
                                <span className="font-bold text-[#0F172A] truncate">{r.name}</span>
                                <span className="text-[#526077] shrink-0">{r.pairs} คู่ · ค่าธรรมเนียม {r.fees.toLocaleString()}</span>
                              </div>
                            ))
                          )}
                        </div>
                      )}
                      <button
                        disabled={summaryBusy || !broadcastTargetGroup || !summaryDay}
                        onClick={async () => {
                          setSummaryBusy(true);
                          try {
                            const res = await runBackendFunction('adminGetDailySummary', [summaryDay, broadcastTargetGroup]);
                            if (!res || res.success === false) {
                              addToast(`โหลดสรุปไม่สำเร็จ: ${res?.error || 'ไม่ทราบสาเหตุ'}`, 'warning');
                            } else {
                              const byRound = new Map();
                              for (const o of res.orders || []) {
                                const group = resultGroups.find(g => g.value === o.groupId);
                                if (!group || (broadcastTargetGroup !== 'ALL' && group.value !== broadcastTargetGroup)) continue;
                                const key = `${o.groupId}:${o.roundId || o.inFlightRoundId || o.rocketName || 'บั้งไฟสด'}`;
                                const name = o.settledRoundName || o.rocketName || 'บั้งไฟสด';
                                const r = byRound.get(key) || { key, name: `${group.label} · ${name}`, pairs: 0, fees: 0 };
                                r.pairs += 1;
                                r.fees += Number(o.commission) || 0;
                                byRound.set(key, r);
                              }
                              setSummaryPreview({ target: broadcastTargetGroup, day: summaryDay, rounds: [...byRound.values()] });
                            }
                          } catch {
                            addToast('โหลดสรุปไม่สำเร็จ', 'danger');
                          } finally {
                            setSummaryBusy(false);
                          }
                        }}
                        className="w-full py-1.5 px-2.5 bg-white hover:bg-white text-[#0F172A] border border-[#C9CDFB] rounded-lg text-[12px] font-semibold transition-all flex items-center justify-center gap-1 cursor-pointer disabled:opacity-60"
                      >
                        <span>ดูตัวอย่างสรุป</span>
                      </button>
                      <button
                        disabled={summaryBusy || !broadcastTargetGroup || !summaryDay}
                        onClick={async () => {
                          const ok = await ask({
                            title: `ส่งสรุปผลวันที่ ${summaryDay} ไปยัง ${destinationLabel}?`,
                            items: ['แต่ละกลุ่มเห็นเฉพาะคู่ดวลของกลุ่มตัวเอง ไม่มียอดเงิน', 'ส่งแล้วยกเลิกไม่ได้'],
                            confirmLabel: 'ส่งเข้ากลุ่ม',
                          });
                          if (!ok) return;
                          setSummaryBusy(true);
                          try {
                            const res = await runBackendFunction('adminBroadcastDailySummary', [summaryDay, broadcastTargetGroup]);
                            if (res && res.success === false) addToast(`ส่งไม่สำเร็จ: ${res.error || 'โควตาเต็ม'}`, 'warning');
                            else addToast(`ส่งสรุปผลประจำวันแล้ว (${res?.count ?? 0} คู่)`, 'info');
                          } catch {
                            addToast('ส่งไม่สำเร็จ', 'danger');
                          } finally {
                            setSummaryBusy(false);
                          }
                        }}
                        className="w-full py-2 px-3 bg-[#4F46E5] hover:bg-[#4F46E5] text-white rounded-lg text-xs font-bold transition-all flex items-center justify-center gap-1.5 cursor-pointer disabled:opacity-60"
                      >
                        <span>ส่งสรุปผลเข้ากลุ่ม</span>
                      </button>
                    </div>
                  </div>
                </div>
              </div>

              {/* SECTION 2: CUSTOM FIELD ANNOUNCEMENT */}
              <div className="space-y-3">
                <div className="flex items-center justify-between border-b border-[#DCE3EC] pb-2">
                  <span className="text-sm font-semibold text-[#0F172A] font-heading flex items-center gap-1.5">
                    <span>2. พิมพ์ประกาศ</span>
                  </span>
                </div>

                <div className="bg-[#F8FAFC] border border-[#DCE3EC] rounded-lg p-4 space-y-3">
                  {/* Quick Preset Buttons */}
                  <div className="space-y-1.5">
                    <span className="text-[12px] font-bold text-[#526077] block">ข้อความสำเร็จรูป</span>
                    <div className="flex flex-wrap gap-2">
                      {QUICK_MESSAGES.map((m) => (
                        <button
                          key={m.label}
                          onClick={() => setCustomBroadcastText(m.text)}
                          className={`min-h-[36px] px-3 py-1.5 border rounded-lg text-[13px] font-semibold cursor-pointer ${
                            customBroadcastText === m.text
                              ? 'bg-[#EEF2FF] border-[#4F46E5] text-[#4F46E5]'
                              : 'bg-white hover:bg-[#EEF2FF] border-[#DCE3EC] text-[#334155] hover:text-[#4F46E5]'
                          }`}
                        >
                          {m.label}
                        </button>
                      ))}
                    </div>
                  </div>

                  {/* Textarea Input */}
                  <div className="space-y-1">
                    <textarea
                      rows={customBroadcastText.includes('\n') ? 6 : 3}
                      value={customBroadcastText}
                      onChange={(e) => setCustomBroadcastText(e.target.value)}
                      placeholder="พิมพ์ข้อความที่ต้องการประกาศส่งตรงเข้ากลุ่ม LINE..."
                      className="w-full bg-white border border-[#DCE3EC] text-[#0F172A] px-3 py-2.5 rounded-lg text-sm leading-relaxed font-sans focus:ring-2 focus:ring-[#4F46E5]/30 focus:outline-none placeholder-slate-400"
                    />
                  </div>

                  {/* Action Buttons */}
                  <div className="flex justify-between items-center gap-3 flex-wrap">
                    <span className="text-[12px] text-[#64748B] font-sans">
                      ส่งไปยัง: <strong className="text-[#0F172A]">{destinationLabel}</strong>
                    </span>
                    <div className="flex gap-2">
                      {customBroadcastText && (
                        <button
                          onClick={() => setCustomBroadcastText('')}
                          className="px-3 py-1.5 border border-[#C3CDDA] text-[#334155] rounded-lg text-xs font-bold hover:bg-white transition-all"
                        >
                          ล้างข้อความ
                        </button>
                      )}
                      <button
                        disabled={!broadcastTargetGroup || isSendingBroadcast || !customBroadcastText.trim()}
                        onClick={async () => {
                          if (!customBroadcastText.trim()) return;
                          setIsSendingBroadcast(true);
                          try {
                            const res = await runBackendFunction('sendAdminMessageToLine', [broadcastTargetGroup, customBroadcastText.trim()]);
                            if (res && res.success === false) {
                              addToast(`ส่งไม่สำเร็จ: ${res.error || 'โควตาเต็ม'}`, 'warning');
                            } else {
                              addToast('ส่งประกาศเข้ากลุ่มแล้ว', 'success');
                              setCustomBroadcastText('');
                            }
                          } catch {
                            addToast('ส่งไม่สำเร็จ', 'danger');
                          } finally {
                            setIsSendingBroadcast(false);
                          }
                        }}
                        className="py-2 px-5 bg-[#4F46E5] hover:bg-[#4F46E5] disabled:opacity-40 text-white rounded-lg text-xs font-bold transition-all flex items-center gap-1.5"
                      >
                        <Megaphone size={14} />
                        <span>{isSendingBroadcast ? 'กำลังส่ง...' : 'ส่งประกาศเข้ากลุ่ม LINE'}</span>
                      </button>
                    </div>
                  </div>
                </div>
              </div>

              {/* SECTION 3: LINE GROUP CONNECTION & DIAGNOSTICS */}
              <div className="space-y-3">
                <div className="flex items-center justify-between border-b border-[#DCE3EC] pb-2">
                  <span className="text-sm font-semibold text-[#0F172A] font-heading flex items-center gap-1.5">
                    <span>3. การเชื่อมต่อกลุ่ม LINE</span>
                  </span>
                </div>

                <div className="bg-[#F8FAFC] border border-[#DCE3EC] rounded-lg p-4 space-y-3">
                  {/* Status Bar */}
                  <div className="flex items-center justify-between flex-wrap gap-2 pb-2 border-b border-[#DCE3EC]">
                    <div className="flex items-center gap-2">
                      <span className={`w-2.5 h-2.5 rounded-full ${activeGroupId ? 'bg-emerald-500' : 'bg-[#B45309]'}`}></span>
                      <span className="text-xs font-bold text-[#334155]">
                        กลุ่มที่ใช้งาน:
                      </span>
                      {activeGroupId ? (
                        <span className="px-2 py-0.5 bg-[#E6F8F0] border border-[#A3E3C6] text-[#047857] rounded font-mono text-[12px] font-bold">
                          {activeGroupId}
                        </span>
                      ) : (
                        <span className="px-2 py-0.5 bg-[#FFF7E6] border border-[#F3CB82] text-[#92400E] rounded text-[12px] font-bold">
                          ยังไม่มี Group ID หลัก
                        </span>
                      )}
                    </div>

                    <div className="flex items-center gap-2">
                      {activeGroupId && (
                        <button
                          onClick={async () => {
                            const ok = await ask({
                              title: 'เปลี่ยนกลุ่ม LINE ที่ใช้งาน',
                              body: 'ประกาศ กระดาน และสรุปผลจะถูกส่งเข้ากลุ่มใหม่นี้',
                              fields: [{
                                name: 'gid',
                                label: 'LINE Group ID',
                                defaultValue: activeGroupId,
                                validate: (v) => (v.trim().length > 5 ? null : 'Group ID สั้นเกินไป'),
                              }],
                              confirmLabel: 'บันทึก',
                            });
                            const gid = ok?.values.gid;
                            if (gid && gid !== activeGroupId) {
                              const set = await runBackendFunction('adminSetActiveGroupId', [gid.trim()]);
                              if (!set?.success) { addToast(set?.error || 'เปลี่ยนกลุ่มไม่สำเร็จ', 'danger'); return; }
                              const dash = await runBackendFunction('getDashboardData', []);
                              if (dash) { setActiveGroupId(dash.activeGroupId); setLineGroups(dash.lineGroups || []); }
                              addToast(`เปลี่ยน Group ID เป็น ...${gid.trim().slice(-8)}`, 'success');
                            }
                          }}
                          className="px-2.5 py-1 bg-white border border-[#DCE3EC] hover:bg-[#F1F5F9] text-[#334155] rounded-lg text-[12px] font-bold transition-all"
                        >
                          เปลี่ยน Group ID
                        </button>
                      )}
                      <button disabled={!activeGroupId}
                        onClick={async () => {
                          const testPushToastId = addToast('กำลังทดสอบส่ง Push...', 'info');
                          try {
                            const testRes = await runBackendFunction('adminTestPushGroupMessage', [activeGroupId]);
                            removeToast(testPushToastId);
                            if (testRes && testRes.success) {
                              addToast('ทดสอบส่ง Push สำเร็จ', 'success');
                            } else {
                              addToast(`ส่งไม่สำเร็จ: ${testRes?.error || 'โควตาเต็ม'}`, 'warning');
                            }
                          } catch {
                            removeToast(testPushToastId);
                            addToast('ส่งไม่สำเร็จ', 'danger');
                          }
                        }}
                        className="px-3 py-1 bg-[#047857] hover:bg-[#047857] text-white rounded-lg text-[12px] font-bold transition-all flex items-center gap-1"
                      >
                        <span>ทดสอบส่ง Push เข้ากลุ่ม</span>
                      </button>
                    </div>
                  </div>

                  {/* Auto Discover & Paste Bar */}
                  <div className="flex gap-2 flex-wrap sm:flex-nowrap pt-1">
                    <button
                      onClick={async () => {
                        try {
                          const res = await runBackendFunction('adminDiscoverGroupIds', []);
                          if (res && res.discovered && res.discovered.length > 0) {
                            const first = res.discovered[0];
                            addToast(`พบ Group ID: ...${first.id.slice(-6)}`, 'info');
                            const set = await runBackendFunction('adminSetActiveGroupId', [first.id]);
                            if (!set?.success) { addToast(set?.error || 'ตั้งค่าไม่สำเร็จ', 'danger'); return; }
                            const dash = await runBackendFunction('getDashboardData', []);
                            if (dash) { setActiveGroupId(dash.activeGroupId); setLineGroups(dash.lineGroups || []); }
                            addToast('ตั้งค่า Group ID สำเร็จ', 'success');
                          } else {
                            addToast('ไม่พบ Group ID ในระบบ', 'warning');
                          }
                        } catch {
                          addToast('ค้นหาไม่สำเร็จ', 'danger');
                        }
                      }}
                      className="py-2 px-3.5 bg-[#4F46E5] hover:bg-[#4F46E5] text-white text-xs font-bold rounded-lg transition-all whitespace-nowrap"
                    >
                      Auto Discover
                    </button>
                    <input
                      type="text"
                      placeholder="หรือวาง LINE Group ID ด้วยตนเอง (เช่น C1234567890abcdef...) แล้วกด Enter"
                      className="flex-1 bg-white border border-[#DCE3EC] text-[#334155] px-3 py-2 rounded-lg text-xs font-mono focus:outline-none focus:ring-2 focus:ring-[#4F46E5]/30"
                      onKeyDown={async (e) => {
                        if (e.key === 'Enter' && e.target.value.trim().length > 5) {
                          const gid = e.target.value.trim();
                          try {
                            const set = await runBackendFunction('adminSetActiveGroupId', [gid]);
                            if (!set?.success) { addToast(set?.error || 'ตั้งค่าไม่สำเร็จ', 'danger'); return; }
                            const dash = await runBackendFunction('getDashboardData', []);
                            if (dash) { setActiveGroupId(dash.activeGroupId); setLineGroups(dash.lineGroups || []); }
                            addToast(`ตั้งค่า Group ID สำเร็จ: ...${gid.slice(-8)}`, 'success');
                            e.target.value = '';
                          } catch(err) {
                            const errStr = err?.message || (typeof err === 'string' ? err : JSON.stringify(err)) || 'Error';
                            addToast(`Error: ${errStr}`, 'danger');
                          }
                        }
                      }}
                    />
                  </div>

                  <section className="text-xs space-y-2">
                    <h4 className="font-semibold">รออนุญาต ({pendingGroups.length})</h4>
                    <p>กลุ่มใหม่จะใช้บอทและรับประกาศได้เมื่อ Super Admin อนุญาตเท่านั้น ดูชื่อกลุ่มให้แน่ใจก่อนอนุญาต</p>
                    {pendingGroups.map(entry => {
                      const id = typeof entry === 'string' ? entry : entry.id;
                      const name = typeof entry === 'string' ? '' : (entry.name || '');
                      return <div key={id} className="flex flex-wrap items-center gap-2 rounded-lg border border-amber-300 bg-white p-3">
                        <div className="min-w-0 mr-auto">
                          <span className="font-bold text-[#0F172A] block">{name || 'ไม่ทราบชื่อกลุ่ม'}</span>
                          <code className="break-all text-[#64748B]">{id}</code>
                        </div>
                        {isFullAdminRole(adminRole) && <>
                          <button disabled={changingGroup} className="bg-[#4F46E5] text-white rounded-lg px-3 py-2" onClick={() => changeGroup(id, true, name)}>อนุญาต</button>
                          <button disabled={changingGroup} className="text-[#C81E1E] px-2 py-2" onClick={() => changeGroup(id, false, name)}>ออกจากกลุ่ม</button>
                        </>}
                      </div>;
                    })}
                    {blockedGroups.length > 0 && <>
                      <h4 className="font-semibold pt-1">ระงับแล้ว แต่บอทยังออกจากกลุ่มไม่สำเร็จ ({blockedGroups.length})</h4>
                      <p>บอทไม่ตอบและไม่ส่งข้อความเข้ากลุ่มเหล่านี้แล้ว กดลองใหม่เพื่อให้บอทออกจากกลุ่ม</p>
                      {blockedGroups.map(id => <div key={id} className="flex flex-wrap items-center gap-2 rounded-lg border border-[#DCE3EC] bg-white p-3">
                        <code className="break-all mr-auto text-[#64748B]">{id}</code>
                        {isFullAdminRole(adminRole) &&
                          <button disabled={changingGroup} className="text-[#C81E1E] px-2 py-2" onClick={() => changeGroup(id, false)}>ลองออกจากกลุ่มอีกครั้ง</button>}
                      </div>)}
                    </>}
                    {!isFullAdminRole(adminRole) && <p className="text-[#64748B]">อนุญาตหรือนำบอทออกจากกลุ่มได้เฉพาะ Super Admin และ Admin</p>}
                  </section>
                  {/* Connected Groups List */}
                  {lineGroups.length > 0 && (
                    <div className="pt-2">
                      <span className="text-[12px] font-bold text-[#64748B] block mb-1.5">
                        กลุ่ม LINE ทั้งหมดที่บอทเชื่อมต่อ ({lineGroups.length} กลุ่ม):
                      </span>
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                        {lineGroups.map((g, i) => (
                          <div key={g.id || i} className="p-2.5 bg-white border border-[#DCE3EC] rounded-lg flex items-center justify-between text-xs">
                            <div className="min-w-0">
                              <span className="font-bold text-[#0F172A] block truncate">{g.name || `กลุ่ม #${i + 1}`}</span>
                              <span className="text-[12px] text-[#64748B] font-mono block break-all">{g.id}</span>
                            </div>
                            {isFullAdminRole(adminRole) &&
                              <button disabled={changingGroup} className="text-[#C81E1E] shrink-0 p-2" onClick={() => changeGroup(g.id, false, g.name)}>ออกจากกลุ่ม</button>}
                          </div>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              </div>
            </div>
          )}

          {/* ── PLAYER EDIT MODAL (name + balance) ── */}
          {playerEditModal && (
            <div
              className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
              onClick={e => { if (e.target === e.currentTarget) setPlayerEditModal(null); }}
            >
              <div className="bg-white rounded-lg w-full max-w-md overflow-hidden">
                <div 
                  className="bg-[#4F46E5] bg-[#F8FAFC] px-6 py-4"
                  style={{ backgroundColor: '#0F172A', color: '#ffffff' }}
                >
                  <h3 className="font-bold text-base" style={{ color: '#ffffff' }}>แก้ไขข้อมูลผู้เล่น</h3>
                  <p className="text-xs mt-0.5 font-mono" style={{ color: '#e0f2fe' }}>{playerEditModal.player.id}</p>
                </div>
                <div className="px-6 py-5 space-y-4">
                  <div className="space-y-1.5">
                    <label className="text-xs font-bold text-[#334155] block">ชื่อผู้เล่น</label>
                    <input
                      type="text"
                      value={playerEditForm.name}
                      onChange={e => setPlayerEditForm(f => ({ ...f, name: e.target.value }))}
                      className="w-full px-3 py-2 border border-[#DCE3EC] rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-[#4F46E5]/30"
                    />
                  </div>
                  <div className="space-y-1.5">
                    <label className="text-xs font-bold text-[#334155] block">ยอดเครดิต</label>
                    <div className="flex items-center gap-2">
                      <button onClick={() => setPlayerEditForm(f => ({ ...f, balance: String(Math.max(0, (Number(f.balance) || 0) - 100)) }))} className="w-9 h-9 rounded-lg border border-[#DCE3EC] bg-[#F8FAFC] hover:bg-[#F1F5F9] font-bold text-[#334155] text-lg flex items-center justify-center transition-all">−</button>
                      <input
                        type="number"
                        min="0"
                        value={playerEditForm.balance}
                        onChange={e => setPlayerEditForm(f => ({ ...f, balance: e.target.value }))}
                        className="flex-1 px-3 py-2 border border-[#DCE3EC] rounded-lg text-sm font-mono text-center focus:outline-none focus:ring-2 focus:ring-[#4F46E5]/30"
                      />
                      <button onClick={() => setPlayerEditForm(f => ({ ...f, balance: String((Number(f.balance) || 0) + 100) }))} className="w-9 h-9 rounded-lg border border-[#DCE3EC] bg-[#F8FAFC] hover:bg-[#F1F5F9] font-bold text-[#334155] text-lg flex items-center justify-center transition-all">＋</button>
                    </div>
                    <p className="text-[12px] text-[#64748B]">ยอดปัจจุบัน: <strong>{playerEditModal.player.balance.toLocaleString()} pt</strong> → ยอดใหม่: <strong className="text-[#4F46E5]">{playerEditForm.balance.trim() === '' ? '—' : `${Number(playerEditForm.balance).toLocaleString()} pt`}</strong></p>
                  </div>
                </div>
                <div className="px-6 pb-5 flex gap-3">
                  <button onClick={() => setPlayerEditModal(null)} className="flex-1 px-4 py-2.5 border border-[#DCE3EC] text-[#334155] text-sm font-bold rounded-lg hover:bg-[#F8FAFC] transition-all">ยกเลิก</button>
                  <button
                    disabled={playerEditSaving || !playerEditForm.name.trim() || playerEditForm.balance.trim() === '' || !(Number(playerEditForm.balance) >= 0)}
                    onClick={async () => {
                      const p = playerEditModal.player;
                      const newBalance = Number(playerEditForm.balance);
                      const nameChanged = playerEditForm.name.trim() !== p.name;
                      const balChanged = newBalance !== p.balance;
                      // Setting a positive balance to 0 wipes the player's credit: say so first.
                      if (balChanged && newBalance === 0 && p.balance > 0) {
                        const sure = await ask({
                          title: `ล้างเครดิตของ ${p.name} เป็น 0?`,
                          tone: 'danger',
                          items: [`ยอดปัจจุบัน ${p.balance.toLocaleString()} pt จะหายทั้งหมด`, 'ระบบบันทึกการปรับยอดไว้ในประวัติ'],
                          typeToConfirm: 'ล้างเครดิต',
                          confirmLabel: 'ตั้งยอดเป็น 0',
                        });
                        if (!sure) return;
                      }
                      setPlayerEditSaving(true);
                      let nameSaved = false;
                      let savedName;
                      try {
                        let lastData = null;
                        if (nameChanged) {
                          lastData = await runBackendFunction('adminUpdatePlayerName', [p.id, playerEditForm.name.trim(), { accountId: p.accountId || '', registeredAt: p.registeredAt || 0 }]);
                          if (lastData && lastData.success === false) throw new Error(lastData.error || 'บันทึกชื่อไม่สำเร็จ');
                          nameSaved = true;
                          // The name the server stored, when it says.
                          savedName = (lastData && typeof lastData.name === 'string' && lastData.name) || playerEditForm.name.trim();
                        }
                        if (balChanged) {
                          // p.balance = what the admin saw; the server refuses if it moved since.
                          // The account opening it showed, so the edit cannot land on an
                          // account deleted and opened again meanwhile.
                          lastData = await runBackendFunction('adminSetPlayerBalance', [p.id, newBalance, playerEditForm.name.trim(), p.balance, { accountId: p.accountId || '', registeredAt: p.registeredAt || 0 }]);
                          if (lastData && lastData.success === false) {
                            // Unconfirmed (the answer was lost mid-save): the
                            // edit may have landed, so never say "unchanged";
                            // reload so the list shows what is stored.
                            if (lastData.uncertain) {
                              if (typeof window !== 'undefined' && typeof window.forceSyncFreshData === 'function') window.forceSyncFreshData();
                              throw new Error(lastData.error || 'ยังยืนยันผลการปรับยอดไม่ได้ ตรวจยอดและประวัติก่อนทำซ้ำ');
                            }
                            throw new Error(nameSaved
                              ? `บันทึกชื่อแล้ว แต่ยอดเครดิตยังไม่เปลี่ยน: ${lastData.error || 'ปรับยอดไม่สำเร็จ'}`
                              : (lastData.error || 'ปรับยอดไม่สำเร็จ'));
                          }
                        }
                        if (!nameChanged && !balChanged) lastData = await runBackendFunction('getDashboardData', []);
                        
                        // The ledger's figures, never the typed amount: what this
                        // edit set, and the balance now if another move landed
                        // after a late confirmation (R34-08).
                        const figures = balChanged ? editedBalance(lastData) : { setTo: null, current: null, listBalance: null };
                        // Only what was changed, as the server stored it: a
                        // balance-only edit leaves the name alone (R33-06).
                        setPlayers(prev => deduplicatePlayersList(applyPlayerEdit(prev, p.id, {
                          name: nameSaved ? savedName : undefined,
                          balance: balChanged && figures.listBalance !== null ? figures.listBalance : undefined,
                        })));
                        if (balChanged && figures.listBalance === null && typeof window !== 'undefined' && typeof window.forceSyncFreshData === 'function') window.forceSyncFreshData();
                        if (lastData && lastData.players) setPlayers(deduplicatePlayersList(lastData.players));
                        if (lastData && lastData.transactions) setTransactions(lastData.transactions);
                        setPlayerEditSaving(false);
                        setPlayerEditModal(null);
                        // The DM is sent in the background after the answer, so
                        // the toast says it was queued, not that it arrived.
                        const balData = balChanged ? lastData : null;
                        const dmNote = balData && balData.dmQueued ? ' · กำลังส่งแจ้งเตือนทาง LINE' : (balChanged ? ' · ผู้เล่นนี้ไม่มี LINE จึงไม่ได้ส่งแจ้งเตือน' : '');
                        const lateNote = balData && balData.confirmedLate
                          ? ' (ยืนยันผลหลังการเชื่อมต่อขัดข้อง ไม่ได้ส่งแจ้งเตือน LINE)' +
                            (figures.current !== null && figures.setTo !== null && figures.current !== figures.setTo ? ` · ยอดตอนนี้ ${figures.current.toLocaleString()} pt (มีรายการอื่นหลังการปรับนี้)` : '') +
                            (balData.sheetsPending ? ` · ส่งประวัติไป Google Sheets ไม่ได้ ${balData.sheetsPending} รายการ` : '')
                          : dmNote;
                        const whoName = nameSaved ? savedName : p.name;
                        addToast(balChanged
                          ? (figures.setTo !== null ? `ปรับเครดิต ${whoName} เป็น ${figures.setTo.toLocaleString()} pt${lateNote}` : `ปรับเครดิต ${whoName} แล้ว${lateNote} — กำลังโหลดยอดล่าสุด`)
                          : `อัปเดตข้อมูล ${p.name} สำเร็จ`, 'success');
                      } catch (err) {
                        setPlayerEditSaving(false);
                        addToast('' + (err.message || err), 'error');
                        // The name went through even though the credit did not: show it now, then reload.
                        if (nameSaved) setPlayers(prev => deduplicatePlayersList(applyPlayerEdit(prev, p.id, { name: savedName })));
                        if (nameSaved && typeof window !== 'undefined' && typeof window.forceSyncFreshData === 'function') window.forceSyncFreshData();
                      }
                    }}
                    className="flex-1 px-4 py-2.5 bg-[#4F46E5] hover:bg-[#4F46E5] disabled:opacity-40 text-white text-sm font-bold rounded-lg transition-all"
                  >
                    {playerEditSaving ? 'บันทึก...' : 'บันทึก'}
                  </button>
                </div>
              </div>
            </div>
          )}

          {/* ── BANK EDIT MODAL ── */}
          {bankEditModal && (
            <div
              className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
              onClick={(e) => { if (e.target === e.currentTarget) setBankEditModal(null); }}
            >
              <div className="bg-white rounded-lg w-full max-w-md max-h-full overflow-y-auto">
                {/* Modal Header */}
                <div 
                  className="bg-[#4F46E5] bg-[#F8FAFC] px-6 py-4"
                  style={{ backgroundColor: '#0F172A', color: '#ffffff' }}
                >
                  <h3 className="font-bold text-base" style={{ color: '#ffffff' }}>ลงทะเบียนบัญชีธนาคาร</h3>
                  <p className="text-xs mt-0.5" style={{ color: '#ccfbf1' }}>
                    {bankEditModal.player.name} · <span className="font-mono" style={{ color: '#99f6e4' }}>{bankEditModal.player.id.slice(0, 18)}…</span>
                  </p>
                </div>

                {/* Modal Body */}
                <div className="px-6 py-5 space-y-4">
                  <div className="p-3 bg-[#FFF7E6] border border-[#F3CB82] rounded-lg text-[#92400E] text-xs">
                    <strong>ตรวจสอบให้แน่ใจ:</strong> เลขบัญชีและชื่อบัญชีต้องตรงกับสลิปที่ผู้เล่นส่งมาเท่านั้น
                  </div>

                  {/* Bank name */}
                  <div className="space-y-1.5">
                    <span id="player-bank-label" className="text-xs font-bold text-[#334155] block">ธนาคาร</span>
                    <BankPicker
                      labelId="player-bank-label"
                      value={bankEditForm.bankName}
                      onChange={bankName => setBankEditForm(f => ({ ...f, bankName }))}
                    />
                  </div>

                  {/* Account number */}
                  <div className="space-y-1.5">
                    <label className="text-xs font-bold text-[#334155] block">เลขบัญชี (Account Number)</label>
                    <input
                      type="text"
                      inputMode="numeric"
                      placeholder="เช่น 890-1-23456-7"
                      value={bankEditForm.bankAccount}
                      onChange={e => setBankEditForm(f => ({ ...f, bankAccount: e.target.value }))}
                      className="w-full px-3 py-2 border border-[#DCE3EC] rounded-lg text-sm font-mono focus:outline-none focus:ring-2 focus:ring-[#4F46E5]/30"
                    />
                    {bankEditForm.bankAccount && accountProblem(bankEditForm.bankName, bankEditForm.bankAccount) && (
                      <p className="m-0 text-[13px] text-[#C81E1E]">{accountProblem(bankEditForm.bankName, bankEditForm.bankAccount)}</p>
                    )}
                  </div>

                  {/* Account holder name */}
                  <div className="space-y-1.5">
                    <label className="text-xs font-bold text-[#334155] block">ชื่อเจ้าของบัญชี</label>
                    <input
                      type="text"
                      placeholder="เช่น Somchai Jongcharoen"
                      value={bankEditForm.accountName}
                      onChange={e => setBankEditForm(f => ({ ...f, accountName: e.target.value }))}
                      className="w-full px-3 py-2 border border-[#DCE3EC] rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-[#4F46E5]/30"
                    />
                  </div>
                </div>

                {/* Modal Footer */}
                <div className="px-6 pb-5 flex gap-3">
                  <button
                    onClick={() => setBankEditModal(null)}
                    className="flex-1 px-4 py-2.5 border border-[#DCE3EC] text-[#334155] text-sm font-bold rounded-lg hover:bg-[#F8FAFC] transition-all"
                  >
                    ยกเลิก
                  </button>
                  <button
                    disabled={Boolean(bankEditSaving || !bankEditForm.bankName || accountProblem(bankEditForm.bankName, bankEditForm.bankAccount) || !bankEditForm.accountName.trim())}
                    onClick={async () => {
                      if (!bankEditForm.bankName || accountProblem(bankEditForm.bankName, bankEditForm.bankAccount) || !bankEditForm.accountName.trim()) return;
                      const p = bankEditModal.player;
                      const ok = await ask({
                        title: `บันทึกบัญชีของ ${p.name}: ตรวจให้ถูกต้อง`,
                        body: (
                          <AccountSummary
                            bankName={bankEditForm.bankName}
                            accountNumber={bankEditForm.bankAccount}
                            accountName={bankEditForm.accountName}
                            previous={p.bankAccount}
                            note="ใช้โอนเงินให้ผู้เล่นคนนี้"
                          />
                        ),
                        confirmLabel: 'ถูกต้อง บันทึก',
                        cancelLabel: 'กลับไปแก้',
                      });
                      if (!ok) return;
                      setBankEditSaving(true);
                      try {
                        const data = await runBackendFunction('adminSetPlayerBank', [p.id, bankEditForm.bankName, bankEditForm.bankAccount, bankEditForm.accountName, { accountId: p.accountId || '', registeredAt: p.registeredAt || 0 }]);
                        // A refusal can come back as a normal answer (account
                        // opened again, page needs a reload): nothing was saved.
                        if (data && data.success === false) throw new Error(data.error || 'บันทึกบัญชีธนาคารไม่สำเร็จ');
                        setPlayers(prev => deduplicatePlayersList(prev.map(pl =>
                          pl.id === p.id
                            ? { ...pl, bankName: bankEditForm.bankName, bankAccount: bankEditForm.bankAccount, accountName: bankEditForm.accountName }
                            : pl
                        )));
                        if (data && data.players) setPlayers(deduplicatePlayersList(data.players));
                        setBankEditSaving(false);
                        setBankEditModal(null);
                        addToast(`บันทึกบัญชีธนาคารของ ${p.name} สำเร็จ`, 'success');
                      } catch (err) {
                        setBankEditSaving(false);
                        addToast('เกิดข้อผิดพลาด:' + (err.message || err), 'error');
                      }
                    }}
                    className="flex-1 px-4 py-2.5 text-white text-sm font-bold rounded-lg transition-all disabled:cursor-not-allowed"
                    style={{ 
                      backgroundColor: (bankEditSaving || !bankEditForm.bankName || accountProblem(bankEditForm.bankName, bankEditForm.bankAccount) || !bankEditForm.accountName.trim()) ? '#94a3b8' : '#0f766e', 
                      color: '#ffffff' 
                    }}
                  >
                    {bankEditSaving ? 'กำลังบันทึก...' : 'บันทึกบัญชี'}
                  </button>
                </div>
              </div>
            </div>
          )}

          {/* ── CREATE PLAYER MODAL ── */}
          {createPlayerModal && (
            <div
              className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
              onClick={e => { if (e.target === e.currentTarget) setCreatePlayerModal(false); }}
            >
              <div className="bg-white rounded-lg w-full max-w-md overflow-hidden">
                <div 
                  className="bg-[#4F46E5] bg-[#F8FAFC] px-6 py-4"
                  style={{ backgroundColor: '#0F172A', color: '#ffffff' }}
                >
                  <h3 className="font-bold text-base" style={{ color: '#ffffff' }}>＋ เพิ่มผู้เล่นใหม่</h3>
                  <p className="text-xs mt-0.5" style={{ color: '#ccfbf1' }}>สร้างบัญชีผู้เล่นใหม่ในระบบ</p>
                </div>
                <div className="px-6 py-5 space-y-4">
                  <div className="p-3 bg-[#EEF2FF] border border-[#C9CDFB] rounded-lg text-[#0F172A] text-xs">
                    <strong>วิธีหา LINE ID:</strong> ให้ผู้เล่นส่งข้อความมาใน LINE OA ก่อน แล้วดู ID ในหน้า LINE Chat ของแดชบอร์ดนี้
                  </div>
                  <div className="space-y-1.5">
                    <label className="text-xs font-bold text-[#334155] block">LINE User ID หรือรหัส PL <span className="text-[#C81E1E]">*</span></label>
                    <input
                      type="text"
                      placeholder="U1234567890abcdef... หรือ PL123456"
                      value={createPlayerForm.lineId}
                      onChange={e => setCreatePlayerForm(f => ({ ...f, lineId: e.target.value }))}
                      className="w-full px-3 py-2 border border-[#DCE3EC] rounded-lg text-sm font-mono focus:outline-none focus:ring-2 focus:ring-[#4F46E5]/30"
                    />
                  </div>
                  <div className="space-y-1.5">
                    <label className="text-xs font-bold text-[#334155] block">ชื่อผู้เล่น <span className="text-[#C81E1E]">*</span></label>
                    <input
                      type="text"
                      placeholder="ชื่อ-นามสกุล หรือชื่อเล่น"
                      value={createPlayerForm.name}
                      onChange={e => setCreatePlayerForm(f => ({ ...f, name: e.target.value }))}
                      className="w-full px-3 py-2 border border-[#DCE3EC] rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-[#4F46E5]/30"
                    />
                  </div>
                  <div className="space-y-1.5">
                    <label className="text-xs font-bold text-[#334155] block">เครดิตเริ่มต้น (pt)</label>
                    <input
                      type="number"
                      min="0"
                      value={createPlayerForm.balance}
                      onChange={e => setCreatePlayerForm(f => ({ ...f, balance: Math.max(0, Number(e.target.value)) }))}
                      className="w-full px-3 py-2 border border-[#DCE3EC] rounded-lg text-sm font-mono focus:outline-none focus:ring-2 focus:ring-[#4F46E5]/30"
                    />
                  </div>
                </div>
                <div className="px-6 pb-5 flex gap-3">
                  <button onClick={() => setCreatePlayerModal(false)} className="flex-1 px-4 py-2.5 border border-[#DCE3EC] text-[#334155] text-sm font-bold rounded-lg hover:bg-[#F8FAFC] transition-all">ยกเลิก</button>
                  <button
                    disabled={createPlayerSaving || !createPlayerForm.lineId.trim() || !createPlayerForm.name.trim()}
                    onClick={async () => {
                      setCreatePlayerSaving(true);
                      const { lineId, name, balance } = createPlayerForm;
                      const avatars = ['🐉','🐯','🦅','🦁','🐻','🐼','🦊','🦉'];
                      try {
                        const data = await runBackendFunction('adminCreatePlayer', [lineId.trim(), name.trim(), balance]);
                        // Only a confirmed success is shown as one: a refused or
                        // failed create must not add a row that does not exist.
                        if (!data || data.success !== true) {
                          // Unconfirmed: the player may exist now. Reload the list.
                          if (data && (data.partial || data.uncertain) && typeof window !== 'undefined' && typeof window.forceSyncFreshData === 'function') window.forceSyncFreshData();
                          throw new Error((data && data.error) || 'สร้างบัญชีไม่สำเร็จ');
                        }
                        const made = data.player || {};
                        if (data.players) setPlayers(deduplicatePlayersList(data.players));
                        else setPlayers(prev => deduplicatePlayersList([...prev, { id: made.shortId || lineId.trim(), shortId: made.shortId, lineUserId: made.lineUserId || '', name: name.trim(), balance: Number(made.balance) || 0, bankName: '', bankAccount: '', accountName: '', avatar: avatars[prev.length % avatars.length] }]));
                        setCreatePlayerSaving(false);
                        setCreatePlayerModal(false);
                        addToast(`สร้างบัญชี ${name} (${made.shortId || lineId.trim()}) สำเร็จ${data.confirmedLate ? ' (ยืนยันผลหลังการเชื่อมต่อขัดข้อง)' : ''}${data.sheetsPending ? ` · ส่งประวัติไป Google Sheets ไม่ได้ ${data.sheetsPending} รายการ` : ''}`, 'success');
                      } catch (err) {
                        setCreatePlayerSaving(false);
                        addToast('' + (err.message || err), 'error');
                      }
                    }}
                    className="flex-1 px-4 py-2.5 text-white text-sm font-bold rounded-lg transition-all disabled:cursor-not-allowed"
                    style={{ 
                      backgroundColor: (createPlayerSaving || !createPlayerForm.lineId.trim() || !createPlayerForm.name.trim()) ? '#94a3b8' : '#0f766e', 
                      color: '#ffffff' 
                    }}
                  >
                    {createPlayerSaving ? 'กำลังสร้าง...' : 'สร้างบัญชี'}
                  </button>
                </div>
              </div>
            </div>
          )}

          {/* ── DELETE CONFIRM MODAL ── */}
          {confirmDelete && (
            <div
              className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4"
              onClick={e => { if (e.target === e.currentTarget) setConfirmDelete(null); }}
            >
              <div className="bg-white rounded-lg w-full max-w-sm overflow-hidden">
                <div className="bg-[#C81E1E] px-6 py-4">
                  <h3 className="text-white font-bold text-base">ยืนยันการลบผู้เล่น</h3>
                </div>
                <div className="px-6 py-5 space-y-3">
                  <div className="flex items-center gap-3 p-3 bg-[#FEF0F0] border border-[#F5B5B5] rounded-lg">
                    <span className="text-3xl">{confirmDelete.player.avatar}</span>
                    <div>
                      <div className="font-bold text-[#0F172A]">{confirmDelete.player.name}</div>
                      <div className="text-xs text-[#526077] font-mono">{confirmDelete.player.id}</div>
                      <div className="text-xs font-bold text-[#C81E1E] mt-0.5">เครดิตคงเหลือ: {confirmDelete.player.balance.toLocaleString()} pt</div>
                    </div>
                  </div>
                  <p className="text-sm text-[#334155]">การลบนี้จะ<strong>ลบข้อมูลผู้เล่นทั้งหมด</strong>ออกจากฐานข้อมูลทันที และไม่สามารถกู้คืนได้</p>
                </div>
                <div className="px-6 pb-5 flex gap-3">
                  <button onClick={() => setConfirmDelete(null)} className="flex-1 px-4 py-2.5 border border-[#DCE3EC] text-[#334155] text-sm font-bold rounded-lg hover:bg-[#F8FAFC] transition-all">ยกเลิก</button>
                  <button
                    disabled={deleteSaving}
                    onClick={async () => {
                      setDeleteSaving(true);
                      const p = confirmDelete.player;
                      try {
                        const data = await runBackendFunction('adminDeletePlayer', [p.id, { accountId: p.accountId || '', registeredAt: p.registeredAt || 0 }]);
                        if (data && data.success === false) throw new Error(data.error || 'ลบผู้เล่นไม่สำเร็จ');
                        setPlayers(prev => deduplicatePlayersList(prev.filter(pl => pl.id !== p.id)));
                        if (data && data.players) setPlayers(deduplicatePlayersList(data.players));
                        setDeleteSaving(false);
                        setConfirmDelete(null);
                        addToast(`ลบบัญชี ${p.name} สำเร็จ`, 'info');
                      } catch (err) {
                        setDeleteSaving(false);
                        addToast('' + (err.message || err), 'error');
                      }
                    }}
                    className="flex-1 px-4 py-2.5 bg-[#C81E1E] hover:bg-[#C81E1E] disabled:opacity-40 text-white text-sm font-bold rounded-lg transition-all"
                  >
                    {deleteSaving ? 'กำลังลบ...' : 'ยืนยันลบ'}
                  </button>
                </div>
              </div>
            </div>
          )}

          {/* ── TRANSACTION DETAIL & SLIP PREVIEW MODAL ── */}
          {txDetailModal && (
            <SlipReviewModal
              key={txDetailModal.id}
              tx={txDetailModal}
              run={runBackendFunction}
              onClose={() => setTxDetailModal(null)}
              onApprove={(id, amount, ref, confirmed) => { handleAdminApproveReview(id, amount, ref, confirmed); setTxDetailModal(null); }}
              onReject={(id, reason) => { handleAdminRejectReview(id, reason); setTxDetailModal(null); }}
              onRescanned={(res) => {
                setTxDetailModal(null);
                addToast(`ตรวจสลิปผ่าน เติม ${Number(res.amount).toLocaleString()} pt แล้ว (เลขอ้างอิง ${res.refCode})`, 'success');
                if (typeof window !== 'undefined' && typeof window.forceSyncFreshData === 'function') window.forceSyncFreshData();
              }}
            />
          )}

          </div>
        </main>
      </div>

      {/* Dynamic Settle Outcome Result Report Popup Overlay Modal - Cloud PMS Style */}
      {settlementResult && (
        <div className="fixed inset-0 bg-[#0F172A]/50 flex items-center justify-center z-[99999] p-4 font-sans">
          <div className="bg-white rounded-lg border border-[#DCE3EC] p-6 max-w-md w-full text-[#0F172A] space-y-4 max-h-[90vh] overflow-y-auto">
            <div className="text-center space-y-2">
              <div className="w-12 h-12 bg-[#EEF2FF] text-[#4F46E5] rounded-lg flex items-center justify-center mx-auto border border-[#C9CDFB]">
                <Cloud size={28} />
              </div>
              <h3 className="text-lg font-semibold text-[#0F172A] font-heading">
                สรุปผลการจับเวลาบั้งไฟ ({settlementResult.rocketName || 'ค่ายบั้งไฟ'})
              </h3>
              <p className="text-xs text-[#526077]">ผลการบินเทียบกับช่วงราคาช่าง</p>
            </div>
            
            <div className="grid grid-cols-2 gap-3 bg-[#F8FAFC] p-4 rounded-lg border border-[#E8EDF3] text-center font-mono">
              <div className="space-y-0.5">
                <span className="text-[12px] text-[#526077] block font-sans">เวลาบินจริง</span>
                <span className="text-2xl font-semibold text-[#0F172A] font-mono">{(settlementResult.finalTime || 0).toFixed(2)}s</span>
              </div>
              <div className="border-l border-[#DCE3EC] space-y-0.5">
                <span className="text-[12px] text-[#526077] block font-sans">ช่วงราคาช่าง</span>
                <span className="text-lg font-semibold text-[#92400E] font-mono">
                  {settlementResult.targetMin || 330} - {settlementResult.targetMax || 380}s
                </span>
              </div>
            </div>

            <div className={`p-3 rounded-lg border text-center font-bold text-sm ${
              settlementResult.outcome === 'LOW' 
                ? 'bg-[#EEF2FF] border-[#C9CDFB] text-[#4F46E5]' 
                : settlementResult.outcome === 'HIGH'
                ? 'bg-[#FEF0F0] border-[#F5B5B5] text-[#C81E1E]'
                : 'bg-[#FFF7E6] border-[#F3CB82] text-[#92400E]'
            }`}>
              ผลตัดสินฝั่งชนะ: {
                settlementResult.outcome === 'LOW' 
                  ? 'ฝั่งต่ำ'
                  : settlementResult.outcome === 'HIGH'
                  ? 'ฝั่งสูง'
                  : 'เสมอ (ในราคาช่าง)'
              }
            </div>

            <div className="space-y-2">
              <span className="text-xs font-bold text-[#334155] block">บิลที่ได้รับการชำระรางวัล ({(settlementResult.payouts || []).length}):</span>
              <div className="space-y-1.5 max-h-32 overflow-y-auto pr-1">
                {(!settlementResult.payouts || settlementResult.payouts.length === 0) ? (
                  <p className="text-xs text-[#64748B] italic text-center py-2">ไม่มีแผลจับคู่ในรอบนี้</p>
                ) : (
                  settlementResult.payouts.map(p => (
                    <div key={p.orderNumber} className="flex justify-between items-center text-xs p-2 bg-[#F8FAFC] border border-[#E8EDF3] rounded-lg">
                      <span className="font-mono font-bold text-[#334155]">Order #{p.orderNumber}</span>
                      <span className="text-[#334155] font-bold">{p.winnerName ? p.winnerName.split(' ')[0] : 'ผู้ชนะ'} Win</span>
                      <span className="font-mono font-bold text-[#047857]">+{p.payout} pt</span>
                    </div>
                  ))
                )}
              </div>
            </div>

            <button
              onClick={() => {
                setSettlementResult(null);
              }}
              className="w-full py-2.5 bg-[#4F46E5] hover:bg-[#4F46E5] text-white rounded-lg text-xs font-bold transition-all flex items-center justify-center gap-1.5 cursor-pointer"
            >
              <CheckCircle size={14} />
              ปิดหน้าต่างและเริ่มรอบใหม่
            </button>
          </div>
        </div>
      )}

    </div>
  );
}

// -------------------------------------------------------------
// SECURE PLAYER STATEMENT CONSOLE
// -------------------------------------------------------------
function PlayerDashboard({ player, transactions, bets, playerUserId, players }) {
  const [activeTab, setActiveTab] = useState('statement'); // 'statement' | 'bets'

  return (
    <div className="w-full max-w-4xl min-h-screen p-4 md:p-6 flex flex-col font-sans text-slate-800 bg-slate-50">
      {/* Brand Header - Cloud PMS Style */}
      <header className="mb-6 flex justify-between items-center border-b border-slate-200 pb-4 bg-white p-4 rounded-xl">
        <div className="flex items-center gap-3">
          <div className="w-10 h-10 rounded-xl bg-sky-600 flex items-center justify-center text-white">
            <Cloud size={20} />
          </div>
          <div>
            <h1 className="text-lg font-black tracking-tight text-slate-900 uppercase font-heading">
              Bang Fai Commander
            </h1>
            <p className="text-[10px] text-slate-500">ระบบตรวจสอบรายการเดินบัญชีผู้เล่นรายบุคคล (Player Statement Console)</p>
          </div>
        </div>
        <span className="px-2.5 py-0.5 rounded-full text-[9px] font-extrabold uppercase bg-sky-50 text-sky-700 border border-sky-200">
          Player View
        </span>
      </header>

      {/* Main Grid */}
      <div className="grid grid-cols-1 md:grid-cols-3 gap-6 flex-grow">
        {/* Left Card: Account Summary */}
        <div className="md:col-span-1 space-y-4">
          <div className="p-5 bg-gradient-to-br from-sky-700 to-sky-900 text-white rounded-xl border border-sky-800">
            <span className="text-[10px] uppercase font-bold tracking-wider opacity-80 block">เครดิตทั้งหมด (Balance)</span>
            <span className="text-3xl font-black mt-2 block font-mono">
              {player.balance.toLocaleString('th-TH', { minimumFractionDigits: 2 })} <span className="text-sm font-bold opacity-80">แต้ม</span>
            </span>
            <div className="mt-4 pt-4 border-t border-white/10 space-y-2 text-xs font-sans">
              <div className="flex justify-between">
                <span className="opacity-80">ชื่อผู้เล่น:</span>
                <span className="font-bold">{player.name}</span>
              </div>
              <div className="flex justify-between">
                <span className="opacity-80">LINE ID:</span>
                <span className="font-mono">{playerUserId}</span>
              </div>
            </div>
          </div>

          <div className="bg-white p-5 rounded-xl border border-slate-200 space-y-3">
            <h3 className="text-xs font-black text-slate-700 uppercase tracking-widest border-b border-slate-100 pb-2">ข้อมูลธนาคารรับเงินโอนคืน</h3>
            <div className="space-y-2 text-xs font-semibold">
              <div>
                <span className="text-slate-400 block text-[10px]">ธนาคาร:</span>
                <span className="font-bold text-slate-700">{player.bankName || '-'}</span>
              </div>
              <div>
                <span className="text-slate-400 block text-[10px]">เลขที่บัญชี:</span>
                <span className="font-mono font-bold text-slate-700">{player.bankAccount || '-'}</span>
              </div>
              <div>
                <span className="text-slate-400 block text-[10px]">ชื่อบัญชี:</span>
                <span className="font-bold text-slate-700">{player.accountName || '-'}</span>
              </div>
            </div>
          </div>
        </div>

        {/* Right Area: Tabs and details */}
        <div className="md:col-span-2 flex flex-col bg-white rounded-xl border border-slate-200 overflow-hidden h-[600px]">
          {/* Tab switches */}
          <div className="flex border-b border-slate-200 bg-slate-50 text-xs font-bold text-slate-500">
            <button
              onClick={() => setActiveTab('statement')}
              className={`flex-1 py-3 border-b-2 text-center transition-all cursor-pointer ${
                activeTab === 'statement' ? 'border-sky-600 text-sky-700 bg-white font-black' : 'border-transparent hover:text-slate-700'
              }`}
            >
              ประวัติการเงิน ({transactions.length})
            </button>
            <button
              onClick={() => setActiveTab('bets')}
              className={`flex-1 py-3 border-b-2 text-center transition-all cursor-pointer ${
                activeTab === 'bets' ? 'border-sky-600 text-sky-700 bg-white font-black' : 'border-transparent hover:text-slate-700'
              }`}
            >
              รายการดวลบั้งไฟ ({bets.length})
            </button>
          </div>

          {/* Tab Content Panel */}
          <div className="p-4 flex-grow overflow-y-auto min-h-0 bg-white">
            {activeTab === 'statement' && (
              <div className="space-y-3">
                {transactions.length === 0 ? (
                  <div className="text-center py-12 text-slate-400 text-xs italic">ไม่มีประวัติการทำรายการโอนเงิน</div>
                ) : (
                  transactions.slice().reverse().map(t => {
                    const isWithdrawal = isWithdrawalTx(t);
                    const amountVal = isWithdrawal ? t.requestedAmount : t.actualAmount;
                    const amountText = (isWithdrawal ? '-' : '+') + amountVal.toLocaleString();
                    return (
                      <div key={t.id} className="p-3.5 border border-slate-100 rounded-xl flex items-center justify-between hover:border-slate-200 transition-all font-sans">
                        <div className="space-y-1">
                          <span className={`text-[10px] font-bold px-2 py-0.5 rounded-full ${
                            !isWithdrawal ? 'bg-sky-50 text-sky-700 border border-sky-100' : 'bg-slate-100 text-slate-600 border border-slate-200'
                          }`}>
                            {!isWithdrawal ? 'ฝากเงิน' : 'จ่ายเงิน'}
                          </span>
                          <span className="text-[10px] font-mono text-slate-400 block mt-1">Ref: {t.slipRef || '-'}</span>
                          <span className="text-[9px] text-slate-400 block">{txStamp(t)}</span>
                        </div>
                        <div className="text-right space-y-1.5">
                          <span className={`text-sm font-black font-mono block ${!isWithdrawal ? 'text-sky-600' : 'text-slate-600'}`}>
                            {amountText} บาท
                          </span>
                          <span className={`text-[9.5px] px-2 py-0.5 rounded-md font-bold uppercase block w-max ml-auto ${
                            t.status === 'success' ? 'bg-emerald-50 text-emerald-700 border border-emerald-100' :
                            t.status === 'escalated' ? 'bg-amber-50 text-amber-700 border border-amber-100' :
                            t.status === 'rejected' ? 'bg-rose-50 text-rose-700 border border-rose-100' :
                            'bg-slate-50 text-slate-500'
                          }`}>
                            {t.status === 'success' ? 'สแกนผ่าน' :
                             t.status === 'escalated' ? 'รอรีวิวมือ' :
                             t.status === 'rejected' ? 'ปฏิเสธ' :
                             t.status === 'reserved' ? 'จองยอด รอโอน' : t.status}
                          </span>
                        </div>
                      </div>
                    );
                  })
                )}
              </div>
            )}

            {activeTab === 'bets' && (
              <div className="space-y-3">
                {bets.length === 0 ? (
                  <div className="text-center py-12 text-slate-400 text-xs italic font-sans">ไม่มีประวัติการส่งข้อมูลดวลเวลาบั้งไฟ</div>
                ) : (
                  bets.slice().reverse().map(b => {
                    const isOrderLow = b.side === 'low';
                    const lowId = b.playerLowId || (isOrderLow ? (b.creatorId || b.creatorLineUserId) : (b.matcherId || b.matcherLineUserId));
                    const isLow = lowId === playerUserId || (isOrderLow && (b.creatorId === playerUserId || b.creatorLineUserId === playerUserId));
                    const sideText = isLow ? 'ฝั่งต่ำ' : 'ฝั่งสูง';
                    const lowName = b.playerLowName || (isOrderLow ? b.creatorName : b.matcherName);
                    const highName = b.playerHighName || (!isOrderLow ? b.creatorName : b.matcherName);
                    const opponentText = isLow ? highName : lowName;
                    const opponentId = isLow 
                      ? (b.playerHighId || (!isOrderLow ? (b.creatorId || b.creatorLineUserId) : (b.matcherId || b.matcherLineUserId)))
                      : (b.playerLowId || (isOrderLow ? (b.creatorId || b.creatorLineUserId) : (b.matcherId || b.matcherLineUserId)));
                    
                    let payoutBadge = 'รอจับคู่';
                    let payoutColor = 'bg-slate-100 text-slate-500 border border-slate-200';
                    
                    if (b.status === 'resolved') {
                      if (b.winnerName) {
                        const myName = players.find(p => p.id === playerUserId)?.name || '';
                        const won = b.winnerName.split(' ')[0] === myName.split(' ')[0];
                        payoutBadge = won ? 'ชนะ' : 'แพ้';
                        payoutColor = won ? 'bg-emerald-50 text-emerald-700 border border-emerald-100' : 'bg-rose-50 text-rose-700 border border-rose-100';
                      } else {
                        payoutBadge = 'จบแล้ว';
                        payoutColor = 'bg-slate-100 text-slate-600';
                      }
                    } else if (b.status === 'matched') {
                      payoutBadge = 'จับคู่แล้ว';
                      payoutColor = 'bg-sky-50 text-sky-700 border border-sky-100';
                    }

                    return (
                      <div key={b.id} className="p-3.5 border border-slate-100 rounded-xl space-y-2 hover:border-slate-200 transition-all font-sans">
                        <div className="flex justify-between items-center">
                          <span className="text-xs font-mono font-bold text-slate-700">Order #{b.orderNumber}</span>
                          <span className={`text-[9.5px] px-2 py-0.5 rounded-md font-bold ${payoutColor}`}>
                            {payoutBadge}
                          </span>
                        </div>
                        <div className="grid grid-cols-3 gap-2 text-xs font-semibold">
                          <div>
                            <span className="text-slate-400 text-[9px] block">คุณเลือก:</span>
                            <span className={`font-bold ${isLow ? 'text-sky-600' : 'text-rose-600'}`}>{sideText}</span>
                          </div>
                          <div>
                            <span className="text-slate-400 text-[9px] block">ยอดเดิมพัน:</span>
                            <span className="font-mono text-slate-700">{b.amount} แต้ม</span>
                          </div>
                          <div className="text-right">
                            <span className="text-slate-400 text-[9px] block">วันเวลา:</span>
                            <span className="text-[10px] text-slate-500 font-mono">{b.timestamp.split(' ')[1] || b.timestamp}</span>
                          </div>
                        </div>
                        {opponentText && (
                          <div className="text-[10px] text-slate-500 pt-1.5 border-t border-slate-50 flex justify-between font-sans">
                            <span>
                              คู่ดวล: <strong className="text-slate-700">{opponentText}</strong>
                              {opponentId && <span className="ml-1 text-[9px] px-1.5 py-0.5 bg-slate-100 border border-slate-200 rounded text-slate-500 font-mono">ID: {opponentId}</span>}
                            </span>
                            {b.finalTime !== undefined && (
                              <span>เวลาบั้งไฟ: <strong className="text-slate-700">{b.finalTime}s</strong></span>
                            )}
                          </div>
                        )}
                      </div>
                    );
                  })
                )}
              </div>
            )}

          </div>
        </div>
      </div>
    </div>
  );
}

// -------------------------------------------------------------
// ADMIN LOCK SCREEN (Imported from ./AdminLockScreen.jsx)
// -------------------------------------------------------------
