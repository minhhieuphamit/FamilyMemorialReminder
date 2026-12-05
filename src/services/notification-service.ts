/**
 * Tìm nhắc nhở đến hạn và gửi qua các kênh đã cấu hình. Mọi lần chạy đều idempotent:
 * dedupe_key "<event>:<ngày giỗ>:<mốc nhắc>:<chat>" chỉ được gửi thành công một lần.
 */
import { listNotificationChats } from '../database/chats-repo';
import { listEvents } from '../database/events-repo';
import { claimReminders, insertResendLogs, markLogsFailed, markLogsSent, type ClaimRequest } from '../database/logs-repo';
import { getNotificationsEnabled, listFamilyCronConfigs, listReminderSettings, type FamilyCronConfig } from '../database/settings-repo';
import type { Channel, CronRunResult, ManualSendResult, MemorialEvent, NotificationChat, NotificationSource } from '../types/domain';
import { addDays, diffDays, todayInVietnam, type ISODate } from '../utils/dates';
import { BotApiError } from './bot-api';
import { cardCaption, type CardProvider } from './card-image';
import type { ChannelSender, Senders } from './channel-senders';
import { filterByScope } from './memorial-service';
import { chunkReminders, formatReminderMessage, type ReminderItem } from './message-format';
import { nextOccurrence, occurrencesBetween } from './occurrences';

/** Nhắc nhở đến hạn hôm nay, theo mốc riêng của ngày giỗ hoặc mốc chung. */
export function findDueReminders(events: MemorialEvent[], defaultOffsets: number[], today: ISODate): ReminderItem[] {
  const due: ReminderItem[] = [];
  for (const event of events) {
    if (!event.reminderEnabled) continue;
    const offsets = event.reminderOffsets ?? defaultOffsets;
    if (offsets.length === 0) continue;
    const { occurrences } = occurrencesBetween(event, today, addDays(today, Math.max(...offsets)));
    for (const occurrence of occurrences) {
      const daysBefore = diffDays(today, occurrence.solarDate);
      if (offsets.includes(daysBefore)) due.push({ event, occurrence, daysBefore });
    }
  }
  return due;
}

/**
 * Áp cấu hình gia đình: bỏ ngày giỗ của gia đình đã tắt thông báo, và dùng lịch nhắc của gia đình.
 * Thứ tự ưu tiên mốc nhắc: riêng của ngày giỗ, của gia đình, rồi lịch chung.
 */
export function applyFamilyConfigs(events: MemorialEvent[], configs: Map<number, FamilyCronConfig>): MemorialEvent[] {
  return events.flatMap((event) => {
    const config = event.familyId === null ? undefined : configs.get(event.familyId);
    if (config && !config.enabled) return [];
    return [{ ...event, reminderOffsets: event.reminderOffsets ?? config?.offsets ?? null }];
  });
}

/** Khóa của Telegram giữ nguyên định dạng cũ để các tin đã gửi trước đây vẫn được nhận ra. */
export function dedupeKey(item: ReminderItem, channel: Channel, chatId: string): string {
  const target = channel === 'telegram' ? chatId : `${channel}:${chatId}`;
  return `${item.event.id}:${item.occurrence.solarDate}:${item.daysBefore}:${target}`;
}

/** Các nhắc nhở mà chat được nhận theo phạm vi gia đình. */
export function remindersForChat(due: ReminderItem[], chat: NotificationChat): ReminderItem[] {
  const visible = new Set(filterByScope(due.map((item) => item.event), chat).map((event) => event.id));
  return due.filter((item) => visible.has(item.event.id));
}

function claimRequest(item: ReminderItem, chat: NotificationChat, today: ISODate): ClaimRequest {
  return {
    dedupeKey: dedupeKey(item, chat.channel, chat.chatId),
    eventId: item.event.id,
    eventName: item.event.fullName,
    occurrenceDate: item.occurrence.solarDate,
    daysBefore: item.daysBefore,
    scheduledDate: today,
    channel: chat.channel,
    chatId: chat.chatId,
    chatTitle: chat.title,
    familyId: item.event.familyId,
  };
}

/**
 * Gửi các nhắc đã giành được dòng lịch sử tới một chat rồi ghi kết quả vào từng dòng.
 * Ưu tiên ảnh thiệp, mỗi ngày giỗ một ảnh. Không tạo hay gửi được ảnh thì gửi bằng chữ: nhắc không bao giờ bị mất vì ảnh.
 */
async function deliver(
  db: D1Database,
  sender: ChannelSender,
  chat: NotificationChat,
  items: ReminderItem[],
  logIds: Map<string, number>,
  ctx: { imageUrls: Map<string, string | null>; cards?: CardProvider | null; now: Date },
): Promise<{ sent: number; failed: number; error?: string }> {
  const logId = (item: ReminderItem) => logIds.get(dedupeKey(item, chat.channel, chat.chatId))!;
  const outcome: { sent: number; failed: number; error?: string } = { sent: 0, failed: 0 };
  const asText: ReminderItem[] = [];
  for (const item of items) {
    const key = `${item.event.id}:${item.occurrence.solarDate}:${item.daysBefore}`;
    if (!ctx.imageUrls.has(key)) ctx.imageUrls.set(key, sender.sendPhoto && ctx.cards ? await ctx.cards.imageUrlFor(item) : null);
    const imageUrl = ctx.imageUrls.get(key);
    if (!imageUrl || !sender.sendPhoto) {
      asText.push(item);
      continue;
    }
    try {
      const messageId = await sender.sendPhoto(chat.chatId, imageUrl, cardCaption(item));
      await markLogsSent(db, [logId(item)], messageId, ctx.now);
      outcome.sent += 1;
    } catch (err) {
      console.warn(`Gửi ảnh thiệp thất bại cho ${chat.channel} ${chat.chatId}, chuyển sang chữ: ${err instanceof Error ? err.message : String(err)}`);
      asText.push(item);
    }
  }

  for (const chunk of chunkReminders(asText, sender.messageLimit)) {
    const ids = chunk.map(logId);
    try {
      const messageId = await sender.send(chat.chatId, formatReminderMessage(chunk));
      await markLogsSent(db, ids, messageId, ctx.now);
      outcome.sent += chunk.length;
    } catch (err) {
      const retryable = err instanceof BotApiError ? err.retryable : true;
      const message = err instanceof Error ? err.message : String(err);
      await markLogsFailed(db, ids, message, retryable);
      outcome.failed += chunk.length;
      outcome.error = message;
      console.error(`Gửi nhắc thất bại cho ${chat.channel} ${chat.chatId}: ${message}`);
    }
  }
  return outcome;
}

/** Nhắc đến hạn trong ngày `day` (đã áp cấu hình gia đình) cùng danh sách chat nhận thông báo. */
async function loadDueReminders(db: D1Database, day: ISODate, familyId?: number | null) {
  const [allEvents, settings, chats, familyConfigs] = await Promise.all([
    listEvents(db),
    listReminderSettings(db),
    listNotificationChats(db),
    listFamilyCronConfigs(db),
  ]);
  const offsets = settings.filter((s) => s.enabled).map((s) => s.daysBefore);
  const events = familyId == null ? allEvents : allEvents.filter((e) => e.familyId === familyId);
  return { due: findDueReminders(applyFamilyConfigs(events, familyConfigs), offsets, day), chats };
}

/**
 * Tạo sẵn ảnh thiệp cho các nhắc của ngày mai, chỉ những nhắc có chat nhận được ảnh.
 * Chạy ở các lượt cron gửi lại trong ngày, nên đợt 07:00 hôm sau đã có ảnh, không phải chờ tạo nhiều ảnh liên tiếp.
 * Nội dung ngày giỗ đổi sau đó thì ảnh mới được tạo lúc gửi như bình thường.
 */
export async function prerenderTomorrowCards(db: D1Database, senders: Senders, cards: CardProvider | null, now: Date): Promise<number> {
  if (!cards || !(await getNotificationsEnabled(db))) return 0;
  const { due, chats } = await loadDueReminders(db, addDays(todayInVietnam(now), 1));
  const photoChats = chats.filter((chat) => senders[chat.channel]?.sendPhoto);
  let ready = 0;
  for (const item of due) {
    if (!photoChats.some((chat) => remindersForChat([item], chat).length > 0)) continue;
    if (await cards.imageUrlFor(item)) ready++;
  }
  return ready;
}

/**
 * Mặc định mỗi nhắc chỉ gửi thành công một lần, dùng cho cron.
 * force (nút "Chạy ngay") gửi lại cả những nhắc đã gửi; nhắc chưa gửi vẫn được đánh dấu để cron không gửi thêm lần nữa.
 */
export async function runReminders(
  db: D1Database,
  senders: Senders,
  now: Date,
  options: { force?: boolean; familyId?: number | null; cards?: CardProvider | null } = {},
): Promise<CronRunResult> {
  const today = todayInVietnam(now);
  const result: CronRunResult = { ranAt: now.toISOString(), today, due: 0, sent: 0, failed: 0, skipped: 0 };

  if (!senders.telegram && !senders.zalo) return { ...result, note: 'Chưa cấu hình kênh gửi nào' };
  if (!(await getNotificationsEnabled(db))) return { ...result, note: 'Thông báo đang tắt' };

  const { due, chats: allChats } = await loadDueReminders(db, today, options.familyId);
  const chats = allChats.filter((chat) => senders[chat.channel]);
  result.due = due.length;
  if (due.length === 0) return result;
  if (chats.length === 0) return { ...result, note: 'Chưa có Chat ID nhận thông báo' };

  const imageUrls = new Map<string, string | null>();
  const source: NotificationSource = options.force ? 'manual' : 'cron';
  for (const chat of chats) {
    const forChat = remindersForChat(due, chat);
    const requests = forChat.map((item) => claimRequest(item, chat, today));
    const claimed = await claimReminders(db, requests, now, source);
    if (options.force) {
      const resends = await insertResendLogs(db, requests.filter((r) => !claimed.has(r.dedupeKey)), now);
      resends.forEach((id, key) => claimed.set(key, id));
    }
    const toSend = forChat.filter((item) => claimed.has(dedupeKey(item, chat.channel, chat.chatId)));
    result.skipped += forChat.length - toSend.length;
    const delivered = await deliver(db, senders[chat.channel]!, chat, toSend, claimed, { imageUrls, cards: options.cards, now });
    result.sent += delivered.sent;
    result.failed += delivered.failed;
  }
  return result;
}

export class ManualReminderError extends Error {}

/**
 * Gửi ngay nhắc của lần giỗ sắp tới (tính cả hôm nay) tới các chat đã chọn, không cần đúng mốc nhắc.
 * Nhắc này chưa từng gửi tới chat thì dùng chung dòng lịch sử với cron, nên cron trong ngày không gửi thêm;
 * đã gửi rồi thì ghi thêm một dòng mới, như nút Chạy ngay.
 */
export async function sendManualReminder(
  db: D1Database,
  senders: Senders,
  event: MemorialEvent,
  chats: NotificationChat[],
  now: Date,
  cards: CardProvider | null = null,
): Promise<ManualSendResult[]> {
  const today = todayInVietnam(now);
  const occurrence = nextOccurrence(event, today);
  if (!occurrence) throw new ManualReminderError('Ngày giỗ này chưa có ngày dương lịch sắp tới để nhắc');
  const item: ReminderItem = { event, occurrence, daysBefore: diffDays(today, occurrence.solarDate) };

  const imageUrls = new Map<string, string | null>();
  const results: ManualSendResult[] = [];
  for (const chat of chats) {
    const base = { chatRowId: chat.id, channel: chat.channel, title: chat.title };
    const sender = senders[chat.channel];
    if (!sender) {
      results.push({ ...base, ok: false, error: `Chưa cấu hình token cho ${chat.channel}` });
      continue;
    }
    const request = claimRequest(item, chat, today);
    const logIds = await claimReminders(db, [request], now, 'manual');
    if (!logIds.has(request.dedupeKey)) (await insertResendLogs(db, [request], now)).forEach((id, key) => logIds.set(key, id));
    const outcome = await deliver(db, sender, chat, [item], logIds, { imageUrls, cards, now });
    results.push(outcome.sent > 0 ? { ...base, ok: true } : { ...base, ok: false, error: outcome.error });
  }
  return results;
}
