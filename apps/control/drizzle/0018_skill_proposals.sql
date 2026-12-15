CREATE TABLE `skill_proposals` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`bot_id` text NOT NULL,
	`task_id` text NOT NULL,
	`conversation_id` text NOT NULL,
	`skill_name` text NOT NULL,
	`description` text NOT NULL,
	`content_markdown` text NOT NULL,
	`note` text NOT NULL,
	`base_version_id` text,
	`suggested_bot_ids_json` text DEFAULT '[]' NOT NULL,
	`state` text NOT NULL,
	`reject_reason` text,
	`approved_app_id` text,
	`approved_version_id` text,
	`publish_request_id` text,
	`created_at` text NOT NULL,
	`decided_at` text,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`bot_id`) REFERENCES `bots`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`task_id`) REFERENCES `tasks`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`conversation_id`) REFERENCES `conversations`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`base_version_id`) REFERENCES `app_versions`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`approved_app_id`) REFERENCES `apps`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`approved_version_id`) REFERENCES `app_versions`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`publish_request_id`) REFERENCES `app_publish_requests`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `skill_proposals_user_state_created_idx` ON `skill_proposals` (`user_id`,`state`,`created_at`);
--> statement-breakpoint
CREATE INDEX `skill_proposals_bot_created_idx` ON `skill_proposals` (`bot_id`,`created_at`);
--> statement-breakpoint
CREATE INDEX `skill_proposals_task_idx` ON `skill_proposals` (`task_id`);
--> statement-breakpoint
ALTER TABLE `app_versions` ADD `source_proposal_id` text;
--> statement-breakpoint
ALTER TABLE `app_versions` ADD `source_bot_id` text;
--> statement-breakpoint
ALTER TABLE `app_versions` ADD `source_task_id` text;
