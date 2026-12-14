ALTER TABLE `routine_runs` ADD `started_at` text;
--> statement-breakpoint
ALTER TABLE `routine_runs` ADD `ended_at` text;
--> statement-breakpoint
ALTER TABLE `routine_runs` ADD `duration_ms` integer;
--> statement-breakpoint
ALTER TABLE `routine_runs` ADD `tokens_used` integer;
--> statement-breakpoint
ALTER TABLE `routine_runs` ADD `input_tokens` integer;
--> statement-breakpoint
ALTER TABLE `routine_runs` ADD `output_tokens` integer;
--> statement-breakpoint
ALTER TABLE `routine_runs` ADD `cache_read_tokens` integer;
--> statement-breakpoint
ALTER TABLE `routine_runs` ADD `cache_write_tokens` integer;
--> statement-breakpoint
ALTER TABLE `routine_runs` ADD `token_budget` integer;
--> statement-breakpoint
ALTER TABLE `notifications` ADD `routine_id` text REFERENCES `routines`(`id`);
--> statement-breakpoint
ALTER TABLE `notifications` ADD `routine_run_id` text REFERENCES `routine_runs`(`id`);
--> statement-breakpoint
ALTER TABLE `notifications` ADD `summary` text;
--> statement-breakpoint
CREATE TABLE `routine_alert_settings` (
	`user_id` text PRIMARY KEY NOT NULL,
	`enabled` integer DEFAULT 0 NOT NULL,
	`consecutive_failure_threshold` integer DEFAULT 2 NOT NULL,
	`stuck_minutes` integer DEFAULT 30 NOT NULL,
	`cooldown_minutes` integer DEFAULT 30 NOT NULL,
	`webhook_enabled` integer DEFAULT 0 NOT NULL,
	`webhook_url` text,
	`webhook_secret_enc` text,
	`morning_digest_enabled` integer DEFAULT 0 NOT NULL,
	`morning_digest_hour` integer DEFAULT 8 NOT NULL,
	`morning_digest_timezone` text DEFAULT 'UTC' NOT NULL,
	`last_delivery_error` text,
	`updated_at` text NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE TABLE `routine_alert_deliveries` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`dedupe_key` text NOT NULL,
	`kind` text NOT NULL,
	`routine_id` text,
	`delivered_at` text NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`routine_id`) REFERENCES `routines`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `routine_alert_deliveries_user_key` ON `routine_alert_deliveries` (`user_id`, `dedupe_key`);
--> statement-breakpoint
CREATE TABLE `webhooks` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`bot_id` text NOT NULL,
	`name` text NOT NULL,
	`prompt_template` text NOT NULL,
	`secret_enc` text NOT NULL,
	`enabled` integer DEFAULT 1 NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	`last_triggered_at` text,
	`deleted_at` text,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`bot_id`) REFERENCES `bots`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `webhooks_bot_idx` ON `webhooks` (`bot_id`, `deleted_at`);
--> statement-breakpoint
CREATE TABLE `webhook_deliveries` (
	`id` text PRIMARY KEY NOT NULL,
	`webhook_id` text NOT NULL,
	`dedupe_key` text NOT NULL,
	`task_id` text,
	`status` text NOT NULL,
	`error` text,
	`received_at` text NOT NULL,
	FOREIGN KEY (`webhook_id`) REFERENCES `webhooks`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`task_id`) REFERENCES `tasks`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE UNIQUE INDEX `webhook_deliveries_key` ON `webhook_deliveries` (`webhook_id`, `dedupe_key`);
