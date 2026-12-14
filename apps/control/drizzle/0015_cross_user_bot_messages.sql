ALTER TABLE `bot_messages` ADD `to_user_id` text REFERENCES `users`(`id`);
--> statement-breakpoint
UPDATE `bot_messages` SET `to_user_id` = `user_id` WHERE `to_user_id` IS NULL;
--> statement-breakpoint
CREATE INDEX `bot_messages_to_user` ON `bot_messages` (`to_user_id`, `id`);
