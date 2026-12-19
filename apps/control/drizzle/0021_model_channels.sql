CREATE TABLE `model_channels` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`base_url` text NOT NULL,
	`api_type` text DEFAULT 'openai-completions' NOT NULL,
	`api_key_enc` text DEFAULT '' NOT NULL,
	`models_json` text DEFAULT '[]' NOT NULL,
	`allow_custom_models` integer DEFAULT false NOT NULL,
	`enabled` integer DEFAULT true NOT NULL,
	`is_default` integer DEFAULT false NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `model_channels_name_unique` ON `model_channels` (`name`);
--> statement-breakpoint
ALTER TABLE `bots` ADD `model_channel_id` text REFERENCES `model_channels`(`id`);
