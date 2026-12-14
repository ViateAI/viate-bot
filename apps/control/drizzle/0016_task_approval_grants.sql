CREATE TABLE `task_approval_grants` (
	`id` text PRIMARY KEY NOT NULL,
	`task_id` text NOT NULL,
	`user_id` text NOT NULL,
	`bot_id` text NOT NULL,
	`source_approval_id` text,
	`tool` text NOT NULL,
	`category` text NOT NULL,
	`consequence` text NOT NULL,
	`scope_json` text NOT NULL,
	`scope_summary` text NOT NULL,
	`expires_at` text NOT NULL,
	`revoked_at` text,
	`revoke_reason` text,
	`hit_count` integer DEFAULT 0 NOT NULL,
	`last_hit_at` text,
	`created_at` text NOT NULL,
	FOREIGN KEY (`task_id`) REFERENCES `tasks`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`bot_id`) REFERENCES `bots`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`source_approval_id`) REFERENCES `approvals`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `task_approval_grants_task_idx` ON `task_approval_grants` (`task_id`);
--> statement-breakpoint
ALTER TABLE `approvals` ADD `created_at` text;
--> statement-breakpoint
ALTER TABLE `approvals` ADD `reminded_at` text;
--> statement-breakpoint
ALTER TABLE `task_steps` ADD `approval_meta_json` text;
