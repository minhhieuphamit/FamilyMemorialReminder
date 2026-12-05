-- Lịch sử gửi ghi lại tên người nhận và lần gửi đến từ cron hay do người dùng bấm.

-- Tên tại thời điểm gửi, để lịch sử vẫn đọc được khi chat bị đổi tên hoặc xóa.
ALTER TABLE notification_logs ADD COLUMN chat_title TEXT NOT NULL DEFAULT '';
-- cron: lượt tự động. manual: Chạy ngay, Gửi nhắc, Gửi lại hoặc tin thử.
ALTER TABLE notification_logs ADD COLUMN source TEXT NOT NULL DEFAULT 'cron' CHECK (source IN ('cron', 'manual'));

UPDATE notification_logs
SET chat_title = COALESCE((SELECT title FROM chats WHERE chats.channel = notification_logs.channel AND chats.chat_id = notification_logs.chat_id), '');

-- Dòng cũ không biết chắc nguồn; tin thử và dòng gửi lại (dedupe_key NULL) chắc chắn là thủ công.
UPDATE notification_logs SET source = 'manual' WHERE kind = 'test' OR dedupe_key IS NULL;
