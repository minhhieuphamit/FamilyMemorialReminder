import { useEffect, useState } from 'react';
import type { ManualSendResult, NotificationChat } from '../../../src/types/domain';
import { api, useApi } from '../lib/api';
import { ConfirmDialog, ErrorBox, Loading, useToast } from './ui';

export const channelLabel = (channel: NotificationChat['channel']) => (channel === 'zalo' ? 'Zalo' : 'Telegram');

/** Tóm tắt kết quả gửi thủ công thành một dòng thông báo. */
export function describeManualResults(results: ManualSendResult[]): { message: string; ok: boolean } {
  const failed = results.filter((r) => !r.ok);
  if (failed.length === 0) return { message: `Đã gửi nhắc tới ${results.length} người nhận`, ok: true };
  const names = failed.map((r) => `${r.title || channelLabel(r.channel)}: ${r.error ?? 'lỗi'}`).join('; ');
  return { message: `Gửi được ${results.length - failed.length}/${results.length}. Lỗi ${names}`, ok: false };
}

/** Chọn người nhận rồi gửi ngay nhắc của lần giỗ sắp tới, ngoài lịch cron. */
export function RemindDialog(props: { open: boolean; eventId: number; familyId: number | null; fullName: string; onClose: () => void }) {
  const toast = useToast();
  const { data, error, loading, reload } = useApi<{ chats: NotificationChat[] }>(props.open ? '/chats' : null);
  const recipients = (data?.chats ?? []).filter((chat) => chat.allFamilies || (props.familyId !== null && chat.familyIds.includes(props.familyId)));
  const [selected, setSelected] = useState<number[]>([]);
  const [sending, setSending] = useState(false);

  // Mặc định chọn những chat đang nhận thông báo tự động.
  useEffect(() => {
    if (data) setSelected(recipients.filter((chat) => chat.receiveNotifications).map((chat) => chat.id));
  }, [data]);

  async function send() {
    if (sending) return;
    if (selected.length === 0) return toast('Chọn ít nhất một người nhận', 'error');
    setSending(true);
    try {
      const { results } = await api<{ results: ManualSendResult[] }>('/notifications/remind', { method: 'POST', body: { eventId: props.eventId, chatIds: selected } });
      const summary = describeManualResults(results);
      toast(summary.message, summary.ok ? 'ok' : 'error');
      props.onClose();
    } catch (err) {
      toast((err as Error).message, 'error');
    } finally {
      setSending(false);
    }
  }

  return (
    <ConfirmDialog open={props.open} title="Gửi nhắc ngay" confirmLabel={sending ? 'Đang gửi...' : 'Gửi nhắc'} onConfirm={send} onCancel={props.onClose}>
      <p>
        Gửi nhắc lần giỗ sắp tới của <b>{props.fullName}</b> ngay bây giờ, không chờ lịch 07:00. Lần gửi được ghi vào Lịch sử thông báo.
      </p>
      {loading && !data && <Loading />}
      {error && <ErrorBox message={error} onRetry={reload} />}
      {data && recipients.length === 0 && <p className="mt-3 text-warn">Chưa có chat nào thấy được ngày giỗ này. Xếp ngày giỗ vào một gia đình hoặc thêm chat ở trang Kênh gửi.</p>}
      {recipients.length > 0 && (
        <ul className="mt-3 space-y-2">
          {recipients.map((chat) => (
            <li key={chat.id}>
              <label className="flex cursor-pointer items-center gap-3 text-ink">
                <input
                  type="checkbox"
                  className="size-4 accent-accent"
                  checked={selected.includes(chat.id)}
                  onChange={(e) => setSelected((s) => (e.target.checked ? [...s, chat.id] : s.filter((x) => x !== chat.id)))}
                />
                <span className="min-w-0">
                  <span className="font-medium">{chat.title || chat.chatId}</span>
                  <span className="text-muted"> · {channelLabel(chat.channel)}{!chat.receiveNotifications && ' · đang tắt nhận tự động'}</span>
                </span>
              </label>
            </li>
          ))}
        </ul>
      )}
    </ConfirmDialog>
  );
}
