import { Env, Order } from './types.js';
import { state } from './state.js';

/**
 * Groups the bot is no longer a member of. The .Test group belonged to the
 * old LINE OA; the current OA (@458uqhmy) was never invited, so every push
 * there fails. These ids are dropped from ACTIVE_GROUP_ID / LINE_GROUPS on
 * read and never recorded again.
 */
export const RETIRED_GROUP_IDS: ReadonlySet<string> = new Set([
  'C61efb2aa1ad6fc26fefdc41fb710b431',
]);

const GROUP_ID_RE = /^[CR][0-9a-f]{32}$/i;

export function isUsableGroupId(gid: unknown): gid is string {
  return typeof gid === 'string' && GROUP_ID_RE.test(gid.trim()) && !RETIRED_GROUP_IDS.has(gid.trim());
}

/** Public cards can only include orders positively associated with their destination. */
export function ordersForGroup(orders: Order[], id: string): Order[] {
  return isUsableGroupId(id) ? orders.filter(o => o?.groupId === id) : [];
}

/** Keep only well-formed, non-retired group entries. */
export function filterLineGroups(groups: unknown): any[] {
  if (!Array.isArray(groups)) return [];
  return groups.filter((g: any) => g && isUsableGroupId(g.id));
}

/**
 * Remove a group from LINE_GROUPS and, if it was the active group, move the
 * active group to the next remaining one (or clear it). Used when LINE sends a
 * `leave` event and to purge retired ids left in stored state.
 */
export async function forgetLineGroup(env: Env, groupId: string): Promise<{ removed: boolean; activeGroupId: string }> {
  const gid = String(groupId || '').trim();
  let removed = false;
  let remaining: any[] = [];
  try {
    const raw = await state(env).get('LINE_GROUPS');
    const list = raw ? JSON.parse(raw) : [];
    const all = Array.isArray(list) ? list : [];
    remaining = all.filter((g: any) => g && g.id && String(g.id).trim() !== gid);
    if (remaining.length !== all.length) {
      removed = true;
      await state(env).put('LINE_GROUPS', JSON.stringify(remaining));
    }
  } catch (_) {}

  let activeGroupId = ((await state(env).get('ACTIVE_GROUP_ID')) || '').trim();
  if (activeGroupId === gid) {
    removed = true;
    const next = filterLineGroups(remaining)[0];
    if (next) {
      activeGroupId = String(next.id).trim();
      await state(env).put('ACTIVE_GROUP_ID', activeGroupId);
    } else {
      activeGroupId = '';
      await state(env).delete('ACTIVE_GROUP_ID');
    }
  }
  await state(env).delete(`GROUP_${gid}`);
  return { removed, activeGroupId };
}

/** Purge every retired id from stored group state. Cheap when there is nothing to do. */
export async function purgeRetiredGroups(env: Env): Promise<string[]> {
  const raw = await state(env).get('LINE_GROUPS');
  const active = ((await state(env).get('ACTIVE_GROUP_ID')) || '').trim();
  let stored: any[] = [];
  try { stored = raw ? JSON.parse(raw) : []; } catch (_) {}
  if (!Array.isArray(stored)) stored = [];
  const hits = new Set<string>();
  if (RETIRED_GROUP_IDS.has(active)) hits.add(active);
  stored.forEach((g: any) => {
    const id = String(g?.id || '').trim();
    if (RETIRED_GROUP_IDS.has(id)) hits.add(id);
  });
  for (const id of hits) await forgetLineGroup(env, id);
  return Array.from(hits);
}

/**
 * The group's display name from LINE, cached for a day so the console can show
 * which group is asking for approval. Rooms have no name; '' on any failure.
 */
export async function lineGroupName(env: Env, groupId: string): Promise<string> {
  const gid = String(groupId || '').trim();
  if (!isUsableGroupId(gid) || !gid.startsWith('C')) return '';
  const key = `GROUP_NAME_${gid}`;
  const cached = await state(env).get(key);
  if (cached !== null) return cached;
  let name = '';
  try {
    const res = await fetch(`https://api.line.me/v2/bot/group/${gid}/summary`, {
      headers: { Authorization: 'Bearer ' + env.LINE_CHANNEL_ACCESS_TOKEN },
    });
    if (res.ok) name = String(((await res.json()) as any)?.groupName || '').trim().slice(0, 100);
  } catch (_) {}
  // A failed lookup is retried after 10 minutes instead of a day.
  await state(env).put(key, name, { expirationTtl: name ? 86400 : 600 });
  return name;
}
