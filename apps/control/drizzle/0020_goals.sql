CREATE TABLE `goals` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`bot_id` text NOT NULL,
	`title` text NOT NULL,
	`description` text DEFAULT '' NOT NULL,
	`status` text DEFAULT 'active' NOT NULL,
	`proactive_enabled` integer DEFAULT true NOT NULL,
	`due_at` text,
	`last_progress_summary` text DEFAULT '' NOT NULL,
	`last_progress_at` text,
	`next_candidates_json` text DEFAULT '[]' NOT NULL,
	`source_task_id` text,
	`last_inspected_at` text,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`bot_id`) REFERENCES `bots`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `goals_user_status_idx` ON `goals` (`user_id`,`status`);
--> statement-breakpoint
CREATE INDEX `goals_bot_active_idx` ON `goals` (`bot_id`,`status`,`proactive_enabled`);
--> statement-breakpoint
CREATE TABLE `goal_proposals` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`bot_id` text NOT NULL,
	`goal_id` text NOT NULL,
	`inspection_id` text,
	`trigger_kind` text NOT NULL,
	`headline` text NOT NULL,
	`why_now` text NOT NULL,
	`prep_summary` text NOT NULL,
	`action_prompt` text NOT NULL,
	`topic_fingerprint` text NOT NULL,
	`status` text DEFAULT 'pending' NOT NULL,
	`user_direction` text,
	`execute_task_id` text,
	`decided_at` text,
	`created_at` text NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`bot_id`) REFERENCES `bots`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`goal_id`) REFERENCES `goals`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `goal_proposals_user_created_idx` ON `goal_proposals` (`user_id`,`created_at`);
--> statement-breakpoint
CREATE INDEX `goal_proposals_goal_status_idx` ON `goal_proposals` (`goal_id`,`status`);
--> statement-breakpoint
CREATE INDEX `goal_proposals_inspection_idx` ON `goal_proposals` (`inspection_id`);
--> statement-breakpoint
CREATE TABLE `goal_inspections` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`bot_id` text NOT NULL,
	`trigger_source` text NOT NULL,
	`task_id` text,
	`state` text DEFAULT 'running' NOT NULL,
	`skip_reason` text,
	`proposal_id` text,
	`started_at` text NOT NULL,
	`ended_at` text,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`bot_id`) REFERENCES `bots`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `goal_inspections_user_started_idx` ON `goal_inspections` (`user_id`,`started_at`);
--> statement-breakpoint
CREATE INDEX `goal_inspections_bot_started_idx` ON `goal_inspections` (`bot_id`,`started_at`);
--> statement-breakpoint
CREATE INDEX `goal_inspections_task_idx` ON `goal_inspections` (`task_id`);
--> statement-breakpoint
CREATE TABLE `goal_policies` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`bot_id` text NOT NULL,
	`goal_id` text,
	`mode` text NOT NULL,
	`scope_label` text NOT NULL,
	`match_json` text DEFAULT '{}' NOT NULL,
	`revoked_at` text,
	`created_at` text NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`bot_id`) REFERENCES `bots`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`goal_id`) REFERENCES `goals`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `goal_policies_bot_idx` ON `goal_policies` (`bot_id`,`revoked_at`);
--> statement-breakpoint
CREATE TABLE `goal_settings` (
	`bot_id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`proactive_goals_enabled` integer DEFAULT false NOT NULL,
	`daily_inspection_limit` integer DEFAULT 12 NOT NULL,
	`min_interval_minutes` integer DEFAULT 60 NOT NULL,
	`quiet_minutes` integer DEFAULT 120 NOT NULL,
	`inspect_token_budget` integer DEFAULT 12000 NOT NULL,
	`daily_proposal_limit` integer DEFAULT 3 NOT NULL,
	`dnd_start` text DEFAULT '' NOT NULL,
	`dnd_end` text DEFAULT '' NOT NULL,
	`timezone` text DEFAULT 'UTC' NOT NULL,
	`stall_hours` integer DEFAULT 72 NOT NULL,
	`due_soon_hours` integer DEFAULT 72 NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	FOREIGN KEY (`bot_id`) REFERENCES `bots`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action
);
